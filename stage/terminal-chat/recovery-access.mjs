import path from 'node:path';
import fs from 'node:fs/promises';
import {atomicJson} from './registration.mjs';
import {nativeRunStatus,withNativeRunLease,validGeneration} from './native-run-guard.mjs';
const liveOwner=pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}};
const inflightMcp=row=>row.channel==='mcp'&&row.phase==='in-flight'&&liveOwner(row.ownerPid);
const pendingReceipts=(directory,sid)=>nativeRunStatus({directory,sessionId:sid}).filter(row=>row.phase!=='complete');
function unresolvedResult(row){
 const label=typeof row.rpcMethod==='string'&&row.rpcMethod?`（${row.rpcMethod}）`:'';
 const message=inflightMcp(row)?`Claude 正在执行工具调用${label}，结果还没有确认；请等这次调用结束后再停止、重启或切换终端，不要重复发送`:`Claude 还有未确认的发送结果（记录 ${row.attemptId}）。核对结果后如需重启终端或切换模式，请联系维护处理。`;
 return Object.assign(new Error(message),{code:'NATIVE_RUN_SEND_UNRESOLVED',pending:{channel:row.channel??'cli',phase:row.phase,attemptId:row.attemptId,inflightMcp:inflightMcp(row)}});
}
function abortablePause(ms,signal){
 return new Promise((resolve,reject)=>{
  if(signal?.aborted)return reject(signal.reason);
  const timer=setTimeout(done,ms);
  function done(){signal?.removeEventListener('abort',abort);resolve();}
  function abort(){clearTimeout(timer);reject(signal.reason);}
  signal?.addEventListener('abort',abort,{once:true});
 });
}
export function assertNativeRunBookkeepingAllowed(directory,sid){
 const blocker=pendingReceipts(directory,sid).find(row=>!inflightMcp(row));
 if(blocker)throw unresolvedResult(blocker);
}
export function inflightMcpReceipts(directory,sid){
 return pendingReceipts(directory,sid).filter(inflightMcp);
}
export function nativeRunChangeBlocked(directory,sid){
 const pending=pendingReceipts(directory,sid);if(!pending.length)return null;
 const row=pending[0];return Object.freeze({channel:row.channel??null,phase:row.phase,inflightMcp:inflightMcp(row)});
}
export async function runChangeLease(directory,sid,work,{waitMs=12000,signal,settleMs=5000,onMcpWait,onWait=()=>{}}={}){
 const context={directory,sessionId:sid},deadline=Date.now()+Math.max(0,settleMs);
 for(;;){
  let entered=false;
  const attempt=withNativeRunLease(context,async lease=>{
   entered=true;
   const pending=pendingReceipts(directory,sid),blocker=pending.find(row=>!inflightMcp(row));
   if(blocker)throw unresolvedResult(blocker);
   if(!pending.length)return {ran:true,value:await work(lease)};
   return {ran:false,row:pending[0]};
  },{waitMs,signal});
  if(!entered)onWait();
  const outcome=await attempt;
  if(outcome.ran)return outcome.value;
  onWait();
  onMcpWait?.(outcome.row);onMcpWait=null;
  if(Date.now()>=deadline)throw unresolvedResult(outcome.row);
  await abortablePause(Math.min(50,Math.max(1,deadline-Date.now())),signal);
 }
}
// Shared by open/save and cleanup: deletion cannot cross an active bridge access.
export const recoveryLease=(directory,sid,work,options)=>runChangeLease(directory,sid,work,options);
// Daily intent and access updates do not change the run or replay MCP calls.
export const bookkeepingLease=(directory,sid,work,options)=>withNativeRunLease({directory,sessionId:sid},async lease=>{
 assertNativeRunBookkeepingAllowed(directory,sid);
 return work(lease);
},options);
export const accessPath=(directory,sid)=>path.join(directory,'recovery-access',sid+'.json');
const failure=code=>Object.assign(Error(code),{code});
export async function readRecoveryAccess(directory,sid){
 let value;try{value=JSON.parse(await fs.readFile(accessPath(directory,sid),'utf8'));}catch(error){if(error.code==='ENOENT')return {};throw failure('MCP_OPEN_RECORD_CORRUPT');}
 const issued=value?.issuedOpen;
 if(!value||typeof value!=='object'||Array.isArray(value)||value.accessedAt!==undefined&&(!Number.isFinite(value.accessedAt)||value.accessedAt<0))throw failure('MCP_OPEN_RECORD_CORRUPT');
 if(issued!==undefined&&(!issued||typeof issued!=='object'||Object.keys(issued).length!==4||issued.version!==1||typeof issued.agentId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(issued.agentId)||!Number.isSafeInteger(issued.ordinal)||issued.ordinal<1||!validGeneration(issued.generation)||typeof issued.generation!=='string'||!new RegExp('^'+issued.ordinal+'_[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$').test(issued.generation)))throw failure('MCP_OPEN_RECORD_CORRUPT');
 return value;
}
export const touchRecovery=async(directory,sid)=>atomicJson(accessPath(directory,sid),{...await readRecoveryAccess(directory,sid),accessedAt:Date.now()});
export const missingRecoveryNotice='找不到这个对话原来的 Claude 会话记录，没有启动终端。原上下文无法恢复，请在 Paseo 里新建一个对话。';
export const MCP_STOP_WAIT_LIMIT_MS=10*60*1000;
export const MCP_UPSTREAM_TIMEOUT='MCP_UPSTREAM_TIMEOUT';
export const throwIfCancelled=signal=>{signal?.throwIfAborted();};
export const pauseControl=(ms,signal)=>{throwIfCancelled(signal);return abortablePause(ms,signal);};
