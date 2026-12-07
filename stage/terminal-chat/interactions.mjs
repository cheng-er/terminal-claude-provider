import {noticeUpdate} from './server/notice-transformer.mjs';
// Per-request mailbox; coordinator generations and HTTP owners are explicit.
import fs from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {verifiedMaintenanceRun} from './registration.mjs';
import {ownerProcessAlive} from './process-created.mjs';
export const interactionDir=(directory,runId)=>{if(!/^[a-zA-Z0-9_-]{1,128}$/.test(runId))throw Error('Invalid interaction run');return path.join(directory,'interactions',runId);};
const put=(file,row)=>{const tmp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(row));fs.renameSync(tmp,file);};
export function ownerAlive(directory,owner){
 if(!owner)return true; // Legacy rows remain bounded by their deadline.
 return ownerProcessAlive(owner);
}
export function invalidate(file,row,reason){
 const text='已失效',completion={state:'cancelled',reason,statusText:text,body:'',update:{sessionUpdate:'tool_call_update',toolCallId:row.params?.toolCall?.toolCallId,title:text,kind:'other',status:'completed',content:[{type:'content',content:{type:'text',text}}]}};
 const cancelled={...row,state:'cancelled',httpFinished:false,invalidated:true,completion};put(file,cancelled);try{fs.unlinkSync(file.replace(/\.json$/,'.answer'));}catch(e){if(e.code!=='ENOENT')throw e;}return cancelled;
}
function ownedInteraction(row,name,reg){
 return row.id+'.json'===name&&row.context?.sessionId===reg.managedSessionId&&row.context.terminalId===reg.terminalId&&
  row.context.runEpoch===reg.runId&&(row.context.claudeSessionId===reg.sessionId||reg.sessions?.some(s=>s.sessionId===row.context.claudeSessionId));
}
export function interactionRows(directory,runId,{forceOwner,recoverLegacy=false,registration,now=Date.now()}={}){
 if(runId===undefined||runId===null)return [];
 const dir=interactionDir(directory,runId);let names=[];try{names=fs.readdirSync(dir);}catch(e){if(e.code==='ENOENT')return [];throw e;}
 return names.filter(n=>/^[-a-z0-9]+\.json$/i.test(n)).flatMap(n=>{
  const file=path.join(dir,n);
  try{
   if(registration&&[path.dirname(dir),dir,file].some(f=>fs.lstatSync(f).isSymbolicLink()))return [];
   let row=JSON.parse(fs.readFileSync(file,'utf8'));
   if(registration&&!ownedInteraction(row,n,registration))return [];
   if(!row||typeof row!=='object'||!row.context||typeof row.id!=='string'||row.id+'.json'!==n||!['pending','answered','expired','cancelled'].includes(row.state))throw Error('Invalid interaction record');if(row.state==='pending'&&((forceOwner&&row.owner?.token!==forceOwner)||recoverLegacy&&!row.owner||Number.isFinite(row.deadline)&&now>=row.deadline||!ownerAlive(directory,row.owner)))row=invalidate(file,row,'owner_or_deadline_lost');return [row];}
  catch(error){if(error.code==='ENOENT')return [];return [{id:n.slice(0,-5),runId,corrupt:true,state:'blocked',file:n,code:error.code??'INVALID_JSON'}];}
 });
}
export const pendingInteraction=(directory,runId)=>interactionRows(directory,runId).some(r=>r.corrupt||r.state==='pending');
export function recoverInteractions(directory,forceOwner){let runs=[];try{runs=fs.readdirSync(path.join(directory,'interactions'));}catch(e){if(e.code==='ENOENT')return;throw e;}for(const run of runs){
 const registration=verifiedMaintenanceRun(directory,run);
 if(registration)interactionRows(directory,run,{forceOwner,recoverLegacy:true,registration});
}}
function ownedMailbox(dir,sub,reg){
 if(!fs.existsSync(dir))return true;
 const files=fs.readdirSync(dir);
 for(const name of files){
  const file=path.join(dir,name),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1)return false;
  if(sub==='interactions'&&name.endsWith('.answer')&&files.includes(name.slice(0,-7)+'.json'))continue;
  if(!name.endsWith('.json'))return false;
  let row;try{row=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return false;}
  if(!row||!(sub==='interactions'?ownedInteraction(row,name,reg):row.runId===reg.runId&&row.terminalId===reg.terminalId&&row.id+'.json'===name&&row.sessionId===reg.sessionId))return false;
 }
 return true;
}
export function cleanupInteractions(directory,runId,registration){if(!runId)return;interactionDir(directory,runId);for(const sub of ['interactions','notifications']){const root=path.join(directory,sub),dir=path.join(root,runId);if(!path.resolve(dir).startsWith(path.resolve(root)+path.sep)||[root,dir].some(p=>fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink()))throw Error('Interaction directory must be an owned ordinary path');if(registration&&!ownedMailbox(dir,sub,registration))continue;if(sub==='interactions')for(const row of interactionRows(directory,runId).filter(r=>r.corrupt)){const evidence=path.join(directory,'interaction-corrupt',runId);fs.mkdirSync(evidence,{recursive:true});fs.copyFileSync(path.join(dir,row.file),path.join(evidence,randomUUID()+'-'+row.file));}fs.rmSync(dir,{recursive:true,force:true});}}
const sameContext=(a,b)=>['sessionId','terminalId','runEpoch','claudeSessionId'].every(key=>a?.[key]===b?.[key]);
const sameMailbox=(a,b)=>a.id===b.id&&a.owner?.token===b.owner?.token&&sameContext(a.context,b.context);
const matchesAnswer=(answer,row)=>answer?.id===row.id&&answer.ownerToken===row.owner?.token&&
 answer.questionIndex===row.questionIndex&&sameContext(answer.context,row.context);
function readMailbox(file){
 try{return JSON.parse(fs.readFileSync(file,'utf8'));}
 catch(error){if(error.code==='ENOENT')return null;throw error;}
}
function inspectAnswer(file){
 try{return {answer:readMailbox(file)};}catch(error){return {error};}
}
export class InteractionBridge{
 constructor({directory,terminalId,runId,sessionId,requestPermission,withdrawPermission=async()=>{},onDecisionState=()=>{},emit,log=()=>{}}){Object.assign(this,{directory,terminalId,runId,sessionId,requestPermission,withdrawPermission,onDecisionState,emit,log});this.sent=new Set();this.withdrawn=new Set();this.withdrawing=new Set();this.retryAfter=new Map();this.observed=new Map();this.failures=new Map();this.closed=false;}
 decision(row,state,error,evidence){
  try{this.onDecisionState(row,state,error,evidence);}catch(e){this.log('interaction-decision-observer-error',{id:row.id,error:String(e)});}
 }
 answerFailed(row,key,error){
  this.log('interaction-answer-failed',{id:row.id,code:error.code??error.name});
  this.failures.set(key,randomUUID());
  this.sent.delete(key);
  this.decision(row,'failed',error);
  this.emit(noticeUpdate('error','答复未能提交，请在原卡片上重新选择。',undefined,'interaction-answer-failed-'+key));
 }
 async submit(row,key,response){
  const dir=interactionDir(this.directory,this.runId),base=path.join(dir,row.id),file=base+'.answer';
  const current=()=>{
   if(this.closed)return false;
   const live=readMailbox(base+'.json');
   return live?.state==='pending'&&sameMailbox(row,live)&&live.questionIndex===row.questionIndex&&
    (!Number.isFinite(live.deadline)||Date.now()<live.deadline)&&ownerAlive(this.directory,live.owner);
  };
  const answer={id:row.id,context:row.context,ownerToken:row.owner?.token,questionIndex:row.questionIndex,response};
  for(const delay of [0,50,150]){
   if(delay)await new Promise(resolve=>setTimeout(resolve,Math.max(0,Math.min(delay,(row.deadline??Infinity)-Date.now()))));
   const temp=file+'.'+randomUUID()+'.tmp';
   let staged=false;
   try{
    if(!current())return;
    if(!delay)this.decision(row,'pending');
    const fd=fs.openSync(temp,'wx');
    staged=true;
    try{fs.writeFileSync(fd,JSON.stringify(answer));}finally{fs.closeSync(fd);}
    if(!current())return;
    fs.linkSync(temp,file);
    this.decision(row,'durable');
    return;
   }catch(error){
    if(this.closed)return;
    let failure=error;
    if(staged&&error.code==='EEXIST'){
     const existing=inspectAnswer(file);
     if(matchesAnswer(existing.answer,row)){
      this.decision(row,'durable');return;
     }
     if(existing.error)failure=existing.error;
     else if(delay!==150&&(!existing.answer||existing.answer.id===row.id&&existing.answer.questionIndex<row.questionIndex))continue;
    }
    if(delay!==150&&['EBUSY','EPERM','EAGAIN'].includes(failure.code))continue;
    this.answerFailed(row,key,failure);
    await this.poll();
    return;
   }finally{
    if(staged)try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')this.log('interaction-answer-cleanup-error',{id:row.id,code:error.code});}
   }
  }
 }
 async poll(){
  if(this.closed)return;
  for(const row of interactionRows(this.directory,this.runId))try{
   if(row.corrupt){const key='corrupt:'+row.id;if(!this.sent.has(key)){this.sent.add(key);this.log('interaction-row-corrupt',{runId:this.runId,file:row.file,code:row.code});this.emit(noticeUpdate('error','审批记录无法读取，消息投递已暂停。请用 /restart-terminal 重开终端。',undefined,'interaction-corrupt-'+this.runId+'-'+row.id));}continue;}
   if(row.context.terminalId!==this.terminalId||row.context.runEpoch!==this.runId||row.context.sessionId!==this.sessionId)continue;
   const key=row.id+':'+row.questionIndex;
   const previous=this.observed.get(row.id);
   if(previous&&sameMailbox(previous,row)&&(row.questionIndex>previous.questionIndex||row.questionIndex===previous.questionIndex&&row.state!=='pending'&&(row.httpFinished||row.invalidated))){
    this.observed.delete(row.id);
    this.failures.delete(previous.id+':'+previous.questionIndex);
    const consumed=row.questionIndex>previous.questionIndex||row.state==='answered'||row.completion?.reason==='chooser_cancelled';
    this.decision(previous,consumed?'consumed':'withdrawn',undefined,row);
   }
   if(row.state==='pending'&&!this.sent.has(key)){
    this.observed.set(row.id,row);
    const existing=inspectAnswer(path.join(interactionDir(this.directory,this.runId),row.id+'.answer'));
    if(matchesAnswer(existing.answer,row))continue;
    if(existing.error&&!this.failures.has(key))this.answerFailed(row,key,existing.error);
    // The ACP provider prefers its cached tool snapshot over request params.
    // Refresh that same identity before the RPC so saved rules are reviewable.
    if(row.params?.options?.some(option=>option.kind==='allow_always'))this.emit({sessionUpdate:'tool_call_update',...row.params.toolCall});
    const failure=this.failures.get(key),toolCall=failure?{...row.params.toolCall,_meta:{...row.params.toolCall._meta,'terminal-chat/answer-failure':failure}}:row.params.toolCall;
    this.sent.add(key);Promise.resolve().then(()=>!this.closed&&this.requestPermission({...row.params,toolCall,_meta:{'terminal-chat/request-id':row.id,'terminal-chat/question-index':row.questionIndex}})).then(response=>{
     if(!this.closed)return this.submit(row,key,response);
    }).catch(e=>this.log('interaction-rpc-error',{id:row.id,error:String(e)}));
   }
   if(row.state!=='pending'&&(row.httpFinished||row.invalidated)){
    if(row.params&&row.state!=='answered'&&!this.withdrawn.has(row.id)&&!this.withdrawing.has(row.id)&&Date.now()>=(this.retryAfter.get(row.id)??0)){
     this.withdrawing.add(row.id);Promise.resolve().then(()=>this.withdrawPermission(row)).then(done=>{if(done===false){this.retryAfter.set(row.id,Date.now()+1000);return;}this.withdrawn.add(row.id);this.retryAfter.delete(row.id);}).catch(e=>{this.retryAfter.set(row.id,Date.now()+1000);this.log('interaction-withdraw-error',{id:row.id,error:String(e)});}).finally(()=>this.withdrawing.delete(row.id));
    }
    if(!this.sent.has(row.id+':finished')){
     let at=0;if(row.params)try{at=fs.statSync(path.join(interactionDir(this.directory,this.runId),row.id+'.json')).mtimeMs;}catch(error){this.log('interaction-completion-time-unavailable',{id:row.id,error:String(error)});}
     this.sent.add(row.id+':finished');if(row.params)this.emit(row.completion.update,{completion:true,at});if(row.completion.notice)this.emit(row.completion.notice);if(row.completion.error)this.log('interaction-error',{id:row.id,error:row.completion.error});
    }
   }
  }catch(e){this.log('interaction-row-error',{id:row.id,error:String(e)});}
 }
 close(){this.closed=true;}
}
