import fs from 'node:fs/promises';import fsSync from 'node:fs';import path from 'node:path';
import {TranscriptExtras} from '../../transcript-extras.mjs';
import {taskNotification} from '../../task-notifications.mjs';
import {isTranscriptSummary} from '../../pasted-content.mjs';
const canonical=r=>['assistant','user','system','ai-title','custom-title'].includes(r?.type)||(r?.type==='queue-operation'&&(['enqueue','dequeue','remove'].includes(r.operation)||!!taskNotification(r)))||(r?.type==='attachment'&&r.attachment?.type==='queued_command'&&r.attachment?.origin?.kind==='human');
const identity=s=>[s.dev,String(s.ino),s.birthtimeMs].join(':');
const decoder=new TextDecoder('utf-8',{fatal:true});
function parse(bytes,offset,warnings){if(bytes.at(-1)===13)bytes=bytes.subarray(0,-1);if(!bytes.length)return null;
 // Claude writes large diagnostic blobs. Inspect only a bounded prefix before decoding/parsing.
 const prefix=bytes.subarray(0,384).toString('utf8');
 if(/^\s*(?:\uFEFF)?\s*\{\s*"type"\s*:\s*"(?:api-request-blob|api-request|file-history-snapshot)"\s*[,}]/.test(prefix))return null;
 try{const record=JSON.parse(decoder.decode(bytes).replace(/^\uFEFF/,''));if(record.type==='queue-operation'&&!record.uuid&&!record.id)record.id='queued-record:'+record.sessionId+':'+offset;if(!canonical(record)&&!record.isSidechain)warnings.push('跳过不支持的记录类型：'+String(record.type??'missing').slice(0,80));return record;}catch{warnings.push('会话记录坏行或非法 UTF-8（字节 '+offset+'）');return null;}}
function validate(records,session){for(const r of records){if(!r.sessionId)throw Error('会话记录身份缺失，停止展示');if(r.sessionId!==session)throw Error('会话记录身份不符，停止展示');}}
export class TranscriptReader {
 constructor({window=300,...extrasOptions}={}){this.window=window;this.current=null;this.extras=new TranscriptExtras(extrasOptions);}
 async close(){if(this.current){await this.current.handle.close();this.current=null;}}
 async range(current,size){
  const warnings=[],records=[];let offset=current.offset,pos=offset,pending=Buffer.alloc(0);
  while(pos<size){const buffer=Buffer.alloc(Math.min(65536,size-pos)),{bytesRead}=await current.handle.read(buffer,0,buffer.length,pos);if(!bytesRead)break;pos+=bytesRead;pending=Buffer.concat([pending,buffer.subarray(0,bytesRead)]);let start=0;
   for(let end=pending.indexOf(10);end>=0;end=pending.indexOf(10,start)){const bytes=pending.subarray(start,end),r=parse(bytes,offset,warnings);if(canonical(r))records.push(r);offset+=end-start+1;start=end+1;}
   pending=pending.subarray(start);
  }
  validate(records,current.sessionId);return {records,warnings,offset};
 }
 async tail(current,size){
  const records=[],warnings=[];let pos=size,pending=Buffer.alloc(0),skipTail=true,offset=0;
  while(pos>0&&records.length<this.window){const start=Math.max(0,pos-65536),buffer=Buffer.alloc(pos-start);const {bytesRead}=await current.handle.read(buffer,0,buffer.length,start);pending=Buffer.concat([buffer.subarray(0,bytesRead),pending]);pos=start;
   let end=pending.length;
   for(let newline=pending.lastIndexOf(10,end-1);newline>=0;newline=pending.lastIndexOf(10,end-1)){
    if(skipTail){offset=pos+newline+1;skipTail=false;}else {const r=parse(pending.subarray(newline+1,end),pos+newline+1,warnings);if(canonical(r))records.push(r);}
    end=newline;if(records.length>=this.window||end===0)break;
   }
   pending=pending.subarray(0,end);
  }
  if(pos===0&&!skipTail&&records.length<this.window&&pending.length){const r=parse(pending,0,warnings);if(canonical(r))records.push(r);}
  records.reverse();validate(records,current.sessionId);return {records,warnings,offset};
 }
 async poll(reg){
  if(!path.isAbsolute(reg.transcriptPath))throw Error('登记的会话记录路径必须是绝对路径');
  if(reg.snapshotUnavailable)throw Error('归档时会话记录不可用：'+reg.snapshotUnavailable);
  if(reg.snapshotEmpty&&reg.endOffset===0)return {records:[],warnings:[],rotated:false};
  let handle;try{handle=await fs.open(reg.transcriptPath,'r');}catch(e){if(e.code==='ENOENT'&&reg.awaitingTranscript&&!reg.userPromptSeen&&!(this.current?.path===reg.transcriptPath&&this.current?.sessionId===reg.sessionId))return {records:[],warnings:[],rotated:false,waiting:true};throw e;}
  let stat;try{stat=await handle.stat();if(!stat.isFile())throw Object.assign(Error('会话记录不是普通文件'),{code:'EISDIR'});}catch(e){await handle.close();throw e;}
  if(reg.snapshotIdentity&&reg.snapshotIdentity!==identity(stat)){await handle.close();throw Error('归档的会话记录文件身份已改变');}
  const size=Math.min(stat.size,reg.endOffset??Infinity);
  const old=this.current,changed=old&&(old.path!==reg.transcriptPath||old.identity!==identity(stat)||old.sessionId!==reg.sessionId||size<old.offset);
  let result;
  try{
   if(!old||changed){
    let previous={records:[],warnings:[]};
    if(old){const oldStat=await old.handle.stat(),oldSize=Math.min(oldStat.size,old.maxBytes??Infinity);if(oldSize>=old.offset)previous=await this.range(old,oldSize);await old.handle.close();this.current=null;}
    const next={handle,path:reg.transcriptPath,identity:identity(stat),sessionId:reg.sessionId,offset:0,maxBytes:reg.endOffset??Infinity};
    const fresh=await this.tail(next,size);next.offset=fresh.offset;this.current=next;
    result={records:[...previous.records,...fresh.records],previousCount:previous.records.length,warnings:[...previous.warnings,...fresh.warnings],rotated:!!changed};
   }else{await handle.close();old.maxBytes=reg.endOffset??Infinity;const read=await this.range(old,size);old.offset=read.offset;result={...read,rotated:false};}
   return result;
  }catch(e){if(this.current?.handle!==handle)await handle.close().catch(()=>{});throw e;}
 }
}
export const subagentDirectory=p=>path.join(path.dirname(p),path.basename(p,'.jsonl'),'subagents');
export class SubagentReader {
 constructor(){this.readers=new Map();this.session=null;this.warned=new Set();}
 async close(){await Promise.all([...this.readers.values()].map(r=>r.close()));this.readers.clear();this.session=null;this.warned.clear();}
 warn(key,error,warnings){const categoryKey=key+':'+(typeof error==='string'?'partial':'unavailable');if(this.warned.has(categoryKey))return;this.warned.add(categoryKey);warnings.push((typeof error==='string'?'子智能体记录已跳过部分内容：':'子智能体记录暂不可用：')+path.basename(key)+'（'+String(error.code??error.message??error)+'）');}
 async poll(reg){
  const session=reg.sessionId+':'+reg.transcriptPath;if(this.session!==session){await this.close();this.session=session;}
  const directory=subagentDirectory(reg.transcriptPath),agents=[],warnings=[];
  let files;try{const stat=await fs.lstat(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('子智能体目录不是普通目录');files=await fs.readdir(directory,{withFileTypes:true});}catch(e){if(e.code!=='ENOENT')this.warn(directory,e,warnings);return {agents,warnings};}
  const present=new Set();
  for(const f of files){
   const match=/^agent-([a-zA-Z0-9_-]+)\.jsonl$/.exec(f.name);if(!match)continue;if(!f.isFile()||f.isSymbolicLink()){this.warn(path.join(directory,f.name),Error('跳过非普通子智能体文件'),warnings);continue;}
   const agentId=match[1],transcriptPath=path.join(directory,f.name);present.add(agentId);let meta={};
   try{
   try{const file=path.join(directory,'agent-'+agentId+'.meta.json'),stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536)throw Error('子智能体关联文件无效');const value=JSON.parse(await fs.readFile(file,'utf8'));if(typeof value.toolUseId==='string'&&value.toolUseId)meta={toolUseId:value.toolUseId};}catch(e){if(e.code!=='ENOENT')this.warn(transcriptPath,e,warnings);}
   let reader=this.readers.get(agentId);if(!reader){reader=new TranscriptReader({window:Infinity});this.readers.set(agentId,reader);}
   const result=await reader.poll({sessionId:reg.sessionId,transcriptPath});for(const warning of result.warnings)this.warn(transcriptPath,warning,warnings);
   const records=result.records.filter(r=>['assistant','user','system'].includes(r.type)&&!isTranscriptSummary(r)&&r.isSidechain&&(!r.agentId||r.agentId===agentId));
   agents.push({agentId,...meta,records});
   }catch(e){this.warn(transcriptPath,e,warnings);const reader=this.readers.get(agentId);this.readers.delete(agentId);try{await reader?.close();}catch(closeError){this.warn(transcriptPath,closeError,warnings);}}
  }
  for(const [id,reader]of this.readers)if(!present.has(id)){try{await reader.close();}catch(e){this.warn(path.join(directory,'agent-'+id+'.jsonl'),e,warnings);}this.readers.delete(id);}
  return {agents,warnings};
 }
}
export class ChangeHub {
 constructor(refresh,{interval=2000,coalesce=25,watch=true}={}){
  Object.assign(this,{refresh,interval,coalesce,watchEnabled:watch,watchers:new Map(),closed:false,running:null,timer:null,poll:null,again:false});
 }
 start(){if(!this.poll){this.poll=setInterval(()=>this.schedule(),this.interval);void this.flush();}}
 schedule(){
  if(this.closed)return;
  if(this.running){this.again=true;return;}
  if(!this.timer)this.timer=setTimeout(()=>{this.timer=null;void this.flush();},this.coalesce);
 }
 async flush(){
  if(this.closed)return;
  if(this.running){this.again=true;return this.running;}
  this.running=(async()=>{
   try{await this.refresh();}catch{}
   finally{this.running=null;if(this.again){this.again=false;this.schedule();}}
  })();
  return this.running;
 }
 watch(paths){
  if(!this.watchEnabled)return;
  const dirs=new Set(paths.map(p=>path.resolve(p)));
  for(const [d,w]of this.watchers)if(!dirs.has(d)){w.close();this.watchers.delete(d);}
  for(const d of dirs)if(!this.watchers.has(d)){
   try{
    const w=fsSync.watch(d,()=>this.schedule());
    w.on('error',()=>{w.close();this.watchers.delete(d);});
    this.watchers.set(d,w);
   }catch{}
  }
 }
 async close(){
  this.closed=true;clearInterval(this.poll);clearTimeout(this.timer);
  for(const w of this.watchers.values())w.close();
  await this.running;
 }
}
