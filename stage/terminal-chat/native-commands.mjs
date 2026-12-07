import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {withTerminalLease} from './terminal-lease.mjs';
export const retiredTerminalCommand=name=>/^(?:show-terminal|take-over|resume-here)$/i.test(name);
const bridge={'restart-terminal':'对话处理 · 重启终端'};
const valid=list=>Array.isArray(list)&&list.length>0&&list.every(c=>c&&typeof c.name==='string'&&c.name.length>0&&typeof c.description==='string');
function menu(list,fallback){
 const map=new Map();
 for(const command of list){
  if(retiredTerminalCommand(command.name)||['rewind','exit','clear'].includes(command.name))continue;
  const entry=fallback.recommend(command);
  if(entry)map.set(entry.name,entry);
 }
 for(const entry of fallback.customRecommendations)if(!map.has(entry.name))map.set(entry.name,entry);
 for(const [name,description] of Object.entries(bridge))map.set(name,{name,description});
 const commands=[...map.values()];
 return {commands,update:{sessionUpdate:'available_commands_update',availableCommands:commands},route:text=>fallback.route(text)};
}
// Persistent cache and exclusive fetch lock are both below the registry in terminal-chat-state.
export class NativeCommands {
 constructor({directory,fetch,now=Date.now,log=()=>{},timeoutMs=8000,staleMs=30000}){Object.assign(this,{registry:directory,directory:path.join(directory,'command-cache'),fetch,now,log,timeoutMs,staleMs});this.pending=new Map();this.controllers=new Set();this.closed=false;}
 key(cwd){return createHash('sha256').update(path.resolve(cwd).replaceAll('\\','/').toLowerCase()).digest('hex');}
 read(cwd){try{const c=JSON.parse(fs.readFileSync(path.join(this.directory,this.key(cwd)+'.json'),'utf8'));if(c.v!==1||c.key!==this.key(cwd)||!Number.isFinite(c.at)||!valid(c.commands))throw Error('invalid command cache');return c;}catch(e){if(e.code!=='ENOENT')this.log('native-commands-cache-error',{error:String(e)});return null;}}
 open(cwd,{fresh=false,fallback,onUpdate=()=>{}}={}){const cache=this.read(cwd),result=cache?menu(cache.commands,fallback):fallback,age=cache?this.now()-cache.at:Infinity;if(!this.closed&&age>=(fresh?600000:86400000)){const key=this.key(cwd);let task=this.pending.get(key);if(!task){task={listeners:[]};this.pending.set(key,task);task.promise=this.refresh(cwd,cache).then(list=>{if(list&&!this.closed)for(const listener of task.listeners){try{listener(list);}catch(e){this.log('native-commands-publish-error',{error:String(e)});}}}).finally(()=>this.pending.delete(key));}task.listeners.push(list=>{const next=menu(list,fallback);onUpdate(next.update,next);});}return result;}
 async refresh(cwd,cache){let lock,token;const controller=new AbortController();this.controllers.add(controller);const key=this.key(cwd),lockFile=path.join(this.directory,key+'.lock');let timer;
  try{fs.mkdirSync(this.directory,{recursive:true});const end=Date.now()+this.timeoutMs;
   while(lock===undefined){if(this.closed)return null;
    // Serialize reclaim and acquisition, so two bridges cannot remove a new owner's lock.
    await withTerminalLease(this.registry,'commands-'+key,async()=>{
     if(fs.existsSync(lockFile)){const raw=fs.readFileSync(lockFile,'utf8');let owner;try{owner=JSON.parse(raw);}catch{}
      if(Number.isSafeInteger(owner?.pid)&&owner.pid>0&&Number.isFinite(owner.at)&&typeof owner.token==='string'&&this.now()-owner.at>=this.staleMs){let dead=false;try{process.kill(owner.pid,0);}catch(e){dead=e.code==='ESRCH';}
       if(dead&&fs.readFileSync(lockFile,'utf8')===raw){fs.unlinkSync(lockFile);this.log('native-commands-lock-reclaimed',{key,pid:owner.pid,age:this.now()-owner.at});}}
     }
     if(fs.existsSync(lockFile))return;
     token=randomUUID();const tmp=lockFile+'.'+token+'.tmp';
     try{fs.writeFileSync(tmp,JSON.stringify({pid:process.pid,token,at:this.now()}));fs.linkSync(tmp,lockFile);lock=fs.openSync(lockFile,'r');}finally{fs.unlinkSync(tmp);}
    },{waitMs:this.timeoutMs,signal:controller.signal});
    if(lock!==undefined)break;if(Date.now()>=end)throw Error('native command fetch lock timed out');await new Promise(r=>setTimeout(r,Math.min(100,this.timeoutMs)));
    if(!fs.existsSync(lockFile)){const next=this.read(cwd);if(next&&next.at!==cache?.at)return next.commands;}
   }
   const list=await Promise.race([Promise.resolve().then(()=>this.fetch(cwd,controller.signal)),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('native command list timeout'));},this.timeoutMs);})]);if(!valid(list))throw Error('native command list empty or invalid');if(this.closed)return null;
   const file=path.join(this.directory,key+'.json'),tmp=file+'.'+token+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify({v:1,key,at:this.now(),commands:list}));fs.renameSync(tmp,file);}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}this.log('native-commands-refreshed',{key,count:list.length});return list;
  }catch(e){this.log('native-commands-refresh-failed',{key,error:String(e),fallback:cache?'cache':'bridge-menu'});return null;}
  finally{clearTimeout(timer);controller.abort();this.controllers.delete(controller);if(lock!==undefined){fs.closeSync(lock);try{if(JSON.parse(fs.readFileSync(lockFile,'utf8')).token===token)fs.unlinkSync(lockFile);}catch(e){if(e.code!=='ENOENT')this.log('native-commands-lock-error',{error:String(e)});}}}
 }
 async idle(){await Promise.all([...this.pending.values()].map(t=>t.promise));}
 async close(){this.closed=true;for(const c of this.controllers)c.abort();await this.idle();}
}
