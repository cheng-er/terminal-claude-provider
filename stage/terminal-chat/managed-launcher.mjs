import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';
import {emitDiagnostic} from './server/diagnostic-outlet.ts';
import {classifyError} from './server/error-classification.ts';
import {hookSettingsForLaunch} from './hook-settings.mjs';
import {nativeEnvironment,prepareNativeCli,assertLaunchBinding,assertCurrentBinding,commandFor} from './native-identity.mjs';
import {completeDirectLaunch,directLaunchArgs,directProgram,readDirectRetirementProof,LAUNCH_STARTUP_BUDGET_MS,recordDirectLaunch,withDirectLaunchLease} from './direct-mcp.mjs';
import {archived} from './terminal-lease.mjs';

const job=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
if(!path.isAbsolute(job.registry??'')||!/^[a-zA-Z0-9_-]{1,128}$/.test(job.runId??''))throw Error('Invalid launch receipt location');
const deadline=Date.now()+LAUNCH_STARTUP_BUDGET_MS,spawnRetry={attempts:5,delayMs:200};
let child=null,finished=false,spawnFailed=false,directError;
const launchError=(code,cause)=>{const error=Error(code);error.code=code;if(cause!==undefined)error.cause=cause;return error;};
function finish(code,error,extra={}){if(finished)return;finished=true;const target=path.join(job.registry,'launch',job.runId+'.exit.json'),temp=target+'.tmp';fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(temp,JSON.stringify({runId:job.runId,agentId:job.agentId,code,error:error?.message,pid:child?.pid,...extra}));fs.renameSync(temp,target);if(error)emitDiagnostic(classifyError(error));process.exitCode=code??1;}
function finishWithoutChild(code,error,extra){
 if(readDirectRetirementProof(job.registry,job)){finished=true;process.exitCode=0;return;}
 finish(code,error,extra);
}
function waitForSpawn(target,timeoutMs){
 return new Promise(resolve=>{let done=false;const settle=value=>{if(done)return;done=true;clearTimeout(timer);resolve(value);};const timer=setTimeout(()=>settle({ok:false,error:launchError('MCP_LAUNCH_PROGRAM_UNAVAILABLE',{reason:'SPAWN_TIMEOUT'})}),timeoutMs);target.once('spawn',()=>settle({ok:true}));target.once('error',error=>settle({ok:false,spawnFailed:true,error}));});
}
try{
 if(!path.isAbsolute(job.program)||!Array.isArray(job.args)||!job.args.every(a=>typeof a==='string'))throw Error('Invalid launch job');
 assertLaunchBinding(job);
 if(!job.directMcp)throw Object.assign(Error('DIRECT_MCP_REQUIRED'),{code:'DIRECT_MCP_REQUIRED'});
 let env=nativeEnvironment(job,process.env);if(!job.terminalVisible)for(const key of Object.keys(env))if(/^PASEO_(?:ACTIVITY_TOKEN|TERMINAL_ACTIVITY_URL)$/i.test(key))delete env[key];const bin=prepareNativeCli(job,path.resolve(process.argv[2]));
 if(!job.terminalVisible)env.PASEO_HOOK_CLI=path.join(bin,'paseo-hidden-hook.cmd').replaceAll('\\','/');
 const pathKey=Object.keys(env).find(k=>k.toLowerCase()==='path')??'PATH';env[pathKey]=bin+path.delimiter+(env[pathKey]??'');
 env.TERMINAL_CHAT_PASEO_COMMAND_FILE=path.join(bin,'paseo-command.json');
  const runtime=JSON.parse(fs.readFileSync(job.runtimeFile,'utf8'));
  const binding=assertCurrentBinding(job);
  if(binding.directMcp?.path!==job.directMcp.path||binding.directMcp.sha256!==job.directMcp.sha256)throw launchError('DIRECT_MCP_JOB_STALE');
  directProgram(job.program);
 const directRoot=runtime.nativeMcpPrivateRoot;
 const directStop=()=>archived(job.registry,env.PASEO_TERMINAL_ID,job.runId);
 const launch=async()=>{
 if(directStop()){finishWithoutChild(0,undefined,{neverStarted:true,exitedAt:new Date().toISOString()});return;}
 const settingsFile=path.join(job.registry,'launch',job.runId+'.settings.json');
 fs.writeFileSync(settingsFile,JSON.stringify(hookSettingsForLaunch({port:job.hookPort,runtimeFile:job.runtimeFile,shimsDir:job.shimsDir})));
 job.args.push('--settings',settingsFile);
 job.args=directLaunchArgs(directRoot,job.acpSessionId,job.directMcp,job.args);
 for(let attempt=1;;attempt++){
  if(directStop()){finishWithoutChild(0,undefined,{neverStarted:true,exitedAt:new Date().toISOString()});break;}
  if(Date.now()>=deadline)throw launchError('MCP_LAUNCH_PROGRAM_UNAVAILABLE',{reason:'DEADLINE',phase:'spawn',attempts:attempt-1});
  const command=commandFor(job.program,job.args);
  let candidate;
  try{
   candidate=spawn(command.program,command.args,{cwd:job.cwd,stdio:'inherit',windowsHide:true,shell:false,windowsVerbatimArguments:command.windowsVerbatimArguments,env:{...env,TERMINAL_CHAT_TERMINAL_VISIBLE:job.terminalVisible?'1':'',TERMINAL_CHAT_MANAGED_AGENT:job.agentId,TERMINAL_CHAT_MANAGED_SESSION:job.acpSessionId,TERMINAL_CHAT_MANAGED_RUN:job.runId,TERMINAL_CHAT_LAUNCH_CWD:job.cwd,TERMINAL_CHAT_MANAGED_FRESH:job.freshSession?'1':'',TERMINAL_MIRROR_REGISTRY:job.registry,TERMINAL_CHAT_DAEMON_URL:job.url}});
  }catch(error){spawnFailed=true;throw error;}
  child=candidate;
  candidate.once('exit',(code,signal)=>{
   if(candidate.pid)finish(code,directError,{exitedAt:new Date().toISOString(),...(signal?{signal}:{})});
  });
  const spawned=await waitForSpawn(candidate,Math.max(1,Math.min(2000,deadline-Date.now())));
  spawnFailed=spawned.spawnFailed===true&&!candidate.pid;
  if(!spawned.ok){
   const code=spawned.error?.code;
   if(code!=='ENOENT'&&code!=='EBUSY')throw spawned.error;
   if(attempt>=spawnRetry.attempts||Date.now()>=deadline)throw launchError('MCP_LAUNCH_PROGRAM_UNAVAILABLE',{phase:'spawn',attempts:attempt,last:code});
   await new Promise(resolve=>setTimeout(resolve,Math.max(1,Math.min(spawnRetry.delayMs,deadline-Date.now()))));
   continue;
  }
   if(finished)break;
   const stop=()=>{if(directStop())candidate.kill();};
   const controller=new AbortController();
   const timer=setInterval(stop,100);timer.unref();
   candidate.once('exit',()=>{clearInterval(timer);controller.abort();});
   const started=await recordDirectLaunch(job.registry,job,candidate.pid,env.PASEO_TERMINAL_ID);
   void completeDirectLaunch(job.registry,started,controller.signal,deadline).catch(()=>{
    if(!controller.signal.aborted)directError=launchError('DIRECT_MCP_LAUNCH_RECEIPT_FAILED');
   });
   stop();
   break;
 }
 };
 await withDirectLaunchLease(job.registry,launch);
}catch(e){
 if(job.directMcp&&child?.pid)directError=launchError('DIRECT_MCP_LAUNCH_MONITOR_FAILED');
 else if(job.directMcp){
  try{await withDirectLaunchLease(job.registry,()=>finishWithoutChild(null,e,spawnFailed?{neverStarted:true,exitedAt:new Date().toISOString()}:{}),{waitMs:Math.max(0,deadline-Date.now())});}
  catch(error){emitDiagnostic(classifyError(error));process.exitCode=1;}
 }else finish(null,e);
}
