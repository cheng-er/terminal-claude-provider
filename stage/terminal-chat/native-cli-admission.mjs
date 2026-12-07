import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {nativeCliMode,withNativeAdmissionRecord,withNativeCliAdmission} from './native-run-guard.mjs';
const SELF=pathToFileURL(fileURLToPath(import.meta.url)).href,ENV='TERMINAL_CHAT_CLI_ADMISSION',PROTOCOL='paseo-native-admission-v1';
const methods=['sendAgentMessage','sendRequest','sendSessionPayload','waitForFinish','close'];
const adapterFiles={runGuard:fileURLToPath(new URL('./native-run-guard.mjs',import.meta.url)),lease:fileURLToPath(new URL('./terminal-lease.mjs',import.meta.url))};
const ownedRoots=new Set([fileURLToPath(SELF),...Object.values(adapterFiles)].map(file=>path.dirname(file)));
const diagnosticCache=new Map();
const digest=value=>createHash('sha256').update(value).digest('hex');
function fileHash(file){
 // Electron normally interprets an .asar path as its virtual directory. Hash
 // the physical archive bytes, then restore the process-local reader mode.
 const previous=process.noAsar;try{if(/\.asar$/i.test(file))process.noAsar=true;return digest(fs.readFileSync(file));}
 finally{if(previous===undefined)delete process.noAsar;else process.noAsar=previous;}
}
function fail(code,message){throw Object.assign(new Error(message),{code});}
function check(ok,message){if(!ok)fail('NATIVE_CLI_OBSERVER_INVALID',message);}
function validatePin(command,pin){
 check(pin?.version===1&&path.isAbsolute(pin.clientModule??'')&&path.isAbsolute(pin.hostModule??''),'Pinned CLI observer descriptor required');
 check(fs.realpathSync(command.program)===pin.program&&JSON.stringify(command.prefixArgs??command.args)===JSON.stringify(pin.prefixArgs),'CLI executable/prefix differs from pin');
 check(pin.observerSha256===fileHash(fileURLToPath(SELF)),'Observer implementation differs from pin');
 for(const [name,file] of Object.entries(adapterFiles))check(pin.adapterSha256?.[name]===fileHash(file),'Admission adapter implementation differs from pin');
 for(const {path:file,sha256} of pin.files){
  const owned=[...ownedRoots].some(root=>{
   const relative=path.relative(root,file);
   return relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
  });
  if(owned){
   let actual;try{actual=fileHash(file);}catch{fail('NATIVE_CLI_OBSERVER_INVALID','Pinned plugin file cannot be read');}
   check(actual===sha256,'Pinned plugin file differs from pin');
  }
 }
}
function hasRequiredMethods(callable){
 return Array.isArray(callable)&&methods.every(name=>callable.includes(name));
}
function matchesIdentity(proof,callable,pin){
 return hasRequiredMethods(callable)&&['moduleURL','factoryURL','clientImporterURL'].every(key=>typeof proof?.[key]==='string'&&proof[key]===pin[key]);
}
function diagnosticProof({nodeVersion,electronVersion,clientVersion,cliVersion,methods}){
 return {nodeVersion,electronVersion,clientVersion,cliVersion,methods};
}
async function fileDiagnostics(files){
 const observations=[];
 for(const {path:file,sha256} of files){
  try{
   const previous=process.noAsar;let fd,stat;
   const cached=diagnosticCache.get(file);
   try{
    if(/\.asar$/i.test(file))process.noAsar=true;
    stat=fs.statSync(file);
    if(cached&&cached.size===stat.size&&cached.mtimeMs===stat.mtimeMs){
     observations.push({path:file,actualSha256:cached.hash,matches:cached.hash===sha256});
     continue;
    }
    fd=fs.openSync(file,'r');
   }
   finally{if(previous===undefined)delete process.noAsar;else process.noAsar=previous;}
   const hash=createHash('sha256');
   for await(const chunk of fs.createReadStream(file,{fd}))hash.update(chunk);
   const actualSha256=hash.digest('hex');
   diagnosticCache.set(file,{size:stat.size,mtimeMs:stat.mtimeMs,hash:actualSha256});
   observations.push({path:file,actualSha256,matches:actualSha256===sha256});
  }catch(error){observations.push({path:file,matches:null,errorCode:error.code??'READ_FAILED'});}
 }
 return observations;
}
async function inspectModules(config){
 const moduleURL=pathToFileURL(fs.realpathSync(config.clientModule)).href;
 const importer=fs.realpathSync(config.cliClientModule),specifier=config.factorySpecifier;
 check(typeof specifier==='string'&&fs.readFileSync(importer,'utf8').includes(specifier),'CLI factory importer differs from pin');
 const factoryPath=createRequire(pathToFileURL(importer)).resolve(specifier);
 check(fs.realpathSync(factoryPath)===fs.realpathSync(config.hostModule),'Actual CLI importer resolves a different client factory');
 const {DaemonClient}=await import(moduleURL),{createHostClient}=await import(pathToFileURL(config.hostModule).href);
 check(typeof DaemonClient==='function'&&typeof createHostClient==='function','Pinned client exports missing');
 const sample=createHostClient('ws://127.0.0.1:9/ws',{clientId:'native-admission-preflight',transportFactory:()=>{throw Error('Preflight must not connect');}});
 check(Object.getPrototypeOf(sample)===DaemonClient.prototype,'CLI factory does not use the pinned client class');
 const callable=methods.filter(name=>typeof DaemonClient.prototype[name]==='function');
 check(hasRequiredMethods(callable),'Pinned method missing');
 await sample.close();
 const hashes=Object.fromEntries(methods.map(name=>{
  const member=DaemonClient.prototype[name];
  return [name,typeof member==='function'?digest(Function.prototype.toString.call(member)):null];
 }));
 const version=file=>{try{return JSON.parse(fs.readFileSync(path.resolve(path.dirname(file),'../package.json'),'utf8')).version??null;}catch{return null;}};
 return {DaemonClient,callable,proof:{moduleURL,factoryURL:pathToFileURL(fs.realpathSync(factoryPath)).href,clientImporterURL:pathToFileURL(importer).href,nodeVersion:process.versions.node,electronVersion:process.versions.electron??null,clientVersion:version(config.clientModule),cliVersion:version(config.cliEntry),methods:hashes}};
}
export async function captureNativeCliPin({program,args,clientModule,hostModule,factorySpecifier='@getpaseo/client/node',files=[]},{env=process.env,timeoutMs=10000}={}){
 if(process.versions.electron)fail('NATIVE_CLI_CAPTURE_REQUIRES_SYSTEM_NODE','CLI deployment pin capture requires a system Node parent; the factory probe and actual CLI may still run in Electron Node mode');
 check(!env.NODE_OPTIONS,'Unpinned NODE_OPTIONS are not permitted during CLI pin capture');
 if(/^paseo(?:\.exe)?$/i.test(path.basename(program)))check(env.ELECTRON_RUN_AS_NODE==='1','Paseo executable requires explicit Electron Node mode');
 const marker=args.indexOf('node-script'),cliEntry=marker>=0?args[marker+1]:args.find(a=>path.isAbsolute(a));
 check(path.isAbsolute(cliEntry??''),'Pinned CLI entry script required');
 const cliClientModule=/[\\/]@getpaseo[\\/]cli[\\/]dist[\\/]index\.js$/.test(cliEntry)?path.join(path.dirname(cliEntry),'utils/client.js'):cliEntry;
 const targets=new Set([fs.realpathSync(program),...files,clientModule,hostModule,cliClientModule]);
 for(const arg of args){let value=arg;try{if(value.startsWith('file:'))value=fileURLToPath(value);}catch{}if(path.isAbsolute(value))targets.add(value);}
 const ordinary=new Set();for(const target of targets){const match=target.match(/^(.*?\.asar)(?:[\\/]|$)/);ordinary.add(match?match[1]:target);}
 const hashes=[...ordinary].map(p=>{
  let stat;try{stat=fs.statSync(p);}catch{fail('NATIVE_CLI_PIN_FILE_INVALID','Every declared CLI pin input must be an existing physical file');}
  if(!stat.isFile())fail('NATIVE_CLI_PIN_FILE_INVALID','Every declared CLI pin input must be a physical file; directories cannot be silently omitted');
  return {path:fs.realpathSync(p),sha256:fileHash(p)};
 });
 const config={clientModule,hostModule,cliEntry,cliClientModule,factorySpecifier};
 const proof=await new Promise((resolve,reject)=>{
  const code=`import {probeNativeCliPin} from ${JSON.stringify(SELF)};await probeNativeCliPin(${JSON.stringify(config)});`;
  const child=spawn(program,['--input-type=module','--eval',code],{env,stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});let stderr='',received=false;child.stderr.on('data',d=>stderr+=d);
  const timer=setTimeout(()=>{child.kill();reject(Error('CLI pin probe timed out'));},timeoutMs);
  child.once('error',e=>{clearTimeout(timer);reject(e);});
  child.on('message',m=>{if(m?.protocol===PROTOCOL&&m.type==='pin'&&m.pid===child.pid){received=true;clearTimeout(timer);resolve(m.proof);}});
  child.once('close',code=>{clearTimeout(timer);if(code!==0||!received)reject(Error('CLI pin probe failed: '+stderr));});
 });
 for(const entry of hashes)check(fileHash(entry.path)===entry.sha256,'CLI code changed during pin capture');
 return {version:1,observerSha256:fileHash(fileURLToPath(SELF)),adapterSha256:Object.fromEntries(Object.entries(adapterFiles).map(([name,file])=>[name,fileHash(file)])),program:fs.realpathSync(program),prefixArgs:[...args],...config,files:hashes,...proof};
}
export async function probeNativeCliPin(config){
 const {proof}=await inspectModules(config);check(!!process.send,'Pin probe requires private IPC');
 await new Promise((resolve,reject)=>process.send({protocol:PROTOCOL,type:'pin',pid:process.pid,proof},e=>e?reject(e):resolve()));process.disconnect();
}
const valueOptions=new Set(['--prompt','--prompt-file','--image','--behavior','--host','--home','--format','-o']);
const switches=new Set(['--no-wait','--json','--quiet','-q','--no-headers','--no-color']);
function hasSendHelp(args){
 if(!args.includes('--help'))return false;
 for(let i=0;i<args.length;i++){
  const token=args[i];
  if(token==='--help')return nativeCliMode(args.slice(0,i))==='observed';
  if(token==='--')return false;
  if(valueOptions.has(token)){i++;continue;}
  if(token.startsWith('-')&&!switches.has(token)&&!valueOptions.has(token.split('=',1)[0]))return false;
 }
 return false;
}
function spawnObserver({command,pin,env,cwd,attemptId,agentId,update,registerWriter,authorizeRequest,invalidate,signal,timeoutMs,stdio,diagnostics}){
 const nonce=randomBytes(32).toString('hex'),config={pin,attemptId,nonce,parentPid:process.pid,agentId};
 let child,ready=false,authorized=false,requestIdentity=null,terminal=null,acknowledged=false,failed=false,timer,admitResolve,admitReject,exitResolve;
 let requestClaimed=false,writerReady=false,goSent=false,invoked=false,pendingOutcome=null,cleanupTimer,cleanupLimit,disconnectTimer,writeStopped=false,observedExit=null,closed=false;
 const tasks=new Set(),cleanup={status:'not-needed'};
 const admission=new Promise((r,j)=>{admitResolve=r;admitReject=j;}),completion=new Promise(r=>exitResolve=r);
 const deliver=(kind,value)=>{if(tasks.size){pendingOutcome??={kind,value};return;}if(kind==='resolve')admitResolve(value);else admitReject(value);};
 const helpOnly=hasSendHelp(command.userArgs);
 const noRequestExit=()=>helpOnly&&ready&&writerReady&&goSent&&!invoked&&!requestClaimed&&!authorized;
 const send=type=>{if((writeStopped&&['go','request-ack'].includes(type))||!child.connected){if(type==='request-ack')abort('NATIVE_CLI_IPC_LOST');return;}try{child.send({protocol:PROTOCOL,type,attemptId,nonce},e=>{if(e&&!terminal&&!failed)abort('NATIVE_CLI_IPC_LOST');});}catch{if(!terminal&&!failed)abort('NATIVE_CLI_IPC_LOST');}};
 const cleanUnstarted=()=>{
  if(cleanup.status!=='not-needed')return;cleanup.status='pending';cleanup.childPid=child.pid;cleanup.startedAt=Date.now();
  if(closed){Object.assign(cleanup,{status:'closed',closedAt:Date.now(),exitCode:child.exitCode,signal:child.signalCode});return;}
  // This ChildProcess handle belongs to this attempt. Never look up/kill by
  // PID or name. Give the verified gate time to close, then bound cleanup.
  cleanupTimer=setTimeout(()=>{try{if(child.exitCode===null&&child.signalCode===null&&!child.kill('SIGKILL'))cleanup.status='kill-failed';}catch(e){cleanup.status='kill-failed';cleanup.errorCode=e.code??'CLEANUP_FAILED';}},100);
  cleanupLimit=setTimeout(()=>{if(cleanup.status==='pending')cleanup.status='timeout';cleanup.timedOut=true;try{if(child.connected)child.disconnect();for(const stream of [child.stdin,child.stdout,child.stderr])stream?.destroy();}catch(e){cleanup.channelErrorCode=e.code??'IPC_DISCONNECT_FAILED';}cancel?.removeEventListener('abort',onAbort);process.stderr.write(`NATIVE_CLI_CLEANUP_INCOMPLETE: ${attemptId} child ${child.pid}: ${cleanup.status}\n`);child.unref();child.channel?.unref();},500);
 };
 const abort=code=>{if(failed)return;failed=true;writeStopped=true;invalidate?.();cancel?.removeEventListener('abort',onAbort);clearTimeout(timer);clearTimeout(disconnectTimer);send('abort');child?.unref();child?.channel?.unref();
  if(ready&&!authorized)cleanUnstarted();
  if(ready&&!authorized&&(!goSent||(helpOnly&&!invoked))){terminal={kind:'not-started',errorCode:code};deliver('resolve',terminal);}
  else if(goSent&&!authorized&&!(requestClaimed&&code==='NATIVE_CLI_OBSERVER_INVALID')){
   const reason=invoked?'调用了发送，但没观察到授权请求':'go 以后根本没调用被挂钩的发送方法';
   deliver('reject',Object.assign(new Error('NATIVE_SEND_RESULT_UNKNOWN; '+reason),{code:'NATIVE_SEND_RESULT_UNKNOWN'}));
  }
  else deliver('reject',Object.assign(new Error(code+'; CLI admission unknown; do not retry automatically'),{code}));
 };
 const track=promise=>{const task=Promise.resolve(promise).catch(e=>abort(e.code??'NATIVE_CLI_REQUEST_REJECTED'));tasks.add(task);void task.finally(()=>{tasks.delete(task);if(!tasks.size&&pendingOutcome){const outcome=pendingOutcome;pendingOutcome=null;deliver(outcome.kind,outcome.value);}});};
 const go=()=>{if(ready&&writerReady&&!goSent&&!failed&&!terminal&&!writeStopped){
  if(!child.connected){abort('NATIVE_CLI_IPC_LOST');return;}
  goSent=true;send('go');
 }};
 const confirm=()=>{check(terminal,'No terminal admission evidence');acknowledged=true;send('settled');};
 child=spawn(command.program,['--import',SELF,...command.prefixArgs,...command.userArgs],{cwd,env:{...env,[ENV]:JSON.stringify(config)},stdio:[...(typeof stdio==='string'?[stdio,stdio,stdio]:stdio??['inherit','inherit','inherit']),'ipc'],windowsHide:true,detached:true});
 timer=setTimeout(()=>abort(observedExit&&noRequestExit()?'NATIVE_CLI_OUTPUT_DRAIN_TIMEOUT':'NATIVE_CLI_ADMISSION_TIMEOUT'),timeoutMs);
 child.once('error',e=>{writeStopped=true;invalidate?.();cancel?.removeEventListener('abort',onAbort);clearTimeout(timer);clearTimeout(disconnectTimer);if(!terminal){if(child.pid===undefined&&!authorized){terminal={kind:'not-started'};deliver('resolve',terminal);}else abort('NATIVE_CLI_START_FAILED');}exitResolve({code:1,error:e});});
 child.on('message',m=>{
  if(failed)return;
  try{
   check(m?.protocol===PROTOCOL&&m.attemptId===attemptId&&m.nonce===nonce&&m.pid===child.pid,'Unexpected private CLI IPC identity');
   if(writeStopped){if(!terminal&&m.type!=='ready'){if(m.type==='request')requestClaimed=true;abort(ready?'NATIVE_CLI_IPC_LOST':'NATIVE_CLI_START_FAILED');}return;}
   if(m.type==='ready'){
    check(!ready&&m.parentPid===process.pid&&matchesIdentity(m.proof,m.callable,pin),'CLI hook preflight failed');
    Object.assign(diagnostics,diagnosticProof(m.proof));ready=true;go();return;
   }
   check(ready,'CLI action before hook readiness');
   if(m.type==='invoking'){
    check(goSent&&!invoked&&!terminal,'Invalid/duplicate CLI invocation');
    invoked=true;return;
   }
   if(m.type==='request'){
    check(invoked&&!requestClaimed&&!authorized&&!terminal&&typeof m.requestId==='string'&&typeof m.messageId==='string','Invalid/duplicate CLI request');
    requestClaimed=true;requestIdentity={requestId:m.requestId,messageId:m.messageId};
    const commit=()=>{if(failed||terminal||writeStopped)return;validatePin(command,pin);update({requestId:m.requestId,clientMessageId:m.messageId});if(failed||terminal||writeStopped)return;authorized=true;send('request-ack');};
    if(!authorizeRequest){commit();return;}
    // Claim synchronously before any await. Keep the recovery lease until local
    // preparation drains, including timeout/cancel/child-close failure paths.
    track(Promise.resolve().then(()=>authorizeRequest(commit)));return;
   }
   if(m.type==='admitted'||m.type==='rejected'){
    check(authorized&&m.requestId===requestIdentity.requestId&&m.messageId===requestIdentity.messageId,'Admission without the authorized request');
    const value={kind:m.type,requestId:m.requestId,messageId:m.messageId,status:m.status??null};
    if(terminal){check(JSON.stringify(terminal)===JSON.stringify(value),'Conflicting duplicate admission IPC');if(acknowledged)send('settled');return;}
    terminal=value;cancel?.removeEventListener('abort',onAbort);clearTimeout(timer);clearTimeout(disconnectTimer);deliver('resolve',value);return;
   }
   if(m.type==='unknown'){abort('NATIVE_SEND_RESULT_UNKNOWN');return;}
   fail('NATIVE_CLI_OBSERVER_INVALID','Unexpected CLI observer event');
  }catch(e){abort(e.code??'NATIVE_CLI_OBSERVER_INVALID');}
 });
 child.once('disconnect',()=>{
  writeStopped=true;invalidate?.();if(terminal||failed)return;
  if(!noRequestExit()){abort(ready?'NATIVE_CLI_IPC_LOST':'NATIVE_CLI_START_FAILED');return;}
  if(!observedExit)disconnectTimer=setTimeout(()=>{if(!terminal&&!failed&&!observedExit)abort('NATIVE_CLI_IPC_LOST');},250);
 });
 child.once('exit',(code,signal)=>{writeStopped=true;invalidate?.();observedExit={code,signal};clearTimeout(disconnectTimer);if(!terminal&&!failed&&!noRequestExit())abort(ready?(authorized?'NATIVE_SEND_RESULT_UNKNOWN':'NATIVE_CLI_IPC_LOST'):'NATIVE_CLI_START_FAILED');});
 child.once('close',(code,signal)=>{
  closed=true;writeStopped=true;invalidate?.();cancel?.removeEventListener('abort',onAbort);clearTimeout(timer);clearTimeout(disconnectTimer);clearTimeout(cleanupTimer);clearTimeout(cleanupLimit);if(cleanup.status!=='not-needed')Object.assign(cleanup,{status:'closed',closedAt:Date.now(),exitCode:code,signal});if(!terminal&&!failed){if(noRequestExit()){terminal={kind:'not-started'};deliver('resolve',terminal);}else abort(ready?'NATIVE_CLI_IPC_LOST':'NATIVE_CLI_START_FAILED');}
  exitResolve({code:terminal?.errorCode?(code||1):(code??1),signal});
 });
 const cancel=signal,onAbort=()=>{invalidate?.();if(!terminal)abort('NATIVE_CLI_CANCELLED');};cancel?.addEventListener('abort',onAbort,{once:true});if(cancel?.aborted)onAbort();
 if(registerWriter){if(child.pid!==undefined)track(Promise.resolve().then(()=>registerWriter(child.pid,()=>!failed&&!terminal&&!writeStopped)).then(()=>{if(!writeStopped&&!failed&&!terminal){writerReady=true;go();}}));else writerReady=true;}
 else try{update({childPid:child.pid??null});writerReady=true;}catch{abort('NATIVE_RUN_RECEIPT_WRITE_FAILED');}
 return {admission,completion,confirm,abort,cleanup,childPid:child.pid};
}
export async function runObservedNativeCli({directory,sessionId,identity,assertCurrent,command,pin,env,cwd,timeoutMs=30000,waitMs=12000,stdio,signal,admission}){
 check(Number.isFinite(timeoutMs)&&timeoutMs>0,'A positive admission deadline is required');
 if(env.NODE_OPTIONS)fail('NATIVE_CLI_OBSERVER_INVALID','NODE_OPTIONS must be explicitly cleared for the pinned CLI subprocess');
 if(pin?.electronVersion||/^paseo(?:\.exe)?$/i.test(path.basename(command.program)))check(env.ELECTRON_RUN_AS_NODE==='1','Pinned Electron CLI requires explicit Node mode');
 validatePin(command,pin);let execution;
 const diagnostics={files:await fileDiagnostics(pin.files)};
 try{
  const observe=async({attemptId,update,registerWriter,authorizeRequest,invalidate})=>{execution=spawnObserver({command,pin,env,cwd,attemptId,agentId:identity.agentId,update,registerWriter,authorizeRequest,invalidate,signal,timeoutMs,stdio,diagnostics});return execution.admission;};
  const result=await (admission?withNativeCliAdmission(admission,observe):withNativeAdmissionRecord({directory,sessionId,identity,assertCurrent,waitMs},observe));
  if(result.evidence.kind==='not-started'&&result.evidence.errorCode)return {code:1,error:Object.assign(new Error('CLI not started; '+result.evidence.errorCode),{code:result.evidence.errorCode,...(execution?{cleanup:execution.cleanup}:{})}),receipt:result.receipt,diagnostics};
  if(result.evidence.kind!=='not-started')execution.confirm();
  const exit=await execution.completion;return {...exit,receipt:result.receipt,diagnostics};
 }catch(e){
  if(e.receipt?.phase==='complete'&&['admitted','rejected'].includes(e.receipt.result))execution?.confirm();
  else execution?.abort('NATIVE_RUN_RECEIPT_WRITE_FAILED');
  throw Object.assign(e,{diagnostics},execution?{childPid:execution.childPid,cleanup:execution.cleanup}:{});
 }
}
async function installObserver(config){
 check(process.send&&process.connected&&process.ppid===config.parentPid,'Private CLI parent IPC required');
 const {pin,attemptId,nonce}=config;validatePin({program:process.execPath,args:pin.prefixArgs},pin);
 const {DaemonClient,callable,proof}=await inspectModules(pin);check(matchesIdentity(proof,callable,pin),'CLI module identity differs from pin');
 let stage='startup',used=false,request=null,wireSent=false,goResolve,ackResolve,settleResolve;
 const go=new Promise(r=>goResolve=r);
 const transmit=message=>new Promise((resolve,reject)=>{if(!process.connected)return reject(Error('CLI parent IPC disconnected'));process.send({protocol:PROTOCOL,attemptId,nonce,pid:process.pid,...message},e=>e?reject(e):resolve());});
 const waiting=new Set();
 const stopped=()=>{stage='stopped';for(const reject of waiting)reject(Error('CLI parent IPC disconnected; no additional writes permitted'));waiting.clear();process.channel?.unref();goResolve();};
 process.on('disconnect',stopped);
 process.on('message',m=>{
  if(m?.protocol!==PROTOCOL||m.attemptId!==attemptId||m.nonce!==nonce)return stopped();
  if(m.type==='go'&&stage==='startup'){stage='ready';process.channel?.unref();goResolve();}
  else if(m.type==='request-ack'&&stage==='request'){stage='sending';ackResolve?.();}
  else if(m.type==='settled'&&['admitted','rejected'].includes(stage)){settleResolve?.();}
  else if(m.type==='abort')stopped();
 });
 const awaitAck=(slot,event)=>new Promise((resolve,reject)=>{process.channel?.ref();waiting.add(reject);const done=()=>{waiting.delete(reject);process.channel?.unref();resolve();};if(slot==='request')ackResolve=done;else settleResolve=done;transmit(event).catch(e=>{waiting.delete(reject);process.channel?.unref();reject(e);});});
 const originals=Object.fromEntries(methods.map(name=>[name,DaemonClient.prototype[name]]));
 const replace=(name,value)=>Object.defineProperty(DaemonClient.prototype,name,{value,writable:false,configurable:false});
 replace('sendRequest',async function(params){
  if(params.message.type==='send_agent_message_request'){
   check(stage==='invoking'&&!request,'Additional native CLI writes are forbidden');
   const m=params.message;check(m.sourceAgentId===config.agentId&&typeof m.messageId==='string','CLI source identity/request ID mismatch');request={requestId:m.requestId,messageId:m.messageId};stage='request';
   await awaitAck('request',{type:'request',...request});check(stage==='sending'&&process.connected,'CLI send was not authorized');
   try{const response=await Reflect.apply(originals.sendRequest,this,[params]);if(response.accepted===false){stage='rejected';await awaitAck('settled',{type:'rejected',...request});}return response;}
   catch(e){if(stage!=='rejected')await transmit({type:'unknown'}).catch(()=>{});throw e;}
  }
  check(stage==='admitted'&&params.message.type==='wait_for_finish_request','Only the original post-admission wait is permitted');
  return Reflect.apply(originals.sendRequest,this,[params]);
 });
 replace('sendSessionPayload',function(message){
  if(message.type==='send_agent_message_request'){check(stage==='sending'&&process.connected&&!wireSent&&message.requestId===request?.requestId&&message.messageId===request?.messageId,'CLI write outside authorized request');wireSent=true;}
  else check(stage==='admitted'&&message.type==='wait_for_finish_request','Post-admission native CLI write blocked');
  return Reflect.apply(originals.sendSessionPayload,this,[message]);
 });
 replace('sendAgentMessage',async function(...args){
  check(stage==='ready'&&!used&&process.connected,'Repeated CLI send forbidden');used=true;stage='invoking';
  try{await transmit({type:'invoking'});check(stage==='invoking'&&process.connected,'CLI invocation interrupted');const receipt=await Reflect.apply(originals.sendAgentMessage,this,args);check(stage==='sending'&&wireSent&&request,'Original send did not produce a verified admission');stage='admitted';await awaitAck('settled',{type:'admitted',...request,status:receipt.deliveryStatus??null});check(stage==='admitted','CLI parent lost before admission acknowledgement');return receipt;}
  catch(e){if(!['rejected','admitted'].includes(stage))await transmit({type:'unknown'}).catch(()=>{});throw e;}
 });
 await transmit({type:'ready',parentPid:process.ppid,proof,callable});await go;check(stage==='ready','CLI hook was not enabled by parent');
}
if(process.env[ENV]){const config=JSON.parse(process.env[ENV]);delete process.env[ENV];await installObserver(config);}
