import fs from 'node:fs/promises';
import path from 'node:path';

// A program-specific prefix limits retention to our own regular files. Each
// process owns its file; ACP processes never contend on a filesystem lock.
export function processLogFile(directory,role,identity='',pid=process.pid){
 if(!directory)return undefined;
 if(!['bridge','coordinator','register'].includes(role))throw Error('Invalid log role');
 const id=String(identity).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,8)||'unbound';
 return path.join(directory,'terminal-chat-'+role+'-'+(role==='coordinator'?'':id+'-')+pid+'.ndjson');
}
const ownRole=name=>(name.match(/^terminal-chat-(bridge|register)-[a-zA-Z0-9_-]{1,8}-\d+\.ndjson(?:\.1)?$/)??name.match(/^terminal-chat-(coordinator)-\d+\.ndjson(?:\.1)?$/))?.[1];

export function createLogger(file,{maxBytes=5*1024*1024,maxFiles=50,maxQueueBytes=4*1024*1024,batchBytes=64*1024}={}){
 let disabled=false,reported=false,attempted=0,written=0,dropped=0,pendingDropped=0,queuedBytes=0,size=0,initialized=false,scheduled,running;
 let pending=[],inFlight=[];const counters=new Map(),role=file&&ownRole(path.basename(file));
 const discard=()=>{dropped++;pendingDropped++;};
 const stats=()=>({attempted,written,dropped,pendingDropped:pendingDropped+[...pending,...inFlight].reduce((n,e)=>n+e.drops,0),queuedBytes,disabled});
 function disable(error,extra=0){
  const lost=[...inFlight,...pending];pendingDropped+=lost.reduce((n,e)=>n+e.drops,0)+lost.length+extra;dropped+=lost.length+extra;pending=[];inFlight=[];queuedBytes=0;disabled=true;
  if(!reported){reported=true;try{process.stderr.write('terminal-chat: logging disabled ('+(error.code??'WRITE_FAILED')+')\n');}catch{}}
 }
 async function prune(){
  if(!role)return;
  const directory=path.dirname(file),entries=await fs.readdir(directory,{withFileTypes:true}),owned=[];
  for(const e of entries){
   if(!e.isFile()||ownRole(e.name)!==role)continue;
   const target=path.join(directory,e.name);
   try{owned.push({file:target,mtime:(await fs.stat(target)).mtimeMs});}catch(e){if(e.code!=='ENOENT')throw e;}
  }
  owned.sort((a,b)=>a.mtime-b.mtime||a.file.localeCompare(b.file));
  const excess=Math.max(0,owned.length-Math.max(2,maxFiles)),candidates=owned.filter(e=>e.file!==file&&e.file!==file+'.1');
  for(const e of candidates.slice(0,excess))try{await fs.unlink(e.file);}catch(error){if(error.code!=='ENOENT')throw error;}
 }
 async function rotate(){
  try{await fs.unlink(file+'.1');}catch(e){if(e.code!=='ENOENT')throw e;}
  await fs.rename(file,file+'.1');
  if(size>maxBytes){
   const handle=await fs.open(file+'.1','r'),bytes=Buffer.alloc(maxBytes);let length;
   try{length=(await handle.read(bytes,0,maxBytes,size-maxBytes)).bytesRead;}finally{await handle.close();}
   const tail=bytes.subarray(0,length),newline=tail.indexOf(10);await fs.writeFile(file+'.1',newline<0?Buffer.alloc(0):tail.subarray(newline+1));
  }
  await fs.writeFile(file,'');size=0;await prune();
 }
 async function initialize(){
  if(initialized)return;
  try{const s=await fs.lstat(file);if(!s.isFile()){const e=Error('Log is not a regular file');e.code=s.isDirectory()?'EISDIR':'EINVAL';throw e;}size=s.size;}
  catch(e){if(e.code!=='ENOENT')throw e;await fs.writeFile(file,'');size=0;}
  initialized=true;await prune();
 }
 async function pump(){
  try{
   await initialize();
   while(pending.length&&!disabled){
    if(size+pending[0].bytes>maxBytes)await rotate();
    let count=0,bytes=0;
    while(count<pending.length&&size+bytes+pending[count].bytes<=maxBytes&&(count===0||bytes+pending[count].bytes<=batchBytes)){bytes+=pending[count++].bytes;}
    inFlight=pending.splice(0,count);
    await fs.appendFile(file,inFlight.map(e=>e.line).join(''));
    written+=inFlight.length;queuedBytes-=bytes;size+=bytes;inFlight=[];
   }
  }catch(e){disable(e);}
 }
 function start(){if(!running&&pending.length&&!disabled)running=pump().finally(()=>{running=null;if(pending.length&&!disabled)schedule();});return running;}
 function schedule(){if(!scheduled&&!running)scheduled=setImmediate(()=>{scheduled=null;start();});}
 const log=(event,details={})=>{
  attempted++;if(!file||disabled){discard();return;}
  try{
   let line=JSON.stringify({at:new Date().toISOString(),pid:process.pid,...details,event,direction:event,message:details,...(pendingDropped?{dropped:pendingDropped}:{})})+'\n';
   if(Buffer.byteLength(line)>Math.min(16384,maxBytes))line=JSON.stringify({at:new Date().toISOString(),pid:process.pid,event,direction:event,message:{truncated:true,bytes:Buffer.byteLength(line)},...(pendingDropped?{dropped:pendingDropped}:{})})+'\n';
   const bytes=Buffer.byteLength(line);
   if(bytes>maxBytes||queuedBytes+bytes>maxQueueBytes){discard();return;}
   pending.push({line,bytes,drops:pendingDropped});pendingDropped=0;queuedBytes+=bytes;schedule();
  }catch(e){disable(e,1);}
 };
 log.file=file;log.stats=stats;
 log.flush=async()=>{
  while(pending.length||running){if(scheduled){clearImmediate(scheduled);scheduled=null;}await(start()??running);}
  if(initialized&&!disabled)try{await prune();}catch(e){disable(e);}
  return stats();
 };
 log.count=(event,key,details={})=>{key=String(key).slice(0,160);const identity=event+':'+key,old=counters.get(identity);if(old){old.count++;return;}if(counters.size>=128){attempted++;discard();return;}counters.set(identity,{event,key,count:1});log(event,{...details,count:1});};
 log.flushCounts=async()=>{
  const rows=[...counters.values()];for(let i=0;i<rows.length;i+=16)log('log-counters',{counters:rows.slice(i,i+16)});
  await log.flush();if(pendingDropped&&file&&!disabled){log('log-dropped',{totalDropped:dropped});await log.flush();}return stats();
 };
 return log;
}
export function acpSummary(message){
 const p=message.params,u=p?.update;
 return {id:message.id,method:message.method,...(p?{params:{sessionId:p.sessionId,...(u?{update:{sessionUpdate:u.sessionUpdate,messageId:u.messageId,toolCallId:u.toolCallId,status:u.status,textLength:u.content?.text?.length??0}}:{})}}:{}),result:message.result?{sessionId:message.result.sessionId,stopReason:message.result.stopReason}:undefined,error:message.error?{code:message.error.code}:undefined,bytes:Buffer.byteLength(JSON.stringify(message))};
}
