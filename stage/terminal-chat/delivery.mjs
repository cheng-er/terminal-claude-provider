import {atomicJsonSync,validRegistrationId,verifiedMaintenanceRun} from './registration.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {archived,withTerminalLease} from './terminal-lease.mjs';
import {routeCommand,commandNotice,PARAMETER_FORMS} from './commands.mjs';
import {compactionTitle} from './local-command.mjs';
import {noticeUpdate} from './server/notice-transformer.mjs';
import {cleanPromptBody,echoNeedle,pasteEchoSeen,TEXT_VERSION} from './prompt-text.mjs';
import {buildPromptText} from './attachments.mjs';
import {deliveryReceiptRank,EXACT_RECEIPT,isEnqueueReceipt,transcriptReceipt} from './delivery-receipt.mjs';
import {isTranscriptSummary} from './pasted-content.mjs';
const isCompactCmd=e=>/^\/compact(?:\s|$)/.test(e.body?.trim());
const compactionStarted=e=>e.startOffset!==undefined||e.attemptAt!==undefined||['writing','verifying','delivered','unverified'].includes(e.state);

export const FAST_RECEIPT_MS=3000;
export const defaults={agentMessages:'allow',sourceWindowMs:600000,sourceLimit:6,conversationWindowMs:3600000,conversationLimit:30,pauseMs:1800000};
export function runtime(directory){
 try{const local=path.join(directory,'terminal-chat-runtime.json'),file=process.env.TERMINAL_CHAT_RUNTIME??(fs.existsSync(local)?local:path.join(path.dirname(directory),'terminal-chat-runtime.json'));const c=JSON.parse(fs.readFileSync(file,'utf8'));const r={...defaults,agentMessages:c.agentMessages==='block'?'block':'allow'};
 for(const k of Object.keys(defaults).filter(k=>k!=='agentMessages'))if(Number.isFinite(c[k])&&c[k]>0)r[k]=c[k];return r;
 }catch{return {...defaults};}
}
export const sanitize=s=>String(s).replace(/\r\n?/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'');
const decode=s=>/[<>]|&(?!amp;|lt;|gt;|quot;|apos;)/.test(s)?null:s.replace(/&(amp|lt|gt|quot|apos);/g,(_,e)=>({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[e]);
export function parseMessage(raw){
 const human={human:true,kind:'human',source:'human',body:sanitize(raw),display:raw};
 if(!raw.trimStart().startsWith('<paseo-system'))return human;
 const scheduled=/^<paseo-system>\n([\s\S]*)\n<\/paseo-system>$/.exec(raw);
 if(scheduled)return {human:false,kind:'scheduled',source:'scheduled',body:'【Paseo 定时任务】\n'+sanitize(scheduled[1]),display:raw};
 const m=/^<paseo-system((?:\s+[a-z-]+="[^"<>]*")+)>\n([\s\S]*)\n<\/paseo-system>$/.exec(raw),a=new Map();let valid=!!m;
 if(m)for(const [,k,v]of m[1].matchAll(/\s+([a-z-]+)="([^"<>]*)"/g)){if(a.has(k)||decode(v)===null)valid=false;a.set(k,decode(v));}
 const body=m?decode(m[2]):null;
 valid&&=body!==null&&a.get('version')==='1'&&!!a.get('message-id');
 const kind=a.get('kind'),id=a.get('source-agent-id'),title=sanitize(a.get('source-agent-title')??'未命名').replace(/\s+/g,' '),event=a.get('event');
 if(valid&&kind==='user-message'&&!a.has('source-agent-id')&&!a.has('event'))return {...human,body:sanitize(body)};
 if(valid&&id&&(kind==='agent-message'||(kind==='agent-notification'&&['finished','errored','permission-required','closed'].includes(event)))){
  const header=kind==='agent-message'?`【来自 Paseo 智能体「${title}」${sanitize(id).slice(0,8)}】`:`【Paseo 通知：${event}｜${title}】`;
  return {human:false,kind,source:id,body:header+'\n'+sanitize(body),display:raw};
 }
 return {human:false,kind:'unknown',source:'unknown',body:'【来自 Paseo 智能体：来源不明】\n'+sanitize(raw),display:raw};
}
function parsePromptBox(lines){
 const cleaned=lines.map(l=>String(l).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'').trimEnd());
 while(cleaned.length&&!cleaned.at(-1).trim())cleaned.pop();
 const tail=cleaned.slice(-30);
 const borders=tail.map((l,i)=>/^\s*[─━]{8,}\s*$/u.test(l)?i:-1).filter(i=>i>=0),bottom=borders.at(-1),top=borders.at(-2);
 const area=top===undefined?[]:tail.slice(top+1,bottom),footer=bottom===undefined?tail:tail.slice(bottom+1);
 const structure=bottom!==undefined&&tail.length-bottom<=8&&area.length>0&&/^\s*❯(?:\s|$)/u.test(area[0]);
 return {cleaned,tail,top,area,footer,structure};
}
export function terminalState({lines,ended=false,present=true}){
 if(ended||!present)return {ready:false,reason:'ended'};
 if(!Array.isArray(lines))return {ready:false,reason:'no-capture'};
 const {tail,top,area,footer,structure}=parsePromptBox(lines);
 const visible=(structure?[...area,...footer]:tail.slice(-16)).join('\n');
 if(/Showing detailed transcript|ctrl\+o to (?:collapse|exit)/i.test(visible))return {ready:false,reason:'transcript-view'};
 const statusBar=/^\s*⏵⏵.*\baccept edits on\b.*\(shift\+tab to cycle\)/i,menuText=visible.split('\n').filter(line=>!statusBar.test(line)).join('\n');
 if(/^\s*❯\s*\d+[.)]/mu.test(menuText)||/Review your answers|Enter to select|Esc to cancel|Allow this|Do you want to proceed|auto-accept edits|^\s*(?:❯\s*)?\d+[.)][^\n]*\baccept edits\b/im.test(menuText))return {ready:false,reason:'menu'};
 if(!structure||footer.some(l=>/^\s*(?:PS\s+.*>|[A-Za-z]:\\.*>|[$#](?:\s|$))/.test(l)))return {ready:false,reason:'no-prompt'};
 const above=top===undefined?'':tail.slice(Math.max(0,top-6),top).join(' ');
 const busy=/esc to\b/i.test(footer.join('\n'))||(/…/.test(above)&&/(?:\b\d+[sm]\b|\bthinking\b|\bthought\b|\btokens\b|\beffort\b)/i.test(above));
 if(area[0].replace(/^\s*❯\s*/u,'').trim()||area.slice(1).some(l=>l.trim()))return {ready:false,reason:'draft',box:true,busy};
 return {ready:true,reason:'ready',box:true,busy};
}
export function inputBoxArea(lines){
 if(!Array.isArray(lines))return [];
 const {cleaned,area,structure}=parsePromptBox(lines);
 return structure?area:cleaned;
}
export function promptDraft(lines,frame){
 if(frame.reason!=='draft')return undefined;
 const {area}=parsePromptBox(lines);
 return area.length&&area.slice(1).every(l=>!l.trim())?area[0].replace(/^\s*❯[ \u00a0]?/u,''):undefined;
}
export async function stableExitDraft(inspect,{now=Date.now,pause=ms=>new Promise(r=>setTimeout(r,ms)),assertCurrent=async()=>{},timeoutMs=3000}={}){
 const end=now()+timeoutMs;let count=0,frame;
 do{
  await assertCurrent();frame=await inspect();
  if(frame.ended||frame.processExited||frame.present===false)return {...frame,exitDraftStable:false};
  count=frame.promptText==='/exit'&&!frame.busy&&!frame.menu?count+1:0;
  if(count>=3)return {...frame,exitDraftStable:true};
  if(now()>=end)break;await pause(Math.min(50,end-now()));
 }while(now()<=end);
 return {...frame,exitDraftStable:false};
}
function inspectInputBox(lines){
 const state=terminalState({lines});
 if(state.box!==true||state.busy!==false||(state.reason!=='ready'&&state.reason!=='draft'))return {idle:false,empty:false,state,area:[],textLines:[],text:'',lineCount:0};
 const area=inputBoxArea(lines);
 const empty=state.reason==='ready';
 const textLines=empty?[]:area.map((l,i)=>i===0?l.replace(/^\s*❯[ \u00a0]?/u,''):l.replace(/^  /,''));
 return {idle:true,empty,state,area,textLines,text:textLines.join('\n'),lineCount:Math.max(1,area.length)};
}
function sameBoxText(a,b){
 return a.text===b.text&&a.textLines.length===b.textLines.length&&a.textLines.every((line,i)=>line===b.textLines[i]);
}
function isMonotonicBoxText(prevLines,currLines){
 const prevText=prevLines.join('\n'),currText=currLines.join('\n');
 if(currText.length>prevText.length)return false;
 if(currText===prevText)return true;
 if(currLines.length>prevLines.length)return false;
 let j=0;
 for(const line of currLines){
  while(j<prevLines.length&&!prevLines[j].includes(line))j++;
  if(j>=prevLines.length)return false;
  j++;
 }
 return true;
}
const reasons={menu:'菜单或确认框',draft:'输入框里有内容','transcript-view':'详细记录视图','no-prompt':'看不到输入框（可能已退回 shell）','no-capture':'无法截取画面',ended:'终端里的 Claude 已退出'};
const active=e=>['queued','writing','verifying'].includes(e.state);
const hasWriteOffset=e=>Number.isSafeInteger(e.startOffset)&&e.startOffset>=0;
const transcriptIdentity=stat=>[stat.dev,stat.ino,stat.birthtimeNs].join(':');
const receiptDeadlinePassed=(e,scanAt)=>scanAt>e.verifyDeadline;
const unresolvedReceipt=e=>['writing','verifying','unverified'].includes(e.state)&&!e.recordId&&typeof e.sessionId==='string'&&e.sessionId&&typeof e.body==='string';
const awaitingReceipt=e=>!e.transcriptInvalidated&&unresolvedReceipt(e);
const receiptDecoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const validReceiptId=id=>typeof id==='string'&&/\S/u.test(id);
const precedesWrite=(at,e)=>Number.isFinite(at)&&Number.isFinite(e.attemptAt)&&at<e.attemptAt;
function receiptInWindow(e,at,{allowQueueExtension=false}={}){
 const deadline=allowQueueExtension&&e.claudeQueuedAt!==undefined?e.verifyDeadline:e.writtenVerifyDeadline;
 return Number.isFinite(e.writtenVerifyDeadline)&&Number.isFinite(e.attemptAt)&&at>=e.attemptAt&&at<=deadline;
}
function addReceiptCandidate(candidates,key,uuid,rank,competingRank){
 if(!rank&&!competingRank)return;
 const known=candidates.get(key);
 candidates.set(key,{uuid,rank:Math.max(rank,known?.rank??0),competingRank:Math.max(competingRank,known?.competingRank??0)});
}
function preferredReceipt(candidates,{preferExact=false}={}){
 const eligible=[...candidates.values()].filter(x=>x.rank>0&&x.rank>=x.competingRank);
 // Raw equality takes precedence for a delivery. Every other observed
 // representation needs a single possible UUID, including enqueue events.
 if(preferExact&&eligible.some(x=>x.rank===EXACT_RECEIPT))return eligible.find(x=>x.rank===EXACT_RECEIPT&&x.rank>x.competingRank);
 if(eligible.length===1&&eligible[0].rank>eligible[0].competingRank)return eligible[0];
}
const terminalStateName=e=>['delivered','expired','cancelled','unverified'].includes(e.state);
const label=e=>e.state==='cancelled'&&e.reason==='Claude 已退出'?'Claude 已退出':e.state==='verifying'&&e.claudeQueuedAt!==undefined?'已排队，Claude 这一轮结束后处理':({queued:'排队中',writing:'写入中',verifying:'已写入，等核实',delivered:'已送达',expired:'作废',cancelled:'已取消',unverified:'未核实'})[e.state]??e.state;
const progressLabel=e=>({queued:'排队',writing:'送入中',verifying:'送入中',delivered:'已送达',expired:'已作废',cancelled:'已取消',unverified:'未核实'})[e.state]??e.state;
const preview=e=>Array.from(String(e?.display??e?.body??'').replace(/\s+/g,' ').trim()).slice(0,20).join('');
const slim=e=>({id:e.id,display:e.display,body:e.body,textVersion:e.textVersion,echoMissing:e.echoMissing,sessionId:e.sessionId,createdAt:e.createdAt,state:e.state,reason:e.reason,finishedAt:e.finishedAt,startOffset:e.startOffset,attemptAt:e.attemptAt,recordId:e.recordId,cardSnapshot:e.cardSnapshot,cardClosed:e.cardClosed,receiptPolicy:e.receiptPolicy,receiptVisible:e.receiptVisible,progressFor:e.progressFor,compactionTitle:e.compactionTitle,compactionRecordId:e.compactionRecordId,compactionIncomplete:e.compactionIncomplete});
export function deliveryDeletionEligible(directory,runId){
 if(!validRegistrationId(runId))return false;
 const read=file=>JSON.parse(fs.readFileSync(path.join(directory,file),'utf8'));
 const optional=file=>{try{return read(file);}catch(e){if(e.code==='ENOENT')return undefined;throw e;}};
 const names=sub=>{try{return fs.readdirSync(path.join(directory,sub)).filter(n=>n.endsWith('.json'));}catch(e){if(e.code==='ENOENT')return [];throw e;}};
 const endedCleanly=row=>row.ended===true&&typeof row.endReason==='string'&&!!row.endReason&&!['clear','resume'].includes(row.endReason);
 try{
  let ownerId=runId,reg=optional('runs/'+runId+'.json');
  if(reg===undefined&&runId.endsWith('-exit')){ownerId=runId.slice(0,-5);reg=read('runs/'+ownerId+'.json');}
  const state=read('bindings.json');
  if(!reg||reg.v!==1||reg.runId!==ownerId||!validRegistrationId(reg.terminalId)||!endedCleanly(reg))return false;
  if(state.v!==1||!state.bindings||typeof state.bindings!=='object'||Array.isArray(state.bindings)||state.history!==undefined&&!Array.isArray(state.history))return false;
  let archiveConfirmed=false;
  for(const [terminalId,b]of [...Object.entries(state.bindings),...(state.history??[]).map(r=>[r.terminalId,r])]){
   if(b.runId===ownerId){if(terminalId!==reg.terminalId||b.archived!==true)return false;archiveConfirmed=true;}
  }
  const current=optional(reg.terminalId+'.json');
  if(current&&(current.v!==1||current.terminalId!==reg.terminalId||!current.runId||current.runId===ownerId&&!endedCleanly(current)))return false;
  for(const name of names('managed')){
   const b=read('managed/'+name);
   if(b.runId===ownerId){if(b.terminalId!==reg.terminalId||b.state!=='archived'||b.nativeArchived!==true)return false;archiveConfirmed=true;}
  }
  const ownedIds=new Set([ownerId,runId]);
  if(optional('runs/'+ownerId+'-exit.json')===undefined)ownedIds.add(ownerId+'-exit');
  for(const sub of ['delivery','delivery-replay'])for(const name of names(sub)){
   const ledger=read(sub+'/'+name),ledgerId=name.slice(0,-5),owned=ownedIds.has(ledgerId);
   if(owned&&(ledger.v!==1||!Array.isArray(ledger.entries)||ledger.runId!==undefined&&ledger.runId!==ledgerId||ledger.terminalId!==undefined&&ledger.terminalId!==reg.terminalId))return false;
   for(const e of ledger.entries??[])if((owned||ownedIds.has(e.runId))&&!(['delivered','expired','cancelled'].includes(e.state)||archiveConfirmed&&(e.state==='unverified'||e.state==='verifying'&&Number.isFinite(e.verifyDeadline)&&e.verifyDeadline<Date.now())))return false;
  }
  return true;
 }catch{return false;}
}
export function cleanupDeliveryFiles(directory,{runId,olderThanMs}={}){
 const removed=[];
 for(const sub of ['delivery','delivery-replay']){
  const dir=path.join(directory,sub);
  if(runId&&deliveryDeletionEligible(directory,runId))try{fs.unlinkSync(path.join(dir,runId+'.json'));removed.push(sub+'/'+runId+'.json');}catch(e){if(e.code!=='ENOENT')throw e;}
  if(Number.isFinite(olderThanMs)){let names=[];try{names=fs.readdirSync(dir);}catch(e){if(e.code!=='ENOENT')throw e;}
   for(const name of names)if(name.endsWith('.json')){const file=path.join(dir,name);try{if(Date.now()-fs.statSync(file).mtimeMs>olderThanMs&&verifiedMaintenanceRun(directory,name.slice(0,-5),{lifecycle:true})&&deliveryDeletionEligible(directory,name.slice(0,-5))){fs.unlinkSync(file);removed.push(sub+'/'+name);}}catch(e){if(e.code!=='ENOENT')throw e;}}
  }
 }
 return removed;
}
export class DeliveryQueue{
 constructor({directory,terminalId,runId,managed=false,inspect,echo,write,emit,inputInvalidated=()=>false,watchWriteConnection,log=()=>{},now=Date.now,verifyMs=20000,pollMs=1000,pause=ms=>new Promise(r=>setTimeout(r,ms)),retainMs=7*24*3600*1000,retainCount=500,archiveCount=2000,lifecycle=false}){
  this.lifecycle=lifecycle;
  this.managed=managed;
  Object.assign(this,{directory,terminalId,runId,inspect,echo,write,emit,inputInvalidated,log,now,verifyMs,pollMs,pause,retainMs,retainCount,archiveCount});
  this.watchWriteConnection=watchWriteConnection;
  this.writeConnections=new WeakMap();
  this.receiptRows=new WeakMap();
  this.dirtyEntries=new WeakSet();
  this.file=path.join(directory,'delivery',`${runId??terminalId}.json`);this.archiveFile=path.join(directory,'delivery-replay',`${runId??terminalId}.json`);this.closed=false;this.running=false;this.paused=false;this.receiptTimers=new Map();this.queuedChecks=new Map();this.endedChecks=new Map();
  try{this.state=JSON.parse(fs.readFileSync(this.file,'utf8'));if(this.state.v!==1||this.state.terminalId!==terminalId||this.state.runId!==runId||!Array.isArray(this.state.entries))throw Error('队列身份无效');}
  catch(e){if(e.code!=='ENOENT')throw e;this.state={v:1,terminalId,runId,entries:[],recordMap:{},rate:{events:[],pausedUntil:0}};}
  try{const a=JSON.parse(fs.readFileSync(this.archiveFile,'utf8'));this.archived=Array.isArray(a.entries)?a.entries:[];}catch(e){if(e.code!=='ENOENT')throw e;this.archived=[];}
  const liveIds=new Set(this.state.entries.map(e=>e.id));
  if(liveIds.size&&this.archived.length)this.archived=this.archived.filter(e=>!liveIds.has(e.id));
  for(const e of this.state.entries){if(['writing','verifying'].includes(e.state)){e.state='verifying';e.recovered=true;if(e.claudeQueuedAt===undefined)e.verifyDeadline=this.now()+verifyMs;}delete e.cardSeq;}
  this.prune();
 }
 allEntries(){
  if(!this.archived.length)return [...this.state.entries];
  const live=new Set(this.state.entries.map(e=>e.id));
  return [...this.archived.filter(e=>!live.has(e.id)),...this.state.entries];
 }
 findEntry(id){return this.state.entries.find(e=>e.id===id)??this.archived.find(e=>e.id===id);}
 saveArchive(entries=this.archived){
  try{atomicJsonSync(this.archiveFile,{v:1,entries},{retry:false});return true;}
  catch(e){this.log('delivery-archive-error',{error:String(e),code:e?.code});return false;}
 }
 prune(){
  const cutoff=this.now()-this.retainMs;
  const terminal=this.state.entries.filter(terminalStateName),keep=[],move=[];
  let over=Math.max(0,terminal.length-this.retainCount);
  for(const e of this.state.entries){
   if(!terminalStateName(e)){keep.push(e);continue;}
   const old=Number.isFinite(e.finishedAt)&&e.finishedAt<cutoff;
   if(old||over>0){if(!old)over--;move.push(e);}else keep.push(e);
  }
  if(move.length){
   const moveIds=new Set(move.map(e=>e.id));
   const nextArchived=[...this.archived.filter(e=>!moveIds.has(e.id)),...move.map(slim)];
   const trimmed=nextArchived.length>this.archiveCount?nextArchived.slice(-this.archiveCount):nextArchived;
   if(this.saveArchive(trimmed)){
    this.archived=trimmed;
    this.state.entries=keep;
   }
  }
  const valid=new Set([...this.state.entries,...this.archived].map(e=>e.id));
  for(const [uuid,id]of Object.entries(this.state.recordMap))if(!valid.has(id))delete this.state.recordMap[uuid];
  const keys=Object.keys(this.state.recordMap);if(keys.length>this.archiveCount)for(const k of keys.slice(0,keys.length-this.archiveCount))delete this.state.recordMap[k];
 }
 save(){
  const cancelled=new Map();
  if(!this.lifecycle&&archived(this.directory,this.terminalId,this.runId))for(const e of this.state.entries.filter(e=>e.state==='queued'))cancelled.set(e,{state:'cancelled',reason:'对话已归档',finishedAt:this.now()});
  const state=cancelled.size?{...this.state,entries:this.state.entries.map(e=>cancelled.has(e)?{...e,...cancelled.get(e)}:e)}:this.state;
  atomicJsonSync(this.file,state,{
   onContention:(attempt,code)=>this.log('delivery-store-contention',{attempt,code}),
   onTempError:error=>this.log('delivery-temp-cleanup-error',{error:String(error)}),
  });
  this.dirtyEntries=new WeakSet();
  for(const [entry,changes] of cancelled){Object.assign(entry,changes);this.project(()=>this.render(entry,{force:true}));}
 }
 project(render){try{render();}catch(error){this.log('delivery-projection-error',{error:String(error)});}}
 progressText(e){
  const ids=e.progressFor??[];
  if(!ids.length)return '';
  return '\n前面转入的消息：\n'+ids.map((id,i)=>{const x=this.findEntry(id);return '#'+(i+1)+'「'+(x?preview(x):id)+'」：'+(x?progressLabel(x):'已取消');}).join('\n');
 }
 clearReceiptTimer(e){clearTimeout(this.receiptTimers.get(e.id));this.receiptTimers.delete(e.id);}
 receiptNeeded(e){
  if(e.receiptPolicy!=='defer-text-v1'||e.receiptVisible||e.cardSnapshot)return true;
  if(e.state==='delivered')return false;
  return !active(e)||e.claudeQueuedAt!==undefined||e.progressFor?.length||this.now()-e.createdAt>=FAST_RECEIPT_MS||e.state==='queued'&&e.reason!=='等待检查终端';
 }
 render(e,{title=null,text=null,status=null,silent=false,force=false,reconciled=false}={}){
  if(e.cardClosed&&!force)return;
  if(!this.receiptNeeded(e)&&!title&&!reconciled){
   if(active(e)&&!this.closed&&!this.receiptTimers.has(e.id)){
    const timer=setTimeout(()=>{this.receiptTimers.delete(e.id);this.card(e);},Math.max(1,FAST_RECEIPT_MS-(this.now()-e.createdAt)));
    timer.unref?.();this.receiptTimers.set(e.id,timer);
   }
   if(!active(e))this.clearReceiptTimer(e);
   return;
  }
  this.clearReceiptTimer(e);
  if(e.receiptPolicy==='defer-text-v1')e.receiptVisible=true;
  const compact=/^\/compact(?:\s|$)/.test(e.body?.trim());
  if(compact&&e.compactionTitle){title=e.compactionTitle;text=title;status='completed';}
  else if(compact&&e.compactionIncomplete){title='压缩未完成，请查看终端';text=title;status='failed';}
  else if(compact&&!title&&['writing','verifying','delivered'].includes(e.state)){title='正在压缩上下文…';text=title;status='in_progress';}
  const l=label(e),body=text??(l+(e.reason&&e.reason!==l?'：'+e.reason:'')+(e.state==='unverified'&&e.claudeQueuedAt===undefined?'\n可能留在输入框里，请到终端看一眼':'')+this.progressText(e));
  const u={sessionUpdate:'tool_call_update',toolCallId:'delivery-'+e.id,title:'送入终端 · '+(title??l+(e.reason&&e.reason!==l?'（'+e.reason+'）':'')),kind:'other',status:status??(active(e)?'in_progress':['delivered','cancelled'].includes(e.state)?'completed':'failed'),rawInput:{messageId:e.id,source:e.source,...(reconciled?{reconciled:true}:{}),...(e.claudeQueuedAt!==undefined?{claudeQueued:true}:{})},content:[{type:'content',content:{type:'text',text:body}}]};
  if(e.compactionTitle||e.compactionIncomplete||title==='正在压缩上下文…'){u.title=title;u.content=[{type:'content',content:{type:'text',text:title}}];u.rawInput.compaction=true;}
  e.cardSnapshot=u;
  if(!silent&&(!e.cardClosed||force))this.emit(u);
  return true;
 }
 card(e,opts={}){this.render(e,opts);this.save();}
 refreshProgress(id){for(const owner of this.state.entries)if(!owner.cardClosed&&owner.progressFor?.includes(id))this.card(owner);}
 replayEntry(e){if(e.receiptPolicy==='defer-text-v1'&&!e.cardSnapshot&&this.render(e,{silent:true})){if(this.archived.includes(e))this.saveArchive();else this.save();}if(!e.compactionTitle&&/^\/compact(?:\s|$)/.test(e.body?.trim())&&(e.compactionIncomplete&&!compactionStarted(e)||e.cardClosed&&e.cardSnapshot?.status==='in_progress')){if(compactionStarted(e))e.compactionIncomplete=true;else delete e.compactionIncomplete;this.render(e,{force:true,silent:true});if(this.archived.includes(e))this.saveArchive();else this.save();}this.emit({sessionUpdate:'user_message_chunk',messageId:e.id,content:{type:'text',text:e.display}});if(e.cardSnapshot)this.emit(e.cardSnapshot);}
 replay({onlyUnmatched=false}={}){for(const e of this.allEntries()){if(onlyUnmatched&&e.recordId&&this.state.recordMap[e.recordId]===e.id)continue;this.replayEntry(e);}}
 freezeWritten(ids){for(const e of this.state.entries.filter(e=>ids.includes(e.id)&&!e.cardClosed&&(['writing','verifying'].includes(e.state)||e.state==='delivered'&&!e.compactionTitle&&/^\/compact(?:\s|$)/.test(e.body?.trim())))){if(!e.compactionTitle&&/^\/compact(?:\s|$)/.test(e.body?.trim()))e.compactionIncomplete=true;e.cardClosed=true;this.card(e,{force:true,title:'已写入终端，结果见对话记录',status:'completed'});}this.save();}
 closeCards(ids){for(const e of this.state.entries.filter(e=>ids.includes(e.id)&&!e.cardClosed)){if(compactionStarted(e)&&!e.compactionTitle&&/^\/compact(?:\s|$)/.test(e.body?.trim())){e.compactionIncomplete=true;e.cardClosed=true;this.render(e,{force:true});continue;}if(e.state==='queued')this.settle(e,'cancelled');else if(['writing','verifying'].includes(e.state)){e.cardClosed=true;this.card(e,{force:true,title:'已写入终端，结果见对话记录',status:'completed'});}e.cardClosed=true;}this.save();}
 freezeQueued(ids){for(const e of this.state.entries.filter(e=>ids.includes(e.id)&&e.state==='queued'&&!e.cardClosed)){e.cardClosed=true;this.card(e,{force:true,title:'已暂停：有新消息就转过去继续送，否则取消',text:'结果见最新一张卡或下方说明',status:'completed'});}this.save();}
 transfer(ids,ownerId){
  const moved=this.state.entries.filter(e=>ids.includes(e.id)&&e.state==='queued');
  for(const e of moved){e.cardClosed=true;this.render(e,{force:true,title:'已转入下一条消息继续送，进度见最新一张卡',status:'completed',silent:true});}
  const owner=this.findEntry(ownerId);
  if(owner){const ordered=this.state.entries.filter(e=>ids.includes(e.id)).map(e=>e.id);owner.progressFor=[...new Set([...(owner.progressFor??[]),...ordered,owner.id])];if(!owner.cardClosed)this.render(owner);}
  this.save();return moved.map(e=>e.id);
 }
 stopPending(ids){
  const canceled=this.state.entries.filter(e=>ids.includes(e.id)&&e.state==='queued');
  for(const e of canceled){e.state='cancelled';e.reason='已取消';e.finishedAt=this.now();e.cardClosed=true;this.render(e,{force:true,title:'已取消',text:'已取消',status:'failed',silent:true});}
  this.save();return {count:canceled.length,previews:canceled.map(preview)};
 }
 cancelEntries(ids,reason=''){for(const e of this.state.entries.filter(e=>ids.includes(e.id)&&e.state==='queued'))this.settle(e,'cancelled',reason);}
 cancelPending(ids,reason=''){return this.stopPending(ids);}
 cancelQueued(reason='对话程序重启'){const queued=this.state.entries.filter(e=>e.state==='queued');for(const e of queued)this.settle(e,'cancelled',reason);return queued.length;}
 enqueue({prompt=[],messageId,attachmentPaths=[]},turnId){
  const raw=prompt.filter(b=>b.type==='text').map(b=>b.text??'').join('\n'),image=attachmentPaths.length>0||prompt.some(b=>b.type==='image');
  const parts=raw.split(/(?<=<\/paseo-system>)\n+(?=<paseo-system )/);
  if(attachmentPaths.length&&parts.length!==1)throw Error('多来源批量消息不能共用一组附件');
  const before=this.state,rate={...before.rate},entries=[...before.entries],result=[],added=[],retried=new Set();
  const cfg=runtime(this.directory),now=this.now();
  let rateNotice,pauseUntil;
  for(const [i,part]of parts.entries()){
   const parsed=parseMessage(part),id=parts.length===1?(messageId??randomUUID()):(part.match(/message-id="([^"]+)"/)?.[1]??messageId+'-'+i);
   const old=entries.find(e=>e.id===id)??this.archived.find(e=>e.id===id);
   const retry=old?.state==='cancelled'&&old.startOffset===undefined&&old.attemptAt===undefined&&
    old.recordId===undefined&&old.reason!=='Claude 已退出';
   if(old&&!retry){result.push(old);continue;}
   if(parsed.human||rate.pausedUntil&&rate.pausedUntil<=now){rate.pausedUntil=0;rate.events=[];}
   rate.events=rate.events.filter(x=>now-x.at<cfg.conversationWindowMs);
   const cleaned=cleanPromptBody(parsed.body);
   const body=cleaned.startsWith('!')?' '+cleaned:cleaned;
   const e={...parsed,id,image,textVersion:TEXT_VERSION,echoMissing:false,body:buildPromptText(body,attachmentPaths),attachmentPaths,createdAt:now,state:'queued',reason:'等待检查终端',...(turnId?{turnId}:{})},route=routeCommand(cleaned,{managed:this.managed});
   if(route){e.state='expired';e.reason=commandNotice(route);}
   else if(Array.from(e.body).length>20000){e.state='expired';e.reason='超过 20000 字';}
   else if(image&&!attachmentPaths.length){e.state='expired';e.reason='图片尚未保存，不能发送；请重新附图';}
   else if(!e.body.trim()||(!parsed.human&&!part.trim())){e.state='expired';e.reason='没有可发送的文字';}
   else if(!parsed.human&&cfg.agentMessages==='block'){e.state='expired';e.reason='智能体消息已关闭';}
   else if(!parsed.human){
    if(!rate.pausedUntil&&(rate.events.filter(x=>x.source===e.source&&now-x.at<cfg.sourceWindowMs).length>=cfg.sourceLimit||rate.events.length>=cfg.conversationLimit)){
     rate.pausedUntil=pauseUntil=now+cfg.pauseMs;
     rateNotice=noticeUpdate('warning','自动消息过多，转发已暂停。可以手动发一条消息，或等 30 分钟恢复。',undefined,'rate-'+id);
    }
    if(rate.pausedUntil){e.state='expired';e.reason='频率保护';}else rate.events.push({source:e.source,at:now});
   }
   if(parsed.human&&!image&&!/^\s*\//.test(e.body)&&e.state==='queued'){
    e.receiptPolicy='defer-text-v1';
    if(entries.some(active))e.receiptVisible=true;
   }
   if(retry){
    const index=entries.indexOf(old);if(index>=0)entries.splice(index,1);
    if(this.archived.includes(old))retried.add(old);
   }
   entries.push(e);added.push(e);result.push(e);
  }
  const rejected=result.find(e=>e.state!=='queued');
  const next=rejected
   ? rateNotice?{...before,rate:{...before.rate,pausedUntil:pauseUntil}}:before
   : added.length?{...before,entries,rate}:before;
  if(next!==before){
   this.state=next;
   try{this.save();}catch(error){this.state=before;throw error;}
  }
  if(rateNotice)this.project(()=>this.emit(rateNotice));
  if(rejected){
   for(const entry of added)if(entry.state==='queued'){entry.state='expired';entry.reason=rejected.reason||'批量消息未通过入队检查';}
   return result;
  }
  if(retried.size){this.archived=this.archived.filter(e=>!retried.has(e));this.project(()=>this.saveArchive());}
  for(const e of result)this.project(()=>this.card(e));
  this.kick();return result;
 }
 settle(e,state,reason='',{onRollback}={}){
  const prev={
   state:e.state,
   hasReason:'reason'in e,reason:e.reason,
   hasFinished:'finishedAt'in e,finishedAt:e.finishedAt,
   hasReceipt:'receiptVisible'in e,receiptVisible:e.receiptVisible,
   hasCard:'cardSnapshot'in e,cardSnapshot:e.cardSnapshot,
  };
  const wasTerminal=terminalStateName(e),reconciled=e.state==='unverified'&&state==='delivered'||state==='cancelled'&&reason==='Claude 已退出';
  const silent=e.cardClosed&&!reconciled&&e.claudeQueuedAt===undefined;
  if(state==='delivered'&&active(e)&&e.receiptPolicy==='defer-text-v1'&&this.now()-e.createdAt>=FAST_RECEIPT_MS)e.receiptVisible=true;
  e.state=state;e.reason=reason;e.finishedAt=this.now();
  const emitted=[],owners=[],prevEmit=this.emit;
  this.emit=u=>emitted.push(u);
  try{
   this.render(e,{silent,force:true,reconciled});
   for(const owner of this.state.entries){
    if(owner!==e&&!owner.cardClosed&&owner.progressFor?.includes(e.id)){
     owners.push({owner,hasCard:'cardSnapshot'in owner,cardSnapshot:owner.cardSnapshot,hasReceipt:'receiptVisible'in owner,receiptVisible:owner.receiptVisible});
     this.render(owner);
    }
   }
   this.save();
  }catch(error){
   e.state=prev.state;
   if(prev.hasReason)e.reason=prev.reason;else delete e.reason;
   if(prev.hasFinished)e.finishedAt=prev.finishedAt;else delete e.finishedAt;
   if(prev.hasReceipt)e.receiptVisible=prev.receiptVisible;else delete e.receiptVisible;
   if(prev.hasCard)e.cardSnapshot=prev.cardSnapshot;else delete e.cardSnapshot;
   for(const item of owners){
    if(item.hasCard)item.owner.cardSnapshot=item.cardSnapshot;else delete item.owner.cardSnapshot;
    if(item.hasReceipt)item.owner.receiptVisible=item.receiptVisible;else delete item.owner.receiptVisible;
   }
   onRollback?.();
   throw error;
  }finally{
   this.emit=prevEmit;
  }
  for(const u of emitted)this.project(()=>this.emit(u));
  this.log('delivery-state',{id:e.id,state,reason});
  if(terminalStateName(e)&&!wasTerminal){
   const prevEntries=this.state.entries,prevRecordMap={...this.state.recordMap},prevArchived=this.archived;
   this.prune();
   if(this.state.entries!==prevEntries){
    try{this.save();}
    catch(error){
     this.state.entries=prevEntries;
     this.state.recordMap=prevRecordMap;
     this.archived=prevArchived;
     this.log('delivery-prune-save-error',{error:String(error),code:error?.code});
     throw error;
    }
   }
  }
 }
 terminalEnded(){
  let retry=false;
  for(const e of this.state.entries.filter(e=>e.state==='verifying')){
   try{if(this.match(e,{scanAt:this.now()}))continue;}
   catch(error){this.log('delivery-verify-error',{error:String(error)});if(e.state==='verifying')retry=true;continue;}
   this.settle(e,e.claudeQueuedAt===undefined?'cancelled':'unverified',e.claudeQueuedAt===undefined?'Claude 已退出':'Claude 已退出，排队消息尚未核实；请检查对话记录');
  }
  if(retry)this.kick();
 }
 receiptEntries(e,entries=this.allEntries()){
  return entries.filter(x=>x.sessionId===e.sessionId&&x.transcriptPath===e.transcriptPath&&hasWriteOffset(x)&&
   (!x.transcriptIdentity||!e.transcriptIdentity||x.transcriptIdentity===e.transcriptIdentity));
 }
 receiptWindow(e,entries,index=entries.indexOf(e)){
  if(!e.transcriptPath||index<0)return null;
  return {start:e.startOffset,end:entries[index+1]?.startOffset??Infinity};
 }
 invalidateReceiptWindow(e,error){
  this.receiptRows.delete(e);
  e.transcriptInvalidated=true;
  this.dirtyEntries.add(e);
  this.save();
  this.log('delivery-verify-error',{error});
  return [];
 }
 receipts(e,window=this.receiptWindow(e,this.receiptEntries(e))){
  if(!window)return [];
  if(e.transcriptInvalidated){if(this.dirtyEntries.has(e))this.save();return [];}
  let fd;
  try{fd=fs.openSync(e.transcriptPath,'r');}catch(err){
   if(err.code!=='ENOENT')throw err;
   if(e.awaitingTranscript)return [];
   return this.invalidateReceiptWindow(e,'核实期间会话记录消失');
  }
  const cached=this.receiptRows.get(e),incremental=e.state==='unverified';
  const observed=Math.max(e.transcriptObservedSize??window.start,cached?.end??0);
  let b,identity,end,snapshot,rows=[],readStart,offset;
  try{
   // Read from the same descriptor used to check identity, even if the path is replaced.
   const stat=fs.fstatSync(fd,{bigint:true});
   identity=transcriptIdentity(stat);
   if(!stat.isFile()||e.transcriptIdentity&&identity!==e.transcriptIdentity)return this.invalidateReceiptWindow(e,'核实期间会话记录身份已改变');
   if(stat.size<BigInt(observed))return this.invalidateReceiptWindow(e,'核实期间会话记录被截断');
   const {size,mtimeNs,ctimeNs}=stat;
   end=Math.min(window.end,Number(size));
   const sameWindow=cached?.identity===identity&&cached.start===window.start&&cached.limit===window.end&&cached.incremental===incremental;
   if(sameWindow&&cached.size===size&&cached.mtimeNs===mtimeNs&&cached.ctimeNs===ctimeNs){if(this.dirtyEntries.has(e))this.save();return cached.rows;}
   if(end>window.start){
    const appended=incremental&&sameWindow&&size>cached.size&&cached.cursor>=window.start;
    readStart=appended?cached.cursor:Math.max(0,window.start-1);
    offset=appended?0:window.start-readStart;
    if(appended)rows=cached.rows;
    b=Buffer.alloc(end-readStart);
    let length=0;
    while(length<b.length){
     const bytes=fs.readSync(fd,b,length,b.length-length,readStart+length);
     if(bytes===0)break;
     length+=bytes;
    }
    if(length<b.length){
     end=readStart+length;
     if(end<observed)return this.invalidateReceiptWindow(e,'核实期间会话记录被截断');
     b=b.subarray(0,length);
    }else snapshot={identity,size,mtimeNs,ctimeNs,start:window.start,end,limit:window.end,incremental};
   }
  }finally{fs.closeSync(fd);}
  if(e.awaitingTranscript){
   e.awaitingTranscript=false;e.transcriptIdentity=identity;
   e.transcriptObservedSize=Math.max(observed,end);
   this.dirtyEntries.add(e);
   this.save();
  }else if(awaitingReceipt(e)&&end>observed){
   e.transcriptObservedSize=end;
   if(!incremental){this.dirtyEntries.add(e);this.save();}
  }else if(this.dirtyEntries.has(e)){
   this.save();
  }
  if(end<=window.start)return rows;
  let cursor=readStart+offset;
  if(offset>0&&b[0]!==10){
   const newline=b.indexOf(10,offset);
   offset=newline===-1?b.length:newline+1;
   if(newline!==-1)cursor=readStart+offset;
   else cursor=readStart;
  }
  for(let newline=b.indexOf(10,offset);newline!==-1;newline=b.indexOf(10,offset)){
   let record;
   try{record=JSON.parse(receiptDecoder.decode(b.subarray(offset,newline)));}catch{}
   const receipt=incremental&&record?.sessionId===e.sessionId&&!record.isSidechain?transcriptReceipt(record):null;
   if(record&&typeof record==='object'&&(!incremental||receipt&&deliveryReceiptRank(e,receipt)>0)){
    rows.push({record,offset:readStart+offset,end:readStart+newline+1});
   }
   offset=newline+1;cursor=readStart+offset;
  }
  if(snapshot&&awaitingReceipt(e))this.receiptRows.set(e,{...snapshot,cursor,rows});
  return rows;
 }
 match(e,{settle=true,scanAt=this.now()}={}){
  if(!awaitingReceipt(e)){if(this.dirtyEntries.has(e))this.save();return false;}
  const all=this.allEntries(),entries=this.receiptEntries(e,all),window=this.receiptWindow(e,entries);
  if(!window)return false;
  if(window.end<=window.start){
   this.receipts(e,window);
   return false;
  }
  const previous=all.slice(0,all.indexOf(e)).filter(entry=>
   entry.sessionId===e.sessionId&&hasWriteOffset(entry)&&unresolvedReceipt(entry));
  const peers=entries.flatMap((entry,index)=>{
   if(entry===e||!awaitingReceipt(entry))return [];
   const other=this.receiptWindow(entry,entries,index);
   return other.start===window.start||other.start<window.end&&other.end>window.start?[{entry,window:other}]:[];
  });
  const claimed=new Set([...Object.keys(this.state.recordMap),...all.map(entry=>entry.recordId)]);
  const candidates=new Map(),queueEvents=new Map(),weakCandidates=[],earlyExact=new Set();
  const checkQueue=e.state==='verifying'||e.state==='unverified'&&e.claudeQueuedAt!==undefined;
  for(const row of this.receipts(e,window)){
   const r=row.record;
   if(r.sessionId!==e.sessionId||r.isSidechain)continue;
   const enqueue=isEnqueueReceipt(r);
   if(enqueue){
    if(!checkQueue||r.uuid!=null&&!validReceiptId(r.uuid))continue;
   }else if(!validReceiptId(r.uuid)||claimed.has(r.uuid))continue;
   const at=typeof r.timestamp==='string'?Date.parse(r.timestamp):NaN;
   if(r.timestamp!=null&&!Number.isFinite(at))continue;
   if(enqueue&&!receiptInWindow(e,at))continue;
   const receipt=transcriptReceipt(r);
   if(!receipt)continue;

   const rank=deliveryReceiptRank(e,receipt);
   if(precedesWrite(at,e)){
    if(enqueue||rank!==EXACT_RECEIPT||!e.transcriptIdentity||previous.some(entry=>entry.body===receipt.raw))continue;
    earlyExact.add(r.uuid);
   }
   // A disjoint earlier send may have a late raw receipt. Its stronger match can
   // veto new weak ownership, but never authorizes claiming across byte windows.
   if(rank>0&&rank<EXACT_RECEIPT&&(!e.transcriptIdentity||
     previous.some(entry=>entry.body===receipt.raw&&!precedesWrite(at,entry))))continue;

   // Use byte membership to limit possible owners and time to veto stale rows.
   let competingRank=0;
   for(const peer of peers){
    if(enqueue&&!receiptInWindow(peer.entry,at))continue;
    const overlaps=peer.window.start<=row.offset&&row.end<=peer.window.end;
    if(!overlaps&&peer.window.start!==window.start)continue;
    const peerRank=deliveryReceiptRank(peer.entry,receipt);
    if(enqueue||peerRank===EXACT_RECEIPT&&(!precedesWrite(at,peer.entry)||peer.entry.transcriptIdentity)||receiptInWindow(peer.entry,at,{allowQueueExtension:true}))competingRank=Math.max(competingRank,peerRank);
   }
   if(enqueue){
    // UUID-less enqueue records count individually by their JSONL position.
    addReceiptCandidate(queueEvents,r.uuid??row.offset,r.uuid,rank,competingRank);
   }else{
    if(rank>0&&rank<EXACT_RECEIPT)weakCandidates.push({uuid:r.uuid,rank,at});
    addReceiptCandidate(candidates,r.uuid,r.uuid,rank===EXACT_RECEIPT?rank:0,competingRank);
   }
  }

  const exactRows=[...candidates.values()].filter(candidate=>candidate.rank===EXACT_RECEIPT);
  if(exactRows.length!==1)for(const uuid of earlyExact)candidates.delete(uuid);
  const exact=preferredReceipt(candidates,{preferExact:true});
  const queued=exact?undefined:preferredReceipt(queueEvents);
  if(!exact&&e.state==='verifying'){
   if(queued&&e.claudeQueuedAt===undefined){
    e.originalVerifyDeadline=e.verifyDeadline;
    e.claudeQueuedAt=scanAt;e.verifyDeadline=scanAt+1800000;e.reason='';
    this.render(e,{force:true});this.save();
   }else if(!queued&&e.claudeQueuedAt!==undefined){
    // Persisted or ambiguous queue state cannot extend the bound without eligible evidence.
    e.verifyDeadline=e.originalVerifyDeadline??e.attemptAt+this.verifyMs;
    delete e.originalVerifyDeadline;delete e.claudeQueuedAt;this.queuedChecks.delete(e.id);
    this.render(e,{force:true});this.save();
   }
  }
  // Use an extension only if the original window supplies queue evidence on this scan.
  if(!exact)for(const {uuid,rank,at} of weakCandidates){
   if(receiptInWindow(e,at,{allowQueueExtension:!!queued}))addReceiptCandidate(candidates,uuid,uuid,rank,0);
  }
  const selected=exact??preferredReceipt(candidates,{preferExact:true});
  // An open window can still receive an exact record. Recompute weak evidence
  // from the transcript at closure without claiming or persisting a provisional UUID.
  const windowClosed=e.state!=='writing'&&(receiptDeadlinePassed(e,scanAt)||Number.isFinite(window.end));
  if(selected&&(selected.rank===EXACT_RECEIPT||windowClosed)){
   const hadMap=Object.hasOwn(this.state.recordMap,selected.uuid),prevMap=this.state.recordMap[selected.uuid];
   const hadRecord='recordId'in e,prevRecord=e.recordId;
   const rollback=()=>{
    if(hadMap)Object.defineProperty(this.state.recordMap,selected.uuid,{value:prevMap,enumerable:true,configurable:true,writable:true});
    else delete this.state.recordMap[selected.uuid];
    if(hadRecord)e.recordId=prevRecord;else delete e.recordId;
   };
   Object.defineProperty(this.state.recordMap,selected.uuid,{value:e.id,enumerable:true,configurable:true,writable:true});
   e.recordId=selected.uuid;
   this.receiptRows.delete(e);
   if(settle)this.settle(e,'delivered','',{onRollback:rollback});
   else try{this.save();}catch(error){rollback();throw error;}
   return true;
  }
  return false;
 }
 displayRecord(record){
  if(!isEnqueueReceipt(record)&&!transcriptReceipt(record))return undefined;
  const mapping=this.state.recordMap,lookup=()=>typeof record.uuid==='string'&&Object.hasOwn(mapping,record.uuid)?mapping[record.uuid]:undefined;
  let id=lookup();
  if(!id)for(const e of [...this.state.entries.filter(e=>['writing','verifying'].includes(e.state)),...this.state.entries.filter(e=>e.state==='unverified')]){
   try{this.match(e);}catch(err){this.log('delivery-verify-error',{error:String(err)});}
   id=lookup();if(id)break;
  }
  return id?this.findEntry(id):undefined;
 }
 observeCompaction(record){
  if(record.type!=='system'||record.subtype!=='compact_boundary'||record.compactMetadata?.trigger!=='manual')return false;
  const e=this.allEntries().findLast(e=>e.sessionId===record.sessionId&&/^\/compact(?:\s|$)/.test(e.body?.trim())&&!e.compactionTitle&&['writing','verifying','delivered'].includes(e.state));
  if(!e)return false;e.compactionTitle=compactionTitle(record.compactMetadata);e.compactionRecordId=record.uuid;this.render(e,{force:true});this.save();if(this.archived.includes(e))this.saveArchive();return true;
 }
 async closeDirectMenu(e){
  if(this.lifecycle||!this.managed||!e.human||!/^\/\S/.test(e.body)||e.menuChecked||e.modelStarted||this.canCloseMenu?.()===false||this.inputInvalidated())return false;
  const records=this.receipts(e);if(e.transcriptInvalidated)return false;
  if(records.some(({record:r})=>r.sessionId===e.sessionId&&!isTranscriptSummary(r)&&(r.type==='assistant'||r.type==='progress'||r.type==='system'&&r.subtype==='turn_duration'))){e.modelStarted=true;this.save();return false;}
  const frame=await this.inspect();if(frame.reason!=='menu'||frame.sessionId!==e.sessionId||frame.transcriptPath!==e.transcriptPath||this.inputInvalidated()||this.canCloseMenu?.()===false)return false;
  const afterInspect=this.receipts(e);if(e.transcriptInvalidated)return false;
  if(afterInspect.some(({record:r})=>r.sessionId===e.sessionId&&r.type==='assistant'&&!isTranscriptSummary(r))){e.modelStarted=true;this.save();return false;}
  if(this.escapeCooldownRemainingMs()>0)return false;
  // Hook-backed permission/question/plan UI never yields reason=menu in bridge inspect.
  // Persist before the single Esc. A crash or an unchanged frame can never retry it.
  e.menuChecked=true;
  this.state.lastEscAt=this.now();this.save();await this.write(this.terminalId,'\x1b');await this.pause(100);
  const after=await this.inspect(),closed=after.reason!=='menu'&&after.box===true,example=PARAMETER_FORMS[e.body.match(/^\/(\S+)/)?.[1]];
  this.emit(noticeUpdate('warning','命令打开了终端菜单，消息未继续发送。'+(example?'请改用 '+example+'。':'请到终端处理菜单。'),undefined,'menu-closed-'+e.id));this.log('delivery-menu-closed',{id:e.id,closed});this.settle(e,'cancelled',closed?'交互界面已自动关闭':'界面未关闭，已停止转发');return true;
 }
 async checkDirectMenus(ids){return withTerminalLease(this.directory,this.terminalId,async()=>{if(this.closed||this.paused||archived(this.directory,this.terminalId,this.runId))return false;const e=this.state.entries.findLast(e=>ids?.includes(e.id)&&['verifying','delivered'].includes(e.state));return e?this.closeDirectMenu(e):false;});}
 async step(){return withTerminalLease(this.directory,this.terminalId,async()=>{if(!this.lifecycle&&archived(this.directory,this.terminalId,this.runId)){this.cancelQueued('对话已归档');for(const e of this.state.entries.filter(e=>e.state==='verifying'&&e.claudeQueuedAt!==undefined))this.settle(e,'unverified','对话已归档，排队消息尚未核实；请检查对话记录');return;}return this.stepOwned();});}
 async captureEcho(deadline){
  let capture;
  try{capture=this.echo();}catch{return null;}
  if(typeof capture?.then!=='function')return capture;
  const settled=capture.then(frame=>({frame}),()=>({frame:null}));
  while(this.now()<deadline){
   const outcome=await Promise.race([settled,this.pause(Math.min(100,deadline-this.now())).then(()=>null)]);
   if(outcome)return outcome.frame;
  }
  return null;
 }
 async waitForEcho(body,minimumMs){
  const needle=echoNeedle(body),start=this.now(),deadline=start+5000;
  let previous=null,next=start+100;
  while(this.now()<deadline){
   await this.pause(Math.max(0,Math.min(next,deadline)-this.now()));
   if(this.now()>deadline)break;
   next=this.now()+100;
   const frame=await this.captureEcho(deadline);
   if(this.now()>deadline)break;
   const lines=frame?.lines;
   const current=pasteEchoSeen(lines,needle)?JSON.stringify(lines):null;
   if(current!==null&&current===previous&&this.now()-start>=minimumMs)return true;
   previous=current;
  }
  return false;
 }
 async stepOwned(){
  if(this.paused||this.closed)return;
  const e=this.state.entries.find(active);
  if(!e){
   for(const entry of this.state.entries.filter(e=>e.state==='unverified'&&(awaitingReceipt(e)||this.dirtyEntries.has(e)))){
    try{this.match(entry);}catch(error){this.log('delivery-verify-error',{error:String(error)});}
   }
   return;
  }
  if(e.receiptPolicy==='defer-text-v1'&&!e.cardSnapshot&&this.now()-e.createdAt>=FAST_RECEIPT_MS)this.card(e);
  if(e.state==='queued'){
   if(this.now()-e.createdAt>=1800000){this.settle(e,'expired','排队超过 30 分钟');return;}
   let first,second;
   try{first=await this.inspect();}catch(err){first={ready:false,reason:'no-capture'};this.log('delivery-inspect-error',{error:String(err)});}
   if(this.paused||this.closed||e.state!=='queued')return;
   if(first.reason==='ended'){this.settle(e,'expired',reasons.ended);return;}
   if(!first.ready){const reason=reasons[first.reason]??first.reason;if(e.reason!==reason){e.reason=reason;this.save();this.card(e);}return;}
   try{second=await this.inspect();}catch{second={ready:false,reason:'no-capture'};}
   if(this.paused||this.closed||e.state!=='queued')return;
   if(!second.ready){if(second.reason==='ended')this.settle(e,'expired',reasons.ended);else{e.reason=reasons[second.reason]??second.reason;this.save();this.card(e);}return;}
   if(first.sessionId!==second.sessionId||first.transcriptPath!==second.transcriptPath){e.reason='会话正在切换';this.save();this.card(e);return;}
   if(!this.lifecycle&&archived(this.directory,this.terminalId,this.runId)){this.cancelQueued('对话已归档');return;}
   try{
    if(this.inputInvalidated())return;
    e.transcriptPath=second.transcriptPath;e.sessionId=second.sessionId;
    try{
     const stat=fs.statSync(e.transcriptPath,{bigint:true});
     const offset=Number(stat.size);
     if(!stat.isFile()||!Number.isSafeInteger(offset))throw Error('会话记录不是可核验的普通文件');
     e.startOffset=offset;e.transcriptIdentity=transcriptIdentity(stat);
    }catch(err){if(err.code!=='ENOENT')throw err;if(!first.awaitingTranscript||!second.awaitingTranscript||this.state.transcriptStarted?.[e.sessionId]){e.reason=this.managed?'会话记录尚未出现，请用 /restart-terminal 检查并重试':'会话记录尚未出现，请到原终端检查 Claude 会话后重试';this.card(e);return;}e.startOffset=0;e.awaitingTranscript=true;}
    e.state='writing';e.attemptAt=this.now();e.verifyDeadline=this.now()+this.verifyMs;e.reason='';(this.state.transcriptStarted??={})[e.sessionId]=true;this.save();this.card(e);
    if(this.paused||this.closed||this.inputInvalidated()){
     e.state='queued';delete e.startOffset;delete e.transcriptIdentity;delete e.attemptAt;delete e.verifyDeadline;delete e.awaitingTranscript;this.save();this.card(e);return;
    }
    const paste='\x1b[200~'+e.body+'\x1b[201~',bytes=Buffer.byteLength(paste,'utf8'),lines=Math.max(1,e.body.split('\n').length);
    // I4: Claude's per-line stability initial value is 0ms (U, not calibrated).
    // The throughput belongs to the PTY host, not the CLI command's OS.
    const lineStabilityMs=0,enterDelayMs=500+Math.ceil(bytes/(process.platform==='win32'?64:4096))+lines*lineStabilityMs;
    if(this.watchWriteConnection)this.writeConnections.set(e,this.watchWriteConnection());
    await this.write(this.terminalId,paste);
    // Successful paste supplies positive write evidence and the original weak
    // receipt cutoff. Recovery can renew the poll deadline without moving this cutoff.
    e.writtenVerifyDeadline=e.verifyDeadline;
    if(this.echo&&!this.lifecycle&&e.body.trim()!=='/exit'){
     if(!await this.waitForEcho(e.body,enterDelayMs)){
      e.echoMissing=true;this.save();this.log('delivery-echo-missing',{id:e.id});
     }
    }else await this.pause(enterDelayMs);
    // Paste is the write boundary: finish the submission even during cancel.
    // Only cached positive identity/connection invalidation may stop this unit.
    if(this.drainBudget)await this.drainBudget;
    if(this.drainExpired&&this.echo){
     const lines=(await this.echo())?.lines;
     const box=terminalState({lines});
     if(e.echoMissing||box.reason!=='draft'||!pasteEchoSeen(lines,echoNeedle(e.body)))throw Error('卸载时输入框内容待核对');
    }
    if(this.drainExpired&&(this.drainExpired()||!this.lifecycle&&archived(this.directory,this.terminalId,this.runId)||this.detachedInputCurrent?.(e)===false))throw Error('卸载时终端输入状态未确认');
    if(this.inputInvalidated())throw Error('正文可能留在原终端输入框，提交未确认：连接或身份已失效');
    await this.write(this.terminalId,'\r');
    if(e.state==='writing'){e.state='verifying';this.save();this.card(e);}
   }catch(err){if(e.state==='queued')throw err;this.settle(e,'unverified','终端写入未核实：'+String(err));}
  }
  if(this.closed)return;
  if(e.state==='verifying'){
   if(this.writeConnections.get(e)?.()){
    try{if(this.match(e,{scanAt:this.now()}))return;}catch(error){this.log('delivery-verify-error',{error:String(error)});return;}
    this.settle(e,'unverified','终端连接中断，消息结果待确认。请核对记录后再决定是否重发。');return;
   }
   if(e.claudeQueuedAt!==undefined&&this.now()<(this.queuedChecks.get(e.id)??0)&&this.now()<e.verifyDeadline)return;
   const inspectDue=this.now()>=(this.endedChecks.get(e.id)??0)||this.now()>=e.verifyDeadline;
   if(inspectDue){this.endedChecks.set(e.id,this.now()+2000);if(await this.closeDirectMenu(e))return;}
   const scanAt=this.now();
   let matchErrored=false;
   try{if(this.match(e,{scanAt}))return;}catch(err){matchErrored=true;this.log('delivery-verify-error',{error:String(err)});if(e.state!=='verifying')return;}
   if(e.claudeQueuedAt!==undefined)this.queuedChecks.set(e.id,this.now()+5000);
   let frame;if(inspectDue)try{frame=await this.inspect();}catch(err){frame={error:String(err)};this.log('delivery-inspect-error',{error:String(err)});}if(frame?.reason==='ended'){this.terminalEnded();return;}
   if(matchErrored){
    if(!inspectDue)return;
    try{if(this.match(e,{scanAt}))return;}catch(err){this.log('delivery-verify-error',{error:String(err)});return;}
    if(e.state!=='verifying')return;
   }
   // A caller may explicitly request no verification wait.
   const zeroWait=this.verifyMs===0&&e.claudeQueuedAt===undefined&&scanAt===e.verifyDeadline;
   if(e.state==='verifying'&&(zeroWait||receiptDeadlinePassed(e,scanAt))){this.log('delivery-unverified',{id:e.id,capture:frame});this.settle(e,'unverified',e.claudeQueuedAt!==undefined?'排队等待超过 30 分钟，尚未核实；请检查对话记录后再决定是否重发':'会话记录中未找到对应用户记录');}
  }
 }
 kick(){if(this.closed||this.running||this.timer||this.paused||!this.state.entries.some(active))return;this.timer=setTimeout(()=>{this.timer=null;void this.run();},0);}
 nextPollDelay(){
  const e=this.state.entries.find(active);
  if(e?.state!=='verifying')return this.pollMs;
  const interval=e.claudeQueuedAt!==undefined?5000:this.pollMs;
  const remaining=e.verifyDeadline-this.now()+1;
  return remaining>0?Math.min(interval,remaining):interval;
 }
 async run(){
  if(this.running||this.closed)return;
  this.running=true;
  try{
   this.workerDone=this.step().catch(error=>this.log('delivery-worker-error',{error:String(error)}));
   await this.workerDone;
  }finally{
   this.running=false;this.workerDone=null;
   if(!this.closed&&!this.paused&&this.state.entries.some(active))this.timer=setTimeout(()=>{this.timer=null;void this.run();},this.nextPollDelay());
  }
 }
 async pauseQueue(){this.paused=true;clearTimeout(this.timer);this.timer=null;await this.workerDone;}
 resumeQueue(){if(!this.paused)return;this.paused=false;this.kick();}
 cancel(){for(const e of this.state.entries.filter(e=>e.state==='queued'))this.settle(e,'cancelled');}
 escapeCooldownRemainingMs(){return Math.max(0,2000-(this.now()-(this.state.lastEscAt??-Infinity)));}
 async escape(frame,{signal,isCurrent}={}){
  const formal=!!isCurrent,loss=formal?this.watchWriteConnection?.():null;
  const busy=f=>f?.box&&f.busy&&!['menu','ended'].includes(f.reason);
  const allowed=()=>!this.closed&&!signal?.aborted&&(!formal||isCurrent()&&!loss?.()&&!this.inputInvalidated())&&(this.lifecycle||!archived(this.directory,this.terminalId,this.runId));
  return withTerminalLease(this.directory,this.terminalId,async()=>{
   if(!busy(frame)||!allowed()||this.escapeCooldownRemainingMs()>0)return false;
   if(formal){
    let abort;
    const stopped=signal&&new Promise(resolve=>{abort=()=>resolve(null);signal.addEventListener('abort',abort,{once:true});});
    try{
     const sample=this.inspect({signal});
     const fresh=stopped?await Promise.race([sample,stopped]):await sample;
     if(!busy(fresh)||fresh.sessionId!==frame.sessionId||fresh.transcriptPath!==frame.transcriptPath||
        !allowed()||this.controlInputCurrent?.(frame,fresh)===false)return false;
    }finally{if(abort)signal.removeEventListener('abort',abort);}
   }
   this.state.lastEscAt=this.now();this.save();await this.write(this.terminalId,'\x1b');return true;
  },{signal});
 }
 async clearDraft(initialFrame,{signal,isCurrent}={}){
  return withTerminalLease(this.directory,this.terminalId,async()=>{
   const allowed=()=>!this.closed&&!signal?.aborted&&(!isCurrent||isCurrent()===true)&&!this.inputInvalidated()&&(this.lifecycle||!archived(this.directory,this.terminalId,this.runId));
   const waitStep=async ms=>{
    if(!signal)return this.pause(ms);
    if(signal.aborted)return;
    let onAbort;
    const aborted=new Promise(resolve=>{onAbort=resolve;signal.addEventListener('abort',onAbort,{once:true});});
    try{await Promise.race([this.pause(ms),aborted]);}finally{signal.removeEventListener('abort',onAbort);}
   };
   const captureBox=async()=>inspectInputBox((this.echo?await this.captureEcho(this.now()+1000):null)?.lines);
   let writes=0;
   const stop=(stopped,steps,extra)=>({cleared:false,stopped,steps,writes,...extra});
   const checkBox=(box,steps)=>!box.idle?stop('not-idle',steps):box.empty?{cleared:true,steps,writes}:null;
   if(!allowed())return stop('guard',0);
   const seed=inspectInputBox(initialFrame?.lines),first=await captureBox();
   const initialDone=checkBox(first,0);if(initialDone)return initialDone;
   if(!seed.idle||seed.empty||!sameBoxText(seed,first))return stop('changed',0);
   let prev=first,wroteSinceCapture=false;
   const maxSteps=2*first.lineCount+2;
   for(let step=0;step<maxSteps;step++){
    const current=step===0?prev:await captureBox();
    const preDone=checkBox(current,step);if(preDone)return preDone;
    if(step>0&&!(wroteSinceCapture?isMonotonicBoxText(prev.textLines,current.textLines):sameBoxText(prev,current)))return stop('changed',step);
    prev=current;
    if(!allowed())return stop('guard',step);
    await this.write(this.terminalId,'\x15');writes++;
    await waitStep(50);
    let afterU=await captureBox();
    if(afterU.idle&&!afterU.empty&&afterU.text===prev.text){
     await waitStep(100);
     if(!allowed())return stop('guard',step+1);
     afterU=await captureBox();
    }
    const postDone=checkBox(afterU,step+1);if(postDone)return postDone;
    if(!isMonotonicBoxText(prev.textLines,afterU.textLines))return stop('changed',step+1);
    if(afterU.text===prev.text){
     if(!allowed())return stop('guard',step+1);
     await this.write(this.terminalId,'\x7f');writes++;wroteSinceCapture=true;
     await waitStep(50);
    }else{prev=afterU;wroteSinceCapture=false;}
   }
   const finalBox=await captureBox();
   return finalBox.idle&&finalBox.empty?{cleared:true,steps:maxSteps,writes}:stop('limit',maxSteps,{hitLimit:true});
  },{signal});
 }
 async close(){this.closed=true;for(const timer of this.receiptTimers.values())clearTimeout(timer);this.receiptTimers.clear();clearTimeout(this.timer);this.timer=null;await this.workerDone;if(this.dirtyEntries&&this.state?.entries?.some(e=>this.dirtyEntries.has(e)))this.save();}
}
