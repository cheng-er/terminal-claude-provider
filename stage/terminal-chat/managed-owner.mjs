import fs from 'node:fs/promises';import {closeSync,fstatSync,lstatSync,openSync,readFileSync,realpathSync} from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {identifiesManagedSession,hasRebuildTrace,verifiedMaintenanceRun,atomicJson,registrationPath,validRegistrationId,validManagedSessionId,stagedRegistrationPath,matchesStartingRegistration,withRegistrationLock,writeRegistration,isOrdinaryStat,nowNs,readdirOrEmpty,sameStat,statFresh,unlinkIfExists} from './registration.mjs';
import {action} from './managed-contract.mjs';
import {DeliveryQueue,terminalState} from './delivery.mjs';
import {parseWorkspaceTrustPanel,WORKSPACE_TRUST_OBSERVATION_TTL_MS} from './workspace-trust.mjs';
import {promptDraft,stableExitDraft} from './exit-draft.mjs';
import {archived,beginArchive,withTerminalLease} from './terminal-lease.mjs';
import {MCP_STOP_WAIT_LIMIT_MS,recoveryLease,bookkeepingLease,runChangeLease,assertNativeRunBookkeepingAllowed,inflightMcpReceipts,nativeRunChangeBlocked,readRecoveryAccess,missingRecoveryNotice} from './recovery-access.mjs';
import {cleanupInteractions} from './interactions.mjs';
import {buildLaunchSpec,launchArguments} from './launch-spec.mjs';
import {terminalSessionId} from './provider-persistence.mjs';
import {runtimeForBinding} from './agent-launch-runtime.mjs';
import {assertNativeRunChangeAllowed,assertNativeRunLease,withNativeRunChange} from './native-run-guard.mjs';
import {foregroundWorkAlive,processPresence} from './process-created.mjs';
import {legacyOperationBlocks} from './managed-run.mjs';
import {retainedArchives,cleanupAttachments} from './attachment-retention.mjs';
import {visibleRestartTimeoutNotice} from './managed-notice.mjs';
import {directLaunchArgs,directProgram,directRetirementMatches,missingFailedStart,probeProcessIdentity,readDirectExit,removeDirectKey,requestDirectExit} from './direct-mcp.mjs';
export {sameStat};
export const managedPath=(dir,sid)=>{if(!validManagedSessionId(sid))throw Error('Invalid managed session');return path.join(dir,'managed',sid+'.json');};
const jsonCache=new Map();
export async function statFile(file){return lstatSync(file,{bigint:true,throwIfNoEntry:false})??null;}
export async function readJsonCached(file){
 const key=path.resolve(file).toLowerCase();
 for(let attempt=0;attempt<4;attempt++){
  const stat=lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if(!stat){jsonCache.delete(key);return {value:null,stat:null,raw:null,ordinary:false};}
  if(!isOrdinaryStat(stat)){
   jsonCache.delete(key);
   let raw;
   try{raw=readFileSync(file,'utf8');}catch(e){if(e.code==='ENOENT')return {value:null,stat:null,raw:null,ordinary:false};throw e;}
   return {value:JSON.parse(raw),stat,raw,ordinary:false};
  }
  if(attempt===0){
   const cached=jsonCache.get(key);
   if(statFresh(cached,stat))return {value:structuredClone(cached.value),stat,raw:cached.raw,ordinary:true};
  }
  let fd,raw,opened,afterFd,afterVisible;
  try{
   fd=openSync(file,'r');
   opened=fstatSync(fd,{bigint:true});
   raw=readFileSync(fd,'utf8');
   afterFd=fstatSync(fd,{bigint:true});
   afterVisible=lstatSync(file,{bigint:true,throwIfNoEntry:false});
  }catch(e){
   if(e.code==='ENOENT'){jsonCache.delete(key);return {value:null,stat:null,raw:null,ordinary:false};}
   throw e;
  }finally{if(fd!==undefined)closeSync(fd);}
  const stable=isOrdinaryStat(opened)&&isOrdinaryStat(afterVisible)&&sameStat(opened,stat)&&sameStat(opened,afterFd)&&sameStat(opened,afterVisible);
  if(stable){
   const value=JSON.parse(raw);
   if(jsonCache.size>2048)jsonCache.clear();
   jsonCache.set(key,{dev:afterFd.dev,ino:afterFd.ino,size:afterFd.size,mtimeNs:afterFd.mtimeNs,ctimeNs:afterFd.ctimeNs,nlink:afterFd.nlink,cachedAtNs:nowNs(),value:structuredClone(value),raw});
   return {value,stat:afterVisible,raw,ordinary:true};
  }
  jsonCache.delete(key);
 }
 jsonCache.delete(key);
 throw Object.assign(Error('JSON_READ_UNSTABLE'),{code:'JSON_READ_UNSTABLE'});
}
export async function readJson(file){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
function sameResolvedPath(a,b){
 return process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
}
function ordinaryPath(target,kind){
 if(typeof target!=='string'||!target.trim())return null;
 const resolved=path.resolve(target);
 const {root}=path.parse(resolved);
 if(!root||/^\\\\/u.test(resolved))return null;
 const segments=resolved.slice(root.length).split(/[\\/]+/u).filter(Boolean);
 if(!segments.length&&kind!=='dir')return null;
 let current=root;
 const rootStat=lstatSync(current,{bigint:true,throwIfNoEntry:false});
 if(!rootStat||rootStat.isSymbolicLink()||!rootStat.isDirectory())return null;
 let leaf=rootStat;
 for(let i=0;i<segments.length;i++){
  current=path.join(current,segments[i]);
  const st=lstatSync(current,{bigint:true,throwIfNoEntry:false});
  if(!st||st.isSymbolicLink())return null;
  if(i<segments.length-1){if(!st.isDirectory())return null;}
  else if(kind==='dir'){if(!st.isDirectory())return null;}
  else if(!st.isFile()||st.nlink!==1n)return null;
  leaf=st;
 }
 const real=realpathSync.native(resolved);
 if(!sameResolvedPath(real,resolved))return null;
 return {path:real,stat:leaf};
}
function readOrdinaryText(target,maxBytes){
 const checked=ordinaryPath(target,'file');
 if(!checked||checked.stat.size<=0n||checked.stat.size>BigInt(maxBytes))return null;
 let fd;
 try{
  fd=openSync(checked.path,'r');
  const opened=fstatSync(fd,{bigint:true});
  if(!isOrdinaryStat(opened)||!sameStat(opened,checked.stat)||opened.size>BigInt(maxBytes))return null;
  const text=readFileSync(fd,'utf8');
  const afterFd=fstatSync(fd,{bigint:true});
  const afterVisible=lstatSync(checked.path,{bigint:true,throwIfNoEntry:false});
  if(!afterVisible||!isOrdinaryStat(afterVisible)||!sameStat(opened,afterFd)||!sameStat(opened,afterVisible))return null;
  return text;
 }finally{if(fd!==undefined)closeSync(fd);}
}
function singleLineFile(text){
 if(typeof text!=='string')return null;
 const line=text.endsWith('\r\n')?text.slice(0,-2):text.endsWith('\n')?text.slice(0,-1):text;
 if(!line||/[\r\n\x00]/u.test(line))return null;
 return line;
}
function validGitHead(file){
 const line=singleLineFile(readOrdinaryText(file,4096));
 if(!line)return false;
 if(/^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$/.test(line))return true;
 const sym=/^ref:[ \t]*(.+)$/.exec(line);
 if(!sym)return false;
 const ref=sym[1];
 if(!ref.startsWith('refs/')||ref.endsWith('/')||ref.endsWith('.')||ref.includes('//')||ref.includes('..')||ref.includes('@{'))return false;
 if(/[\x00-\x1f\x7f ~^:?*\[\\]/u.test(ref))return false;
 return ref.split('/').every(part=>part&&!part.startsWith('.')&&!part.endsWith('.lock'));
}
function validGitAdminDir(dir){
 const admin=ordinaryPath(dir,'dir');
 if(!admin)return null;
 if(!validGitHead(path.join(admin.path,'HEAD'))||!ordinaryPath(path.join(admin.path,'objects'),'dir')||!ordinaryPath(path.join(admin.path,'refs'),'dir'))return null;
 if(lstatSync(path.join(admin.path,'commondir'),{bigint:true,throwIfNoEntry:false}))return null;
 return admin.path;
}
export function workspaceTrustRepositoryReference(cwd){
 try{
  const verified=ordinaryPath(cwd,'dir');
  if(!verified)return null;
  let current=verified.path;
  for(let depth=0;depth<64;depth++){
   const dotGit=path.join(current,'.git');
   const st=lstatSync(dotGit,{bigint:true,throwIfNoEntry:false});
   if(!st){
    const parent=path.dirname(current);
    if(parent===current)break;
    current=parent;
    continue;
   }
   if(st.isSymbolicLink())return null;
   if(st.isDirectory())return validGitAdminDir(dotGit)?current:null;
   if(!st.isFile()||st.nlink!==1n)return null;
   const line=singleLineFile(readOrdinaryText(dotGit,8192));
   const match=line&&/^gitdir: (.+)$/.exec(line);
   if(!match)return null;
   const gitdir=ordinaryPath(path.resolve(current,match[1]),'dir');
   if(!gitdir||!validGitHead(path.join(gitdir.path,'HEAD')))return null;
   const backLine=singleLineFile(readOrdinaryText(path.join(gitdir.path,'gitdir'),8192));
   if(!backLine||!sameResolvedPath(path.resolve(gitdir.path,backLine),dotGit))return null;
   const commonLine=singleLineFile(readOrdinaryText(path.join(gitdir.path,'commondir'),4096));
   if(!commonLine)return null;
   const common=validGitAdminDir(path.resolve(gitdir.path,commonLine));
   if(!common||path.basename(common).toLowerCase()!=='.git')return null;
   const repoRoot=ordinaryPath(path.dirname(common),'dir');
   return repoRoot?repoRoot.path:null;
  }
 }catch{}
 return null;
}
export async function readWorkspaceTrustLaunch(directory,{runId,agentId,terminalId}){
 if(!validRegistrationId(runId))return null;
 try{
  const started=await readJson(path.join(directory,'launch',runId+'.started.json'));
  if(started?.runId!==runId||started.agentId!==agentId||started.terminalId!==terminalId||
     started.identityPending===true||!Number.isSafeInteger(started.pid)||started.pid<=0||
     typeof started.createdAt!=='string'||!/^\d+$/.test(started.createdAt))return null;
  return started;
 }catch{return null;}
}
export const sameWorkspaceTrustProcess=(a,b)=>!!a&&!!b&&a.pid===b.pid&&a.createdAt===b.createdAt;
export async function workspaceTrustProcessState(directory,binding,signal){
 const started=await readWorkspaceTrustLaunch(directory,binding);
 if(!started||signal.aborted)return null;
 try{
  const identity=await probeProcessIdentity(started.pid,undefined,signal);
  const latest=await readWorkspaceTrustLaunch(directory,binding);
  if(signal.aborted||!sameWorkspaceTrustProcess(started,latest))return null;
  const present=processPresence(started.pid);
  if(identity?.createdAt!==started.createdAt||present===false)return {state:'gone'};
  return present===true?{state:'alive',pid:identity.pid,createdAt:identity.createdAt}:null;
 }catch{return null;}
}
export async function managedExit(directory,terminalId,runId){
 if(archived(directory,terminalId,runId))return {kind:'user_closed'};
 const receipt=await readJson(path.join(directory,'launch',runId+'.exit.json'));
 if(receipt?.runId===runId&&(Number.isInteger(receipt.code)||typeof receipt.signal==='string')){
  return {kind:'process_exited',code:receipt.code,signal:receipt.signal};
 }
 return {kind:'worker_lost'};
}
export const STOP_RETRY_LIMIT=3,STOP_RETRY_MS=1000,STOP_DRAIN_MS=15000;
export {MCP_STOP_WAIT_LIMIT_MS};
const INTENT_ARCHIVE_RETRY_MS=1000,INTENT_ARCHIVE_RETRY_MAX_MS=30000;
const blockedRunCodes=new Set(['NATIVE_RUN_SEND_UNRESOLVED','NATIVE_RUN_RECEIPT_CORRUPT','MCP_UPSTREAM_UNAVAILABLE','MCP_OPEN_SUPERSEDED','MCP_OPEN_RECORD_CORRUPT','MCP_PRIVATE_OWNER_MISMATCH','MCP_PRIVATE_ACL_FAILED','MCP_PRIVATE_PATH_INVALID','MCP_PRIVATE_REF_INVALID','MCP_PRIVATE_CORRUPT']);
export class ManagedSessionErrors extends AggregateError{
 constructor(failures){super(failures.map(row=>row.error),'Managed session reconciliation failed');this.code='MANAGED_SESSION_ERRORS';this.failures=failures;}
}
export const resolveStopHandoff=(j,b)=>b&&j?.v===1&&j.binding?.agentId===b.agentId&&j.binding.runId===b.runId&&j.binding.epoch===b.epoch?j.binding:undefined;
export const stopHandoffPath=(directory,sid)=>{managedPath(directory,sid);return path.join(directory,'terminal-writes','stop-'+sid+'.json');};
export async function readStopHandoff(directory,sid,b){const provided=b!==undefined,j=await readJson(stopHandoffPath(directory,sid));if(!j)return b;b??=await readJson(managedPath(directory,sid));return resolveStopHandoff(j,b)??(provided?b:undefined);}
function exitStopPanel(lines){
 const rows=lines.map(line=>line.trim()).filter(Boolean),tail=['\u276f 1. Exit and stop tasks','2. Move to background and exit','3. Stay','Enter to confirm \u00b7 Esc to cancel'];
 if(terminalState({lines}).box||tail.some((text,i)=>rows[rows.length-tail.length+i]!==text))return false;
 const at=rows.lastIndexOf('Background work is running');
 return at>=0&&rows[at+1]==='The following will stop when you exit:'&&rows.length-tail.length>at+2&&rows.slice(at+2,-tail.length).every(row=>/^shell \u00b7 \S/.test(row));
}
function bypassConfirmationPanel(lines){
 const rows=lines.map(line=>line.trim()).filter(Boolean);
 return !terminalState({lines}).box&&rows.at(-1)==='Enter to confirm \u00b7 Esc to cancel'&&rows.includes('WARNING: Claude Code running in Bypass Permissions mode')&&rows.some(row=>row.startsWith('By proceeding, you accept all responsibility'))&&rows.includes('\u276f No, exit')&&rows.includes('Yes, I accept');
}
export class ManagedOwner{
 constructor({directory,runtime,log}){Object.assign(this,{directory,runtime,log});this.loaded=new Set();this.stops=new Map();this.mcpStopWaits=new Map();this.pendingStops=new Set();this.stopRetries=new Map();this.intentArchiveRetries=new Map();this.stopJobs=new Map();this.handoffSeen=new Set();this.skippedIntents=new Set();this.nextCleanup=0;this.missingAgents=new Map();this.trustProbes=new Map();this.startupCaptures=new Map();this.now=Date.now;this.pause=ms=>new Promise(r=>setTimeout(r,ms));}
 async drain(){
  this.flushPendingStops();
  this.draining=true;
  const end=Date.now()+STOP_DRAIN_MS;
  while(this.stops.size&&Date.now()<end){this.retryStops();await Promise.race([...this.stops.values(),new Promise(r=>setTimeout(r,100))]);}
  this.closed=true;const pending=[...this.stopJobs.values()];
  if(pending.length){this.log('managed-stop-drain-deadline',{pending:pending.length,limitMs:STOP_DRAIN_MS});await Promise.race([Promise.all(pending.map(e=>e.handoff('协调器关闭，停止记录尚未完成'))),new Promise(r=>setTimeout(r,1000))]);}
 }
 clearWorkspaceTrust(b){
  this.trustProbes.delete(b.acpSessionId);
  delete b.trustPrompt;delete b.trustClearedAt;
 }
 withdrawWorkspaceTrust(b){
  if(!b.trustPrompt)return;
  delete b.trustPrompt;
  b.trustClearedAt=new Date(this.now()).toISOString();
 }
 async captureStartupFrame(client,b){
  const terminalId=b.terminalId;
  if(this.startupCaptures.get(terminalId)?.client===client)return null;
  const capture={client};
  this.startupCaptures.set(terminalId,capture);
  const work=Promise.resolve().then(()=>client.captureTerminal(terminalId,{stripAnsi:true})).catch(error=>{
   this.log('managed-trust-capture-failed',{sessionId:b.acpSessionId,runId:b.runId,code:error?.code});
   return null;
  }).finally(()=>{
   if(this.startupCaptures.get(terminalId)===capture)this.startupCaptures.delete(terminalId);
  });
  const last=b.trustPrompt?.lastObservedAt??b.trustPrompt?.detectedAt;
  const remaining=WORKSPACE_TRUST_OBSERVATION_TTL_MS-(this.now()-Date.parse(last));
  let timer;
  try{return await Promise.race([work,new Promise(resolve=>{
   timer=setTimeout(resolve,remaining>0?Math.min(2500,remaining):2500,null);
  })]);}finally{clearTimeout(timer);}
 }
 async probeWorkspaceTrust(client,b,capture){
  const now=this.now(),previous=this.trustProbes.get(b.acpSessionId);
  const prompt=b.trustPrompt?.runId===b.runId?b.trustPrompt:null;
  const expire=()=>{
   if(prompt&&!(this.now()-Date.parse(prompt.lastObservedAt??prompt.detectedAt)<WORKSPACE_TRUST_OBSERVATION_TTL_MS))this.withdrawWorkspaceTrust(b);
  };
  const canCapture=(capture||typeof client.captureTerminal==='function')&&!(previous?.runId===b.runId&&now<previous.at+1000);
  let frame;
  if(canCapture){
   this.trustProbes.set(b.acpSessionId,{runId:b.runId,at:now});
   frame=await (capture??this.captureStartupFrame(client,b));
  }
  const processState=(await workspaceTrustProcessState(this.directory,b,AbortSignal.timeout(2500)))?.state;
  if(processState!=='alive'){
   this.withdrawWorkspaceTrust(b);
   return processState;
  }
  if(frame?.error||!Array.isArray(frame?.lines)){
   expire();
   return processState;
  }
  const panel=parseWorkspaceTrustPanel(frame.lines,{cwd:b.cwd,repository:workspaceTrustRepositoryReference(b.cwd)});
  if(panel){
   const {workspacePath,repositoryPath,canAutomate}=panel;
   const observedAt=new Date(this.now()).toISOString();
   b.trustPrompt={runId:b.runId,epoch:b.epoch,terminalId:b.terminalId,workspacePath,repositoryPath,canAutomate,
    detectedAt:prompt?.detectedAt??observedAt,lastObservedAt:observedAt};
  }else this.withdrawWorkspaceTrust(b);
  return processState;
 }
 async persist(file,b,knownBefore){if(b.state!=='starting')this.clearWorkspaceTrust(b);const old=knownBefore!==undefined?knownBefore:await readJson(file);if(JSON.stringify(old)!==JSON.stringify(b))await atomicJson(file,b);}
 async deactivate(intent,{allowMissing=true}={}){const from=path.join(this.directory,'intents',intent.acpSessionId+'.json'),to=path.join(this.directory,'intents-done',intent.acpSessionId+'.json');await fs.mkdir(path.dirname(to),{recursive:true});try{await fs.rename(from,to);}catch(e){if(!allowMissing||e.code!=='ENOENT')throw e;}}
 deferIntentArchive(intent,reason,key,details={}){
  const sessionId=intent.acpSessionId,previous=this.intentArchiveRetries.get(sessionId);
  const same=previous?.reason===reason&&previous.key===key;
  const delay=same?Math.min(previous.delay*2,INTENT_ARCHIVE_RETRY_MAX_MS):INTENT_ARCHIVE_RETRY_MS;
  this.intentArchiveRetries.set(sessionId,{intent:JSON.stringify(intent),reason,key,delay,nextAt:this.now()+delay,attempts:same?previous.attempts+1:1});
  if(!same)this.log('managed-intent-archive-deferred',{sessionId,activateRequest:intent.activateRequest,reason,...details,retryMs:delay,previousAttempts:previous?.attempts});
 }
 async archiveBinding(b,state,save){let changed=false;for(const v of Object.values(state.bindings)){if(v.managed&&(v.agentId===b.agentId||v.runId===b.runId)&&!v.archived){v.archived=true;v.archivedAt=new Date().toISOString();changed=true;}}if(changed)await save();}
 stopWaitText(wait,b,over){
  const label=wait.deactivate?'归档':'停止',method=wait.rpcMethod?'（'+wait.rpcMethod+'）':'';
  return over?`Claude 的工具调用已经超过 ${Math.round(MCP_STOP_WAIT_LIMIT_MS/60000)} 分钟仍未返回，${label}还没有完成（会话状态：${b.state}）。会话仍在等待，不会自动结束，也不会改动这次调用；可以打开终端手动处理，或等调用返回后自动完成${label}。`
   :`Claude 正在等一个工具调用返回${method}，结束后会自动完成${label}；如需立刻结束，可打开终端手动处理。`;
 }
 failRecovery(b,fallback='Recovery startup failed'){delete b.recoveryStart;if(b.recoveryRestart?.status==='pending'){b.recoveryRestart.status='failed';b.recoveryRestart.error=b.error??fallback;}}
 findTerminal(terminals,b){return terminals.find(t=>(t.id===b.terminalId||b.launchName&&t.name===b.launchName)&&t.workspaceId===(b.terminalWorkspaceId??b.workspaceId));}
 matchesRunReg(reg,b){return reg?.managedAgentId===b.agentId&&reg?.managedSessionId===b.acpSessionId&&reg?.runId===b.runId;}
 sameKeys(a,b,keys){return !!a&&!!b&&keys.every(k=>a[k]===b[k]);}
 async listTerminals(client){const r=await client.listTerminals();if(r?.error||!Array.isArray(r?.terminals))throw Error(r?.error??'终端查询失败');return r.terminals;}
 clearDirectKeys(sid,...refs){const seen=new Set();for(const ref of refs)if(ref&&!seen.has(ref.path)){seen.add(ref.path);removeDirectKey(this.runtime.nativeMcpPrivateRoot,sid,ref);}}
 makeStopWait(wait,b,overLimit){return {...(b.stopWait??{}),version:1,since:new Date(wait.since).toISOString(),limitMs:MCP_STOP_WAIT_LIMIT_MS,attemptId:wait.attemptId,rpcMethod:wait.rpcMethod,state:b.state,overLimit};}
 countLog(event,key,details){return typeof this.log.count==='function'?this.log.count(event,key,details):this.log(event,{...details,key,count:1});}
 async deferStopForMcp(b,file,{deactivate=true,rows=inflightMcpReceipts(this.directory,b.acpSessionId)}={}){
  const sid=b.acpSessionId,existing=this.mcpStopWaits.get(sid);
  if(!rows.length){
   if(!existing){if(b.notice?.kind==='stop-waiting-mcp'){delete b.notice;await this.persist(file,b);}return false;}
   this.mcpStopWaits.delete(sid);
   if(b.stopWait)b.stopWait.settledAt=new Date(this.now()).toISOString();
   if(b.notice?.kind==='stop-waiting-mcp')delete b.notice;
   await this.persist(file,b);
   this.log('managed-stop-mcp-wait-settled',{sessionId:sid,runId:b.runId,attemptId:existing.attemptId,rpcMethod:existing.rpcMethod,waitedMs:this.now()-existing.since,overLimit:existing.over});
   return false;
  }
  const key=rows.map(row=>row.attemptId+':'+row.phase).sort().join(','),first=existing??rows[0];
  const persisted=b.stopWait?.attemptId===first.attemptId&&Number.isFinite(Date.parse(b.stopWait.since))?Date.parse(b.stopWait.since):null;
  let wait=existing;
  if(!wait){
   wait={since:persisted??this.now(),key,attemptId:first.attemptId,rpcMethod:first.rpcMethod??null,deactivate,over:false,noticeId:'stop-wait-mcp:'+sid+':'+b.runId+':'+first.attemptId};
   this.mcpStopWaits.set(sid,wait);b.stopWait=this.makeStopWait(wait,b,false);
   this.countLog('managed-stop-mcp-wait',sid,{sessionId:sid,runId:b.runId,attemptId:wait.attemptId,rpcMethod:wait.rpcMethod,state:b.state,limitMs:MCP_STOP_WAIT_LIMIT_MS});
  }else if(wait.key!==key)wait.key=key;
  const over=this.now()-wait.since>=MCP_STOP_WAIT_LIMIT_MS;
  if(over&&!wait.over){
   wait.over=true;b.stopWait=this.makeStopWait(wait,b,true);
   this.countLog('managed-stop-mcp-wait-over',sid,{sessionId:sid,runId:b.runId,attemptId:wait.attemptId,rpcMethod:wait.rpcMethod,state:b.state,waitedMs:this.now()-wait.since});
  }
  const noticeId=wait.noticeId+(over?':over':''),restoreStopWait=!b.stopWait||b.stopWait.attemptId!==wait.attemptId;
  if(restoreStopWait)b.stopWait=this.makeStopWait(wait,b,over);
  if(b.notice?.id!==noticeId||restoreStopWait){
   b.notice={id:noticeId,kind:'stop-waiting-mcp',text:this.stopWaitText(wait,b,over)};
   await this.persist(file,b);
  }
  return true;
 }
 scheduleStop(client,b,terminals,state,save,intent,file,deactivate=true,{lease,recoveryResume=false}={}){
  const sid=b.acpSessionId;
  assertNativeRunBookkeepingAllowed(this.directory,sid);
  if(lease)assertNativeRunLease({directory:this.directory,sessionId:sid},lease);
  if(this.stops.has(sid)||this.closed)return;
  // Archiving a live session is not a run change. Wait for the original MCP
  // request to settle, but make the wait visible and do not re-enter stop
  // attempts on every coordinator tick.
  if(deactivate&&!['archived','close-timeout'].includes(b.state)){
   const rows=inflightMcpReceipts(this.directory,sid);
   if(rows.length||this.mcpStopWaits.has(sid)){
    void this.deferStopForMcp(b,file,{deactivate,rows}).catch(error=>this.log('managed-stop-wait-error',{sessionId:sid,error:String(error)}));
    if(rows.length)return;
   }
  }
  // Before D6, the bridge used a non-explicit restart only for option changes.
  const optionsRestart=!deactivate&&!recoveryResume&&intent.restartExplicit!==true&&(intent.restartReason==='options'||intent.restartReason===undefined);
  this.updateStopContext(client,terminals);
  const stopIdentity=Object.freeze(Object.fromEntries(['agentId','acpSessionId','runId','epoch','terminalId'].map(key=>[key,b[key]]))),restartRequest=intent.restartRequest,restartTarget=intent.restartTarget?structuredClone(intent.restartTarget):null;
  const stopUnavailable=cause=>Object.assign(new Error('Current stop identity or connection unconfirmed',{cause}),{code:'MANAGED_STOP_IDENTITY_UNAVAILABLE',stage:'identity'});
  const checkStopOwner=async()=>{
   const current=await readJson(file),currentIntent=await readJson(path.join(this.directory,'intents',sid+'.json'));
   const superseded=()=>Object.assign(Error('Stop request no longer owns the current run'),{code:'MANAGED_STOP_SUPERSEDED'});
   if(!current||Object.keys(stopIdentity).some(key=>current[key]!==stopIdentity[key])||!currentIntent||currentIntent.agentId!==stopIdentity.agentId||currentIntent.acpSessionId!==sid)throw superseded();
   if(!deactivate&&recoveryResume&&(currentIntent.resumeRequest!==intent.resumeRequest||currentIntent.noticeAck!==b.notice?.id))throw superseded();
   if(!deactivate&&!recoveryResume&&(!restartRequest||currentIntent.restartRequest!==restartRequest||restartTarget&&JSON.stringify(currentIntent.restartTarget??null)!==JSON.stringify(restartTarget)))throw superseded();
   return superseded;
  };
  const validateStop=async()=>{
   const superseded=await checkStopOwner(),current=this.stopContext;
   const confirmed=()=>{if(this.stopContext!==current||current?.client?.isConnected!==true)throw stopUnavailable(Object.assign(Error('Stop client changed or disconnected'),{code:'STOP_CONTEXT_CHANGED'}));};
   confirmed();
   if(deactivate||recoveryResume){
    let response;try{if(typeof current.client.fetchAgent!=='function')throw Error('fetchAgent unavailable');response=await current.client.fetchAgent({agentId:stopIdentity.agentId});if(response?.error)throw response.error;}
    catch(cause){throw stopUnavailable(cause);}
    confirmed();await checkStopOwner();confirmed();
    // The official SDK returns exactly null for a successful not-found reply.
    // Undefined/empty/malformed replies are never deletion evidence.
    if(response!==null){if(!response?.agent)throw stopUnavailable(Error('Agent identity response missing'));const agent=response.agent;if(agent.id!==stopIdentity.agentId||agent.provider!=='terminal-claude'||terminalSessionId(agent.persistence)!==sid||(deactivate?!agent.archivedAt:!!agent.archivedAt))throw superseded();}
   }
   return current;
  };
  const recoveryPending=!!b.recoveryStart||b.recoveryRestart?.status==='pending';delete b.recoveryStart;
  if(b.recoveryRestart?.status==='pending'){b.recoveryRestart.status='failed';b.recoveryRestart.error='Recovery startup interrupted by stop';}
  const controller=new AbortController(),journal=stopHandoffPath(this.directory,sid),leaseBusy=e=>e?.message==='Terminal write lease busy';
  const persistStop=async()=>{if(entry.finished||this.closed)return;const current=await readJson(file);if(current?.runId===b.runId&&!current.recoveryRestart&&b.recoveryRestart?.status!=='failed')delete b.recoveryRestart;await this.persist(file,b);};
  let resolve,prepared=!recoveryPending,stopFinished=false,actualStopped=false,needsSave=false,terminalAt,removedKey,phase='identity';
  const finish=()=>{entry.finished=true;this.pendingStops.delete(entry);this.stopRetries.delete(sid);this.stopJobs.delete(sid);this.stops.delete(sid);resolve();};
  const failure=error=>{b.state='close-timeout';if(phase==='identity'){b.stopFailure={stage:'identity',code:entry.lastError?.code??'MANAGED_STOP_UNCONFIRMED',causeCode:entry.lastError?.cause?.code??null};b.error='身份核验/连接未确认，未执行停止：'+b.stopFailure.code;}else b.error='退出失败：'+error;b.notice={id:randomUUID(),operationId:!deactivate?intent.restartRequest:undefined,text:b.error};};
  const entry={nextAt:0,attempt:0,finished:false,handoff:(reason,locked=false)=>{
   try{assertNativeRunChangeAllowed({directory:this.directory,sessionId:sid});}catch(error){this.log('managed-stop-blocked',{sessionId:sid,code:error.code});finish();return Promise.resolve();}
   if(entry.ending)return entry.ending;controller.abort(Error(reason));
   const writeHandoff=async()=>{if(actualStopped){b.state='archived';b.nativeArchived=deactivate;b.terminalAt=terminalAt;b.lastActivation=intent.activateRequest;b.notice={id:randomUUID(),kind:'stop-persist-failed',text:'终端已停止，记录收尾失败：'+reason+'；待下一代协调器接手。'};}else failure(reason);
    this.clearWorkspaceTrust(b);
    try{await atomicJson(journal,{v:1,binding:{...b},intent:{...intent},deactivate,stopped:actualStopped,attempts:entry.attempt,reason,at:new Date().toISOString()});this.handoffSeen.add(journal);this.log('managed-stop-handoff',{sessionId:sid,runId:b.runId,state:b.state,journal,reason});}catch(e){this.log('managed-stop-handoff-error',{sessionId:sid,error:String(e)});}finally{finish();}
   };
   entry.ending=(locked?writeHandoff():withNativeRunChange({directory:this.directory,sessionId:sid},writeHandoff)).catch(error=>{this.log('managed-stop-handoff-blocked',{sessionId:sid,code:error.code??'HANDOFF_FAILED'});finish();});return entry.ending;
  },run:()=>{
   entry.active=attempt().catch(async e=>{if(entry.ending||entry.finished)return;entry.lastError=e;const eligible=leaseBusy(e)||e.code==='MANAGED_STOP_IDENTITY_UNAVAILABLE'||actualStopped;
    if(e.code==='MANAGED_STOP_SUPERSEDED'){this.log('managed-stop-superseded',{sessionId:sid,runId:stopIdentity.runId});finish();return;}
    if(!eligible||entry.attempt>=STOP_RETRY_LIMIT||this.closed){await entry.handoff(String(e));return;}
    entry.nextAt=this.now()+STOP_RETRY_MS;this.stopRetries.set(sid,entry);this.log('managed-stop-retry',{sessionId:sid,runId:b.runId,phase,attempt:++entry.attempt,retryMs:STOP_RETRY_MS,error:String(e)});
   });
  }};
  const attempt=()=>runChangeLease(this.directory,sid,async()=>{
   phase='identity';const currentContext=await validateStop();
   if(entry.ending||entry.finished||this.closed)return;
   if(this.draining&&!stopFinished){await entry.handoff('协调器关闭，停止尚未完成',true);return;}
   if(!prepared){phase='receipt';try{await persistStop();}catch(e){if(entry.ending||entry.finished)return;this.log('managed-stop-receipt-deferred',{sessionId:sid,runId:b.runId,error:String(e)});if(b.terminalId&&!(b.directMcp&&optionsRestart))beginArchive(this.directory,b.terminalId,b.runId);}prepared=true;}
   if(entry.ending||entry.finished||this.closed)return;
   if(!stopFinished){
    await checkStopOwner();if(this.stopContext!==currentContext||currentContext.client.isConnected!==true)throw stopUnavailable(Error('Stop client changed'));
    phase='stop';delete b.stopFailure;try{removedKey=await this.stop(currentContext.client,b,currentContext.terminals,{reason:optionsRestart?'options':'stop',explicitRestart:!deactivate&&intent.restartExplicit===true,operationId:!deactivate?intent.restartRequest:undefined,signal:controller.signal});}
    catch(e){if(entry.ending||entry.finished)return;if(leaseBusy(e))throw e;failure(e.message??String(e));this.log('managed-stop-error',{sessionId:sid,error:b.error});}
    if(entry.ending||entry.finished||this.closed)return;stopFinished=true;actualStopped=b.state==='archived';terminalAt=new Date().toISOString();
    if(optionsRestart&&b.optionsRestartCancelled?.requestId===restartRequest){
     const current=await readJson(path.join(this.directory,'intents',sid+'.json'));
     if(current?.restartRequest===restartRequest&&current.optionsRevision===intent.optionsRevision){current.pendingOptions={...b.effectiveOptions};await atomicJson(path.join(this.directory,'intents',sid+'.json'),current);}
     b.pendingOptions=current?.pendingOptions??b.effectiveOptions;
     b.optionsRestartCancelled.optionsRevision=intent.optionsRevision;
    }
    if(b.state==='close-timeout'&&!b.notice)b.notice={id:randomUUID(),operationId:!deactivate?intent.restartRequest:undefined,text:b.error??'退出失败，请检查终端'};
   }
   if(actualStopped&&deactivate){
    this.clearDirectKeys(sid,...[b.directMcp,intent.directMcp].filter(ref=>ref?.path!==removedKey));
    if(b.directMcp)b.retiredDirectMcp=b.directMcp;
    delete b.directMcp;
   }
   phase='finalize';if(actualStopped){if(b.stopWait){this.log('managed-stop-mcp-wait-finished',{sessionId:sid,runId:b.runId,attemptId:b.stopWait.attemptId,rpcMethod:b.stopWait.rpcMethod,waitedMs:this.now()-(Date.parse(b.stopWait.since)||this.now()),overLimit:!!b.stopWait.overLimit});delete b.stopWait;}if(b.notice?.kind==='stop-waiting-mcp')delete b.notice;this.cleanupRunInteractions(b);b.nativeArchived=deactivate;b.terminalAt=terminalAt;b.lastActivation=intent.activateRequest;if(needsSave){await save();needsSave=false;}await this.archiveBinding(b,state,async()=>{needsSave=true;await save();needsSave=false;});}
   phase='persist';await persistStop();if(entry.ending||entry.finished||this.closed)return;
   phase='deactivate';const current=await readJson(path.join(this.directory,'intents',sid+'.json'));if(actualStopped&&deactivate&&current&&current.activateRequest===intent.activateRequest&&current.resumeRequest===intent.resumeRequest)await this.deactivate(intent);
   await unlinkIfExists(journal);finish();
  },{signal:controller.signal});
  const task=new Promise(done=>resolve=done);this.stops.set(sid,task);this.stopJobs.set(sid,entry);if(lease)this.pendingStops.add(entry);else entry.run();
 }
 flushPendingStops(){for(const entry of this.pendingStops){this.pendingStops.delete(entry);if(!entry.finished&&!this.closed)entry.run();}}
 updateStopContext(client,terminals){if(this.stopContext?.client===client)this.stopContext.terminals=terminals;else this.stopContext={client,terminals};}
 retryStops(client,terminals){if(client)this.updateStopContext(client,terminals);for(const [sid,entry]of this.stopRetries){if(this.now()<entry.nextAt)continue;this.stopRetries.delete(sid);this.log('managed-stop-retry-attempt',{sessionId:sid,attempt:entry.attempt});entry.run();}}
 async recoverStops(terminals,state,save){
  const dir=path.join(this.directory,'terminal-writes');
  let names;try{names=await fs.readdir(dir);}catch(e){if(e.code==='ENOENT')return;throw e;}
  names=names.filter(name=>/^stop-terminal-[a-zA-Z0-9-]+\.json$/.test(name)&&!this.handoffSeen.has(path.join(dir,name))).sort();
  if(!names.length)return;
  const pivot=names.findIndex(name=>name>this.lastStopHandoff);
  const candidates=pivot>0?[...names.slice(pivot),...names.slice(0,pivot)]:names;
  for(const name of candidates.slice(0,32)){
   this.lastStopHandoff=name;
   const journal=path.join(dir,name);
   this.handoffSeen.add(journal);
   try{
    const j=await readJson(journal),b=j?.binding;
    if(j?.v!==1||!b)throw Error('Invalid stop handoff');
    const sid=b.acpSessionId,file=managedPath(this.directory,sid);
    await withNativeRunChange({directory:this.directory,sessionId:sid},async()=>{
     const current=await readJson(file);
     if(name!=='stop-'+sid+'.json'||!current||!this.matchesIntent(state,j.intent,sid+'.json',current)||
        !this.matchesIntent(state,b,sid+'.json',current)||current.runId!==b.runId||current.epoch!==b.epoch)return;
     if(!j.stopped&&!terminals.some(t=>t.id===b.terminalId)){
      b.state='archived';b.nativeArchived=j.deactivate;b.terminalAt=new Date().toISOString();
      b.lastActivation=j.intent.activateRequest;b.notice=null;b.error=null;
     }
     if(j.stopped&&b.notice?.kind==='stop-persist-failed')b.notice=null;
     if(!current.recoveryRestart&&b.recoveryRestart?.status!=='failed')delete b.recoveryRestart;
     const intent=await readJson(path.join(this.directory,'intents',sid+'.json'));
     const deactivate=b.state==='archived'&&j.deactivate&&this.matchesIntent(state,intent,sid+'.json',b)&&
       intent.activateRequest===j.intent.activateRequest&&intent.resumeRequest===j.intent.resumeRequest;
     if(b.state==='archived'){
      if(b.directMcp)await this.archiveTerminalQueue(b);
      if(deactivate){
       this.clearDirectKeys(sid,b.directMcp?.path===current.directMcp?.path?b.directMcp:null,j.intent.directMcp?.path===intent.directMcp?.path?j.intent.directMcp:null);
       if(b.directMcp)b.retiredDirectMcp=b.directMcp;
       delete b.directMcp;
      }
      await this.archiveBinding(b,state,save);
     }
     await this.persist(file,b);
     if(deactivate)await this.deactivate(j.intent);
     await fs.unlink(journal);
     this.log('managed-stop-handoff-applied',{sessionId:sid,runId:b.runId,state:b.state});
    },{waitMs:0});
   }catch(error){
    this.handoffSeen.delete(journal);
    this.log('managed-stop-handoff-pending',{journal,error:String(error)});
   }
  }
 }
 cleanupRunInteractions(binding){
  const reg=verifiedMaintenanceRun(this.directory,binding.runId);
  if(reg&&reg.managedSessionId===binding.acpSessionId&&reg.managedAgentId===binding.agentId)cleanupInteractions(this.directory,binding.runId,reg);
 }
 async rejectsRebuiltIntent(state,binding,intent){
  if(!state.unprovenBindings||identifiesManagedSession(binding,intent))return false;
  if(binding||intent.recoveryRequired||intent.resumeRequest||intent.restartRequest||intent.takeoverRequest||intent.directClosed)return true;
  return hasRebuildTrace(this.directory,state.preRebuildFiles,intent,this.log);
 }
 matchesIntent(state,intent,name,b){
  if(!validRegistrationId(intent?.agentId)||!/^terminal-[a-zA-Z0-9-]+$/.test(intent.acpSessionId??'')||
     name!==intent.acpSessionId+'.json'||b&&(b.acpSessionId!==intent.acpSessionId||b.agentId!==intent.agentId))return false;
  const projection=b?.terminalId&&state.bindings?.[b.terminalId];
  if(projection&&(projection.managed!==true||projection.agentId!==intent.agentId||
     projection.workspaceId&&b.workspaceId&&projection.workspaceId!==b.workspaceId||
     projection.acpSessionId&&projection.acpSessionId!==intent.acpSessionId))return false;
  for(const row of [...Object.values(state.bindings??{}),...(state.history??[])]){
   if(row?.acpSessionId!==intent.acpSessionId&&row?.agentId!==intent.agentId&&(!b?.runId||row?.runId!==b.runId))continue;
   if(row.managed!==true||row.agentId!==intent.agentId||row.acpSessionId&&row.acpSessionId!==intent.acpSessionId||
      b?.workspaceId&&row.workspaceId&&row.workspaceId!==b.workspaceId)return false;
  }
  return true;
 }
 acceptsIntent(state,intent,name,b){
  if(this.matchesIntent(state,intent,name,b))return true;
  this.reportIntentConflict(name);
  return false;
 }
 reportIntentConflict(name){
  if(!this.skippedIntents.has(name)){
   this.skippedIntents.add(name);
   this.log('managed-identity-conflict',{file:name});
  }
 }
 async sweepForeground(){
  const directory=path.join(this.directory,'foreground');
  let entries;
  try{entries=await fs.readdir(directory,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return;throw error;}
  for(const entry of entries){
   if(!entry.isFile()||!/^[a-f0-9-]{36}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(entry.name))continue;
   const file=path.join(directory,entry.name);
   try{
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.nlink!==1)continue;
    let row;
    if(entry.name.endsWith('.json')){
     try{row=await readJson(file);}catch(error){if(!(error instanceof SyntaxError))throw error;}
    }
    const alive=await foregroundWorkAlive(row,stat.mtimeMs,this.log);
    if(alive??Date.now()-stat.mtimeMs<2000)continue;
    const latest=await fs.lstat(file);
    if(!latest.isFile()||latest.nlink!==1||latest.dev!==stat.dev||latest.ino!==stat.ino||latest.mtimeMs!==stat.mtimeMs)continue;
    await fs.unlink(file);
   }catch(error){if(error.code!=='ENOENT')this.log('foreground-cleanup-error',{code:error.code??'INVALID_RECORD'});}
  }
 }
 async cleanup(state,save,terminals=[]){
  try{await this.sweepForeground();}catch(error){this.log('foreground-cleanup-error',{code:error.code??'INVALID_RECORD'});}
  const sessions=new Set(),blocked=error=>this.log('managed-cleanup-blocked',{code:error.code??'CLEANUP_FAILED',error:String(error)});
  for(const sub of ['managed','intents','intents-done','native-send-receipts']){
   let names;try{names=await fs.readdir(path.join(this.directory,sub));}catch(error){
    if(error.code==='ENOENT')continue;
    if(sub!=='intents-done')throw error;
    // A blocked archive destination must not prevent the intent scan.
    blocked(error);return;
   }
   for(const name of names)sessions.add(sub==='native-send-receipts'?name:name.replace(/\.json$/,''));
  }
  const ordered=[...sessions].sort();
  const locked=index=>index===ordered.length?this.cleanupLocked(state,save,terminals):recoveryLease(this.directory,ordered[index],()=>locked(index+1));
  try{return await locked(0);}catch(error){blocked(error);}
 }
 async cleanupLocked(state,save,terminals=[]){
  const now=Date.now(),cutoff=now-7*86400000,removedRuns=new Set(),liveRuns=new Set();
  const archived=[],retiredAgentIds=[],retiring=new Set(),managedRecords=[];
  for(const n of await readdirOrEmpty(path.join(this.directory,'managed'))){
   const file=path.join(this.directory,'managed',n),b=await readJson(file);
   if(!b||b.v!==1||!this.matchesIntent(state,b,n))continue;
   managedRecords.push({n,b});
   if(terminals.some(t=>t.id===b.terminalId)){liveRuns.add(b.runId);continue;}
   if(b.state!=='archived'||b.nativeArchived===false)continue;
   archived.push({n,file,b,at:b.terminalAt?Date.parse(b.terminalAt):(await fs.stat(file)).mtimeMs});
  }
  const retained=new Set(retainedArchives(archived,now).map(r=>r.n));
  for(const item of archived){
   if(retained.has(item.n))continue;
   const sid=item.n.slice(0,-5);
   try{
    const access=await readRecoveryAccess(this.directory,sid);if(access.accessedAt&&now-access.accessedAt<30000)continue;
    const current=await readJson(item.file);if(JSON.stringify(current)!==JSON.stringify(item.b))continue;
    const active=await readJson(path.join(this.directory,'intents',item.n));
    const done=await readJson(path.join(this.directory,'intents-done',item.n));
    if([active,done].some(intent=>intent&&!this.matchesIntent(state,intent,item.n,current)))continue;
    if(current.runId)removedRuns.add(current.runId);if(current.v===1&&current.acpSessionId===sid&&current.nativeArchived===true&&validRegistrationId(current.agentId))retiredAgentIds.push(current.agentId);retiring.add(item.n);
    for(const sub of ['intents','intents-done']){
     const target=path.join(this.directory,sub,item.n),intent=await readJson(target);
     if(intent&&this.matchesIntent(state,intent,item.n,current))await unlinkIfExists(target);
    }
    if(!access.issuedOpen)await unlinkIfExists(path.join(this.directory,'recovery-access',item.n));
   }catch(e){this.log('managed-cleanup-skipped',{sessionId:sid,error:String(e)});}
  }
  for(const n of await readdirOrEmpty(path.join(this.directory,'launch'))){if(!n.endsWith('.json'))continue;const f=path.join(this.directory,'launch',n),j=await readJson(f);const owner=verifiedMaintenanceRun(this.directory,j?.runId);
   if(!owner||owner.managedAgentId!==j.agentId||j.acpSessionId&&j.acpSessionId!==owner.managedSessionId||
      !['.json','.exit.json','.started.json'].some(ext=>n===j.runId+ext)||liveRuns.has(j.runId))continue;const receipt=n.endsWith('.exit.json')?j:await readJson(path.join(this.directory,'launch',j.runId+'.exit.json'));if(removedRuns.has(j.runId)||Date.parse(receipt?.exitedAt??j.startedAt)<cutoff){removedRuns.add(j.runId);await unlinkIfExists(f);}}
  for(const n of await readdirOrEmpty(path.join(this.directory,'terminal-writes'))){if(!n.endsWith('.archive'))continue;const f=path.join(this.directory,'terminal-writes',n),a=await readJson(f);const owner=verifiedMaintenanceRun(this.directory,a?.runId);if(owner&&owner.terminalId+'.archive'===n&&!liveRuns.has(a?.runId)&&(removedRuns.has(a?.runId)||(await fs.stat(f)).mtimeMs<cutoff))await unlinkIfExists(f);}
  for(const n of await readdirOrEmpty(path.join(this.directory,'intents-done'))){const f=path.join(this.directory,'intents-done',n);if(!/^terminal-[a-zA-Z0-9-]+\.json$/.test(n)||(await fs.stat(f)).mtimeMs>=cutoff)continue;
   const owner=await readJson(path.join(this.directory,'managed',n)),intent=await readJson(f);
   if(owner&&this.matchesIntent(state,intent,n,owner))await unlinkIfExists(f);}
  const records=managedRecords.filter(({n})=>n.endsWith('.json')&&!retiring.has(n)).map(({b})=>b);
  await cleanupAttachments(this.directory,{records,bindings:state.bindings,retiredAgentIds,now,log:this.log});
  let changed=false;for(const [id,b]of Object.entries(state.bindings)){if(b?.managed===true&&b.archived&&Date.parse(b.archivedAt)<cutoff&&verifiedMaintenanceRun(this.directory,b.runId)?.terminalId===id){delete state.bindings[id];changed=true;}}if(changed)await save();
  for(const name of retiring)await unlinkIfExists(path.join(this.directory,'managed',name));
 }
 async tick(client,terminals,state,save){
  this.updateStopContext(client,terminals);this.retryStops(client,terminals);await this.recoverStops(terminals,state,save);
  if(Date.now()>=this.nextCleanup){await this.cleanup(state,save,terminals);this.nextCleanup=Date.now()+6*3600000;}
  const dir=path.join(this.directory,'intents');let names=[];try{names=await fs.readdir(dir);}catch(e){if(e.code!=='ENOENT')throw e;}
  if(this.intentArchiveRetries.size||this.skippedIntents.size||this.trustProbes.size){
   const present=new Set(names);
   for(const name of this.skippedIntents)if(!present.has(name))this.skippedIntents.delete(name);
   for(const sid of this.intentArchiveRetries.keys())if(!present.has(sid+'.json'))this.intentArchiveRetries.delete(sid);
   for(const sid of this.trustProbes.keys())if(!present.has(sid+'.json'))this.trustProbes.delete(sid);
  }
  names=names.filter(n=>n.endsWith('.json')).sort();const offset=(this.cursor??0)%Math.max(names.length,1);const batch=[...names.slice(offset),...names.slice(0,offset)].slice(0,32);this.cursor=offset+batch.length;
  const failures=[];
  try{for(const name of batch){let sessionId;try{
   const intentFile=path.join(dir,name);
   let intentRes=null,intent=null,preReadUnstable=false;
   try{
    intentRes=await readJsonCached(intentFile);
    intent=intentRes.value;
   }catch(error){
    if(error?.code!=='JSON_READ_UNSTABLE')throw error;
    const match=/^(terminal-[a-zA-Z0-9-]+)\.json$/.exec(name);
    if(!match)throw error;
    sessionId=match[1];
    preReadUnstable=true;
   }
   if(!preReadUnstable){
    if(!this.acceptsIntent(state,intent,name))continue;
    sessionId=intent.acpSessionId;
   }
   const file=managedPath(this.directory,sessionId);
   const stopFile=stopHandoffPath(this.directory,sessionId);
   let bindingRes=null,stopRes=null;
   if(!preReadUnstable){
    try{
     bindingRes=await readJsonCached(file);
     stopRes=await readJsonCached(stopFile);
    }catch(error){
     if(error?.code!=='JSON_READ_UNSTABLE')throw error;
     preReadUnstable=true;
    }
   }
   let b=bindingRes?.value??null;
   if(!preReadUnstable){
    b=resolveStopHandoff(stopRes.value,b)??b;
    if(await this.rejectsRebuiltIntent(state,b,intent)){this.reportIntentConflict(name);continue;}
    if(!this.acceptsIntent(state,intent,name,b)||this.stops.has(sessionId))continue;
   }else if(this.stops.has(sessionId)){continue;}
   if(!preReadUnstable&&intentRes.ordinary&&bindingRes.ordinary&&!stopRes.stat&&!stopRes.value&&b&&b.state==='running'&&!this.intentArchiveRetries.has(sessionId)&&!this.mcpStopWaits.has(sessionId)&&!intent.directClosed&&
      !b.recoveryStart&&b.recoveryRestart?.status!=='pending'&&!b.pendingRestartNotice&&!['bypass-confirmation-required','startup-process-exited'].includes(b.notice?.kind)&&
      b.recoverySourceRunId===undefined&&b.previousRunId===undefined&&b.startActivation===undefined&&
      !(intent.restartRequest&&intent.restartRequest!==b.lastRestartRequest)&&
      !(intent.resumeRequest&&intent.resumeRequest!==b.lastResumeRequest)&&
      !(intent.directMcp&&intent.directRestart===intent.activateRequest&&b.directMcp?.path!==intent.directMcp.path)){
    const terminal=this.findTerminal(terminals,b);
    if(terminal&&terminal.id===b.terminalId){
     const regFile=registrationPath(this.directory,b.terminalId);
     let regRes=null;
     try{regRes=await readJsonCached(regFile);}catch{}
     const reg=regRes?.ordinary?regRes.value:null;
     const identity=this.matchesRunReg(reg,b);
     if(identity&&!reg.ended){
      const nextProj={...state.bindings[b.terminalId],agentId:b.agentId,runId:b.runId,lastStartId:reg.startId,workspaceId:b.workspaceId,createdAt:b.startedAt,archived:false,managed:true};
      if(JSON.stringify(state.bindings[b.terminalId])===JSON.stringify(nextProj)&&(!reg.sessionId||b.claudeSessionId===reg.sessionId)&&b.transcriptPath===reg.transcriptPath){
       let agent,project,fetched=false;
       try{const response=await client.fetchAgent({agentId:intent.agentId});if(response?.error)throw Error(response.error);agent=response?.agent;project=response?.project;fetched=true;}catch{}
       if(fetched&&agent&&!agent.archivedAt&&agent.id===intent.agentId&&agent.provider==='terminal-claude'&&terminalSessionId(agent.persistence)===sessionId){
        const expectedTitle=agent.title??agent.id.slice(0,20);
        const expectedWs=project?.workspaceName??b.workspaceName??path.basename(agent.cwd);
        const expectedOpts=intent.pendingOptions??intent.options;
        if(b.title===expectedTitle&&b.workspaceName===expectedWs&&JSON.stringify(b.pendingOptions)===JSON.stringify(expectedOpts)&&!legacyOperationBlocks(this.directory,sessionId)){
         const [iAfter,bAfter,sAfter,rAfter]=await Promise.all([statFile(intentFile),statFile(file),statFile(stopFile),statFile(regFile)]);
         if(isOrdinaryStat(iAfter)&&isOrdinaryStat(bAfter)&&!sAfter&&isOrdinaryStat(rAfter)&&sameStat(intentRes.stat,iAfter)&&sameStat(bindingRes.stat,bAfter)&&sameStat(stopRes.stat,sAfter)&&sameStat(regRes.stat,rAfter)){
          this.missingAgents.delete(sessionId);
          this.skippedIntents.delete(name);
          continue;
         }
        }
       }
      }
     }
    }
   }
   try{await bookkeepingLease(this.directory,sessionId,async lease=>{
    intent=(await readJsonCached(intentFile)).value;if(!intent?.agentId)return;
    if(!this.acceptsIntent(state,intent,name)||intent.acpSessionId!==sessionId)return;
    const freshBinding=(await readJsonCached(file)).value;
    b=await readStopHandoff(this.directory,sessionId,freshBinding);
    if(await this.rejectsRebuiltIntent(state,b,intent)){this.reportIntentConflict(name);return;}
    if(!this.acceptsIntent(state,intent,name,b))return;
    await this.tickBinding(client,terminals,state,save,intent,file,b,lease);
   });}catch(error){
    if(!blockedRunCodes.has(error.code))throw error;
    this.log('managed-run-blocked',{sessionId,code:error.code});
   }
  }catch(error){if(blockedRunCodes.has(error.code))this.log('managed-run-blocked',{sessionId,code:error.code});else{failures.push({sessionId,file:name,error});this.log('managed-session-error',{sessionId,file:name,code:error.code??'MANAGED_SESSION_ERROR',name:error.name});}}}}
  finally{this.flushPendingStops();}
  if(failures.length)throw new ManagedSessionErrors(failures);
 }
 async #createStartingTerminal(client,b,file,job,spec){
  await atomicJson(job,spec);await this.persist(file,b);
  let response;
  try{
   response=await client.createTerminal(b.cwd,b.launchName,undefined,{workspaceId:b.terminalWorkspaceId,command:process.execPath,args:[path.join(import.meta.dirname,'managed-launcher.mjs'),job]});
  }catch(error){
   this.log('managed-create-unconfirmed',{agentId:b.agentId,runId:b.runId,code:error?.code});return;
  }
  if(response?.error||!validRegistrationId(response?.terminal?.id)){this.log('managed-create-unconfirmed',{agentId:b.agentId,runId:b.runId});return;}
  b.terminalId=response.terminal.id;if(b.recoveryStart)b.recoveryStart.terminalId=b.terminalId;
  await this.persist(file,b);await this.#renameStartedTerminal(client,b);
  this.log('managed-started',{agentId:b.agentId,terminalId:b.terminalId,runId:b.runId,args:spec.args});
 }
 async #renameStartedTerminal(client,b){
  try{
   const response=await client.renameTerminal({terminalId:b.terminalId,title:b.terminalName});if(response?.error)throw Error(response.error);
  }catch(error){this.log('managed-rename-unconfirmed',{agentId:b.agentId,runId:b.runId,terminalId:b.terminalId,code:error?.code});}
 }
 acceptsStartupRecord(b,reg){
  return reg?.v===1&&reg.terminalId===b.terminalId&&matchesStartingRegistration(b,reg)&&reg.sessionStart&&!reg.ended&&
   typeof reg.sessionId==='string'&&typeof reg.transcriptPath==='string'&&path.isAbsolute(reg.transcriptPath)&&
   Array.isArray(reg.sessions)&&reg.sessions.some(s=>s?.sessionId===reg.sessionId&&s.transcriptPath===reg.transcriptPath)&&
   (b.freshSession||b.claudeSessionId===reg.sessionId);
 }
 async matchesStartupJob(b){
  const job=await readJson(path.join(this.directory,'launch',b.runId+'.json'));
  return this.sameKeys(job,b,['agentId','acpSessionId','runId','epoch','cwd','workspaceId','terminalWorkspaceId']);
 }
 async startupExit(b){
  return validRegistrationId(b.runId)?readDirectExit(this.directory,b):null;
 }
 startupDiagnostic(b){return '终端创建结果待确认，正在等待原运行登记：'+b.runId;}
 registrationTimedOut(b){
  return b?.state==='start-failed'&&!!b.terminalId&&
   (b.error===this.startupDiagnostic(b)||b.error==='启动失败，可重试：30 秒内未收到身份登记；现有终端仍在，检查并关闭后可 /restart-terminal');
 }
 async publishStartingRegistration(binding,lease){
  if(this.registrationTimedOut(binding))binding={...binding,state:'starting'};
  const terminalId=binding.terminalId;
  if(binding.state!=='starting'||binding.terminalVisible===true||binding.ownerSuppressed===true||
     !validRegistrationId(binding.runId)||!validRegistrationId(terminalId))return null;
  const candidate=stagedRegistrationPath(this.directory,binding.runId,terminalId);
  if(!await fs.stat(candidate).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;}))return null;
  const context={directory:this.directory,sessionId:binding.acpSessionId};
  assertNativeRunLease(context,lease);
  assertNativeRunChangeAllowed(context);
  return withRegistrationLock(this.directory,terminalId,async()=>{
   const reject=code=>{this.log('managed-start-registration-rejected',{code,sessionId:binding.acpSessionId});return null;};
   let entry;
   try{entry=await readJson(candidate);}catch(error){
    if(error instanceof SyntaxError)return reject('REGISTER_STAGED_INVALID');
    throw error;
   }
   if(!entry)return null;
   const canonical=await readJson(registrationPath(this.directory,terminalId));
   if(canonical)return await this.matchesStartupJob(binding)?canonical:null;
   const record=entry.record, saved=await readJson(managedPath(this.directory,binding.acpSessionId));
   const persisted=this.registrationTimedOut(saved)?{...saved,state:'starting'}:saved;
   if(entry.v!==1||entry.runId!==binding.runId||entry.epoch!==binding.epoch||entry.epoch!==persisted?.epoch||
      record?.v!==1||record.terminalId!==terminalId||!matchesStartingRegistration(binding,record)||
      !matchesStartingRegistration(persisted,record,{allowUnassignedTerminal:true})||
      !record.sessionStart||typeof record.sessionId!=='string'||typeof record.transcriptPath!=='string'||
      !path.isAbsolute(record.transcriptPath)||!Array.isArray(record.sessions))return reject('REGISTER_STAGED_IDENTITY_MISMATCH');
   if(!persisted.terminalId&&!this.acceptsStartupRecord(binding,record))return reject('REGISTER_STAGED_IDENTITY_MISMATCH');
   await writeRegistration(this.directory,record);
   await fs.unlink(candidate);
   return record;
  });
 }
 async tickBinding(client,terminals,state,save,intent,file,b,lease){
   const sid=intent.acpSessionId,retry=this.intentArchiveRetries.get(sid);
   if(retry){
    if(b||retry.intent!==JSON.stringify(intent))this.intentArchiveRetries.delete(sid);
    else if(this.now()<retry.nextAt)return;
   }
   let agent,project;try{const response=await client.fetchAgent({agentId:intent.agentId});if(response?.error)throw Error(response.error);agent=response?.agent;project=response?.project;}catch(e){
    this.missingAgents.delete(sid);
    if(this.intentArchiveRetries.has(sid)){const code=e.code??'MANAGED_AGENT_UNAVAILABLE';this.deferIntentArchive(intent,'identity',code,{code});}
    else this.log('managed-agent-not-ready',{agentId:intent.agentId,error:String(e)});
    return;
   }
   if(state.unprovenBindings&&!b&&(!agent||agent.archivedAt)){
    this.reportIntentConflict(sid+'.json');return;
   }
   if(!agent){
    this.intentArchiveRetries.delete(sid);
    const first=this.missingAgents.get(intent.acpSessionId),now=this.now();
    if(first===undefined){this.missingAgents.set(intent.acpSessionId,now);return;}
    if(now-first<10000)return;
    if(b){this.log('managed-agent-deleted',{agentId:intent.agentId});this.scheduleStop(client,b,terminals,state,save,intent,file,true,{lease});}else{if(intent.directMcp)removeDirectKey(this.runtime.nativeMcpPrivateRoot,sid,intent.directMcp);await this.deactivate(intent);}
    return;
   }
   this.missingAgents.delete(intent.acpSessionId);
   if(agent.id!==intent.agentId||agent.provider!=='terminal-claude'||terminalSessionId(agent.persistence)!==sid){
    this.intentArchiveRetries.delete(sid);
    this.reportIntentConflict(sid+'.json');return;
   }
   this.skippedIntents.delete(sid+'.json');
   if(b?.state==='archived'&&b.agentId===intent.agentId&&b.nativeArchived!==false&&b.lastActivation===intent.activateRequest&&b.lastResumeRequest===intent.resumeRequest){await this.archiveBinding(b,state,save);await this.deactivate(intent);return;}
   if(!agent.archivedAt&&!intent.directClosed&&legacyOperationBlocks(this.directory,sid)){this.log('managed-run-blocked',{sessionId:sid,code:'TYPE'});return;}
   if((!b||b.state==='recovery-missing')&&intent.recoveryRequired&&!intent.restartRequest){
    this.intentArchiveRetries.delete(sid);
    await this.persist(file,{v:1,agentId:agent.id,acpSessionId:intent.acpSessionId,cwd:agent.cwd,workspaceId:agent.workspaceId,state:'recovery-missing',epoch:0,pendingOptions:intent.pendingOptions??intent.options,error:missingRecoveryNotice});return;
   }
   if(!b&&agent.id===intent.agentId&&agent.archivedAt){
    // A startup intent with no durable run cannot pass stop ownership checks.
    const receipts=inflightMcpReceipts(this.directory,sid);
    if(receipts.length){
     const identity=receipts.map(({attemptId,agentId,runId,epoch,generation,ownerPid,phase})=>[attemptId,agentId,runId,epoch,generation,ownerPid,phase]);
     this.deferIntentArchive(intent,'mcp',JSON.stringify(identity),{code:'NATIVE_RUN_SEND_UNRESOLVED',attemptIds:receipts.map(row=>row.attemptId)});
     return;
    }
    assertNativeRunChangeAllowed({directory:this.directory,sessionId:sid});
    if(intent.directMcp)removeDirectKey(this.runtime.nativeMcpPrivateRoot,sid,intent.directMcp);
    try{await this.deactivate(intent,{allowMissing:false});}catch(error){
     const code=error.code??'INTENT_ARCHIVE_WRITE_FAILED';
     this.deferIntentArchive(intent,'write',code,{code});return;
    }
    const previous=this.intentArchiveRetries.get(sid);
    this.intentArchiveRetries.delete(sid);
    if(previous)this.log('managed-intent-archive-recovered',{sessionId:sid,activateRequest:intent.activateRequest,reason:previous.reason,previousAttempts:previous.attempts});
    return;
   }
   this.intentArchiveRetries.delete(sid);
   if(b?.state==='recovery-missing')b=null;
   if(!b)b={v:1,agentId:agent.id,acpSessionId:intent.acpSessionId,cwd:agent.cwd,workspaceId:agent.workspaceId,state:'new',epoch:0};
   delete b.recoverySourceRunId;delete b.previousRunId;delete b.startActivation;
   b.pendingOptions=intent.pendingOptions??intent.options;b.title=agent.title??agent.id.slice(0,20);b.workspaceName=project?.workspaceName??b.workspaceName??path.basename(agent.cwd);
   if(b.agentId!==agent.id){this.log('managed-identity-conflict',{agentId:agent.id,owner:b.agentId});return;}
   if(intent.directMcp||intent.directClosed){
    if(agent.archivedAt||intent.directClosed){
     assertNativeRunChangeAllowed({directory:this.directory,sessionId:sid});
     const removedKey=b.directMcp?await this.stopDirectBinding(client,b,terminals):undefined;
     if(b.directMcp)this.cleanupRunInteractions(b);
     this.clearDirectKeys(sid,...[b.directMcp,intent.directMcp].filter(ref=>ref?.path!==removedKey));
     if(b.directMcp)b.retiredDirectMcp=b.directMcp;
     delete b.directMcp;delete intent.directMcp;
     intent.directClosed=true;await atomicJson(path.join(this.directory,'intents',sid+'.json'),intent);
     b.state=agent.archivedAt?'archived':'stopped';b.nativeArchived=!!agent.archivedAt;b.lastActivation=intent.activateRequest;
     await this.persist(file,b);await this.archiveBinding(b,state,save);await this.deactivate(intent);return;
    }
    if(intent.directRestart===intent.activateRequest&&b.runId&&b.directMcp?.path!==intent.directMcp.path){
     if(b.directMcp)await this.stopDirectBinding(client,b,terminals);
     b.state='stopped';b.terminalId=null;b.launchName=null;
    }
   }
   const decision=action(agent,b);
   if(decision!=='stop'&&this.mcpStopWaits.has(b.acpSessionId)){
    this.mcpStopWaits.delete(b.acpSessionId);if(b.stopWait)delete b.stopWait;if(b.notice?.kind==='stop-waiting-mcp')delete b.notice;await this.persist(file,b);this.log('managed-stop-mcp-wait-cancelled',{sessionId:b.acpSessionId,runId:b.runId});
   }
   // Defer the whole stop round while a live MCP call is still settling. The
   // legacy 5 s stop attempt is still used for every other run change.
   if(decision==='stop'&&!['archived','close-timeout'].includes(b.state)&&await this.deferStopForMcp(b,file,{deactivate:true}))return;
   if(decision==='stop'&&b.state==='starting'){
    const terminal=this.findTerminal(terminals,b);
    if(terminal){
     b.terminalId=terminal.id;
     const reg=await this.publishStartingRegistration(b,lease);
     if(this.matchesRunReg(reg,b)&&reg.sessionId)b.claudeSessionId=reg.sessionId;
     await this.persist(file,b);
    }
   }
   if(decision==='stop'){if(!['archived','close-timeout'].includes(b.state))this.scheduleStop(client,b,terminals,state,save,intent,file,true,{lease});else{await this.archiveBinding(b,state,save);await this.deactivate(intent);}return;}
   const missingError='启动失败，可重试：未发现启动终端';
   const missing=b.state==='start-failed'&&!!b.terminalId&&b.error===missingError;
   const verifyAbsent=b.terminalId&&(b.state==='starting'||this.registrationTimedOut(b)||missing)&&!terminals.some(row=>row.id===b.terminalId);
   if(verifyAbsent||b.state!=='new'&&(b.state==='archived'||intent.resumeRequest&&intent.resumeRequest!==b.lastResumeRequest)){
    try{terminals=await this.listTerminals(client);}
    catch(e){this.log('managed-terminal-refresh-skipped',{sessionId:intent.acpSessionId,error:String(e)});return;}
   }
   if(b.state==='start-failed'&&b.terminalId===null&&validRegistrationId(b.runId)&&b.launchName&&
      await this.matchesStartupJob(b)&&!await this.startupExit(b)){
    b.state='starting';b.error=null;await this.persist(file,b);
   }
   let awaiting=b.state==='starting'||this.registrationTimedOut(b);
   let terminal=awaiting||missing?terminals.find(row=>row.id===b.terminalId&&row.workspaceId===(b.terminalWorkspaceId??b.workspaceId)):this.findTerminal(terminals,b);
   if(missing){
    if(terminal){awaiting=true;b.state='starting';b.error=null;await this.persist(file,b);}
    else if(terminals.some(row=>row.id===b.terminalId))return;
   }else if(!awaiting&&terminal)b.terminalId=terminal.id;
   let reg=b.terminalId?await readJson(registrationPath(this.directory,b.terminalId)):null;
   if(b.state==='starting'&&!b.terminalId){
    const candidates=terminals.filter(row=>row.name===b.launchName&&row.workspaceId===(b.terminalWorkspaceId??b.workspaceId));
    if(candidates.length===1&&validRegistrationId(candidates[0].id)){
     const proposed={...b,terminalId:candidates[0].id};
     assertNativeRunLease({directory:this.directory,sessionId:sid},lease);
     assertNativeRunChangeAllowed({directory:this.directory,sessionId:sid});
     reg=await readJson(registrationPath(this.directory,proposed.terminalId));
     if(reg){if(!await this.matchesStartupJob(b))reg=null;}
     else reg=await this.publishStartingRegistration(proposed,lease);
     if(this.acceptsStartupRecord(proposed,reg)){
      terminal=candidates[0];b.terminalId=terminal.id;
      if(b.recoveryStart)b.recoveryStart.terminalId=terminal.id;
      await this.persist(file,b);
     }
    }
    if(!terminal){
     const exit=!candidates.length&&await this.startupExit(b);
     if(exit){
      b.state='start-failed';b.error='启动失败，可重试：'+(exit.error??('退出码 '+exit.code));this.failRecovery(b);
     }else if(Date.now()-Date.parse(b.startedAt)>30000)b.error=this.startupDiagnostic(b);
     await this.persist(file,b);return;
    }
   }else if(!reg&&terminal)reg=await this.publishStartingRegistration(b,lease);
   const identity=this.matchesRunReg(reg,b);
   if(b.state==='close-timeout'){if(intent.noticeAck===b.notice?.id&&intent.resumeRequest&&intent.resumeRequest!==b.lastResumeRequest){b.lastResumeRequest=intent.resumeRequest;await this.persist(file,b);this.scheduleStop(client,b,terminals,state,save,intent,file,false,{lease,recoveryResume:true});}else await this.persist(file,b);return;}
   if(identity&&reg.sessionId)b.claudeSessionId=reg.sessionId;
   if(await this.absorbRecoveryRestart(b,intent,terminal,reg)&&!identity){await this.persist(file,b);return;}
   if(terminal&&identity&&!reg.ended&&intent.restartRequest&&intent.restartRequest!==b.lastRestartRequest){
    b.lastRestartRequest=intent.restartRequest;
    b.lastResumeRequest=intent.resumeRequest;this.scheduleStop(client,b,terminals,state,save,intent,file,false,{lease});return;
   }
   if(terminal&&identity&&!reg.ended){
    const wasRunning=b.state==='running';b.state='running';delete b.recoveryStart;if(b.recoveryRestart?.status==='pending')b.recoveryRestart.status='ready';if(!wasRunning)b.error=null;if(['bypass-confirmation-required','startup-process-exited'].includes(b.notice?.kind))delete b.notice;b.transcriptPath=reg.transcriptPath;
    if(!wasRunning&&terminal.name===b.launchName&&terminal.title!==b.terminalName)await this.#renameStartedTerminal(client,b);
    if(b.pendingRestartNotice){b.notice={...b.pendingRestartNotice,runId:b.runId};delete b.pendingRestartNotice;}
    const next={...state.bindings[b.terminalId],agentId:b.agentId,runId:b.runId,lastStartId:reg.startId,workspaceId:b.workspaceId,createdAt:b.startedAt,archived:false,managed:true};
    if(JSON.stringify(state.bindings[b.terminalId])!==JSON.stringify(next)){state.bindings[b.terminalId]=next;await save();}await this.persist(file,b);return;
   }
   let startupCapture;
   if(b.state==='starting'&&!identity&&b.effectiveOptions?.mode==='bypassPermissions'&&b.terminalVisible!==true&&terminal?.id===b.terminalId&&terminal.name===b.launchName){
    const job=await readJson(path.join(this.directory,'launch',b.runId+'.json'));
    if(job&&['agentId','acpSessionId','runId','epoch'].every(key=>job[key]===b[key])&&job.args?.[job.args.indexOf('--permission-mode')+1]==='bypassPermissions'){
     startupCapture=this.captureStartupFrame(client,b);
     const frame=await startupCapture;
     if(!frame?.error&&Array.isArray(frame?.lines)&&bypassConfirmationPanel(frame.lines)){
      const current=await readJson(file),registered=await readJson(registrationPath(this.directory,b.terminalId));
      if(registered||!current||current.state!=='starting'||current.terminalVisible===true||
         !['agentId','acpSessionId','runId','epoch','launchName'].every(key=>current[key]===b[key])||
         current.terminalId!==null&&current.terminalId!==b.terminalId)return;
      const closed=await client.killTerminal(b.terminalId);
      if(closed?.error)throw Error(closed.error);
      b.state='start-failed';b.terminalAt=new Date().toISOString();b.error='\u9690\u85cf\u7ec8\u7aef\u9996\u6b21\u542f\u7528 bypassPermissions \u9700\u8981\u624b\u52a8\u786e\u8ba4\uff0c\u672a\u4ee3\u66ff\u63a5\u53d7\u6743\u9650\u58f0\u660e\u3002\u8bf7\u5728\u53ef\u89c1 Claude \u7ec8\u7aef\u5b8c\u6210\u9996\u6b21\u786e\u8ba4\uff0c\u6216\u6539\u7528\u5176\u4ed6\u6743\u9650\u6a21\u5f0f\u540e\u91cd\u8bd5\u3002\u7ec8\u7aef\u7f16\u53f7\uff1a'+b.terminalId;
      b.notice={id:randomUUID(),kind:'bypass-confirmation-required',text:b.error};await this.persist(file,b);return;
     }
    }
   }
   if(awaiting||b.state==='start-uncertain'){
    if(b.state==='start-uncertain')this.failRecovery(b);
    const hadTrust=b.trustPrompt?.runId===b.runId||!!b.trustClearedAt;
    const exited=b.runId&&await this.startupExit(b);
    if(exited){
     const failStartupExit=()=>{b.state='start-failed';b.error='启动失败，可重试：'+(exited.error??('退出码 '+exited.code));};
     if(hadTrust){failStartupExit();this.failRecovery(b);await this.persist(file,b);}
     let gone=!terminals.some(row=>row.id===b.terminalId);
     if(terminal&&b.terminalId){
      const started=await readJson(path.join(this.directory,'launch',b.runId+'.started.json'));
      if(this.sameKeys(started,b,['agentId','runId','terminalId'])&&started.pid===exited.pid&&Number.isSafeInteger(started.pid)&&started.pid>0){
       const live=(await this.listTerminals(client)).find(row=>row.id===b.terminalId);
       if(live?.workspaceId===(b.terminalWorkspaceId??b.workspaceId)){
        const closed=await client.killTerminal(b.terminalId);if(closed?.error)throw Error(closed.error);
       }
       gone=!(await this.listTerminals(client)).some(row=>row.id===b.terminalId);
      }
     }
     if(hadTrust)return;
     if(gone)failStartupExit();
    }else if(b.terminalId&&!terminals.some(row=>row.id===b.terminalId)){
     const started=await readJson(path.join(this.directory,'launch',b.runId+'.started.json'));
     if(hadTrust||(started?this.sameKeys(started,b,['agentId','runId','terminalId']):Date.now()-Date.parse(b.startedAt)>30000)){
      b.state='start-failed';b.error=missingError;
     }
    }
    const trustTerminal=b.state==='starting'&&!identity&&terminal?.id===b.terminalId&&terminal?.name===b.launchName;
    const trustProcess=!exited&&trustTerminal?await this.probeWorkspaceTrust(client,b,startupCapture):null;
    if(trustProcess==='gone'){
     b.state='start-failed';b.error='The Claude Code startup process exited before the session became ready. Check the workspace terminal or run /restart-terminal.';
     b.notice={id:randomUUID(),kind:'startup-process-exited',text:b.error};
    }
    if(!trustTerminal)this.withdrawWorkspaceTrust(b);
    const trustPending=trustProcess==='alive'&&b.trustPrompt?.runId===b.runId&&
     this.now()-Date.parse(b.trustPrompt.lastObservedAt??b.trustPrompt.detectedAt)<WORKSPACE_TRUST_OBSERVATION_TTL_MS;
    const startupAt=Math.max(Date.parse(b.startedAt),Date.parse(b.trustClearedAt??'')||0);
    if(b.state!=='start-failed'&&!trustPending&&this.now()-startupAt>30000){
     if(terminal)b.state='start-failed';
     b.error=this.startupDiagnostic(b);
    }
    if(b.state==='start-failed')this.failRecovery(b);
    await this.persist(file,b);return;
   }
   const directRestart=intent.directMcp&&intent.directRestart===intent.activateRequest&&b.directMcp?.path!==intent.directMcp.path;
   const shouldStart=directRestart||b.state==='new'||decision==='resume'||(intent.resumeRequest&&intent.resumeRequest!==b.lastResumeRequest);
   if(shouldStart){
    if(missing){
     if(!b.directMcp)return;
     const started=await readJson(path.join(this.directory,'launch',b.runId+'.started.json'));
     if(started&&!this.sameKeys(started,b,['agentId','runId','terminalId']))return;
    }
    if(terminal){b.state='start-failed';b.error='启动失败，可重试：仍有活终端，未重复启动';await this.persist(file,b);return;}
    const gate=nativeRunChangeBlocked(this.directory,b.acpSessionId);
    if(gate){this.log(gate.inflightMcp?'managed-run-deferred':'managed-run-blocked',{sessionId:b.acpSessionId,code:'NATIVE_RUN_SEND_UNRESOLVED',channel:gate.channel,phase:gate.phase});return;}
    b.lastResumeRequest=intent.resumeRequest;
    if(intent.restartRequest)b.lastRestartRequest=intent.restartRequest;
    try{await this.start(client,b,file,{recoverySourceRunId:b.state==='archived'&&b.nativeArchived!==false?b.runId:undefined,lease,directMcp:intent.directMcp,directRestart});this.loaded.add(b.acpSessionId);}
    catch(e){
     const retryMissingStart=['DIRECT_MCP_EXIT_UNCONFIRMED','MCP_LAUNCH_LEASE_TIMEOUT'].includes(e.code)&&missingFailedStart(b);
     b.state='start-failed';
     if(!retryMissingStart)b.error='启动失败，可重试：'+String(e.message);
     b.terminalAt=new Date().toISOString();this.failRecovery(b);await this.persist(file,b);
     this.log('managed-start-error',{agentId:b.agentId,error:b.error,code:e.code});
    }
   }else if(b.state==='running'){b.state='stopped';b.terminalAt=new Date().toISOString();b.error='终端 Claude 已停止，下次发消息时恢复';await this.archiveBinding(b,state,save);await this.persist(file,b);}
   if(['stopped','start-failed'].includes(b.state)&&!terminal){this.failRecovery(b);b.terminalAt??=new Date().toISOString();await this.persist(file,b);await this.deactivate(intent);}
 }

 async start(client,b,file,{recoverySourceRunId,lease,directMcp,directRestart}={}){
  // Production caller tickBinding holds recoveryLease for the complete write.
  assertNativeRunChangeAllowed({directory:this.directory,sessionId:b.acpSessionId});
  if(!directMcp)throw Object.assign(Error('DIRECT_MCP_REQUIRED'),{code:'DIRECT_MCP_REQUIRED'});
   directProgram(this.runtime.claudePath);
   directLaunchArgs(this.runtime.nativeMcpPrivateRoot,b.acpSessionId,directMcp,[]);
   if(b.runId&&b.directMcp)await requestDirectExit(this.directory,b,{privateRoot:this.runtime.nativeMcpPrivateRoot,retainKey:b.directMcp.path===directMcp.path});
   if(directRestart&&!b.claudeSessionId){
    const exit=await this.startupExit(b),started=path.join(this.directory,'launch',b.runId+'.started.json');
    const proofRun=b.directMcp?b:(b.retiredDirectMcp?{...b,directMcp:b.retiredDirectMcp}:b);
    if(b.freshSession===false||!directRetirementMatches(proofRun,exit)||lstatSync(started,{throwIfNoEntry:false}))throw Object.assign(Error('DIRECT_MCP_RESUME_UUID_UNAVAILABLE'),{code:'DIRECT_MCP_RESUME_UUID_UNAVAILABLE'});
   }
  delete b.recoveryStart;delete b.recoveryRestart;delete b.exitSubmission;delete b.exitCycle;delete b.optionsRestartCancelled;
  if(this.runtime.hiddenTerminal){const workspaceFile=path.join(this.directory,'managed-workspace.json');let w=await readJson(workspaceFile);if(!w){const dir=path.join(this.directory,'background');await fs.mkdir(dir,{recursive:true});const response=await client.createWorkspace({source:{kind:'directory',path:dir},title:'终端 Claude（后台）',background:true,idempotencyKey:'terminal-claude-background:'+this.directory});if(response.error)throw Error(response.error);w={workspaceId:response.workspace.id};await atomicJson(workspaceFile,w);}b.terminalWorkspaceId=w.workspaceId;}else b.terminalWorkspaceId=b.workspaceId;
  const program=this.runtime.claudePath;if(!program||!path.isAbsolute(program))throw Error('runtime.claudePath must be configured as an absolute path');
  if(!directRestart&&b.claudeSessionId&&b.terminalId){
   const previous=await readJson(registrationPath(this.directory,b.terminalId,b.runId))??await readJson(registrationPath(this.directory,b.terminalId));
   const session=previous?.sessions?.find(s=>s.sessionId===b.claudeSessionId);
   const delivery=await readJson(path.join(this.directory,'delivery',b.runId+'.json'));
   const attempted=delivery?.transcriptStarted?.[b.claudeSessionId]||delivery?.entries?.some(e=>e.body!=='/exit'&&e.sessionId===b.claudeSessionId&&e.startOffset!==undefined);
   if(previous?.runId===b.runId&&previous.managedAgentId===b.agentId&&previous.managedSessionId===b.acpSessionId&&previous.sessionId===b.claudeSessionId&&session?.awaitingTranscript&&!session.userPromptSeen&&!previous.userPromptSeen&&!attempted){
    try{await fs.stat(session.transcriptPath);}catch(e){if(e.code!=='ENOENT')throw e;b.claudeSessionId=null;b.transcriptPath=null;b.notice={id:randomUUID(),kind:'empty-session',text:'上次会话还没有发送第一条消息，没有可恢复的记录，已重新启动一个空会话。'};}
   }
  }
  b.terminalVisible=false;b.ownerSuppressed=false;
  b.freshSession=!b.claudeSessionId;
  b.effectiveOptions={...b.pendingOptions};
  this.clearWorkspaceTrust(b);
  b.epoch++;b.runId=randomUUID();b.terminalId=null;b.launchName='terminal-claude-'+b.runId;b.state='starting';b.startedAt=new Date().toISOString();b.error=null;b.terminalName='终端 Claude · '+Array.from(b.title??b.agentId).slice(0,20).join('');
  const job=path.join(this.directory,'launch',b.runId+'.json');
  b.directMcp=directMcp;delete b.nativeMcpLaunchContext;
  delete b.retiredDirectMcp;
  const spec=await buildLaunchSpec({directory:this.directory,runtime:await runtimeForBinding(this.directory,this.runtime,b),binding:b});if(recoverySourceRunId)b.recoveryStart={sourceRunId:recoverySourceRunId,agentId:b.agentId,acpSessionId:b.acpSessionId,runId:b.runId,epoch:b.epoch,provider:'terminal-claude',resumeSessionId:spec.claudeSessionId,options:{...spec.effectiveOptions},program:spec.program,args:spec.args};spec.directMcp=directMcp;
  if(this.runtime.stateRoot){
   spec.stateRoot=this.runtime.stateRoot;
   spec.shimsDir=path.join(spec.stateRoot,'shims');
  }
  await this.#createStartingTerminal(client,b,file,job,spec);
 }
 async archiveTerminalQueue(b,signal){
  if(!b.terminalId)return;
  await withTerminalLease(this.directory,b.terminalId,async()=>{
   beginArchive(this.directory,b.terminalId,b.runId);
   const pending=new DeliveryQueue({directory:this.directory,terminalId:b.terminalId,runId:b.runId,
    inspect:async()=>({ready:false}),write:async()=>{throw Error('Archive cancellation cannot write');},emit:()=>{},log:this.log});
   try{pending.cancelQueued('对话已归档');}finally{await pending.close();}
  },{signal});
 }
 async stopDirectBinding(client,b,terminals,signal){
  const keyRemoved=await requestDirectExit(this.directory,b,{privateRoot:this.runtime.nativeMcpPrivateRoot});
  const terminal=this.findTerminal(terminals,b);
  if(terminal){const result=await client.killTerminal(terminal.id);if(result?.error)throw Error('DIRECT_MCP_TERMINAL_CLOSE_FAILED');}
  await this.archiveTerminalQueue(b,signal);
  return keyRemoved?b.directMcp.path:undefined;
 }
 async stop(client,b,terminals,{reason='stop',explicitRestart=false,operationId,signal}={}){
  const directOptions=!!b.directMcp&&reason==='options';
  if(b.directMcp&&!directOptions){const removedKey=await this.stopDirectBinding(client,b,terminals,signal);b.state='archived';return removedKey;}
  if(!directOptions)await this.archiveTerminalQueue(b,signal);
  if(directOptions&&b.terminalId)terminals=await this.listTerminals(client);
  if(!b.terminalId||!terminals.some(t=>t.id===b.terminalId)){if(directOptions)await this.archiveTerminalQueue(b,signal);b.state='archived';return;}
  const reg=await readJson(registrationPath(this.directory,b.terminalId));
  const matchesDirect=r=>r?.v===1&&r.terminalId===b.terminalId&&r.workspaceId===(b.terminalWorkspaceId??b.workspaceId)&&r.managedSessionId===b.acpSessionId&&r.sessionId===b.claudeSessionId;
  if(reg?.managedAgentId!==b.agentId||reg.runId!==b.runId||directOptions&&!matchesDirect(reg)){b.state='close-timeout';b.error='终端身份不符，未退出，请手动处理';return;}
  const forceHidden=!directOptions&&explicitRestart&&this.runtime.hiddenTerminal!==false&&b.terminalVisible!==true&&reg.terminalVisible!==true;
  const assertOwned=async()=>{
   const r=await readJson(registrationPath(this.directory,b.terminalId)),current=await readJson(managedPath(this.directory,b.acpSessionId));
   if(!this.matchesRunReg(r,b)||r.sessionId!==b.claudeSessionId||r.terminalVisible===true||current?.runId!==b.runId||current.terminalId!==b.terminalId||current.agentId!==b.agentId)throw Error('重开前终端身份不符');
  };
  const closeHidden=()=>withTerminalLease(this.directory,b.terminalId,async()=>{
   await assertOwned();
   const live=(await this.listTerminals(client)).find(t=>t.id===b.terminalId);
   if(live&&live.workspaceId!==(b.terminalWorkspaceId??b.workspaceId))throw Error('重开前终端 workspace 不符');
   if(live){const r=await client.killTerminal(b.terminalId);if(r?.error)throw Error(r.error);}
   b.state='archived';b.error=null;b.notice=null;
   b.pendingRestartNotice={id:randomUUID(),operationId,kind:'forced-restart',text:'终端没有正常退出，已关闭并重开（保留上下文）。'};
   this.log('managed-restart-closed',{sessionId:b.acpSessionId,runId:b.runId,terminalId:b.terminalId});
  },{signal});
  const exitIdentity=Object.fromEntries(['agentId','acpSessionId','runId','epoch','terminalId','claudeSessionId'].map(key=>[key,b[key]]));
  let exitSubmitted=!!b.exitSubmission&&Object.keys(exitIdentity).every(key=>b.exitSubmission[key]===exitIdentity[key]),exitPasted=false;
  const markExitSubmitted=()=>{exitSubmitted=true;b.exitSubmission={...exitIdentity};};
  const end=this.now()+10000;let escaped=false,queued=false,entered=false,inputInvalid=false,exitConfirmed=false,exitCancelled=false;
  const unsubscribeInput=client.subscribeConnectionStatus?.(state=>{if(state.status!=='connected')inputInvalid=true;});
  const owned=async()=>{
   const r=await readJson(registrationPath(this.directory,b.terminalId)),current=await readJson(managedPath(this.directory,b.acpSessionId));
   return !inputInvalid&&client.isConnected===true&&this.matchesRunReg(r,b)&&r.sessionId===reg.sessionId&&!r.ended&&
    (!directOptions||matchesDirect(r))&&current?.agentId===b.agentId&&current.acpSessionId===b.acpSessionId&&
    current.runId===b.runId&&current.epoch===b.epoch&&current.terminalId===b.terminalId;
  };
  const currentTerminal=async()=>{
   const live=(await this.listTerminals(client)).find(t=>t.id===b.terminalId);
   if(directOptions&&live&&live.workspaceId!==(b.terminalWorkspaceId??b.workspaceId))throw Error('重开前终端 workspace 不符');
   return live;
  };
  const inspect=async()=>{
   const r=await readJson(registrationPath(this.directory,b.terminalId));
   if(!r||r.runId!==b.runId||r.managedAgentId!==b.agentId||r.sessionId!==reg.sessionId||r.ended)inputInvalid=true;
   if(!r||r.ended)return {ready:false,reason:'ended',ended:true,present:true};
   const frame=await client.captureTerminal(b.terminalId,{stripAnsi:true});
   if(frame?.error||!Array.isArray(frame?.lines))throw Error(frame?.error??'没有终端画面');
   const f=terminalState({lines:frame.lines});
   return {...f,exitStopPanel:exitStopPanel(frame.lines),present:true,promptText:promptDraft(frame.lines,f),
    ready:f.ready&&!f.busy,sessionId:reg.sessionId,transcriptPath:reg.transcriptPath,
    awaitingTranscript:!r.userPromptSeen&&r.sessions?.some(s=>s.sessionId===r.sessionId&&s.awaitingTranscript&&!s.userPromptSeen)===true};
  };
  const queue=new DeliveryQueue({directory:this.directory,terminalId:b.terminalId,runId:b.runId+'-exit'+(b.exitCycle?'-'+b.exitCycle:''),lifecycle:true,
   inspect,inputInvalidated:()=>inputInvalid||client.isConnected===false,write:async(id,data)=>{
    if(directOptions&&(!await currentTerminal()||!await owned()))throw Error('重开前终端身份不符');
    await client.sendTerminalInput(id,{type:'input',data});
    if(data==='\x1b[200~/exit\x1b[201~')exitPasted=true;
    else if(data==='\r'&&exitPasted)markExitSubmitted();
   },emit:()=>{},log:this.log,pollMs:100});
  try{while(this.now()<end){if(signal?.aborted)throw signal.reason;
   const exited=await readJson(path.join(this.directory,'launch',b.runId+'.exit.json'));
   const live=await currentTerminal();
   if(!live||exited?.runId===b.runId){
    if(directOptions)await this.archiveTerminalQueue(b,signal);
    else if(live)await client.killTerminal(b.terminalId);
    b.state='archived';return;
   }
   const frame=await inspect();
   // Only this exact exit panel authorizes Enter. Other panels retain timeout.
   if(exitCancelled||exitSubmitted&&frame.exitStopPanel){
    if(!exitConfirmed)await withTerminalLease(this.directory,b.terminalId,async()=>{
     if(!await owned())return;
     const response=await client.listTerminals();if(response?.error||!Array.isArray(response?.terminals))throw Error('Terminal query failed');
     if(!response.terminals.some(t=>t.id===b.terminalId&&t.workspaceId===(b.terminalWorkspaceId??b.workspaceId)))return;
     const fresh=await inspect();if(!await owned())return;
     if(exitCancelled){
      if(!fresh.ready||!fresh.box||fresh.promptText?.trim())return;
      if(!directOptions){
       const marker=path.join(this.directory,'terminal-writes',b.terminalId+'.archive');
       if((await readJson(marker))?.runId!==b.runId)throw Error('Archive run changed');
       await fs.unlink(marker);
      }
      delete b.exitSubmission;b.exitCycle=randomUUID();
      b.optionsRestartCancelled={requestId:operationId,runId:b.runId,epoch:b.epoch,requestedOptions:{...b.pendingOptions},effectiveOptions:{...b.effectiveOptions}};
      b.pendingOptions={...b.effectiveOptions};b.state='running';b.error=null;
      b.notice={id:randomUUID(),operationId,kind:'options-restart-blocked',text:'有后台任务在运行，本次未切换选项，后台任务继续运行。请等任务结束后再切换；本条消息尚未送出，请重新发送。'};
      return;
     }
     if(!exitSubmitted||!fresh.exitStopPanel)return;
     await client.sendTerminalInput(b.terminalId,{type:'input',data:reason==='options'?'\x1b':'\r'});
     if(reason==='options')exitCancelled=true;else exitConfirmed=true;
    },{signal});
    if(b.optionsRestartCancelled?.requestId===operationId&&b.optionsRestartCancelled?.runId===b.runId&&b.state==='running')return;
    await this.pause(100);continue;
   }
   if(forceHidden&&frame.reason==='draft'&&!entered&&!queued){
    const stable=await withTerminalLease(this.directory,b.terminalId,async()=>{await assertOwned();const f=await stableExitDraft(inspect,{now:this.now,pause:this.pause,assertCurrent:assertOwned});if(f.exitDraftStable){await client.sendTerminalInput(b.terminalId,{type:'input',data:'\r'});entered=true;markExitSubmitted();}return f;},{signal});
    if(!stable.exitDraftStable&&!stable.ended){await closeHidden();return;}
   }
   if(!directOptions&&frame.busy&&!escaped&&(!forceHidden||!entered&&!queued)){escaped=await queue.escape(frame);}
   if(frame.ready&&!queued&&!entered){queue.enqueue({messageId:'exit-'+b.runId,prompt:[{type:'text',text:'/exit'}]});queued=true;}
   await this.pause(100);
  }}finally{await queue.close();unsubscribeInput?.();}
  if(forceHidden){await closeHidden();return;}
  b.state='close-timeout';b.error='终端 Claude 在 10 秒内未退出，未强杀，请打开终端手动处理';b.notice={id:randomUUID(),operationId,kind:b.terminalVisible?'visible-restart-timeout':'close-timeout',text:b.terminalVisible?visibleRestartTimeoutNotice:b.error};this.log('managed-close-timeout',{agentId:b.agentId,terminalId:b.terminalId});
 }
 async absorbRecoveryRestart(b,intent,terminal,reg){
  const marker=b.recoveryStart,receipt=b.recoveryRestart;
  if(!marker&&receipt?.status!=='pending')return false;
  const exited=b.runId?await readJson(path.join(this.directory,'launch',b.runId+'.exit.json')):null;
  const invalid=b.state!=='starting'||!terminal||reg?.ended||exited?.runId===b.runId;
  if(receipt?.status==='pending'&&(invalid&&b.state!=='running'||b.runId!==receipt.runId||b.epoch!==receipt.epoch)){
   receipt.status='failed';receipt.error=b.error??'Recovery startup failed or became uncertain';
  }
  if(!marker)return false;
  const userTurn=reg?.userPromptSeen||reg?.pendingSessionStart?.userPromptSeen||reg?.sessions?.some(s=>s.userPromptSeen);
  if(invalid||!this.sameKeys(marker,b,['agentId','acpSessionId','runId','epoch','terminalId'])||userTurn){delete b.recoveryStart;return false;}
  if(!intent.restartRequest||intent.restartRequest===b.lastRestartRequest)return false;
  const target=intent.restartTarget;
  if(!this.sameKeys(target,b,['agentId','acpSessionId','runId','epoch'])||target.terminalId&&target.terminalId!==b.terminalId)return false;
  if(target.provider!==marker.provider||target.resumeSourceRunId!==marker.sourceRunId||target.resumeSessionId!==marker.resumeSessionId)return false;
  if(reg&&(!this.matchesRunReg(reg,b)||!b.freshSession&&reg.sessionId!==marker.resumeSessionId))return false;
  if(terminal.id!==b.terminalId||terminal.name!==b.launchName||terminal.workspaceId!==(b.terminalWorkspaceId??b.workspaceId))return false;
  const job=await readJson(path.join(this.directory,'launch',b.runId+'.json'));
  if(!this.sameKeys(job,b,['runId','epoch','agentId','acpSessionId'])||job.claudeSessionId!==marker.resumeSessionId||job.program!==marker.program||JSON.stringify(job.args)!==JSON.stringify(marker.args))return false;
  if(this.runtime.claudePath!==marker.program||JSON.stringify(launchArguments({directory:this.directory,runtime:this.runtime,effectiveOptions:intent.pendingOptions,sessionId:marker.resumeSessionId}))!==JSON.stringify(marker.args))return false;
  if(JSON.stringify(job.effectiveOptions)!==JSON.stringify(marker.options)||Object.keys(marker.options).some(k=>intent.pendingOptions?.[k]!==marker.options[k]))return false;
  const delivery=await readJson(path.join(this.directory,'delivery',b.runId+'.json'));
  if(delivery?.entries?.some(e=>e.body!=='/exit'&&e.startOffset!==undefined)){delete b.recoveryStart;return false;}
  b.lastRestartRequest=intent.restartRequest;b.lastResumeRequest=intent.resumeRequest;
  b.recoveryRestart={requestId:intent.restartRequest,runId:b.runId,epoch:b.epoch,status:'pending'};delete b.recoveryStart;
  this.log('managed-recovery-restart-pending',{sessionId:b.acpSessionId,requestId:intent.restartRequest,runId:b.runId,epoch:b.epoch});
  return true;
 }

}
