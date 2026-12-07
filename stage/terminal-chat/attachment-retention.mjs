import path from 'node:path';
import {atomicJson} from './registration.mjs';
import {sweep,isAttachmentAgentId,readRetentionInputs} from './attachments.mjs';

export function retainedArchives(rows,now=Date.now()){
 return [...rows].sort((a,b)=>b.at-a.at||a.n.localeCompare(b.n)).filter((r,i)=>i<500&&r.at>=now-7776000000);
}
export async function cleanupAttachments(directory,{records=[],bindings={},retiredAgentIds=[],now=Date.now(),log=()=>{}}={}){
 const root=path.join(directory,'attachments'),file=path.join(directory,'attachment-retention.json');
 const inputs=await readRetentionInputs(root,file);
 if(!inputs)return {removed:[]};
 const {dirs,index}=inputs;
 if(index?.v!==1||!index.agents||typeof index.agents!=='object'||Array.isArray(index.agents))throw Error('附件保留记录格式无效');
 const existing=new Map(dirs.filter(d=>d.isDirectory()&&!d.isSymbolicLink()&&isAttachmentAgentId(d.name)).map(d=>[d.name.toLowerCase(),d.name]));
 const protectedIds=new Set(Object.values(bindings).filter(b=>b?.managed!==true&&isAttachmentAgentId(b?.agentId)).map(b=>b.agentId.toLowerCase()));
 for(const [id,row] of Object.entries(index.agents)){
  if(row?.managed!==true||typeof row.retired!=='boolean'||row.retired&&row.verified!==true)protectedIds.add(id.toLowerCase());
 }
 const original=JSON.stringify(index);
 const setStatus=(agentId,retired)=>{
  if(!isAttachmentAgentId(agentId))return;
  const id=agentId.toLowerCase();
  if(existing.has(id)&&!protectedIds.has(id)){
   Object.defineProperty(index.agents,id,{value:{managed:true,verified:true,retired},enumerable:true,writable:true,configurable:true});
  }
 };
 for(const id of retiredAgentIds)setStatus(id,true);
 for(const b of records)if(b.v===1&&/^terminal-[a-zA-Z0-9-]+$/.test(b.acpSessionId??''))setStatus(b.agentId,false);
 const eligible=new Set(),keep=[];
 for(const [id,name] of existing){
  const row=Object.hasOwn(index.agents,id)?index.agents[id]:null;
  if(protectedIds.has(id)||row?.verified!==true||row.managed!==true||typeof row.retired!=='boolean')continue;
  eligible.add(id);
  if(!row.retired)keep.push(name);
 }
 if(JSON.stringify(index)!==original)await atomicJson(file,index);
 if(!eligible.size)return {removed:[]};
 const result=await sweep({root,eligibleAgentIds:eligible,keepAgentIds:keep,olderThanMs:0,now:()=>now,log});
 if(result.removed.length){
  for(const id of result.removed)delete index.agents[id.toLowerCase()];
  await atomicJson(file,index);
 }
 return result;
}
