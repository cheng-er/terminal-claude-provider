import {setImmediate as nextTurn} from 'node:timers/promises';
import {buildToolDetail} from './server/tool-detail-transformer.mjs';
import {noticeUpdate} from './server/notice-transformer.mjs';
import {DaemonClient,createPaseoApi} from './sdk.mjs';
import {compareVersions} from './vendor-version.mjs';
import {lastHostQualification} from './runtime/host-version-gate.ts';
import {emitDiagnostic} from './server/diagnostic-outlet.ts';
export const incompleteNotice='实时内容可能不完整，重新打开对话可补齐';
export function localEndpoint(value){
 const url=new URL(value);
 if(url.protocol!=='ws:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw Error('就绪状态连接只接受本机 websocket');
 return url.href;
}
const qualificationDecisions=new Set(['AVAILABLE','MISSING_CAPABILITY','MISSING_STATUS_METHOD','WRONG_IDENTITY','UNKNOWN_ABI','no_server_info','host_unreachable']);
export function hostReplyPacket(hostRejection,qualification){
 const packet={hostRejection,version:qualification?.version??null,qualifiedAt:qualification?.checkedAt??null};
 if(qualificationDecisions.has(qualification?.decision))packet.decision=qualification.decision;
 return packet;
}
async function replyToHost(hostRejection,qualification){
 if(!process.connected||process.env.TERMINAL_CHAT_HOST_REPLY!=='1')return;
 const packet=hostReplyPacket(hostRejection,qualification);
 if(!hostRejection){
  await new Promise(resolve=>process.send(packet,error=>{if(error)emitDiagnostic('PROBE_FAILED');resolve();}));
  return;
 }
 await new Promise((resolve,reject)=>{
  const ack=()=>{cleanup();resolve();};
  const lost=()=>{cleanup();reject(Error('Bridge transport closed'));};
  const cleanup=()=>{process.off('message',ack);process.off('disconnect',lost);};
  process.once('message',ack);process.once('disconnect',lost);
  process.send(packet,error=>{if(error)lost();});
 });
}
export function observeOwnState(agentId,url,onState,onVersion,{subscribe=true}={}){
 const client=new DaemonClient({url:localEndpoint(url),clientId:'terminal-chat-ready-'+agentId,clientType:'cli',reconnect:{enabled:false}});
 const controller=new AbortController(),{signal}=controller;
 let api,closing;
 const close=()=>closing??=(async()=>{
  controller.abort();
  try{await api?.dispose();}finally{await client.close();}
 })();
 const ready=(async()=>{
  await client.connect();if(signal.aborted||!subscribe)return;
  api=createPaseoApi(client);
  api.agents.subscribe(update=>{if(!signal.aborted&&update.kind==='upsert'&&update.agent.id===agentId)onState(update.agent);});
  // The directory's initial snapshot is deliberately ignored. Only live updates
  // observed after arm() can acknowledge this particular new/load operation.
  await api.agents.list({subscribe:{}});
 })();
 const versionReady=ready.then(async()=>{
  if(!onVersion||signal.aborted)return;
  if(subscribe)await nextTurn();
  if(!signal.aborted)return onVersion(client,signal);
 },()=>undefined);
 void versionReady.catch(()=>{if(!signal.aborted)emitDiagnostic('PROBE_FAILED');});
 const timeline=loadStartedAt=>readTimeline((options)=>client.fetchAgentTimeline(agentId,options),loadStartedAt,()=>signal.aborted);
 return {ready,versionReady,close,timeline,client,replyToHost};
}
function pageWatermark(entries,upper){
 if(!entries.length)return null;
 const ranges=[],timestamps=[];
 let lastStart=-1;
 for(const row of entries){
  const parts=row.sourceSeqRanges;
  if(!Array.isArray(parts)||!parts.length||parts[0]?.startSeq!==row.seqStart||parts.at(-1)?.endSeq!==row.seqEnd||
   row.seqStart<=lastStart)return null;
  lastStart=row.seqStart;
  let previousEnd=-1;
  for(const part of parts){
   if(!Number.isSafeInteger(part?.startSeq)||!Number.isSafeInteger(part.endSeq)||part.startSeq<=previousEnd||
    part.endSeq<part.startSeq)return null;
   ranges.push(part);previousEnd=part.endSeq;
  }
  timestamps.push({seq:row.seqEnd,at:Date.parse(row.timestamp)});
 }
 let next=upper.seq;
 for(const range of ranges.sort((a,b)=>b.endSeq-a.endSeq)){
  if(range.endSeq!==next)return null;
  next=range.startSeq-1;
 }
 let earliest=upper.at;
 for(const {at} of timestamps.sort((a,b)=>b.seq-a.seq)){
  if(!Number.isFinite(at)||at>earliest)return null;
  earliest=at;
 }
 return {seq:next,at:earliest};
}
export async function readTimeline(fetchPage,loadStartedAt,isClosed=()=>false){
 const pages=[],seen=new Set();
 let cursor,epoch,maxSeq,watermark,invalidTime=false;
 do{
  const page=await fetchPage({limit:1000,...(cursor?{direction:'before',cursor}:{})});
  if(!cursor){
   epoch=page.epoch;maxSeq=page.window?.maxSeq;
   if(Number.isFinite(loadStartedAt)&&typeof epoch==='string'&&Number.isSafeInteger(maxSeq))watermark={seq:maxSeq,at:Infinity};
  }
  const items=[];
  for(const row of page.entries){
   const at=Date.parse(row.timestamp);
   if(loadStartedAt!==undefined&&!Number.isFinite(at))invalidTime=true;
   if(loadStartedAt===undefined||at>=loadStartedAt)items.push(row.item);
  }
  pages.push(items);
  if(!page.hasOlder)break;
  const next=page.startCursor,token=JSON.stringify(next);
  if(!next||seen.has(token))throw Error('历史分页游标没有推进');
  seen.add(token);
  if(watermark){
   const stable=!invalidTime&&!page.reset&&!page.gap&&!page.staleCursor&&page.epoch===epoch&&page.window?.maxSeq===maxSeq&&
    next.epoch===epoch&&next.seq===page.entries[0]?.seqStart;
   watermark=stable?pageWatermark(page.entries,watermark):null;
   if(watermark&&watermark.at<loadStartedAt)break;
  }
  cursor=next;
 }while(!isClosed());
 if(invalidTime)throw Error('历史条目缺少有效时间戳，无法划分本次加载');
 return pages.reverse().flat();
}
function matchesTruncatedText(actual,expected){
 const marker=/…\[truncated (\d+ B|\d+\.\d (?:KB|MB))\]$/.exec(actual);
 if(!marker||!expected.startsWith(actual.slice(0,marker.index))||!marker.index&&!expected.startsWith('data:'))return false;
 const units=expected.length-marker.index;
 const size=units<1024?units+' B':units<1024*1024?(units/1024).toFixed(1)+' KB':(units/(1024*1024)).toFixed(1)+' MB';
 return units>0&&marker[1]===size;
}
function containsFields(actual,expected){
 if(actual===expected)return true;
 if(typeof actual==='string'&&typeof expected==='string')return matchesTruncatedText(actual,expected);
 if(!actual||!expected||typeof actual!=='object'||typeof expected!=='object')return false;
 if(Array.isArray(actual)!==Array.isArray(expected)||Array.isArray(actual)&&actual.length!==expected.length)return false;
 return Object.keys(expected).every(key=>expected[key]===undefined||Object.hasOwn(actual,key)&&containsFields(actual[key],expected[key]));
}
function toolDetailsMatch(known,update){
 const output=update.rawOutput;
 const detail=update.detail??buildToolDetail(update.name??update.rawInput?._terminalChatTool??update.title,update.rawInput,output,update.content)?.detail;
 if(detail&&!containsFields(known.detail,detail))return false;
 if(output===undefined)return true;
 const actual=known.rawOutput??known.output??(known.detail?.type==='unknown'?known.detail.output:undefined);
 if(actual!==undefined)return containsFields(actual,output);
 if(known.detail?.type==='unknown')return containsFields(known.detail.output,output);
 return !!detail||known.status==='completed'||containsFields(known.error,output);
}
export function missingReplay(replay,entries,{compareDetails=true}={}){
 const messages=new Map(entries.filter(i=>['user_message','assistant_message'].includes(i.type)).map(i=>[i.messageId,i.text]));
 const desired=new Map();
 for(const u of replay)if(u.messageId&&u.content?.text)desired.set(u.messageId,(desired.get(u.messageId)??'')+u.content.text);
 const skip=new Map();
 // Paseo drops thought message IDs and merges adjacent reasoning chunks.
 // Consume their text occurrences, rather than treating every thought as lost.
 const thoughts=new Set(replay.filter(u=>u.sessionUpdate==='agent_thought_chunk').map(u=>u.messageId));
 const reasoning=entries.filter(i=>i.type==='reasoning').map(i=>i.text).join('');
 const blocks=[...desired].filter(([id])=>thoughts.has(id)),memo=new Map();
 // Match complete blocks in order. A substring search could mistake a lost
 // short thought for text inside a different, retained thought ("b"/"beta").
 const match=(i,at)=>{
  if(i===blocks.length||at===reasoning.length)return {at,full:0,matches:[]};
  const key=i+':'+at;if(memo.has(key))return memo.get(key);
  const [id,text]=blocks[i];let best=match(i+1,at),candidate;
  if(reasoning.startsWith(text,at)){const rest=match(i+1,at+text.length);candidate={at:rest.at,full:rest.full+1,matches:[[id,text.length],...rest.matches]};}
  else if(text.startsWith(reasoning.slice(at)))candidate={at:reasoning.length,full:0,matches:[[id,reasoning.length-at]]};
  if(candidate&&(candidate.at>best.at||candidate.at===best.at&&candidate.full>=best.full))best=candidate;
  memo.set(key,best);return best;
 };
 const matched=match(0,0);
 if(blocks.length&&matched.at!==reasoning.length)throw Error('原生思考历史与会话记录内容不一致');
 for(const [id,count]of matched.matches)skip.set(id,count);
 for(const [id,text]of desired)if(messages.has(id)){
  const cached=messages.get(id);if(typeof cached!=='string'||!text.startsWith(cached))throw Error('相同消息身份的原生历史与会话记录内容不一致');
  skip.set(id,cached.length);
 }
 const tools=new Map(entries.filter(i=>i.type==='tool_call').map(i=>[i.callId,i]));
 const lastTool=new Map();
 for(const [index,update] of replay.entries()){
  if(!update.toolCallId)continue;
  const previous=lastTool.get(update.toolCallId)?.update;
  const fields=Object.fromEntries(Object.entries(update).filter(([,value])=>value!==undefined));
  lastTool.set(update.toolCallId,{index,update:{...previous,...fields}});
 }
 return replay.flatMap((u,i)=>{
  if(u.toolCallId){
   const last=lastTool.get(u.toolCallId);
   if(last.index!==i)return [];
   u=last.update;
   const known=tools.get(u.toolCallId),status=({in_progress:'running',pending:'running',completed:'completed',failed:'failed'})[u.status];
   if(known&&known.status===status&&(!compareDetails||(!u.rawOutput?.message||containsFields(known.error?.message,u.rawOutput.message)||status!=='failed')&&toolDetailsMatch(known,u)))return [];
   return [{...u,sessionUpdate:known?'tool_call_update':'tool_call'}];
  }
  if(u.messageId&&u.content?.text&&skip.has(u.messageId)){
   const count=skip.get(u.messageId);skip.set(u.messageId,Math.max(0,count-u.content.text.length));
   if(count>=u.content.text.length)return [];
   return [{...u,content:{...u.content,text:u.content.text.slice(count)}}];
  }
  return u.content?.text||u.messageId?.startsWith('flush-')?[u]:[];
 });
}
const replayId=u=>u.toolCallId?'tool:'+u.toolCallId:u.messageId?'message:'+u.messageId:null;
function replayTail(replay){
 const last=replay.findLast(u=>u.toolCallId||u.messageId&&u.content?.text);
 if(!last)return [];
 // A message may span several chunks; an ID alone does not prove its suffix
 // has reached the daemon. Tools are reconciled against their final state.
 return last.toolCallId?[last]:replay.filter(u=>u.messageId===last.messageId&&u.content?.text);
}
function uniqueRepairs(updates){
 const repairs=[],sent=new Map();
 for(const u of updates){
  if(u.messageId?.startsWith('flush-')&&!sent.has('message:'+u.messageId.slice(6)))continue;
  const id=replayId(u);
  if(id&&sent.has(id)){
   const previous=sent.get(id);
   if(u.messageId&&u.content?.text)previous.content={...previous.content,text:previous.content.text+u.content.text};
   continue;
  }
  const copy={...u,...(u.content?{content:{...u.content}}:{})};repairs.push(copy);if(id)sent.set(id,copy);
 }
 return repairs;
}
export class ReadinessBarrier {
 constructor({agentId,url,emit,log,timeoutMs=10000,reconcileAttempts=20,reconcileDelayMs=100,userReplaySuppressed=false,observe=observeOwnState,keepAlive=false,onState}){
  Object.assign(this,{agentId,url,emit,log,timeoutMs,reconcileAttempts,reconcileDelayMs,userReplaySuppressed,observe,keepAlive,onState});this.phase='history';this.buffer=[];this.replay=[];this.closed=false;this.subscribed=false;this.nonWatermarks=new WeakSet();
  // Constructed before bind emits any replay, not arm() after replay is sent.
  this.loadStartedAt=Date.now();
 }
 async prepare(){
  try{
   if(!this.agentId||!this.url)throw Error('缺少 agentId 或本机守护进程地址');
   localEndpoint(this.url);
   this.observation=this.observe(this.agentId,this.url,state=>this.state(state),async (client,signal)=>{
    if(this.phase==='buffering'||this.phase==='reconciling')await new Promise(resolve=>{this.resumeVersion=resolve;});
    if(this.closed||signal?.aborted)return;
    const previous=lastHostQualification();
    let qualification;
    const matched=await compareVersions(client,(event,details)=>{
     if(this.closed||signal?.aborted)return;
     const current=lastHostQualification();
     if(current&&current!==previous&&current.decision===details.decision)qualification=current;
     return this.log(event,details);
    },notice=>{
     if(this.closed||signal?.aborted)return;
     this.versionNotice=notice;
     if(this.phase==='live')this.emitVersionNotice();
    });
    if(qualification&&!this.closed&&!signal?.aborted)await replyToHost('',qualification);
    return matched;
   });
   this.versionReady=this.observation.versionReady;
   await this.withTimeout(this.observation.ready,this.timeoutMs,'状态订阅建立超时');
   this.subscribed=true;
   this.log('ready-subscribed',{agentId:this.agentId});
  }catch(e){this.log('ready-subscription-error',{agentId:this.agentId,error:String(e)});}
 }
 arm(){
  if(this.closed)return;this.phase='buffering';this.armedAt=new Date().toISOString();
  this.deadline=Date.now()+this.timeoutMs;
  this.log('ready-armed',{agentId:this.agentId,armedAt:this.armedAt});
  if(!this.subscribed){void this.open(false);return;}
  this.timer=setTimeout(()=>this.open(false),this.timeoutMs);
 }
 state(state){
  if(state.id===this.agentId)this.onState?.(state);
  if(this.phase!=='buffering'||state.id!==this.agentId)return;
  this.log('ready-state',{agentId:state.id,status:state.status});
  if(state.status==='idle')this.open(true);
 }
 push(update){if(this.closed)return;if(['buffering','reconciling'].includes(this.phase))this.buffer.push(update);else{if(this.phase==='history')this.replay.push(update);this.emit(update);}}
 excludeReplayWatermark(update){this.nonWatermarks.add(update);}
 async freshTimeline(){
  // ACP ignores replayed user chunks inside an already submitted foreground
  // turn. They cannot be a freshness watermark there; repair still uses the
  // complete replay below, including genuinely missing users.
  const eligible=this.replay.filter(u=>!this.nonWatermarks.has(u));
  const tail=replayTail((typeof this.userReplaySuppressed==='function'?this.userReplaySuppressed():this.userReplaySuppressed)?eligible.filter(u=>u.sessionUpdate!=='user_message_chunk'):eligible);if(!tail.length)return [];
  for(let attempt=1;attempt<=this.reconcileAttempts;attempt++){
   if(this.closed||this.phase!=='reconciling')throw Error('历史对账已结束');
   const remaining=this.deadline-Date.now();if(remaining<=0)break;
   const entries=await this.withTimeout(this.observation.timeline(this.loadStartedAt),remaining,'历史快照等待超时');
   if(this.closed||this.phase!=='reconciling')throw Error('历史对账已结束');
   if(!missingReplay(this.replay,entries,{compareDetails:false}).some(u=>replayId(u)===replayId(tail.at(-1))))return entries;
   this.log('ready-snapshot-stale',{agentId:this.agentId,attempt,tail:replayId(tail.at(-1))});
   if(attempt<this.reconcileAttempts){const delay=Math.min(this.reconcileDelayMs,this.deadline-Date.now());if(delay<=0)break;await new Promise(resolve=>setTimeout(resolve,delay));}
  }
  throw Error('历史快照尚未包含本次重放末项');
 }
 async open(confirmed){
  if(!['buffering','reconciling'].includes(this.phase)||this.closed)return;
  if(confirmed){
   if(this.phase==='reconciling')return;this.phase='reconciling';
   try{
    if(this.observation?.timeline){const entries=await this.freshTimeline();if(this.phase!=='reconciling'||this.closed)return;const missing=uniqueRepairs(missingReplay(this.replay,entries));this.log('ready-reconciled',{agentId:this.agentId,replay:this.replay.length,missing:missing.length});for(const update of missing)this.emit(update);}
   }catch(e){this.log('ready-reconcile-error',{error:String(e)});confirmed=false;}
  }
  if(this.phase==='live'||this.closed)return;
  clearTimeout(this.timer);const queued=this.buffer;this.buffer=[];this.replay=[];this.phase='live';
  this.log(confirmed?'ready-confirmed':'ready-timeout',{agentId:this.agentId,buffered:queued.length,armedAt:this.armedAt});
  for(const update of queued)this.emit(update);
  if(this.versionNotice)this.emitVersionNotice();
  if(!confirmed)this.emit(noticeUpdate('warning',incompleteNotice,undefined,'ready-incomplete-'+this.armedAt));
  this.resumeVersionCheck();
  if(!this.keepAlive){
   if(this.subscribed&&this.versionReady){
    const release=()=>{if(this.versionReleaseTimer===timer)void this.release();};
    const timer=setTimeout(release,this.timeoutMs);
    timer.unref?.();
    this.versionReleaseTimer=timer;
    void this.versionReady.then(release,release);
   }else void this.release();
  }
 }
 resumeVersionCheck(){const resume=this.resumeVersion;this.resumeVersion=undefined;resume?.();}
 emitVersionNotice(){
  this.emit(noticeUpdate('warning','Paseo 版本与插件的验证版本不同。若显示异常，请联系维护。',undefined,'vendor-version-'+this.armedAt));
 }
 async withTimeout(promise,ms,message){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),ms);})]);}finally{clearTimeout(timer);}}
 async release(){
  clearTimeout(this.versionReleaseTimer);this.versionReleaseTimer=undefined;
  try{await this.observation?.close();}catch(e){this.log('ready-close-error',{error:String(e)});}
 }
 async close(){this.closed=true;clearTimeout(this.timer);this.resumeVersionCheck();await this.release();this.buffer=[];this.replay=[];}
}
