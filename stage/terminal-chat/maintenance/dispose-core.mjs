import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {
  DIGEST_RE,bridge,canonical,compareText,identifier,inside,mcpNoticeFlags,noLinks,
  object,registryPath,settledBase,sha,sortedCounts,
} from './no-links.mjs';
import {isAttachmentAgentId} from '../attachments.mjs';
import {directExitMatches,directProcessIdentity} from '../direct-mcp.mjs';
import {
  atomicJson,fileLockSnapshot,freezeRegistration,interruptedFileLock,lockPid,ownsFileLock,
  publishExclusiveLock,reclaimFileLock,releaseFileLock,resetRebuildTraceCache,
  withRegistrationLock,writeRegistration,
} from '../registration.mjs';
import {recoveryLease} from '../recovery-access.mjs';
import {classifyMaintenance} from './index.mjs';
import {confirmOwnerProcessAliveSync,processCreated} from '../process-created.mjs';

const clearReceiptName=/^([a-zA-Z0-9_-]{1,128})\.([a-zA-Z0-9_-]{1,128})\.clear-([a-f0-9]{16})\.json$/;
const maintenanceEndReason='maintenance-exit';
const invalidLedgerReasons=new Set([
  'INVALID_BINDINGS_LEDGER','INVALID_BINDING_ROW','LINK_FORBIDDEN','FILE_READ_ERROR',
  'NON_REGULAR_FILE','UTF8_BOM','INVALID_UTF8','INVALID_JSON','DUPLICATE_JSON_KEY',
]);
const refused=[];
const actionOrder=[
  'RUN_NOT_ENDED','STALE_INTENT_CONFLICT','ORPHAN_DELIVERY_LEDGER','ATTACHMENT_RETIRED_UNVERIFIED',
  'MCP_CONTROL_UNAVAILABLE_NOTICE','CLEAR_RECEIPT_RESIDUE','UNPROVEN_BINDINGS','CORRUPT_BINDINGS_EVIDENCE',
];
const actionPaths={
  'end-run':/^runs\/[a-zA-Z0-9_-]{1,128}\.json$/,
  'end-run-current':/^[a-zA-Z0-9_-]{1,128}\.json$/,
  'remove-stale-intent':/^intents\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,250}\.json$/,
  'remove-orphan-ledger':/^delivery(?:-replay)?\/[a-zA-Z0-9_-]{1,128}\.json$/,
  'mark-attachment-verified':/^attachment-retention\.json$/,
  'clear-mcp-notice':/^managed\/terminal-[a-zA-Z0-9-]+\.json$/,
  'remove-clear-receipt':/^launch\/[a-zA-Z0-9_-]{1,128}\.[a-zA-Z0-9_-]{1,128}\.clear-[a-f0-9]{16}\.json$/,
  'clear-unproven-bindings':/^bindings\.json$/,
  'remove-corrupt-bindings-evidence':/^bindings\.json\.corrupt-[a-f0-9-]+$/,
};
const globalLedgerClasses=new Set(['UNPROVEN_BINDINGS','CORRUPT_BINDINGS_EVIDENCE','ATTACHMENT_RETIRED_UNVERIFIED']);
const groupByClass=new Map([
  ['RUN_NOT_ENDED','run-not-ended'],['ORPHAN_DELIVERY_LEDGER','orphan-delivery-ledger'],
  ['STALE_INTENT_CONFLICT','stale-intent-conflict'],['MCP_CONTROL_UNAVAILABLE_NOTICE','mcp-notice-residue'],
  ['CLEAR_RECEIPT_RESIDUE','clear-receipt-residue'],['UNPROVEN_BINDINGS','bindings-rebuild-residue'],
  ['CORRUPT_BINDINGS_EVIDENCE','bindings-rebuild-residue'],['ATTACHMENT_RETIRED_UNVERIFIED','attachment-retention-unverified'],
]);
const groupOrder=[...new Set(groupByClass.values())];
const blockedReasons={
  MANAGED_RUNNING:'SESSION_RUNNING',RUN_NOT_ENDED:'PROCESS_ALIVE_OR_UNCONFIRMED',
  MANAGED_START_FAILED:'SESSION_START_FAILED',DELIVERY_UNSETTLED:'DELIVERY_UNCONFIRMED',
  REPLAY_UNVERIFIED:'DELIVERY_UNCONFIRMED',LEGACY_TAKEOVER_PENDING:'LEGACY_TAKEOVER_PENDING',
};
const onlineErrors={
  DISPOSE_STATE_DRIFT:'STATE_DRIFT',DISPOSE_READBACK_FAILED:'STATE_DRIFT',DISPOSE_RUN_PROCESS_ALIVE:'RUN_PROCESS_ALIVE',
  CLEANUP_LOCK_BUSY:'LOCK_BUSY',REGISTER_LOCK_BUSY:'LOCK_BUSY',NATIVE_RUN_SEND_UNRESOLVED:'LOCK_BUSY',
  DISPOSE_REVIEW_HASH_MISMATCH:'STALE_PREVIEW',DISPOSE_SELECTION_INVALID:'SELECTION_INVALID',
  CLEANUP_SERVICE_STATE_CHANGED:'SERVICE_STATE_CHANGED',DISPOSE_LEASE_LOST:'SERVICE_STATE_CHANGED',
};
const removedFieldWhitelist=new Set(['notice','mcpAvailability','unprovenBindings','preRebuildFiles']);
const MANAGED_REF_CLASSES=new Set([
  'MANAGED_RUNNING','MANAGED_START_FAILED','MANAGED_RECOVERY_MISSING','MANAGED_OTHER_STATE','MCP_CONTROL_UNAVAILABLE_NOTICE',
]);

const absolute=v=>typeof v==='string'&&v.length>0&&path.isAbsolute(v);
const reviewable=item=>item?.disposition==='verify-then-clear'&&item?.root==='registry';
const fail=(code,detail={})=>{throw Object.assign(Error(code),{code,detail});};
const itemKey=item=>sha(canonical({class:item.class,root:item.root,path:item.path,id:item.id}));
const hashOf=bytes=>bytes===null?null:sha(bytes);
const serialize=value=>Buffer.from(JSON.stringify(value)+'\n');
const withoutKeys=(value,keys)=>Object.fromEntries(Object.entries(value).filter(([k])=>!keys.includes(k)));
const mismatch=reviewHash=>({ok:false,code:'DISPOSE_REVIEW_HASH_MISMATCH',detail:{reviewHash}});
const readOptionalBytes=async file=>{try{return await fsp.readFile(file);}catch(e){if(e?.code==='ENOENT')return null;throw e;}};
const parseJson=bytes=>{
  if(bytes===null||(bytes.length>=3&&bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf))return null;
  try{return JSON.parse(bytes.toString('utf8'));}catch{return null;}
};

function readRegistryBytes(file){
  try{noLinks(file);if(!fs.lstatSync(file).isFile())fail('DISPOSE_NON_REGULAR_FILE');return fs.readFileSync(file);}
  catch(e){if(e?.code==='ENOENT')return null;throw e;}
}

function walkAgentJsonFiles(agentsRoot,{checkLinks=false},visit){
  if(checkLinks)noLinks(agentsRoot);
  const top=fs.readdirSync(agentsRoot,{withFileTypes:true});
  for(const folder of ['', ...top.filter(e=>e.isDirectory()).map(e=>e.name)]){
    const dir=folder?path.join(agentsRoot,folder):agentsRoot;
    if(checkLinks)noLinks(dir);
    for(const entry of folder?fs.readdirSync(dir,{withFileTypes:true}):top){
      if(entry.isDirectory()||!entry.name.toLowerCase().endsWith('.json'))continue;
      const stop=visit(dir,folder,entry.name);
      if(stop!==undefined)return stop;
    }
  }
}

function createView(registry){
  const planned=new Map(),writers=new Map();
  let current=null,dependencies=null,reads=null;
  return {
    begin:(key,deps,seen)=>{current=key;dependencies=deps;reads=seen;},
    bytes:rel=>{
      const writer=writers.get(rel);if(writer&&writer!==current)dependencies.add(writer);
      const bytes=planned.has(rel)?planned.get(rel):readRegistryBytes(registryPath(registry,rel));
      reads.set(rel,hashOf(bytes));return bytes;
    },
    set:(rel,bytes)=>{planned.set(rel,bytes);writers.set(rel,current);},
  };
}

function listClearReceipts(registry){
  const dir=path.join(registry,'launch');let names;
  try{noLinks(dir);names=fs.readdirSync(dir);}catch(e){if(e?.code==='ENOENT')return [];throw e;}
  return names.filter(n=>clearReceiptName.test(n)).sort(compareText).map(name=>{
    const [,runId,terminalId,key]=clearReceiptName.exec(name);
    return {
      class:'CLEAR_RECEIPT_RESIDUE',root:'registry',path:'launch/'+name,
      id:runId,disposition:'verify-then-clear',receipt:{runId,terminalId,key},
    };
  });
}

function clearReceiptState(item,view){
  const {runId,terminalId,key}=item.receipt;
  let r;try{r=parseJson(view.bytes(item.path));}catch{return {done:false,reason:'RECEIPT_UNREADABLE'};}
  if(!object(r)||r.v!==1||r.reason!=='clear'||r.runId!==runId||r.terminalId!==terminalId||!bridge(r.managedSessionId)||
     !identifier(r.managedAgentId)||typeof r.workspaceId!=='string'||!r.workspaceId||!Number.isSafeInteger(r.epoch)||r.epoch<0||
     typeof r.sessionId!=='string'||!r.sessionId||typeof r.transcriptPath!=='string'||!identifier(r.startId)||
     !Number.isSafeInteger(r.generation)||r.generation<1||!DIGEST_RE.test(r.snapshotSha256??'')||!Number.isSafeInteger(r.issuedAt)){
    return {done:false,reason:'RECEIPT_INVALID'};
  }
  const identity={
    managedSessionId:r.managedSessionId,managedAgentId:r.managedAgentId,runId:r.runId,terminalId:r.terminalId,
    workspaceId:r.workspaceId,epoch:r.epoch,sessionId:r.sessionId,transcriptPath:r.transcriptPath,startId:r.startId,generation:r.generation,
  };
  if(sha(JSON.stringify(identity)).slice(0,16)!==key)return {done:false,reason:'RECEIPT_KEY_MISMATCH'};
  let run;try{run=parseJson(view.bytes('runs/'+runId+'.json'));}catch{return {done:false,reason:'RUN_REGISTRATION_UNREADABLE'};}
  if(!object(run))return {done:false,reason:'RUN_REGISTRATION_MISSING'};
  if(run.v!==1||run.runId!==runId||run.terminalId!==terminalId||
     run.managedSessionId!==r.managedSessionId||run.managedAgentId!==r.managedAgentId){
    return {done:false,reason:'RUN_IDENTITY_MISMATCH'};
  }
  if(run.ended===true){
    const clearEnd=run.endReason==='clear'&&run.sessionId===r.sessionId&&run.generation===r.generation;
    return {done:true,reason:clearEnd?'CLEAR_END_RECORDED':'SESSION_ENDED'};
  }
  return Number.isSafeInteger(run.generation)&&run.generation>r.generation
    ?{done:true,reason:'CLEAR_COMPLETED'}
    :{done:false,reason:'CLEAR_PENDING'};
}

function planRemove(item,{view},action,summary={}){
  if(item.root!=='registry'||!actionPaths[action].test(item.path))return refused;
  const before=view.bytes(item.path);
  return before===null?refused:[{action,path:item.path,before,after:null,summary:{delete:true,...summary},operation:{kind:'delete'}}];
}

function settledLedger(bytes){
  let ledger;try{ledger=parseJson(bytes);}catch{return null;}
  return object(ledger)&&Array.isArray(ledger.entries)&&ledger.entries.every(e=>settledBase(e?.state))?ledger:null;
}

function planWrite(item,view,action,build){
  const before=view.bytes(item.path),built=build(parseJson(before));
  return built?[{
    action,path:item.path,before,after:serialize(built.next),
    summary:built.summary,operation:{kind:'write',value:built.next},
  }]:refused;
}

function attachmentOwnerPresent(registry,view,agentId){
  const same=v=>typeof v==='string'&&v.toLowerCase()===agentId.toLowerCase(),managedDir=path.join(registry,'managed');
  let names=[];
  try{
    noLinks(managedDir);
    names=fs.readdirSync(managedDir,{withFileTypes:true})
      .filter(e=>!e.isDirectory()&&e.name.endsWith('.json')).map(e=>e.name);
  }catch(e){if(e?.code!=='ENOENT')return true;}
  for(const name of names){
    let r;try{r=parseJson(view.bytes('managed/'+name));}catch{return true;}
    if(!object(r)||same(r.agentId))return true;
  }
  let state;try{state=parseJson(view.bytes('bindings.json'));}catch{return true;}
  if(state===null)return false;
  if(!object(state)||!object(state.bindings)||(state.history!==undefined&&!Array.isArray(state.history)))return true;
  return [...Object.values(state.bindings),...(state.history??[])].some(row=>!object(row)||(row.managed!==true&&same(row.agentId)));
}

function archivedHostHashes(agentsRoot,agentId){
  try{
    let match=null;
    const abort=walkAgentJsonFiles(agentsRoot,{checkLinks:true},(dir,folder,name)=>{
      const bytes=readRegistryBytes(path.join(dir,name)),record=parseJson(bytes);
      if(!object(record)||(!identifier(record.id)&&name.toLowerCase()===agentId+'.json'))return true;
      if(typeof record.id!=='string'||record.id.toLowerCase()!==agentId)return;
      if(match||typeof record.archivedAt!=='string'||!Number.isFinite(Date.parse(record.archivedAt)))return true;
      match={path:folder?folder+'/'+name:name,sha256:sha(bytes)};
    });
    return abort?null:match&&{recordSha256:match.sha256,recordsSha256:sha(canonical([match]))};
  }catch{return null;}
}

const planners={
  async RUN_NOT_ENDED(item,{view}){
    const ev=object(item.evidence)?item.evidence:{},ver=object(ev.verification)?ev.verification:{};
    const {id:runId}=item,{terminalId,agentId}=ev;
    if(!identifier(runId)||!identifier(terminalId)||!identifier(agentId)||item.path!=='runs/'+runId+'.json'||
       ver.confirmedGone!==true||!['directExitMatches','directProcessIdentity'].includes(ver.method))return refused;
    const curPath=terminalId+'.json',runBytes=view.bytes(item.path),curBytes=view.bytes(curPath);
    const run=parseJson(runBytes),cur=parseJson(curBytes);
    if(!object(run)||run.v!==1||run.runId!==runId||run.terminalId!==terminalId||run.ended===true||
       (run.managedAgentId!==undefined&&run.managedAgentId!==agentId)||!isDeepStrictEqual(cur,run))return refused;
    const exitedAt=Date.parse(ver.exitedAt);
    const updatedAt=ver.method==='directExitMatches'&&Number.isFinite(exitedAt)?new Date(exitedAt).toISOString():run.updatedAt;
    const record=await freezeRegistration({...run,event:'SessionEnd',ended:true,endReason:maintenanceEndReason,updatedAt});
    const after=serialize(record),pointer={path:curPath,beforeSha256:hashOf(curBytes),afterSha256:hashOf(after)};
    const summary={
      set:{event:'SessionEnd',ended:true,endReason:maintenanceEndReason},
      verification:{method:ver.method,reason:ver.reason??null},
      sessions:Array.isArray(record.sessions)?record.sessions.length:0,pointer,
    };
    return [
      {action:'end-run',path:item.path,before:runBytes,after,summary,operation:{
        kind:'end-run',terminalId,record,recheck:{runId,agentId,method:ver.method},
        lockCheck:[{path:item.path,sha256:hashOf(runBytes)},{path:curPath,sha256:pointer.beforeSha256}],
      }},
      {action:'end-run-current',path:curPath,before:curBytes,after,summary:{sameAs:item.path},operation:{
        kind:'end-run-current',terminalId,record,
        lockCheck:[{path:item.path,sha256:hashOf(after)},{path:curPath,sha256:pointer.beforeSha256}],
      }},
    ];
  },
  STALE_INTENT_CONFLICT:(item,ctx)=>planRemove(item,ctx,'remove-stale-intent'),
  ORPHAN_DELIVERY_LEDGER(item,ctx){
    if(item.root!=='registry'||item.evidence?.orphanReason!=='MANAGED_RECORD_MISSING'||
       !actionPaths['remove-orphan-ledger'].test(item.path))return refused;
    const ledger=settledLedger(ctx.view.bytes(item.path));
    if(!ledger)return refused;
    const sib=item.path.startsWith('delivery/')?'delivery-replay/'+item.path.slice(9):'delivery/'+item.path.slice(16);
    const sibBytes=ctx.view.bytes(sib);
    if(sibBytes!==null&&!settledLedger(sibBytes))return refused;
    return planRemove(item,ctx,'remove-orphan-ledger',{entryCount:ledger.entries.length});
  },
  CLEAR_RECEIPT_RESIDUE(item,ctx){
    const state=clearReceiptState(item,ctx.view);
    return state.done?planRemove(item,ctx,'remove-clear-receipt',{reason:state.reason}):refused;
  },
  ATTACHMENT_RETIRED_UNVERIFIED(item,{registry,agentsRoot,view,ambiguousHostIds}){
    const agentId=item.id;
    if(item.path!=='attachment-retention.json'||!isAttachmentAgentId(agentId)||agentId!==agentId.toLowerCase())return refused;
    return planWrite(item,view,'mark-attachment-verified',index=>{
      if(!object(index)||index.v!==1||!object(index.agents)||!Object.hasOwn(index.agents,agentId))return null;
      const row=index.agents[agentId];
      if(!object(row)||row.managed!==true||row.retired!==true||row.verified===true||
         Object.keys(row).some(k=>k!=='managed'&&k!=='retired'&&k!=='verified'))return null;
      if(attachmentOwnerPresent(registry,view,agentId)||ambiguousHostIds.has(agentId))return null;
      const host=archivedHostHashes(agentsRoot,agentId);
      if(!host)return null;
      const agents={};
      for(const [key,value] of Object.entries(index.agents)){
        Object.defineProperty(agents,key,{
          value:key===agentId?{managed:true,verified:true,retired:true}:value,
          enumerable:true,writable:true,configurable:true,
        });
      }
      return {next:{...index,agents},summary:{agentId,set:{verified:true},host}};
    });
  },
  MCP_CONTROL_UNAVAILABLE_NOTICE(item,{view}){
    if(item.path!=='managed/'+item.id+'.json'||!actionPaths['clear-mcp-notice'].test(item.path))return refused;
    return planWrite(item,view,'clear-mcp-notice',record=>{
      if(!object(record)||record.v!==1||record.acpSessionId!==item.id)return null;
      const {hasNotice,hasAvailability}=mcpNoticeFlags(record);
      if(!hasNotice&&!hasAvailability)return null;
      const removed=[...(hasAvailability?['mcpAvailability']:[]),...(hasNotice?['notice']:[])];
      return {next:withoutKeys(record,removed),summary:{removedFields:removed}};
    });
  },
  UNPROVEN_BINDINGS(item,{view}){
    if(item.path!=='bindings.json')return refused;
    return planWrite(item,view,'clear-unproven-bindings',state=>{
      if(!object(state)||state.v!==1||!object(state.bindings)||state.unprovenBindings!==true)return null;
      const removed=['unprovenBindings',...(Object.hasOwn(state,'preRebuildFiles')?['preRebuildFiles']:[])];
      return {next:withoutKeys(state,removed),summary:{removedFields:removed}};
    });
  },
  CORRUPT_BINDINGS_EVIDENCE(item,ctx){
    if(ctx.invalidLedger)return refused;
    const state=parseJson(ctx.view.bytes('bindings.json'));
    if(!object(state)||Object.hasOwn(state,'unprovenBindings')||Object.hasOwn(state,'preRebuildFiles'))return refused;
    const before=ctx.view.bytes(item.path);
    return before!==null&&sha(before)===item.evidence?.sha256?planRemove(item,ctx,'remove-corrupt-bindings-evidence'):refused;
  },
};

const compareUntouched=(a,b)=>compareText(a.class,b.class)||compareText(a.path,b.path)||
  compareText(a.id,b.id)||compareText(a.disposition,b.disposition);

async function buildPreview({registry,agentsRoot},classification){
  if(classification?.version!==1||!Array.isArray(classification.items))fail('DISPOSE_CLASSIFY_FAILED');
  const invalidLedger=classification.items.some(i=>i.class==='PROJECTION_OTHER'&&i.root==='registry'&&
    i.path==='bindings.json'&&i.id==='bindings'&&invalidLedgerReasons.has(i.evidence?.reason));
  const ambiguousHostIds=new Set(classification.items
    .filter(i=>i.root==='agentsRoot'&&i.evidence?.reason==='STORED_AGENT_ID_COUNT')
    .map(i=>i.id.toLowerCase()));
  const rank=i=>{const at=actionOrder.indexOf(i.class);return at<0?actionOrder.length:at;};
  const ordered=[...classification.items,...listClearReceipts(registry)].map((item,index)=>({item,index}))
    .sort((a,b)=>rank(a.item)-rank(b.item)||compareText(a.item.path,b.item.path)||compareText(a.item.id,b.item.id)||a.index-b.index)
    .map(e=>e.item);
  const view=createView(registry),context={registry,agentsRoot,view,invalidLedger,ambiguousHostIds};
  const actions=[],operations=[],untouched=[],entries=[],counts={};
  for(const item of ordered){
    const key=itemKey(item),dependencies=new Set(),reads=new Map();
    view.begin(key,dependencies,reads);
    counts[item.class]=(counts[item.class]??0)+1;
    let steps=null;
    const planner=reviewable(item)?planners[item.class]:null;
    if(planner){try{steps=await planner(item,context);}catch{steps=refused;}}
    if(!steps?.length){
      const disposition=steps||item.disposition==='verify-then-clear'?'user':item.disposition;
      untouched.push({class:item.class,root:item.root,path:item.path,id:item.id,disposition});
      entries.push({key,item,actions:[],operations:[],dependencies:[...dependencies],reads});
      continue;
    }
    const plannedActions=[],plannedOperations=[];
    for(const step of steps){
      if(!actionPaths[step.action].test(step.path))fail('DISPOSE_ACTION_INVALID');
      const action={
        class:item.class,root:'registry',path:step.path,id:item.id,action:step.action,
        beforeSha256:hashOf(step.before),afterSha256:hashOf(step.after),summary:step.summary,
      };
      actions.push(action);
      plannedActions.push(action);
      operations.push(step.operation);
      plannedOperations.push(step.operation);
      view.set(step.path,step.after);
    }
    entries.push({key,item,actions:plannedActions,operations:plannedOperations,dependencies:[...dependencies],reads});
  }
  untouched.sort(compareUntouched);
  const reviewHash=sha(canonical({version:1,actions,untouched}));
  return {preview:{version:1,reviewHash,actions,untouched,counts:sortedCounts(counts)},operations,entries};
}

function assertScope({registry,agentsRoot}){
  if(!absolute(registry)||!absolute(agentsRoot))fail('DISPOSE_INPUT_INVALID');
  return {registry,agentsRoot};
}
const computePlan=async(scope,classify=classifyMaintenance)=>buildPreview(scope,await classify(scope));
export async function disposePreview({registry,agentsRoot,classify=classifyMaintenance}={}){
  return (await computePlan(assertScope({registry,agentsRoot}),classify)).preview;
}
export async function disposePreviewDetailed({registry,agentsRoot,classify=classifyMaintenance}={}){
  return computePlan(assertScope({registry,agentsRoot}),classify);
}
export async function disposePlanFor({registry,agentsRoot,classification}={}){
  return (await buildPreview(assertScope({registry,agentsRoot}),classification)).preview;
}

function readJournal(file){
  let bytes;try{bytes=fs.readFileSync(file);}catch(e){if(e?.code==='ENOENT')return null;throw e;}
  const j=parseJson(bytes);
  if(!object(j)||j.version!==1||!DIGEST_RE.test(j.reviewHash??'')||
     Object.keys(j).some(k=>!['version','reviewHash','status','entries'].includes(k))||
     !['applying','done'].includes(j.status)||!Array.isArray(j.entries)||
     j.entries.some(e=>!object(e)||!['pending','prepared','applied'].includes(e.state)))fail('DISPOSE_JOURNAL_INVALID');
  return j;
}

const journalEntry=action=>({
  path:action.path,action:action.action,beforeSha256:action.beforeSha256,afterSha256:action.afterSha256,
  ...(action.action==='end-run'&&object(action.summary?.pointer)?{pointer:action.summary.pointer}:{}),
  ...(action.action==='mark-attachment-verified'&&object(action.summary?.host)?{host:action.summary.host}:{}),
  state:'pending',
});

async function saveReviewed(backupDir,preview){
  const file=path.join(backupDir,'preview.json');
  await fsp.mkdir(path.join(backupDir,'objects'),{recursive:true});
  const existingBytes=await readOptionalBytes(file);
  if(existingBytes!==null){if(canonical(parseJson(existingBytes))!==canonical(preview))fail('DISPOSE_BACKUP_CONFLICT');return;}
  await atomicJson(file,preview);
}

function loadReviewed(backupDir,reviewHash){
  let preview;try{preview=parseJson(fs.readFileSync(path.join(backupDir,'preview.json')));}catch{fail('DISPOSE_BACKUP_INVALID');}
  if(!object(preview)||preview.version!==1||preview.reviewHash!==reviewHash||!Array.isArray(preview.actions)||
     !Array.isArray(preview.untouched)||sha(canonical({version:1,actions:preview.actions,untouched:preview.untouched}))!==reviewHash){
    fail('DISPOSE_BACKUP_INVALID');
  }
  return preview;
}

function checkJournalMatches(journal,reviewed){
  if(journal.entries.length!==reviewed.actions.length)fail('DISPOSE_JOURNAL_INVALID');
  journal.entries.forEach((entry,index)=>{
    if(!isDeepStrictEqual(entry,{...journalEntry(reviewed.actions[index]),state:entry.state}))fail('DISPOSE_JOURNAL_INVALID',{index});
  });
}

function completedEntries(registry,entries,{tolerateDrift=false}={}){
  const done=entries.map(e=>tolerateDrift&&e.state==='applied');
  const pairedPaths=tolerateDrift?new Set(entries.filter(e=>e.state!=='pending'&&e.action==='end-run').map(e=>e.pointer?.path)):null;
  const byPath=new Map();
  entries.forEach((e,i)=>{let list=byPath.get(e.path);if(!list)byPath.set(e.path,list=[]);list.push(i);});
  for(const [rel,indexes] of byPath){
    try{
      const current=hashOf(readRegistryBytes(registryPath(registry,rel)));
      const chain=[entries[indexes[0]].beforeSha256,...indexes.map(i=>entries[i].afterSha256)],pos=chain.lastIndexOf(current);
      if(pos<0)fail('DISPOSE_STATE_DRIFT',{path:rel});
      indexes.forEach((index,step)=>{
        if(tolerateDrift){
          const entry=entries[index];
          done[index]||=(entry.state==='prepared'||(entry.action==='end-run-current'&&pairedPaths.has(rel)))&&step<pos;
        }else{
          done[index]=step<pos;
          if(entries[index].state==='applied'&&!done[index])fail('DISPOSE_STATE_DRIFT',{path:rel});
        }
      });
    }catch(e){if(!tolerateDrift)throw e;}
  }
  return done;
}

async function storeObject(backupDir,bytes){
  const hash=sha(bytes),file=path.join(backupDir,'objects',hash+'.bin');
  await fsp.mkdir(path.dirname(file),{recursive:true});
  const existing=await readOptionalBytes(file);
  if(existing!==null){if(sha(existing)!==hash)fail('DISPOSE_BACKUP_CORRUPT');return;}
  const temp=file+'.'+randomUUID()+'.tmp';
  try{await fsp.writeFile(temp,bytes,{flag:'wx'});await fsp.rename(temp,file);}
  finally{await fsp.unlink(temp).catch(()=>{});}
}

function runProcessGone(registry,{runId,agentId,method}){
  const launch=name=>parseJson(readRegistryBytes(path.join(registry,'launch',name)));
  if(method==='directExitMatches'){const exit=launch(runId+'.exit.json');return object(exit)&&directExitMatches({runId,agentId},exit);}
  const started=launch(runId+'.started.json');
  if(!object(started)||started.runId!==runId||started.agentId!==agentId||
     !Number.isSafeInteger(started.pid)||started.pid<=0||typeof started.createdAt!=='string')return false;
  let observed;try{observed=directProcessIdentity(started.pid);}catch{return false;}
  if(observed)return observed.createdAt!==started.createdAt;
  try{process.kill(started.pid,0);return false;}catch(e){return e?.code==='ESRCH';}
}

async function executeAction(context,index,action,operation){
  const {registry,agentsRoot,backupDir,journalFile,journal,hooks,assertOwner}=context;
  const entry=journal.entries[index],file=registryPath(registry,action.path),step={index,path:action.path,action:action.action};
  if(!actionPaths[action.action]?.test(action.path))fail('DISPOSE_ACTION_INVALID',{index});
  await hooks?.beforeWrite?.(step);
  const run=async()=>{
    if(!(await assertOwner()))fail('DISPOSE_LEASE_LOST',{index});
    const before=readRegistryBytes(file),current=hashOf(before);
    if(current===action.afterSha256&&action.afterSha256!==action.beforeSha256)return;
    if(current!==action.beforeSha256)fail('DISPOSE_STATE_DRIFT',{index,path:action.path});
    if(operation.kind==='end-run'&&!runProcessGone(registry,operation.recheck))fail('DISPOSE_RUN_PROCESS_ALIVE',{index,path:action.path});
    if(before!==null)await storeObject(backupDir,before);
    for(const check of operation.lockCheck??[]){
      const bytes=readRegistryBytes(registryPath(registry,check.path));
      if(bytes!==null&&hashOf(bytes)===check.sha256)await storeObject(backupDir,bytes);
    }
    entry.state='prepared';await atomicJson(journalFile,journal);
    if(!(await assertOwner()))fail('DISPOSE_LEASE_LOST',{index});
    if(operation.kind==='end-run'||operation.kind==='end-run-current'){
      await withRegistrationLock(registry,operation.terminalId,async()=>{
        if(!(await assertOwner()))fail('DISPOSE_LEASE_LOST',{index});
        for(const check of operation.lockCheck){
          if(hashOf(readRegistryBytes(registryPath(registry,check.path)))!==check.sha256){
            fail('DISPOSE_STATE_DRIFT',{index,path:check.path});
          }
        }
        await writeRegistration(registry,operation.record);
      });
    }else if(operation.kind==='write'){
      if(action.action==='mark-attachment-verified'&&
         !isDeepStrictEqual(archivedHostHashes(agentsRoot,action.summary.agentId),action.summary.host)){
        fail('DISPOSE_STATE_DRIFT',{index,path:action.path});
      }
      await atomicJson(file,operation.value);
    }else await fsp.unlink(file);
    if(hashOf(readRegistryBytes(file))!==action.afterSha256)fail('DISPOSE_READBACK_FAILED',{index,path:action.path});
  };
  if(hooks?.withActionLock)await hooks.withActionLock(action,run);else await run();
  await hooks?.afterWrite?.(step);
  entry.state='applied';await atomicJson(journalFile,journal);
}

async function runReviewedActions(context,reviewed,operations,done){
  const {journal,journalFile}=context;let next=0;
  for(const [index,action] of reviewed.actions.entries()){
    if(done[index]){
      if(journal.entries[index].state!=='applied'){journal.entries[index].state='applied';await atomicJson(journalFile,journal);}
      continue;
    }
    await executeAction(context,index,action,operations[next++]);
  }
  journal.status='done';await atomicJson(journalFile,journal);
  return {ok:true,code:null,applied:reviewed.actions};
}

async function beginJournal(backupDir,journalFile,reviewed){
  await saveReviewed(backupDir,reviewed);
  const journal={version:1,reviewHash:reviewed.reviewHash,status:'applying',entries:reviewed.actions.map(journalEntry)};
  await atomicJson(journalFile,journal);
  return journal;
}

async function applyLocked(scope,{reviewHash,backupDir,journalFile,hooks,classify},assertOwner){
  const existing=readJournal(journalFile);
  if(existing&&existing.reviewHash!==reviewHash)fail('DISPOSE_JOURNAL_CONFLICT');
  const {preview,operations}=await computePlan(scope,classify);
  let reviewed,journal,done;
  if(!existing){
    if(preview.reviewHash!==reviewHash)return mismatch(preview.reviewHash);
    reviewed=preview;journal=await beginJournal(backupDir,journalFile,reviewed);done=reviewed.actions.map(()=>false);
  }else{
    journal=existing;reviewed=loadReviewed(backupDir,reviewHash);checkJournalMatches(journal,reviewed);
    done=completedEntries(scope.registry,journal.entries);
    const finished=reviewed.actions.filter((_,i)=>done[i]),remaining=reviewed.actions.filter((_,i)=>!done[i]);
    if(canonical(preview.actions)!==canonical(remaining)||canonical(preview.untouched)!==canonical(reviewed.untouched)){
      return mismatch(sha(canonical({version:1,actions:[...finished,...preview.actions],untouched:preview.untouched})));
    }
  }
  return runReviewedActions({...scope,backupDir,journalFile,journal,hooks,assertOwner},reviewed,operations,done);
}

export async function disposeApply({
  registry,agentsRoot,reviewHash,backupDir,journalFile,hooks,
  classify=classifyMaintenance,withLock=withCleanupRegistryLock,
}={}){
  try{
    if(![registry,agentsRoot,backupDir,journalFile].every(absolute)||!DIGEST_RE.test(reviewHash??''))fail('DISPOSE_INPUT_INVALID');
    if([backupDir,journalFile].some(t=>inside(registry,t)||inside(agentsRoot,t)))fail('DISPOSE_INPUT_INVALID');
    const scope={registry,agentsRoot},journal=readJournal(journalFile);
    if(journal&&journal.reviewHash!==reviewHash)fail('DISPOSE_JOURNAL_CONFLICT');
    if(journal?.status==='done'){
      const reviewed=loadReviewed(backupDir,reviewHash);checkJournalMatches(journal,reviewed);
      if(completedEntries(registry,journal.entries).some(d=>!d))fail('DISPOSE_STATE_DRIFT');
      return {ok:true,code:null,applied:reviewed.actions};
    }
    if(!journal){const {preview}=await computePlan(scope,classify);if(preview.reviewHash!==reviewHash)return mismatch(preview.reviewHash);}
    return await withLock(registry,assertOwner=>applyLocked(scope,{reviewHash,backupDir,journalFile,hooks,classify},assertOwner));
  }catch(e){
    return {ok:false,code:typeof e?.code==='string'?e.code:'DISPOSE_FAILED',detail:object(e?.detail)?e.detail:{}};
  }finally{resetRebuildTraceCache();}
}

export function readServiceState(registry){
  const file=path.join(registry,'coordinator.lock');
  try{
    const snapshot=fileLockSnapshot(file);
    if(!snapshot)return {running:fs.existsSync(file)?null:false};
    const {owner}=snapshot;
    if(!lockPid(owner))return {running:interruptedFileLock(snapshot,{recoverPartial:true})?false:null};
    if(owner.tool==='plugin-cleanup')return {running:false};
    const alive=confirmOwnerProcessAliveSync(owner);
    return {running:alive?true:owner.tool?null:false};
  }catch{return {running:null};}
}

function assertOrdinaryDir(dir){
  noLinks(dir);
  const stat=fs.lstatSync(dir);
  if(stat.isSymbolicLink()||!stat.isDirectory()||
     fs.realpathSync.native(dir).toLowerCase()!==path.resolve(dir).toLowerCase())fail('DISPOSE_INPUT_INVALID');
}

function cleanupRootFor(stateRoot){
  if(!absolute(stateRoot))fail('DISPOSE_INPUT_INVALID');
  const root=path.join(stateRoot,'cleanup');
  noLinks(stateRoot);noLinks(root);fs.mkdirSync(root,{recursive:true});assertOrdinaryDir(root);
  return root;
}

async function withFileLock(file,busyCode,work){
  const owner={
    tool:'plugin-cleanup',pid:process.pid,token:randomUUID(),
    startedAt:new Date().toISOString(),processCreated:await processCreated(process.pid),
  };
  for(let attempt=0;;attempt++){
    try{publishExclusiveLock(file,JSON.stringify(owner));break;}catch(e){if(e.code!=='EEXIST')throw e;}
    let snapshot;try{snapshot=fileLockSnapshot(file);}catch{fail(busyCode);}
    const prior=snapshot?.owner;
    if(attempt===0&&(!lockPid(prior)||!prior.tool||prior.tool==='plugin-cleanup')&&
       await reclaimFileLock(file,snapshot,{recoverPartial:true}))continue;
    fail(busyCode);
  }
  try{return await work(async()=>{try{return ownsFileLock(file,owner);}catch{return false;}});}
  finally{try{releaseFileLock(file,owner);}catch{}}
}

const withCleanupRegistryLock=(registry,work)=>withFileLock(path.join(registry,'coordinator.lock'),'CLEANUP_SERVICE_STATE_CHANGED',work);
const cleanTitle=v=>typeof v==='string'?(v.replace(/[\u0000-\u001f\u007f-\u009f]/g,'').slice(0,80)||null):null;
const validTimestamp=v=>{const at=Date.parse(v);return Number.isFinite(at)&&at>=0?Math.trunc(at):null;};

function observedTime(registry,item){
  try{
    if(item.class==='RUN_NOT_ENDED'){const at=validTimestamp(item.evidence?.verification?.exitedAt);if(at!==null)return at;}
    if(item.class==='MCP_CONTROL_UNAVAILABLE_NOTICE'&&bridge(item.id)){
      const r=parseJson(readRegistryBytes(path.join(registry,'managed',item.id+'.json')));
      const at=validTimestamp(r?.terminalAt??r?.updatedAt??'');
      if(at!==null)return at;
    }
    if(typeof item.path!=='string'||!/^[a-zA-Z0-9_./-]+$/.test(item.path)||item.path.includes('..')||path.isAbsolute(item.path))return null;
    const file=registryPath(registry,item.path);noLinks(file);
    const stat=fs.lstatSync(file);
    return stat.isFile()?Math.trunc(stat.mtimeMs):null;
  }catch{return null;}
}

const SESSION_REF_EXTRACTORS={
  RUN_NOT_ENDED:item=>[item.evidence?.sid,item.evidence?.agentId],
  STALE_INTENT_CONFLICT:item=>[item.evidence?.sid,item.evidence?.intentAgentId??item.evidence?.managedAgentId],
  ORPHAN_DELIVERY_LEDGER:item=>[item.evidence?.managedSessionId,item.evidence?.managedAgentId],
  ATTACHMENT_RETIRED_UNVERIFIED:item=>[null,item.id],
};

function sessionReference(registry,agentsRoot,item){
  const [rawSid,rawAgentId]=MANAGED_REF_CLASSES.has(item.class)?[item.id,item.evidence?.agentId]
    :(SESSION_REF_EXTRACTORS[item.class]?.(item)??[null,null]);
  const sid=bridge(rawSid)?rawSid:null,agentId=identifier(rawAgentId)?rawAgentId:null;
  let title=null;
  if(sid){
    try{
      const rec=parseJson(readRegistryBytes(path.join(registry,'managed',sid+'.json')));
      title=cleanTitle(rec?.title??rec?.name);
    }catch{}
  }
  if(!title&&agentId){
    try{
      const target=agentId.toLowerCase()+'.json';
      title=walkAgentJsonFiles(agentsRoot,{},(dir,_f,name)=>{
        if(name.toLowerCase()!==target)return;
        const rec=parseJson(readRegistryBytes(path.join(dir,name)));
        return cleanTitle(rec?.title??rec?.name)??undefined;
      })??null;
    }catch{}
  }
  return {sid,agentId,title};
}

const blockedReason=(item,{serviceRunning})=>
  serviceRunning!==false&&item.disposition==='verify-then-clear'&&globalLedgerClasses.has(item.class)
    ?'SERVICE_RUNNING_GLOBAL_LEDGER'
    :(blockedReasons[item.class]??'NEEDS_MANUAL_REVIEW');

const cleanableEntries=(detailed,{serviceRunning})=>detailed.entries.filter(
  e=>e.actions.length>0&&!(serviceRunning!==false&&globalLedgerClasses.has(e.item.class)),
);

export function buildOnlinePreview(detailed,{serviceRunning,registry,agentsRoot}){
  const cleanable=cleanableEntries(detailed,{serviceRunning}),cleanableSet=new Set(cleanable);
  const grouped=new Map(groupOrder.map(kind=>[kind,[]]));
  for(const entry of cleanable){
    const kind=groupByClass.get(entry.item.class);
    if(!kind)continue;
    grouped.get(kind).push({
      key:entry.key,observedAt:observedTime(registry,entry.item),
      actions:entry.actions.map(a=>({
        action:a.action,operation:a.afterSha256===null?'delete':'update',relativePath:a.path,
        ...(Number.isSafeInteger(a.summary?.entryCount)&&a.summary.entryCount>=0?{entryCount:a.summary.entryCount}:{}),
        ...(Array.isArray(a.summary?.removedFields)?{removedFields:a.summary.removedFields.filter(f=>removedFieldWhitelist.has(f))}:{}),
      })),
    });
  }
  const groups=[...grouped].filter(([,items])=>items.length).map(([kind,items])=>({
    kind,count:items.length,dates:[...new Set(items.map(i=>i.observedAt).filter(Number.isSafeInteger))].sort((a,b)=>a-b),items,
  }));
  const blocked=detailed.entries.filter(e=>!cleanableSet.has(e)&&e.item.class!=='OLD_EPOCH_NOT_ENDED').map(entry=>{
    const reason=blockedReason(entry.item,{serviceRunning});
    return {
      key:entry.key,reason,sessionTitle:sessionReference(registry,agentsRoot,entry.item).title,
      canOpenSessions:reason==='SESSION_START_FAILED'||(reason==='SESSION_RUNNING'&&serviceRunning!==false),count:1,
    };
  });
  return {reviewHash:detailed.preview.reviewHash,cleanableCount:cleanable.length,serviceRunning,groups,blocked,checkedAt:Date.now()};
}

function onlineErrorCode(error){
  const code=typeof error?.code==='string'?error.code:'';
  return onlineErrors[code]??(/lease busy/i.test(error?.message??'')?'LOCK_BUSY'
    :code.startsWith('DISPOSE_BACKUP')?'BACKUP_FAILED':'APPLY_FAILED');
}

function actionLock(item){
  if(item.class==='RUN_NOT_ENDED'&&bridge(item.evidence?.sid))return {kind:'lease',sid:item.evidence.sid};
  if((item.class==='STALE_INTENT_CONFLICT'||item.class==='MCP_CONTROL_UNAVAILABLE_NOTICE')&&bridge(item.id)){
    return {kind:'lease',sid:item.id};
  }
  if(item.class==='CLEAR_RECEIPT_RESIDUE'&&identifier(item.receipt?.terminalId)){
    return {kind:'registration',terminalId:item.receipt.terminalId};
  }
  return null;
}

export async function disposePreviewOnline({registry,agentsRoot}={}){
  const scope=assertScope({registry,agentsRoot}),serviceRunning=readServiceState(registry).running;
  return buildOnlinePreview(await disposePreviewDetailed(scope),{serviceRunning,...scope});
}

export async function disposeApplyOnline({registry,agentsRoot,stateRoot,reviewHash,selectedKeys,serviceRunning,hooks}={}){
  try{
    if(![registry,agentsRoot,stateRoot].every(absolute))fail('DISPOSE_INPUT_INVALID');
    if(!DIGEST_RE.test(reviewHash??''))fail('DISPOSE_REVIEW_HASH_MISMATCH');
    if(!Array.isArray(selectedKeys)||selectedKeys.length<1||selectedKeys.length>500||
       selectedKeys.some(k=>typeof k!=='string'||!DIGEST_RE.test(k))){
      fail('DISPOSE_SELECTION_INVALID');
    }
    const uniqueKeys=[...new Set(selectedKeys)],cleanupRoot=path.join(stateRoot,'cleanup');
    if(inside(registry,cleanupRoot)||inside(agentsRoot,cleanupRoot)||
       inside(cleanupRoot,registry)||inside(cleanupRoot,agentsRoot))fail('DISPOSE_INPUT_INVALID');
    const current=readServiceState(registry);
    if(current.running!==serviceRunning)return {ok:false,code:'SERVICE_STATE_CHANGED'};
    const detailed=await disposePreviewDetailed({registry,agentsRoot});
    const cleanable=cleanableEntries(detailed,{serviceRunning:current.running});
    const byKey=new Map(cleanable.map(e=>[e.key,e]));
    if(detailed.preview.reviewHash!==reviewHash){
      const blocked=buildOnlinePreview(detailed,{serviceRunning:current.running,registry,agentsRoot}).blocked;
      const alive=blocked.some(item=>uniqueKeys.includes(item.key)&&item.reason==='PROCESS_ALIVE_OR_UNCONFIRMED'&&
        detailed.entries.some(e=>e.key===item.key&&e.item.class==='RUN_NOT_ENDED'&&
          e.item.evidence?.verification?.reason==='PROCESS_STILL_ALIVE'));
      return {ok:false,code:alive?'RUN_PROCESS_ALIVE':'STALE_PREVIEW'};
    }
    if(uniqueKeys.some(k=>!byKey.has(k)))return {ok:false,code:'SELECTION_INVALID'};
    const selected=cleanable.filter(e=>uniqueKeys.includes(e.key));
    const missingKeys=[...new Set(selected.flatMap(e=>e.dependencies.filter(k=>!uniqueKeys.includes(k))))];
    if(missingKeys.length)return {ok:false,code:'SELECTION_INVALID',missingKeys};
    const actions=selected.flatMap(e=>e.actions),operations=selected.flatMap(e=>e.operations);
    const filteredHash=sha(canonical({version:1,actions,untouched:[]})),reviewed={version:1,reviewHash:filteredHash,actions,untouched:[]};
    const runId=new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14)+'-'+randomUUID().replace(/-/g,'').slice(0,8);
    const runDir=path.join(cleanupRoot,'runs',runId),backupDir=path.join(runDir,'backup'),journalFile=path.join(runDir,'journal.json');
    const lockPlan=new Map(),dependencyChecks=new Map();
    for(const entry of selected){
      const plan=actionLock(entry.item);
      if(plan)for(const a of entry.actions)lockPlan.set(a,plan);
      if(entry.item.class==='CLEAR_RECEIPT_RESIDUE'){
        const rel='runs/'+entry.item.receipt.runId+'.json';
        for(const a of entry.actions)dependencyChecks.set(a,{path:rel,sha256:entry.reads.get(rel)});
      }
    }
    const lockedRun=(action,run)=>{
      const plan=lockPlan.get(action);
      const exec=async()=>{
        const check=dependencyChecks.get(action);
        if(check&&hashOf(readRegistryBytes(registryPath(registry,check.path)))!==check.sha256)fail('DISPOSE_STATE_DRIFT');
        return run();
      };
      if(!plan)return exec();
      return plan.kind==='lease'
        ?recoveryLease(registry,plan.sid,exec,{waitMs:800,settleMs:0})
        :withRegistrationLock(registry,plan.terminalId,exec);
    };
    const onlineHooks={
      ...hooks,
      withActionLock:async(a,run)=>hooks?.withActionLock?hooks.withActionLock(a,()=>lockedRun(a,run)):lockedRun(a,run),
    };
    const apply=async assertOwner=>{
      if(cleanupRootFor(stateRoot)!==path.resolve(cleanupRoot))fail('DISPOSE_INPUT_INVALID');
      fs.mkdirSync(path.join(backupDir,'objects'),{recursive:true});
      assertOrdinaryDir(runDir);
      const journal=await beginJournal(backupDir,journalFile,reviewed);
      try{
        const ctx={registry,agentsRoot,backupDir,journalFile,journal,hooks:onlineHooks,assertOwner};
        return await runReviewedActions(ctx,reviewed,operations,actions.map(()=>false));
      }catch(error){
        let done;
        try{done=completedEntries(registry,journal.entries);}
        catch{done=completedEntries(registry,journal.entries,{tolerateDrift:true});}
        if(!done.some(Boolean))throw error;
        let offset=0;const cleanedKeys=[],remainingKeys=[];
        for(const entry of selected){
          (done.slice(offset,offset+entry.actions.length).every(Boolean)?cleanedKeys:remainingKeys).push(entry.key);
          offset+=entry.actions.length;
        }
        await atomicJson(path.join(runDir,'partial.json'),{
          v:1,id:runId,completedAt:Date.now(),cleanedKeys,remainingKeys,backupPath:backupDir,
        }).catch(()=>{});
        return {ok:false,code:onlineErrorCode(error),runId,backupPath:backupDir,cleanedKeys,remainingKeys};
      }
    };
    const lockFile=path.join(cleanupRootFor(stateRoot),'cleanup.lock');
    const result=await withFileLock(lockFile,'CLEANUP_LOCK_BUSY',assertSerial=>current.running===false
      ?withCleanupRegistryLock(registry,assertReg=>apply(async()=>await assertSerial()&&await assertReg()))
      :apply(assertSerial));
    if(!result.ok)return result;
    const completedAt=Date.now();
    try{
      await atomicJson(path.join(runDir,'meta.json'),{
        v:1,id:runId,completedAt,cleanedCount:selected.length,actionCount:actions.length,
        reviewHash:filteredHash,backupDir,mode:current.running===false?'online-stopped':'online-running',
      });
    }catch{}
    const skipped=buildOnlinePreview(detailed,{serviceRunning:current.running,registry,agentsRoot}).blocked;
    return {ok:true,runId,cleanedCount:selected.length,backupPath:backupDir,completedAt,skipped};
  }catch(e){return {ok:false,code:onlineErrorCode(e)};}
  finally{resetRebuildTraceCache();}
}
