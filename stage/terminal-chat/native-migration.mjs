// Offline normalized inventory only. This module never opens a daemon or writes files.
import fs from 'node:fs';
import path from 'node:path';
import {hash} from './deployment.mjs';

const identityKeys=['agentId','acpSessionId','claudeSessionId','runId','terminalId'];
const id=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(value);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const canonical=value=>JSON.stringify(value,Object.keys(value).sort());
const forbidden=/^(?:token|.*token|password|secret|.*secret|api[_-]?key|authorization|credentials|launchEnv|env)$/i;

// Official shapes, with stricter migration consistency checks aligned with A's decoder.
export function decodePluginHandle(handle,sessionKey='sessionId'){
 const parse=p=>{if(!object(p)||Object.keys(p).sort().join(',')!=='data,version'||p.version!==1||!object(p.data)||typeof p.data[sessionKey]!=='string'||!p.data[sessionKey])throw Error('Invalid plugin provider persistence');return p;};
 const metadata=handle?.metadata?.pluginProviderPersistence,id=handle?.sessionId;
 const fromMetadata=metadata===undefined?undefined:parse(metadata);
 const fromEncoded=typeof id==='string'&&id.startsWith('plugin:')?parse(JSON.parse(id.slice(7))):undefined;
 if(fromMetadata&&(fromEncoded&&(fromEncoded.data[sessionKey]!==fromMetadata.data[sessionKey]||fromEncoded.version!==fromMetadata.version)||!fromEncoded&&id&&id!==fromMetadata.data[sessionKey])){
  throw Object.assign(Error('Conflicting persistence identities'),{code:'PERSISTENCE_IDENTITY_CONFLICT'});
 }
 if(!fromMetadata&&!fromEncoded)throw Error('Invalid plugin provider persistence');
 return fromMetadata??fromEncoded;
}

export function preflight(options,io=fs){
 const issues=[],snapshots=new Map(),mappings=[],counts={agents:0,queued:0,writing:0,verifying:0,unverified:0,settled:0,approvals:0};
 const issue=(code,location='input')=>issues.push({code,location});
 for(const key of ['sourceRegistry','candidate','version','config'])if(!options?.[key]||!path.isAbsolute(options[key]))throw Error('Explicit absolute --'+key+' is required');
 const root=path.dirname(options.sourceRegistry);
 const read=(file,label,json=true)=>{
  // No implicit paths, home-directory search, credential files, or symbolic links.
  if(/credentials|\.key$|\.env(?:$|\.)/i.test(path.basename(file))){issue('CREDENTIAL_PATH',label);return;}
  try{
   const absolute=path.resolve(file),real=io.realpathSync(absolute);
   if(path.normalize(real).toLowerCase()!==path.normalize(absolute).toLowerCase()){issue('SYMLINK_PATH',label);return;}
   const bytes=io.readFileSync(absolute);snapshots.set(label,{file:absolute,hash:hash(bytes)});
   if(!json)return bytes;
   let data;try{data=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));}catch{issue('INVALID_JSON',label);return;}
   const scan=value=>{if(!value||typeof value!=='object')return;for(const [k,v] of Object.entries(value)){if(forbidden.test(k))issue('CREDENTIAL_FIELD',label);else scan(v);}};scan(data);return data;
  }catch{issue('READ_FAILED',label);}
 };
 const registry=read(options.sourceRegistry,'registry'),candidate=read(options.candidate,'candidate',false),version=read(options.version,'version'),config=read(options.config,'config');
 const validConfig=object(config)&&id(config.providerId)&&Number.isInteger(config.persistenceVersion)&&config.persistenceVersion>=0&&id(config.sessionKey)&&['metadata','plugin-id'].includes(config.handleMode)&&typeof config.targetPaseoVersion==='string';
 if(!validConfig)issue('INVALID_CONFIG');
 if(!object(version)||typeof version.version!=='string')issue('INVALID_VERSION');
 else if(validConfig&&version.version!==config.targetPaseoVersion)issue('VERSION_MISMATCH');
 if(!object(registry)||registry.v!==1||registry.format!=='m6-offline-inventory'||!Array.isArray(registry.agents)||!registry.agents.length)issue('INVALID_INVENTORY');
 else {
  const unique=Object.fromEntries(identityKeys.map(k=>[k,new Set()]));
  registry.agents.forEach((a,index)=>{
   const loc='agents/'+index;counts.agents++;
   if(!object(a)){issue('INVALID_AGENT',loc);return;}
   for(const k of identityKeys){if(!id(a[k]))issue('MISSING_IDENTITY',loc+'/'+k);else if(unique[k].has(a[k]))issue('DUPLICATE_IDENTITY',loc+'/'+k);else unique[k].add(a[k]);}
   if(!Number.isInteger(a.generation)||a.generation<1||!(a.bindingMode==='traditional'&&a.epoch===null)&&(!Number.isInteger(a.epoch)||a.epoch<1))issue('INVALID_GENERATION',loc);
   const b=a.binding;
   if(!object(b))issue('MISSING_BINDING',loc);
   else for(const [bk,ak] of [['agentId','agentId'],['sessionId','claudeSessionId'],['runId','runId'],['terminalId','terminalId'],['generation','generation'],['epoch','epoch']])if(b[bk]!==a[ak])issue('BINDING_CONFLICT',loc+'/'+bk);
   if(!['idle','stopped','closed'].includes(a.status))issue('ACTIVE_SESSION',loc);
   if(!object(a.handle)||!id(a.handle.provider)||typeof a.handle.sessionId!=='string')issue('MISSING_HANDLE',loc);
   else if(a.handle.metadata?.pluginProviderPersistence!==undefined||a.handle.sessionId.startsWith('plugin:')){
    try{const p=decodePluginHandle(a.handle,config?.sessionKey);if(!validConfig||p.version!==config.persistenceVersion||p.data?.[config.sessionKey]!==a.acpSessionId)issue('HANDLE_CONFLICT',loc);}catch(e){issue(e.code==='PERSISTENCE_IDENTITY_CONFLICT'?e.code:'INVALID_PLUGIN_HANDLE',loc);}
   }else if(a.handle.sessionId!==a.acpSessionId)issue('HANDLE_CONFLICT',loc);
   for(const kind of ['timeline','queue','replay','approvals']){
    const relative=a.files?.[kind],label=loc+'/'+kind;
    if(typeof relative!=='string'||!relative){issue('MISSING_REFERENCE',label);continue;}
    const file=path.resolve(root,relative),rel=path.relative(root,file);
    if(path.isAbsolute(relative)||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)){issue('UNSAFE_REFERENCE',label);continue;}
    const data=read(file,label);if(data===undefined)continue;
    if(kind==='queue'||kind==='replay'){
     if(!object(data)||data.v!==1||!Array.isArray(data.entries)){issue('INVALID_QUEUE',label);continue;}
     if(kind==='queue'&&(data.runId!==a.runId||data.terminalId!==a.terminalId))issue('QUEUE_IDENTITY',label);
     const entries=new Set();
     for(const e of data.entries){
      if(!object(e)||!id(e.id)||entries.has(e.id)){issue('INVALID_DELIVERY_ID',label);continue;}entries.add(e.id);
      if(['queued','writing','verifying','unverified'].includes(e.state)){counts[e.state]++;issue('DELIVERY_'+e.state.toUpperCase(),label);}
      else if(['delivered','expired','cancelled'].includes(e.state))counts.settled++;
      else issue('UNKNOWN_DELIVERY_STATE',label);
      if(e.sessionId!==undefined&&![a.claudeSessionId,...(a.knownClaudeSessionIds??[])].includes(e.sessionId))issue('DELIVERY_SESSION_CONFLICT',label);
     }
    }else if(kind==='approvals'){
     if(!Array.isArray(data)){issue('INVALID_APPROVALS',label);continue;}
     for(const p of data){counts.approvals++;if(!object(p)||!id(p.id)||!['resolved','cancelled'].includes(p.state))issue('PENDING_APPROVAL',label);}
    }else if(!Array.isArray(data))issue('INVALID_TIMELINE',label);
   }
   if(identityKeys.every(k=>id(a[k]))&&validConfig){
    const persistence={version:config.persistenceVersion,data:{[config.sessionKey]:a.acpSessionId}};
    const proposedHandle=config.handleMode==='metadata'?{provider:config.providerId,sessionId:a.acpSessionId,metadata:{pluginProviderPersistence:persistence}}:{provider:config.providerId,sessionId:'plugin:'+JSON.stringify(persistence)};
    mappings.push({...Object.fromEntries(identityKeys.map(k=>[k,a[k]])),generation:a.generation,epoch:a.epoch,proposedHandle});
   }
  });
 }
 // Catch concurrent edits during the read; a freeze/lease is still mandatory at cutover.
 for(const [label,s] of snapshots)try{if(hash(io.readFileSync(s.file))!==s.hash)issue('SOURCE_CHANGED_DURING_READ',label);}catch{issue('SOURCE_CHANGED_DURING_READ',label);}
 const files=Object.fromEntries([...snapshots].filter(([k])=>k!=='candidate').map(([k,v])=>[k,v.hash]).sort(([a],[b])=>a.localeCompare(b)));
 const sourceSnapshotHash=hash(canonical(files)),candidateHash=candidate?hash(candidate):null;
 if(options.expectedSourceHash&&sourceSnapshotHash!==options.expectedSourceHash)issue('SOURCE_CHANGED');
 if(options.expectedCandidateHash&&candidateHash!==options.expectedCandidateHash)issue('CANDIDATE_CHANGED');
 const eligibleForRehearsal=issues.length===0;
 // Always block production: an input declaration cannot certify the native storage adapter.
 issue('PRODUCTION_ADAPTER_UNVERIFIED','integration');
 return {schemaVersion:1,kind:'offline-plan',dryRun:true,productionReady:false,eligibleForRehearsal,actualPaseoVersion:typeof version?.version==='string'?version.version:null,candidateHash,sourceSnapshotHash,files,counts,mappings,
  policy:{resendUncertain:false,replayEmitsNewMessages:false,replayEmitsCompletionNotifications:false,createReplacementAgent:false,cleanupAllowed:false,exclusiveWriterRequired:true,backupContainsCredentials:false,backupCreated:false},
  issues:issues.sort((a,b)=>a.location.localeCompare(b.location)||a.code.localeCompare(b.code))};
}
