// ACP terminal chat: durable delivery and read-only transcript projection.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {TranscriptReader,SubagentReader,subagentDirectory,ChangeHub} from './plugin/server/reader.mjs';
import {Normalizer,collectLocalCommandOutputs} from './plugin/server/parser.mjs';
import {ReadinessBarrier} from './readiness.mjs';
import {EventEmitter} from 'node:events';
import {StringDecoder} from 'node:string_decoder';
import {createLogger,acpSummary,processLogFile} from './logging.mjs';
import {emitDiagnostic} from './server/diagnostic-outlet.ts';
import {classifyError} from './server/error-classification.ts';
import {
 atomicJson,registrationPath,observeTranscript,hasBindingsEvidence,hasRebuildTrace,
 identifiesManagedSession,withRegistrationLock,writeRegistration,isSessionSwitchEnd,validRegistrationId,sameStat,
} from './registration.mjs';
import {DaemonClient} from './sdk.mjs';
import {localEndpoint} from './readiness.mjs';
import {DeliveryQueue,terminalState,parseMessage} from './delivery.mjs';
import {cleanPromptBody} from './prompt-text.mjs';
import {PLUGIN_GRACE_MS} from './shared/close-budgets.mjs';
import {Activity} from './activity.mjs';
import {Streaming} from './streaming.mjs';
import {ManagedBridge,isDraftProbe,sameCapturedWorkspaceTrustPanel,sameWorkspaceTrustBinding} from './managed-bridge.mjs';
import {WORKSPACE_TRUST_OBSERVATION_TTL_MS} from './workspace-trust.mjs';
import {managedExit,managedPath,readJson} from './managed-owner.mjs';
import {directFlag,directOpenError} from './direct-mcp.mjs';
import {inflightMcpReceipts,MCP_UPSTREAM_TIMEOUT,missingRecoveryNotice,pauseControl,throwIfCancelled} from './recovery-access.mjs';
import {InteractionBridge,pendingInteraction} from './interactions.mjs';
import {fallbackNotice} from './hook/notify.mjs';
import {discoverCommands,routeCommand,handleSettingsCommand,commandNotice,forwardNotice,NativeCommands} from './commands.mjs';
import {LocalOutputChoices,queueLocalOutput} from './local-command.mjs';
import {isTranscriptSummary} from './pasted-content.mjs';
import {projectToolResult} from './server/tool-detail-transformer.mjs';
import {legacyOperationBlocks} from './managed-run.mjs';

import {saveImages,rollbackImages,MAX_IMAGES,MAX_IMAGE_BYTES} from './attachments.mjs';
import os from 'node:os';import {ResumeGuard,readResumePrompt,configOptions,initializeModelCatalog,providerCatalog} from './managed-contract.mjs';
import {TitleSync} from './title-sync.mjs';
import {managedNoticeEvent,commandOwnsNotice} from './managed-notice.mjs';
import {nativeRunStatus} from './native-run-guard.mjs';
import {noticeUpdate} from './server/notice-transformer.mjs';
const readline={
 createInterface({input}){
  const lines=new EventEmitter(),decoder=new StringDecoder('utf8');
  let buffer='',closed=false;
  const emitLine=line=>lines.emit('line',line.endsWith('\r')?line.slice(0,-1):line);
  input.on('data',chunk=>{
   buffer+=typeof chunk==='string'?chunk:decoder.write(chunk);
   let start=0;
   for(let end=buffer.indexOf('\n');end>=0;end=buffer.indexOf('\n',start)){emitLine(buffer.slice(start,end));start=end+1;}
   buffer=buffer.slice(start);
  });
  input.on('end',()=>{
   buffer+=decoder.end();
   if(buffer.length>0){const tail=buffer;buffer='';emitLine(tail);}
   if(closed)return;
   closed=true;
   lines.emit('close');
  });
  return lines;
 },
};
const insideInstall=(p,installDirectory)=>{const rel=path.relative(installDirectory,path.resolve(p));return rel===''||(!rel.startsWith('..')&&!path.isAbsolute(rel));};
export function resolveBridgeRegistry(explicit, runtime, installDirectory){
 return explicit?(path.isAbsolute(explicit)&&!insideInstall(explicit,installDirectory)?explicit:null):runtime?.registry??null;
}

if(import.meta.main??(process.argv[1]!==undefined&&path.resolve(process.argv[1])===import.meta.filename)){
if(!process.argv.includes(directFlag))throw Object.assign(Error('DIRECT_MCP_REQUIRED'),{code:'DIRECT_MCP_REQUIRED'});
function runtimeSettings(){
 const parent=path.dirname(import.meta.dirname),files=[];
 if(process.env.TERMINAL_CHAT_RUNTIME)files.push(process.env.TERMINAL_CHAT_RUNTIME);
 files.push(path.join(parent,'terminal-chat-state','terminal-chat-runtime.json'),path.join(parent,'terminal-chat-runtime.json'),path.join(import.meta.dirname,'terminal-chat-runtime.json'));
 for(const file of files){try{const c=JSON.parse(fs.readFileSync(file,'utf8'));if(typeof c.registry==='string'&&path.isAbsolute(c.registry)&&!insideInstall(c.registry,import.meta.dirname))return c;}catch{}}
 return null;
}
// The install directory is never a registry default: without an explicit or
// runtime-derived absolute location there is nothing to bind and nothing is written.
const runtimeConfig=runtimeSettings();
const directory=resolveBridgeRegistry(process.env.TERMINAL_CHAT_REGISTRY,runtimeConfig,import.meta.dirname);
let retiredMirror=['TERMINAL_CHAT_ID','TERMINAL_CHAT_RUN_ID','TERMINAL_CHAT_WORKSPACE'].some(name=>Boolean(process.env[name]));
let rebuildDenial=false,rebuildDiagnosticSent=false;
function reportRebuildDenial(){
 if(!rebuildDiagnosticSent){rebuildDiagnosticSent=true;emitDiagnostic('TYPE');}
}
async function rejectsOpen(sid,fresh){
 if(retiredMirror)return true;
 if(!directory||legacyOperationBlocks(directory,sid))return true;
 const agent=process.env.PASEO_AGENT_ID;
 let state,damaged=false;
 try{
  state=JSON.parse(await fs.promises.readFile(path.join(directory,'bindings.json'),'utf8'));
  damaged=state?.v!==1||!state.bindings||typeof state.bindings!=='object'||Array.isArray(state.bindings);
 }catch(error){if(error instanceof SyntaxError)damaged=true;else if(error.code!=='ENOENT')throw error;}
 if(!damaged&&state)retiredMirror=[...Object.values(state.bindings),...(state.history??[])].some(row=>row&&row.managed!==true&&
  (agent&&row.agentId===agent||sid&&row.acpSessionId===sid));
 if(!retiredMirror&&(damaged||state?.unprovenBindings===true||!state&&await hasBindingsEvidence(directory))){
  rebuildDenial=true;
  if(fresh&&state?.unprovenBindings===true&&!damaged){
   return hasRebuildTrace(directory,state.preRebuildFiles,{agentId:agent,acpSessionId:sid},reportRebuildDenial);
  }
  if(!/^terminal-[a-zA-Z0-9-]+$/.test(sid??''))return true;
  try{
   const binding=JSON.parse(await fs.promises.readFile(path.join(directory,'managed',sid+'.json'),'utf8'));
   return !identifiesManagedSession(binding,{agentId:agent,acpSessionId:sid});
  }catch(error){if(error.code==='ENOENT'||error instanceof SyntaxError)return true;throw error;}
 }
 return retiredMirror;
}
const logDirectory=process.env.TERMINAL_CHAT_LOG_DIR??(process.env.TERMINAL_CHAT_LOG?path.dirname(process.env.TERMINAL_CHAT_LOG):undefined);
const logFile=processLogFile(logDirectory,'bridge',process.env.PASEO_AGENT_ID);
const sink=createLogger(logFile);
const startupEvents=[];
const startupLog=(event,details)=>startupEvents.push([event,details]);
let logReady=false;
const log=(event,details)=>{if(logReady)sink(event,details);};
log.count=(...args)=>{if(logReady)sink.count(...args);};
function enableProcessLog(ctx=currentSession){
 if(retiredMirror||logReady||ctx?.managed?.draft)return;
 logReady=true;
 log('process',{terminalId:ctx?.terminalId,event:'start'});
 for(const [event,details] of startupEvents)sink(event,details);
 startupEvents.length=0;
}
let fatalExit=false;
const foregroundRecords=new Map();
function removeForegroundFile(file){
 try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')emitDiagnostic('PROBE_FAILED');}
}
function startForeground(request,created){
 if(!directory||!process.env.TERMINAL_CHAT_HOT_STATE_ROOT||fatalExit||transportClosed)return;
 if(foregroundRecords.has(request))return;
 const shared=created===undefined?foregroundRecords.values().next().value:undefined;
 if(shared){foregroundRecords.set(request,shared);return;}
 const file=path.join(directory,'foreground',randomUUID()+'.json');
 const temp=file+'.'+randomUUID()+'.tmp';
 let pending=false;
 try{
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(temp,JSON.stringify({v:1,pid:process.pid,state:'foreground',...(created?{processCreated:created}:{})})+'\n',{flag:'wx'});
  pending=true;
  fs.renameSync(temp,file);
  pending=false;
  const timer=created?undefined:setInterval(()=>{
   try{const now=new Date();fs.utimesSync(file,now,now);}
   catch(error){if(error.code!=='ENOENT')log('foreground-record-error',{code:error.code??'REFRESH_FAILED'});}
  },2500);
  timer?.unref?.();
  foregroundRecords.set(request,{file,timer});
 }catch(error){log('foreground-record-error',{code:error.code??'WRITE_FAILED'});}
 finally{if(pending)removeForegroundFile(temp);}
}
function finishForeground(request){
 const record=foregroundRecords.get(request);
 if(!record)return;
 foregroundRecords.delete(request);
 for(const other of foregroundRecords.values())if(other===record)return;
 clearInterval(record.timer);
 removeForegroundFile(record.file);
}
function clearForeground(){
 for(const request of foregroundRecords.keys())finishForeground(request);
}
async function flushBeforeExit(flush){
 let timer;
 try{
  const deadline=new Promise(resolve=>{timer=setTimeout(resolve,1000);});
  await Promise.race([flush(),deadline]);
 }finally{clearTimeout(timer);}
}
async function exitOnError(error,reason){
 clearForeground();
 if(fatalExit)process.exit(1);
 fatalExit=true;
 try{
  enableProcessLog();
  log('bridge-exit',{code:1,reason});
  emitDiagnostic(classifyError(error));
  await flushBeforeExit(sink.flush);
 }finally{process.exit(1);}
}
let detached=false,currentSession,managedTimer;
process.on('message',message=>{
 if(message?.detach===true){detached=true;if(currentSession)closeWorkspaceTrust(currentSession);}
});
process.on('uncaughtException',error=>exitOnError(error,'uncaught-exception'));
process.on('unhandledRejection',error=>exitOnError(error,'unhandled-rejection'));
const nativeCommands=directory?new NativeCommands({directory,log,fetch:async(cwd,signal)=>{
 const client=new DaemonClient({url:localEndpoint(process.env.TERMINAL_CHAT_DAEMON_URL),clientId:'terminal-chat-command-list-'+randomUUID(),clientType:'cli',reconnect:{enabled:false}});
 const abort=()=>{void client.close();};signal.addEventListener('abort',abort,{once:true});
 try{if(signal.aborted)throw Error('command list cancelled');await client.connect();if(signal.aborted)throw Error('command list cancelled');const response=await client.listCommands({agentId:'draft-'+randomUUID(),draftConfig:{provider:'claude',cwd,model:'claude-opus-5-5',modeId:'default'}}),payload=response?.payload??response;if(payload?.error)throw Error(String(payload.error));return payload?.commands;}
 finally{signal.removeEventListener('abort',abort);await client.close();}
}}):null;
const resumeGuard=new ResumeGuard(readResumePrompt(process.env.TERMINAL_CHAT_PASEO_CONFIG??path.join(os.homedir(),'.paseo/config.json'),startupLog));
await initializeModelCatalog({installRoot:runtimeConfig?.paseoInstallRoot,claudePath:runtimeConfig?.claudePath,log:startupLog});
const acpFrame=message=>JSON.stringify(message).replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029')+'\n';
const send=(ctx,message,callback,request)=>{
 const unanswered=ctx.requests?.byId;
 if((ctx!==currentSession||ctx.retired)&&!(staleReply(message)&&request!==undefined&&unanswered?.get(message.id)===request)){callback?.(Error('STALE_SESSION'));return;}
 if(message.method===undefined&&unanswered?.has(message.id)){
  if(typeof finishForeground==='function')finishForeground(unanswered.get(message.id));
  unanswered.delete(message.id);
  ctx.requests.held?.get(message.id)?.answered();
 }
 if(message.id===ctx.nativeTextPromptId&&(message.result!==undefined||message.error!==undefined))ctx.nativeTextPromptId=null;
 process.stdout.write(acpFrame(message),callback);
 if(!callback)log('out',acpSummary(message));
};
const staleAnswer=id=>({jsonrpc:'2.0',id,error:{code:-32603,message:'STALE_SESSION',data:{code:'STALE_SESSION'}}});
const staleReply=message=>JSON.stringify(message)===JSON.stringify(staleAnswer(message.id));
let transportClosed=false;
const displayNotice=(ctx,id,level,message)=>new Promise((resolve,reject)=>{
 if(transportClosed||process.stdout.destroyed){reject(Error('ACP transport closed'));return;}
 const frame={jsonrpc:'2.0',...noticeUpdate(level,message,undefined,id)};
 send(ctx,frame,error=>{if(error)reject(error);else{log('out',acpSummary(frame));resolve();}});
});
process.stdout.on('error',error=>{
 transportClosed=true;
 if(currentSession)closeWorkspaceTrust(currentSession);
 currentPrompt?.controller.abort();clearForeground();log('transport-error',{error:String(error)});
});
const result=(ctx,id,value)=>send(ctx,{jsonrpc:'2.0',id,result:value});
const lifecycleGeneration=process.env.TERMINAL_CHAT_LIFECYCLE_GENERATION??randomUUID();let lifecycleSequence=0;
const permissionKey=({requestId,questionIndex})=>requestId+':'+questionIndex;
const permissionNotice=(ctx,method,params)=>send(ctx,{jsonrpc:'2.0',method,params});
const workspaceTrustWarning='Claude Code has not trusted this folder yet. Open the terminal in this folder, run claude, and confirm workspace trust before continuing.';
const workspaceTrustDeclined='Workspace trust was declined. Approve workspace trust in Claude Code to use this folder.';
const workspaceTrustManual='Could not safely select the workspace trust option. Open the terminal and confirm workspace trust manually.';
const workspaceTrustPending=approval=>approval?.outcome==='pending'||approval?.outcome==='resolving';
function workspaceTrustChanged(ctx){
 ctx.bindingRevision=(ctx.bindingRevision??0)+1;
 ctx.bindingChanged?.resolve();
}
function settleWorkspaceTrust(ctx,outcome='withdrawn'){
 const approval=ctx.trustApproval;
 if(!workspaceTrustPending(approval))return;
 if(approval.submitted)outcome=approval.decision==='deny'?'denied':'allowed';
 approval.outcome=outcome;
 approval.settledAt=Date.now();
 if(outcome==='denied'||outcome==='allowed'&&approval.submitted)ctx.trustCompletedRuns.add(approval.runId);
 approval.controller.abort();
 if(ctx.publishedPermissions.delete(permissionKey(approval.permission))&&!process.stdout.destroyed)permissionNotice(ctx,'_terminal_chat/permission_resolved',approval.permission);
 workspaceTrustChanged(ctx);
}
function expireWorkspaceTrust(ctx){
 const approval=ctx.trustApproval;
 if(approval?.outcome==='pending'&&Date.now()-approval.lastObservedAt>=WORKSPACE_TRUST_OBSERVATION_TTL_MS)settleWorkspaceTrust(ctx);
}
function closeWorkspaceTrust(ctx){
 ctx.trustProbe?.controller.abort();
 settleWorkspaceTrust(ctx);
}
async function warnWorkspaceTrustFailure(ctx,approval,decision){
 const current=()=>ctx.trustApproval===approval&&!ctx.retired&&!transportClosed&&!detached&&!closeRequested&&ctx.trustSuppressedRun!==approval.runId;
 if(!current())return;
 if(decision==='deny'){
  try{
   if(!await ctx.managed.captureWorkspaceTrust(approval.binding,AbortSignal.timeout(2500)))return;
  }catch(error){
   if(current())log('folder-trust-probe-error',{code:error.code??'CAPTURE_FAILED'});
   return;
  }
 }
 if(current())notice(ctx,'warning',workspaceTrustManual,undefined,'workspace-trust-manual-'+approval.runId);
}
async function answerWorkspaceTrust(ctx,approval,decision){
 approval.outcome='resolving';
 approval.decision=decision;
 try{
  const probe=ctx.trustProbe;
  probe?.controller.abort();
  await probe?.task;
  await ctx.managed.resolveWorkspaceTrust(approval.binding,approval.panel,decision,approval.controller.signal,()=>{
   approval.submitted=true;
  });
 }catch(error){
  if(!approval.controller.signal.aborted)log('workspace-trust-response-error',{code:error.code??'TERMINAL_INPUT_FAILED'});
 }finally{
  if(ctx.trustApproval===approval&&approval.outcome==='resolving'){
   settleWorkspaceTrust(ctx,decision==='deny'?'denied':'withdrawn');
   if(!approval.submitted)await warnWorkspaceTrustFailure(ctx,approval,decision);
  }
 }
}
function closePermissionRun(ctx,successor){
 settleWorkspaceTrust(ctx);
 for(const [key,binding] of ctx.publishedPermissions){
  if(successor&&binding.runId===ctx.runId&&!ctx.permissionReplies.has(key))successor.publishedPermissions.set(key,binding);
  else permissionNotice(ctx,'_terminal_chat/permission_resolved',binding);
 }
 ctx.publishedPermissions.clear();
 for(const entry of ctx.permissionReplies.values())entry.resolve({outcome:{outcome:'cancelled'}});
 ctx.permissionReplies.clear();
}
function requestPermission(ctx,params,sid,cardRun){
 const {_meta,toolCall,options}=params;
 const binding={sessionId:sid,runId:cardRun,requestId:_meta['terminal-chat/request-id'],questionIndex:_meta['terminal-chat/question-index']};
 if(sid!==ctx.sessionId||cardRun!==ctx.runId||cardRun!==ctx.permissionRun||transportClosed)return Promise.resolve({outcome:{outcome:'cancelled'}});
 return new Promise(resolve=>{
  const key=permissionKey(binding);
  ctx.publishedPermissions.set(key,binding);
  ctx.permissionReplies.set(key,{binding,resolve});
  permissionNotice(ctx,'_terminal_chat/permission_requested',{...binding,toolCall,options});
 });
}
function answerPermission(ctx,params){
 if(params?.requestId==='workspace-trust'){
  expireWorkspaceTrust(ctx);
  const approval=ctx.trustApproval;
  if(ctx.retired||transportClosed||detached||closeRequested||approval?.outcome!=='pending'||params.sessionId!==ctx.sessionId||
     Object.keys(approval.permission).some(key=>approval.permission[key]!==params[key]))return;
  const outcome=params.result?.outcome;
  const decision=outcome?.outcome==='cancelled'?'deny':outcome?.outcome!=='selected'?null:
   outcome.optionId==='trust_workspace'?'allow':outcome.optionId==='deny_workspace'?'deny':null;
  if(decision)void answerWorkspaceTrust(ctx,approval,decision);
  return;
 }
 const pending=params&&ctx.permissionReplies.get(permissionKey(params));
 if(!pending||params.sessionId!==ctx.sessionId||params.runId!==ctx.runId||
    Object.keys(pending.binding).some(key=>pending.binding[key]!==params[key]))return;
 ctx.permissionReplies.delete(permissionKey(params));
 pending.resolve(params.result);
}
// A native durable timeline must not be replaced by M1's 300-row panel tail.
function flushTitle(ctx){if(!ctx.pendingTitle||ctx.titleUpdating||!ctx.terminalClient||!ctx.boundAgentId||!ctx.titleSync)return;const title=ctx.pendingTitle,agentId=ctx.boundAgentId,client=ctx.terminalClient,sync=ctx.titleSync;ctx.titleUpdating=true;void sync.apply(client,title).then(applied=>{if(!ctx.retired&&applied!==false&&ctx.boundAgentId===agentId&&ctx.pendingTitle===title)ctx.pendingTitle=null;}).catch(e=>log('title-update-error',{error:String(e)})).finally(()=>{if(!ctx.retired)ctx.titleUpdating=false;});}
const transcriptReader=ctx=>{const modelOwner={ctx};return Object.assign(new TranscriptReader({window:Infinity,getModel:()=>modelOwner.ctx.boundOptions?.model}),{modelOwner});};
const activeCallback=(ctx,fn)=>(...args)=>{if(!ctx.retired)return fn(...args);};
const projectionKey=ctx=>JSON.stringify([ctx.sessionId,ctx.managed?.intent?.agentId,ctx.terminalId,ctx.runId]);
const localOutputChoices=directory?new LocalOutputChoices({directory}):null;
function showLocalOutput(ctx,row){const chosen=(ctx.managed?.historyBinding||ctx.readOnlyProjection)?localOutputChoices?.read(row.id)??row:localOutputChoices?.choose(row)??row;text(ctx,row.id,chosen.text);ctx.localOutputSent.add(row.id);clearTimeout(ctx.localOutputs.get(row.id)?.timer);ctx.localOutputs.delete(row.id);}
function flushLocalOutputs(ctx,{force=false}={}){if(ctx.retired)return;for(const [id,item]of ctx.localOutputs){if(force||item.row.format==='markdown'||Date.now()-item.at>=1500){try{showLocalOutput(ctx,item.row);}catch(e){log('local-output-persist-failed',{id,error:String(e)});}}}}
const emitUpdate=(ctx,u)=>ctx.projectionOutput?ctx.projectionOutput.push(u):send(ctx,u.method==='_terminal_chat/notice'?{jsonrpc:'2.0',...u}:{jsonrpc:'2.0',method:'session/update',params:{sessionId:ctx.sessionId,update:u}});
const forward=(ctx,u)=>ctx.readOnlyProjection?emitUpdate(ctx,u):ctx.barrier?ctx.barrier.push(u):emitUpdate(ctx,u);
const update=(ctx,u)=>{if(ctx.readOnlyProjection){forward(ctx,u);return;}if(u.toolCallId&&ctx.streaming?.hasPending()){ctx.deferredTools.set(u.toolCallId,u);return;}if(u.toolCallId)ctx.deferredTools.delete(u.toolCallId);forward(ctx,u);};
const notice=(ctx,level,message,code,id)=>emitUpdate(ctx,noticeUpdate(level,message,code,id));
function failPrompt(ctx,id,message,code='PromptNotSent'){
 notice(ctx,'error',message,code);
 send(ctx,{jsonrpc:'2.0',id,error:{code:-32001,message:'Message not sent.',data:{type:code}}});
}
function flushTools(ctx){if(ctx.streaming?.hasPending())return;for(const u of ctx.deferredTools.values())forward(ctx,u);ctx.deferredTools.clear();}
// Delivery cards belong exclusively to the foreground that created them.
// On load, replay frozen snapshots only; never update them from a later turn.
const recorded=(ctx,e)=>!!(e.recordId&&ctx.delivery?.state.recordMap[e.recordId]===e.id);
function replayDelivery(ctx,e){
 if(!e||ctx.replaySeen.has(e.id)||ctx.readOnlyProjection&&!e.cardSnapshot)return;
 ctx.replaySeen.add(e.id);
 const key=projectionKey(ctx);if(!ctx.projectedCards.has(key))ctx.projectedCards.set(key,new Set());ctx.projectedCards.get(key).add(e.id);
 if(ctx.loadTextSeen.has(e.id)&&!ctx.readOnlyProjection){
  const emit=ctx.delivery.emit;
  ctx.delivery.emit=u=>{if(u.sessionUpdate!=='user_message_chunk'&&u.messageId!=='flush-delivery-'+e.id)emit(u);};
  try{ctx.delivery.replayEntry(e);}finally{ctx.delivery.emit=emit;}
 }else ctx.delivery.replayEntry(e);
}
function replayCompletionsBefore(ctx,t){
 for(const entry of ctx.replayInteractionUpdates.filter(e=>e.at<=t).sort((a,b)=>a.at-b.at)){if(!ctx.replayProjectedInteractions.has(entry.update.toolCallId)){ctx.barrier?.excludeReplayWatermark(entry.update);update(ctx,entry.update);ctx.replayProjectedInteractions.add(entry.update.toolCallId);}}
 ctx.replayInteractionUpdates=ctx.replayInteractionUpdates.filter(e=>e.at>t);
}
function replayBefore(ctx,at){
 const t=Date.parse(at);if(!Number.isFinite(t))return;
 while(ctx.replayPending.length&&ctx.replayPending[0].createdAt<=t){const entry=ctx.replayPending.shift();replayCompletionsBefore(ctx,entry.createdAt);replayDelivery(ctx,entry);}
 replayCompletionsBefore(ctx,t);
}
function imageDeliveryCard(queue,update){
 const entry=update.status==='failed'&&update.rawInput?.messageId&&queue?.findEntry(update.rawInput.messageId);
 if(entry?.state!=='unverified')return update;
 const image=entry.image??entry.body?.split('\n').at(-1)?.startsWith('（附图：'+path.join(directory,'attachments')+path.sep);
 if(!image)return update;
 const message='图片消息送达待核实。请先核对对话记录和终端，再决定是否补发。';
 return {...update,title:'图片消息送达待核实',content:[{type:'content',content:{type:'text',text:message}}]};
}
const deliveryUpdate=(ctx,u)=>{if(!ctx.replayingCards&&!u.rawInput?.compaction&&!u.rawInput?.reconciled&&!u.rawInput?.claudeQueued&&u.sessionUpdate==='tool_call_update'&&!ctx.activity?.active?.entries.includes(u.rawInput?.messageId)&&!ctx.activity?.pending(u.rawInput?.messageId)&&!ctx.activity?.transferredId(u.rawInput?.messageId)&&!ctx.activity?.releasedId(u.rawInput?.messageId))return;forward(ctx,u);ctx.activity?.checkDelivery();};
const text=(ctx,messageId,value,user=false)=>update(ctx,{sessionUpdate:user?'user_message_chunk':'agent_message_chunk',messageId,content:{type:'text',text:value}});
function publish(ctx,localBatch){
 const delta=ctx.normalizer.delta(ctx.version);ctx.version=delta.version;
 for(const row of delta.rows){
  if(ctx.replaying)replayBefore(ctx,row.at);
  if(row.localOutput){queueLocalOutput(ctx,localBatch?.get(row.commandId)??row,localOutputChoices,showLocalOutput,flushLocalOutputs);continue;}
  if(row.kind==='user'||row.kind==='compaction'||row.kind==='divider')flushLocalOutputs(ctx,{force:true});
  if(row.kind==='compaction'){
   const entry=ctx.delivery?.findEntry(ctx.delivery?.state.recordMap[row.commandId])??ctx.delivery?.allEntries().find(e=>e.compactionRecordId===row.id.replace(/^compact:/,''));
   if(entry&&ctx.replaying)replayDelivery(ctx,entry);
   update(ctx,{sessionUpdate:'compaction_update',compactionId:row.id,status:row.status});continue;
  }
  if(['assistant','user','divider'].includes(row.kind)){
   if(row.kind==='assistant'&&!ctx.readOnlyProjection&&ctx.streaming?.suppress(row.id))continue;
   if(row.kind==='user'){
    const mapped=ctx.delivery?.state.recordMap[row.id];
    if(mapped){const entry=ctx.delivery.findEntry(mapped);if(ctx.readOnlyProjection&&!entry?.cardSnapshot)ctx.loadTextSeen.add(mapped);else{if(ctx.replaying)replayDelivery(ctx,entry);continue;}}
   }
   if(row.kind==='divider'&&row.text==='会话已清空'){ctx.clearPending=true;continue;}
   const id=row.kind==='assistant'?(ctx.messageIds.get(row.id.replace(/:\d+$/,''))??row.id):row.id;
   if(row.kind==='divider')notice(ctx,'info',row.text,undefined,id);
   else text(ctx,id,row.text,row.kind==='user');
  }
  else if(row.kind==='tool'){
   const known=ctx.sentTools.has(row.toolId);ctx.sentTools.add(row.toolId);
   const unknown=row.state==='unknown',result=ctx.outputs.get(row.toolId);
   const toolUpdate={sessionUpdate:known?'tool_call_update':'tool_call',toolCallId:row.toolId,
    title:row.description+(unknown?' (status unknown)':'')+(ctx.interactionCompletions.has(row.toolId)?' · '+ctx.interactionCompletions.get(row.toolId).title:''),kind:ctx.interactionCompletions.get(row.toolId)?.kind??({Bash:'execute',PowerShell:'execute',Read:'read',Edit:'edit',Write:'edit',Grep:'search',Glob:'search'})[row.name]??'other',
    status:({running:'in_progress',complete:'completed',failed:'failed',unknown:'failed'})[row.state],
    rawOutput:unknown?{message:'Status unknown: no tool completion record was received.'}:row.state==='failed'?{...result?.output,message:result?.output?.message||result?.text||'Tool execution failed.'}:result?.output,
    rawInput:{...ctx.inputs.get(row.toolId),_terminalChatTool:row.name},content:[...(ctx.interactionCompletions.get(row.toolId)?.content??[]),...(ctx.exitPlans.has(row.toolId)?[{type:'content',content:{type:'text',text:ctx.exitPlans.get(row.toolId)}}]:unknown?[{type:'content',content:{type:'text',text:'Status unknown: no tool completion record was received.'}}]:row.notificationText?[{type:'content',content:{type:'text',text:row.notificationText}}]:result?[{type:'content',content:{type:'text',text:result.text}}]:[]),...(row.subagentText?[{type:'content',content:{type:'text',text:row.subagentText}}]:[])]};
   update(ctx,toolUpdate);
   if(ctx.replaying&&ctx.interactionCompletions.has(row.toolId)&&!ctx.replayProjectedInteractions.has(row.toolId)){ctx.replayProjectedInteractions.add(row.toolId);if(!['complete','failed'].includes(row.state))update(ctx.interactionCompletions.get(row.toolId));}
  }
 }
}
function accept(ctx,record){
 if(isTranscriptSummary(record))return;
 if(record.isSidechain){ctx.normalizer.accept(record);return;}
 ctx.delivery?.displayRecord(record);
 ctx.delivery?.observeCompaction(record);
 if(!ctx.readOnlyProjection)ctx.activity?.record(record,{replay:ctx.replaying});
 if(ctx.replaying&&(!ctx.activity||ctx.readOnlyProjection)&&ctx.replayActivity&&record.type!=='queue-operation')ctx.replayActivity.replayRecord(record);
 if(!ctx.readOnlyProjection)ctx.streaming?.reconcileTranscript(record);
 for(const u of ctx.reader.extras.observe(record,{onConflict:detail=>log('thinking-snapshot-conflict',detail)})){if(u.sessionUpdate==='session_info_update')ctx.pendingTitle=u.title;if(u.sessionUpdate==='tool_call'){if(ctx.sentTools.has(u.toolCallId))continue;ctx.sentTools.add(u.toolCallId);ctx.exitPlans.set(u.toolCallId,u.rawInput.plan);}update(ctx,u);}
 if(record.type==='assistant')ctx.messageIds.set(record.uuid??record.id,record.message?.id??record.uuid??record.id);
 const blocks=Array.isArray(record.message?.content)?record.message.content:[];
 const unsupported=blocks.filter(b=>!['text','thinking','tool_use','tool_result','image'].includes(b.type)).length;
 if(unsupported)log.count('unsupported-blocks','blocks',{count:unsupported});
 const resultCount=blocks.filter(block=>block.type==='tool_result').length;
 for(const b of blocks){
  if(b.type==='tool_use')ctx.inputs.set(b.id,b.input);
  if(b.type==='tool_result'&&typeof b.tool_use_id==='string')ctx.outputs.set(b.tool_use_id,projectToolResult(b,record,resultCount));
 }
 const before=ctx.normalizer.version;ctx.normalizer.accept(record);
 if(ctx.normalizer.version===before)log.count('skipped-record',record.type,{type:record.type});
 // Auxiliary identities follow the same bounded window as the M1 tool cache.
 for(const map of [ctx.outputs,ctx.inputs,ctx.messageIds])while(map.size>1200)map.delete(map.keys().next().value);
}
const isEmptyDirCacheHit=(cache,dir,stat,nowMs,maxSkips)=>Boolean(
 stat&&!stat.isSymbolicLink()&&stat.isDirectory()&&cache&&cache.dir===dir&&stat.ino!==0n&&
 sameStat(cache,stat)&&nowMs-cache.scannedAt<1000&&cache.skips<maxSkips&&
 cache.cachedAtNs-(stat.mtimeNs>stat.ctimeNs?stat.mtimeNs:stat.ctimeNs)>=100_000_000n
);
const makeEmptyDirCache=(dir,stat,nowMs)=>({
 dir,dev:stat.dev,ino:stat.ino,size:stat.size,nlink:stat.nlink,mtimeNs:stat.mtimeNs,ctimeNs:stat.ctimeNs,
 cachedAtNs:BigInt(nowMs)*1_000_000n,scannedAt:nowMs,skips:0,
});
async function refresh(ctx,{readOnly=false}={}){
 if(ctx.retired||!ctx.terminalId||!directory||!ctx.regFile)return false;
 try{
  if(!/^[a-zA-Z0-9_-]{1,128}$/.test(ctx.terminalId))throw Error('终端绑定无效');
  const reg=JSON.parse(await fs.promises.readFile(ctx.regFile,'utf8'));
  if(ctx.retired)return false;
  if(reg.v!==1||reg.terminalId!==ctx.terminalId||!reg.sessionId||!path.isAbsolute(reg.transcriptPath)||reg.managedAgentId!==ctx.managed.intent?.agentId||reg.managedSessionId!==ctx.managed.sid)throw Error('登记文件无效或工作区身份不符');
  if(readOnly&&(reg.runId!==ctx.runId||reg.managedAgentId!==ctx.managed.intent.agentId||reg.managedSessionId!==ctx.managed.sid))throw Error('终端历史登记身份不符');
  const stream=!readOnly&&reg.runId===ctx.runId&&ctx.streaming;
  if(stream){
   stream.sessionId=ctx.reader.current?.sessionId??reg.sessionId;
   if(stream.sessionId!==reg.sessionId)stream.switchCursor??={identity:stream.identity,offset:stream.offset};
   else stream.switchCursor=null;
   stream.poll();
  }
  ctx.delivery?.observeInputRegistration?.(reg);
  if(!readOnly)await ctx.interactions?.poll();
  if(ctx.retired)return false;
  if(!readOnly&&reg.managedAgentId&&reg.terminalVisible!==true){
   const dir=path.join(directory,'notifications',ctx.runId);
   const dirStat=fs.lstatSync(dir,{bigint:true,throwIfNoEntry:false}),nowMs=Date.now();
   if(isEmptyDirCacheHit(ctx.notificationDirEmpty,dir,dirStat,nowMs,4)){ctx.notificationDirEmpty.skips++;}
   else if(dirStat){
    let names=[];try{names=fs.readdirSync(dir);}catch(e){if(e.code!=='ENOENT')throw e;}
    ctx.notificationDirEmpty=!names.length&&!dirStat.isSymbolicLink()&&dirStat.isDirectory()?makeEmptyDirCache(dir,dirStat,nowMs):null;
    for(const name of names){
     if(!/^[a-f0-9-]+\.json$/i.test(name))continue;
     const n=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
     if(ctx.notificationSeen.has(n.id))continue;
     if(n.terminalId===ctx.terminalId&&n.runId===ctx.runId&&n.sessionId===reg.sessionId&&!pendingInteraction(directory,ctx.runId)){
      await displayNotice(ctx,'fallback-permission-'+n.id,'warning',fallbackNotice);
      if(ctx.retired)return false;
     }
     ctx.notificationSeen.add(n.id);
     fs.unlinkSync(path.join(dir,name));
    }
    while(ctx.notificationSeen.size>2000)ctx.notificationSeen.delete(ctx.notificationSeen.values().next().value);
   }
  }
  const sessions=reg.sessions??[{sessionId:reg.sessionId,transcriptPath:reg.transcriptPath}];
  const current=ctx.reader.current;
  const index=current?sessions.findIndex(s=>s.sessionId===current.sessionId&&s.transcriptPath===current.path):0;
  let count=0;
  for(const session of sessions.slice(Math.max(index,0))){
   const pendingFirstWrite=ctx.delivery?.state.entries.some(e=>e.sessionId===session.sessionId&&e.awaitingTranscript&&['writing','verifying'].includes(e.state)&&Date.now()<e.verifyDeadline);
   if(pendingFirstWrite){try{await fs.promises.stat(session.transcriptPath);}catch(e){if(ctx.retired)return false;if(e.code==='ENOENT')continue;throw e;}}
   if(ctx.retired)return false;
   const switching=ctx.reader.current&&(ctx.reader.current.sessionId!==session.sessionId||ctx.reader.current.path!==session.transcriptPath);
   const polled=await pollReader(ctx,ctx.reader,{...session,userPromptSeen:session.userPromptSeen||(session.sessionId===reg.sessionId&&reg.userPromptSeen)});if(ctx.retired)return false;count+=polled.records.length;
   if(!readOnly&&!polled.waiting&&!session.snapshotEmpty)await observeTranscript(directory,reg,session,()=>!ctx.retired);
   if(ctx.retired)return false;
   // Auxiliary reads must never discard main records whose cursor advanced.
   let children;
   try{children=await pollReader(ctx,ctx.childReader,session);}
   catch(e){if(ctx.retired)return false;const warnings=[];ctx.childReader.warn(subagentDirectory(session.transcriptPath),e,warnings);children={agents:[],warnings};}
   if(ctx.retired)return false;
   let childrenAccepted=false;
   const acceptChildren=()=>{if(childrenAccepted)return;childrenAccepted=true;for(const child of children.agents){ctx.normalizer.acceptSubagent(null,child);publish(ctx);for(const record of child.records){ctx.normalizer.acceptSubagent(record,child);publish(ctx);}count+=child.records.length;}};
   const boundary=()=>{ctx.normalizer.endUnresolved();publish(ctx);ctx.normalizer.segment++;ctx.normalizer.subagents.agents.clear();notice(ctx,'info',ctx.clearPending?'Conversation cleared and switched.':'Conversation switched.',undefined,'segment-'+ctx.normalizer.segment);ctx.clearPending=false;};
   // Buffer history before parent declarations, as native sidechain replay does.
   // Completed parent cards can leave the ordinary window later in this pass.
   if(!polled.rotated||!switching)acceptChildren();
   const publishBatch=records=>{
    if(!records.length)return;
    const seen=new Set();
    const localBatch=collectLocalCommandOutputs(records.filter(record=>{
     const id=record.uuid??record.id;
     if(!id||record.isSidechain||ctx.normalizer.seen.has('record:'+id)||seen.has(id))return false;
     seen.add(id);return true;
    }),ctx.normalizer.local);
    for(const record of records){accept(ctx,record);publish(ctx,localBatch);}
   };
   if(polled.rotated&&switching){
    publishBatch(polled.records.slice(0,polled.previousCount));
    flushLocalOutputs(ctx,{force:true});boundary();ctx.normalizer.local=null;
    if(stream&&stream.sessionId!==session.sessionId){
     if(stream.switchCursor)Object.assign(stream,stream.switchCursor);
     stream.sessionId=session.sessionId;
     stream.poll();
     if(session.sessionId===reg.sessionId)stream.switchCursor=null;
    }
    acceptChildren();
    publishBatch(polled.records.slice(polled.previousCount));
   }else publishBatch(polled.records);
   acceptChildren();
   ctx.publishedCursor=projectionCursor(ctx);
   for(const w of children.warnings)log('warning',{warning:w});
   for(const w of polled.warnings)log.count('warning',String(w).replace(/\d+/g,'#'),{warning:w});
  }
  publish(ctx);flushLocalOutputs(ctx,{force:ctx.replaying||reg.ended});if(!readOnly){flushTools(ctx);flushTitle(ctx);ctx.streaming?.drainLifecycle();}
  if(reg.ended&&!isSessionSwitchEnd(reg.endReason)&&!ctx.registration?.ended){ctx.normalizer.endUnresolved();publish(ctx);if(ctx.activity)ctx.activity.terminalEnded(await managedExit(directory,ctx.terminalId,ctx.runId));}
  ctx.registration=reg;ctx.warning=null;
  if(!readOnly)ctx.hub?.watch([directory,path.dirname(ctx.regFile),path.dirname(reg.transcriptPath),subagentDirectory(reg.transcriptPath),path.join(directory,'streams'),...(ctx.runId?[path.join(directory,'interactions',ctx.runId)]:[])]);
  return count>0;
 }catch(e){
  if(ctx.retired)return false;
  const message='无法读取终端会话：'+(e.code??e.message);
  if(ctx.warning!==message){ctx.warning=message;notice(ctx,'warning','聊天记录暂时无法完整显示。请重新打开对话。');log('warning',message);}
  return false;
 }
}
function pollReader(ctx,target,session){
 const task=target.poll(session);
 let tasks=ctx.readerTasks.get(target);
 if(!tasks){tasks=new Set();ctx.readerTasks.set(target,tasks);}
 tasks.add(task);
 return task.finally(()=>{
  if(ctx.retired)return;
  tasks.delete(task);
  if(!tasks.size)ctx.readerTasks.delete(target);
 });
}
function registrationSessions(reg){
 return Array.isArray(reg?.sessions)?reg.sessions:reg?.sessionId&&reg.transcriptPath?[{sessionId:reg.sessionId,transcriptPath:reg.transcriptPath}]:[];
}
function cursorSnapshot(value){
 const current=value?.current;
 return current?{path:current.path,sessionId:current.sessionId,identity:current.identity,offset:current.offset,maxBytes:current.maxBytes}:null;
}
function projectionCursor(ctx){
 const main=cursorSnapshot(ctx.reader);
 if(!main)return null;
 return {main,childSession:ctx.childReader.session,children:[...ctx.childReader.readers].map(([id,reader])=>[id,cursorSnapshot(reader)])};
}
async function restoreCursor(ctx,target,cursor){
 if(!cursor||ctx.retired)return;
 const handle=await fs.promises.open(cursor.path,'r').catch(error=>{if(error.code!=='ENOENT'&&!ctx.retired)throw error;});
 if(!handle)return;
 let installed=false;
 try{
  if(ctx.retired)return;
  const stat=await handle.stat();
  if(ctx.retired)return;
  const identity=[stat.dev,String(stat.ino),stat.birthtimeMs].join(':');
  if(!stat.isFile()||identity!==cursor.identity||stat.size<cursor.offset)return;
  target.current={...cursor,handle};
  installed=true;
 }finally{if(!installed)await handle.close();}
}
async function resetProjection(ctx){
 const oldReader=ctx.reader,oldChildReader=ctx.childReader;
 ctx.reader=transcriptReader(ctx);ctx.childReader=new SubagentReader();ctx.normalizer=new Normalizer();ctx.version=0;
 ctx.publishedCursor=null;
 for(const item of ctx.localOutputs.values())clearTimeout(item.timer);ctx.localOutputs.clear();ctx.localOutputSent.clear();ctx.sentTools.clear();ctx.outputs.clear();ctx.inputs.clear();ctx.messageIds.clear();ctx.exitPlans.clear();
 await Promise.all([oldReader.close(),oldChildReader.close()]);
}
async function restoreProjectionCursor(ctx,snapshot){
 const cursor=snapshot.main;
 await restoreCursor(ctx,ctx.reader,cursor);
 if(ctx.retired)return false;
 if(ctx.reader.current){
  ctx.childReader.session=snapshot.childSession;
  for(const [id,childCursor] of snapshot.children){
   const child=transcriptReader(ctx);
   await restoreCursor(ctx,child,childCursor);
   if(ctx.retired){await child.close();return false;}
   if(child.current)ctx.childReader.readers.set(id,child);
  }
 }
 return !ctx.retired;
}

async function adoptLoadProjection(ctx,sessions){
 const view=ctx.loadProjection;
 if(!view)return true;
 ctx.loadProjection=null;
 const snapshot=view.publishedCursor,cursor=snapshot?.main;
 if(!cursor||projectionKey(view)!==projectionKey(ctx)||!sessions.some(item=>item.sessionId===cursor.sessionId&&item.transcriptPath===cursor.path))return true;
 await resetProjection(ctx);
 if(ctx.retired||!await restoreProjectionCursor(ctx,snapshot))return false;
 if(!ctx.reader.current)return true;
 const {normalizer,version,outputs,inputs,sentTools,messageIds,localOutputSent,exitPlans,clearPending}=view;
 Object.assign(ctx,{normalizer,version,outputs,inputs,sentTools,messageIds,localOutputSent,exitPlans,clearPending,publishedCursor:snapshot});
 ctx.reader.extras=view.reader.extras;view.reader.modelOwner.ctx=ctx;
 return true;
}

async function bind(ctx,sid){
 if(ctx.retired)return false;
 closeWorkspaceTrust(ctx);
 let nextReg=null;
 try{nextReg=JSON.parse(await fs.promises.readFile(ctx.regFile,'utf8'));}catch(error){if(ctx.retired)return false;log('registration-read-error',{code:error.code??'INVALID_JSON'});}
 if(ctx.retired)return false;
 const owner=ctx.projectedOwner;
 const sessions=registrationSessions(nextReg);
 const valid=sessions.length>0&&nextReg?.v===1&&nextReg.terminalId===ctx.terminalId&&nextReg.runId===ctx.runId&&nextReg.managedAgentId===ctx.managed?.intent?.agentId&&nextReg.managedSessionId===sid;
 const snapshot=ctx.loadProjection?.publishedCursor??projectionCursor(ctx)??ctx.cursorHandoff;
 const cursor=snapshot?.main;
 const continuous=!!(valid&&ctx.projectedSid===sid&&owner?.sid===sid&&owner.agentId===ctx.managed.intent.agentId&&cursor&&sessions.some(item=>item.sessionId===cursor.sessionId&&item.transcriptPath===cursor.path));
 const preserve=continuous&&owner.terminalId===ctx.terminalId&&owner.runId===ctx.runId&&ctx.reader.current;
 if(!preserve)ctx.interactionCompletions.clear();
 if(ctx.interactions){ctx.interactions.close();ctx.interactions=null;closePermissionRun(ctx);}
 for(const item of ctx.deferredTools.values())emitUpdate(ctx,item);
 ctx.deferredTools.clear();ctx.streaming=null;ctx.replaying=false;ctx.replayingCards=false;ctx.replaySeen=new Set();ctx.replayPending=[];ctx.replayInteractionUpdates=[];ctx.replayProjectedInteractions.clear();
 if(typeof finishForeground==='function')finishForeground(ctx);
 await ctx.activity?.close();if(ctx.retired)return false;ctx.activity=null;
 await ctx.delivery?.close();if(ctx.retired)return false;await ctx.terminalClient?.close();if(ctx.retired)return false;ctx.terminalClient=null;
 await ctx.hub?.close();if(ctx.retired)return false;await ctx.barrier?.close();if(ctx.retired)return false;
 if(!preserve){
  await resetProjection(ctx);if(ctx.retired)return false;
  ctx.cursorHandoff=snapshot;
  if(continuous&&!ctx.loadProjection){
   if(!await restoreProjectionCursor(ctx,snapshot))return false;
  }
 }
 ctx.registration=null;ctx.warning=null;ctx.clearPending=false;
 ctx.sessionId=sid;
 ctx.pendingTitle=null;ctx.boundAgentId=null;ctx.titleSync=null;
 if(!valid){ctx.loadProjection=null;return false;}
 if(!await connectRun(ctx,sid)||ctx.retired)return false;
 if(ctx.loadProjection&&(!await adoptLoadProjection(ctx,sessions)||ctx.retired))return false;
 const formal=process.env.TERMINAL_CHAT_FORMAL_PROVIDER==='1';
 const guardedUpdate=activeCallback(ctx,value=>update(ctx,value));
 ctx.delivery.freezeWritten?.(ctx.delivery.state.entries.map(e=>e.id));
 ctx.activity=new Activity({queue:ctx.delivery,formal,lifecycle:event=>{
  if(ctx.retired)return;
  if(event.state!=='started'){if(typeof finishForeground==='function')finishForeground(ctx);}
  else if(typeof startForeground==='function')startForeground(ctx);
  if(formal)send(ctx,{jsonrpc:'2.0',method:'_terminal_chat/turn',params:{...event,generation:lifecycleGeneration,sequence:++lifecycleSequence}});
 },result:activeCallback(ctx,(id,stopReason)=>result(ctx,id,{stopReason})),fail:activeCallback(ctx,(id,error)=>send(ctx,{jsonrpc:'2.0',id,error:{code:-32001,message:'本轮失败',data:{type:error.type}}})),emit:guardedUpdate,log});
 ctx.activity.trackRecoveredDelivery();
 const conflictTurns=new Set();
 ctx.streaming=new Streaming({directory,terminalId:ctx.terminalId,runId:ctx.runId,sessionId:nextReg.sessionId,emit:guardedUpdate,activity:ctx.activity,log,onConflict:({runId,sessionId,turnId})=>{
  const id=JSON.stringify([runId,sessionId,turnId]);
  if(ctx.retired||conflictTurns.has(id))return;
  conflictTurns.add(id);
  notice(ctx,'warning','本轮实时回复可能不完整，请重新打开对话查看完整内容。',undefined,'stream-conflict-'+id);
 }});ctx.streaming.poll({replay:true});
 const loadHandoff=ctx.projectedOwner?.sid===sid&&ctx.projectedOwner.agentId===ctx.managed.intent.agentId&&ctx.projectedOwner.terminalId===ctx.terminalId&&ctx.projectedOwner.runId===ctx.runId;
 if(loadHandoff){for(const id of ctx.loadSeen)ctx.replaySeen.add(id);for(const id of ctx.projectedCards.get(projectionKey(ctx))??[])ctx.replaySeen.add(id);}else ctx.loadTextSeen.clear();
 if(loadHandoff&&ctx.replayActivity?.recoveryRecord&&formal)ctx.activity.recoveryRecord=ctx.replayActivity.recoveryRecord;
 ctx.replayPending=ctx.delivery.allEntries().filter(e=>!recorded(ctx,e)).sort((a,b)=>(a.createdAt??0)-(b.createdAt??0));
 ctx.replayingCards=true;ctx.replaying=true;
 try{await refresh(ctx);}
 finally{
  // Recorded entries were emitted at their user row. Whatever never matched a
  // transcript row goes last; undated leftovers keep queue order.
  const tailEntries=ctx.retired?[]:[...ctx.replayPending,...ctx.delivery.allEntries().filter(e=>!ctx.replaySeen.has(e.id))].filter((e,i,a)=>a.findIndex(x=>x.id===e.id)===i).sort((a,b)=>(a.createdAt??0)-(b.createdAt??0));
  for(const e of tailEntries){replayCompletionsBefore(ctx,e.createdAt??-Infinity);replayDelivery(ctx,e);}
  if(!ctx.retired){ctx.replayPending=[];if(loadHandoff)for(const id of ctx.replaySeen)ctx.loadSeen.add(id);replayCompletionsBefore(ctx,Infinity);ctx.replayInteractionUpdates=[];ctx.replayProjectedInteractions.clear();ctx.replaying=false;ctx.replayingCards=false;}
 }
 if(ctx.retired)return false;
 ctx.streaming.finishReplay();
 if(ctx.retired)return false;
 if(formal){const frame=await ctx.delivery.inspect();if(ctx.retired)return false;ctx.activity.recover(ctx.streaming.recoveryActivity(),frame);}
 ctx.delivery.kick();
 ctx.hub=new ChangeHub(()=>refresh(ctx),{interval:1000,coalesce:20,watch:process.env.TERMINAL_CHAT_NO_WATCH!=='1'});ctx.hub.watch([directory]);ctx.hub.start();
 update(ctx,ctx.commands.update);
 ctx.projectedSid=sid;ctx.projectedOwner={sid,agentId:ctx.managed.intent.agentId,terminalId:ctx.terminalId,runId:ctx.runId};
 ctx.loadSeen.clear();ctx.loadTextSeen.clear();ctx.replayActivity=null;ctx.cursorHandoff=null;
 return true;
}
async function connectRun(ctx,sid){
 if(ctx.retired)return false;
 closeWorkspaceTrust(ctx);
 const owner=ctx.managed,boundTerminal=ctx.terminalId,boundRun=ctx.runId,boundRegFile=ctx.regFile;
 const currentRun=()=>!ctx.retired&&ctx.terminalId===boundTerminal&&ctx.runId===boundRun;
 let registration;
 if(directory&&boundTerminal&&boundRegFile){
  try{registration=JSON.parse(await fs.promises.readFile(boundRegFile,'utf8'));}catch{}
  if(ctx.retired)return false;
 }
 if(registration?.v!==1||registration.terminalId!==boundTerminal||boundRun&&registration.runId!==boundRun||registration.managedAgentId!==owner.intent?.agentId||registration.managedSessionId!==sid){
  // No terminal binding: no queue, no files, no daemon connection.
  ctx.delivery=null;ctx.activity=null;ctx.streaming=null;ctx.registration=null;ctx.barrier=null;return false;
 }
 await withRegistrationLock(directory,boundTerminal,async()=>{
  if(ctx.retired)return;
  const reg=JSON.parse(await fs.promises.readFile(boundRegFile,'utf8'));
  if(ctx.retired)return;
  const current=JSON.parse(await fs.promises.readFile(registrationPath(directory,boundTerminal),'utf8'));
  if(ctx.retired)return;
  if(reg.runId===boundRun&&current.runId===reg.runId&&current.managedAgentId===owner.intent.agentId&&current.managedSessionId===sid)await writeRegistration(directory,{...current,acpSessionId:sid});
 });
 if(ctx.retired)return false;
 const cardRun=ctx.runId;
 ctx.permissionRun=cardRun;
 const resolvePublished=row=>{
  if(!currentRun())return;
  const binding={sessionId:sid,runId:cardRun,requestId:row.id,questionIndex:row.questionIndex};
  const key=permissionKey(binding);
  if(!ctx.publishedPermissions.delete(key))return;
  const pending=ctx.permissionReplies.get(key);
  ctx.permissionReplies.delete(key);
  permissionNotice(ctx,'_terminal_chat/permission_resolved',binding);
  pending?.resolve({outcome:{outcome:'cancelled'}});
 };
 permissionNotice(ctx,'_terminal_chat/permission_bind',{sessionId:sid,runId:cardRun,confirmResolution:true});
 ctx.publishedPermissions.clear();
 ctx.interactions=new InteractionBridge({directory,terminalId:ctx.terminalId,runId:ctx.runId,sessionId:sid,
  requestPermission:params=>currentRun()?requestPermission(ctx,params,sid,cardRun):Promise.resolve({outcome:{outcome:'cancelled'}}),
  withdrawPermission:resolvePublished,onDecisionState:(previous,state)=>{
   if(state==='consumed'||state==='withdrawn')resolvePublished(previous);
  },emit:(u,meta)=>{if(!currentRun())return;if(meta?.completion&&u.sessionUpdate==='tool_call_update')ctx.interactionCompletions.set(u.toolCallId,u);if(ctx.replaying&&meta?.completion)ctx.replayInteractionUpdates.push({update:u,at:meta?.at??-Infinity});else update(ctx,u);},log});
 const hidden=registration.terminalVisible!==true&&owner.runtime.hiddenTerminal!==false;
 await startCommandMenu(ctx,registration.cwd,hidden);
 if(ctx.retired)return false;
 const agentId=ctx.managed.intent.agentId;
 ctx.boundAgentId=agentId;
 if(agentId){ctx.titleSync=new TitleSync({directory,agentId,log});await ctx.titleSync.ready;}
 if(ctx.retired)return false;
 ctx.barrier=new ReadinessBarrier({agentId,url:process.env.TERMINAL_CHAT_DAEMON_URL??process.env.TERMINAL_MIRROR_DAEMON_URL,emit:activeCallback(ctx,value=>emitUpdate(ctx,value)),log,keepAlive:true,userReplaySuppressed:()=>ctx.nativeTextPromptId!==null,timeoutMs:Math.min(10000,Math.max(25,Number(process.env.TERMINAL_CHAT_READY_TIMEOUT_MS??10000)))});
 await ctx.barrier.prepare();
 if(ctx.retired)return false;
 ctx.terminalClient=ctx.barrier.observation?.client??null;
 const boundTerminalId=ctx.terminalId,boundRunId=ctx.runId;
 const stopSamples=new WeakMap();
 let inputBinding;
 const connectionEvidence=new WeakMap();
 let connecting, retryAt=0;
 const connectionLost=binding=>!binding||binding.client.isConnected===false||binding.connection.losses!==binding.losses;
 async function ensureTerminalClient(){
  if(ctx.terminalClient&&ctx.terminalClient.isConnected!==false)return ctx.terminalClient;
  if(connecting)return connecting;
  if(Date.now()<retryAt)throw Error('终端连接正在恢复');
  const old=ctx.terminalClient;
  connecting=(async()=>{
   await old?.close();
   if(!currentRun())throw Error('STALE_SESSION');
   const client=new DaemonClient({url:localEndpoint(process.env.TERMINAL_CHAT_DAEMON_URL),clientId:'terminal-chat-delivery-'+boundTerminalId,clientType:'cli',reconnect:{enabled:false}});
   try{
    await client.connect();
    if(!currentRun())throw Error('STALE_SESSION');
    ctx.terminalClient=client;
    return client;
   }catch(error){retryAt=Date.now()+1000;await client.close();throw error;}
  })();
  try{return await connecting;}finally{connecting=undefined;}
 }
 const deliveryLog=(event,detail)=>{
  const entry=detail.id?ctx.delivery?.findEntry(detail.id):detail.error&&ctx.delivery?.state.entries.find(row=>['queued','writing','verifying'].includes(row.state));
  if(entry?.image&&(event==='delivery-unverified'||detail.reason||detail.error)){log(event,{id:entry.id,state:entry.state});return;}
  log(event,detail);
 };
 ctx.delivery=new DeliveryQueue({directory,terminalId:ctx.terminalId,runId:ctx.runId,managed:hidden,log:deliveryLog,emit:activeCallback(ctx,value=>deliveryUpdate(ctx,imageDeliveryCard(ctx.delivery,value))),
  echo:()=>{if(!currentRun())throw Error('STALE_SESSION');return inputBinding.client.captureTerminal(boundTerminalId,{stripAnsi:true});},
  watchWriteConnection:()=>{const binding=inputBinding;return ()=>connectionLost(binding);},
  inputInvalidated:()=>{
   if(ctx.retired||inputBinding?.invalidated||ctx.terminalId!==boundTerminalId||ctx.runId!==boundRunId||ctx.terminalClient!==inputBinding?.client||connectionLost(inputBinding))return true;
   // refresh has already observed this record; never read registration here.
   const r=ctx.registration;
   return r&&r!==inputBinding?.observedRegistration&&(r.terminalId!==boundTerminalId||r.runId!==boundRunId||r.sessionId!==inputBinding?.sessionId||r.transcriptPath!==inputBinding?.transcriptPath||r.ended&&!isSessionSwitchEnd(r.endReason));
  },
  inspect:async()=>{
   if(!currentRun())throw Error('STALE_SESSION');
   // Activity shares inspect. An in-flight input unit keeps its original binding;
   // concurrent polls must neither capture again nor replace its loss baseline.
   if(ctx.delivery?.state.entries.some(e=>e.state==='writing'))return {ready:false,reason:'writing'};
   const reg=JSON.parse(await fs.promises.readFile(ctx.regFile,'utf8'));
   if(!currentRun())throw Error('STALE_SESSION');
   if(reg.v!==1||reg.terminalId!==ctx.terminalId||(ctx.runId&&reg.runId!==ctx.runId)||reg.managedAgentId!==ctx.managed.intent?.agentId||reg.managedSessionId!==ctx.managed.sid)throw Error('写入登记身份无效');
   if(reg.ended&&isSessionSwitchEnd(reg.endReason))return {ready:false,reason:'正在切换会话'};
   if(reg.ended)return {ready:false,reason:'ended',exit:await managedExit(directory,boundTerminalId,boundRunId)};
   if(pendingInteraction(directory,ctx.runId))return {ready:false,reason:'请先处理上面的审批或提问，处理完会自动发送；如果直接在对话里发新消息，上面的卡片可能会被取消'};
   const client=await ensureTerminalClient();
   if(!currentRun())throw Error('STALE_SESSION');
   let connection=connectionEvidence.get(client);
   if(!connection){connection={losses:0};connectionEvidence.set(client,connection);client.subscribeConnectionStatus?.(state=>{if(state.status!=='connected')connection.losses++;});}
   const losses=connection.losses;
   const {terminals}=await client.listTerminals();if(!currentRun())throw Error('STALE_SESSION');const present=terminals.some(t=>t.id===ctx.terminalId&&(!t.workspaceId||t.workspaceId===reg.workspaceId));
   if(!present)return {ready:false,reason:'ended',exit:await managedExit(directory,boundTerminalId,boundRunId)};
   const capture=await client.captureTerminal(ctx.terminalId,{stripAnsi:true});
   if(!currentRun())throw Error('STALE_SESSION');
   if(ctx.terminalClient!==client||connectionLost({client,connection,losses}))return {ready:false,reason:'no-capture'};
   // An inspect already awaiting RPCs can finish after paste. Keep the binding
   // fixed for the whole writing unit, including its latched loss evidence.
   if(ctx.delivery?.state.entries.some(e=>e.state==='writing'))return {ready:false,reason:'writing'};
   inputBinding={client,connection,losses,workspaceId:reg.workspaceId,sessionId:reg.sessionId,transcriptPath:reg.transcriptPath,observedRegistration:ctx.registration};
   if(Array.isArray(capture.lines))stopSamples.set(capture.lines,inputBinding);
   return {...terminalState({lines:capture.lines,present}),lines:capture.lines,sessionId:reg.sessionId,transcriptPath:reg.transcriptPath,awaitingTranscript:!reg.userPromptSeen&&reg.sessions?.some(s=>s.sessionId===reg.sessionId&&s.transcriptPath===reg.transcriptPath&&s.awaitingTranscript&&!s.userPromptSeen)===true};
  },
  write:async(target,data)=>{if(!currentRun()||target!==ctx.terminalId)throw Error('终端写入绑定不符');ctx.terminalClient.sendTerminalInput(ctx.terminalId,{type:'input',data});}
 });
 const registeredInput=frame=>{
  const r=JSON.parse(fs.readFileSync(ctx.regFile,'utf8'));
  return currentRun()&&!r.ended&&r.v===1&&r.terminalId===boundTerminalId&&r.runId===boundRunId&&
   r.managedAgentId===ctx.managed.intent.agentId&&r.managedSessionId===ctx.managed.sid&&
   !!r.workspaceId&&r.workspaceId===inputBinding?.workspaceId&&validRegistrationId(r.sessionId)&&r.sessionId===frame.sessionId&&
   typeof r.transcriptPath==='string'&&path.isAbsolute(r.transcriptPath)&&r.transcriptPath===frame.transcriptPath;
 };
 ctx.delivery.controlInputCurrent=(first,latest)=>{
  const original=stopSamples.get(first.lines),fresh=stopSamples.get(latest.lines);
  return !!original&&!!fresh&&original.workspaceId===fresh.workspaceId&&original.client===fresh.client&&ctx.terminalClient===fresh.client&&!original.invalidated&&!connectionLost(original)&&registeredInput(latest);
 };
 ctx.delivery.detachedInputCurrent=registeredInput;
 ctx.delivery.canCloseMenu=()=>!ctx.retired&&!pendingInteraction(directory,ctx.runId)&&!ctx.activity?.active?.busySeen;
 ctx.delivery.observeInputRegistration=r=>{if(!ctx.retired&&inputBinding&&(r.terminalId!==boundTerminalId||r.runId!==boundRunId||r.sessionId!==inputBinding.sessionId||r.transcriptPath!==inputBinding.transcriptPath||r.ended&&!isSessionSwitchEnd(r.endReason)))inputBinding.invalidated=true;};
 return true;
}

async function startCommandMenu(ctx,cwd,hidden){
 const generation=ctx.managed.intent.activateRequest,key=JSON.stringify([ctx.sessionId,generation,cwd,hidden]);
 const previous=ctx.commandMenu;
 if(previous?.key===key&&(previous.runId===undefined||previous.runId===ctx.runId)){
  previous.runId=ctx.runId;
  return previous.base;
 }
 const menu={key,runId:ctx.runId,base:discoverCommands({managed:hidden})};
 ctx.commandMenu=menu;
 const current=()=>!ctx.retired&&ctx.commandMenu===menu&&(menu.runId===undefined||ctx.runId===menu.runId)&&ctx.managed.intent.activateRequest===generation&&!transportClosed;
 const base=await menu.base;
 if(!current())return;
 ctx.commands=base;
 update(ctx,base.update);
 const fresh=ctx.freshCommands;
 ctx.freshCommands=false;
 const publish=(u,next)=>{if(current()){ctx.commands=next;update(ctx,u);}};
 ctx.commandDiscovery=(async()=>{
  if(!cwd)return;
  let fallback=base;
  try{fallback=await discoverCommands({homeDir:os.homedir(),cwd,managed:hidden});}
  catch(error){if(current())log('commands-discover-warning',{code:error.code??'SCAN_FAILED'});}
  if(!current())return;
  const count=fallback.errors?.length;
  if(count){
   log('commands-discover-warning',{count});
   notice(ctx,'warning','已跳过 '+count+' 项自定义命令，请检查用户或项目的 .claude/commands 目录。',undefined,'commands-skipped-'+createHash('sha256').update(JSON.stringify([ctx.sessionId,generation,cwd])).digest('hex'));
  }
  const next=nativeCommands?nativeCommands.open(cwd,{fresh,fallback,onUpdate:publish}):fallback;
  publish(next.update,next);
 })().catch(error=>{if(current())log('commands-discover-warning',{code:error.code??'MENU_FAILED'});});
}
const managedRuntime=process.env.TERMINAL_CHAT_RUNTIME;
const makeManaged=()=>directory&&managedRuntime?new ManagedBridge({directory,runtimeFile:managedRuntime,log,directMcp:process.argv.includes(directFlag)}):null;
function makeSession(sessionId,managed=makeManaged()){
 const ctx={
  sessionId,managed,retired:false,bound:false,managedPolling:false,managedOpening:false,freshCommands:false,
  sessionWork:Promise.resolve(),requests:{pending:null},
  nativeTextPromptId:null,permissionReplies:new Map(),publishedPermissions:new Map(),deferredTools:new Map(),
  trustRevisions:new Map(),trustCompletedRuns:new Set(),trustWarnedRuns:new Set(),
  childReader:new SubagentReader(),normalizer:new Normalizer(),version:0,readerTasks:new Map(),
  localOutputs:new Map(),localOutputSent:new Set(),sentTools:new Set(),outputs:new Map(),inputs:new Map(),messageIds:new Map(),exitPlans:new Map(),
  clearPending:false,projectedSid:null,projectedOwner:null,projectedCards:new Map(),loadSeen:new Set(),loadTextSeen:new Set(),
  cursorHandoff:null,publishedCursor:null,readOnlyProjection:false,replayActivity:null,
  replaying:false,replayingCards:false,replaySeen:new Set(),replayPending:[],replayInteractionUpdates:[],replayProjectedInteractions:new Set(),
  interactionCompletions:new Map(),notificationSeen:new Set(),
  noticeInFlight:new Set(),mcpWaitNotices:new Set(),mcpTimeoutNotices:new Set(),mcpTimeoutCheckAt:0
 };
 ctx.reader=transcriptReader(ctx);
 return ctx;
}
currentSession=makeSession();
function switchSession(ctx,next,replacementRun){
 ctx.trustProbe?.controller.abort();
 for(const item of ctx.deferredTools.values())emitUpdate(ctx,item);
 closePermissionRun(ctx,replacementRun&&replacementRun!==ctx.runId?next:null);
 ctx.retired=true;
 ctx.bindingWatcher?.close();
 ctx.bindingChanged?.resolve();
 if(typeof finishForeground==='function')finishForeground(ctx);
 ctx.interactions?.close();
 for(const item of ctx.localOutputs.values())clearTimeout(item.timer);
 const close=async(value,tasks)=>{
  try{if(tasks?.size)await Promise.allSettled(tasks);await value?.close();}
  catch(error){log('old-session-close-error',{error:String(error)});}
 };
 for(const value of [ctx.hub,ctx.activity,ctx.delivery,ctx.barrier,ctx.terminalClient,ctx.reader,ctx.childReader])void close(value,ctx.readerTasks.get(value));
 currentSession=next;
 return next;
}
function selectRun(ctx,binding){
 const {terminalId,runId,effectiveOptions}=binding;
 const previous=ctx.runId?ctx:ctx.projectedOwner;
 if(previous&&(previous.runId!==runId||previous.terminalId!==terminalId)){
  const next=makeSession(ctx.sessionId,ctx.managed);
  next.trustRevisions=ctx.trustRevisions;next.trustCompletedRuns=ctx.trustCompletedRuns;next.trustWarnedRuns=ctx.trustWarnedRuns;
  next.projectedSid=ctx.projectedSid;
  next.projectedOwner=ctx.projectedOwner;
  next.cursorHandoff=ctx.publishedCursor??ctx.cursorHandoff;
  next.freshCommands=ctx.freshCommands;
  next.nativeTextPromptId=ctx.nativeTextPromptId;
  next.requests=ctx.requests;
  ctx.successor=next;
  ctx=switchSession(ctx,next,runId);
  for(const record of ctx.requests.held?.values()??[])if(record.owner.retired)record.retire();
 }
 ctx.terminalId=terminalId;ctx.runId=runId;ctx.regFile=registrationPath(directory,terminalId,runId);ctx.boundOptions=effectiveOptions;
 return ctx;
}
const terminalRestartedMessage='Terminal restarted. You can continue sending messages.';
const previousTerminalOpenMessage='The previous terminal is still open. Confirm Claude has exited, then run /restart-terminal.';
async function deliverManagedNotice(ctx,binding){
 if(ctx.retired)return false;
 const owner=ctx.managed;
 const event=managedNoticeEvent(binding);
 if(!event||ctx.managed.intent.noticeAck===event.id||ctx.noticeInFlight.has(event.id))return false;
 ctx.noticeInFlight.add(event.id);
 try{
  // Go through the transport callback, not a readiness buffer: an enqueued
  // update is not evidence of display. No ack is saved on a failed write.
  const visibleCloseTimeout=binding.state==='close-timeout'&&binding.terminalVisible===true;
  const noticeKind=(!binding.error||binding.notice?.text===binding.error)?binding.notice?.kind:null;
  const recoveryFailed=binding.recoveryRestart?.status==='failed'&&binding.state!=='close-timeout'&&
   !['stop-waiting-mcp','bypass-confirmation-required','stop-persist-failed','startup-process-exited'].includes(noticeKind);
  const message=binding.state==='close-timeout'&&binding.stopFailure?.stage==='identity'
   ?'Could not verify the previous terminal. Check it in your workspace before restarting.'
   :visibleCloseTimeout||noticeKind==='close-timeout'?previousTerminalOpenMessage
   :noticeKind==='options-restart-blocked'?'Message not sent. The settings did not change. Wait for background work to finish before retrying.'
   :noticeKind==='startup-process-exited'?'The Claude Code startup process exited before the session became ready. Check the workspace terminal or run /restart-terminal.'
   :recoveryFailed?'Could not recover the previous session. Check its terminal or open a new conversation in Paseo.'
   :noticeKind==='forced-restart'&&event.level==='info'&&binding.state!=='close-timeout'
    ?terminalRestartedMessage:event.message;
  await displayNotice(ctx,'managed-notice-'+event.id,event.level,message);
  if(ctx.retired)return false;await owner.acknowledgeNotice(event.id,()=>!ctx.retired);return !ctx.retired;
 }finally{if(!ctx.retired)ctx.noticeInFlight.delete(event.id);}
}
function announceMcpWait(ctx,action,row){
 if(!row&&ctx.managed?.sid&&ctx.runId){
  try{row=inflightMcpReceipts(directory,ctx.managed.sid).find(item=>item.runId===ctx.runId&&item.agentId===ctx.managed.intent?.agentId);}
  catch(error){log('paseo-mcp-wait-read-error',{code:error.code??'INVALID_MCP_RECEIPT'});return;}
 }
 if(!row)return;
 const id='mcp-wait-'+action+'-'+row.attemptId;
 if(ctx.mcpWaitNotices.has(id))return;
 ctx.mcpWaitNotices.add(id);
 notice(ctx,'info',action==='停止'?'工具还在运行，本轮正在停止。请先等工具返回结果。':'Wait for the running tool to finish before restarting the terminal.',undefined,id);
}
async function showMcpTimeouts(ctx,{replay=false}={}){
 if(ctx.retired)return;
 const owner=ctx.managed;
 if(!replay&&Date.now()<ctx.mcpTimeoutCheckAt)return;
 ctx.mcpTimeoutCheckAt=Date.now()+1000;
 const receiptsDir=path.join(directory,'native-send-receipts',owner.sid);
 const rootStat=fs.lstatSync(path.join(directory,'native-send-receipts'),{bigint:true,throwIfNoEntry:false});
 if(!rootStat)return;
 const dirStat=rootStat.isDirectory()&&!rootStat.isSymbolicLink()?fs.lstatSync(receiptsDir,{bigint:true,throwIfNoEntry:false}):null;
 if(rootStat.isDirectory()&&!rootStat.isSymbolicLink()&&!dirStat)return;
 const nowMs=Date.now();
 if(isEmptyDirCacheHit(ctx.mcpReceiptsEmpty,receiptsDir,dirStat,nowMs,2)){ctx.mcpReceiptsEmpty.skips++;return;}
 const rows=nativeRunStatus({directory,sessionId:ctx.managed.sid});
 ctx.mcpReceiptsEmpty=dirStat&&!dirStat.isSymbolicLink()&&dirStat.isDirectory()&&!rows.length?makeEmptyDirCache(receiptsDir,dirStat,nowMs):null;
 for(const row of rows){
  if(ctx.retired)return;
  if(row.agentId!==owner.intent.agentId||row.channel!=='mcp'||row.phase!=='unknown'||row.errorCode!==MCP_UPSTREAM_TIMEOUT||ctx.mcpTimeoutNotices.has(row.attemptId))continue;
  await displayNotice(ctx,'paseo-mcp-timeout-'+row.attemptId,'warning','工具等待超时，结果待确认。请先核对工具结果，再决定是否重试。');
  if(ctx.retired)return;ctx.mcpTimeoutNotices.add(row.attemptId);
 }
}
async function replayManagedHistory(ctx,binding){
 await replayLoadHistory(ctx,binding);
 if(ctx.retired)return;
 await showMcpTimeouts(ctx,{replay:true});
}
async function replayLoadHistory(ctx,binding){
 if(ctx.retired||ctx.delivery)return;
 if(!validRegistrationId(binding?.terminalId)||!validRegistrationId(binding?.runId))return;
 const {terminalId,runId,effectiveOptions}=binding,{sid,intent}=ctx.managed,agentId=intent?.agentId;
 const owner={sid,agentId,terminalId,runId};
 const sameOwner=ctx.projectedOwner?.sid===sid&&ctx.projectedOwner.agentId===agentId&&ctx.projectedOwner.terminalId===terminalId&&ctx.projectedOwner.runId===runId;
 if(sameOwner&&(ctx.loadProjection||ctx.reader.current))return;
 const candidate=registrationPath(directory,terminalId,runId);
 let ledger;
 try{ledger=JSON.parse(await fs.promises.readFile(path.join(directory,'delivery',binding.runId+'.json'),'utf8'));}
 catch(error){if(ctx.retired)return;if(error.code!=='ENOENT')throw error;ledger={v:1,terminalId:binding.terminalId,runId:binding.runId,entries:[],recordMap:{}};}
 if(ctx.retired)return;
 if(ledger.v!==1||ledger.terminalId!==binding.terminalId||ledger.runId!==binding.runId||!Array.isArray(ledger.entries))throw Error('DELIVERY_IDENTITY_INVALID');
 let archived=[];
 try{const archive=JSON.parse(await fs.promises.readFile(path.join(directory,'delivery-replay',binding.runId+'.json'),'utf8'));if(!Array.isArray(archive.entries))throw Error('DELIVERY_ARCHIVE_INVALID');archived=archive.entries;}
 catch(error){if(ctx.retired)return;if(error.code!=='ENOENT')throw error;}
 if(ctx.retired)return;
 const liveIds=new Set(ledger.entries.map(e=>e.id)),entries=[...archived.filter(e=>!liveIds.has(e.id)),...ledger.entries],byId=id=>entries.find(e=>e.id===id);
 const view=makeSession(ctx.sessionId,{sid,intent:{agentId}});
 Object.defineProperty(view,'retired',{get:()=>ctx.retired});
 Object.assign(view,{terminalId,runId,regFile:candidate,boundOptions:effectiveOptions,projectionOutput:[],readOnlyProjection:true,replaying:true,replayingCards:true});
 view.delivery={state:ledger,allEntries:()=>entries,findEntry:byId,displayRecord(){},observeCompaction(){},observeInputRegistration(){},replayEntry(e){text(view,e.id,e.display,true);text(view,'flush-delivery-'+e.id,'');if(e.cardSnapshot)update(view,imageDeliveryCard(view.delivery,e.cardSnapshot));}};
 const key=projectionKey(view);
 view.replaySeen=new Set(ctx.projectedCards.get(key)??[]);
 view.replayPending=entries.filter(e=>!recorded(view,e)).sort((a,b)=>(a.createdAt??0)-(b.createdAt??0));
 if(process.env.TERMINAL_CHAT_FORMAL_PROVIDER==='1')view.replayActivity=new Activity({formal:true});
 try{
  const cursor=ctx.cursorHandoff?.main;
  if(sameOwner&&cursor){
   try{
    const reg=JSON.parse(await fs.promises.readFile(candidate,'utf8'));
    if(ctx.retired||ctx.delivery)return;
    if(reg.v===1&&reg.terminalId===terminalId&&reg.runId===runId&&reg.managedAgentId===agentId&&reg.managedSessionId===sid&&registrationSessions(reg).some(item=>item.sessionId===cursor.sessionId&&item.transcriptPath===cursor.path)){
     await restoreCursor(view,view.reader,cursor);
     if(ctx.retired||ctx.delivery)return;
     if(view.reader.current){
      view.loadTextSeen=new Set(ctx.loadTextSeen);
      if(view.replayActivity)view.replayActivity.recoveryRecord=ctx.replayActivity?.recoveryRecord;
     }
    }
   }catch(error){if(ctx.retired)return;log('registration-read-error',{code:error.code??'INVALID_JSON'});}
  }
  if(ctx.retired||ctx.delivery)return;
  await refresh(view,{readOnly:true});
  if(ctx.retired||ctx.delivery)return;
  if(view.registration?.runId===runId&&view.registration?.terminalId===terminalId){
   for(const e of [...view.replayPending,...entries].sort((a,b)=>(a.createdAt??0)-(b.createdAt??0)))replayDelivery(view,e);
   flushLocalOutputs(view,{force:true});
   ctx.projectedSid=sid;ctx.projectedOwner=owner;ctx.loadSeen=view.replaySeen;ctx.loadTextSeen=view.loadTextSeen;
   if(view.projectedCards.has(key))ctx.projectedCards.set(key,view.projectedCards.get(key));
   ctx.replayActivity=view.replayActivity;
   ctx.publishedCursor=view.publishedCursor;ctx.cursorHandoff=view.publishedCursor;
   if(view.publishedCursor)ctx.loadProjection=view;
  }
  for(const update of view.projectionOutput)emitUpdate(ctx,update);
 }finally{
  view.projectionOutput.length=0;
  for(const item of view.localOutputs.values())clearTimeout(item.timer);
  const closed=await Promise.allSettled([view.reader.close(),view.childReader.close()]);
  for(const result of closed)if(result.status==='rejected')log('old-reader-close-error',{error:String(result.reason)});
 }
}
function runSessionWork(ctx,work){
 const task=ctx.sessionWork.then(()=>{if(!ctx.retired)return work();});
 ctx.sessionWork=task.then(()=>{},()=>{});
 return task;
}
async function pollManaged(ctx){
 expireWorkspaceTrust(ctx);
 const owner=ctx.managed;
 if(!owner)return;
 if(owner.pollTask)return owner.pollTask;
 owner.pollTask=pollManagedOnce(ctx);
 try{return await owner.pollTask;}finally{owner.pollTask=null;}
}
async function pollManagedOnce(ctx){
 if(transportClosed||ctx.retired||!ctx.managed?.sid||ctx.managed.unbound||!ctx.managed.intent?.agentId||ctx.managedPolling||ctx.managedOpening)return;
 ctx.managedPolling=true;
 const owner=ctx.managed;
 try{
  const isCurrent=()=>!transportClosed&&!ctx.retired&&!ctx.managedOpening;
  await showMcpTimeouts(ctx);
  if(!isCurrent())return;
  const b=await owner.binding({isCurrent});
  if(!isCurrent())return;
  probeWorkspaceTrust(ctx,b);
  if(!b)return;
  const event=managedNoticeEvent(b);
  if(event&&!commandOwnsNotice(event,currentPrompt,transportClosed)){
   const displayed=await deliverManagedNotice(ctx,b);
   if(!isCurrent())return;
   if(displayed)update(ctx,{sessionUpdate:'available_commands_update',availableCommands:[{name:'restart-terminal',description:'核验终端状态并重试失败的启动'}]});
  }
  if(b.state==='running'&&b.terminalId&&(!ctx.bound||ctx.terminalId!==b.terminalId||ctx.runId!==b.runId)){
   const before=ctx;
   ctx=selectRun(ctx,b);
   if(ctx!==before)observeManagedBinding(ctx);
   ctx.managedPolling=true;
   // Managed binding exists only after daemon registration and configured overrides.
   // Unlike terminal-first load, that commit has already happened before bind().
   await runSessionWork(ctx,async()=>{
    try{if(!await bind(ctx,owner.sid)||ctx.retired)return;}
    finally{if(!ctx.retired&&!ctx.interactions&&ctx.publishedPermissions.size)closePermissionRun(ctx);}
    ctx.barrier?.arm();
    await ctx.barrier?.open(true);
    if(ctx.retired)return;
    ctx.bound=true;
    ctx.bindingChanged?.resolve();
    if(b.effectiveOptions)update(ctx,{sessionUpdate:'config_option_update',configOptions:configOptions(b.effectiveOptions)});
    if(ctx.commands)update(ctx,ctx.commands.update);
   });
  }
 }catch(e){if(!ctx.retired)log.count('managed-poll-error',(e.code??'ERROR')+':'+String(e.message??e).slice(0,160),{error:String(e)});}
 finally{if(!ctx.retired)ctx.managedPolling=false;}
}
function probeWorkspaceTrust(ctx,b){
 const owner=ctx.managed,approval=ctx.trustApproval;
 const starting=!detached&&!closeRequested&&b?.state==='starting'&&b.agentId===owner.intent.agentId&&
  b.acpSessionId===owner.sid&&validRegistrationId(b.runId)&&validRegistrationId(b.terminalId);
 ctx.trustStartingRun=starting?b.runId:null;
 if(ctx.trustProbe&&(!starting||!sameWorkspaceTrustBinding(b,ctx.trustProbe.binding)))ctx.trustProbe.controller.abort();
 const same=approval&&sameWorkspaceTrustBinding(b,approval.binding);
 if(approval&&(!starting||!same)){
  settleWorkspaceTrust(ctx,same&&approval.decision==='deny'?'denied':'withdrawn');
  if(b?.runId&&b.runId!==approval.runId)ctx.trustApproval=null;
 }
 if(!starting||ctx.trustProbe||ctx.trustSuppressedRun===b.runId||approval?.outcome==='resolving'||
    ctx.trustCompletedRuns.has(b.runId)||
    ctx.trustLastProbe?.runId===b.runId&&Date.now()<ctx.trustLastProbe.nextAt)return;
 const probe={binding:b,controller:new AbortController()};
 ctx.trustProbe=probe;
 ctx.trustLastProbe={runId:b.runId,nextAt:Date.now()+1000};
 probe.task=captureWorkspaceTrust(ctx,probe);
}
async function captureWorkspaceTrust(ctx,probe){
 const {binding:b,controller}=probe,owner=ctx.managed,generation=owner.intent.activateRequest;
 const current=()=>!controller.signal.aborted&&!detached&&!transportClosed&&!closeRequested&&!ctx.retired&&
  owner.sid===b.acpSessionId&&owner.intent.activateRequest===generation;
 try{
  const panel=await owner.captureWorkspaceTrust(b,controller.signal);
  if(!current())return;
  const approval=ctx.trustApproval;
  if(approval?.runId===b.runId&&approval.outcome==='resolving')return;
  if(approval?.runId===b.runId&&approval.outcome==='pending'){
   if(sameCapturedWorkspaceTrustPanel(approval.panel,panel))approval.lastObservedAt=Date.now();
   else settleWorkspaceTrust(ctx);
   return;
  }
  if(!panel)return;
  if(!panel.canAutomate){
   if(!ctx.trustWarnedRuns.has(b.runId)){
    ctx.trustWarnedRuns.add(b.runId);
    await displayNotice(ctx,'folder-trust-'+b.runId,'warning',workspaceTrustWarning);
   }
   return;
  }
  if(ctx.trustCompletedRuns.has(b.runId))return;
  if(ctx.permissionRun!==b.runId){closePermissionRun(ctx);ctx.permissionRun=b.runId;}
  const questionIndex=ctx.trustRevisions.get(b.runId)??0;
  const permission={sessionId:b.acpSessionId,runId:b.runId,requestId:'workspace-trust',questionIndex};
  const {workspacePath,repositoryPath,scope}=panel;
  const trustRepository=scope==='folder_and_repository';
  const description=trustRepository
   ?'Allow Claude Code to trust the workspace '+workspacePath+' and its repository '+repositoryPath+'.'
   :'Allow Claude Code to trust the workspace '+workspacePath+'.';
  const toolCall={toolCallId:'workspace-trust-'+b.runId,title:'Trust workspace in Claude Code',
   rawInput:{workspace:workspacePath,...(trustRepository?{repository:repositoryPath}:{}),scope},
   content:[{type:'content',content:{type:'text',text:description}}]};
  const options=[
   {optionId:'trust_workspace',name:trustRepository?'Trust folder and repository':'Trust folder',kind:'allow_once'},
   {optionId:'deny_workspace',name:'No, exit',kind:'reject_once'},
  ];
  ctx.trustApproval={runId:b.runId,binding:b,panel,permission,controller:new AbortController(),outcome:'pending',lastObservedAt:Date.now()};
  ctx.trustRevisions.set(b.runId,questionIndex+1);
  permissionNotice(ctx,'_terminal_chat/permission_bind',{sessionId:b.acpSessionId,runId:b.runId,confirmResolution:true});
  ctx.publishedPermissions.set(permissionKey(permission),permission);
  permissionNotice(ctx,'_terminal_chat/permission_requested',{...permission,toolCall,options});
  workspaceTrustChanged(ctx);
 }catch(error){
  if(current()){
   if(ctx.trustApproval?.runId===b.runId&&ctx.trustApproval.outcome==='pending')settleWorkspaceTrust(ctx);
   log('folder-trust-probe-error',{code:error.code??'CAPTURE_FAILED'});
  }
 }finally{if(ctx.trustProbe===probe)ctx.trustProbe=null;}
}
function observeManagedBinding(ctx){
 if(ctx.bindingWatcher||ctx.retired||!ctx.managed?.sid||process.env.TERMINAL_CHAT_NO_WATCH==='1')return;
 const file=managedPath(directory,ctx.managed.sid),folder=path.dirname(file);
 const parent=!fs.existsSync(folder);
 try{
  const watcher=fs.watch(parent?path.dirname(folder):folder,{persistent:false},(_,name)=>{
   if(ctx.retired||transportClosed||name&&name!==(parent?path.basename(folder):path.basename(file)))return;
   if(parent){watcher.close();ctx.bindingWatcher=null;observeManagedBinding(ctx);}
   ctx.bindingRevision=(ctx.bindingRevision??0)+1;
   ctx.bindingChanged?.resolve();
   if(ctx.managed.pollTask){
    const revision=ctx.bindingRevision;
    void ctx.managed.pollTask.then(()=>{if(!ctx.retired&&ctx.bindingRevision===revision)void pollManaged(ctx);});
   }else void pollManaged(ctx);
  });
  watcher.on('error',error=>{watcher.close();if(ctx.bindingWatcher===watcher)ctx.bindingWatcher=null;log('managed-watch-error',{code:error.code});});
  ctx.bindingWatcher=watcher;
  if(parent&&fs.existsSync(folder)){watcher.close();ctx.bindingWatcher=null;observeManagedBinding(ctx);}
 }catch(error){if(error.code!=='ENOENT')log('managed-watch-error',{code:error.code});}
}
function watchManaged(ctx){
 if(ctx.retired||ctx.managed.unbound||!ctx.managed.intent?.agentId)return;
 if(ctx.openMenuGeneration!==ctx.managed.intent.activateRequest||!ctx.commandMenu){
  ctx.openMenuGeneration=ctx.managed.intent.activateRequest;
  void startCommandMenu(ctx,ctx.managed.intent.cwd,ctx.managed.runtime.hiddenTerminal!==false&&ctx.managed.loadedBinding?.terminalVisible!==true);
 }
 observeManagedBinding(ctx);
 if(!managedTimer)managedTimer=setInterval(()=>{observeManagedBinding(currentSession);void pollManaged(currentSession);},1000);
 void pollManaged(ctx);
}
function promptRun(ctx){
 while(ctx.successor)ctx=ctx.successor;
 return ctx;
}
async function readyManaged(ctx,restart=false,signal,explicit=false,deniedAtEntry=ctx.trustApproval?.outcome==='denied'?ctx.trustApproval:null){
 throwIfCancelled(signal);
 const owner=ctx.managed;
 let restartRequest;
 const isCurrent=()=>!signal?.aborted&&!promptRun(ctx).retired;
 const waitForStartup=async work=>{
  if(!signal)return work();
  throwIfCancelled(signal);
  const cancelled=Promise.withResolvers();
  signal.addEventListener('abort',cancelled.resolve,{once:true});
  try{
   const value=await Promise.race([work(),cancelled.promise]);
   throwIfCancelled(signal);
   return value;
  }finally{signal.removeEventListener('abort',cancelled.resolve);}
 };
 const before=await waitForStartup(()=>owner.binding({isCurrent}));
 ctx=promptRun(ctx);throwIfCancelled(signal);
 if(restart){
  const requestId=randomUUID();currentPrompt.noticeOperation=requestId;
  restartRequest=await owner.requestResume({restart:true,explicit,requestId,signal,onMcpWait:row=>{if(!ctx.retired)announceMcpWait(ctx,'重启',row);}});
  ctx=promptRun(ctx);currentPrompt.noticeOperation=restartRequest;watchManaged(ctx);
 }
 await waitForStartup(()=>pollManaged(ctx));
 ctx=promptRun(ctx);
 let b=await waitForStartup(()=>owner.binding({isCurrent}));
 ctx=promptRun(ctx);
 if(b?.state==='recovery-missing'&&!restart)throw Error(b.error);
 const restartFromRunId=owner.intent.restartTarget?.runId??before?.runId;
 if(!restart&&deniedAtEntry?.submitted===true&&ctx.trustApproval===deniedAtEntry&&b?.runId===deniedAtEntry.runId&&b.state==='starting'){
  const exitDeadline=Date.now()+5000;
  while(Date.now()<exitDeadline&&b?.runId===deniedAtEntry.runId&&b.state==='starting'){
   const checkedCtx=ctx,checkedRevision=ctx.bindingRevision??0;
   const wait=Promise.withResolvers();
   ctx.bindingChanged=wait;
   const timer=setTimeout(wait.resolve,Math.min(200,Math.max(0,exitDeadline-Date.now())));
   signal?.addEventListener('abort',wait.resolve,{once:true});
   try{throwIfCancelled(signal);if(checkedCtx===ctx&&checkedRevision===(ctx.bindingRevision??0))await wait.promise;}
   finally{clearTimeout(timer);signal?.removeEventListener('abort',wait.resolve);if(ctx.bindingChanged===wait)ctx.bindingChanged=null;}
   ctx=promptRun(ctx);
   b=await waitForStartup(()=>owner.binding({isCurrent}));
   ctx=promptRun(ctx);
   if(b?.state==='recovery-missing')throw Error(b.error);
  }
 }
 const canResume=['stopped','start-failed','close-timeout'].includes(b?.state);
 let resumedFromRunId;
 if(!restart&&canResume&&deniedAtEntry&&ctx.trustApproval===deniedAtEntry&&b.runId===deniedAtEntry.runId){
  resumedFromRunId=b.runId;
 }
 const assertTrustNotDeclined=binding=>{
  const trust=ctx.trustApproval;
  if(trust?.outcome==='denied'&&trust.runId!==resumedFromRunId&&(!binding?.runId||binding.runId===trust.runId)&&
     (!restart||trust.runId!==restartFromRunId)&&(trust!==deniedAtEntry||binding?.state==='starting')){
   throw Object.assign(Error(workspaceTrustDeclined),{code:'WORKSPACE_TRUST_DECLINED'});
  }
 };
 assertTrustNotDeclined(b);
 if(canResume){
  throwIfCancelled(signal);
  await owner.requestResume({signal});
  ctx=promptRun(ctx);
  if(resumedFromRunId&&ctx.trustApproval===deniedAtEntry)ctx.trustApproval=null;
 }
 let end=Date.now()+40000;
 for(;;){
  const checkedCtx=ctx,checkedRevision=ctx.bindingRevision??0;
  throwIfCancelled(signal);
  await waitForStartup(()=>pollManaged(ctx));
  ctx=promptRun(ctx);
  b=await waitForStartup(()=>owner.binding({isCurrent}));
  ctx=promptRun(ctx);
  if(b?.state==='recovery-missing'&&!restart)throw Error(b.error);
  throwIfCancelled(signal);
  if(ctx.retired)throw Error('STALE_SESSION');
  const trust=ctx.trustApproval;
  assertTrustNotDeclined(b);
  if(workspaceTrustPending(trust)||b?.runId&&b.trustPrompt?.runId===b.runId&&trust?.outcome!=='denied'&&
     Date.now()-Date.parse(b.trustPrompt.lastObservedAt??b.trustPrompt.detectedAt)<WORKSPACE_TRUST_OBSERVATION_TTL_MS)end=Date.now()+40000;
  else if(trust?.outcome==='allowed')end=Math.max(end,trust.settledAt+40000);
  if(Date.now()>=end)break;
  const restartReady=!restart||owner.restartReady(b,restartRequest,restartFromRunId);
  if(!ctx.managedPolling&&ctx.bound&&b?.state==='running'&&ctx.activity&&ctx.delivery&&ctx.runId===b.runId&&b.runId!==resumedFromRunId&&restartReady)return {ctx,b};
  if(checkedCtx===ctx&&checkedRevision===(ctx.bindingRevision??0)){
   const wait=Promise.withResolvers();
   ctx.bindingChanged=wait;
   const timer=setTimeout(wait.resolve,Math.min(1000,Math.max(0,end-Date.now())));
   signal?.addEventListener('abort',wait.resolve,{once:true});
   try{throwIfCancelled(signal);await wait.promise;}
   finally{clearTimeout(timer);signal?.removeEventListener('abort',wait.resolve);if(ctx.bindingChanged===wait)ctx.bindingChanged=null;}
  }
  ctx=promptRun(ctx);
 }
 throw Error('终端尚未就绪，请检查启动日志后重试');
}
let queue=Promise.resolve(),cancelEpoch=0,currentPrompt;
let closeRequested=false;
const cancelOpen=new AbortController();
let cancelOpenDeadline=Infinity;
function showBlockedMode(ctx,error){
 update(ctx,{sessionUpdate:'config_option_update',configOptions:error.modeConfig.configOptions});
 update(ctx,{sessionUpdate:'current_mode_update',currentModeId:error.modeConfig.mode});
 notice(ctx,'warning','工具结果待确认，权限模式未切换。请核对工具结果后再试。');
}
async function fastCancel(message){
 const ctx=currentSession;
 if(message.params?.sessionId&&message.params.sessionId!==ctx.sessionId){if(message.id!==undefined)send(ctx,{jsonrpc:'2.0',id:message.id,error:{code:-32602,message:'Session identity mismatch'}});return;}
 cancelEpoch++;currentPrompt?.controller.abort();log('in',acpSummary(message));
 ctx.trustSuppressedRun=ctx.trustStartingRun;
 closeWorkspaceTrust(ctx);
 try{
  announceMcpWait(ctx,'停止');
  await ctx.activity?.cancel();
  if(ctx.retired)return;
  if(message.id!==undefined&&ctx.requests.byId.get(message.id)===message)result(ctx,message.id,{});
 }catch(e){if(ctx.retired)return;log('cancel-error',{error:String(e)});if(message.id!==undefined&&ctx.requests.byId.get(message.id)===message)send(ctx,{jsonrpc:'2.0',id:message.id,error:{code:-32603,message:'停止请求未完成，请先核对当前回复。'}});}
}
function openSessionContext(ctx,sid,fresh){
 ctx=promptRun(ctx);
 enableProcessLog(ctx);
 if(ctx.sessionId!==sid){
  currentPrompt?.controller.abort();currentPrompt=null;
  const old=ctx;
  ctx=switchSession(ctx,makeSession(sid));
  for(const record of old.requests.held?.values()??[])if(record.owner.retired)record.retire();
  ctx.freshCommands=fresh;
 }
 return ctx;
}

function dispatchSessionRequest(ctx,m,p,receivedCancelEpoch){
 const lane=ctx.requests,previous=lane.pending;
 const {promise:hostWait,resolve:allowHostWait}=Promise.withResolvers();
 if(m.id!==undefined){
  if(lane.byId?.has(m.id))return;
  (lane.byId??=new Map()).set(m.id,m);
 }
 const run=()=>handleSessionRequest(promptRun(ctx),m,p,receivedCancelEpoch,allowHostWait);
 const task=(previous?previous.then(run):run()).then(()=>answerStale(ctx,lane,m)).catch(error=>exitOnError(error,'request-dispatch'));
 const settled=task.finally(()=>{acceptedRequests.delete(settled);if(lane.pending===settled)lane.pending=null;});
 lane.pending=settled;
 acceptedRequests.add(settled);
 if(previous)return;
 return Promise.race([settled,hostWait]);
}
function answerStale(ctx,lane,m){
 const latest=promptRun(ctx);
 if(m.id===undefined||lane.byId.get(m.id)!==m||lane.held?.has(m.id))return;
 if(latest.retired||ctx.retired)send(latest,staleAnswer(m.id),undefined,m);
 lane.byId.delete(m.id);
}
function oweAnswer(ctx,request,release){
 const id=request.id;
 const lane=ctx.requests,{promise,resolve}=Promise.withResolvers();
 const record={owner:ctx,request,release,answered(){if(lane.held.get(id)===record)lane.held.delete(id);if(typeof finishForeground==='function')finishForeground(request);clearTimeout(record.timer);resolve();},retire(){if(lane.byId.get(id)===request)send(ctx,staleAnswer(id),undefined,request);record.answered();}};
 (lane.held??=new Map()).set(id,record);
 const settled=promise.finally(()=>acceptedRequests.delete(settled));
 acceptedRequests.add(settled);
 return record;
}
function holdAnswer(ctx,request){
 const id=request.id;
 const activity=ctx.activity;
 if(id===undefined||ctx.requests.byId.get(id)!==request)return;
 const record=oweAnswer(ctx,request,()=>{if(activity.release?.(id)===false)result(ctx,id,{stopReason:'cancelled'});});
 if(transportClosed)record.release();
}
function acceptCancel(message){
 const ctx=currentSession,lane=ctx.requests,id=message.id,limit=ctx.activity?.stopTimeoutMs;
 if(id===undefined){void fastCancel(message);return;}
 (lane.byId??=new Map()).set(id,message);
 const record=oweAnswer(ctx,message,()=>{if(limit!==undefined)record.timer=setTimeout(record.retire,limit);});
 void fastCancel(message).then(()=>{if(ctx.retired)record.retire();record.answered();});
}
const acceptedRequests=new Set();
async function settleAcceptedRequests(){
 while(acceptedRequests.size)await Promise.allSettled(acceptedRequests);
}

const STEER_IMAGE_TYPES=new Set(['image/png','image/jpeg','image/gif','image/webp']);
async function handleSteer(ctx,p,receivedCancelEpoch,receivedMono=typeof performance==='object'&&typeof performance?.now==='function'?performance.now():Date.now()){
 const frameBlocks={
  menu:'终端正在显示交互菜单或确认框，无法插入消息',
  ended:'终端里的 Claude 已退出，无法插入消息',
  draft:'终端输入框里已有未发送内容，无法插入消息',
  'transcript-view':'终端正处于详细记录视图，无法插入消息',
 };
 let imageSave,unsentImages,outcome;
 const replySteer=(accepted,reason='')=>{outcome={accepted,reason};};
 const dead=()=>transportClosed||process.stdout.destroyed;
 const stateChanged=()=>retiredMirror||ctx.retired||receivedCancelEpoch!==cancelEpoch||!ctx.activity?.canSteer(p.expectedTurnId)||
  ctx.permissionReplies?.size>0||(directory&&ctx.runId&&pendingInteraction(directory,ctx.runId));
 try{
  if(dead())return;
  if(retiredMirror||!ctx||ctx.retired){replySteer(false,'这个会话已关闭，请打开当前对话再发。');return;}
  if(receivedCancelEpoch!==cancelEpoch){replySteer(false,'当前轮次正在取消，无法插入消息');return;}
  if(!p||typeof p.clientMessageId!=='string'||!p.clientMessageId||typeof p.expectedTurnId!=='string'||!p.expectedTurnId||p.sessionId!==ctx.sessionId){replySteer(false,'插入请求参数或会话身份不匹配');return;}
  const hasExpiresAt=p.expiresAt!==undefined,hasTtlMs=p.ttlMs!==undefined;
  if((hasExpiresAt&&!Number.isFinite(p.expiresAt))||(hasTtlMs&&(!Number.isFinite(p.ttlMs)||p.ttlMs<=0))){replySteer(false,'插入请求失效时间无效');return;}
  const nowMono=()=>typeof performance==='object'&&typeof performance?.now==='function'?performance.now():Date.now();
  const remainingMs=()=>Math.min(hasExpiresAt?p.expiresAt-Date.now():Infinity,hasTtlMs?receivedMono+p.ttlMs-nowMono():Infinity);
  const isExpired=()=>remainingMs()<=0;
  const awaitBeforeExpiry=promise=>{
   if(isExpired()){void Promise.resolve(promise).catch(()=>{});return Promise.resolve({expired:true});}
   const rem=remainingMs();
   if(!Number.isFinite(rem))return Promise.resolve(promise).then(value=>({expired:false,value}));
   return new Promise((resolve,reject)=>{
    let done=false;
    const timer=setTimeout(()=>{if(!done){done=true;resolve({expired:true});}},Math.max(0,rem));
    timer.unref?.();
    Promise.resolve(promise).then(
     value=>{if(!done){done=true;clearTimeout(timer);resolve({expired:false,value});}},
     error=>{if(!done){done=true;clearTimeout(timer);reject(error);}},
    );
   });
  };
  const expiredFail=()=>{if(!isExpired())return false;replySteer(false,'插入请求已超时失效，等当前回复结束后再发');return true;};
  if(expiredFail())return;
  if(ctx.managed?.unbound||ctx.managed?.historyGuard||ctx.managed?.openFailed||ctx.managedOpening||ctx.managedPolling||ctx.replaying||!ctx.delivery||!ctx.activity||(ctx.managed&&!ctx.bound)||(directory&&legacyOperationBlocks(directory,ctx.sessionId))){replySteer(false,'终端还没准备好，暂时无法插入消息。请等当前操作结束后再发。');return;}
  if(ctx.managed?.intent?.restartRequest){replySteer(false,'终端正在等待重启，无法插入消息');return;}
  if(!ctx.activity.canSteer(p.expectedTurnId)){replySteer(false,'当前回复已结束或正在取消，无法插入消息。请在对话中重新发送。');return;}
  if(ctx.permissionReplies?.size>0||(directory&&ctx.runId&&pendingInteraction(directory,ctx.runId))){replySteer(false,'当前有待确认的权限卡片或提问，无法插入消息');return;}
  if(!Array.isArray(p.prompt)||!p.prompt.length){replySteer(false,'没有可插入的消息内容');return;}
  if(p.prompt.some(b=>!b||(b.type!=='text'&&b.type!=='image')||(b.type==='text'&&typeof b.text!=='string'))){replySteer(false,'包含不支持的附件或内容块，无法插入消息');return;}
  const imageBlocks=p.prompt.filter(b=>b.type==='image'),raw=p.prompt.filter(b=>b.type==='text').map(b=>b.text??'').join('\n');
  const parts=raw.split(/(?<=<\/paseo-system>)\n+(?=<paseo-system )/);
  if(imageBlocks.length&&parts.length!==1){replySteer(false,'多来源批量消息的图片归属不明确，无法插入消息');return;}
  const checkGuarded=async(promise,onExpired)=>{
   const res=await awaitBeforeExpiry(promise);
   if(res.expired&&onExpired)onExpired();
   ctx=promptRun(ctx);
   if(dead())return null;
   if(res.expired||expiredFail()){if(res.expired)replySteer(false,'插入请求已超时失效，等当前回复结束后再发');return null;}
   return res;
  };
  if(ctx.managed){
   const pendingCheck=await checkGuarded(ctx.managed.hasPendingOptions());
   if(!pendingCheck)return;
   if(pendingCheck.value){replySteer(false,'有待生效的配置改动需要重启终端，无法插入消息');return;}
  }else{ctx=promptRun(ctx);if(dead()||expiredFail())return;}
  if(stateChanged()){replySteer(false,'终端状态已变化，无法插入消息');return;}
  const hiddenManaged=!!ctx.delivery.managed;
  for(const part of parts){
   const parsed=parseMessage(part),cleaned=cleanPromptBody(parsed.body);
   if(routeCommand(parsed.body,{managed:hiddenManaged})||routeCommand(cleaned,{managed:hiddenManaged})||ctx.commands?.route?.(cleaned.trim())||/^\s*\//.test(cleaned)||/^\s*\//.test(parsed.body)||resumeGuard.intercept(ctx.sessionId,parsed.body)||forwardNotice(parsed.body)){replySteer(false,'命令消息不能插入当前轮次');return;}
  }
  if(!imageBlocks.length&&!parts.some(part=>cleanPromptBody(parseMessage(part).body).trim())){replySteer(false,'没有可插入的消息内容');return;}
  const existing=ctx.delivery.findEntry?.(p.clientMessageId);
  if(existing){replySteer(ctx.activity.active.entries.includes(existing.id)&&existing.state!=='expired',ctx.activity.active.entries.includes(existing.id)&&existing.state!=='expired'?'':'消息编号已使用，无法重复插入');return;}
  if(typeof ctx.delivery.inspect==='function'){
   const inspected=await checkGuarded(ctx.delivery.inspect());
   if(!inspected)return;
   if(stateChanged()){replySteer(false,'终端状态已变化，无法插入消息');return;}
   const blocked=frameBlocks[inspected.value?.reason];
   if(blocked){replySteer(false,blocked);return;}
  }
  let attachmentPaths=[];
  if(imageBlocks.length){
   if(!ctx.boundAgentId){replySteer(false,'图片缺少对话编号，整条消息未送出。');return;}
   const invalid=imageBlocks.flatMap((img,i)=>{
    const reason=i>=MAX_IMAGES?'单条消息最多 8 张图片':!STEER_IMAGE_TYPES.has(img.mimeType)?'图片格式不支持':typeof img.data!=='string'||!img.data.length?'缺少图片数据':img.data.length>Math.ceil(MAX_IMAGE_BYTES/3)*4?'单张图片超过 10 MB':'';
    return reason?[{index:i+1,reason}]:[];
   });
   if(invalid.length){replySteer(false,imageRejectionMessage(0,invalid,'unsent'));return;}
   const imageContext=ctx,controller=new AbortController();
   imageSave=beginPromptImages({agentId:ctx.boundAgentId,messageKey:p.clientMessageId,blocks:p.prompt},controller.signal);
   const saved=await awaitBeforeExpiry(imageSave.result);
   if(saved.expired){
    controller.abort(Error('Steer attachment save expired'));
    void imageSave.result.then(discardPromptImages,error=>{if(error!==controller.signal.reason)log('image-rollback-error',imageFailureCode(error));}).finally(imageSave.finish);
    imageSave=null;
   }else unsentImages=saved.value;
   ctx=promptRun(ctx);
   if(dead())return;
   if(saved.expired||expiredFail()){if(saved.expired)replySteer(false,'插入请求已超时失效，等当前回复结束后再发');return;}
   if(ctx!==imageContext||stateChanged()){replySteer(false,'终端状态已变化，无法插入消息');return;}
   if(unsentImages.rejected.length>0||(!unsentImages.paths.length&&!raw.trim())){replySteer(false,imageRejectionMessage(0,unsentImages.rejected,'unsent'));return;}
   attachmentPaths=unsentImages.paths;
  }
  if(expiredFail())return;
  let entries;
  try{entries=ctx.delivery.enqueue({prompt:p.prompt.filter(b=>b.type!=='image'),messageId:p.clientMessageId,attachmentPaths},ctx.activity.active.id);}
  catch(error){log('delivery-enqueue-error',imageSave?imageFailureCode(error):{error:String(error)});replySteer(false,'无法保存消息队列，消息未入队');return;}
  const rejected=entries.find(entry=>entry.state==='expired'||entry.state!=='queued'&&!ctx.activity.active?.entries.includes(entry.id));
  if(!entries.length||rejected){replySteer(false,rejected?.reason||'消息未入队');return;}
  if(entries.some(entry=>entry.attachmentPaths===attachmentPaths))unsentImages=null;
  replySteer(true,'');
  try{ctx.activity.append(entries);}catch(error){log('steer-projection-error',imageSave?imageFailureCode(error):{error:String(error)});}
 }catch(error){
  log('steer-error',imageSave?imageFailureCode(error):{error:String(error)});
  replySteer(false,imageSave?'图片保存失败，整条消息未送出。请重新添加图片再发。':'插入消息失败，请检查对话记录。');
 }finally{
  if(unsentImages)await discardPromptImages(unsentImages);
  imageSave?.finish();
  if(outcome&&!dead()){
   const msg={jsonrpc:'2.0',method:'_terminal_chat/steer_result',params:{sessionId:p?.sessionId??ctx?.sessionId??'',clientMessageId:p?.clientMessageId??'',...outcome}};
   process.stdout.write(acpFrame(msg));
   log('out',acpSummary(msg));
  }
 }
}
async function archiveManagedSession(sid){
 const managed=currentSession.managed;
 if(!managed)throw Error('Managed archive unavailable');
 managedPath(directory,sid);
 const intent=await readJson(path.join(directory,'intents',sid+'.json'))??await readJson(path.join(directory,'intents-done',sid+'.json'));
 if(!intent||intent.directClosed)return;
 managed.sid=sid;
 managed.intent=intent;
 managed.runtime=await readJson(managedRuntime);
 await managed.closeDirect();
}
function rejectDirectOpen(ctx,id,error,preflight=false){
 const code=directOpenError(error);
 if(!preflight)log('error',{code});
 if(id!==undefined)send(ctx,{jsonrpc:'2.0',id,error:{code:-32603,message:code==='NATIVE_RUN_SEND_UNRESOLVED'?'工具调用结果未确认，请先核对工具结果。':'暂时无法打开终端，请查看状态与兼容情况。',data:{code}}},preflight?()=>{}:undefined);
}
async function handleSessionRequest(ctx,m,p,_receivedCancelEpoch,allowHostWait){
 let promptTask,imageSave,unsentImages;
 const missingRecoveryPromptMessage='Message not sent. Recovery information is missing. Open a new conversation.';
 if(ctx.retired)return;
 try{
   if(m.method==='session/new'){
    const isCurrent=()=>!closeRequested&&!detached&&!ctx.retired;
    if(!isCurrent())return;
    ctx.managedOpening=true;
    try{
     const response=await ctx.managed.open(ctx.sessionId,p.cwd,false,{mcpServers:p.mcpServers,allowHostWait,isCurrent});
     if(!isCurrent())return;
     result(ctx,m.id,{sessionId:ctx.sessionId,...response});
    }finally{if(!ctx.retired)ctx.managedOpening=false;}
    watchManaged(ctx);
   }
   else if(m.method==='session/load'){
    const isCurrent=()=>!closeRequested&&!cancelOpen.signal.aborted&&!detached&&!ctx.retired;
    if(!isCurrent())return;
    ctx.managedOpening=true;let watchAfterLoad=false;
    try{
     const response=await ctx.managed.open(ctx.sessionId,p.cwd,true,{mcpServers:p.mcpServers,allowHostWait,isCurrent,
      cancelSignal:cancelOpen.signal,cancelDeadline:()=>cancelOpenDeadline});
     if(!isCurrent())return;
     if(ctx.managed.historyBinding){
      await replayManagedHistory(ctx,ctx.managed.historyBinding);
      if(!isCurrent())return;
      result(ctx,m.id,response);
     }else{
      if(ctx.managed.loadedBinding)await replayLoadHistory(ctx,ctx.managed.loadedBinding);
      if(!isCurrent())return;
      result(ctx,m.id,response);watchAfterLoad=true;
      if(ctx.managed.unbound)notice(ctx,'error','Cannot reconnect to the terminal without recovery information. Open a new conversation.');
     }
     resumeGuard.loaded(ctx.sessionId);
    }finally{if(!ctx.retired)ctx.managedOpening=false;}
    if(watchAfterLoad)watchManaged(ctx);
   }
   else if(m.method==='session/close'&&ctx.managed?.directMcp&&p.sessionId===ctx.sessionId){allowHostWait();await ctx.managed.closeDirect();ctx=promptRun(ctx);ctx.activity?.terminalEnded({kind:'user_closed'});result(ctx,m.id,{});}
   else if(ctx.managed?.historyGuard&&(m.method!=='session/prompt'||p.sessionId!==ctx.sessionId)){
    if(!['session/set_config_option','session/set_mode'].includes(m.method)||p.sessionId!==ctx.sessionId)throw ctx.managed.historyGuard;
    result(ctx,m.id,ctx.managed.confirmHistoryOption(m.method==='session/set_mode'?'mode':p.configId,p.value??p.modeId));
   }
   else if(ctx.managed&&['session/set_config_option','session/set_mode'].includes(m.method)){
    try{allowHostWait();const {notice:_notice,...response}=await ctx.managed.set(m.method==='session/set_mode'?'mode':p.configId,p.value??p.modeId);ctx=promptRun(ctx);result(ctx,m.id,response);}
    catch(error){
     if(error.modeConfig)showBlockedMode(ctx,error);
     throw error;
    }
   }
   else if(m.method==='session/prompt'){
    if(ctx.trustSuppressedRun)ctx.trustLastProbe=null;
    ctx.trustSuppressedRun=null;
    const deniedAtEntry=ctx.trustApproval?.outcome==='denied'?ctx.trustApproval:null;
    allowHostWait();
    const rawText=(p.prompt??[]).filter(b=>b.type==='text').map(b=>b.text??'').join('\n');
    ctx.nativeTextPromptId=rawText.trim()?m.id:null;
    promptTask={id:m.id,controller:new AbortController()};currentPrompt=promptTask;
    const signal=promptTask.controller.signal;
    const sync=()=>{throwIfCancelled(signal);ctx=promptRun(ctx);};
    throwIfCancelled(signal);
    if(m.id!==undefined&&typeof startForeground==='function')startForeground(m);
    const body=parseMessage(rawText).body,isCurrent=()=>!signal.aborted&&!promptRun(ctx).retired;
    if(ctx.managed?.historyGuard){
     const guarded=ctx.managed;
     const owns=()=>!signal.aborted&&!transportClosed&&!ctx.retired&&ctx.managed===guarded&&_receivedCancelEpoch===cancelEpoch;
     const promoted=await guarded.promoteHistory({signal,allowHostWait,isCurrent:owns});
     if(!owns())throw guarded.historyGuard;
     ctx.managed=promoted;
     watchManaged(ctx);
    }
    const currentBinding=ctx.managed?await ctx.managed.binding({forPrompt:true,isCurrent}):null;
    sync();
    const hiddenManaged=!!ctx.managed&&ctx.managed.runtime.hiddenTerminal!==false&&currentBinding?.terminalVisible!==true;
    const settingsRoute=routeCommand(body,{managed:hiddenManaged});
    if(settingsRoute){
     clearTimeout(ctx.activity?.cancelTimer);if(ctx.activity)ctx.activity.cancelTimer=null;
     const {notice,configOptions:options}=settingsRoute.destination==='resume'?{notice:'Open a conversation from Paseo history and send a message to resume it.'}:settingsRoute.destination==='menu'?{notice:commandNotice(settingsRoute)}:await handleSettingsCommand(settingsRoute,ctx.managed);
     ctx=promptRun(ctx);if(options)update(ctx,{sessionUpdate:'config_option_update',configOptions:options});
     emitUpdate(ctx,noticeUpdate(['resume','menu'].includes(settingsRoute.destination)?'warning':'info',notice));
     result(ctx,m.id,{stopReason:'end_turn'});return;
    }
    if(resumeGuard.intercept(p.sessionId,body)){failPrompt(ctx,m.id,'Resume command not sent. Continue in this conversation.');return;}
    if(ctx.managed&&body.trim()==='/restart-terminal'){
     if(ctx.managed.unbound){failPrompt(ctx,m.id,'Cannot restart without recovery information. Open a new conversation.');return;}
     let restarted;
     try{({ctx,b:restarted}=await readyManaged(ctx,true,signal,true));}
     catch(e){sync();const failed=await ctx.managed.binding({isCurrent});sync();if(failed?.state!=='close-timeout'||failed.terminalVisible!==true)throw e;failPrompt(ctx,m.id,previousTerminalOpenMessage);return;}
     throwIfCancelled(signal);if(!await deliverManagedNotice(ctx,restarted))notice(ctx,'info',terminalRestartedMessage);
     result(ctx,m.id,{stopReason:'end_turn'});return;
    }
    if(ctx.managed?.unbound){failPrompt(ctx,m.id,missingRecoveryPromptMessage);return;}
    if(ctx.managed)({ctx}=await readyManaged(ctx,false,signal,false,deniedAtEntry));
    const pendingOptions=ctx.managed&&await ctx.managed.hasPendingOptions();ctx=promptRun(ctx);
    const blockedMode=pendingOptions&&await ctx.managed.discardBlockedMode();ctx=promptRun(ctx);
    if(blockedMode)showBlockedMode(ctx,blockedMode);
    if(pendingOptions&&!blockedMode){
     clearTimeout(ctx.activity?.cancelTimer);if(ctx.activity)ctx.activity.cancelTimer=null;
     announceMcpWait(ctx,'重启');
     for(const end=Date.now()+1800000;;){
      const waiting=ctx.activity?.active||pendingInteraction(directory,ctx.runId)||(await ctx.delivery.inspect()).busy;
      if(ctx.retired)return;if(!waiting)break;
      throwIfCancelled(signal);if(Date.now()>=end)throw Error('仍在等待本轮结束或审批/提问，请处理后重发');
      await pauseControl(100,signal);if(ctx.retired)return;
     }
     throwIfCancelled(signal);
     try{({ctx}=await readyManaged(ctx,true,signal));}
     catch(e){
      sync();const blocked=e.code==='NATIVE_RUN_SEND_UNRESOLVED'&&await ctx.managed.discardBlockedMode();ctx=promptRun(ctx);
      if(blocked)showBlockedMode(ctx,blocked);
      else{
       if(e.code==='OPTIONS_RESTART_CANCELLED'){
        const b=await ctx.managed.binding({isCurrent});sync();
        update(ctx,{sessionUpdate:'config_option_update',configOptions:configOptions(ctx.managed.options)});
        update(ctx,{sessionUpdate:'current_mode_update',currentModeId:ctx.managed.options.mode});
        await deliverManagedNotice(ctx,b);
       }
       failPrompt(ctx,m.id,'Could not restart with the new settings. Run /restart-terminal, then resend your message.');return;
      }
     }
    }
    throwIfCancelled(signal);
    if(!ctx.delivery){failPrompt(ctx,m.id,'Message not sent. Open a new conversation to connect to a terminal.');return;}
    let attachmentPaths=[];
    if(p.prompt?.some(b=>b.type==='image')){
     try{
      if(!ctx.boundAgentId||typeof p.messageId!=='string'||!p.messageId)throw Error('图片缺少稳定的对话或消息编号，请重新发送');
      if(rawText.split(/(?<=<\/paseo-system>)\n+(?=<paseo-system )/).length!==1)throw Error('多来源批量消息的图片归属不明确，请分开发送');
      imageSave=beginPromptImages({agentId:ctx.boundAgentId,messageKey:p.messageId,blocks:p.prompt},signal);
      unsentImages=await imageSave.result;
     }catch(error){sync();log('image-save-error',imageFailureCode(error));failPrompt(ctx,m.id,'图片无法保存，消息未送出。请重新添加图片后再发。');return;}
     throwIfCancelled(signal);
     if(ctx!==promptRun(ctx)||ctx.retired||transportClosed||process.stdout.destroyed)return;
     attachmentPaths=unsentImages.paths;
     if(!attachmentPaths.length&&!body.trim()){failPrompt(ctx,m.id,imageRejectionMessage(0,unsentImages.rejected,'unsent'));return;}
    }
    throwIfCancelled(signal);if(ctx.retired)return;
    const note=forwardNotice(body);if(note)emitUpdate(ctx,noticeUpdate('info',note));
    let entries;
    try{entries=ctx.delivery.enqueue({...p,prompt:p.prompt?.filter(b=>b.type!=='image'),attachmentPaths},m.id);}
    catch(error){log('delivery-enqueue-error',imageSave?imageFailureCode(error):{error:String(error)});failPrompt(ctx,m.id,'无法保存消息队列，消息未入队');return;}
    const rejected=entries.find(entry=>entry.state==='expired');
    if(rejected){failPrompt(ctx,m.id,unsentImages?.rejected.length?imageRejectionMessage(0,unsentImages.rejected,'unsent')+' '+(rejected.reason||'消息未入队'):rejected.reason||'消息未入队');return;}
    if(unsentImages?.rejected.length){
     const state=entries.some(entry=>['writing','verifying','unverified','delivered'].includes(entry.state))?'verify':'partial';
     notice(ctx,'warning',imageRejectionMessage(attachmentPaths.length,unsentImages.rejected,state),undefined,'image-rejection-'+p.messageId);
    }
    if(entries.some(entry=>entry.state==='queued'&&entry.attachmentPaths===attachmentPaths))unsentImages=null;
    const turnId=typeof p.turnId==='string'&&p.turnId?p.turnId:(typeof p.messageId==='string'&&p.messageId?'acp:'+p.messageId:String(m.id));
    ctx.activity.open(m.id,entries,turnId);holdAnswer(ctx,m);
   }
   else if(m.id!==undefined)send(ctx,{jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Unsupported ACP method'}});
  }catch(e){
   ctx=promptRun(ctx);
   if(ctx.retired||['session/new','session/load'].includes(m.method)&&(closeRequested||cancelOpen.signal.aborted||detached))return;
   if(ctx.managed?.directMcp&&(m?.method==='session/new'||m?.method==='session/load')){
    rejectDirectOpen(ctx,m.id,e);
    return;
   }
   if(promptTask?.controller.signal.aborted){if(m.id!==undefined)result(ctx,m.id,{stopReason:'cancelled'});return;}
   log('error',{error:String(e),code:e.code});
   if(m.method==='session/prompt'){
    if(e.code==='WORKSPACE_TRUST_DECLINED'){
     notice(ctx,'error',workspaceTrustDeclined,e.code);
     if(m.id!==undefined)send(ctx,{jsonrpc:'2.0',id:m.id,error:{code:-32001,message:workspaceTrustDeclined,data:{type:e.code}}});
     return;
    }
    const message=e.message===missingRecoveryNotice?missingRecoveryPromptMessage:
     e.code==='NATIVE_RUN_SEND_UNRESOLVED'?'Message not sent. Check the result of the previous action before trying again.':
     'The terminal could not process the message. Check the terminal and conversation before resending.';
    failPrompt(ctx,m.id,message);
   }else if(m.id!==undefined)send(ctx,{jsonrpc:'2.0',id:m.id,error:{code:-32603,message:e.modeConfig?'工具结果待确认，权限模式未切换。':'终端操作未完成，请核对终端状态后再试。',...(e.code==='NATIVE_RUN_SEND_UNRESOLVED'?{data:{code:e.code}}:{})}});
  }
  finally{
   if(typeof finishForeground==='function'&&promptRun(ctx).requests.held?.get(m.id)?.request!==m)finishForeground(m);
   if(unsentImages)await discardPromptImages(unsentImages);
   imageSave?.finish();
   if(promptTask)try{ctx=promptRun(ctx);if(!ctx.retired)await ctx.managed?.finishPrompt();}catch(e){log('managed-prompt-finalize-error',{error:String(e)});}
   if(currentPrompt===promptTask){currentPrompt=null;if(ctx.managed&&!transportClosed)void pollManaged(ctx);}
  }
}
function imageFailureCode(error){
 const code=error?.code;
 return {code:['EBUSY','EPERM','EAGAIN','ENOENT','EEXIST','ENOSPC','EACCES','EROFS','EIO','ABORT_ERR'].includes(code)?code:'IMAGE_IO_FAILED'};
}
function imageRejectionMessage(accepted,rejected,state){
 const failures=rejected.map(({index,reason})=>'第 '+index+' 张（'+reason+'）').join('、');
 const next=state==='partial'?'其余内容会继续尝试发送。请只补发失败的图片。':state==='verify'?'送达情况请先核对原消息记录，再决定补发哪些图片。':'整条消息未送出。请修正这些图片后重新发送。';
 return '已接受 '+accepted+' 张图片。'+(failures?'无法接收'+failures+'。':'')+next;
}
async function discardPromptImages(images){
 if(!images)return;
 try{await rollbackImages(images);}
 catch(error){log('image-rollback-error',imageFailureCode(error));}
}
const pendingImageSaves=new Map();
function beginPromptImages(input,signal){
 const key=JSON.stringify([input.agentId.toLowerCase(),input.messageKey]);
 const previous=pendingImageSaves.get(key)??Promise.resolve();
 const {promise,resolve}=Promise.withResolvers();
 const tail=previous.then(()=>promise);
 pendingImageSaves.set(key,tail);
 return {
  result:previous.then(()=>saveImages(input,{root:path.join(directory,'attachments'),signal})),
  finish(){resolve();if(pendingImageSaves.get(key)===tail)pendingImageSaves.delete(key);},
 };
}
async function handleDraftRequest(ctx,m,p){
 if(p.sessionId===ctx.sessionId){
  if(m.method==='session/close'){
   if(m.id!==undefined)await new Promise(resolve=>send(ctx,{jsonrpc:'2.0',id:m.id,result:{}},resolve));
   else await new Promise(resolve=>process.stdout.write('',resolve));
   process.exit(0);
  }
  if(m.method==='session/set_config_option'||m.method==='session/set_mode'){
   result(ctx,m.id,await ctx.managed.set(m.method==='session/set_mode'?'mode':p.configId,p.value??p.modeId));
   return;
  }
 }
 const code='DIRECT_MCP_OPEN_REQUIRED';
 if(m.id!==undefined)send(ctx,{jsonrpc:'2.0',id:m.id,error:{code:-32603,message:code,data:{code}}});
 else if(m.method==='_terminal_chat/steer')permissionNotice(ctx,'_terminal_chat/steer_result',{
  sessionId:p.sessionId,clientMessageId:p.clientMessageId,accepted:false,reason:code,
 });
}
if(process.argv.includes('--terminal-chat-read-catalog'))result(currentSession,'catalog',providerCatalog());
else if(process.argv.includes('--terminal-chat-archive')){
 void archiveManagedSession(process.argv[process.argv.indexOf('--terminal-chat-archive')+1]).catch(error=>{
  log('archive-error',{error:String(error)});process.exitCode=1;
 });
}
else readline.createInterface({input:process.stdin}).on('line',line=>{
 try{
  const reply=JSON.parse(line);
  if(reply.method==='_terminal_chat/detach'){detached=true;closeWorkspaceTrust(currentSession);return;}
  if(reply.method==='_terminal_chat/cancel-open'){
   cancelOpenDeadline=Math.min(cancelOpenDeadline,Date.now()+2800);
   cancelOpen.abort(Error('STALE_SESSION'));
   closeWorkspaceTrust(currentSession);
   return;
  }
  if(reply.method==='_terminal_chat/close'||reply.method==='session/close'&&reply.params?.sessionId===currentSession.sessionId){
   closeRequested=true;closeWorkspaceTrust(currentSession);
   if(reply.method==='_terminal_chat/close')return;
  }
  if(process.env.PASEO_AGENT_ID){
   if(reply.method==='session/cancel'){acceptCancel(reply);return;}
   if(reply.method==='_terminal_chat/permission_reply'){answerPermission(currentSession,reply.params);return;}
  }
 }catch{}
 const receivedCancelEpoch=cancelEpoch;
 const receivedMono=typeof performance==='object'&&typeof performance?.now==='function'?performance.now():Date.now();
 queue=queue.then(async()=>{
  let ctx=currentSession,m;
  try{
   m=JSON.parse(line);const p=m.params??{};
   const freshSid=m.method==='session/new'?'terminal-'+randomUUID():undefined;
   const opening=m.method==='session/new'||m.method==='session/load';
   if(m.method==='initialize'){log('in',acpSummary(m));result(ctx,m.id,{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true}},agentInfo:{name:'terminal-claude',version:'0.2'},authMethods:[]});return;}
   if(ctx.managed?.draft){await handleDraftRequest(ctx,m,p);return;}
   if(freshSid&&!retiredMirror&&isDraftProbe(false,p.mcpServers)){
    logReady=false;
    const draft=new ManagedBridge({directory,runtimeFile:managedRuntime,log,directMcp:true});
    const response=await draft.open(freshSid,p.cwd,false,{mcpServers:p.mcpServers,model:p.model});
    ctx.sessionId=freshSid;ctx.managed=draft;
    result(ctx,m.id,{sessionId:freshSid,...response});
    return;
   }
   if(!opening)log('in',acpSummary(m));
   if(m.method==='session/cancel'){acceptCancel(m);return;}
   if(m.method==='_terminal_chat/permission_reply'){answerPermission(ctx,p);return;}
   if(m.method==='_terminal_chat/steer'){await handleSteer(promptRun(ctx),p,receivedCancelEpoch,receivedMono);return;}
   if(m.method.startsWith('session/')&&(retiredMirror||opening&&(!ctx.managed||await rejectsOpen(freshSid??p.sessionId,!!freshSid)))){
    retiredMirror=true;
    if(rebuildDenial)reportRebuildDenial();else emitDiagnostic('TYPE');
    if(m.id!==undefined)send(promptRun(ctx),{jsonrpc:'2.0',id:m.id,error:{code:-32602,message:'Invalid input',data:{code:'TYPE'}}});
    return;
   }
   if(opening){
    try{ctx.managed.preflightOpen(freshSid??p.sessionId,!freshSid,p.mcpServers);}
    catch(error){rejectDirectOpen(ctx,m.id,error,true);return;}
    log('in',acpSummary(m));
   }
   ctx=opening?openSessionContext(ctx,freshSid??p.sessionId,!!freshSid):promptRun(ctx);
   await dispatchSessionRequest(ctx,m,p,receivedCancelEpoch);
  }catch(error){log('error',{error:String(error),code:error.code});if(m?.id!==undefined)send(promptRun(ctx),{jsonrpc:'2.0',id:m.id,error:{code:-32603,message:'终端操作未完成，请核对终端状态后再试。'}});}
 });
}).on('close',async()=>{
 if(currentSession.managed?.draft||!currentSession.sessionId){
  await queue;
  if(currentSession.managed?.draft||!currentSession.sessionId){await new Promise(resolve=>process.stdout.write('',resolve));process.exit(0);}
 }
 const detachAt=performance.now();
 let drainEnd=detachAt+PLUGIN_GRACE_MS;
 const expire=()=>{emitDiagnostic('PROBE_FAILED');process.exit(1);};
 let deadline=detached?setTimeout(expire,PLUGIN_GRACE_MS):null;
 transportClosed=true;
 for(const item of currentSession.localOutputs.values())clearTimeout(item.timer);
 currentSession.trustProbe?.controller.abort();
 cancelEpoch++;currentPrompt?.controller.abort();
 for(const record of currentSession.requests.held?.values()??[])record.release();
 clearInterval(managedTimer);currentSession.bindingWatcher?.close();currentSession.interactions?.close();closePermissionRun(currentSession);clearForeground();
 const closeTargets=s=>[s.activity,s.delivery,s.terminalClient,s.hub,s.barrier,s.reader,s.childReader,nativeCommands];
 if(detached){
  const delivery=currentSession.delivery,activity=currentSession.activity;
  if(delivery)delivery.drainExpired=()=>performance.now()>=drainEnd;
  if(process.env.TERMINAL_CHAT_DRAIN_BUDGET==='1'&&delivery?.state.entries.some(e=>e.state==='writing')){
   delivery.drainBudget=new Promise(resolve=>{
    const grant=ms=>{
     process.off('message',receive);process.off('disconnect',lost);
     drainEnd=Math.min(drainEnd,detachAt+ms);
     clearTimeout(deadline);deadline=setTimeout(expire,Math.max(0,drainEnd-performance.now()));
     resolve();
    };
    const lost=()=>grant(0);
    const receive=message=>{
     if(Number.isSafeInteger(message?.drainRemainingMs)&&message.drainRemainingMs>=0)grant(message.drainRemainingMs);
    };
    if(!process.connected){lost();return;}
    process.on('message',receive);process.once('disconnect',lost);
    process.send({draining:true},error=>{if(error)lost();});
   });
  }
  enableProcessLog(currentSession);
  await Promise.all([activity?.close(),delivery?.close()]);
  await Promise.allSettled([...closeTargets(currentSession).slice(2).map(x=>x?.close()),...pendingImageSaves.values()]);
  log('bridge-exit',{code:0,reason:'plugin-detach'});
  await sink.flushCounts();
  clearTimeout(deadline);process.exit(0);
 }
 await queue;await Promise.allSettled(pendingImageSaves.values());await settleAcceptedRequests();
 let closeCode=0;
 try{
  if(closeRequested)await currentSession.managed?.closeDirect();
  else if(cancelOpen.signal.aborted)await currentSession.managed?.cancelOpen();
 }catch(error){closeCode=['DIRECT_MCP_EXIT_UNCONFIRMED','DIRECT_MCP_PENDING_LAUNCHER_GONE'].includes(error.code)?73:1;}
 const closeEnd=performance.now()+PLUGIN_GRACE_MS;
 if(currentSession.delivery)currentSession.delivery.drainExpired=()=>performance.now()>=closeEnd;
 let closeTimedOut=false;
 const closeErrors=[];
 const closeOne=target=>Promise.resolve().then(()=>target?.close()).then(()=>true,error=>{closeErrors.push({error:String(error),code:error?.code});return false;});
 const raceClose=work=>{
  if(typeof setTimeout!=='function')return work;
  const remaining=Math.max(0,closeEnd-performance.now());
  let timer;
  return Promise.race([work,new Promise(resolve=>{timer=setTimeout(()=>{closeTimedOut=true;resolve(false);},remaining);})]).finally(()=>clearTimeout(timer));
 };
 await raceClose(Promise.all([currentSession.activity,currentSession.delivery].filter(Boolean).map(closeOne)));
 let hubClosed=true;
 for(const target of closeTargets(currentSession).slice(2)){
  if(!target)continue;
  if(!hubClosed&&(target===currentSession.reader||target===currentSession.childReader))continue;
  const done=await raceClose(closeOne(target));
  if(target===currentSession.hub&&!done)hubClosed=false;
 }
 if(closeTimedOut){
  for(const entry of [...(currentSession.delivery?.state?.entries??[])]){
   if(entry.state!=='writing')continue;
   try{currentSession.delivery.settle?.(entry,'unverified','连接关闭超时，消息结果待确认。请核对记录后再决定是否重发。');}
   catch(error){closeErrors.push({error:String(error),code:error?.code});}
  }
 }
 if((closeTimedOut||closeErrors.length)&&!closeCode)closeCode=1;
 if(fatalExit)return;
 enableProcessLog(currentSession);for(const error of closeErrors)log('bridge-close-error',error);log('bridge-exit',{code:closeCode,reason:closeTimedOut?'transport-close-timeout':closeErrors.length?'transport-close-error':'transport-closed'});
 await flushBeforeExit(sink.flushCounts);
 if(!fatalExit)process.exit(closeCode);
});
}
