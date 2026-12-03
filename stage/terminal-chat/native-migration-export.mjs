// Read-only exporter for an explicitly supplied frozen product-format snapshot.
import fs from 'node:fs';
import path from 'node:path';
import {hash} from './deployment.mjs';
import {preflight,decodePluginHandle} from './native-migration.mjs';

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const identifier=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
const stable=v=>JSON.stringify(v,(_,x)=>object(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
const slash=v=>v.split(path.sep).join('/');
const reviewPins={'dist/server/server/agent/agent-storage.js':'f4c6b4e0acdeb060c1b183a2f853c7e06c9a51d2cfcb3d7fe1d09cfd7e5a7ab6','dist/server/server/atomic-file.js':'93f2a6b26e04e019cd9c6a7490880dc46cc06a75020f6d05ba3ac29afc57f36c','dist/server/server/agent/agent-projections.js':'b5e54ba2a754e53c62602e8d0b778925820198b38f245988b912be1f622b1a65'};
const reviewPins0173=Object.freeze({
 'dist/server/server/agent/agent-storage.js':'963db8135bb922734dcc43ba5c98a5a162f059074d82dfd2a63db4c86eb221f5',
 'dist/server/server/atomic-file.js':'93f2a6b26e04e019cd9c6a7490880dc46cc06a75020f6d05ba3ac29afc57f36c',
 'dist/server/server/agent/agent-projections.js':'62b459c1c9f8ccccad816c219d1294a981fbb830d6045373f97c4cb71afdc568'
});
const reviewPins0174=Object.freeze({
 'dist/server/server/agent/agent-storage.js':'e554d3932434d1b88142d032ef90a7629891d314d34b28fbc5e95da20f2722b5',
 'dist/server/server/atomic-file.js':'93f2a6b26e04e019cd9c6a7490880dc46cc06a75020f6d05ba3ac29afc57f36c',
 'dist/server/server/agent/agent-projections.js':'62b459c1c9f8ccccad816c219d1294a981fbb830d6045373f97c4cb71afdc568'
});
export const MIGRATION_COMPONENT_PINS=Object.freeze({'0.16.0-beta.1':Object.freeze({...reviewPins}),'0.16.0-beta.2':Object.freeze({...reviewPins}),'0.16.1':Object.freeze({...reviewPins}),'0.16.2':Object.freeze({...reviewPins}),'0.17.3':reviewPins0173,'0.17.4':reviewPins0174});
const fieldClasses=new Set(['retained','expected-operation','contract-normalization','unrecognized-field-loss','unexplained-loss','unexplained-addition','unexplained-change']);
const reviewHash=h=>h===null||typeof h==='string'&&/^[a-f0-9]{64}$/.test(h);
function validFieldReview(r){
 if(!object(r)||r.kind!=='official-field-review'||r.engine!=='m6-c-field-boundary-v1'||r.scope!=='component-only'||!Object.hasOwn(MIGRATION_COMPONENT_PINS,r.productVersion)||Object.entries(MIGRATION_COMPONENT_PINS[r.productVersion]).some(([k,h])=>r.componentHashes?.[k]!==h))return false;
 const validRow=row=>object(row)&&typeof row.path==='string'&&row.path.startsWith('/')&&reviewHash(row.beforeHash)&&reviewHash(row.afterHash);
 if(!Array.isArray(r.arms)||r.arms.length!==2||!r.arms.every(object)||r.arms.map(a=>a.arm).join(',')!=='legacy,converted')return false;
 if(r.arms.some(a=>!Array.isArray(a.transitions)||!a.transitions.every(object)||a.transitions.map(t=>t.chain).join(',')!=='cold-load,title-write,apply-snapshot'||a.transitions.some(t=>!Array.isArray(t.rows)||!t.rows.length||t.rows.some(row=>!validRow(row)||!fieldClasses.has(row.classification)||row.classification==='retained'&&row.beforeHash!==row.afterHash))))return false;
 return Array.isArray(r.crossArm)&&r.crossArm.every(row=>validRow(row)&&['migration-target','migration-additional-loss','migration-additional-change'].includes(row.classification));
}

// A reviewable leaf patch, not an apply API. Values never contain the source record.
export function planHandlePatch(raw,config,acpSessionId){
 if(!identifier(raw?.id)||!object(raw?.persistence)||typeof raw.persistence.sessionId!=='string'||!raw.persistence.sessionId||!object(config)||!identifier(acpSessionId)||!identifier(config.providerId)||config.sessionKey!=='sessionId'||config.persistenceVersion!==1)throw Error('Invalid patch inputs or unsupported terminal persistence contract');
 if(raw.provider!==config.providerId||raw.persistence.provider!==config.providerId)throw Error('Provider remap requires separate review');
 const encoded=raw.persistence.metadata?.pluginProviderPersistence!==undefined||raw.persistence.sessionId?.startsWith('plugin:');
 const decoded=encoded?decodePluginHandle(raw.persistence,config.sessionKey):null;
 if((decoded?.data[config.sessionKey]??raw.persistence.sessionId)!==acpSessionId||decoded&&decoded.version!==config.persistenceVersion)throw Error('Source persistence identity/version mismatch');
 const persistence={version:config.persistenceVersion,data:{...(decoded?.data??{}),[config.sessionKey]:acpSessionId}};
 const next=structuredClone(raw);next.persistence.sessionId='plugin:'+JSON.stringify(persistence);
 if(next.persistence.metadata!==undefined&&!object(next.persistence.metadata))throw Error('Invalid existing metadata');
 next.persistence.metadata={...next.persistence.metadata,pluginProviderPersistence:persistence};
 const operations=[{op:'replace',path:'/persistence/sessionId',value:next.persistence.sessionId},
  raw.persistence.metadata===undefined?{op:'add',path:'/persistence/metadata',value:{pluginProviderPersistence:persistence}}:
  {op:Object.hasOwn(raw.persistence.metadata,'pluginProviderPersistence')?'replace':'add',path:'/persistence/metadata/pluginProviderPersistence',value:persistence}];
 const masked=v=>{const c=structuredClone(v);delete c.persistence.sessionId;if(c.persistence.metadata){delete c.persistence.metadata.pluginProviderPersistence;if(!Object.keys(c.persistence.metadata).length)delete c.persistence.metadata;}return c;};
 const preservedHash=hash(stable(masked(raw)));
 if(hash(stable(masked(next)))!==preservedHash)throw Error('Unexpected field change');
 return {agentId:raw.id,operations,beforeSemanticHash:hash(stable(raw)),afterSemanticHash:hash(stable(next)),preservedFieldsHash:preservedHash,
  changedPaths:operations.map(o=>o.path),preservesUnknownFields:true,rawRecordRequired:true,rollback:{strategy:'restore-exact-original-record-under-exclusive-offline-owner',originalSemanticHash:hash(stable(raw))}};
}

export function exportSnapshot(options){
 for(const k of ['snapshotRoot','snapshotManifest','candidate','version','config'])if(!options?.[k]||!path.isAbsolute(options[k]))throw Error('Explicit absolute '+k+' required');
 const root=path.resolve(options.snapshotRoot),issues=[],origins=[],documents=new Map(),kinds=new Map();
 const issue=(code,location)=>issues.push({code,location});
 const within=absolute=>{const rel=path.relative(root,absolute);return rel!== '..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);};
 const refOf=absolute=>within(absolute)?slash(path.relative(root,absolute)):null;
 const safeRef=ref=>typeof ref==='string'&&!path.isAbsolute(ref)&&within(path.resolve(root,ref))&&ref!=='';
 for(const k of ['snapshotManifest','candidate','version','config'])if(!within(options[k]))throw Error('All inputs must be inside snapshotRoot');
 if(path.normalize(fs.realpathSync(root)).toLowerCase()!==root.toLowerCase())throw Error('Snapshot root cannot be a symlink');
 const collect=()=>{
  const found=new Map();
  const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const f=path.join(dir,entry.name),ref=refOf(f);
   if(entry.isSymbolicLink()){issue('SYMLINK_REJECTED',ref);continue;}
   if(entry.isDirectory())walk(f);else if(entry.isFile()){
    if(/credentials|\.key$|^\.env(?:$|\.)/i.test(entry.name)){issue('CREDENTIAL_FILE_EXCLUDED',ref);continue;}
    try{found.set(ref,fs.readFileSync(f));}catch{issue('READ_FAILED',ref);}
   }else issue('SPECIAL_FILE_REJECTED',ref);
  }};walk(root);return found;
 };
 const bytes=collect();
 const json=ref=>{if(!bytes.has(ref))return undefined;try{return JSON.parse(bytes.get(ref).toString('utf8').replace(/^\uFEFF/,''));}catch{issue('INVALID_JSON',ref);}};
 const mark=(ref,kind)=>{if(bytes.has(ref))kinds.set(ref,kind);};
 const requireFile=(ref,kind,code)=>{if(!safeRef(ref)){issue('UNSAFE_SNAPSHOT_REFERENCE',kind);return;}if(!bytes.has(ref)){issue(code,ref);return;}mark(ref,kind);return ref;};
 const manifestRef=refOf(options.snapshotManifest),manifest=json(manifestRef);
 for(const [k,kind]of [['snapshotManifest','snapshot-manifest'],['candidate','candidate'],['version','package-version'],['config','conversion-config']])mark(refOf(options[k]),kind);
 if(!object(manifest)||manifest.v!==1)throw Error('Invalid snapshot manifest');
 if(!Object.hasOwn(MIGRATION_COMPONENT_PINS,manifest.productVersion))issue('UNSUPPORTED_PRODUCT_VERSION',manifestRef);
 const config=json(refOf(options.config)),version=json(refOf(options.version));
 if(config?.persistenceVersion!==1||config?.sessionKey!=='sessionId')issue('UNSUPPORTED_TERMINAL_PERSISTENCE_CONTRACT',refOf(options.config));
 if(version?.version!==manifest.productVersion)issue('SNAPSHOT_VERSION_CONFLICT',manifestRef);
 if(!safeRef(manifest.registry)||!safeRef(manifest.agents))throw Error('Explicit relative registry and agents roots required');
 const registryRoot=slash(manifest.registry).replace(/\/$/,''),agentRoot=slash(manifest.agents).replace(/\/$/,'');
 const bindingRef=registryRoot+'/bindings.json';mark(bindingRef,'bindings');
 const state=json(bindingRef);
 if(state?.v!==1||!object(state.bindings)||state.history!==undefined&&!Array.isArray(state.history))issue('INVALID_BINDINGS',bindingRef);
 const bindings=[...Object.entries(state?.bindings??{}).map(([terminalId,b])=>({...b,terminalId,origin:'current'})),...(Array.isArray(state?.history)?state.history:[]).map(b=>({...b,origin:'history'}))];
 const raws=[],runs=new Map(),managed=new Map(),interactionFiles=[],queueFiles=[],bindingHistory=bindings.filter(b=>b.origin==='history').map(b=>({agentId:identifier(b.agentId)?b.agentId:null,terminalId:identifier(b.terminalId)?b.terminalId:null,runId:identifier(b.runId)?b.runId:null,archived:b.archived===true}));
 // Classify every file. Unknown records remain visible and block instead of disappearing.
 for(const ref of bytes.keys()){
  if(kinds.has(ref))continue;
  if(ref.startsWith(agentRoot+'/')&&ref.endsWith('.json')){
   mark(ref,'agent-record');if(bytes.get(ref).subarray(0,3).equals(Buffer.from([0xef,0xbb,0xbf])))issue('OFFICIAL_STORAGE_BOM_UNSUPPORTED',ref);const raw=json(ref);if(object(raw))raws.push({ref,raw});else issue('INVALID_AGENT_RECORD',ref);continue;
  }
  if(!ref.startsWith(registryRoot+'/'))continue;
  const sub=ref.slice(registryRoot.length+1),segment=sub.split('/')[0];
  if(/^runs\/[^/]+\.json$/.test(sub)){mark(ref,'run-registration');const r=json(ref);if(r?.v===1&&identifier(r.runId)){if(path.basename(ref,'.json')!==r.runId)issue('RUN_FILENAME_CONFLICT',ref);if(runs.has(r.runId))issue('DUPLICATE_RUN',ref);runs.set(r.runId,{ref,row:r});}else issue('INVALID_RUN_REGISTRATION',ref);}
  else if(/^managed\/[^/]+\.json$/.test(sub)){mark(ref,'managed-binding');const m=json(ref);if(m?.v===1&&identifier(m.acpSessionId)){if(path.basename(ref,'.json')!==m.acpSessionId)issue('MANAGED_FILENAME_CONFLICT',ref);if(managed.has(m.acpSessionId))issue('DUPLICATE_MANAGED_BINDING',ref);managed.set(m.acpSessionId,{ref,row:m});}else issue('INVALID_MANAGED_BINDING',ref);}
  else if(/^(delivery|delivery-replay)\/[^/]+\.json$/.test(sub)){mark(ref,segment);queueFiles.push(ref);}
  else if(/^interactions\//.test(sub)){mark(ref,'interaction');interactionFiles.push(ref);}
  else if(!sub.includes('/')&&sub.endsWith('.json')){const r=json(ref);if(r?.v===1&&identifier(r.terminalId)&&r.sessionId){mark(ref,'terminal-registration');}else issue('UNCLASSIFIED_FILE',ref);}
  else if(['intents','intents-done','notifications','recovery-access','streaming','launch','attachments','delivery-attachments','takeovers','terminal-writes','interaction-owners','interaction-corrupt'].includes(segment)){
   mark(ref,'retained-'+segment);
   if(['terminal-writes','takeovers','interaction-corrupt'].includes(segment))issue('UNSETTLED_RECOVERY_ARTIFACT',ref);
  }
 }
 const inventory={v:1,format:'m6-offline-inventory',agents:[]},patches=[],fieldReviews=[],seenAgents=new Set(),usedRuns=new Set(),usedBindings=new Set(),usedManaged=new Set();
 const projections={};
 const project=(ref,data)=>{projections[ref]=data;return ref;};
 const transcriptRefs=new Set();
 const transcript=(original,location)=>{
  if(typeof original!=='string'){issue('MISSING_TRANSCRIPT_REFERENCE',location);return;}
  const mapped=manifest.transcriptMap?.[original]??(path.isAbsolute(original)?refOf(original):null);
  const ref=requireFile(mapped,'transcript','MISSING_TRANSCRIPT');if(!ref)return;
  transcriptRefs.add(ref);
  try{for(const line of bytes.get(ref).toString('utf8').split(/\r?\n/))if(line.trim())JSON.parse(line);}catch{issue('INVALID_TRANSCRIPT_JSONL',ref);}
 };
 const historyRegistrations=r=>{if(!r)return;for(const s of r.sessions??[{sessionId:r.sessionId,transcriptPath:r.transcriptPath}])transcript(s.transcriptPath,'registration');if(r.beforeStart)historyRegistrations(r.beforeStart);};
 for(const {row:r}of runs.values())historyRegistrations(r);
 for(const {ref,raw}of raws){
  if(!identifier(raw.id)||typeof raw.cwd!=='string'||typeof raw.provider!=='string'||typeof raw.createdAt!=='string'||typeof raw.updatedAt!=='string'){issue('INVALID_AGENT_RECORD',ref);continue;}
  if(seenAgents.has(raw.id))issue('DUPLICATE_AGENT_RECORD',ref);seenAgents.add(raw.id);
  if(raw.provider!=='terminal-claude')continue;
  // An explicit, source-bound offline receipt; never import a server/parser here.
  const reviewRef=manifest.fieldReviews?.[raw.id],reviewState={recordRef:ref,sourceSHA256:hash(bytes.get(ref)),status:'required'};
  // Formal provider reconstructs only its protocol handle. This is a review risk,
  // not proof that every empty value is an additional loss over native behavior.
  const turnPaths=[];
  if(object(raw.persistence)&&Object.hasOwn(raw.persistence,'nativeHandle'))turnPaths.push('/persistence/nativeHandle');
  if(object(raw.persistence?.metadata))for(const key of Object.keys(raw.persistence.metadata)){
   const rebuilt=key==='pluginProviderPersistence'||key==='cwd'&&raw.persistence.metadata.cwd===raw.cwd||key==='mcpServers'&&object(raw.config?.mcpServers)&&stable(raw.config.mcpServers)===stable(raw.persistence.metadata.mcpServers);
   if(!rebuilt)turnPaths.push('/persistence/metadata/'+key.replace(/~/g,'~0').replace(/\//g,'~1'));
  }
  reviewState.providerTurnReviewPaths=turnPaths.sort();
  fieldReviews.push(reviewState);
  if(reviewRef!==undefined){
   const acceptedRef=requireFile(reviewRef,'official-field-review','MISSING_FIELD_REVIEW'),review=acceptedRef?json(acceptedRef):undefined;
   if(!validFieldReview(review))issue('INVALID_FIELD_REVIEW',ref);
   else if(review.productVersion!==manifest.productVersion)issue('FIELD_REVIEW_VERSION_MISMATCH',ref);
   else if(review.sourceSHA256!==reviewState.sourceSHA256)issue('FIELD_REVIEW_SOURCE_MISMATCH',ref);
   else {
    const allRows=review.arms.flatMap(a=>Array.isArray(a.transitions)?a.transitions.flatMap(t=>Array.isArray(t.rows)?t.rows:[]):[]),lossClasses=new Set(['unrecognized-field-loss','unexplained-loss','unexplained-addition','unexplained-change']);
    const losses=[...allRows.filter(r=>lossClasses.has(r.classification)),...review.crossArm.filter(r=>r.classification!=='migration-target')];
    reviewState.lossPaths=[...new Set(losses.map(r=>r.path).filter(p=>typeof p==='string'))].sort();reviewState.status=losses.length?'blocked':'reviewed-component-only';reviewState.reviewRef=acceptedRef;
    if(losses.length)issue('FIELD_LOSS_REQUIRES_REVIEW',ref);
   }
  }
  let sid=raw.persistence?.sessionId;
  if(raw.persistence?.metadata?.pluginProviderPersistence!==undefined||typeof sid==='string'&&sid.startsWith('plugin:'))try{sid=decodePluginHandle(raw.persistence,config?.sessionKey).data?.[config?.sessionKey];}catch(e){issue(e.code==='PERSISTENCE_IDENTITY_CONFLICT'?e.code:'INVALID_PLUGIN_HANDLE',ref);sid=null;}
  if(!identifier(sid)){issue('UNKNOWN_ACP_SESSION',ref);continue;}
  const matches=bindings.filter(b=>b.agentId===raw.id);
  if(matches.length!==1){issue(matches.length?'AMBIGUOUS_BINDING':'MISSING_BINDING',ref);continue;}
  const b=matches[0];usedBindings.add(b);
  if(b.acpSessionId!==undefined&&b.acpSessionId!==sid)issue('ACP_BINDING_CONFLICT',ref);
  const m=managed.get(sid);if(m)usedManaged.add(sid);
  if(b.managed&&!m)issue('MISSING_MANAGED_BINDING',ref);
  const run=runs.get(b.runId),reg=run?.row;
  if(!run)issue('MISSING_RUN_REGISTRATION',ref);else usedRuns.add(b.runId);
  const currentRef=registryRoot+'/'+b.terminalId+'.json',current=json(currentRef);
  if(b.origin==='current'&&(!current||current.runId!==b.runId||reg&&hash(stable(current))!==hash(stable(reg))))issue('RUN_BINDING_CONFLICT',currentRef);
  if(reg&&(reg.terminalId!==b.terminalId||reg.runId!==b.runId))issue('RUN_BINDING_CONFLICT',run.ref);
  if(m)for(const [k,v]of [['agentId',raw.id],['acpSessionId',sid],['terminalId',b.terminalId],['runId',b.runId],['claudeSessionId',reg?.sessionId]])if(m.row[k]!==v)issue('MANAGED_BINDING_CONFLICT',m.ref+'/'+k);
  if(reg?.managedAgentId&&reg.managedAgentId!==raw.id||reg?.managedSessionId&&reg.managedSessionId!==sid)issue('REGISTRATION_AGENT_CONFLICT',run?.ref??ref);
  if(m&&!['stopped','archived','running'].includes(m.row.state))issue('UNSETTLED_MANAGED_STATE',m.ref);
  if(reg?.pendingSessionStart)issue('PENDING_SESSION_SWITCH',run.ref);
  const kind=m?'managed':'traditional',a={agentId:raw.id,acpSessionId:sid,claudeSessionId:reg?.sessionId??null,knownClaudeSessionIds:(reg?.sessions??[]).map(s=>s.sessionId).filter(identifier),runId:b.runId??null,terminalId:b.terminalId??null,generation:reg?.generation??null,epoch:m?.row.epoch??null,bindingMode:kind,status:raw.lastStatus??'unknown',handle:{provider:raw.persistence?.provider,sessionId:raw.persistence?.sessionId,...(raw.persistence?.metadata?.pluginProviderPersistence!==undefined?{metadata:{pluginProviderPersistence:raw.persistence.metadata.pluginProviderPersistence}}:{})},files:{},source:{agent:ref,binding:b.origin,run:run?.ref??null,managed:m?.ref??null}};
  a.binding={agentId:b.agentId,sessionId:m?.row.claudeSessionId??reg?.sessionId??null,runId:b.runId??null,terminalId:b.terminalId??null,generation:reg?.generation??null,epoch:m?.row.epoch??null};
  a.sourceStates={agentStatus:raw.lastStatus??null,managedState:m?.row.state??null,registrationEnded:reg?.ended??null,bindingArchived:b.archived??null};
  const prefix='projection/'+raw.id;
  for(const [ledger,kind]of [['delivery','queue'],['delivery-replay','replay']]){
   const ledgerRef=registryRoot+'/'+ledger+'/'+b.runId+'.json';
   if(!bytes.has(ledgerRef)){issue('MISSING_DELIVERY_LEDGER',ledgerRef);continue;}
   const q=json(ledgerRef);if(q?.v!==1||!Array.isArray(q.entries)){issue('INVALID_QUEUE',ledgerRef);continue;}
   a.files[kind]=project(prefix+'/'+kind+'.json',{v:q.v,...(kind==='queue'?{terminalId:q.terminalId,runId:q.runId}:{}),entries:q.entries.map(e=>object(e)?{id:e.id,state:e.state,...(e.sessionId!==undefined?{sessionId:e.sessionId}:{}),sourceHash:hash(stable(e))}:null)});
  }
  const approvals=[];
  for(const intRef of interactionFiles.filter(r=>r.startsWith(registryRoot+'/interactions/'+b.runId+'/'))){
   if(!intRef.endsWith('.json')){issue('INTERACTION_ANSWER_UNSETTLED',intRef);continue;}
   const row=json(intRef);if(!object(row)){issue('INVALID_INTERACTION',intRef);continue;}
   if(row.context?.terminalId!==b.terminalId||row.context?.runEpoch!==b.runId||row.context?.sessionId!==sid||row.context?.claudeSessionId!==reg?.sessionId)issue('INTERACTION_IDENTITY_CONFLICT',intRef);
   if(!['answered','expired','cancelled','pending'].includes(row.state))issue('UNKNOWN_INTERACTION_STATE',intRef);
   if(row.state!=='pending'&&row.httpFinished!==true&&row.invalidated!==true)issue('INTERACTION_NOT_FINISHED',intRef);
   approvals.push({id:row.id,state:row.state==='pending'?'pending':row.httpFinished===true||row.invalidated===true?'resolved':'unverified',sourceState:row.state,sourceHash:hash(stable(row))});
  }
  a.files.approvals=project(prefix+'/approvals.json',approvals);
  const timelineRef=requireFile(manifest.timelines?.[raw.id],'official-timeline-export','MISSING_TIMELINE_EXPORT');
  if(timelineRef){const rows=json(timelineRef);if(!Array.isArray(rows)||rows.some(r=>!object(r)||!Number.isInteger(r.seq)||!object(r.item)))issue('INVALID_TIMELINE_EXPORT',timelineRef);else a.files.timeline=project(prefix+'/timeline.json',rows.map(r=>({seq:r.seq,type:typeof r.item?.type==='string'?r.item.type:'unknown',sourceHash:hash(stable(r))})));}
  inventory.agents.push(a);
  try{
   // Mirrors agent-storage.js buildRecordPath; legacy root layouts relocate on upsert.
   const parsed=path.win32.parse(raw.cwd),tail=raw.cwd.slice(parsed.root.length).replace(/[\\/]+$/,''),drive=parsed.root.replace(/[:\\/]+/g,'-').replace(/^-+|-+$/g,'');
   const projectDir=tail?(drive?drive+'-':'')+tail.replace(/[\\/]+/g,'-'):(drive||'root');
   const writeRef=agentRoot+'/'+projectDir+'/'+raw.id+'.json';
   if(writeRef!==ref)issue('STORAGE_RELOCATION_REQUIRES_REVIEW',ref);
   patches.push({...planHandlePatch(raw,config,sid),recordRef:ref,plannedWriteRef:writeRef,storagePathUnchanged:writeRef===ref,beforeByteHash:hash(bytes.get(ref)),strategy:'offline-internal-AgentStorage.upsert-with-raw-merged-record'});
  }catch{issue('HANDLE_PATCH_REQUIRES_REVIEW',ref);}
 }
 for(const b of bindings)if(!usedBindings.has(b))issue('UNMAPPED_BINDING',bindingRef);
 for(const sid of managed.keys())if(!usedManaged.has(sid))issue('ORPHAN_MANAGED_BINDING',managed.get(sid).ref);
 for(const ref of queueFiles){const runId=path.basename(ref,'.json');if(!usedRuns.has(runId))issue('ORPHAN_DELIVERY',ref);}
 for(const ref of interactionFiles)if(![...usedRuns].some(run=>ref.startsWith(registryRoot+'/interactions/'+run+'/')))issue('ORPHAN_INTERACTION',ref);
 for(const ref of bytes.keys())if(!kinds.has(ref))issue('UNCLASSIFIED_FILE',ref);
 for(const [ref,content]of bytes)origins.push({ref,kind:kinds.get(ref)??'unclassified',sha256:hash(content),bytes:content.length});
 origins.sort((a,b)=>a.ref.localeCompare(b.ref));
 const sourceSnapshotHash=hash(stable(origins.map(o=>({ref:o.ref,sha256:o.sha256}))));
 const after=collect();if(hash(stable([...after].map(([ref,b])=>({ref,sha256:hash(b)}))))!==hash(stable([...bytes].map(([ref,b])=>({ref,sha256:hash(b)})))))issue('SNAPSHOT_CHANGED_DURING_READ','snapshot');
 if(options.expectedSnapshotHash&&sourceSnapshotHash!==options.expectedSnapshotHash)issue('SNAPSHOT_CHANGED','snapshot');
 // Supply metadata projections to the existing checks in memory; no temporary export files.
 const virtualRoot=path.join(root,'__m6_projection__');
 documents.set(path.join(virtualRoot,'registry.json'),Buffer.from(JSON.stringify(inventory)));
 for(const [ref,data]of Object.entries(projections))documents.set(path.join(virtualRoot,ref),Buffer.from(JSON.stringify(data)));
 for(const k of ['candidate','version','config'])if(bytes.has(refOf(options[k])))documents.set(options[k],bytes.get(refOf(options[k])));
 const checked=preflight({sourceRegistry:path.join(virtualRoot,'registry.json'),candidate:options.candidate,version:options.version,config:options.config,expectedCandidateHash:options.expectedCandidateHash},{realpathSync:f=>f,readFileSync:f=>{const b=documents.get(f);if(!b)throw Error('Missing virtual reference');return b;}});
 issues.push(...checked.issues.filter(i=>i.code!=='PRODUCTION_ADAPTER_UNVERIFIED'));
 const offlineChecksPassed=issues.length===0;
 const productionGates=['OFFLINE_EXCLUSIVE_STORAGE_OWNER_REQUIRED','EXACT_RAW_RECORD_BACKUP_AND_ROLLBACK_UNREHEARSED','BRIDGE_HANDLE_ADAPTER_END_TO_END_UNVERIFIED','NO_PUBLIC_HANDLE_UPDATE_API_IDENTIFIED','DAEMON_FIELD_RETENTION_UNVERIFIED','TIMELINE_REPLAY_NOTIFICATION_DEDUP_UNVERIFIED'];
 if(fieldReviews.some(r=>r.status==='required'))productionGates.push('OFFICIAL_FIELD_BOUNDARY_REVIEW_REQUIRED');
 if(fieldReviews.some(r=>r.providerTurnReviewPaths.length))productionGates.push('FORMAL_PROVIDER_TURN_FIELD_REVIEW_REQUIRED');
 return {schemaVersion:1,kind:'product-snapshot-plan',dryRun:true,productionReady:false,offlineChecksPassed,sourceSnapshotHash,candidateHash:checked.candidateHash,actualPaseoVersion:version?.version??null,
  coverage:{files:bytes.size,agentRecords:origins.filter(o=>o.kind==='agent-record').length,validAgentRecords:raws.length,targetAgents:inventory.agents.length,otherProviders:raws.filter(a=>a.raw.provider!=='terminal-claude').length,runs:runs.size,managed:managed.size,bindings:bindings.length,mappedBindings:usedBindings.size,historyBindings:bindingHistory.length,transcripts:transcriptRefs.size,unclassified:origins.filter(o=>o.kind==='unclassified').length},
  runInventory:[...runs.values()].map(({ref,row})=>({ref,runId:row.runId,terminalId:row.terminalId??null,sessionId:row.sessionId??null,generation:row.generation??null,ended:row.ended??null,endReason:row.endReason??null,mapped:usedRuns.has(row.runId),sessions:(row.sessions??[]).map(s=>({sessionId:s.sessionId??null,transcriptRef:manifest.transcriptMap?.[s.transcriptPath]??(typeof s.transcriptPath==='string'?refOf(s.transcriptPath):null),snapshotUnavailable:s.snapshotUnavailable??null}))})),
  inventory,projections,bindingHistory,origins,patches,fieldReviews,productionGates,issues:issues.sort((a,b)=>a.location.localeCompare(b.location)||a.code.localeCompare(b.code))};
}
