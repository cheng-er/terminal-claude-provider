import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {terminalSessionId} from '../provider-persistence.mjs';

export const PROVIDER='terminal-claude';
export const DIGEST_RE=/^[a-f0-9]{64}$/;
export const ID_RE=/^[a-zA-Z0-9_-]{1,128}$/;
export const TERMINAL_STATES=new Set(['archived','closed','stopped']);
export const KNOWN_DELIVERY_STATES=new Set(['queued','writing','verifying','delivered','expired','cancelled','unverified']);

export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const compareText=(a,b)=>a<b?-1:a>b?1:0;
export const identifier=v=>typeof v==='string'&&ID_RE.test(v);
export const bridge=v=>identifier(v)&&v.startsWith('terminal-')&&v.length>9;
export const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
export const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export const settledBase=s=>s==='delivered'||s==='expired'||s==='cancelled';
export const registryPath=(registry,rel)=>path.join(registry,...rel.split('/'));
export function inside(parent,child){
  const r=path.relative(path.resolve(parent),path.resolve(child));
  return r===''||(!r.startsWith('..')&&!path.isAbsolute(r));
}
export function canonical(v){
  if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
  if(object(v))return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
  return JSON.stringify(v);
}
export const sortedCounts=counts=>Object.fromEntries(Object.keys(counts).sort(compareText).map(k=>[k,counts[k]]));
export function emitItem(items,cls,rel,id,disposition,evidence,root='registry'){
  items.push({class:cls,path:rel,root,id,disposition,evidence});
}
export const isArchiveConfirmedSettled=(item,confirmed,now)=>settledBase(item?.state)||
  (confirmed&&(item?.state==='unverified'||(item?.state==='verifying'&&Number.isFinite(item?.verifyDeadline)&&item.verifyDeadline<now)));
export const deliveryStatesOf=entries=>[
  ...new Set(entries.map(i=>KNOWN_DELIVERY_STATES.has(i?.state)?i.state:'invalid')),
].sort(compareText);
export const mcpNoticeFlags=m=>({
  hasNotice:object(m?.notice)&&m.notice.kind==='mcp-control-unavailable',
  hasAvailability:object(m?.mcpAvailability)&&m.mcpAvailability.source==='native-mcp-control',
});

export function checkAgentIdentity(record,agentId){
  const p=record?.persistence;
  if(!object(record)||record.id!==agentId||record.provider!==PROVIDER||p?.provider!==PROVIDER||
     [record.cwd,record.createdAt,record.updatedAt].some(v=>typeof v!=='string')||
     typeof p.sessionId!=='string'||(p.metadata!==undefined&&!object(p.metadata))){
    return {ok:false,reason:'AGENT_IDENTITY_INVALID',sid:null};
  }
  let sid,encoded;
  try{sid=terminalSessionId(p);if(p.sessionId.startsWith('plugin:'))encoded=JSON.parse(p.sessionId.slice(7));}
  catch{return {ok:false,reason:'AGENT_PERSISTENCE_INVALID',sid:null};}
  const meta=p.metadata?.pluginProviderPersistence,expected={version:1,data:{sessionId:sid}};
  if(!bridge(sid)||(meta!==undefined&&!equal(meta,expected))||(encoded!==undefined&&!equal(encoded,expected))||
     (p.nativeHandle!==undefined&&p.nativeHandle!==sid))return {ok:false,reason:'AGENT_PERSISTENCE_MISMATCH',sid:null};
  return {ok:true,sid};
}

export function isValidOldEpochRow(entry,m,agentId,sid){
  const {row,terminalId,history}=entry;
  return !history&&object(row)&&terminalId!==m.terminalId&&row.runId!==m.runId&&row.managed===true&&
    row.archived===true&&row.agentId===agentId&&(row.acpSessionId===undefined||row.acpSessionId===sid)&&
    (row.terminalId===undefined||row.terminalId===terminalId)&&
    (row.workspaceId===undefined||row.workspaceId===m.workspaceId)&&identifier(terminalId)&&identifier(row.runId);
}

export const currentEpochMatches=(related,m)=>related.filter(
  ({row,terminalId,history})=>!history&&object(row)&&terminalId===m.terminalId&&row.runId===m.runId,
);

export const isOldEpochOnly=(related,m,agentId,sid)=>related.length>0&&currentEpochMatches(related,m).length===0&&
  related.every(entry=>isValidOldEpochRow(entry,m,agentId,sid));

export function noLinks(file,verifiedDirs,{bigint=false}={}){
  let at=path.resolve(file),leaf=true,leafStat=null;
  const newlyVerified=[],one=bigint?1n:1;
  for(;;){
    const key=verifiedDirs?at.toLowerCase():null;
    if(!leaf&&verifiedDirs?.has(key))break;
    const stat=fs.lstatSync(at,{throwIfNoEntry:false,bigint});
    if(stat){
      if(stat.isSymbolicLink()||(stat.isFile()&&stat.nlink!==one))throw Object.assign(Error('LINK_FORBIDDEN'),{code:'LINK_FORBIDDEN'});
      if(leaf)leafStat=stat;else if(verifiedDirs&&stat.isDirectory())newlyVerified.push(key);
    }
    leaf=false;
    const parent=path.dirname(at);
    if(parent===at)break;
    at=parent;
  }
  if(verifiedDirs)for(const key of newlyVerified)verifiedDirs.add(key);
  return leafStat;
}

const utf8Decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});

function parseStrictJson(raw){
  if(raw.length>=3&&raw[0]===0xef&&raw[1]===0xbb&&raw[2]===0xbf)return {ok:false,reason:'UTF8_BOM'};
  let source,value;
  try{source=utf8Decoder.decode(raw);}catch{return {ok:false,reason:'INVALID_UTF8'};}
  if(source.startsWith('\uFEFF'))return {ok:false,reason:'UTF8_BOM'};
  try{value=JSON.parse(source);}catch{return {ok:false,reason:'INVALID_JSON'};}
  const len=source.length;let i=0;
  const ws=()=>{while(i<len){const c=source.charCodeAt(i);if(c===32||c===9||c===10||c===13)i++;else break;}};
  const scanStr=decode=>{
    const start=i++;let hasEsc=false;
    while(i<len){
      const c=source.charCodeAt(i);
      if(c===92){hasEsc=true;i+=2;continue;}
      if(c===34){const end=i++;return !decode?undefined:hasEsc?JSON.parse(source.slice(start,end+1)):source.slice(start+1,end);}
      i++;
    }
    throw SyntaxError('unterminated');
  };
  function checkNode(){
    ws();if(i>=len)return false;
    const c=source.charCodeAt(i);
    if(c===123||c===91){
      const close=c===123?125:93;i++;ws();
      if(source.charCodeAt(i)===close){i++;return true;}
      const seen=c===123?new Set():null;
      for(;;){
        if(seen){ws();const key=scanStr(true);if(seen.has(key))return false;seen.add(key);ws();i++;}
        if(!checkNode())return false;
        ws();if(source.charCodeAt(i)===44){i++;continue;}
        i++;return true;
      }
    }
    if(c===34){scanStr(false);return true;}
    while(i<len){const ch=source.charCodeAt(i);if(ch===32||ch===9||ch===10||ch===13||ch===44||ch===93||ch===125)break;i++;}
    return true;
  }
  try{if(!checkNode())return {ok:false,reason:'DUPLICATE_JSON_KEY'};}catch{return {ok:false,reason:'INVALID_JSON'};}
  return {ok:true,value};
}

const sameFileIdentity=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;

function readSafeBytes(file,verifiedDirs){
  let observedBefore=false;
  try{
    const resolved=path.resolve(file),before=noLinks(resolved,verifiedDirs,{bigint:true});
    if(!before)return {ok:true,missing:true,raw:null,size:0,sha256:null};
    observedBefore=true;
    if(!before.isFile())return {ok:false,missing:false,reason:'NON_REGULAR_FILE'};
    const fd=fs.openSync(resolved,'r');
    try{
      const opened=fs.fstatSync(fd,{bigint:true});
      if(!opened.isFile())return {ok:false,missing:false,reason:'NON_REGULAR_FILE'};
      if(opened.nlink!==1n)return {ok:false,missing:false,reason:'LINK_FORBIDDEN'};
      if(!sameFileIdentity(before,opened))return {ok:false,missing:false,reason:'FILE_IDENTITY_CHANGED'};
      const raw=fs.readFileSync(fd);
      const afterFd=fs.fstatSync(fd,{bigint:true});
      const afterPath=noLinks(resolved,null,{bigint:true});
      if(!afterPath)return {ok:false,missing:false,reason:'FILE_IDENTITY_CHANGED'};
      if(!afterFd.isFile()||!afterPath.isFile())return {ok:false,missing:false,reason:'NON_REGULAR_FILE'};
      if(afterFd.nlink!==1n||afterPath.nlink!==1n)return {ok:false,missing:false,reason:'LINK_FORBIDDEN'};
      if(!sameFileIdentity(opened,afterFd)||!sameFileIdentity(opened,afterPath)||BigInt(raw.length)!==opened.size){
        return {ok:false,missing:false,reason:'FILE_IDENTITY_CHANGED'};
      }
      let digest;
      return {ok:true,missing:false,raw,size:raw.length,get sha256(){return digest??=sha(raw);}};
    }finally{fs.closeSync(fd);}
  }catch(e){
    if(e?.code==='ENOENT')return observedBefore
      ?{ok:false,missing:false,reason:'FILE_IDENTITY_CHANGED'}
      :{ok:true,missing:true,raw:null,size:0,sha256:null};
    return {ok:false,missing:false,reason:e?.code==='LINK_FORBIDDEN'?'LINK_FORBIDDEN':'FILE_READ_ERROR'};
  }
}

function parseSafeJson(res){
  if(!res.ok||res.missing)return {...res,value:null};
  const parsed=parseStrictJson(res.raw);
  return parsed.ok
    ?{ok:true,missing:false,raw:res.raw,value:parsed.value,get sha256(){return res.sha256;}}
    :{ok:false,missing:false,reason:parsed.reason,get sha256(){return res.sha256;},value:null};
}

export const readSafeJson=file=>parseSafeJson(readSafeBytes(file));

export function createMaintenanceIo(){
  const verifiedDirs=new Set(),scans=new Map(),bytes=new Map(),jsons=new Map(),snapshots=new Map();
  const cached=(map,file,compute)=>{const k=path.resolve(file).toLowerCase();if(!map.has(k))map.set(k,compute(k));return map.get(k);};
  const safeScan=dir=>cached(scans,dir,key=>{
    try{
      noLinks(dir,verifiedDirs);
      const entries=fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>compareText(a.name,b.name));
      verifiedDirs.add(key);
      return {ok:true,entries};
    }catch(e){
      return e?.code==='ENOENT'?{ok:true,entries:[]}
        :{ok:false,reason:e?.code==='LINK_FORBIDDEN'?'LINK_FORBIDDEN':'DIR_READ_ERROR'};
    }
  });
  const safeReadBytes=file=>cached(bytes,file,()=>readSafeBytes(file,verifiedDirs));
  const safeReadJson=file=>cached(jsons,file,()=>parseSafeJson(safeReadBytes(file)));
  return {verifiedDirs,safeScan,safeReadBytes,safeReadJson,snapshots};
}

function buildIndex(bindingsState,rows,managedRows){
  const bindingsByRun=new Map(),historyByRun=new Map(),managedByRunList=new Map();
  const rowsByRun=new Map(),rowsByAgent=new Map(),rowsBySid=new Map(),rowsByTerminal=new Map();
  const add=(map,k,v)=>{if(k==null)return;let l=map.get(k);if(!l)map.set(k,l=[]);l.push(v);};
  if(object(bindingsState?.bindings)){
    for(const [terminalId,b] of Object.entries(bindingsState.bindings))if(object(b))add(bindingsByRun,b.runId,{terminalId,b});
  }
  if(Array.isArray(bindingsState?.history))for(const b of bindingsState.history)if(object(b))add(historyByRun,b.runId,b);
  for(const m of managedRows)add(managedByRunList,m.runId,m);
  for(const entry of rows){
    if(object(entry.row)){
      add(rowsByRun,entry.row.runId,entry);
      add(rowsByAgent,entry.row.agentId,entry);
      add(rowsBySid,entry.row.acpSessionId,entry);
    }
    if(!entry.history)add(rowsByTerminal,entry.terminalId,entry);
  }
  return {
    bindingsByRun,historyByRun,managedByRunList,rowsByRun,rowsByAgent,rowsBySid,rowsByTerminal,
    related(agentId,sid,m){
      const out=[],seen=new Set();
      for(const list of [rowsByAgent.get(agentId),rowsBySid.get(sid),m&&rowsByRun.get(m.runId),m&&rowsByTerminal.get(m.terminalId)]){
        if(list)for(const e of list)if(!seen.has(e)){seen.add(e);out.push(e);}
      }
      return out;
    },
  };
}

export function scanJsonDir(registry,sub,io,onEntry,onError){
  const dir=path.join(registry,sub),scanRes=io.safeScan(dir);
  if(!scanRes.ok){onError?.(sub,sub,scanRes.reason,null);return false;}
  for(const entry of scanRes.entries){
    if(entry.isDirectory()||!entry.name.endsWith('.json'))continue;
    const rel=sub+'/'+entry.name,stem=entry.name.slice(0,-5),res=io.safeReadJson(path.join(dir,entry.name));
    if(!res.ok){onError?.(rel,stem||entry.name,res.reason,res.sha256??null);continue;}
    if(!res.missing)onEntry({name:entry.name,rel,stem,value:res.value,sha256:res.sha256});
  }
  return true;
}

function createRunLookups(registry,snap,io){
  const runCache=new Map(),rootCache=new Map(),ownerCache=new Map();
  const readCached=(cache,rel,id)=>{
    if(!identifier(id))return null;
    if(!cache.has(id)){const res=io.safeReadJson(path.join(registry,rel));cache.set(id,res.ok&&!res.missing?res.value:null);}
    return cache.get(id);
  };
  const readRun=id=>readCached(runCache,path.join('runs',id+'.json'),id);
  const readRoot=id=>readCached(rootCache,id+'.json',id);
  const resolveOwnerRun=runId=>{
    let ownerId=runId,reg=readRun(runId);
    if(reg===null&&runId.endsWith('-exit')){ownerId=runId.slice(0,-5);reg=readRun(ownerId);}
    return {ownerId,reg};
  };
  const activeEnd=r=>r.ended===true&&typeof r.endReason==='string'&&r.endReason&&r.endReason!=='clear'&&r.endReason!=='resume';
  const archiveConfirmedOwner=runId=>{
    if(!identifier(runId)||!snap.ledgerValid)return null;
    if(ownerCache.has(runId))return ownerCache.get(runId);
    const {ownerId,reg}=resolveOwnerRun(runId);
    let result=null;
    if(reg?.v===1&&reg.runId===ownerId&&identifier(reg.terminalId)&&activeEnd(reg)){
      let confirmed=false,ok=true;
      const check=(list,pred)=>{for(const item of list??[]){if(!pred(item)){ok=false;return;}confirmed=true;}};
      check(snap.idx.bindingsByRun.get(ownerId),({terminalId,b})=>terminalId===reg.terminalId&&b.archived===true);
      if(ok)check(snap.idx.historyByRun.get(ownerId),b=>b.terminalId===reg.terminalId&&b.archived===true);
      if(ok){
        const cur=readRoot(reg.terminalId);
        if(cur&&(cur.v!==1||cur.terminalId!==reg.terminalId||!cur.runId||(cur.runId===ownerId&&!activeEnd(cur))))ok=false;
      }
      if(ok)check(snap.idx.managedByRunList.get(ownerId),b=>b.terminalId===reg.terminalId&&b.state==='archived'&&b.nativeArchived===true);
      if(ok&&confirmed)result=reg.terminalId;
    }
    ownerCache.set(runId,result);
    return result;
  };
  const findLedgerOrphanInfo=(stem,row)=>{
    if(!identifier(stem))return {orphan:false};
    const {ownerId,reg}=resolveOwnerRun(stem);
    if(object(reg)&&reg.v===1&&reg.runId===ownerId){
      if(reg.managedSessionId!==undefined||reg.managedAgentId!==undefined){
        const sid=reg.managedSessionId,mEntry=bridge(sid)?snap.managed.get(sid):null;
        if(mEntry&&mEntry.m.agentId===reg.managedAgentId)return {orphan:false};
        return {
          orphan:true,orphanReason:'MANAGED_RECORD_MISSING',
          managedSessionId:bridge(sid)?sid:null,
          managedAgentId:identifier(reg.managedAgentId)?reg.managedAgentId:null,
        };
      }
      return {orphan:false};
    }
    if(snap.managedByRun.has(ownerId)||snap.managedByRun.has(stem))return {orphan:false};
    if(snap.ledgerValid){
      const a=snap.idx.rowsByRun.get(ownerId)??[],bList=stem!==ownerId?(snap.idx.rowsByRun.get(stem)??[]):[];
      const matching=bList.length?[...new Set([...a,...bList])]:a;
      if(matching.length){
        if(matching.some(e=>e.row.managed!==true))return {orphan:false};
        for(const e of matching){
          if(bridge(e.row.acpSessionId)&&snap.managed.has(e.row.acpSessionId))return {orphan:false};
          if(snap.managedRows.some(m=>m.agentId===e.row.agentId&&(m.runId===ownerId||m.terminalId===e.terminalId)))return {orphan:false};
        }
        const first=matching[0].row;
        return {
          orphan:true,orphanReason:'MANAGED_RECORD_MISSING',
          managedSessionId:bridge(first.acpSessionId)?first.acpSessionId:null,
          managedAgentId:identifier(first.agentId)?first.agentId:null,
        };
      }
      if(identifier(row?.terminalId)&&Object.hasOwn(snap.bindingsState.bindings,row.terminalId)&&
         snap.bindingsState.bindings[row.terminalId]?.managed!==true)return {orphan:false};
    }
    return {orphan:true,orphanReason:'OWNER_MISSING',managedSessionId:null,managedAgentId:null};
  };
  const inspectLedgerRow=(stem,row,now)=>{
    const ownerTerminal=archiveConfirmedOwner(stem);
    const confirmed=ownerTerminal!==null&&object(row)&&row.v===1&&
      (row.runId===undefined||row.runId===stem)&&(row.terminalId===undefined||row.terminalId===ownerTerminal);
    if(!object(row)||!Array.isArray(row.entries))return {ownerTerminal,confirmed,validRow:false,unsettled:null,states:['invalid-entries']};
    const unsettled=row.entries.filter(item=>!isArchiveConfirmedSettled(
      item,confirmed&&(item?.runId===undefined||item.runId===stem||archiveConfirmedOwner(item.runId)!==null),now,
    ));
    return {ownerTerminal,confirmed,validRow:true,unsettled,states:deliveryStatesOf(unsettled)};
  };
  return {archiveConfirmedOwner,findLedgerOrphanInfo,inspectLedgerRow};
}

export function loadMaintenanceState(registry,agentsRoot,io){
  const cacheKey=path.resolve(registry).toLowerCase()+'\0'+(typeof agentsRoot==='string'?agentsRoot:'');
  if(io.snapshots?.has(cacheKey))return io.snapshots.get(cacheKey);
  const {safeScan,safeReadJson}=io,loadIssues=[];
  const other=(rel,id,ev,root)=>emitItem(loadIssues,'PROJECTION_OTHER',rel,id,'user',ev,root);
  const regScan=safeScan(registry);
  if(!regScan.ok){
    other('.','registry',{reason:regScan.reason});
    const f={regOk:false,regScan,loadIssues};
    io.snapshots?.set(cacheKey,f);
    return f;
  }
  const managed=new Map(),managedByRun=new Map(),managedAgents=new Set(),managedRows=[];
  scanJsonDir(registry,'managed',io,({name,rel,stem,value:m})=>{
    if(!object(m)||m.v!==1||!bridge(m.acpSessionId)||name!==m.acpSessionId+'.json'||!identifier(m.agentId)){
      other(rel,stem||name,{reason:'INVALID_MANAGED_RECORD'});
      return;
    }
    managed.set(m.acpSessionId,{m,rel});
    managedAgents.add(m.agentId);
    managedRows.push(m);
    if(identifier(m.runId))managedByRun.set(m.runId,m.acpSessionId);
  },(rel,id,reason,sha256)=>other(rel,id,sha256===null&&rel==='managed'?{reason}:{reason,sha256}));
  const agents=new Map(),auxAgents=new Map(),agentsBySid=new Map();
  const storedIds=new Map(),duplicateAgentIds=new Set(),corruptAgentIds=new Set();
  if(typeof agentsRoot==='string'&&agentsRoot.length>0){
    const agentsScan=safeScan(agentsRoot);
    if(!agentsScan.ok){other('.','agentsRoot',{reason:agentsScan.reason},'agentsRoot');}
    else for(const folder of ['', ...agentsScan.entries.filter(e=>e.isDirectory()).map(e=>e.name)]){
      const dir=folder?path.join(agentsRoot,folder):agentsRoot,folderScan=folder?safeScan(dir):agentsScan;
      if(!folderScan.ok){other(folder,folder,{reason:folderScan.reason},'agentsRoot');continue;}
      for(const file of folderScan.entries){
        if(file.isDirectory()||!file.name.endsWith('.json'))continue;
        const rel=folder?folder+'/'+file.name:file.name,agentId=path.basename(file.name,'.json');
        const res=safeReadJson(path.join(dir,file.name));
        if(!res.ok){
          other(rel,agentId||file.name,{reason:res.reason,sha256:res.sha256??null},'agentsRoot');
          if(identifier(agentId))corruptAgentIds.add(agentId);
          continue;
        }
        if(res.missing)continue;
        const record=res.value;
        if(identifier(record?.id))storedIds.set(record.id,(storedIds.get(record.id)??0)+1);
        if(record?.provider!==PROVIDER&&!managedAgents.has(agentId))continue;
        if(!identifier(agentId)){other(rel,file.name,{reason:'INVALID_AGENT_ID'},'agentsRoot');continue;}
        const checked=checkAgentIdentity(record,agentId);
        if(object(record)&&!auxAgents.has(agentId)){
          let rawSid=checked.sid;
          if(!rawSid&&record.persistence){try{rawSid=terminalSessionId(record.persistence);}catch{rawSid=null;}}
          auxAgents.set(agentId,{record,sid:rawSid,sidValid:checked.ok});
          if(bridge(rawSid)){let s=agentsBySid.get(rawSid);if(!s)agentsBySid.set(rawSid,s=new Set());s.add(agentId);}
        }
        if(agents.has(agentId)){duplicateAgentIds.add(agentId);other(rel,agentId,{reason:'DUPLICATE_AGENT_ID'},'agentsRoot');continue;}
        agents.set(agentId,{rel,record,checked,sha256:res.sha256});
      }
    }
  }
  let ledgerValid=true,bindingsState={v:1,bindings:{}},rows=[];
  const ledgerRes=safeReadJson(path.join(registry,'bindings.json'));
  if(!ledgerRes.ok){other('bindings.json','bindings',{reason:ledgerRes.reason,sha256:ledgerRes.sha256??null});ledgerValid=false;}
  else if(!ledgerRes.missing){
    bindingsState=ledgerRes.value;
    if(!object(bindingsState)||bindingsState.v!==1||!object(bindingsState.bindings)||
       (bindingsState.history!==undefined&&!Array.isArray(bindingsState.history))){
      other('bindings.json','bindings',{reason:'INVALID_BINDINGS_LEDGER'});ledgerValid=false;
    }else{
      rows=[
        ...Object.entries(bindingsState.bindings).map(([terminalId,row])=>({terminalId,row,history:false})),
        ...(bindingsState.history??[]).map(row=>({terminalId:row?.terminalId,row,history:true})),
      ];
      if(rows.some(({row})=>!object(row))){other('bindings.json','bindings',{reason:'INVALID_BINDING_ROW'});ledgerValid=false;}
    }
  }
  const snap={
    regOk:true,regScan,loadIssues,managed,managedByRun,managedAgents,managedRows,
    agents,auxAgents,agentsBySid,storedIds,duplicateAgentIds,corruptAgentIds,
    ledgerValid,bindingsState,rows,idx:buildIndex(bindingsState,rows,managedRows),
  };
  snap.lookups=createRunLookups(registry,snap,io);
  io.snapshots?.set(cacheKey,snap);
  return snap;
}
