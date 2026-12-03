import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {execFile,execFileSync} from 'node:child_process';
import {setTimeout} from 'node:timers/promises';
import {windowsAcl} from './windows-private-acl.mjs';
import {atomicJson,readdirOrEmpty,validRegistrationId} from './registration.mjs';
import {beginArchive,withTerminalLease} from './terminal-lease.mjs';
import {peekProcessCreated,processPresence,systemPowerShell} from './process-created.mjs';

export const LAUNCH_STARTUP_BUDGET_MS=10000;
export const directFlag='--terminal-chat-direct-mcp';
const failure=code=>Object.assign(Error(code),{code});
const openErrors=new Set(['MCP_OPEN_CONFIG_INVALID','MANAGED_IDENTITY_CONFLICT','NATIVE_RUN_SEND_UNRESOLVED',
 'MCP_PRIVATE_PATH_INVALID','MCP_PRIVATE_ACL_FAILED','MCP_PRIVATE_CORRUPT','MCP_PRIVATE_PLATFORM_UNSUPPORTED',
 'DIRECT_MCP_OPEN_REQUIRED','DIRECT_MCP_KEY_INVALID','DIRECT_MCP_COORDINATOR_NOT_READY',
 'DIRECT_MCP_PREVIOUS_RUN_UNVERIFIED','DIRECT_MCP_EXIT_UNCONFIRMED','DIRECT_MCP_PROCESS_IDENTITY_INVALID','DIRECT_MCP_PROCESS_PROBE_FAILED',
 'DIRECT_MCP_PENDING_LAUNCHER_GONE']);
export function directOpenError(error){
 return openErrors.has(error?.code)?error.code:'DIRECT_MCP_OPEN_FAILED';
}
const hash=value=>createHash('sha256').update(value).digest('hex');
const digest=/^[a-f0-9]{64}$/;
const uuid='[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const keyName=new RegExp('^([a-f0-9]{64}-'+uuid+'[.]json)(?:[.]pending)?$');
const keyPrefix=sessionId=>hash(sessionId)+'-';
const validPid=pid=>Number.isSafeInteger(pid)&&pid>0&&pid<=0xffffffff;
const validCreation=createdAt=>typeof createdAt==='string'&&/^\d{17,18}$/.test(createdAt);
function processPresent(pid){
 if(!validPid(pid))throw failure('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
 const present=processPresence(pid);
 if(present===null)throw Object.assign(failure('DIRECT_MCP_PROCESS_PROBE_FAILED'),{livenessUnknown:true});
 return present;
}
const identityArgs=pid=>['-NoLogo','-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$row=Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if(!$row){'null';exit}
$created=$row.StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)
$image=$null;try{$image=$row.Path}catch{}
@{createdAt=$created;image=$image} | ConvertTo-Json -Compress`];
const PROCESS_PROBE_TIMEOUT_MS=3000;
const probeOptions=timeout=>({encoding:'utf8',windowsHide:true,timeout});
function readIdentity(pid,output){
 const found=JSON.parse(output);
 if(found===null){if(!processPresent(pid))return null;throw failure('DIRECT_MCP_PROCESS_PROBE_FAILED');}
 if(!validCreation(found.createdAt))throw failure('DIRECT_MCP_PROCESS_PROBE_FAILED');
 return {pid,createdAt:found.createdAt,...(typeof found.image==='string'&&found.image?{image:found.image}:{})};
}
const FILETIME_EPOCH=504911232000000000n;
let selfIdentityCache=null;
function peekSelfIdentity(){
 if(selfIdentityCache)return selfIdentityCache;
 const ticks=peekProcessCreated(process.pid);
 if(typeof ticks==='string'&&/^\d+$/.test(ticks)){
  const createdAt=(BigInt(ticks)-FILETIME_EPOCH).toString();
  if(validCreation(createdAt))return selfIdentityCache={pid:process.pid,createdAt,...(process.execPath?{image:process.execPath}:{})};
 }
 return null;
}
function handleProbeError(pid){if(!processPresent(pid))return null;throw failure('DIRECT_MCP_PROCESS_PROBE_FAILED');}
export function directProcessIdentity(pid){
 if(!processPresent(pid))return null;
 if(pid===process.pid){const cached=peekSelfIdentity();if(cached)return {...cached};}
 try{
  const identity=readIdentity(pid,execFileSync(systemPowerShell(),identityArgs(pid),{...probeOptions(PROCESS_PROBE_TIMEOUT_MS),stdio:['ignore','pipe','pipe']}));
  if(pid===process.pid&&identity)selfIdentityCache={...identity};
  return identity;
 }catch{return handleProbeError(pid);}
}
export async function probeProcessIdentity(pid,timeout=PROCESS_PROBE_TIMEOUT_MS,signal){
 if(!processPresent(pid))return null;
 try{
  const output=await new Promise((resolve,reject)=>execFile(systemPowerShell(),identityArgs(pid),{...probeOptions(timeout),signal},(error,stdout)=>error?reject(error):resolve(stdout)));
  return readIdentity(pid,output);
 }catch{return handleProbeError(pid);}
}
export function directProcessAlive(identity){
 if(!validPid(identity?.pid)||!validCreation(identity.createdAt))throw failure('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
 try{return directProcessIdentity(identity.pid)?.createdAt===identity.createdAt;}
 catch(error){if(error.code==='DIRECT_MCP_PROCESS_PROBE_FAILED')return true;throw error;}
}
function params(root){
 if(!path.isAbsolute(root??'')||path.resolve(root)!==root||!fs.existsSync(path.dirname(root)))throw failure('MCP_PRIVATE_PATH_INVALID');
 return {root,id:'mcp'};
}
function refParams(root,sessionId,ref){
 const options=params(root),name=path.basename(ref?.path??'');
 if(!digest.test(ref?.sha256??'')||!name.startsWith(keyPrefix(sessionId))||keyName.exec(name)?.[1]!==name||ref.path!==path.join(root,options.id,name))throw failure('DIRECT_MCP_KEY_INVALID');
 return {...options,name};
}
function assertSingleLinkRegular(file){
 let stat;
 try{stat=fs.lstatSync(file);}catch{throw failure('DIRECT_MCP_KEY_INVALID');}
 if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)throw failure('DIRECT_MCP_KEY_INVALID');
}
function verify(root,sessionId,ref,extra){
 const options=refParams(root,sessionId,ref);
 if(windowsAcl({...options,...extra,operation:'direct-check'}).sha256!==ref.sha256)throw failure('DIRECT_MCP_KEY_INVALID');
 assertSingleLinkRegular(ref.path);
}
export function prepareDirectOpen(root,sessionId,upstream,previous,{sweepKeep}={}){
 if(!upstream){
  if(sweepKeep)sweepDirectKeys(root,sessionId,sweepKeep);
  return previous??null;
 }
 const options=params(root);
 const folder=path.join(root,options.id);
 const headers=Object.fromEntries(Object.entries(upstream.headers).map(([name,value])=>[name.toLowerCase(),value]).sort(([left],[right])=>left<right?-1:left>right?1:0));
 const content=JSON.stringify({mcpServers:{paseo:{type:'http',url:upstream.url,headers}}}),sha256=hash(content);
 const sweepPayload=sweepKeep&&fs.existsSync(folder)
  ?{sweepPrefix:keyPrefix(sessionId),keepNames:[...new Set(sweepKeep.filter(ref=>ref?.path&&path.dirname(ref.path)===folder).map(ref=>path.basename(ref.path)))]}
  :undefined;
 if(previous?.sha256===sha256){verify(root,sessionId,previous,sweepPayload);return previous;}
 const name=keyPrefix(sessionId)+randomUUID()+'.json',ref={path:path.join(folder,name),sha256};
 if(windowsAcl({...options,...sweepPayload,init:true,operation:'direct-write',name,temp:name+'.pending',content}).sha256!==sha256)throw failure('DIRECT_MCP_KEY_INVALID');
 assertSingleLinkRegular(ref.path);
 return ref;
}
export function directLaunchArgs(root,sessionId,ref,args){
 verify(root,sessionId,ref);
 return [...args,'--mcp-config',ref.path];
}
export function directProgram(program){
 if(process.platform==='win32'&&path.extname(program).toLowerCase()!=='.exe')throw failure('DIRECT_MCP_EXECUTABLE_REQUIRED');
 return program;
}
export function removeDirectKey(root,sessionId,ref,options){
 const key=refParams(root,sessionId,ref);
 try{windowsAcl({...key,operation:'direct-remove'},options);}
 catch(error){
  if(options?.deadline!==undefined){
   try{fs.lstatSync(ref.path);}
   catch(check){if(check.code==='ENOENT')return;}
  }
  throw error;
 }
}
export function sweepDirectKeys(root,sessionId,keep){
 const options=params(root),folder=path.join(root,options.id);
 if(!fs.existsSync(folder))return;
 const {names}=windowsAcl({...options,operation:'direct-list'});
 const obsolete=[];
 for(const name of names){
  const match=keyName.exec(name);
  if(!match||!name.startsWith(keyPrefix(sessionId))||keep.some(ref=>ref?.path===path.join(folder,match[1])))continue;
  obsolete.push(name);
 }
 if(obsolete.length===1)windowsAcl({...options,operation:'direct-remove',name:obsolete[0]});
 else if(obsolete.length>1){
  const result=windowsAcl({...options,operation:'direct-sweep',names:obsolete});
  if(result.failed)throw failure('MCP_PRIVATE_ACL_FAILED');
 }
}
export const withDirectLaunchLease=(directory,work)=>withTerminalLease(directory,'direct-mcp-startup',work);
export async function sweepDirectKeysOnStartup(root,directory,diagnose=()=>{}){
 const report=code=>{try{diagnose(code);}catch{}};
 try{
  const options=params(root),folder=path.join(root,options.id);
  await withDirectLaunchLease(directory,async()=>{
  if(!fs.existsSync(folder))return;
  const {names}=windowsAcl({...options,operation:'direct-list'});
  const launch=path.join(directory,'launch'),live=new Set();
  const entries=await readdirOrEmpty(launch);
  for(const entry of entries){
   const match=/^([a-zA-Z0-9_-]{1,128})[.]json$/.exec(entry);
   if(!match)continue;
   const [,runId]=match;
   let name;
   try{
    const job=await read(runFile(directory,runId,''));
    if(!job?.directMcp)continue;
    ({name}=refParams(root,job.acpSessionId,job.directMcp));
    const started=await read(runFile(directory,runId,'.started'));
    if(!started)continue;
    if(job.runId!==runId||started.runId!==runId||job.agentId!==started.agentId)throw failure('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
    const exit=await read(runFile(directory,runId,'.exit'));
    if(directExitMatches(job,exit))continue;
    if(started.identityPending===true||directProcessAlive(started))live.add(name);
   }catch(error){
    if(name)live.add(name);
    report(error.code==='DIRECT_MCP_PROCESS_IDENTITY_INVALID'?'DIRECT_MCP_PROCESS_IDENTITY_INVALID':'DIRECT_MCP_SWEEP_RECORD_FAILED');
   }
  }
  const obsolete=names.filter(name=>keyName.test(name)&&!live.has(name));
   if(obsolete.length&&windowsAcl({...options,operation:'direct-sweep',names:obsolete}).failed)report('DIRECT_MCP_SWEEP_REMOVE_FAILED');
  });
 }catch{report('DIRECT_MCP_SWEEP_FAILED');}
}
export function directExitMatches(run,receipt){
 return receipt?.runId===run.runId&&receipt?.agentId===run.agentId&&Number.isFinite(Date.parse(receipt.exitedAt))&&(Number.isSafeInteger(receipt.pid)&&receipt.pid>0||receipt.neverStarted===true);
}
export async function settleDirectRun(run,{requestStop,readExit,wait=()=>setTimeout(100),attempts=100}){
 if(directExitMatches(run,await readExit()))return;
 await requestStop();
 for(let attempt=0;attempt<attempts;attempt++){
  if(directExitMatches(run,await readExit()))return;
  await wait();
 }
 throw failure('DIRECT_MCP_EXIT_UNCONFIRMED');
}
const runFile=(directory,runId,suffix)=>{
 if(!validRegistrationId(runId))throw failure('DIRECT_MCP_RUN_INVALID');
 return path.join(directory,'launch',runId+suffix+'.json');
};
const read=async filename=>{
 try{return JSON.parse(await fs.promises.readFile(filename,'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}
};
export async function requestDirectExit(directory,run,{deadline=Date.now()+10000,probeTimeoutMs=PROCESS_PROBE_TIMEOUT_MS}={}){
 const receipt=runFile(directory,run.runId,'.exit'),started=runFile(directory,run.runId,'.started');
 const remaining=()=>deadline-Date.now();
 const readMatchingExit=async()=>{const exit=await read(receipt);return directExitMatches(run,exit)?exit:null;};
 let stopping=false,requested=false,probeAfter=0;
 const stop=terminalId=>{if(terminalId&&!requested){beginArchive(directory,terminalId,run.runId);requested=true;probeAfter=Date.now()+400;}};
 await settleDirectRun(run,{
  requestStop:()=>{stopping=true;stop(run.terminalId);},
  async readExit(){
   const exit=await readMatchingExit();
   if(exit||remaining()<=0||(!stopping&&run.terminalId)||Date.now()<probeAfter)return exit;
   const launch=await read(started);
   if(!launch||remaining()<=0)return null;
   if(launch.runId!==run.runId||launch.agentId!==run.agentId)throw failure('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
   if(stopping&&!requested)stop(launch.terminalId);
   if(launch.identityPending===true){
    if(!validPid(launch.pid)||!validPid(launch.launcherPid))throw failure('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
    try{process.kill(launch.launcherPid,0);}
    catch(error){
     if(error.code==='EPERM')return null;
     if(error.code!=='ESRCH')throw failure('DIRECT_MCP_PROCESS_PROBE_FAILED');
     const final=await readMatchingExit();
     if(final||remaining()<=0)return final;
     throw failure('DIRECT_MCP_PENDING_LAUNCHER_GONE');
    }
    return null;
   }
   if(!validPid(launch.pid)||!validCreation(launch.createdAt))throw failure('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
   if(Date.now()<probeAfter||remaining()<probeTimeoutMs)return null;
   let identity;
   try{identity=await probeProcessIdentity(launch.pid,probeTimeoutMs);}
   catch(error){
    const final=await readMatchingExit();
    if(final||error.livenessUnknown||remaining()<=0)return final;
    throw error;
   }
   return remaining()>0&&identity?.createdAt!==launch.createdAt?{...launch,exitedAt:new Date().toISOString()}:null;
  },
  wait:()=>{const left=remaining();if(left<=0)throw failure('DIRECT_MCP_EXIT_UNCONFIRMED');return setTimeout(Math.min(200,left));},
 });
}
export async function recordDirectLaunch(directory,run,pid,terminalId){
 const launch={runId:run.runId,agentId:run.agentId,pid,terminalId,launcherPid:process.pid,identityPending:true};
 await atomicJson(runFile(directory,run.runId,'.started'),launch);
 return launch;
}
export async function completeDirectLaunch(directory,launch,signal,deadline=Date.now()+LAUNCH_STARTUP_BUDGET_MS){
 const {identityPending,...record}=launch;
 const file=runFile(directory,launch.runId,'.started');
 const backoff=[100,200,1000,2000,4000];
 for(let attempt=0;!signal.aborted;attempt++){
  const remaining=deadline-Date.now();
  const timeout=remaining>0?Math.min(PROCESS_PROBE_TIMEOUT_MS,remaining):PROCESS_PROBE_TIMEOUT_MS;
  let identity;
  try{identity=await probeProcessIdentity(launch.pid,timeout,signal);}catch(error){if(error.code!=='DIRECT_MCP_PROCESS_PROBE_FAILED')throw error;}
  if(signal.aborted)return;
  if(identity){await atomicJson(file,{...record,...identity});return;}
  record.probeDiagnostic='DIRECT_MCP_PROCESS_PROBE_FAILED';
  record.probeFailures=attempt+1;
  await atomicJson(file,{...record,identityPending});
  await setTimeout(backoff[attempt]??5000,undefined,{signal});
 }
}
