import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createLogger,processLogFile} from '../logging.mjs';
import {withRegistrationLock,writeRegistration,atomicJson,registrationPath,stagedRegistrationPath,matchesStartingRegistration,validManagedSessionId,validRegistrationId,freezeRegistration,isRegistryDirectory} from '../registration.mjs';
import {currentManagedRun} from '../managed-run.mjs';
import {appendStream} from '../streaming.mjs';
import {assertNativeRunChangeAllowed,withNativeRunChange} from '../native-run-guard.mjs';
import {isDeepStrictEqual} from 'node:util';
function managedEvent(env){
 const keys=['TERMINAL_CHAT_MANAGED_SESSION','TERMINAL_CHAT_MANAGED_AGENT','TERMINAL_CHAT_MANAGED_RUN'];
 if(!keys.some(k=>text(env[k])))return false;
 if(!validManagedSessionId(env.TERMINAL_CHAT_MANAGED_SESSION)||!text(env.PASEO_WORKSPACE_ID)||
    ![env.TERMINAL_CHAT_MANAGED_AGENT,env.TERMINAL_CHAT_MANAGED_RUN,env.PASEO_TERMINAL_ID].every(validRegistrationId)){
  throw fail('REGISTER_IDENTITY_INVALID');
 }
 return true;
}
const text=v=>typeof v==='string'&&v.length>0;
const fail=code=>Object.assign(Error(code),{code});
const invalid=()=>fail('REGISTER_INPUT_INVALID');
const readJson=async file=>{try{return JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}};

async function reportError(directory,terminalId,error,fallback='REGISTER_FAILED'){
 const code=/^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code??'')?error.code:fallback;
 // Keep a diagnostic even when the registry cannot be written. Never log paths,
 // raw hook input, runtime values, or exception messages.
 process.stderr.write('terminal-chat: '+code+'\n');
 if(!isRegistryDirectory(directory))return;
 const log=createLogger(processLogFile(directory,'register',terminalId));
 log('register-error',{code});
 await log.flush();
}

async function stageStartingRegistration(dir,ident,payload,update){
 const sid=ident.managedSessionId;
 if(!validManagedSessionId(sid)||!validRegistrationId(ident.runId)||!validRegistrationId(ident.managedAgentId))return null;
 const bindingFile=path.join(dir,'managed',sid+'.json');
 const binding=await readJson(bindingFile);
 if(binding?.state!=='starting'||binding.terminalVisible===true||binding.ownerSuppressed===true)return null;
 const firstStart=payload.hook_event_name==='SessionStart'&&['startup','resume'].includes(payload.source);
 const candidate=stagedRegistrationPath(dir,ident.runId,ident.terminalId);
 return withRegistrationLock(dir,ident.terminalId,async()=>{
  const current=await readJson(bindingFile);
  if(current?.state!=='starting')return null;
  if(!matchesStartingRegistration(current,ident,{allowUnassignedTerminal:true}))throw fail('REGISTER_START_IDENTITY_MISMATCH');
  if(await readJson(registrationPath(dir,ident.terminalId)))return null;
  const entry=await readJson(candidate);
  if(!entry&&!firstStart)return null;
  const previous=entry?.record??null;
  if(entry&&(entry.v!==1||entry.epoch!==current.epoch||entry.runId!==current.runId||
    previous?.terminalId!==ident.terminalId||!matchesStartingRegistration(current,previous,{allowUnassignedTerminal:true})))throw fail('REGISTER_STAGED_IDENTITY_MISMATCH');
  const result=await update(previous,record=>atomicJson(candidate,{v:1,runId:current.runId,epoch:current.epoch,record}),true);
  return {...result,written:false,staged:true};
 });
}

async function managedLaunchCwd(dir,env,previous){
 const runId=env.TERMINAL_CHAT_MANAGED_RUN;
 if(!runId)return null;
 if(previous?.runId===runId&&Object.hasOwn(previous,'hookCwd'))return previous.cwd;
 if(text(env.TERMINAL_CHAT_LAUNCH_CWD)&&path.isAbsolute(env.TERMINAL_CHAT_LAUNCH_CWD))return env.TERMINAL_CHAT_LAUNCH_CWD;
 if(!validRegistrationId(runId))return null;
 const job=await readJson(path.join(dir,'launch',runId+'.json'));
 if(job?.runId===runId&&job.agentId===env.TERMINAL_CHAT_MANAGED_AGENT&&job.acpSessionId===env.TERMINAL_CHAT_MANAGED_SESSION&&(job.terminalWorkspaceId??job.workspaceId)===env.PASEO_WORKSPACE_ID&&text(job.cwd)&&path.isAbsolute(job.cwd))return job.cwd;
 const sid=env.TERMINAL_CHAT_MANAGED_SESSION;
 if(!/^terminal-[a-zA-Z0-9-]+$/.test(sid??''))return null;
 const b=await readJson(path.join(dir,'managed',sid+'.json'));
 if(b?.runId===runId&&b.agentId===env.TERMINAL_CHAT_MANAGED_AGENT&&b.acpSessionId===sid&&b.terminalId===env.PASEO_TERMINAL_ID&&(b.terminalWorkspaceId??b.workspaceId)===env.PASEO_WORKSPACE_ID&&b.claudeSessionId===previous?.sessionId&&text(b.cwd)&&path.isAbsolute(b.cwd))return b.cwd;
 return null;
}
const CLEAR_RECEIPT_TTL_MS=5000;
const digest=value=>createHash('sha256').update(value).digest('hex');
const bindingMatches=(b,i)=>b?.acpSessionId===i.managedSessionId&&b.agentId===i.managedAgentId&&
 b.runId===i.runId&&b.terminalId===i.terminalId&&(b.terminalWorkspaceId??b.workspaceId)===i.workspaceId;
function clearGeneration(dir,ident,binding,old){
 if(!bindingMatches(binding,ident)||!Number.isSafeInteger(binding.epoch)||binding.epoch<0||old?.v!==1||old.ended!==false||
    old.managedSessionId!==ident.managedSessionId||old.managedAgentId!==ident.managedAgentId||old.runId!==ident.runId||
    old.terminalId!==ident.terminalId||old.workspaceId!==ident.workspaceId||!validRegistrationId(old.startId)||
    !Number.isSafeInteger(old.generation)||old.generation<1||!text(old.sessionId)||!text(old.transcriptPath)||
    !path.isAbsolute(old.transcriptPath)||!Array.isArray(old.sessions)||
    !old.sessions.some(s=>s.sessionId===old.sessionId&&s.transcriptPath===old.transcriptPath))return null;
 const identity={managedSessionId:old.managedSessionId,managedAgentId:old.managedAgentId,runId:old.runId,
  terminalId:old.terminalId,workspaceId:old.workspaceId,epoch:binding.epoch,sessionId:old.sessionId,
  transcriptPath:old.transcriptPath,startId:old.startId,generation:old.generation};
 return {file:path.join(dir,'launch',`${old.runId}.${old.terminalId}.clear-${digest(JSON.stringify(identity)).slice(0,16)}.json`),identity};
}
const registrationBytes=async file=>{try{return await fs.readFile(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const clearCopies=(dir,ident)=>Promise.all([undefined,ident.runId].map(r=>registrationBytes(registrationPath(dir,ident.terminalId,r))));
const receiptFor=(generation,snapshot,issuedAt)=>({v:1,...generation.identity,reason:'clear',snapshotSha256:digest(snapshot),issuedAt});

async function issueClearReceipt(dir,ident,p){
 const binding=await readJson(path.join(dir,'managed',ident.managedSessionId+'.json'));
 if(!bindingMatches(binding,ident)||!currentManagedRun(dir,ident))return;
 const [pty,run]=await clearCopies(dir,ident);
 if(!pty||!run||!pty.equals(run))return;
 const old=JSON.parse(pty),generation=clearGeneration(dir,ident,binding,old);
 if(!generation||old.sessionId!==p.session_id||old.transcriptPath!==p.transcript_path)return;
 assertNativeRunChangeAllowed({directory:dir,sessionId:ident.managedSessionId});
 const temporary=generation.file+'.'+randomUUID()+'.tmp';
 const handle=await fs.open(temporary,'wx',0o600);
 try{
  try{await handle.writeFile(JSON.stringify(receiptFor(generation,pty,Date.now()))+'\n');}finally{await handle.close();}
  try{await fs.link(temporary,generation.file);}catch(error){if(error.code!=='EEXIST')throw error;}
 }finally{await fs.unlink(temporary);}
}

async function recoverClearEnd(dir,ident,generation,old,p){
 if(old.sessions.some(s=>s.sessionId===p.session_id))return null;
 const [pty,run]=await clearCopies(dir,ident);
 if(!pty||!run||!isDeepStrictEqual(JSON.parse(pty),old))return null;
 if(!pty.equals(run)){
  const end=JSON.parse(run);
  if(!end||!text(end.updatedAt)||!Number.isFinite(Date.parse(end.updatedAt))||!text(end.hookCwd)||
     !(end.source===null||typeof end.source==='string'))return null;
  const expected={...old,event:'SessionEnd',ended:true,endReason:'clear',updatedAt:end.updatedAt,source:end.source,hookCwd:end.hookCwd};
  return isDeepStrictEqual(end,expected)?end:null;
 }
 let receipt;
 try{receipt=await readJson(generation.file);}catch(error){if(error instanceof SyntaxError)return null;throw error;}
 const issuedAt=receipt?.issuedAt,age=Date.now()-issuedAt;
 if(!Number.isSafeInteger(issuedAt)||age<0||age>=CLEAR_RECEIPT_TTL_MS||
    !isDeepStrictEqual(receipt,receiptFor(generation,pty,issuedAt)))return null;
 return {...old,event:'SessionEnd',ended:true,endReason:'clear',source:null,updatedAt:new Date(issuedAt).toISOString()};
}

async function removeClearReceipt(dir,terminalId,file){
 try{await fs.unlink(file);}catch(error){if(error.code!=='ENOENT')await reportError(dir,terminalId,error);}
}

export async function register(input,env=process.env){
 const terminalId=env.PASEO_TERMINAL_ID;
 const dir=env.TERMINAL_MIRROR_REGISTRY;
 try{
  if(!managedEvent(env))return {written:false};
  if(!isRegistryDirectory(dir))throw fail('REGISTER_REGISTRY_INVALID');
  let p;try{p=JSON.parse(input);}catch{throw invalid();}
  if(!p||!['SessionStart','UserPromptSubmit','SessionEnd'].includes(p.hook_event_name)||
     !text(p.session_id)||!text(p.transcript_path)||!path.isAbsolute(p.transcript_path)||!text(p.cwd)||!text(env.PASEO_WORKSPACE_ID))throw invalid();
  const ident={managedSessionId:env.TERMINAL_CHAT_MANAGED_SESSION,managedAgentId:env.TERMINAL_CHAT_MANAGED_AGENT,
   runId:env.TERMINAL_CHAT_MANAGED_RUN,terminalId,workspaceId:env.PASEO_WORKSPACE_ID,cwd:env.TERMINAL_CHAT_LAUNCH_CWD};
  const update=async(previous,persist,staged=false)=>{
  if(ident.managedSessionId&&!currentManagedRun(dir,ident,{staged}))throw fail('REGISTER_RUN_NOT_CURRENT');
  if(ident.runId&&previous?.runId===ident.runId&&(previous.managedAgentId!==ident.managedAgentId||previous.managedSessionId!==ident.managedSessionId||previous.workspaceId!==ident.workspaceId))throw fail('REGISTER_IDENTITY_MISMATCH');
  const switching=reason=>reason==='clear';
  const newRun=!previous||p.hook_event_name==='SessionStart'&&previous.ended&&!switching(previous.endReason);
  const launchCwd=await managedLaunchCwd(dir,env,previous)??(!newRun?previous.cwd:p.cwd);
  const directoryChanged=previous&&(previous.cwd!==launchCwd||previous.hookCwd!==p.cwd);
  if(previous&&!newRun)previous={...previous,cwd:launchCwd,hookCwd:p.cwd};
  if(previous?.runId===ident.runId&&previous.sessionId!==p.session_id){
   const clearStart=p.hook_event_name==='SessionStart'&&p.source==='clear'&&previous.ended&&switching(previous.endReason);
   if(!clearStart&&(p.hook_event_name!=='SessionStart'||p.source==='clear'||p.source==='resume'))throw fail('REGISTER_SESSION_MISMATCH');
  }
  if(p.hook_event_name==='SessionEnd'&&previous?.sessionId!==p.session_id)throw fail('REGISTER_SESSION_MISMATCH');
  const activity=async record=>{if(!staged&&p.hook_event_name==='UserPromptSubmit')await appendStream(dir,terminalId,record.runId,{receivedAt:Date.now(),terminalId,runId:record.runId,session_id:p.session_id,hook_event_name:'UserPromptSubmit',...(typeof p.turn_id==='string'&&p.turn_id.length>0?{turn_id:p.turn_id}:{})});};
  if(p.hook_event_name==='UserPromptSubmit'&&previous?.sessionId===p.session_id&&previous?.transcriptPath===p.transcript_path){
   if(!previous.userPromptSeen||directoryChanged){previous.userPromptSeen=true;previous.sessions=(previous.sessions??[{sessionId:previous.sessionId,transcriptPath:previous.transcriptPath}]).map(s=>s.sessionId===p.session_id&&s.transcriptPath===p.transcript_path?{...s,userPromptSeen:true}:s);await persist(previous);}
   await activity(previous);return {written:false};
  }
  const beforeStart=p.hook_event_name==='SessionStart'&&previous?await freezeRegistration(previous):previous?.beforeStart;
  const sessions=newRun?[]:(previous?.sessions??(previous?[{sessionId:previous.sessionId,transcriptPath:previous.transcriptPath}]:[])).map(s=>({...s}));
  if(!sessions.some(s=>s.sessionId===p.session_id&&s.transcriptPath===p.transcript_path)){
   let awaitingTranscript=false;
   if(p.hook_event_name==='SessionStart'&&newRun&&(p.source==='startup'||env.TERMINAL_CHAT_MANAGED_FRESH==='1')){try{await fs.stat(p.transcript_path);}catch(e){if(e.code!=='ENOENT')throw e;awaitingTranscript=true;}}
   sessions.push({sessionId:p.session_id,transcriptPath:p.transcript_path,...(awaitingTranscript?{awaitingTranscript:true}:{})});
  }
  const record={v:1,...(env.TERMINAL_CHAT_TERMINAL_VISIBLE==='1'||previous?.terminalVisible===true&&!newRun?{terminalVisible:true}:{}),...(previous?.userPromptSeen&&!newRun?{userPromptSeen:true}:{}),managedAgentId:ident.managedAgentId,managedSessionId:ident.managedSessionId,terminalId,workspaceId:env.PASEO_WORKSPACE_ID,sessionId:p.session_id,transcriptPath:p.transcript_path,cwd:launchCwd,hookCwd:p.cwd,event:p.hook_event_name,source:typeof p.source==='string'?p.source:null,generation:(previous?.generation??0)+(previous?.sessionId===p.session_id?0:1),runId:ident.runId,startId:p.hook_event_name==='SessionStart'?randomUUID():previous?.startId,updatedAt:new Date().toISOString(),ended:p.hook_event_name==='SessionEnd',endReason:p.reason??null,sessions,...(beforeStart?{beforeStart}:{})};
  record.sessionStart=p.hook_event_name==='SessionStart'?{sessionId:record.sessionId,startId:record.startId,generation:record.generation,source:record.source}:previous?.sessionStart;
  await persist(record.ended&&!switching(record.endReason)?await freezeRegistration(record):record);
  await activity(record);
  return {written:true};
  };
  const clearEnd=p.hook_event_name==='SessionEnd'&&p.reason==='clear';
  if(clearEnd){
   try{await issueClearReceipt(dir,ident,p);}
   catch(error){if(error.code!=='NATIVE_RUN_SEND_UNRESOLVED')await reportError(dir,terminalId,error);}
  }
  // Startup observations do not authorize sends or change a managed run. The
  // owner publishes them under the normal recovery lease and receipt gate.
  if(ident.managedSessionId&&env.TERMINAL_CHAT_TERMINAL_VISIBLE!=='1'){
   const staged=await stageStartingRegistration(dir,ident,p,update);
   if(staged)return staged;
  }
  const write=()=>withRegistrationLock(dir,terminalId,async()=>{
   const binding=await readJson(path.join(dir,'managed',ident.managedSessionId+'.json'));
   if(!bindingMatches(binding,ident))throw fail('REGISTER_IDENTITY_MISMATCH');
   let previous=await readJson(registrationPath(dir,terminalId));
   if(previous&&(!previous.managedSessionId||previous.managedSessionId!==ident.managedSessionId||previous.managedAgentId!==ident.managedAgentId))throw fail('REGISTER_IDENTITY_MISMATCH');
   const clearStart=p.hook_event_name==='SessionStart'&&p.source==='clear'&&previous?.sessionId!==p.session_id;
   const generation=(clearStart||clearEnd)&&clearGeneration(dir,ident,binding,previous);
   if(generation&&clearStart){
    const ended=await recoverClearEnd(dir,ident,generation,previous,p);
    if(!ended)throw fail('REGISTER_SESSION_MISMATCH');
    previous=ended;
   }
   const result=await update(previous,record=>writeRegistration(dir,record));
   if(result.written&&generation)await removeClearReceipt(dir,terminalId,generation.file);
   return result;
  });
  // Reserve 200 ms for cold entry, lease polling and diagnostics within
  // Claude's one-second command deadline.
  const signal=AbortSignal.timeout(800);
  try{return await withNativeRunChange({directory:dir,sessionId:ident.managedSessionId},write,{signal});}
  catch(error){if(error===signal.reason)throw fail('REGISTER_RECOVERY_LOCK_BUSY');throw error;}
 }catch(error){
  await reportError(dir,terminalId,error);
  return {written:false};
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 let directory=process.env.TERMINAL_MIRROR_REGISTRY;
 const terminalId=process.env.PASEO_TERMINAL_ID;
 try{
  if(managedEvent(process.env)){
   let input='';
   process.stdin.setEncoding('utf8');
   for await(const chunk of process.stdin){
    input+=chunk;
    if(input.length>2*1024*1024)throw fail('REGISTER_INPUT_TOO_LARGE');
   }
   const configArg=process.argv.indexOf('--runtime');
   const configFile=configArg>=0?process.argv[configArg+1]:path.resolve(import.meta.dirname,'../runtime.json');
   if(!configFile)throw fail('REGISTER_RUNTIME_INVALID');
   let config;
   try{config=await readJson(configFile);}catch{throw fail('REGISTER_RUNTIME_INVALID');}
   if((configArg>=0&&!config)||config!==null&&(typeof config!=='object'||Array.isArray(config)))throw fail('REGISTER_RUNTIME_INVALID');
   directory=process.env.TERMINAL_MIRROR_REGISTRY??config?.registry;
   if(!isRegistryDirectory(directory))throw fail('REGISTER_REGISTRY_INVALID');
   await register(input,{...process.env,TERMINAL_MIRROR_REGISTRY:directory});

  }
 }catch(error){await reportError(directory,terminalId,error,'REGISTER_ENTRY_FAILED');}
 process.exitCode=0;
}
