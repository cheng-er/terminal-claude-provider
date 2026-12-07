import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';import {randomUUID} from 'node:crypto';
import {atomicJson,registrationPath,isOrdinaryStat,nowNs,sameStat,statFresh,validManagedSessionId,validRegistrationId,stagedRegistrationPath} from './registration.mjs';import {readCoordinatorLease} from './coordinator-lease.mjs';import {managedPath,readJson,readJsonCached,readWorkspaceTrustLaunch,resolveStopHandoff,sameWorkspaceTrustProcess,stopHandoffPath,workspaceTrustProcessState,workspaceTrustRepositoryReference} from './managed-owner.mjs';import {defaults,select,configOptions,sessionModes,notice} from './managed-contract.mjs';
import {observeOwnState} from './readiness.mjs';
import {lastHostQualification,qualifyHost} from './runtime/host-version-gate.ts';
import {emitDiagnostic} from './server/diagnostic-outlet.ts';
import {DaemonClient} from './sdk.mjs';
import {MCP_STOP_WAIT_LIMIT_MS,recoveryLease,nativeRunChangeBlocked,touchRecovery,pauseControl} from './recovery-access.mjs';
import {setThinkingOption} from './vendor/claude-thinking-rules.mjs';
import {legacyOperationBlocks} from './managed-run.mjs';
import {readManagedOpenState} from './server/fs-read.mjs';
import {archived,withTerminalLease} from './terminal-lease.mjs';
import {parseWorkspaceTrustPanel,sameWorkspaceTrustPanel} from './workspace-trust.mjs';
import {confirmOwnerProcessAlive,processPresence} from './process-created.mjs';
import {terminalSessionId} from './provider-persistence.mjs';
import {sessionIdentityEnvironment} from './agent-launch-runtime.mjs';
import {preflightMcpOpen} from './native-mcp-open.mjs';
import {nativeRunStatus} from './native-run-guard.mjs';
import {directFlag,directOpenSha256,directProcessAlive,missingDirectStartEvidence,prepareDirectOpen,removeDirectKey,requestDirectExit} from './direct-mcp.mjs';
const hostReasons={
 no_server_info:'未收到宿主的握手信息。',host_unreachable:'无法连接宿主或读取宿主状态。',
 WRONG_IDENTITY:'握手与状态答复中的宿主身份不一致。',MISSING_CAPABILITY:'宿主缺少 daemon.read 权限。',
 MISSING_STATUS_METHOD:'宿主缺少能力：状态方法（MISSING_STATUS_METHOD）。',
 UNKNOWN_ABI:'宿主使用了不受支持的协议版本。',
};
async function checkStartupHost(agentId,url){
 const result=Promise.withResolvers();
 const observation=observeOwnState(agentId,url,()=>{},async client=>{
  const decision=await qualifyHost(client);
  result.resolve({decision,qualification:lastHostQualification()});
 },{subscribe:false});
 observation.ready.catch(()=>result.resolve({decision:'host_unreachable'}));
 const timer=setTimeout(()=>result.resolve({decision:'slow'}),1500);
 let reply;
 try{reply=await result.promise;}
 finally{clearTimeout(timer);await observation.close();}
 const {decision,qualification}=reply;
 if(decision==='slow')return;
 const message=decision==='AVAILABLE'?'':hostReasons[decision];
 if(message)emitDiagnostic('PROBE_FAILED');
 await observation.replyToHost(message,{...qualification,decision});
 if(message)throw Object.assign(Error(message),{code:'DIRECT_MCP_COORDINATOR_NOT_READY'});
}
function modeBlocked(effective,options){
 const {availableModes}=sessionModes(effective),name=availableModes.find(mode=>mode.id===effective.mode)?.name??effective.mode;
 return Object.assign(Error(`有一个工具调用结果未确认，暂时不能切换模式，当前仍是「${name}」模式。`),{code:'NATIVE_RUN_SEND_UNRESOLVED',modeConfig:{mode:effective.mode,configOptions:configOptions({...options,mode:effective.mode})}});
}
const workspaceTrustBindingKeys=['agentId','acpSessionId','runId','epoch','terminalId','workspaceId','terminalWorkspaceId','launchName','cwd'];
export function sameWorkspaceTrustBinding(a,b){
 return !!a&&!!b&&workspaceTrustBindingKeys.every(key=>a[key]===b[key]);
}
export const sameCapturedWorkspaceTrustPanel=(a,b)=>sameWorkspaceTrustPanel(a,b)&&sameWorkspaceTrustProcess(a.process,b.process);
export function isDraftProbe(load,mcpServers){
 if(load||process.env.PASEO_AGENT_ID)return false;
 try{return preflightMcpOpen({servers:mcpServers})===null;}
 catch(error){if(error.code!=='MCP_OPEN_CONFIG_INVALID')throw error;return false;}
}
export class ManagedBridge{
 constructor({directory,runtimeFile,log,directMcp=false}){if(!directMcp)throw Object.assign(Error('DIRECT_MCP_REQUIRED'),{code:'DIRECT_MCP_REQUIRED'});Object.assign(this,{directory,runtimeFile,log,directMcp});this.options=defaults();this.intent=null;}
 preflightOpen(sid,load,servers){
  if(this.draft)throw Object.assign(Error('DIRECT_MCP_OPEN_REQUIRED'),{code:'DIRECT_MCP_OPEN_REQUIRED'});
  const agentId=process.env.PASEO_AGENT_ID;
  if(!agentId)return {upstream:preflightMcpOpen({servers,agentId,sessionId:sid,load})};
  if(legacyOperationBlocks(this.directory,sid))throw Object.assign(Error('TYPE'),{code:'TYPE'});
  if(validManagedSessionId(sid))readManagedOpenState(this.directory,sid,agentId);
  const runtime=JSON.parse(fs.readFileSync(this.runtimeFile,'utf8'));
  const upstream=preflightMcpOpen({servers,agentId,sessionId:sid,load,daemonUrl:runtime?.url});
  if(!validManagedSessionId(sid))throw Object.assign(Error('MCP_OPEN_CONFIG_INVALID'),{code:'MCP_OPEN_CONFIG_INVALID'});
  if(!runtime.managedEnabled)throw Error('对话优先未在 runtime 启用');
  return {runtime,upstream,agentId};
 }
 async open(sid,cwd,load,{mcpServers,model,allowHostWait=()=>{},isCurrent=()=>true,cancelSignal,cancelDeadline}={}){
  const assertCurrent=()=>{if(!isCurrent())throw Error('STALE_SESSION');};
  assertCurrent();
  const {runtime,upstream,agentId}=this.preflightOpen(sid,load,mcpServers);
  if(!upstream){
   this.options=defaults(typeof model==='string'&&model.trim()?model:undefined);
   this.draft=true;
   return {modes:sessionModes(this.options),configOptions:configOptions(this.options)};
  }
  this.openFailed=true;this.historyBinding=null;this.historyGuard=null;this.loadedBinding=null;
  try{return await recoveryLease(this.directory,sid,async()=>{
  this.sid=sid;const {old,binding:b,activeIntent}=readManagedOpenState(this.directory,sid,agentId);
  assertCurrent();
  if(this.promoting){
   const guard=this.promoting,original=guard.historyBinding;
   guard.assertHistoryEvidence();
   if(!b||b.state!=='running'||!old?.activateRequest||old.directClosed||old.activateRequest!==guard.historyLoad.generation||
      legacyOperationBlocks(this.directory,sid)||
      ['agentId','acpSessionId','runId','epoch','terminalId','workspaceId','claudeSessionId'].some(key=>b[key]!==original[key])||
      archived(this.directory,b.terminalId,b.runId)||resolveStopHandoff(await readJson(stopHandoffPath(this.directory,sid)),b))throw guard.historyGuard;
   assertCurrent();
  }
  this.options=old?.pendingOptions??b?.pendingOptions??old?.options??b?.options??defaults();
  const pendingRestart=old?.restartRequest&&(old.restartRequest!==b?.lastRestartRequest||b?.recoveryRestart?.status==='pending');
  this.intent={...old,acpSessionId:sid,agentId,cwd,pendingOptions:this.options,activateRequest:randomUUID(),recoveryRequired:!!load||!!old?.recoveryRequired,restartRequest:pendingRestart?old.restartRequest:undefined,restartTarget:pendingRestart?old.restartTarget:undefined};
  if(process.env.TERMINAL_CHAT_FORMAL_PROVIDER==='1')this.intent.daemonEnv=sessionIdentityEnvironment(process.env);
  for(const k of ['recoveryPromptRunId','restartFromRunId','restartPromptId','awaitingPrompt'])delete this.intent[k];this.promptRestartRequest=undefined;
  this.unbound=!!load&&!old&&!b;this.committed=!!old||!!b;
  this.runtime=runtime;
   if(!this.unbound)await this.prepareDirectOpen(upstream,b,old,{allowHostWait,assertCurrent,isCurrent,cancelSignal,cancelDeadline,activeIntent});
   assertCurrent();
   this.loadedBinding=load&&b&&b.agentId===this.intent.agentId&&b.acpSessionId===sid?b:null;
   this.openFailed=false;
   return {modes:sessionModes(b?.effectiveOptions??this.options),configOptions:configOptions(this.options)};
  },{onWait:allowHostWait,signal:this.promotionSignal??cancelSignal});}catch(error){
   assertCurrent();
   if(this.promoting)throw error;
   if(!load||error.code!=='NATIVE_RUN_SEND_UNRESOLVED'||error.pending?.channel!=='mcp'||!['unknown','in-flight'].includes(error.pending.phase))throw error;
   const agentId=process.env.PASEO_AGENT_ID,b=await readJson(managedPath(this.directory,sid));
   if(!agentId||b?.agentId!==agentId||b.acpSessionId!==sid)throw error;
   const old=await readJson(path.join(this.directory,'intents',sid+'.json'))??await readJson(path.join(this.directory,'intents-done',sid+'.json'));
   assertCurrent();
   if(old&&old.agentId!==agentId)throw error;
   const pending=nativeRunStatus({directory:this.directory,sessionId:sid}).filter(row=>row.phase!=='complete');
   if(!pending.some(row=>row.attemptId===error.pending.attemptId&&row.phase!=='complete')||pending.some(row=>row.channel!=='mcp'||row.agentId!==agentId))throw error;
   // History may be projected from the old binding without opening MCP,
   // publishing an intent, booting an owner or acquiring a terminal writer.
   this.sid=sid;this.intent={agentId,acpSessionId:sid};this.committed=false;this.historyBinding=b;this.historyGuard=error;
   this.historyLoad={cwd,mcpServers:structuredClone(mcpServers),generation:old?.activateRequest,pending};
   this.options=old?.pendingOptions??b.pendingOptions??old?.options??b.effectiveOptions??defaults();
   return {modes:sessionModes(this.options),configOptions:configOptions(this.options)};
  }
 }
 async prepareDirectOpen(upstream,binding,old,{allowHostWait,assertCurrent,isCurrent,cancelSignal,cancelDeadline,activeIntent}){
  const root=this.runtime.nativeMcpPrivateRoot,sid=this.sid;
  const deadline=Date.now()+25000;
  let nextBoot=0,qualified=false;
  for(;;){
   const owner=await readCoordinatorLease(this.directory);
   assertCurrent();
   if(owner?.directMcpReady){
    if(directProcessAlive(owner))break;
   }
   if(Date.now()>=deadline)throw Object.assign(Error('DIRECT_MCP_COORDINATOR_NOT_READY'),{code:'DIRECT_MCP_COORDINATOR_NOT_READY'});
   if(!qualified){allowHostWait();await checkStartupHost(this.intent.agentId,this.runtime.url);assertCurrent();qualified=true;}
   if(Date.now()>=nextBoot){await this.bootCoordinator();assertCurrent();nextBoot=Date.now()+3000;}
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  const prior=old?.directMcp??binding?.directMcp;
  const active=prior&&fs.existsSync(prior.path)?prior:undefined;
  const sweepKeep=[active,binding?.directMcp];
  const sameActive=active&&active.sha256===directOpenSha256(upstream);
  const rotateUnstarted=sameActive&&binding?.directMcp?.path===active.path&&missingDirectStartEvidence(this.directory,binding);
  const needsRotation=binding?.runId&&(rotateUnstarted||!sameActive||binding.directMcp?.path!==active.path);
  let previous=active,next,retiringKey,retired=false,published=false;
  try{
   if(needsRotation){
    if(this.promoting)throw this.promoting.historyGuard;
    if(!binding.directMcp&&!old?.directClosed)throw Object.assign(Error('DIRECT_MCP_PREVIOUS_RUN_UNVERIFIED'),{code:'DIRECT_MCP_PREVIOUS_RUN_UNVERIFIED'});
    assertCurrent();
    let keyRemoved;
    if(binding.directMcp){
     allowHostWait();
     let archiveRequested=false;
     try{
      keyRemoved=await requestDirectExit(this.directory,binding,{privateRoot:root,unstartedOnly:rotateUnstarted,cancelSignal,cancelDeadline,
       beforeArchive:assertCurrent,onArchiveRequested:()=>{archiveRequested=true;}});
     }catch(error){
      if(archiveRequested)this.cancelOpenError=Object.assign(Error('DIRECT_MCP_EXIT_UNCONFIRMED',{cause:error}),{code:'DIRECT_MCP_EXIT_UNCONFIRMED'});
      throw error;
     }
     if(!archiveRequested)assertCurrent();
    }
    if(!rotateUnstarted||keyRemoved!==false){
     retired=true;
     if(binding.directMcp&&!keyRemoved){
      retiringKey=binding.directMcp;
      removeDirectKey(root,sid,retiringKey);
      retiringKey=undefined;
     }
     if(rotateUnstarted)previous=undefined;
     this.intent.directRestart=this.intent.activateRequest;
    }
   }
   assertCurrent();
   next=prepareDirectOpen(root,sid,upstream,previous,{sweepKeep});
   delete this.intent.nativeMcpOpen;
   delete this.intent.directClosed;
   assertCurrent();
   const publishedIntent={...this.intent,directMcp:next};
   if(await this.writeIntent(publishedIntent,isCurrent)===false)throw Error('STALE_SESSION');
   this.intent=publishedIntent;
   this.committed=true;
   published=true;
   this.rotatedThisOpen=retired;
   this.createdOpenKey=next.path!==active?.path;
   if(cancelSignal)this.previousActiveIntent=activeIntent;
   if(active&&active.path!==next.path&&active.path!==binding?.directMcp?.path)removeDirectKey(root,sid,active);
   assertCurrent();
  }catch(error){
   try{
    if(next&&!published&&next.path!==active?.path)removeDirectKey(root,sid,next);
    if(retired&&!published){
     if(retiringKey)removeDirectKey(root,sid,retiringKey);
     if(active&&active.path!==binding.directMcp?.path)removeDirectKey(root,sid,active);
     await this.writeDirectClosed(this.intent);
    }
   }catch(cleanupError){
    if(cancelSignal?.aborted)this.cancelOpenError=cleanupError;
   }
   throw error;
  }
 }
 async cancelOpen(){
  if(this.cancelOpenError)throw this.cancelOpenError;
  if(this.rotatedThisOpen||this.createdOpenKey)return this.closeDirect();
  if(!Object.hasOwn(this,'previousActiveIntent'))return;
  await recoveryLease(this.directory,this.sid,async()=>{
   const file=path.join(this.directory,'intents',this.sid+'.json');
   const current=await readJson(file);
   if(current?.activateRequest!==this.intent.activateRequest)return;
   if(this.previousActiveIntent)await atomicJson(file,this.previousActiveIntent);
   else await fs.promises.unlink(file);
  },{signal:AbortSignal.timeout(2800),settleMs:2800});
 }
 async writeDirectClosed(intent){
  delete intent.directMcp;
  delete intent.directRestart;
  intent.directClosed=true;
  await this.writeIntent(intent);
 }
 async closeDirect(){
  if(!this.directMcp||!this.sid||(!this.committed&&this.openFailed)||!this.intent?.activateRequest)return;
  const deadline=Date.now()+2800;
  return recoveryLease(this.directory,this.sid,async()=>{
   const file=path.join(this.directory,'intents',this.sid+'.json');
   const current=await readJson(file)??await readJson(path.join(this.directory,'intents-done',this.sid+'.json'));
   if(current?.activateRequest!==this.intent.activateRequest||current.directClosed)return;
   const binding=await readJson(managedPath(this.directory,this.sid));
   const runKey=binding?.runId?binding.directMcp:null;
   if(runKey){
    const privateRoot=this.runtime.nativeMcpPrivateRoot;
    const exitDeadline=deadline-1000;
    const unstartedDeadline=current.directMcp&&current.directMcp.path!==runKey.path?exitDeadline:deadline;
    const keyRemoved=await requestDirectExit(this.directory,binding,{deadline:exitDeadline,unstartedDeadline,probeTimeoutMs:500,privateRoot});
    if(!keyRemoved)removeDirectKey(privateRoot,this.sid,runKey,{deadline});
   }
   if(current.directMcp&&current.directMcp.path!==runKey?.path)removeDirectKey(this.runtime.nativeMcpPrivateRoot,this.sid,current.directMcp,{deadline});
   await this.writeDirectClosed(current);
  },{signal:AbortSignal.timeout(2800),settleMs:2800});
 }
 async assertCurrentOpen(){if(this.openFailed)throw Object.assign(Error('MCP_UPSTREAM_UNAVAILABLE'),{code:'MCP_UPSTREAM_UNAVAILABLE'});const file=this.sid+'.json',current=await readJson(path.join(this.directory,'intents',file))??await readJson(path.join(this.directory,'intents-done',file));if(current?.activateRequest!==this.intent.activateRequest||current.directClosed)throw Object.assign(Error('DIRECT_MCP_OPEN_STALE'),{code:'DIRECT_MCP_OPEN_STALE'});}
 async bootCoordinator(){
  const child=spawn(process.execPath,[path.join(import.meta.dirname,'managed-boot.mjs'),this.directory,this.runtime.url,this.runtimeFile,directFlag],{stdio:'ignore',windowsHide:true});
  await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error('Coordinator boot failed')));});
 }
 async bookkeeping(work,isCurrent=()=>true){
  return recoveryLease(this.directory,this.sid,async()=>{
   if(!isCurrent())return;
   await this.assertCurrentOpen();
   if(isCurrent())return work();
  });
 }
 async writeIntent(intent,isCurrent=()=>true){
  if(!isCurrent())return false;
  await touchRecovery(this.directory,this.sid);
  if(!isCurrent())return false;
  this.lastTouch=Date.now();
  await atomicJson(path.join(this.directory,'intents',this.sid+'.json'),intent);
  if(isCurrent())this.intent=intent;
  return true;
 }
 async save(isCurrent=()=>true){
  if(!this.committed||this.unbound)return;
  await this.bookkeeping(()=>this.writeIntent(this.intent,isCurrent),isCurrent);
 }
 async set(id,value){
  if(this.draft){
   this.options=select(this.options,id,value);
   return {configOptions:configOptions(this.options)};
  }
  await this.syncOptionsCancellation();
  const before=this.options,next=select(before,id,value);
  const stage=async()=>{
   const b=await readJson(managedPath(this.directory,this.sid));
   const effective=b?.effectiveOptions;
   if(id==='mode'&&effective&&next.mode!==effective.mode&&nativeRunChangeBlocked(this.directory,this.sid))throw modeBlocked(effective,before);
   const nativeNotice=id==='effort'?await setThinkingOption.call({
    config:{model:before.model,thinkingOptionId:before.effort,providerOptions:{}},
    independentUltracode:false, pushEvent(){}, applyEffortToRunningQuery(){return false;},
    activeForegroundTurnId:b?.state==='running'?'pending-next-message':undefined},value):undefined;
   const intent={...this.intent,pendingOptions:next,optionsRevision:randomUUID()};
   if(this.committed&&!this.unbound)await this.writeIntent(intent);else this.intent=intent;
   this.options=next;return {b,nativeNotice};
  };
  const {b,nativeNotice}=this.committed&&!this.unbound?await this.bookkeeping(stage):await stage();
  // ACP applyConfiguredOverrides skips values already reported by load. Every
  // actual set must remain a user preference, including undoing a pending choice.
  const effective=b?.effectiveOptions??this.options,changed=Object.keys(this.options).filter(k=>this.options[k]!==before[k]);
  const labels={model:'模型',effort:'思考强度',mode:'权限模式'};
  const message=changed.map(k=>this.options[k]===effective[k]?`${labels[k]}：${this.options[k]}（已取消待生效的改动，当前 ${effective[k]}）`:`${labels[k]}：${this.options[k]}（下一条消息生效，当前 ${effective[k]}）`).join('；');
  return {configOptions:configOptions(this.options),...(b?.state==='running'&&message?{notice:message}:{}),...(nativeNotice?{_meta:{'terminal-chat/native-notice':nativeNotice}}:{})};
 }
 confirmHistoryOption(id,value){
  // Paseo reapplies the stored options while loading, including equal values.
  if(!Object.hasOwn(this.options,id)||this.options[id]!==value)throw this.historyGuard;
  return {configOptions:configOptions(this.options)};
 }
 assertHistoryEvidence(){
  const rows=nativeRunStatus({directory:this.directory,sessionId:this.sid});
  const keys=['attemptId','channel','sessionId','agentId','runId','epoch','generation','requestRef','ownerPid','httpMethod','rpcMethod','startedAt'];
  if(rows.some(row=>row.phase!=='complete')||!this.historyLoad.pending.every(original=>
   original.runId===this.historyBinding.runId&&original.epoch===this.historyBinding.epoch&&rows.some(row=>
    row.result==='mcp-complete'&&keys.every(key=>row[key]===original[key]))))throw this.historyGuard;
 }
 async promoteHistory({signal,allowHostWait,isCurrent}){
  this.assertHistoryEvidence();
  const candidate=new ManagedBridge({directory:this.directory,runtimeFile:this.runtimeFile,log:this.log,directMcp:this.directMcp});
  candidate.promoting=this;candidate.promotionSignal=signal;
  try{
   const {cwd,mcpServers}=this.historyLoad;
   await candidate.open(this.sid,cwd,true,{mcpServers,allowHostWait,isCurrent});
   await candidate.assertCurrentOpen();
   if(!isCurrent())throw this.historyGuard;
   return candidate;
  }catch(error){
   if(signal.aborted&&candidate.intent?.activateRequest){
    const file=this.sid+'.json',current=await readJson(path.join(this.directory,'intents',file))??await readJson(path.join(this.directory,'intents-done',file));
    if(current?.activateRequest===candidate.intent.activateRequest)this.historyLoad.generation=current.activateRequest;
   }
   throw error;
  }finally{delete candidate.promoting;delete candidate.promotionSignal;}
 }
 async hasPendingOptions(){const b=await readJson(managedPath(this.directory,this.sid));return !!b?.effectiveOptions&&Object.keys(this.options).some(k=>this.options[k]!==b.effectiveOptions[k]);}
 async discardBlockedMode(){
  return this.bookkeeping(async()=>{
   const b=await readJson(managedPath(this.directory,this.sid)),effective=b?.effectiveOptions;
   if(!effective||this.options.mode===effective.mode||!nativeRunChangeBlocked(this.directory,this.sid))return null;
   const current=await readJson(path.join(this.directory,'intents',this.sid+'.json'));
   if(current?.agentId!==this.intent.agentId||current?.acpSessionId!==this.sid||current.optionsRevision!==this.intent.optionsRevision||current.pendingOptions?.mode!==this.options.mode)throw Error('Option rollback identity mismatch');
   const pendingOptions={...current.pendingOptions,mode:effective.mode};
   await this.writeIntent({...current,pendingOptions,optionsRevision:randomUUID()});
   this.options=pendingOptions;
   return modeBlocked(effective,pendingOptions);
  });
 }
 async syncOptionsCancellation(isCurrent=()=>true,preloadedBinding){
  const b=preloadedBinding!==undefined?preloadedBinding:(await readJsonCached(managedPath(this.directory,this.sid))).value,cancelled=b?.optionsRestartCancelled;
  if(!isCurrent()||!cancelled||b.agentId!==this.intent?.agentId||cancelled.runId!==b.runId||cancelled.epoch!==b.epoch||cancelled.requestId===this.optionsCancellationSeen)return false;
  await this.bookkeeping(async()=>{
   const current=await readJson(path.join(this.directory,'intents',this.sid+'.json'));
   if(!isCurrent())return;
   if(current?.agentId!==this.intent.agentId||current?.acpSessionId!==this.sid)throw Error('Option rollback identity mismatch');
   if(this.intent.optionsRevision===cancelled.optionsRevision){this.options={...current.pendingOptions};this.intent={...this.intent,...current,pendingOptions:this.options};}
   this.optionsCancellationSeen=cancelled.requestId;
  },isCurrent);
  return true;
 }
 readIntentPair(sid=this.sid){return readJson(path.join(this.directory,'intents',sid+'.json')).then(v=>v??readJson(path.join(this.directory,'intents-done',sid+'.json')));}
 resetBoot(){this.booted=false;this.coordinatorVerifiedKey=null;this.coordinatorCheckedAt=0;}
 async readCachedCoordinatorLease(){
  const lockFile=path.join(this.directory,'coordinator.lock');
  for(let attempt=0;attempt<4;attempt++){
   const stat=fs.lstatSync(lockFile,{bigint:true,throwIfNoEntry:false});
   if(!stat){this.coordinatorLeaseCache=null;return {lease:null,mtimeMs:null};}
   const mtimeMs=Number(stat.mtimeNs/1_000_000n);
   if(!isOrdinaryStat(stat)){this.coordinatorLeaseCache=null;return {lease:await readCoordinatorLease(this.directory),mtimeMs};}
   if(attempt===0&&statFresh(this.coordinatorLeaseCache,stat))return {lease:structuredClone(this.coordinatorLeaseCache.lease),mtimeMs};
   const lease=await readCoordinatorLease(this.directory),after=fs.lstatSync(lockFile,{bigint:true,throwIfNoEntry:false});
   if(!lease&&!after){this.coordinatorLeaseCache=null;return {lease:null,mtimeMs:null};}
   if(isOrdinaryStat(after)&&sameStat(stat,after)){
    const {dev,ino,size,mtimeNs,ctimeNs,nlink}=after;
    this.coordinatorLeaseCache=lease?{dev,ino,size,mtimeNs,ctimeNs,nlink,cachedAtNs:nowNs(),lease:structuredClone(lease)}:null;
    return {lease,mtimeMs:Number(after.mtimeNs/1_000_000n)};
   }
   this.coordinatorLeaseCache=null;
  }
  throw Object.assign(Error('LEASE_READ_UNSTABLE'),{code:'LEASE_READ_UNSTABLE'});
 }
 async withWorkspaceTrustCapture(binding,signal,work,{confirmFrame=false}={}){
  const sid=this.sid,agentId=this.intent?.agentId,generation=this.intent?.activateRequest;
  if(binding.v!==1||!agentId||binding.agentId!==agentId||binding.acpSessionId!==sid||
     !validRegistrationId(binding.runId)||!validRegistrationId(binding.terminalId)||
     !Number.isSafeInteger(binding.epoch)||!binding.workspaceId||!binding.launchName)return null;
  const current=()=>!signal.aborted&&this.sid===sid&&this.intent?.agentId===agentId&&this.intent?.activateRequest===generation;
  const {terminalId,runId}=binding;
  const file=managedPath(this.directory,sid),registration=registrationPath(this.directory,terminalId,runId);
  const staged=stagedRegistrationPath(this.directory,runId,terminalId);
  const exit=path.join(this.directory,'launch',runId+'.exit.json');
  const bindingWaiting=async()=>{
   if(!current())return false;
   const latest=await readJson(file);
   if(latest?.v!==1||latest.state!=='starting'||!sameWorkspaceTrustBinding(latest,binding)||archived(this.directory,terminalId,runId))return false;
   if((await readJson(staged))?.record?.sessionStart||(await readJson(registration))?.sessionStart)return false;
   const currentRegistration=await readJson(registrationPath(this.directory,terminalId));
   return !(currentRegistration?.runId===runId&&currentRegistration.sessionStart)&&!await readJson(exit)&&current();
  };
  const waiting=async process=>{
   if(process?.state!=='alive'||!await bindingWaiting())return false;
   const started=await readWorkspaceTrustLaunch(this.directory,binding);
   return current()&&sameWorkspaceTrustProcess(process,started)&&processPresence(process.pid)===true;
  };
  if(!await bindingWaiting()||!await readWorkspaceTrustLaunch(this.directory,binding))return null;
  const observation=observeOwnState(agentId,this.runtime.url,()=>{});
  const {client}=observation;
  const capturePanel=async()=>{
   const frame=await client.captureTerminal(terminalId,{stripAnsi:true});
   if(frame?.error||!Array.isArray(frame?.lines))throw Error('Could not capture the workspace trust screen');
   if(frame.terminalId!==undefined&&frame.terminalId!==terminalId)return null;
   return parseWorkspaceTrustPanel(frame.lines,{cwd:binding.cwd,repository:workspaceTrustRepositoryReference(binding.cwd)});
  };
  const capture=async()=>{
   if(!current())return null;
   const live=await client.listTerminals();
   if(live?.error||!Array.isArray(live?.terminals))throw Error('Could not list terminals for workspace trust');
   if(!current()||!live.terminals.some(t=>t.id===terminalId&&t.name===binding.launchName&&t.workspaceId===(binding.terminalWorkspaceId??binding.workspaceId)))return null;
   const panel=await capturePanel();
   if(!panel||!current())return null;
   const process=await workspaceTrustProcessState(this.directory,binding,signal);
   if(process?.state!=='alive')return null;
   const checked=confirmFrame?await capturePanel():panel;
   if((confirmFrame&&!sameWorkspaceTrustPanel(panel,checked))||!await waiting(process))return null;
   return {...checked,process};
  };
  const aborted=Promise.withResolvers(),abort=()=>aborted.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted)abort();
  try{
   return await Promise.race([
    observation.ready.then(()=>current()?work(client,capture):null),
    aborted.promise,
   ]);
  }finally{signal.removeEventListener('abort',abort);await observation.close();}
 }
 captureWorkspaceTrust(binding,signal){
  return this.withWorkspaceTrustCapture(binding,AbortSignal.any([signal,AbortSignal.timeout(2500)]),(_client,capture)=>capture());
 }
 async resolveWorkspaceTrust(binding,expectedPanel,decision,signal,onSubmitted){
  if(decision!=='allow'&&decision!=='deny'||!expectedPanel?.canAutomate)return false;
  const movement=new AbortController();
  const active=AbortSignal.any([signal,AbortSignal.timeout(6000),movement.signal]);
  let timer;
  try{
   return await withTerminalLease(this.directory,binding.terminalId,()=>this.withWorkspaceTrustCapture(binding,active,async(client,capture)=>{
    const matching=panel=>panel?.canAutomate&&sameCapturedWorkspaceTrustPanel(expectedPanel,panel);
    let live=await capture();
    if(!matching(live))return false;
    const targetIndex=decision==='allow'?live.allowIndex:live.denyIndex;
    const sendInput=data=>{
     active.throwIfAborted();
     if(client.isConnected===false)throw Error('Terminal connection closed');
     return client.sendTerminalInput(binding.terminalId,{type:'input',data});
    };
    if(live.focusedIndex!==targetIndex){
     timer=setTimeout(()=>movement.abort(Error('Workspace trust cursor did not move')),2000);
     await sendInput(live.focusedIndex<targetIndex?'\x1b[B':'\x1b[A');
     do{
      live=await capture();
      if(!matching(live))return false;
      if(live.focusedIndex===targetIndex)break;
      await pauseControl(100,active);
     }while(!active.aborted);
    }
    const option=live.options[targetIndex];
    if(live.focusedIndex!==targetIndex||option?.kind!==decision||
       !(option.marker==='❯'||live.variant==='legacy'&&option.marker==='>'))return false;
    await sendInput('\r');
    onSubmitted?.();
    return true;
   },{confirmFrame:true}),{signal:active});
  }finally{clearTimeout(timer);}
 }
 async binding({forPrompt=false,isCurrent=()=>true}={}){
  if(forPrompt&&legacyOperationBlocks(this.directory,this.sid))throw Object.assign(Error('TYPE'),{code:'TYPE'});
  if(!isCurrent()||this.unbound||!this.intent?.agentId)return null;
  const generation=this.intent.activateRequest,sid=this.sid,waiter={isCurrent};
  const sameOpen=()=>this.sid===sid&&this.intent?.activateRequest===generation;
  let work=this.bindingWork;
  if(work?.generation!==generation||work?.sid!==sid)work=null;
  if(!work){
   work={sid,generation,forPrompt,waiters:new Set([waiter])};
   this.bindingWork=work;
   const needed=()=>this.bindingWork===work&&sameOpen()&&[...work.waiters].some(caller=>caller.isCurrent());
   work.promise=this.readBinding({forPrompt,isCurrent:needed}).finally(()=>{
    if(this.bindingWork===work)this.bindingWork=null;
   });
  }else work.waiters.add(waiter);
  try{
   if(forPrompt&&!work.forPrompt)await this.bookkeeping(()=>{},()=>sameOpen()&&isCurrent());
   const binding=await work.promise;
   return sameOpen()&&isCurrent()?binding:null;
  }finally{work.waiters.delete(waiter);}
 }
 async readBinding({forPrompt,isCurrent}){
  if(!isCurrent()||this.unbound||!this.intent?.agentId)return null;
  const bindingFile=managedPath(this.directory,this.sid),stopFile=stopHandoffPath(this.directory,this.sid);
  const initialBinding=(await readJsonCached(bindingFile)).value;
  if(!isCurrent())return null;
  const cancelledSynced=await this.syncOptionsCancellation(isCurrent,initialBinding);
  if(!isCurrent())return null;
  const currentBinding=cancelledSynced?(await readJsonCached(bindingFile)).value:initialBinding;
  if(!isCurrent())return null;
  const handoff=resolveStopHandoff((await readJsonCached(stopFile)).value,currentBinding);
  if(!isCurrent())return null;
  const renew=!handoff&&Date.now()-(this.lastTouch??0)>10000;
  if(renew||forPrompt){
   await this.bookkeeping(async()=>{if(renew){await touchRecovery(this.directory,this.sid);if(isCurrent())this.lastTouch=Date.now();}},isCurrent);
   if(!isCurrent())return null;
  }
  if(this.booted){
   try{
    const {lease,mtimeMs}=await this.readCachedCoordinatorLease();
    if(!isCurrent())return null;
    if(!lease||processPresence(lease.pid)===false)this.resetBoot();
    else if(processPresence(lease.pid)===true){
     const key=`${lease.pid}:${lease.token??''}:${lease.processCreated??lease.createdAt??''}`,now=Date.now();
     if(this.coordinatorVerifiedKey!==key||(mtimeMs===null||now-mtimeMs>=15000)&&now-(this.coordinatorCheckedAt??0)>=15000){
      const alive=await confirmOwnerProcessAlive(lease,this.log);
      if(!isCurrent())return null;
      if(!alive)this.resetBoot();else{this.coordinatorVerifiedKey=key;this.coordinatorCheckedAt=Date.now();}
     }
    }
   }catch(error){if(!isCurrent())return null;this.coordinatorLeaseCache=null;this.log('coordinator-lease-unavailable',{code:error.code??'LEASE_UNREADABLE'});}
  }
  if(!this.booted){
   const c=new DaemonClient({url:this.runtime.url,clientId:'managed-start-check',clientType:'cli',reconnect:{enabled:false}});
   try{
    await c.connect();
    if(!isCurrent())return null;
    const response=await c.fetchAgent({agentId:this.intent.agentId});
    if(!isCurrent())return null;
    if(terminalSessionId(response?.agent?.persistence)===this.sid){
     this.committed=true;
     if(!handoff){await this.save(isCurrent);if(!isCurrent())return null;}
     await this.bootCoordinator();
     if(!isCurrent())return null;
     this.booted=true;
    }
   }finally{await c.close();}
   if(!isCurrent())return null;
  }
  const b=(await readJsonCached(bindingFile)).value;
  if(!isCurrent())return null;
  if(!handoff&&b&&b.state!=='recovery-missing'&&(!this.intent.recoveryRequired||this.intent.restartRequest)&&(!this.intent.restartRequest||b.lastRestartRequest===this.intent.restartRequest&&b.state==='running')){
   this.intent.recoveryRequired=true;
   delete this.intent.restartRequest;
   await this.save(isCurrent);
   if(!isCurrent())return null;
  }
  const finalBinding=(await readJsonCached(bindingFile)).value;
  if(!isCurrent())return null;
  const stopped=resolveStopHandoff((await readJsonCached(stopFile)).value,finalBinding)??finalBinding;
  return isCurrent()?stopped:null;
 }
 async requestResume({restart=false,explicit=false,requestId=randomUUID(),signal,onMcpWait}={}){
  await recoveryLease(this.directory,this.sid,async()=>{
   await this.assertCurrentOpen();
   const file=path.join(this.directory,'intents',this.sid+'.json'),current=await readJson(file),b=await readJson(managedPath(this.directory,this.sid));
   this.intent={...this.intent,...current,pendingOptions:this.options};for(const k of ['recoveryPromptRunId','restartFromRunId','restartPromptId','awaitingPrompt'])delete this.intent[k];
   this.intent.resumeRequest=requestId;
   if(restart){this.unbound=false;this.committed=true;this.promptRestartRequest=requestId;Object.assign(this.intent,{restartRequest:requestId,restartExplicit:explicit,restartReason:explicit?'explicit':'options',restartTarget:b?{agentId:b.agentId,acpSessionId:b.acpSessionId,runId:b.runId,epoch:b.epoch,terminalId:b.terminalId,provider:'terminal-claude',resumeSourceRunId:b.recoveryStart?.sourceRunId??b.runId,resumeSessionId:b.freshSession?null:b.claudeSessionId??null}:undefined});}
   await touchRecovery(this.directory,this.sid);this.lastTouch=Date.now();await atomicJson(file,this.intent);
  },{signal,...(restart?{settleMs:MCP_STOP_WAIT_LIMIT_MS,onMcpWait}:{})});return requestId;
 }
 restartReady(b,requestId,fromRunId){
  if(b?.state==='running'&&b.optionsRestartCancelled?.requestId===requestId&&b.optionsRestartCancelled.runId===b.runId)throw Object.assign(Error(b.notice?.text??'有后台任务，本次未切换选项'),{code:'OPTIONS_RESTART_CANCELLED'});
  const receipt=b?.recoveryRestart;
  if(b?.terminalId&&(receipt?.requestId===requestId||b.state==='running'&&b.lastRestartRequest===requestId)&&archived(this.directory,b.terminalId,b.runId))throw Error('Recovery startup interrupted by stop');
  if(receipt?.requestId===requestId&&receipt.status==='failed')throw Error(receipt.error??'Recovery startup failed');
  if([b?.lastRestartRequest,b?.lastVisibleRestartRequest].includes(requestId)&&['start-failed','start-uncertain','close-timeout'].includes(b?.state))throw Error(b.error??'Recovery startup is uncertain');
  return b?.state==='running'&&b.lastRestartRequest===requestId&&(b.runId!==fromRunId||receipt?.requestId===requestId&&receipt.status==='ready'&&receipt.runId===b.runId&&receipt.epoch===b.epoch);
 }
 async finishPrompt(){
  const requestId=this.promptRestartRequest;this.promptRestartRequest=undefined;delete this.intent.restartTarget;if(!requestId)return;
  await this.bookkeeping(async()=>{const file=path.join(this.directory,'intents',this.sid+'.json'),current=await readJson(file),binding=managedPath(this.directory,this.sid),b=await readJson(binding);if(current?.resumeRequest===requestId){delete current.restartTarget;await atomicJson(file,current);}if(b?.recoveryRestart?.requestId===requestId){delete b.recoveryRestart;await atomicJson(binding,b);}});
 }
 async acknowledgeNotice(id,isCurrent=()=>true){if(!isCurrent())return;this.intent.noticeAck=id;await this.save(isCurrent);}

}
export {notice};
