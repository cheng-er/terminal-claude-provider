// Owns native chat lifecycles; never sends terminal input.
import fs from 'node:fs/promises';
import {closeSync,fstatSync,futimesSync,openSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DaemonClient} from './sdk.mjs';
import {compareVersions} from './vendor-version.mjs';
import {createLogger,processLogFile} from './logging.mjs';
import {atomicJson,validRegistrationId,isRegistryDirectory,bindingsEvidence,captureRebuildFiles,fileLockSnapshot,mutateLock,ownsFileLock,publishExclusiveLock,reclaimFileLock,releaseFileLock,sameFileLockOwner,sameLockFile,writeLockRecord} from './registration.mjs';
import {startHookServer} from './hook-server.mjs';
import {cleanupDeliveryFiles} from './delivery.mjs';
import {ManagedOwner,ManagedSessionErrors,readJsonCached} from './managed-owner.mjs';
import {recoverInteractions} from './interactions.mjs';
import {directFlag,directProcessIdentity,sweepDirectKeysOnStartup} from './direct-mcp.mjs';
import {INSTANCE_COMMIT} from './server/build-instance.ts';
import {processCreated} from './process-created.mjs';
export function resolveCoordinatorRuntimeFile(explicit,directory){
 return explicit??path.join(directory,'terminal-chat-runtime.json');
}

if(import.meta.main??(process.argv[1]!==undefined&&path.resolve(process.argv[1])===import.meta.filename)){
if(!process.argv.includes(directFlag))throw Object.assign(Error('DIRECT_MCP_REQUIRED'),{code:'DIRECT_MCP_REQUIRED'});
const arg=name=>{const index=process.argv.indexOf('--'+name);return index<0?undefined:process.argv[index+1];};
const rawDirectory=arg('registry');
if(!isRegistryDirectory(rawDirectory))throw Error('registry must be a non-empty absolute path');
const directory=path.resolve(rawDirectory),url=arg('url'),endpoint=new URL(url);
if(endpoint.protocol!=='ws:'||!['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname))throw Error('Only local websocket endpoints are supported');
await fs.mkdir(directory,{recursive:true});
const lock=path.join(directory,'coordinator.lock'),token=randomUUID(),log=createLogger(processLogFile(directory,'coordinator'));
let client,clientVerified=false,hookServer,stopped=false,heartbeat,state,offlineSince=null,retryMs=500,idleSince=null,managed;
let owner={pid:process.pid,token,startedAt:new Date().toISOString(),processCreated:await processCreated(process.pid,log)};
const acquireUntil=Date.now()+2000;
for(;;){
 try{publishExclusiveLock(lock,JSON.stringify(owner));break;}
 catch(error){if(error.code!=='EEXIST')throw error;}
 const snapshot=fileLockSnapshot(lock);
 if(await reclaimFileLock(lock,snapshot,{log,recoverPartial:true}))continue;
 if(Date.now()>=acquireUntil)process.exit(0);
 await new Promise(resolve=>setTimeout(resolve,100));
}
const assertRegistryOwner=()=>{try{return ownsFileLock(lock,owner);}catch{return false;}};
const stateFile=path.join(directory,'bindings.json'),save=()=>{
 if(!assertRegistryOwner())throw Error('Coordinator lease lost before bindings write');
 return atomicJson(stateFile,state);
};
process.on('SIGTERM',()=>stopped=true);process.on('SIGINT',()=>stopped=true);
const pause=async ms=>{const until=Date.now()+ms;while(!stopped&&Date.now()<until)await new Promise(r=>setTimeout(r,Math.min(250,until-Date.now())));};
async function hasLiveRegistration(){
 const dir=path.join(directory,'managed');
 let names;
 try{names=await fs.readdir(dir);}catch(e){if(e.code==='ENOENT')return false;throw e;}
 for(const name of names){
  if(!/^terminal-[a-zA-Z0-9-]+\.json$/.test(name))continue;
  try{
   const b=(await readJsonCached(path.join(dir,name))).value;
   if(!b||name!==b.acpSessionId+'.json'||!['starting','running'].includes(b.state)||!validRegistrationId(b.agentId)||!validRegistrationId(b.runId)||!validRegistrationId(b.terminalId))continue;
   const projection=state.bindings[b.terminalId];
   if(projection&&(projection.managed!==true||projection.archived))continue;
   const r=(await readJsonCached(path.join(directory,b.terminalId+'.json'))).value;
   if(r&&r.v===1&&r.ended===false&&r.terminalId===b.terminalId&&r.runId===b.runId&&r.managedAgentId===b.agentId&&r.managedSessionId===b.acpSessionId&&r.workspaceId===(b.terminalWorkspaceId??b.workspaceId))return true;
  }catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e;}
 }
 return false;
}
const idleExitMs=Math.max(1000,Number(process.env.TERMINAL_CHAT_IDLE_EXIT_MS??1800000));
try{
 heartbeat=setInterval(()=>{
  let fd;
  try{
   fd=openSync(lock,'r+');
   const current=fileLockSnapshot(lock);
   if(!sameLockFile(fstatSync(fd,{bigint:true}),current?.stat)||
      !sameFileLockOwner(JSON.parse(readFileSync(fd,'utf8')),owner))throw Error('Coordinator lease replaced');
   const at=new Date();futimesSync(fd,at,at);
  }catch{stopped=true;}
  finally{if(fd!==undefined)closeSync(fd);}
 },2000);
 let quarantined;
 let scanError;
 let publishRebuild=false;
 try{
  state=JSON.parse(await fs.readFile(stateFile,'utf8'));
  if(state?.v!==1||!state.bindings||typeof state.bindings!=='object'||Array.isArray(state.bindings))throw new SyntaxError('Invalid bindings shape');
 }catch(error){
  state={v:1,bindings:{}};
  if(error instanceof SyntaxError){
   quarantined=stateFile+'.corrupt-'+randomUUID();
   await fs.rename(stateFile,quarantined);
   log('bindings-corrupt',{evidence:quarantined});
   state.unprovenBindings=true;
  }else if(error.code==='ENOENT'){
   try{if((await bindingsEvidence(directory)).length)state.unprovenBindings=true;}
   catch(error){state.unprovenBindings=true;scanError=error;}
  }else throw error;
  publishRebuild=state.unprovenBindings===true;
 }
 if(state.unprovenBindings){
  if(!scanError&&!Object.hasOwn(state,'preRebuildFiles')){
   try{
    state.preRebuildFiles=await captureRebuildFiles(directory);
    publishRebuild=true;
   }catch(error){scanError=error;}
  }
  if(publishRebuild){
   if(stopped||!await assertRegistryOwner())throw Error('Coordinator lease lost during bindings reconstruction');
   await save();
  }
  let evidence=quarantined?[quarantined]:[];
  try{evidence=(await bindingsEvidence(directory)).map(name=>path.join(directory,name));}catch(error){scanError??=error;}
  log('bindings-rebuilt',{evidence});
  if(scanError)log('bindings-rebuild-scan-error',{code:scanError.code??'INVALID_EVIDENCE'});
 }
 const runtimeFile=resolveCoordinatorRuntimeFile(process.env.TERMINAL_CHAT_RUNTIME,directory);
 let runtime={};try{runtime=JSON.parse(await fs.readFile(runtimeFile,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
 async function startSessionServices(){
   if(stopped||!await assertRegistryOwner())throw Error('Coordinator lease lost before MCP startup');
   await sweepDirectKeysOnStartup(runtime.nativeMcpPrivateRoot,directory,code=>log('direct-mcp-sweep',{code}));
   if(!await assertRegistryOwner())throw Error('Coordinator lease lost during MCP startup');
   const identity=directProcessIdentity(process.pid);
   if(!identity)throw Error('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
  managed=runtime.managedEnabled?new ManagedOwner({directory,runtime:{...runtime,url,
   stateRoot:process.env.TERMINAL_CHAT_HOT_STATE_ROOT},log}):null;
  if(runtime.hookPort)hookServer=await startHookServer({directory,port:runtime.hookPort,log});
  recoverInteractions(directory);
  const ready={...owner,...identity,directMcpReady:true,pluginRoot:import.meta.dirname,pluginCommit:INSTANCE_COMMIT,protocolVersion:1};
  const published=await mutateLock(lock,()=>{
   if(stopped||!assertRegistryOwner())return false;
   writeLockRecord(lock,JSON.stringify(ready)+'\n',()=>{
    if(stopped||!assertRegistryOwner())throw Error('Coordinator lease lost before ready publication');
   });
   owner=ready;
   return true;
  },{waitMs:1000});
  if(!published)throw Error('Coordinator lease lost before ready publication');
 }
 let directStartupPending=true;
 for(const [key,row] of Object.entries(state.bindings)){
  if(row?.managed!==true)Object.defineProperty(state.bindings,key,{value:Object.freeze(row),enumerable:true,writable:false,configurable:false});
 }
 const retentionIntervalMs=Math.max(100,Number(process.env.TERMINAL_CHAT_RETENTION_INTERVAL_MS??6*3600*1000));let nextRetentionAt=0;
 async function runRetention(){
  if(Date.now()<nextRetentionAt)return;
  try{cleanupDeliveryFiles(directory,{olderThanMs:7*24*3600*1000});}catch(e){log.count('delivery-retention-error',String(e.code??e.message));}
  nextRetentionAt=Date.now()+retentionIntervalMs;
 }
 log('start',{url,directory});
 while(!stopped){
  // The coordinator and receiver outlive daemon outages. They exit only on an
  // explicit stop, a replaced lease, or 30 minutes with no valid registration
  // and no unarchived binding.
  if(!assertRegistryOwner())break;
  try{if(JSON.parse(await fs.readFile(path.join(directory,'stop-request.json'),'utf8')).token===token)break;}catch(e){if(e.code!=='ENOENT')throw e;}
  const activeBindings=Object.values(state.bindings??{}).filter(b=>b?.managed===true&&!b.archived).length;
  if(!activeBindings&&!managed?.stops.size&&!await hasLiveRegistration()){idleSince??=Date.now();if(Date.now()-idleSince>=idleExitMs){log('idle-exit',{idleMs:Date.now()-idleSince});break;}}else idleSince=null;
  let delay=500;
  try{
   if(!client){
    clientVerified=false;client=new DaemonClient({url,clientId:'terminal-chat-coordinator',clientType:'cli',reconnect:{enabled:false}});const candidate=client;let wasConnected=false;
    await client.connect();clientVerified=await compareVersions(client,log);if(!clientVerified)throw Object.assign(Error('Daemon version unavailable or mismatched'),{code:'DAEMON_VERSION_UNVERIFIED'});
   }
   if(directStartupPending){
    await startSessionServices();
    directStartupPending=false;
   }
   const {terminals}=await client.listTerminals();
   if(stopped||!assertRegistryOwner())break;
   await runRetention();
   if(offlineSince!==null){log('daemon-recovered',{offlineMs:Date.now()-offlineSince});log.flushCounts();offlineSince=null;retryMs=500;}
   if(managed)try{await managed.tick(client,terminals,state,save);}catch(error){
    if(!(error instanceof ManagedSessionErrors)||!clientVerified||client.isConnected!==true)throw error;
    // Keep original errors in the typed aggregate; log only safe attribution.
    log('coordinator-managed-session-errors',{failures:error.failures.map(({sessionId,file,error:cause})=>({sessionId,file,name:cause.name,code:cause.code??'MANAGED_SESSION_ERROR'}))});
   }
   if(client.isConnected!==true)throw Object.assign(Error('Daemon connection unavailable'),{code:'DAEMON_CONNECTION_UNAVAILABLE'});

  }catch(e){
   if(directStartupPending&&clientVerified)throw e;
   if(clientVerified&&client?.isConnected===true){
    // A local session/storage failure is observable and retried next tick; it
    // does not prove daemon connection loss or revoke healthy session maps.
    log.count('coordinator-tick-error',e.code??e.message,{error:String(e)});delay=500;
   }else{
   offlineSince??=Date.now();log.count('error',e.code??e.message,{error:String(e)});
  try{await client?.close();}catch{}client=null;
  delay=retryMs;retryMs=Math.min(30000,retryMs*2);
   }
  }
  if(process.argv.includes('--once'))break;
  await pause(delay);
 }
}finally{
 const failures=[];
 try{await managed?.drain();}catch(error){failures.push(error);}
 try{await hookServer?.close();}catch(error){failures.push(error);}
 clearInterval(heartbeat);try{await client?.close();}catch{}
 try{await mutateLock(lock,()=>releaseFileLock(lock,owner),{waitMs:1000});}catch{}
 log('stop',{offlineMs:offlineSince===null?0:Date.now()-offlineSince});await log.flushCounts();
 if(failures.length)throw new AggregateError(failures,'Coordinator shutdown has unresolved resources');
}
}
