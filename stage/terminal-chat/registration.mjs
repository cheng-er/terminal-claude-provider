import fsSync from 'node:fs';
import {cachedProcessCreated,confirmOwnerProcessAlive} from './process-created.mjs';
import {fileLockSnapshot,mutateLock,releaseFileLock,sameLockFile,sameLockSnapshot} from './server/coordinator-handoff.mjs';
export {fileLockSnapshot,mutateLock,ownsFileLock,releaseFileLock,sameFileLockOwner,sameLockFile,writeLockRecord}
 from './server/coordinator-handoff.mjs';
import fs from 'node:fs/promises';import path from 'node:path';import {randomUUID} from 'node:crypto';
export const isRegistryDirectory=value=>typeof value==='string'&&value.trim().length>0&&path.isAbsolute(value);
export const registrationPath=(directory,terminalId,runId)=>runId?path.join(directory,'runs',runId+'.json'):path.join(directory,terminalId+'.json');
export const validRegistrationId=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(value);
export const validManagedSessionId=value=>typeof value==='string'&&/^terminal-[a-zA-Z0-9-]+$/.test(value);
export const RACY_CLEAN_NS=100_000_000n;
export const nowNs=()=>BigInt(Date.now())*1_000_000n;
export const isOrdinaryStat=stat=>Boolean(stat)&&stat.ino!==0n&&!stat.isSymbolicLink()&&stat.isFile()&&stat.nlink===1n;
export const statFresh=(cached,stat)=>Boolean(cached)&&isOrdinaryStat(stat)&&
 cached.dev===stat.dev&&cached.ino===stat.ino&&cached.size===stat.size&&
 cached.mtimeNs===stat.mtimeNs&&cached.ctimeNs===stat.ctimeNs&&cached.nlink===stat.nlink&&
 cached.cachedAtNs-(stat.mtimeNs>stat.ctimeNs?stat.mtimeNs:stat.ctimeNs)>=RACY_CLEAN_NS;
export const sameStat=(a,b)=>!a&&!b?true:!a||!b?false:a.ino!==0n&&a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.nlink===b.nlink;
export async function readdirOrEmpty(dir){try{return await fs.readdir(dir);}catch(e){if(e.code==='ENOENT')return [];throw e;}}
export async function unlinkIfExists(file){try{await fs.unlink(file);}catch(e){if(e.code!=='ENOENT')throw e;}}
export function capCollection(collection,max){while(collection.size>max)collection.delete(collection.keys().next().value);}
export function atomicJsonSync(file,value,{newline=false,retry=true,onContention,onTempError}={}){
 fsSync.mkdirSync(path.dirname(file),{recursive:true});
 const tmp=file+'.'+randomUUID()+'.tmp';
 try{
  fsSync.writeFileSync(tmp,JSON.stringify(value)+(newline?'\n':''));
  for(let attempt=0;;attempt++){
   try{fsSync.renameSync(tmp,file);break;}
   catch(e){
    if(!retry||process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(e.code)||attempt>=8)throw e;
    onContention?.(attempt+1,e.code);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
   }
  }
 }finally{
  try{fsSync.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')onTempError?.(e);}
 }
}
export async function bindingsEvidence(directory){
 return (await readdirOrEmpty(directory)).filter(name=>/^bindings\.json\.corrupt-[a-f0-9-]+$/.test(name)).sort();
}
export async function hasBindingsEvidence(directory){
 return (await bindingsEvidence(directory)).length>0;
}
const registrationDirs=new Set(['runs','managed','delivery','delivery-replay']);
const retainedDirs=new Set(['interactions','intents','intents-done','notifications','recovery-access','streaming',
 'launch','attachments','delivery-attachments','takeovers','terminal-writes','interaction-owners','interaction-corrupt']);
function unsafeEvidence(){return Error('Invalid reconstruction evidence');}
async function evidenceStat(file){
 const stat=await fs.lstat(file);
 if(stat.isSymbolicLink()||!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1))throw unsafeEvidence();
 return stat;
}
export async function captureRebuildFiles(directory){
 const files=[];
 async function visit(parent){
  const dir=path.join(directory,parent);
  if(!(await evidenceStat(dir)).isDirectory())throw unsafeEvidence();
  for(const name of await fs.readdir(dir)){
   const relative=parent?parent+'/'+name:name;
   const top=relative.split('/')[0];
   const shallow=registrationDirs.has(top),retained=retainedDirs.has(top);
   const rootJson=!parent&&name!=='bindings.json'&&name.endsWith('.json');
   if(!shallow&&!retained&&!rootJson||parent&&shallow&&!name.endsWith('.json'))continue;
   const file=path.join(directory,relative);
   try{
    const stat=await evidenceStat(file);
    if(!parent&&(shallow||retained)||stat.isDirectory()&&retained){await visit(relative);continue;}
    if(!stat.isFile())continue;
    if(rootJson){
     const raw=await fs.readFile(file,'utf8');
     try{const row=JSON.parse(raw);if(row?.v!==1||!validRegistrationId(row.terminalId)||!row.sessionId)continue;}
     catch(error){if(!(error instanceof SyntaxError))throw error;}
    }
    files.push(relative);
   }catch(error){if(error.code!=='ENOENT')throw error;}
  }
 }
 await visit('');
 return files.sort();
}
let rebuildReadErrorReported=false;
async function containsIdentity(directory,name,keys){
 let file=directory;
 let expected;
 for(const part of name.split('/')){
  if(!part||part==='.'||part==='..'||/[\\:\0]/.test(part))throw unsafeEvidence();
  file=path.join(file,part);
  expected=await evidenceStat(file);
 }
 if(!expected.isFile())throw unsafeEvidence();
 const handle=await fs.open(file,'r');
 try{
  const stat=await handle.stat();
  if(!stat.isFile()||stat.nlink!==1||stat.dev!==expected.dev||stat.ino!==expected.ino)throw unsafeEvidence();
  const overlap=Math.max(...keys.map(k=>k.length))-1;
  const buffer=Buffer.allocUnsafe(Math.min(stat.size||1,65536)+overlap);
  let tail=0;
  for(;;){
   const {bytesRead}=await handle.read(buffer,tail,buffer.length-tail,null);
   if(!bytesRead)return false;
   const bytes=buffer.subarray(0,tail+bytesRead);
   if(keys.some(key=>bytes.includes(key)))return true;
   tail=Math.min(overlap,bytes.length);
   bytes.copy(buffer,0,bytes.length-tail);
  }
 }finally{await handle.close();}
}
const rebuildTraceCacheLimit=256;
const rebuildTraceCache=new Map();
export function resetRebuildTraceCache(){rebuildTraceCache.clear();}
export async function hasRebuildTrace(directory,files,{agentId,acpSessionId},log){
 if(!Array.isArray(files)||!validRegistrationId(agentId)||!validManagedSessionId(acpSessionId))return true;
 const key=JSON.stringify([directory,acpSessionId,agentId]);
 if(!rebuildTraceCache.has(key)){
  capCollection(rebuildTraceCache,rebuildTraceCacheLimit-1);
  rebuildTraceCache.set(key,scanRebuildTrace(directory,files,agentId,acpSessionId,log));
 }
 return rebuildTraceCache.get(key);
}
async function scanRebuildTrace(directory,files,agentId,acpSessionId,log){
 try{
  if(files.some(name=>name.includes(agentId)||name.includes(acpSessionId)))return true;
  const backups=await bindingsEvidence(directory);
  if(!backups.length)throw unsafeEvidence();
  const keys=[Buffer.from(agentId),Buffer.from(acpSessionId)];
  for(const name of [...backups,...files]){
   try{if(await containsIdentity(directory,name,keys))return true;}
   catch(error){if(error.code!=='ENOENT')throw error;}
  }
 }catch(error){
  if(!rebuildReadErrorReported){rebuildReadErrorReported=true;log('bindings-rebuild-read-error',{code:error.code??'INVALID_EVIDENCE'});}
  return true;
 }
 return false;
}
export function identifiesManagedSession(binding,intent){
 return binding?.v===1&&validRegistrationId(intent?.agentId)&&binding.agentId===intent.agentId&&
  validManagedSessionId(intent.acpSessionId)&&binding.acpSessionId===intent.acpSessionId;
}
export function verifiedMaintenanceRun(directory,id,{lifecycle=false}={}){
 if(!validRegistrationId(id))return null;
 const read=(...parts)=>{
  let name=directory;
  for(const part of parts){
   name=path.join(name,part);
   try{if(fsSync.lstatSync(name).isSymbolicLink())throw Error('linked maintenance evidence');}
   catch(error){if(error.code==='ENOENT')return null;throw error;}
  }
  const row=JSON.parse(fsSync.readFileSync(name,'utf8'));
  if(!row||typeof row!=='object'||Array.isArray(row))throw Error('invalid maintenance evidence');
  return row;
 };
 try{
  let run=id,reg=read('runs',run+'.json');
  if(!reg&&lifecycle&&id.endsWith('-exit')){run=id.slice(0,-5);reg=read('runs',run+'.json');}
  if(reg?.v!==1||reg.runId!==run||!validRegistrationId(reg.terminalId)||!validRegistrationId(reg.managedAgentId)||
     !validManagedSessionId(reg.managedSessionId)||!reg.workspaceId)return null;
  const state=read('bindings.json');
  if(state&&(state.v!==1||!state.bindings||typeof state.bindings!=='object'||Array.isArray(state.bindings)))return null;
  const sid=reg.managedSessionId,agent=reg.managedAgentId,b=read('managed',sid+'.json');
  const current=read(reg.terminalId+'.json');
  if(current?.runId===run&&(current.v!==1||current.terminalId!==reg.terminalId||
     current.managedAgentId!==agent||current.managedSessionId!==sid||current.workspaceId!==reg.workspaceId))return null;
  if(!identifiesManagedSession(b,{agentId:agent,acpSessionId:sid})||
     !b.workspaceId||(b.terminalWorkspaceId??b.workspaceId)!==reg.workspaceId)return null;
  let owned=b.runId===run;
  if(owned&&b.terminalId!==reg.terminalId)return null;
  for(const [terminal,row] of [...Object.entries(state?.bindings??{}),...(state?.history??[]).map(r=>[r.terminalId,r])]){
   if(row.managed!==true&&(row.agentId===agent||row.acpSessionId===sid))return null;
   if(row.runId!==run)continue;
   if(row.managed!==true||terminal!==reg.terminalId||row.agentId!==agent||row.acpSessionId&&row.acpSessionId!==sid||row.workspaceId!==b.workspaceId)return null;
   owned=true;
  }
  return owned?reg:null;
 }catch{return null;}
}
export function stagedRegistrationPath(directory,runId,terminalId){
 if(!validRegistrationId(runId)||!validRegistrationId(terminalId))throw Object.assign(Error('Invalid startup registration identity'),{code:'REGISTER_IDENTITY_INVALID'});
 return path.join(directory,'launch',runId+'.'+terminalId+'.start-registration.json');
}
export function matchesStartingRegistration(binding,{managedSessionId,managedAgentId,runId,terminalId,workspaceId,cwd},{allowUnassignedTerminal=false}={}){
 return binding?.state==='starting'&&binding.terminalVisible!==true&&binding.ownerSuppressed!==true&&
  binding.acpSessionId===managedSessionId&&binding.agentId===managedAgentId&&binding.runId===runId&&
  (binding.terminalId===terminalId||allowUnassignedTerminal&&binding.terminalId===null)&&
  (binding.terminalWorkspaceId??binding.workspaceId)===workspaceId&&binding.cwd===cwd&&
  Number.isSafeInteger(binding.epoch)&&binding.epoch>=0;
}
// SessionEnd describes a session boundary, not a process-exit receipt.
export const isSessionSwitchEnd=reason=>reason==='clear'||reason==='resume';
export async function transcriptSnapshot(file){
 try{const stat=await fs.stat(file);return {identity:[stat.dev,String(stat.ino),stat.birthtimeMs].join(':'),offset:stat.size};}
 catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function atomicJson(file,record){await fs.mkdir(path.dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';try{await fs.writeFile(temp,JSON.stringify(record)+'\n');for(let i=0;;i++){try{await fs.rename(temp,file);break;}catch(e){if(process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(e.code)||i>=8)throw e;await new Promise(r=>setTimeout(r,5));}}}finally{await fs.unlink(temp).catch(()=>{});}}
export const lockPid=row=>Number.isSafeInteger(row?.pid)&&row.pid>0&&row.pid<=0xffffffff;
export function publishExclusiveLock(file,data){
 const handle=fsSync.openSync(file,'wx');
 let stat;
 try{
  stat=fsSync.fstatSync(handle,{bigint:true});
  fsSync.writeFileSync(handle,data);
  fsSync.closeSync(handle);
 }catch(error){
  try{fsSync.closeSync(handle);}catch{}
  try{
   if(sameLockFile(stat,fsSync.lstatSync(file,{bigint:true,throwIfNoEntry:false})))fsSync.unlinkSync(file);
  }catch{}
  throw error;
 }
}
export function interruptedFileLock(snapshot,{emptyAge=15000,recoverPartial=false}={}){
 return Boolean(snapshot&&!lockPid(snapshot.owner)&&(snapshot.stat.size===0n||recoverPartial)&&
  Date.now()-Number(snapshot.stat.mtimeMs)>=emptyAge);
}
export async function staleFileLock(snapshot,options={}){
 if(lockPid(snapshot?.owner))return !await confirmOwnerProcessAlive(snapshot.owner,options.log);
 return interruptedFileLock(snapshot,options);
}
export async function reclaimFileLock(file,snapshot,options){
 if(!await staleFileLock(snapshot,options))return false;
 return await mutateLock(file,()=>{
  const latest=fileLockSnapshot(file);
  if(!latest)return !fsSync.existsSync(file);
  if(!sameLockSnapshot(snapshot.stat,latest.stat)||!snapshot.raw.equals(latest.raw))return false;
  fsSync.unlinkSync(file);
  return true;
 })===true;
}

export async function withRegistrationLock(directory,terminalId,work){
 await fs.mkdir(directory,{recursive:true});
 const lock=path.join(directory,terminalId+'.update-lock');
 const created=cachedProcessCreated(process.pid);
 const owner={pid:process.pid,token:randomUUID(),...(created?{processCreated:created}:{})};
 for(let attempt=0;;attempt++){
  try{publishExclusiveLock(lock,JSON.stringify(owner));break;}
  catch(error){if(error.code!=='EEXIST')throw error;}
  if(await reclaimFileLock(lock,fileLockSnapshot(lock)))continue;
  if(attempt>=39)throw Object.assign(Error('Registration lock busy'),{code:'REGISTER_LOCK_BUSY'});
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 try{return await work();}finally{try{releaseFileLock(lock,owner);}catch{}}
}
export async function writeRegistration(directory,record,isCurrent=()=>true){
 if(record.managedAgentId!==undefined||record.managedSessionId!==undefined){
  const conflict=()=>Object.assign(Error('REGISTER_IDENTITY_MISMATCH'),{code:'REGISTER_IDENTITY_MISMATCH'});
  if(!validRegistrationId(record.managedAgentId)||!/^terminal-[a-zA-Z0-9-]+$/.test(record.managedSessionId??'')||
     !validRegistrationId(record.runId)||!validRegistrationId(record.terminalId)||typeof record.workspaceId!=='string'||!record.workspaceId)throw conflict();
  for(const run of [record.runId,undefined]){
   let previous;
   try{previous=JSON.parse(await fs.readFile(registrationPath(directory,record.terminalId,run),'utf8'));}
   catch(e){if(e.code==='ENOENT')continue;throw e;}
   if(previous?.managedAgentId!==record.managedAgentId||previous.managedSessionId!==record.managedSessionId||
      previous.terminalId!==record.terminalId||previous.workspaceId!==record.workspaceId||run&&previous.runId!==run)throw conflict();
  }
 }
 if(record.runId&&isCurrent())await atomicJson(registrationPath(directory,record.terminalId,record.runId),record);
 if(isCurrent())await atomicJson(registrationPath(directory,record.terminalId),record);
}
export const runSnapshot=record=>{const {beforeStart,...snapshot}=record;return snapshot;};
export async function observeTranscript(directory,record,session,isCurrent=()=>true){
 if(!session.awaitingTranscript)return;
 await withRegistrationLock(directory,record.terminalId,async()=>{
  if(!isCurrent())return;
  const file=registrationPath(directory,record.terminalId);let current;try{current=JSON.parse(await fs.readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return;throw e;}
  if(!isCurrent()||current.runId!==record.runId)return;
  const item=current.sessions?.find(s=>s.sessionId===session.sessionId&&s.transcriptPath===session.transcriptPath);
  if(item?.awaitingTranscript){item.awaitingTranscript=false;await writeRegistration(directory,current,isCurrent);}
 });
}
export async function freezeRegistration(record){
 const sessions=await Promise.all((record.sessions??[{sessionId:record.sessionId,transcriptPath:record.transcriptPath}]).map(async session=>{
  if(session.endOffset!==undefined)return session;
  try{const stat=await fs.stat(session.transcriptPath);return {...session,endOffset:stat.size,snapshotIdentity:[stat.dev,String(stat.ino),stat.birthtimeMs].join(':')};}
  catch(e){if(e.code==='ENOENT'&&session.awaitingTranscript&&!session.userPromptSeen)return {...session,endOffset:0,snapshotEmpty:true};return {...session,snapshotUnavailable:e.code??'STAT_FAILED'};}
 }));return {...runSnapshot(record),sessions};
}
export async function readCoordinatorLease(directory,{timeoutMs=1000,pollMs=10}={}){
 const file=path.join(directory,'coordinator.lock'),deadline=Date.now()+timeoutMs;
 for(;;){
  try{
   const lease=JSON.parse(await fs.readFile(file,'utf8'));
   if(!Number.isSafeInteger(lease?.pid)||lease.pid<=0||typeof lease.token!=='string'||!lease.token)throw new SyntaxError('Incomplete owner');
   return lease;
  }catch(error){
   if(error.code==='ENOENT')return null;
   if(!(error instanceof SyntaxError)&&!(process.platform==='win32'&&['EPERM','EACCES','EBUSY'].includes(error.code)))throw error;
   if(Date.now()>=deadline)throw Error('Coordinator lease incomplete or unreadable after bounded wait',{cause:error});
   await new Promise(resolve=>setTimeout(resolve,Math.min(pollMs,Math.max(1,deadline-Date.now()))));
  }
 }
}
