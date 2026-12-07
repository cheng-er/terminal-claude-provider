import fs from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {atomicJsonSync,capCollection} from './registration.mjs';
import {isTranscriptSummary} from './pasted-content.mjs';
export const streamMaxBytes=5*1024*1024;
export function streamFile(directory,terminalId,runId){return path.join(directory,'streams',terminalId+(runId?'.'+runId:'')+'.ndjson');}
const windowsStreamContention=new Set(['EPERM','EACCES','EBUSY']);
const streamContention=error=>process.platform==='win32'&&windowsStreamContention.has(error.code);
const streamBackoff=()=>new Promise(resolve=>setTimeout(resolve,10));
async function retryStreamContention(work){
 for(let attempt=0;;attempt++){
  try{return work();}
  catch(error){if(!streamContention(error)||attempt>=8)throw error;await streamBackoff();}
 }
}
function unlinkStreamLock(file){
 try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')throw error;}
}
function streamLockOwner(file){
 try{
  const owner=JSON.parse(fs.readFileSync(file,'utf8'));
  if(Number.isInteger(owner?.pid)&&owner.pid>0&&typeof owner.token==='string'&&/^[a-zA-Z0-9_-]+$/.test(owner.token))return owner;
 }catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error;}
}
function staleStreamLock(file){
 const stat=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
 if(stat?.isFile()&&Date.now()-Number(stat.mtimeNs/1000000n)>15000)return [stat.dev,stat.ino,stat.birthtimeNs,stat.mtimeNs,stat.size].join('-');
}
function releaseStreamLock(file,token){
 if(streamLockOwner(file)?.token===token)unlinkStreamLock(file);
}
function streamOwnerDead(owner){
 if(!owner)return false;
 try{process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')return true;if(error.code!=='EPERM')throw error;}
 return false;
}
async function claimStreamLock(lock,ticket,base,token){
 try{
  try{fs.linkSync(ticket,lock);return true;}catch(error){if(error.code!=='EEXIST')throw error;}
  const owner=streamLockOwner(lock),stale=owner?undefined:staleStreamLock(lock);
  if(stale||streamOwnerDead(owner)){
   const recovery=base+(stale?'.reap-corrupt-'+stale:'.reap-'+owner.token);
   if(await claimStreamLock(recovery,ticket,base,token)){
    try{
     const current=streamLockOwner(lock);
     if(owner?current?.token===owner.token:!current&&staleStreamLock(lock)===stale)unlinkStreamLock(lock);
    }finally{await retryStreamContention(()=>releaseStreamLock(recovery,token));}
   }
  }
 }catch(error){if(!streamContention(error))throw error;}
 return false;
}
export async function appendStream(directory,terminalId,runId,row){
 const file=streamFile(directory,terminalId,runId),lock=file+'.write.lock';
 const token=randomUUID(),ticket=lock+'.'+token,deadline=performance.now()+12000;
 await fs.promises.mkdir(path.dirname(file),{recursive:true});
 let acquired=false,failed=false;
 try{
  fs.writeFileSync(ticket,JSON.stringify({pid:process.pid,token}),{flag:'wx'});
  while(!(acquired=await claimStreamLock(lock,ticket,lock,token))){
   if(performance.now()>=deadline)throw Error('Stream write lock busy');
   await streamBackoff();
  }
  const stat=await retryStreamContention(()=>fs.statSync(file,{throwIfNoEntry:false}));
  if(stat?.size>streamMaxBytes)await retryStreamContention(()=>fs.renameSync(file,file+'.1'));
  fs.appendFileSync(file,JSON.stringify(row)+'\n');
 }catch(error){failed=true;throw error;}
 finally{
  let cleanupError;
  if(acquired)try{await retryStreamContention(()=>releaseStreamLock(lock,token));}catch(error){cleanupError=error;}
  try{await retryStreamContention(()=>unlinkStreamLock(ticket));}catch(error){cleanupError??=error;}
  if(cleanupError&&!failed)throw cleanupError;
 }
}
function readStream(file,read){
 let fd;
 try{fd=fs.openSync(file,'r');}catch(error){if(error.code==='ENOENT')return;throw error;}
 try{
  const {size,dev,ino,birthtimeMs}=fs.fstatSync(fd);
  return read({fd,size,identity:[dev,ino,birthtimeMs].join(':')});
 }finally{fs.closeSync(fd);}
}
function scanRows({fd,size},start,consume){
 if(size<=start)return start;
 const bytes=Buffer.alloc(Math.min(size-start,65536));
 let pos=start,lineStart=start,parts=[];
 while(pos<size){
  const count=fs.readSync(fd,bytes,0,Math.min(bytes.length,size-pos),pos);
  if(!count)break;
  let from=0;
  for(let end=bytes.indexOf(10,from);end>=0&&end<count;end=bytes.indexOf(10,from)){
   const tail=bytes.subarray(from,end);
   const line=parts.length?Buffer.concat([...parts,tail]):tail;
   consume(line.toString('utf8'),lineStart);
   lineStart=pos+end+1;from=end+1;parts=[];
  }
  if(from<count)parts.push(Buffer.from(bytes.subarray(from,count)));
  pos+=count;
 }
 return lineStart;
}
function lineBoundary(fd,start){
 if(start===0)return true;
 const byte=Buffer.alloc(1);
 return fs.readSync(fd,byte,0,1,start-1)===1&&byte[0]===10;
}
export class Streaming{
 constructor({directory,terminalId,runId,sessionId,emit,activity,onConflict,log=()=>{}}){Object.assign(this,{directory,terminalId,runId,sessionId,emit,activity,onConflict,log});const perRun=streamFile(directory,terminalId,runId),legacy=path.join(directory,'streams',terminalId+'.ndjson');this.file=fs.existsSync(perRun)||fs.existsSync(perRun+'.1')||(!fs.existsSync(legacy)&&!fs.existsSync(legacy+'.1'))?perRun:legacy;this.mapFile=path.join(directory,'streams','mapping-'+(runId??terminalId)+'.json');this.offset=undefined;this.identity=null;this.messages=new Map();this.suppressed=new Set();this.resume=0;
  try{const raw=JSON.parse(fs.readFileSync(this.mapFile,'utf8'));if(raw&&raw.v===2&&raw.mapping){this.mapping=raw.mapping;this.resumeIdentity=raw.identity;this.resume=Number.isFinite(raw.pendingStart)?raw.pendingStart:Number.isFinite(raw.checkpoint)?raw.checkpoint:0;}else this.mapping=raw??{};}catch(e){if(e.code!=='ENOENT')throw e;this.mapping={};}
  this.mapping=Object.assign(Object.create(null),this.mapping);
  this.childKeys=new Set();this.done=new Set();this.transcripts=new Map();this.turns=new Map();this.lifecycle=[];
 }
 rebind({terminalId,runId,sessionId=this.sessionId}){
  this.save();
  Object.assign(this,{terminalId,runId,sessionId,file:streamFile(this.directory,terminalId,runId),
   mapFile:path.join(this.directory,'streams','mapping-'+runId+'.json'),offset:undefined,identity:null,resumeIdentity:null,resume:0});
  for(const m of this.messages.values())m.startOffset=0;
  this.save();
 }
 save(){const checkpoint=this.offset??this.resume??0;const pending=[...this.messages.values()].filter(m=>!m.agentScoped&&!m.confirmed).map(m=>m.startOffset).filter(Number.isFinite);const pendingStart=pending.length?Math.min(...pending):checkpoint;atomicJsonSync(this.mapFile,{v:2,mapping:this.mapping,checkpoint,pendingStart,identity:this.identity??this.resumeIdentity},{retry:false});}
 finishReplay(){
  for(const m of this.messages.values())if(m.replay){
   m.replay=false;
   if(!m.confirmed)this.update(m,m.replayed+m.held);
   m.held='';
  }
 }
 hasPending(scope=this.activity.terminalHookScope?.(),event={}){
  return [...this.messages.values()].some(m=>!m.agentScoped&&!m.confirmed&&!m.failed&&(m.final===null||m.next<=m.final)&&this.sameScope(m,scope,event));
 }
 sameScope(message,scope,event){
  const turnId=event.turn_id??scope?.turnId;
  return !message.historical&&!message.agentScoped&&message.scope?.epoch===scope?.epoch&&
   message.scope?.target===scope?.target&&message.scope?.submission===scope?.submission&&(!turnId||message.turnId===turnId);
 }
 drainLifecycle(){
  this.lifecycle=this.lifecycle.filter(({event,scope,pendingUntil})=>{
   const failure=event.hook_event_name==='StopFailure';
   if(failure||performance.now()>=pendingUntil){
    for(const message of this.messages.values())if(!message.confirmed&&this.sameScope(message,scope,event))message.failed=true;
   }
   if(!failure&&this.hasPending(scope,event))return true;
   this.activity.hook(event,scope);
   return false;
  });
 }
 recoveryActivity(){
  let latest;
  for(const file of [this.file+'.1',this.file])readStream(file,stream=>{
   const start=Math.max(0,stream.size-streamMaxBytes);
   const complete=lineBoundary(stream.fd,start);
   scanRows(stream,start,(line,offset)=>{
    if(offset===start&&!complete)return;
    let event;try{event=JSON.parse(line);}catch{return;}
    if(event?.runId!==this.runId||event.agent_id||event.agent_type||!['UserPromptSubmit','Stop','StopFailure'].includes(event.hook_event_name))return;
    latest={at:event.receivedAt??0,pending:event.hook_event_name==='UserPromptSubmit',turnId:'recovered-hook-'+this.runId+'-'+event.receivedAt};
   });
  });
  return latest;
 }
 update(m,text){if(text)this.emit({sessionUpdate:'agent_message_chunk',messageId:'stream-'+m.key,content:{type:'text',text}});m.emitted+=text;}
 process(line,lineOffset,replay){
  let e;try{e=JSON.parse(line);}catch{this.log.count?.('stream-bad-line','parse',{bytes:Buffer.byteLength(line)});return;}
  if(!e||typeof e!=='object'||e.runId!==this.runId||this.sessionId&&this.sessionId!==e.session_id)return;
  if(e.agent_id!=null||e.agent_type){
   if(e.hook_event_name==='MessageDisplay'){
    const childKey=encodeURIComponent(JSON.stringify([e.session_id,e.turn_id,e.message_id,e.agent_id,e.agent_type]));
    this.childKeys.add(childKey);
    this.messages.set(childKey,{agentScoped:true,turnId:e.turn_id,messageId:e.message_id});
    if(this.childKeys.size>2000){
     const oldest=this.childKeys.values().next().value;
     this.childKeys.delete(oldest);this.messages.delete(oldest);
    }
   }
   return;
  }
  if(!replay){
   if(['Stop','StopFailure'].includes(e.hook_event_name)){
    this.lifecycle.push({event:e,scope:this.activity.terminalHookScope?.(),pendingUntil:performance.now()+1000});
   }else if(e.hook_event_name!=='SubagentStop')this.activity.hook(e);
  }
  if(e.hook_event_name!=='MessageDisplay')return;
  if(![e.session_id,e.turn_id,e.message_id].every(id=>typeof id==='string'&&id.length)||
   !Number.isSafeInteger(e.index)||e.index<0||typeof e.delta!=='string')return;
  const key=[e.session_id,e.turn_id,e.message_id].map(id=>id.replaceAll('%','%25').replaceAll(':','%3A')).join(':');
  const scope=this.activity.terminalHookScope?.();
  if(this.done.has(key)||!replay&&scope?.turnId&&scope.turnId!==e.turn_id)return;
  let m=this.messages.get(key);
  if(!m){
   m={key,turnId:e.turn_id,messageId:e.message_id,sessionId:e.session_id,scope,historical:replay,firstAt:e.receivedAt,startOffset:lineOffset,chunks:new Map(),next:0,emitted:'',final:null,replay,replayed:'',held:''};
   this.messages.set(key,m);
  }
  if(m.failed||e.index<m.next||m.final!==null&&e.index>m.final||!replay&&!m.historical&&(m.scope?.epoch!==scope?.epoch||m.scope?.target!==scope?.target))return;
  if(m.chunks.has(e.index)){if(m.chunks.get(e.index)!==e.delta)this.log.count?.('stream-conflicting-batch',key+':'+e.index,{index:e.index});return;}
  m.chunks.set(e.index,e.delta);if(e.final)m.final=e.index;
  while((m.final===null||m.next<=m.final)&&m.chunks.has(m.next)){const delta=m.chunks.get(m.next);m.chunks.delete(m.next);m.next++;if(!m.confirmed){
   const text=m.held+delta;
   if(this.transcripts.size&&!m.emitted&&!m.replayed){
    const candidates=[...this.transcripts.values()].filter(r=>r.sessionId===m.sessionId&&(!r.turnId||r.turnId===m.turnId)&&
     (!this.mapping[r.id]||this.mapping[r.id]===key)&&r.scope?.epoch===scope?.epoch&&
     r.scope?.target===scope?.target&&r.scope?.submission===scope?.submission);
    const identified=candidates.find(r=>r.id===m.messageId||r.messageId===m.messageId);
    const compatible=candidates.filter(r=>text&&r.value.startsWith(text));
    const exact=compatible.filter(r=>r.value===text);
    const match=identified??(m.final!==null&&m.next===m.final+1&&exact.length===1?exact[0]:undefined);
    if(match){
     this.remember(match.id,key);this.transcripts.delete(match.id);this.done.add(key);capCollection(this.done,4000);
     this.messages.delete(key);this.save();return;
    }
    if(compatible.length&&(m.final===null||m.next<=m.final)){m.held=text;continue;}
   }
   m.held='';
   if(m.replay)m.replayed+=text;else this.update(m,text);
  }}
 }
 scanFile(file,start,replay){
  const scan=stream=>scanRows(stream,start,(line,offset)=>this.process(line,offset,replay));
  return typeof file==='string'?readStream(file,scan)??start:scan(file);
 }
 poll({replay=false}={}){
  const read=(stream,allowLegacyResume=false)=>{
   const identity=this.identity??this.resumeIdentity,start=this.offset??this.resume;
   const sameGeneration=identity===stream.identity||!identity&&allowLegacyResume;
   const offset=sameGeneration&&start<=stream.size&&lineBoundary(stream.fd,start)?start:0;
   if(identity!==stream.identity||start>stream.size){for(const m of this.messages.values())m.startOffset=0;}
   this.identity=stream.identity;
   this.offset=this.scanFile(stream,offset,replay);
  };
  const current=readStream(this.file,stream=>{
   const identity=this.identity??this.resumeIdentity;
   if(identity!==stream.identity)readStream(this.file+'.1',previous=>{
    if(previous.identity===identity||readStream(this.file,latest=>latest.identity===stream.identity))read(previous);
   });
   read(stream,true);
   return true;
  });
  if(!current)readStream(this.file+'.1',read);
 }
 remember(id,key){
  this.mapping[id]=key;
  const ids=Object.keys(this.mapping);
  for(const expired of ids.slice(0,Math.max(0,ids.length-2000)))delete this.mapping[expired];
 }
 transcript(record){
  const result=this.reconcileTranscript(record);
  return result.suppress||result.match==='mapped';
 }
 reconcileTranscript(r){
  const unmatched={suppress:false,match:'unmatched'};
  if(r.isSidechain||r.agent_id!=null||r.agent_type||this.sessionId&&r.sessionId!==this.sessionId)return unmatched;
  if(r.type==='user'&&!isTranscriptSummary(r)&&
     !(Array.isArray(r.message?.content)&&r.message.content.every(b=>b.type==='tool_result'))||
     r.type==='attachment'&&r.attachment?.type==='queued_command'&&r.attachment?.origin?.kind==='human'){
   this.transcripts.clear();this.transcriptTurn=r.uuid??r.id;return unmatched;
  }
  if(r.type!=='assistant'||!Array.isArray(r.message?.content))return unmatched;
  const blocks=r.message.content.filter(b=>b?.type==='text'&&typeof b.text==='string');
  const value=blocks.map(b=>b.text).join('');
  const id=r.uuid??r.id??r.message.id;
  if(!value||!id)return unmatched;
  const known=this.mapping[id],turn=r.turn_id??r.turnId??this.turns.get(this.transcriptTurn);
  if(known&&this.done.has(known))return {suppress:this.suppressed.has(id),match:'mapped'};
  let m=this.messages.get(known),match='mapped';
  if(m&&(m.sessionId!==r.sessionId||turn&&m.turnId!==turn))m=undefined;
  if(known&&!m){
   const legacy=[...this.messages.values()].filter(candidate=>!candidate.agentScoped&&candidate.sessionId===r.sessionId&&
    (!turn||candidate.turnId===turn)&&[candidate.sessionId,candidate.turnId,candidate.messageId].join(':')===known);
   if(legacy.length===1)m=legacy[0];
  }
  if(!m){
   const used=new Set(Object.values(this.mapping));
   const candidates=[...this.messages.values()].filter(candidate=>!candidate.agentScoped&&candidate.sessionId===r.sessionId&&!used.has(candidate.key)&&
    (!turn||candidate.turnId===turn));
   const identified=candidates.filter(candidate=>candidate.messageId===r.message.id||candidate.messageId===id);
   if(identified.length===1){m=identified[0];match='identity';}
   if(!identified.length){
    const textOf=candidate=>(candidate.replay?candidate.replayed:candidate.emitted)||candidate.held;
    const exact=candidates.filter(candidate=>textOf(candidate)===value);
    const compatible=exact.length?exact:candidates.filter(candidate=>textOf(candidate).trim()&&value.startsWith(textOf(candidate)));
    if(compatible.length===1){m=compatible[0];match=exact.length?'exact-text':'unique-prefix';}
   }
  }
  if(!m){
   const scope=this.activity.terminalHookScope?.();
   this.transcripts.set(id,{id,sessionId:r.sessionId,turnId:turn??scope?.turnId,messageId:r.message.id,scope,value});
   capCollection(this.transcripts,2000);return unmatched;
  }
  if(this.transcriptTurn){this.turns.set(this.transcriptTurn,m.turnId);capCollection(this.turns,2000);}
  const ledgerKey=m.key;
  if(match==='mapped'&&m.replay)m.key=known;
  this.remember(id,m.key);this.save();
  let conflict;
  if(m.replay)this.update(m,value);
  else if(value.startsWith(m.emitted))this.update(m,value.slice(m.emitted.length));
  else{
   let firstDifference=0;
   while(firstDifference<Math.min(value.length,m.emitted.length)&&value[firstDifference]===m.emitted[firstDifference])firstDifference++;
   const details={count:1,streamLength:m.emitted.length,transcriptLength:value.length,firstDifference};
   conflict={reason:'non-prefix',runId:this.runId,sessionId:m.sessionId,turnId:m.turnId,messageId:m.messageId,recordId:id,...details};
   if(this.log.count)this.log.count('stream-transcript-mismatch','non-prefix',details);
   else this.log('stream-transcript-mismatch',details);
  }
  this.done.add(ledgerKey);this.done.add(m.key);
  this.messages.delete(ledgerKey);this.suppressed.add(id);
  capCollection(this.done,4000);capCollection(this.suppressed,4000);
  if(conflict)this.onConflict?.(conflict);
  return conflict?{suppress:true,match:'conflict',conflict}:{suppress:true,match};
 }
 suppress(rowId){return this.suppressed.has(rowId.replace(/:\d+$/,''));}
}
