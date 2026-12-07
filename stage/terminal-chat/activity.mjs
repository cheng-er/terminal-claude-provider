import {randomUUID} from 'node:crypto';
import {localCommand,localStdout} from './local-command.mjs';
import {isTranscriptSummary} from './pasted-content.mjs';
import {taskNotification} from './task-notifications.mjs';
import {echoNeedle,pasteEchoSeen} from './prompt-text.mjs';
import {inputBoxArea} from './delivery.mjs';
import {noticeUpdate} from './server/notice-transformer.mjs';
import {capCollection} from './registration.mjs';
const IDLE_NOTICES={
 withdrawn:'已停止：Claude 还没开始回答，这条消息已撤回。',
 empty:'已停止：终端里的 Claude 当前没有在工作，本轮已结束。',
 'other-draft':'已停止：终端里的 Claude 当前没有在工作，本轮已结束。输入框里有别的内容，没有清除。',
};
const CLEAR_LIMIT_NOTICE='输入框里还留着这条消息，下一条消息发送前会被拦住，请在终端里手动清掉。';
const PENDING_STATES=new Set(['queued','writing','verifying']);
const FAIL_STATES=new Set(['expired','unverified','cancelled']);
const EXIT_META={
 user_closed:['info','终端已按操作关闭。下次可重新打开对话。'],
 process_exited:['error','Claude 进程已退出，结果可能不完整。请核对记录后再继续。'],
 worker_lost:['error','Paseo 终端宿主连接中断，结果待确认。请重开对话并核对记录。'],
};
export class Activity{
 constructor({queue,result,fail,emit,log=()=>{},now=Date.now,pause=ms=>new Promise(r=>setTimeout(r,ms)),windowMs=600,maxMs=21600000,pollMs=1000,fallbackMs=30000,formal=false,lifecycle=()=>{},stopTimeoutMs=10000}){Object.assign(this,{queue,result,fail,emit,log,now,pause,windowMs,maxMs,pollMs,fallbackMs,formal,lifecycle,stopTimeoutMs});this.active=null;this.external=null;this.closed=false;this.pendingIds=new Set();this.transferred=new Set();this.clearController=null;this.clearing=false;this.stopTarget=null;}
 submissionEpoch=0;
 recordScopes=new Map();
 project(work){try{work();}catch(error){this.log('activity-projection-error',{error:String(error)});}}
 pending(id){return this.pendingIds.has(id)||this.recoveredIds?.has(id);}
 trackRecoveredDelivery(){
  this.recoveredIds=new Set(this.queue.state.entries.filter(e=>['queued','writing','verifying'].includes(e.state)).map(e=>e.id));
 }
 transferredId(id){return this.transferred.has(id);}
 releasedId(id){return !!this.released?.entries.includes(id);}
 open(id,entries,turnId){
  if(this.released){const released=this.released;this.released=null;this.project(()=>this.queue.closeCards?.(released.entries));}
  clearTimeout(this.cancelTimer);this.cancelTimer=null;
  const stopping=this.stopConfirmation;
  if(stopping&&stopping.target===(this.active??this.external))stopping.resolve();
  if(this.active)this.project(()=>this.finish('cancelled','前台轮次已被替换'));
  this.endExternal('前台对话接续');
  const transfer=[...this.pendingIds];this.pendingIds.clear();
  if(!this.clearing)this.queue.resumeQueue?.();
  let all=entries??[];
  if(transfer.length){const ids=new Set([...transfer,...all.map(e=>e.id)]);all=this.queue.state.entries.filter(e=>ids.has(e.id));}
  this.active={id,turnId:turnId??String(id),entries:all.map(e=>e.id),start:this.now(),busySeen:false,idleSince:null,lastRecordAt:this.now()};
  if(transfer.length){
   const owner=(entries??[]).at(-1)?.id;
   this.transferred=new Set(transfer);
   try{this.project(()=>this.queue.transfer?.(transfer,owner));}finally{this.transferred.clear();}
  }
  for(const e of all)this.project(()=>this.queue.card?.(e));
  this.kick();this.checkDelivery();
 }
 canSteer(expectedTurnId){return !this.closed&&!this.finishing&&!this.cancelling&&!this.cancelTimer&&!this.stopOperation&&!this.stopConfirmation&&!this.clearing&&!!this.active&&typeof expectedTurnId==='string'&&expectedTurnId.length>0&&this.active.turnId===expectedTurnId;}
 append(entries){
  if(!this.active)return false;
  const added=[];
  for(const e of entries??[])if(!this.active.entries.includes(e.id)){this.active.entries.push(e.id);added.push(e);}
  this.active.idleSince=null;this.active.noPromptSince=null;this.active.lastRecordAt=this.now();
  for(const e of added)this.project(()=>this.queue.card?.(e));
  this.kick();this.checkDelivery();
  return true;
 }
 finish(stopReason='end_turn',reason='',{resume=true}={}){const a=this.active;if(!a||this.finishing)return;this.finishing=true;try{this.project(()=>this.queue.closeCards?.(a.entries));this.active=null;this.pendingIds.clear();this.transferred.clear();if(resume&&!this.clearing)this.queue.resumeQueue?.();if(reason)this.emit(noticeUpdate('info',reason));this.result(a.id,stopReason);this.log('foreground-finished',{id:a.id,stopReason,reason});}finally{this.finishing=false;}}
 checkDelivery(){
  for(const id of this.recoveredIds??[]){
   const entry=this.queue.findEntry(id);
   if(entry&&['queued','writing','verifying'].includes(entry.state))continue;
   this.recoveredIds.delete(id);
   if(entry?.state==='unverified')this.emit(noticeUpdate('warning','重连前的消息结果待确认。请核对记录后再决定是否重发。'));
   else if(entry&&entry.state!=='delivered')this.emit(noticeUpdate('warning','重连前的排队消息未送出。请检查终端后重发。'));
  }
  const released=this.released,settled=released&&this.queue.state.entries.filter(e=>released.entries.includes(e.id));
  if(settled?.length&&(settled.every(e=>['expired','unverified','cancelled'].includes(e.state))||
     released.pendingTerminalHook&&settled.some(e=>e.state==='delivered'))){
   this.released=null;
   this.queue.closeCards?.(released.entries);
  }
  if(!this.active||this.cancelling)return;
  const entries=this.active.entries.map(id=>this.queue.findEntry?.(id)??this.queue.state.entries.find(e=>e.id===id)).filter(Boolean);
  const pending=entries.some(e=>['queued','writing','verifying'].includes(e.state));
  if(this.active.pendingTerminalHook&&!pending){
   const {event,scope,at}=this.active.pendingTerminalHook;
   const deliveredAfter=entries.some(e=>e.state==='delivered'&&Number.isFinite(e.finishedAt)&&e.finishedAt>at&&((Number.isFinite(e.attemptAt)&&e.attemptAt>at)||e.claudeQueuedAt!==undefined));
   this.active.pendingTerminalHook=null;
   if(!deliveredAfter&&entries.some(e=>e.state==='delivered')){this.hook(event,scope);return;}
  }
  if(entries.length&&entries.every(e=>['expired','unverified','cancelled'].includes(e.state))){
   const mayHaveWritten=entries.some(e=>e.state==='unverified'||e.startOffset!==undefined||e.attemptAt!==undefined);
   this.failActive('DeliveryUnconfirmed',mayHaveWritten?'消息结果待确认。请核对对话和终端后再决定是否重发。':'消息未送出。请检查终端后重发。');
  }
 }
 release(id){const a=this.active;if(a?.id!==id)return false;this.active=null;this.released=a;a.releasedAtEpoch=this.submissionEpoch;this.result(id,'cancelled');this.log('foreground-finished',{id,stopReason:'cancelled',reason:'transport-closed'});return true;}
 failActive(type,message,level='error'){const a=this.active;if(!a)return;this.active=null;this.queue.closeCards?.(a.entries);this.emit(noticeUpdate(level,message,type));this.fail?.(a.id,{type,message});}
 terminalEnded(exit){
  if(this.exitReported)return;
  this.exitReported=true;
  const kind=exit?.kind??'worker_lost',[level,message]=EXIT_META[kind]??EXIT_META.worker_lost;
  this.log('terminal-ended',exit??{kind});
  if(this.active)this.failActive(kind,message,level);else this.emit(noticeUpdate(level,message,kind));
  this.endExternal('终端已结束');
 }
 async cancel(){
  if(this.formal)return this.confirmedCancel();
  if(this.closed||this.cancelTimer||this.cancelling)return;
  this.cancelling=true;
  try{
  const a=this.active;
  if(a){
   if(this.queue.pauseQueue)await this.queue.pauseQueue();
   if(this.closed||this.active!==a)return;
   const pending=a.entries.filter(id=>this.queue.state?.entries?.some(e=>e.id===id&&e.state==='queued'));
   this.queue.freezeWritten?.(a.entries);
   this.pendingIds=new Set(pending);
   this.queue.freezeQueued?.(pending);
   this.active=null;
   this.result(a.id,'cancelled');
   this.log('foreground-finished',{id:a.id,stopReason:'cancelled',reason:'session/cancel'});
  }
  clearTimeout(this.cancelTimer);
  const at=this.now();this.log('cancel-window-start',{at,windowMs:this.windowMs});
  this.cancelTimer=setTimeout(async()=>{
   this.cancelTimer=null;
   const ids=[...this.pendingIds];this.pendingIds.clear();
   if(ids.length){
    const stopped=this.queue.stopPending?.(ids)??{count:0,previews:[]};
    this.queue.resumeQueue?.();
    if(stopped.count)this.emit(noticeUpdate('info',`已取消 ${stopped.count} 条尚未送出的消息。需要时可重新发送。`));
   }else this.queue.resumeQueue?.();
   if(this.closed||this.active)return;
   try{const frame=await this.queue.inspect();if(this.closed||this.active)return;const sent=await this.queue.escape(frame);this.log('cancel-window-result',{at,sent,reason:frame.reason});if(!sent)this.emit(noticeUpdate('warning','当前无法确认可以安全停止。请检查终端或稍后再试。'));}catch(e){this.log('stop-error',{error:String(e)});}
  },this.windowMs);
  }finally{this.cancelling=false;}
 }
 turnEntries(turn){return (turn?.entries??[]).map(id=>this.queue.findEntry?.(id)??this.queue.state?.entries?.find(e=>e.id===id)).filter(Boolean);}
 queuedIds(turn){return (turn?.entries??[]).filter(id=>this.queue.state?.entries?.some(e=>e.id===id&&e.state==='queued'));}
 hasWrittenEntry(turn){return this.turnEntries(turn).some(e=>e.state!=='queued'&&e.state!=='cancelled');}
 hasSubmittedEntry(turn){return this.turnEntries(turn).some(e=>['verifying','delivered','unverified'].includes(e.state));}
 confirmedCancel(){
  const target=this.active??this.external;
  if(this.stopOperation&&this.stopEpoch===this.submissionEpoch&&(this.stopTarget===target||(!target&&this.clearing)))return this.stopOperation;
  if(this.clearing&&this.active&&!this.hasWrittenEntry(this.active)){
   this.queue.stopPending?.(this.queuedIds(this.active));
   this.finish('cancelled','',{resume:false});
   return Promise.resolve();
  }
  const op=this.performConfirmedCancel(target).finally(()=>{if(this.stopOperation===op){this.stopOperation=null;this.stopTarget=null;}});
  this.stopOperation=op;this.stopTarget=target;this.stopEpoch=this.submissionEpoch;
  return op;
 }
 isIdleFrame(frame){return frame?.box===true&&frame?.busy===false&&(frame?.reason==='ready'||frame?.reason==='draft');}
 matchesTurnEntry(a,lines){
  const box=inputBoxArea(lines);
  if(!box.length)return null;
  for(const entry of this.turnEntries(a)){
   if(typeof entry.body!=='string'||['queued','cancelled','expired'].includes(entry.state))continue;
   const seen=pasteEchoSeen(box,echoNeedle(entry.body));
   if(seen)return seen;
  }
  return null;
 }
 classifyIdleFrame(a,frame){
  if(!this.isIdleFrame(frame))return null;
  return frame.reason==='draft'?(this.matchesTurnEntry(a,frame.lines)?'withdrawn':'other-draft'):'empty';
 }
 settleIdleTurn(a,kind){
  if((this.active??this.external)!==a)return false;
  const notice=IDLE_NOTICES[kind]??IDLE_NOTICES.empty;
  if(this.active===a){this.finish('cancelled',notice,{resume:false});return true;}
  if(this.external===a){this.endExternal('已中断');this.emit(noticeUpdate('info',notice));return true;}
  return false;
 }
 async performConfirmedCancel(expectedTarget){
  let cancelWithdrawDeadline=this.now()+2000;
  if(this.stopConfirmation?.epoch===this.submissionEpoch&&(!expectedTarget||this.stopConfirmation.target===expectedTarget))return this.stopConfirmation.promise;
  const a=expectedTarget,epoch=this.submissionEpoch;
  if(this.closed||!a)return;
  const ownsPause=!this.queue.paused||this.stopPauseOwner;
  const pauseOwner=Symbol();
  if(ownsPause)this.stopPauseOwner=pauseOwner;
  let resolve,reject,confirmed=false,expired=false,ownsClearing=false,clearTarget=null;
  const deadline=performance.now()+this.stopTimeoutMs;
  const promise=new Promise((ok,fail)=>{resolve=()=>{
   if(this.submissionEpoch!==epoch){fail(Error('Terminal submission changed'));return;}
   confirmed=true;ok();
  };reject=fail;});
  const controller=new AbortController();
  const timer=setTimeout(()=>{expired=true;const error=Object.assign(Error('Terminal stop was not confirmed'),{code:'STOP_UNCONFIRMED'});controller.abort(error);reject(error);},this.stopTimeoutMs);
  void promise.catch(()=>{});
  const conf={target:a,epoch,promise,resolve,reject,timer};
  this.stopConfirmation=conf;
  const isAlive=()=>!confirmed&&!this.closed&&(this.active??this.external)===a&&this.submissionEpoch===epoch;
  const clearConf=()=>{clearTimeout(timer);if(this.stopConfirmation===conf)this.stopConfirmation=null;};
  const raceStop=task=>Promise.race([task,promise.then(()=>null)]);
  const checkStopped=()=>{
   if(!confirmed&&(expired||performance.now()>=deadline||!isAlive()))throw Error('Terminal stop target expired or changed');
   return confirmed;
  };
  const waitChecked=async ms=>{if(ms<=0)return false;await raceStop(this.pause(ms));return checkStopped();};
  let firstBound;
  const sameInput=frame=>{
   if(!frame?.box)return true;
   firstBound??=frame;
   return frame.sessionId===firstBound.sessionId&&frame.transcriptPath===firstBound.transcriptPath&&
    this.queue.controlInputCurrent?.(firstBound,frame)!==false;
  };
  const trySettleIdle=(frame,kind)=>{
   if(!kind)return false;
   if(kind==='withdrawn'){ownsClearing=true;this.clearing=true;}
   if(this.settleIdleTurn(a,kind)){if(kind==='withdrawn')clearTarget=frame;clearConf();resolve();return true;}
   if(ownsClearing){ownsClearing=false;this.clearing=false;}
   return false;
  };
  try{
   await raceStop(this.queue.pauseQueue?.());
   if(checkStopped())return;
   this.queue.stopPending?.(this.queuedIds(a));
   this.queue.freezeWritten?.(a.entries??[]);
   if(this.active&&!this.hasWrittenEntry(a)){this.finish('cancelled','',{resume:false});resolve();}
   else{
    const submitted=this.turnEntries(a).findLast(e=>e.sessionId&&e.transcriptPath);
    let frame,idleCount=0,idleResolved=null,firstIdleStart=null,firstIdleEnd=null;
    for(let attempt=0;attempt<5||(idleCount===1&&attempt<6);attempt++){
     const sampleStart=this.now();
     frame=await raceStop(this.queue.inspect({signal:controller.signal}));
     const sampleEnd=this.now();
     if(checkStopped())break;
     if(!sameInput(frame)||submitted&&frame?.box&&(
        frame.sessionId!==undefined&&frame.sessionId!==submitted.sessionId||
        frame.transcriptPath!==undefined&&frame.transcriptPath!==submitted.transcriptPath))throw Error('Terminal submission binding changed');
     if(this.isIdleFrame(frame)){
      if(sampleEnd>cancelWithdrawDeadline){idleCount=0;break;}
      if(idleCount===1&&firstIdleStart!==null&&sampleStart-firstIdleStart>=50&&sampleStart-firstIdleStart<=100&&sampleEnd-firstIdleEnd>=50&&sampleEnd-firstIdleEnd<=100){
       idleCount=2;idleResolved=frame;break;
      }
      idleCount=1;firstIdleStart=sampleStart;firstIdleEnd=sampleEnd;
     }else{
      idleCount=0;firstIdleStart=null;firstIdleEnd=null;
      if(frame?.busy&&frame.box&&!['menu','ended'].includes(frame.reason)){
       const remaining=this.queue.escapeCooldownRemainingMs?.()??0;
       if(remaining>0){
        if(await waitChecked(Math.ceil(remaining))){resolve();break;}
        cancelWithdrawDeadline+=this.now()-sampleEnd;attempt=-1;continue;
       }
      }
      if(frame?.busy||['menu','ended'].includes(frame?.reason))break;
     }
     if(!(attempt+1<5||(idleCount===1&&attempt+1<6)))break;
     if(idleCount===1){
      const wait=firstIdleStart+60-this.now();
      if(wait>0&&(await waitChecked(wait)||await waitChecked(Math.ceil(firstIdleStart+50-this.now()))))break;
     }else if(await waitChecked(sampleStart+50-this.now()))break;
    }
    if(idleResolved&&isAlive()){
     trySettleIdle(idleResolved,this.classifyIdleFrame(a,idleResolved));
    }else if(isAlive()){
     const escaped=await Promise.race([
      this.queue.escape(frame,{signal:controller.signal,isCurrent:()=>isAlive()&&!controller.signal.aborted&&performance.now()<deadline}),
      promise.then(()=>true),
     ]);
     if(!escaped)throw Error('Terminal rejected Escape, stop unconfirmed');
     if(!expired&&isAlive()){
      const escAt=this.now(),withdrawDeadline=Math.min(escAt+1500,cancelWithdrawDeadline);
      if(withdrawDeadline>escAt){
       let idleKind=null,idleFrames=0,firstSampleStart=null,firstSampleEnd=null,withdrawExpired=false,withdrawTimer=null,nextSampleAt=escAt+100;
       const resetIdle=()=>{idleKind=null;idleFrames=0;firstSampleStart=null;firstSampleEnd=null;};
       const withdrawTimeout=new Promise(done=>{withdrawTimer=setTimeout(()=>{withdrawExpired=true;done(null);},Math.max(0,withdrawDeadline-this.now()));});
       const raceWithdraw=task=>Promise.race([task,promise.then(()=>null),withdrawTimeout]);
       try{
        while(!expired&&!withdrawExpired&&isAlive()&&this.now()<withdrawDeadline){
         const wait=Math.min(nextSampleAt,withdrawDeadline)-this.now();
         if(wait>0){await raceWithdraw(this.pause(wait));if(expired||withdrawExpired||!isAlive()||this.now()>withdrawDeadline)break;}
         const sampleStart=this.now();nextSampleAt=sampleStart+80;
         let postFrame;
         try{postFrame=await raceWithdraw(this.queue.inspect());}
         catch(err){if(expired)throw err;this.log('withdraw-inspect-error',{error:String(err)});resetIdle();continue;}
         const sampleEnd=this.now();
         if(expired||withdrawExpired||!isAlive()||sampleEnd>withdrawDeadline||postFrame?.reason==='ended')break;
         if(!sameInput(postFrame))throw Error('Terminal stop binding changed');
         const kind=this.classifyIdleFrame(a,postFrame);
         if(kind){
          if(kind===idleKind&&firstSampleStart!==null&&sampleStart-firstSampleStart<=100&&sampleEnd-firstSampleEnd<=100)idleFrames++;
          else{idleKind=kind;idleFrames=1;firstSampleStart=sampleStart;firstSampleEnd=sampleEnd;}
          if(idleFrames>=2){trySettleIdle(postFrame,kind);break;}
         }else resetIdle();
        }
       }finally{clearTimeout(withdrawTimer);}
      }
     }
    }
   }
   await promise;
   if(clearTarget&&this.queue.clearDraft){
    clearConf();
    const clearController=new AbortController();this.clearController=clearController;
    if(this.closed)clearController.abort(Error('Activity closed'));
    try{
     const cleared=await this.queue.clearDraft(clearTarget,{signal:clearController.signal,isCurrent:()=>!this.closed&&!clearController.signal.aborted&&this.submissionEpoch===epoch&&sameInput(clearTarget)});
     if(cleared?.hitLimit)this.emit(noticeUpdate('warning',CLEAR_LIMIT_NOTICE));
    }catch(err){this.log('withdraw-clear-error',{error:String(err)});}
    finally{clearController.abort(Error('Clear operation ended'));if(this.clearController===clearController)this.clearController=null;}
   }
  }catch(error){error.code='STOP_UNCONFIRMED';throw error;}finally{
   if(ownsClearing)this.clearing=false;
   controller.abort(Error('Stop operation ended'));clearConf();
   if(this.stopPauseOwner===pauseOwner){
    this.stopPauseOwner=null;
    if(!this.clearing)this.queue.resumeQueue?.();
   }
  }
 }
 startExternal(value){this.external=value;this.lifecycle({turnId:value.id,state:'started'});}
 submissionFor(target){
  if(!target?.entries)return target?.submission;
  const entry=this.queue.state.entries.findLast(e=>target.entries.includes(e.id)&&e.state==='delivered');
  if(entry&&target.receiptEntry!==entry){
   target.receiptEntry=entry;
   if(target.submission?.hook&&!target.submission.entry)target.submission.entry=entry;
   else target.submission={entry,previous:!!target.submission};
  }
  return target.submission;
 }
 terminalHookScope(){
  const target=this.active??this.external,submission=this.submissionFor(target);
  return {epoch:this.submissionEpoch,target,submission,turnId:target?.hookTurnId,released:this.released};
 }
 hook(event,scope){
  const name=event.hook_event_name;
  if(event.agent_id||event.agent_type)return;
  if(name==='UserPromptSubmit'){
   const current=this.active??this.external;
   this.submissionEpoch++;
   if(current){
    const previous=this.submissionFor(current);
    const following=current.entries&&previous?.entry&&current.entries.indexOf(previous.entry.id)<current.entries.length-1;
    current.previousHookTurnId=current.hookTurnId;
    current.hookTurnId=event.turn_id;
    current.submission=previous?.entry&&!previous.hook&&!following?previous:{previous:!!previous};
    current.submission.hook=event;
   }else this.startExternal({id:'work-'+(event.turn_id??randomUUID()),hookTurnId:event.turn_id,submission:{hook:event},start:this.now(),last:0,busySeen:false,lastRecordAt:this.now()});
   if(this.active)this.active.pendingTerminalHook=null;
   this.kick();
   return;
  }
  if(name!=='Stop'&&name!=='StopFailure')return;
  scope??=this.terminalHookScope();
  const released=this.released;
  if(released&&(released===scope.released||released===scope.target&&released.releasedAtEpoch===scope.epoch)&&
     (!event.turn_id||!released.hookTurnId||event.turn_id===released.hookTurnId)){
   if(this.queue.state.entries.some(e=>released.entries.includes(e.id)&&e.state==='delivered')){
    this.released=null;
    this.queue.closeCards?.(released.entries);
   }else if(this.formal)released.pendingTerminalHook=event;
   if(this.stopConfirmation?.target===released)this.stopConfirmation.resolve();
  }
  const current=this.active??this.external;
  const sameTarget=scope.target===current||!scope.target&&!this.active&&current?.autonomous;
  const submission=this.submissionFor(current);
  if(scope.epoch!==this.submissionEpoch||!sameTarget||
     submission!==scope.submission&&(scope.submission||submission?.previous)||
     event.turn_id&&(scope.turnId?event.turn_id!==scope.turnId:event.turn_id===current?.previousHookTurnId))return;
  if(this.formal&&this.active&&!this.active.hookTurnId&&!this.hasSubmittedEntry(this.active))return;
  const activeEntries=this.active?this.queue.state.entries.filter(entry=>this.active.entries.includes(entry.id)):[];
  const activePending=activeEntries.some(entry=>['queued','writing','verifying'].includes(entry.state));
  const confirmation=this.stopConfirmation,stoppingActive=confirmation?.target===this.active;
  const delivered=activeEntries.some(entry=>entry.state==='delivered');
  if(this.active&&(!stoppingActive&&activePending||this.formal&&!delivered)){
   this.active.pendingTerminalHook={event,scope,at:this.now()};
   return;
  }
  if(this.active&&delivered){
   if(name==='StopFailure')this.failActive('StopFailure','Claude 本轮出错。消息已送达，请查看终端后再继续。');
   else this.finish('end_turn');
  }
  this.endExternal(name==='StopFailure'?'出错':'完成');
  if(confirmation&&confirmation.target===current)confirmation.resolve();
 }
 recordText(content){return typeof content==='string'?content:Array.isArray(content)?content.filter(b=>b?.type==='text').map(b=>b.text??'').join(''):'';}
 record(r,{replay=false}={}){if(isTranscriptSummary(r)||r.type==='queue-operation'||r.isSidechain||r.agent_id||r.agent_type)return;const at=this.now();this.lastRecordAt=at;if(this.active)this.active.lastRecordAt=at;if(this.external)this.external.lastRecordAt=at;
  if(replay&&this.formal){this.replayRecord(r);return;}
  // A delivered task notification is evidence of a real autonomous wake-up.
  // ACP has no unsolicited turn-start: show work through the existing external
  // activity card, without manufacturing a prompt or changing foreground RPCs.
  if(!replay&&r.type==='user'&&r.origin?.kind==='task-notification'&&taskNotification(r)&&!this.active&&!this.external){this.startExternal({id:'autonomous-'+(r.uuid??randomUUID()),start:at,last:0,busySeen:false,lastRecordAt:at,autonomous:true});this.externalCard();this.kick();}
  if(this.external?.autonomous&&r.type==='assistant'&&r.message?.stop_reason==='end_turn')this.endExternal('完成');
  const command=localCommand(r),entryId=this.queue.state.recordMap?.[r.uuid];if(command&&this.active?.entries.includes(entryId))this.active.localCommand={entryId,sessionId:r.sessionId};
  if(localStdout(r)!==null&&this.active?.localCommand?.sessionId===r.sessionId&&this.queue.state.entries.some(e=>e.id===this.active.localCommand.entryId&&e.state==='delivered'))this.finish('end_turn');
  const current=this.active??this.external,submission=this.submissionFor(current);
  const parent=this.recordScopes.get(r.parentUuid)??this.recordScopes.get(r.logicalParentUuid);
  const interrupt=r.type==='user'&&/^\[Request interrupted/.test(this.recordText(r.message?.content??r.content));
  const ownReceipt=submission?.entry?.recordId&&submission.entry.recordId===r.uuid;
  const externalPrompt=this.external&&submission&&!submission.promptSeen&&r.type==='user'&&!r.isMeta&&
   !interrupt&&this.recordText(r.message?.content??r.content).trim();
  if(ownReceipt||externalPrompt){submission.receiptAt=Date.parse(r.timestamp??'');submission.promptSeen=true;}
  if(r.uuid&&submission&&!interrupt){
   this.recordScopes.set(r.uuid,ownReceipt||externalPrompt?submission:parent??submission);
   capCollection(this.recordScopes,2000);
  }
  if(!interrupt||!current)return;
  if(this.formal&&this.active&&!this.active.hookTurnId&&!this.hasSubmittedEntry(this.active))return;
  const turnId=r.turn_id??r.turnId,atRecord=Date.parse(r.timestamp??'');
  const boundary=Number.isFinite(submission?.receiptAt)?submission.receiptAt:submission?.hook?.receivedAt??submission?.entry?.attemptAt;
  if(turnId&&(current.hookTurnId?turnId!==current.hookTurnId:turnId===current.previousHookTurnId)||parent&&parent!==submission)return;
  const bound=parent===submission&&!!parent||turnId&&turnId===current.hookTurnId&&!!submission?.hook;
  if(!bound&&Number.isFinite(atRecord)&&Number.isFinite(boundary)&&atRecord<boundary)return;
  if(!bound&&submission?.previous&&!(Number.isFinite(atRecord)&&Number.isFinite(boundary)))return;
  this.finish(this.formal?'cancelled':'end_turn','终端本轮已中断');this.endExternal('已中断');
  if(this.stopConfirmation?.target===current)this.stopConfirmation.resolve();
 }
 endExternal(label){if(!this.external)return;const a=this.external;this.project(()=>this.externalCard(label));this.external=null;const state=label==='完成'?'completed':label==='已中断'?'canceled':'failed';this.lifecycle({turnId:a.id,state,...(state==='failed'?{error:{message:label}}:{})});}
 replayRecord(record){
  if(isTranscriptSummary(record))return;
  const at=Date.parse(record.timestamp??'')||0;
  const text=this.recordText(record.message?.content??record.content);
  if(record.type==='user'&&!record.isMeta&&text.trim())this.recoveryRecord={at,pending:!/^\[Request interrupted/.test(text),turnId:'recovered-'+(record.uuid??randomUUID())};
  if(record.type==='assistant'&&record.message?.stop_reason==='end_turn'||localStdout(record)!==null)this.recoveryRecord={at,pending:false};
 }
 recover(hook,frame){
  const candidate=hook&&(!this.recoveryRecord||hook.at>=this.recoveryRecord.at)?hook:this.recoveryRecord;
  if(!candidate?.pending||this.active||this.external)return;
  this.startExternal({id:candidate.turnId,start:this.now(),last:0,busySeen:!!frame.busy,lastRecordAt:this.now(),autonomous:true});
  if(!frame.busy&&frame.reason!=='menu')this.endExternal('恢复时无法确认终端运行状态');
  else this.kick();
 }
 externalCard(label='Claude 正在工作'){const a=this.external;if(!a)return;const seconds=Math.floor((this.now()-a.start)/1000);this.emit({sessionUpdate:'tool_call_update',toolCallId:a.id,title:label+' · '+seconds+'s',kind:'other',status:label==='Claude 正在工作'?'in_progress':label==='出错'?'failed':'completed',content:[{type:'content',content:{type:'text',text:label+'，用时 '+seconds+' 秒'}}]});a.last=this.now();}
 kick(){if(this.closed||this.timer||this.polling||(!this.active&&!this.external))return;this.timer=setTimeout(()=>{this.timer=null;void this.poll();},this.pollMs);}
 shellFrame(f){
  if(f.reason!=='no-prompt'||f.box||!Array.isArray(f.lines))return false;
  const lines=f.lines.map(l=>String(l));
  if(!lines.some(l=>l.trim()))return false;
  const text=lines.join('\n');
  if(/[─━]{8,}/u.test(text)||/esc to\b/i.test(text)||/Enter to select|Esc to cancel|Review your answers|Do you want to proceed/i.test(text))return false;
  return true;
 }
 async poll(){if(this.closed)return;this.polling=true;try{
  this.checkDelivery();const a=this.active??this.external;if(!a)return;
  if(this.now()-a.start>=this.maxMs){this.failActive('TurnTimeout','等待超过 6 小时，结果待确认。请检查终端后再继续。','warning');this.endExternal('超时');return;}
  const f=await this.queue.inspect();if(this.closed||a!==(this.active??this.external))return;
  if(f.reason==='menu'&&this.active&&await this.queue.checkDirectMenus?.(a.entries)){this.checkDelivery();return;}
  if(f.reason==='ended'){this.terminalEnded(f.exit);this.queue.terminalEnded?.();return;}
  if(f.busy){a.busySeen=true;a.idleSince=null;a.noPromptSince=null;}
  else if(this.shellFrame(f)){
   a.noPromptSince??=this.now();
   const quiet=Math.max(a.noPromptSince,a.lastRecordAt??a.start);
   if(this.now()-quiet>=this.fallbackMs){
    if(this.active){const old=this.active;this.queue.closeCards?.(old.entries);this.active=null;this.fail(old.id,{type:'TerminalExited',message:'终端 Claude 已退出'});this.log('foreground-finished',{id:old.id,stopReason:'failed',reason:'终端 Claude 已退出'});}
    this.endExternal('终端已退出');return;
   }
  }
  else if(f.box&&f.reason!=='menu'){
   a.noPromptSince=null;
   a.idleSince??=this.now();
   const quiet=Math.max(a.idleSince,a.lastRecordAt??a.start);
   const entries=this.active?this.queue.state.entries.filter(e=>this.active.entries.includes(e.id)):[];
   const settled=!this.active||(!entries.some(e=>['queued','writing','verifying'].includes(e.state))&&entries.some(e=>e.state==='delivered'));
   if(settled&&this.now()-quiet>=this.fallbackMs&&!this.formal){this.finish('end_turn');this.endExternal('完成');return;}
  }else {a.idleSince=null;a.noPromptSince=null;}
  if(this.external&&(this.external.last===0||this.now()-this.external.last>=15000))this.externalCard();
 }catch(e){this.log('activity-inspect-error',{error:String(e)});}finally{this.polling=false;this.kick();}}
 async close(){this.closed=true;this.stopConfirmation?.reject(Error('Activity closed'));this.clearController?.abort(Error('Activity closed'));clearTimeout(this.timer);clearTimeout(this.cancelTimer);while(this.polling)await new Promise(r=>setTimeout(r,10));}
}
