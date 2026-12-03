import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {withTerminalLease} from './terminal-lease.mjs';

function error(code,message){return Object.assign(new Error(message),{code});}
const runLeaseScope=new AsyncLocalStorage(),leases=new WeakMap();
const cliAdmissions=new WeakMap();
// Mechanical recovery lease only. Mutating callers must ALSO enforce the
// unresolved-receipt gate. The opaque context cannot be reconstructed from PID.
export async function withNativeRunLease(context,work,options={}){
 session(context.directory,context.sessionId);
 const inherited=leases.get(runLeaseScope.getStore());
 if(inherited?.active&&inherited.directory===context.directory&&inherited.sessionId===context.sessionId)throw error('NATIVE_RUN_LOCK_REENTRY','Use the scoped locked operation instead of acquiring the recovery lease twice');
 return withTerminalLease(context.directory,'recovery-'+context.sessionId,async()=>{
  const file=path.join(context.directory,'terminal-writes','recovery-'+context.sessionId+'.lock');
  const lease=Object.freeze({}),metadata={directory:context.directory,sessionId:context.sessionId,token:JSON.parse(fs.readFileSync(file,'utf8')).token,active:true};leases.set(lease,metadata);
  try{return await runLeaseScope.run(lease,()=>work(lease));}finally{metadata.active=false;}
 },options);
}
export function assertNativeRunLease(context,lease){
 const metadata=leases.get(lease);
 if(!metadata||runLeaseScope.getStore()!==lease||!metadata.active||metadata.directory!==context.directory||metadata.sessionId!==context.sessionId)throw error('NATIVE_RUN_LOCK_REQUIRED','This call requires its own active recovery lease context');
 const held=JSON.parse(fs.readFileSync(path.join(context.directory,'terminal-writes','recovery-'+context.sessionId+'.lock'),'utf8'));
 if(held.pid!==process.pid||held.token!==metadata.token)throw error('NATIVE_RUN_LOCK_REQUIRED','Recovery lease context changed');
}
function session(directory,sessionId){
 if(!path.isAbsolute(directory)||!/^terminal-[a-zA-Z0-9-]+$/.test(sessionId??''))throw error('NATIVE_RUN_INVALID','Absolute registry and managed session identity required');
 return path.join(directory,'native-send-receipts',sessionId);
}
function save(file,value){
 fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';
 const fd=fs.openSync(temp,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.renameSync(temp,file);
}
export function nativeRunStatus({directory,sessionId}){
 const dir=session(directory,sessionId);let names;try{names=fs.readdirSync(dir);}catch(e){if(e.code==='ENOENT')return [];throw e;}
 return names.filter(n=>n.endsWith('.json')).sort().map(name=>{
  let row;try{row=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch{throw error('NATIVE_RUN_RECEIPT_CORRUPT','Unreadable native send receipt blocks this session');}
  if(!row||typeof row!=='object'||Array.isArray(row)||row.version!==1||row.sessionId!==sessionId||!/^[a-f0-9-]{36}$/.test(row.attemptId??'')||name!==row.attemptId+'.json'||typeof row.agentId!=='string'||!row.agentId||typeof row.runId!=='string'||!row.runId||!Number.isSafeInteger(row.ownerPid)||row.ownerPid<=0||!['in-flight','unknown','complete'].includes(row.phase)||row.phase==='complete'&&!['admitted','command-exit','not-started','rejected','writers-terminated-outcome-unknown','mcp-complete'].includes(row.result))throw error('NATIVE_RUN_RECEIPT_CORRUPT','Invalid native send receipt blocks this session');
  if(row.channel==='mcp'&&(!validIdentity(row)||!validGeneration(row.generation)||!validRequestRef(row.requestRef)||row.phase==='complete'&&row.result!=='mcp-complete')||row.channel!==undefined&&row.channel!=='mcp')throw error('NATIVE_RUN_RECEIPT_CORRUPT','Invalid MCP receipt blocks this session');
  if(row.result==='mcp-complete'&&row.channel!=='mcp')throw error('NATIVE_RUN_RECEIPT_CORRUPT','MCP completion has no channel identity');
  if(row.channel==='mcp'&&row.phase==='complete')try{evidenceCopy(row.evidence);}catch{throw error('NATIVE_RUN_RECEIPT_CORRUPT','MCP completion has no valid transport evidence');}
  return row;
 });
}
// PRECONDITION: caller holds recovery-<sessionId> for its entire mutation.
// A uses this inside its existing recoveryLease; it must not acquire it again.
export function assertNativeRunChangeAllowed(context){
 const pending=nativeRunStatus(context).filter(r=>r.phase!=='complete');
 if(pending.length)throw error('NATIVE_RUN_SEND_UNRESOLVED',`Native send ${pending[0].attemptId} has an unresolved result; reconcile evidence before changing run or sending again`);
}
export async function withNativeRunChange(context,work,{waitMs=12000,signal}={}){
 session(context.directory,context.sessionId);
 // Same key as recoveryLease, including its dead-parent lock recovery. Durable
 // receipts below remain blocking even when that mechanical lock is recovered.
 return withNativeRunLease(context,async lease=>{
  assertNativeRunChangeAllowed(context);return work(lease);
 },{waitMs,signal});
}
// The observer reports a real original-method receipt; process exit is never
// an admission result. Its CLI completion promise is awaited OUTSIDE this lock.
export async function withNativeAdmissionRecord({directory,sessionId,identity,assertCurrent,waitMs=12000},observe){
 return withNativeRunChange({directory,sessionId},async()=>{
  await assertCurrent();return recordNativeAdmission({directory,sessionId,identity},observe);
 },{waitMs});
}
// Internal module bridge: only createCliSender can mint this one-use capability.
// No pending-policy boolean, lease, or active evidence crosses a process boundary.
export function withNativeCliAdmission(capability,observe){
 const run=cliAdmissions.get(capability);if(!run)throw error('NATIVE_CLI_ADMISSION_REQUIRED','A private same-adapter CLI sender is required');
 cliAdmissions.delete(capability);return run(observe);
}
function nativeAdmissionJournal({directory,sessionId,identity,generation}){
  const attemptId=randomUUID(),file=path.join(session(directory,sessionId),attemptId+'.json');
  let row={version:1,attemptId,sessionId,agentId:identity.agentId,runId:identity.runId,epoch:identity.epoch??null,...(generation===undefined?{}:{generation}),ownerPid:process.pid,childPid:null,phase:'in-flight',startedAt:new Date().toISOString()};save(file,row);
  const persist=fields=>{const next={...row,...fields};save(file,next);row=next;};
  const update=fields=>{
   if(!fields||Object.keys(fields).some(k=>!['childPid','requestId','clientMessageId'].includes(k)))throw error('NATIVE_SEND_METADATA_INVALID','Observer may update only writer PID and original request/message IDs');
   if(Object.hasOwn(fields,'childPid')&&fields.childPid!==null&&(!Number.isSafeInteger(fields.childPid)||fields.childPid<1))throw error('NATIVE_SEND_METADATA_INVALID','Invalid writer PID');
   for(const key of ['requestId','clientMessageId'])if(Object.hasOwn(fields,key)&&(typeof fields[key]!=='string'||!fields[key]||fields[key].length>512))throw error('NATIVE_SEND_METADATA_INVALID','Invalid original request/message ID');
   persist(fields);
  };
  const finish=evidence=>{
   if(!['admitted','rejected','not-started'].includes(evidence?.kind))throw error('NATIVE_SEND_RESULT_UNKNOWN','No verified CLI admission result');
   if(evidence.kind!=='not-started'&&(typeof row.requestId!=='string'||typeof row.clientMessageId!=='string'||evidence.requestId!==row.requestId||evidence.messageId!==row.clientMessageId))throw error('NATIVE_CLI_RECEIPT_MISMATCH','Admission result differs from the original request/message IDs');
   persist({phase:'complete',result:evidence.kind,deliveryStatus:evidence.status??null,...(typeof evidence.errorCode==='string'&&/^[a-zA-Z0-9_:-]{1,128}$/.test(evidence.errorCode)?{errorCode:evidence.errorCode}:{}),finishedAt:new Date().toISOString()});return {receipt:row,evidence};
  };
  const assertExact=()=>{if(!nativeRunStatus({directory,sessionId}).some(r=>JSON.stringify(r)===JSON.stringify(row)))throw error('NATIVE_CLI_RECEIPT_MISMATCH','CLI receipt changed between admission phases');};
  return {attemptId,update,finish,assertExact,get row(){return row;},unknown:e=>persist({phase:'unknown',result:'unknown',errorCode:e.code??'NATIVE_CLI_OBSERVER_FAILED',finishedAt:new Date().toISOString()})};
}
async function recordNativeAdmission(context,observe){
  const journal=nativeAdmissionJournal(context);let evidence;
  try{
   evidence=await observe({attemptId:journal.attemptId,update:journal.update});return journal.finish(evidence);
  }catch(e){
   try{journal.unknown(e);}
   catch{throw Object.assign(error('NATIVE_RUN_RECEIPT_WRITE_FAILED','Admission receipt write failed; pending/unknown evidence remains blocking'),{receipt:journal.row,admissionEvidence:evidence});}
   throw Object.assign(e,{receipt:journal.row,admissionEvidence:evidence});
  }
}
function nativeCliCommand(args,agentNamespace=true){
 if(!Array.isArray(args)||!args.every(a=>typeof a==='string'))throw error('NATIVE_CLI_ARGUMENT_INVALID','CLI arguments must be strings');
 // Routing only; the original CLI remains the option/argument parser.
 const values=new Set(['--host','--home','--format','-o']);let i=0;
 const skip=()=>{while(i<args.length&&args[i].startsWith('-')){const a=args[i++];if(a==='--')break;if(values.has(a))i++;}};
 skip();if(agentNamespace&&args[i]==='agent'){i++;skip();}
 return args[i];
}
export function nativeCliMode(args){return nativeCliCommand(args)==='send'?'observed':'passthrough';}
// Deliberate recovery only. No PID/age heuristic and no automatic retry. The
// verifier belongs to the trusted coordinator/operator and must prove this
// exact attempt's admission or that ALL its writers have stopped.
export async function reconcileNativeSend(context,{attemptId,evidence,verify},{waitMs=12000}={}){
 if(!/^[a-f0-9-]{36}$/.test(attemptId??'')||!evidence||!['admission-result','writers-terminated'].includes(evidence.kind)||typeof evidence.reference!=='string'||!evidence.reference.trim()||typeof verify!=='function')throw error('NATIVE_SEND_PROOF_REQUIRED','Verified admission result or complete writer termination evidence required');
 if(evidence.kind==='admission-result'&&!['admitted','rejected'].includes(evidence.result))throw error('NATIVE_SEND_PROOF_REQUIRED','Admission evidence needs admitted/rejected result');
 session(context.directory,context.sessionId);
 return withTerminalLease(context.directory,'recovery-'+context.sessionId,async()=>{
  const row=nativeRunStatus(context).find(r=>r.attemptId===attemptId);if(!row)throw error('NATIVE_SEND_RECEIPT_MISSING','Native send receipt missing');
  if(row.channel==='mcp')throw error('NATIVE_SEND_PROOF_REQUIRED','MCP requests require their own request/generation settlement evidence');
  if(row.phase==='complete')throw error('NATIVE_SEND_ALREADY_RESOLVED','Receipt is already resolved');
  if(await verify({...row},{...evidence})!==true)throw error('NATIVE_SEND_PROOF_REJECTED','Evidence did not establish a safe resolution');
  const resolved={...row,phase:'complete',result:evidence.kind==='admission-result'?evidence.result:'writers-terminated-outcome-unknown',resolution:{kind:evidence.kind,reference:evidence.reference},resolvedAt:new Date().toISOString()};
  save(path.join(session(context.directory,context.sessionId),attemptId+'.json'),resolved);return resolved;
 },{waitMs});
}

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export const validGeneration=v=>Number.isSafeInteger(v)&&v>=0||typeof v==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(v);
const validRequestRef=v=>typeof v==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(v);
function validIdentity(v){return object(v)&&['agentId','sessionId','runId'].every(k=>typeof v[k]==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(v[k]))&&/^terminal-[a-zA-Z0-9-]+$/.test(v.sessionId)&&Number.isSafeInteger(v.epoch)&&v.epoch>=0;}
function evidenceCopy(e){
 if(!object(e)||Object.keys(e).some(k=>!['kind','httpStatus','rpcId','responseBytes'].includes(k))||!['rpc-result','rpc-error','notification-accepted','not-forwarded'].includes(e.kind)||!Number.isInteger(e.httpStatus)||e.httpStatus<100||e.httpStatus>599||(['rpc-result','rpc-error'].includes(e.kind)&&!(e.httpStatus>=200&&e.httpStatus<300))||e.kind==='notification-accepted'&&e.httpStatus!==202||e.kind==='not-forwarded'&&e.httpStatus!==405||Object.hasOwn(e,'rpcId')&&!(typeof e.rpcId==='string'||Number.isSafeInteger(e.rpcId))||Object.hasOwn(e,'responseBytes')&&(!Number.isSafeInteger(e.responseBytes)||e.responseBytes<0))throw error('MCP_EVIDENCE_INVALID','Verified bounded transport evidence required');
 return Object.fromEntries(['kind','httpStatus','rpcId','responseBytes'].filter(k=>Object.hasOwn(e,k)).map(k=>[k,e[k]]));
}
