import fs from 'node:fs';import path from 'node:path';import {atomicJson} from './registration.mjs';
import {provisionalTitle} from './provisional-title.mjs';
const read=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;return null;}};
async function migrate(file){const state=read(file);if(state?.defaultTitle===null&&state.manual===true&&!state.lastAuto)await atomicJson(file,{...state,manual:false});}
async function firstPromptTitle(client,agentId){
 let cursor;
 do{const page=await client.fetchAgentTimeline(agentId,{direction:'after',limit:50,...(cursor?{cursor}:{})});const first=page.entries.find(e=>e.item.type==='user_message');if(first)return provisionalTitle(first.item.text);
  if(!page.hasNewer)return null;const next=page.endCursor;if(!next||JSON.stringify(next)===JSON.stringify(cursor))throw Error('Title timeline cursor did not advance');cursor=next;
 }while(true);
}
// The registry is outside the install tree. Ownership survives bridge/daemon reloads.
export class TitleSync{
 constructor({directory,agentId,log=()=>{}}){if(!/^[a-zA-Z0-9_-]{1,128}$/.test(agentId))throw Error('Invalid title agent');this.file=path.join(directory,'titles',agentId+'.json');this.agentId=agentId;this.log=log;this.ready=migrate(this.file);}
 async apply(client,title){
  if(typeof title!=='string'||!title.trim())return;
  await this.ready;let state=read(this.file);
  if(state?.manual)return;
  const response=await client.fetchAgent(this.agentId);if(response?.error)throw Error(response.error);const agent=response?.agent;if(!agent){if(!this.agentMissingLogged)this.log('title-update-skipped',{agentId:this.agentId,reason:'agent-unavailable'});this.agentMissingLogged=true;return false;}this.agentMissingLogged=false;
  const current=agent.title??null;
  state??={defaultTitle:agent.persistence?.metadata?.title??null};
  const isDefault=!state.lastAuto&&(current===null||current===''||current===state.defaultTitle||current===await firstPromptTitle(client,this.agentId));
  if(current!==state.lastAuto&&!isDefault){
   await atomicJson(this.file,{...state,manual:true});return;
  }
  if(current===title){if(!state.lastAuto)await atomicJson(this.file,{...state,lastAuto:title});return;} // No duplicate public rename.
  await client.updateAgent(this.agentId,{name:title}); // SDK returns void and throws on rejection.
  await atomicJson(this.file,{...state,lastAuto:title});
 }
}
