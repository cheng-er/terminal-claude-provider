import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {getClaudeManifestModels as vendorClaudeManifestModels} from './vendor/claude-model-manifest.mjs';
import {isClaudeThinkingEffort} from './vendor/claude-thinking-rules.mjs';
import {readClaudePackageVersion,readClaudeFileVersion} from './claude-version.mjs';
import {isOrdinaryStat,nowNs,statFresh} from './registration.mjs';
const isCatalogModel=m=>m.isSelectable!==false&&m.thinkingOptions?.some(o=>!['default','off','ultracode'].includes(o.id));
export const MODEL_MANIFEST_ENTRY='/node_modules/@getpaseo/server/dist/server/server/agent/providers/claude/model-manifest.js';
export const DEFAULT_PASEO_INSTALL_ROOT='C:\\Program Files\\Paseo';
export const MODEL_CATALOG_BUDGET_MS=3500;
const MODEL_MANIFEST_PROBE=path.join(import.meta.dirname,'model-manifest-probe.mjs');
const failCatalog=(code,cause)=>{const error=Error(code);error.code=code;if(cause!==undefined)error.cause=cause;return error;};
function withRawAsar(target,fn){
 const guard=typeof target==='string'&&/\.asar$/i.test(path.resolve(target)),previous=process.noAsar;
 try{
  if(guard)process.noAsar=true;
  return fn();
 }finally{
  if(guard){
   if(previous===undefined)delete process.noAsar;
   else process.noAsar=previous;
  }
 }
}
function rawRealpath(file){return fs.realpathSync.native?fs.realpathSync.native(file):fs.realpathSync(file);}
function realpath(file){
 return withRawAsar(file,()=>{
  const stat=fs.lstatSync(file);
  if(stat.isSymbolicLink())throw Object.assign(Error('SYMLINK_NOT_ALLOWED'),{code:'ERR_SYMLINK'});
  if(stat.isFile()&&stat.nlink!==1)throw Object.assign(Error('HARDLINK_NOT_ALLOWED'),{code:'ERR_HARDLINK'});
  return rawRealpath(file);
 });
}
function trustedInstallRoot(installRoot){
 const requested=typeof installRoot==='string'&&path.isAbsolute(installRoot)?installRoot:DEFAULT_PASEO_INSTALL_ROOT;
 let root;try{root=realpath(requested);}catch(error){throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{code:error?.code??'UNKNOWN'});}
 if(!fs.statSync(root).isDirectory())throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{reason:'NOT_DIRECTORY'});
 return root;
}
function trustedAsarPath(installRoot,asarPath){
 const root=trustedInstallRoot(installRoot);
 let asar;try{asar=realpath(asarPath??path.join(root,'resources','app.asar'));}catch(error){throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{code:error?.code??'UNKNOWN'});}
 const relative=path.relative(root,asar);
 if(relative===''||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw failCatalog('MODEL_CATALOG_ROOT_MISMATCH',{reason:'OUTSIDE_TRUSTED_ROOT'});
 return {root,asar};
}
function isOrdinaryPath(target,kind){
 return withRawAsar(target,()=>{
  try{
   const stat=fs.lstatSync(target);
   const ok=kind==='dir'?stat.isDirectory():stat.isFile()&&stat.nlink===1;
   return !stat.isSymbolicLink()&&ok&&rawRealpath(target).toLowerCase()===path.resolve(target).toLowerCase();
  }catch{return false;}
 });
}
function verifyCatalogRoot(rootDir,targetAsar){
 if(targetAsar!=null){
  if(typeof targetAsar!=='string'||!targetAsar)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'INVALID_ASAR_PATH'});
  let stat;try{stat=withRawAsar(targetAsar,()=>fs.lstatSync(path.resolve(targetAsar)));}catch(error){throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{code:error?.code??'UNKNOWN'});}
  if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'UNSAFE_ASAR'});
 }else if(pathExists(path.join(rootDir,'resources'))&&!isOrdinaryPath(path.join(rootDir,'resources'),'dir')){
  throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'UNSAFE_RESOURCES'});
 }
 const pair=trustedAsarPath(rootDir,targetAsar);
 if(targetAsar==null){
  const resDir=path.join(pair.root,'resources');
  if(!isOrdinaryPath(resDir,'dir'))throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'UNSAFE_RESOURCES'});
  if(path.dirname(pair.asar).toLowerCase()!==resDir.toLowerCase())throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'UNSAFE_ASAR'});
 }
 if(!isOrdinaryPath(pair.asar,'file'))throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'UNSAFE_ASAR'});
 return pair;
}
function systemInstallCandidates({execPath=process.execPath,env=process.env,defaultInstallRoot=DEFAULT_PASEO_INSTALL_ROOT}={}){
 const raw=[];
 if(typeof execPath==='string'&&/^paseo(?:\.exe)?$/i.test(path.basename(execPath))&&path.isAbsolute(execPath))raw.push(path.dirname(execPath));
 for(const base of [env?.ProgramFiles,env?.['ProgramFiles(x86)']])if(typeof base==='string'&&path.isAbsolute(base))raw.push(path.join(base,'Paseo'));
 if(typeof defaultInstallRoot==='string'&&path.isAbsolute(defaultInstallRoot))raw.push(defaultInstallRoot);
 const seen=new Set();
 return raw.map(item=>path.resolve(item)).filter(resolved=>{const key=resolved.toLowerCase();return !seen.has(key)&&(seen.add(key),true);});
}
function pathExists(target){
 try{fs.lstatSync(target);return true;}
 catch(error){return error?.code!=='ENOENT'&&error?.code!=='ENOTDIR';}
}
function resolveTrustedCatalogLocation({installRoot,asarPath,execPath=process.execPath,env=process.env,defaultInstallRoot=DEFAULT_PASEO_INSTALL_ROOT,allowUserLocal=true}={}){
 const targetAsar=asarPath??undefined,resolvedEnv=env??process.env,allowLocal=allowUserLocal??true;
 if(installRoot!==undefined&&installRoot!==null&&installRoot!==''){
  if(typeof installRoot!=='string'||!path.isAbsolute(installRoot))throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{reason:'NOT_ABSOLUTE'});
  const resolved=path.resolve(installRoot);
  let stat;try{stat=fs.lstatSync(resolved);}catch(error){throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{code:error?.code??'UNKNOWN'});}
  if(stat.isSymbolicLink()||!stat.isDirectory())throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{reason:stat.isSymbolicLink()?'SYMLINK_NOT_ALLOWED':'NOT_DIRECTORY'});
  return verifyCatalogRoot(resolved,targetAsar);
 }
 let anySystemExists=false,firstSystemError=null;
 for(const candidate of systemInstallCandidates({execPath,env:resolvedEnv,defaultInstallRoot})){
  if(!pathExists(candidate))continue;
  anySystemExists=true;
  try{
   if(!isOrdinaryPath(candidate,'dir'))throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{reason:'UNSAFE_DIRECTORY'});
   return verifyCatalogRoot(candidate,targetAsar);
  }catch(error){firstSystemError??=error;}
 }
 if(anySystemExists)throw firstSystemError??failCatalog('MODEL_CATALOG_ROOT_INVALID',{reason:'NO_VALID_ROOT'});
 if(allowLocal&&typeof resolvedEnv?.LOCALAPPDATA==='string'&&path.isAbsolute(resolvedEnv.LOCALAPPDATA)){
  const userRoot=path.resolve(resolvedEnv.LOCALAPPDATA,'Programs','Paseo');
  if(pathExists(userRoot)){
   if(!isOrdinaryPath(userRoot,'dir'))throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{reason:'UNSAFE_USER_ROOT'});
   if(!isOrdinaryPath(path.join(userRoot,'Paseo.exe'),'file'))throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{reason:'UNSAFE_USER_EXE'});
   return verifyCatalogRoot(userRoot,targetAsar);
  }
 }
 throw failCatalog('MODEL_CATALOG_ROOT_INVALID',{code:'ENOENT'});
}
function asarEntry(header,entryPath){
 let node={files:header.files};
 for(const part of entryPath.replace(/^\/+/,'').split('/')){if(!node?.files||!Object.hasOwn(node.files,part))throw failCatalog('MODEL_CATALOG_ENTRY_MISSING',{entry:entryPath});node=node.files[part];}
 return node;
}
function integrityMatches(bytes,integrity){
 if(!integrity||typeof integrity.hash!=='string')return true;
 const digest=createHash('sha256').update(bytes).digest();
 return digest.toString('hex')===integrity.hash||digest.toString('base64')===integrity.hash;
}
function readAsarExact(fd,length,position,reason){
 const buffer=Buffer.alloc(length);
 let offset=0;
 while(offset<length){
  const read=fs.readSync(fd,buffer,offset,length-offset,position+offset);
  if(read<=0)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason});
  offset+=read;
 }
 return buffer;
}
const manifestCache=new Map();
function readAsarFiles(asarPath,requests,{maxHeaderBytes=64*1024*1024}={}){
 return withRawAsar(asarPath,()=>{
  let fd;
  try{
   const resolved=path.resolve(asarPath),expected=fs.lstatSync(resolved);
   if(expected.isSymbolicLink()||!expected.isFile()||expected.nlink!==1)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'UNSAFE_ASAR'});
   fd=fs.openSync(resolved,'r');
   const opened=fs.fstatSync(fd);
   if(!opened.isFile()||opened.nlink!==1||opened.ino!==expected.ino||opened.dev!==expected.dev||opened.size!==expected.size)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'UNSAFE_ASAR'});
   const fileSize=opened.size,prefix=readAsarExact(fd,16,0,'SHORT_HEADER');
   if(prefix.readUInt32LE(0)!==4)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'BAD_PICKLE'});
   const headerSize=prefix.readUInt32LE(4),payloadSize=prefix.readUInt32LE(8),jsonSize=prefix.readUInt32LE(12);
   if(jsonSize>maxHeaderBytes||payloadSize>maxHeaderBytes||16+jsonSize>fileSize||headerSize<payloadSize+4||8+headerSize>fileSize)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'BAD_HEADER_SIZE'});
   const headerBytes=readAsarExact(fd,jsonSize,16,'SHORT_HEADER');let header;try{header=JSON.parse(headerBytes.toString('utf8'));}catch{throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'BAD_HEADER_JSON'});}
   return requests.map(({entryPath,maxEntryBytes=2*1024*1024,optional=false})=>{
    try{
     const entry=asarEntry(header,entryPath);const size=Number(entry.size);
     if(!Number.isSafeInteger(size)||size<0||size>maxEntryBytes)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'BAD_ENTRY_SIZE'});
     if(entry.unpacked)throw failCatalog('MODEL_CATALOG_UNPACKED_NOT_ALLOWED',{entry:entryPath});
     const offset=Number(entry.offset);if(!Number.isSafeInteger(offset)||offset<0||8+headerSize+offset+size>fileSize)throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'BAD_ENTRY_OFFSET'});
     const bytes=readAsarExact(fd,size,8+headerSize+offset,'SHORT_ENTRY');
     if(bytes.length!==size||!integrityMatches(bytes,entry.integrity))throw failCatalog('MODEL_CATALOG_ASAR_INVALID',{reason:'INTEGRITY_MISMATCH'});
     return {bytes,error:null};
    }catch(error){
     if(!optional)throw error;
     return {bytes:null,error};
    }
   });
  }catch(error){if(error?.code)throw error;throw failCatalog('MODEL_CATALOG_READ_FAILED',{code:error?.code??'UNKNOWN'});}finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{}}
 });
}
export function readAsarFile(asarPath,entryPath,{maxHeaderBytes=64*1024*1024,maxEntryBytes=2*1024*1024}={}){
 return readAsarFiles(asarPath,[{entryPath,maxEntryBytes}],{maxHeaderBytes})[0].bytes;
}
function validateModelDefinitions(definitions){
 if(!Array.isArray(definitions)||!definitions.length)throw failCatalog('MODEL_CATALOG_INVALID',{reason:'EMPTY'});
 const ids=new Set();
 for(const model of definitions){
  if(!model||typeof model!=='object'||Array.isArray(model)||typeof model.id!=='string'||!model.id||typeof model.label!=='string'||!model.label||typeof model.description!=='string'||!model.description||model.provider!=='claude')throw failCatalog('MODEL_CATALOG_INVALID',{reason:'MODEL_FIELDS',id:model?.id??null});
  if(model.contextWindowMaxTokens!==undefined&&(!Number.isSafeInteger(model.contextWindowMaxTokens)||model.contextWindowMaxTokens<=0))throw failCatalog('MODEL_CATALOG_INVALID',{reason:'CONTEXT_WINDOW',id:model.id});
  if(model.thinkingOptions!==undefined&&(!Array.isArray(model.thinkingOptions)||!model.thinkingOptions.length||model.thinkingOptions.some(option=>!option||typeof option.id!=='string'||!option.id||typeof option.label!=='string'||!option.label)))throw failCatalog('MODEL_CATALOG_INVALID',{reason:'THINKING_OPTIONS',id:model.id});
  if(ids.has(model.id))throw failCatalog('MODEL_CATALOG_INVALID',{reason:'DUPLICATE_ID',id:model.id});ids.add(model.id);
 }
}
function isNonExecutablePaseo(file){
 if(typeof file!=='string'||!/^paseo(?:\.exe)?$/i.test(path.basename(file)))return false;
 let fd;
 try{
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size<2)return true;
  fd=fs.openSync(file,'r');
  const magic=Buffer.alloc(2);
  return fs.readSync(fd,magic,0,2,0)<2||magic[0]!==0x4d||magic[1]!==0x5a;
 }catch{return false;}
 finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{}}
}
export function loadInstalledClaudeManifest({installRoot,asarPath,claudeVersion,discoveredModelIds=new Set(),deadline=Date.now()+MODEL_CATALOG_BUDGET_MS,timeoutMs=2500,spawn=spawnSync,maxEntryBytes,execPath=process.execPath,env=process.env,defaultInstallRoot=DEFAULT_PASEO_INSTALL_ROOT,allowUserLocal=true}={}){
 const {root,asar}=resolveTrustedCatalogLocation({installRoot,asarPath,execPath,env,defaultInstallRoot,allowUserLocal});
 const remainingBeforeCache=deadline-Date.now();
 if(remainingBeforeCache<=0)throw failCatalog('MODEL_CATALOG_CHILD_TIMEOUT',{timeoutMs:0});
 const canCache=spawn===spawnSync&&execPath===process.execPath&&(env===undefined||env===process.env);
 const cacheKey=canCache?`${asar.toLowerCase()}\0${claudeVersion==null?'__undefined__':String(claudeVersion)}\0${maxEntryBytes??''}\0${root.toLowerCase()}`:null;
 let asarStat=null;
 if(canCache){
  asarStat=withRawAsar(asar,()=>fs.lstatSync(asar,{bigint:true}));
  const cached=manifestCache.get(cacheKey);
  if(statFresh(cached,asarStat))return structuredClone(cached.result);
 }
 const [manifestEntry,pkgEntry]=readAsarFiles(asar,[
  {entryPath:MODEL_MANIFEST_ENTRY,maxEntryBytes},
  {entryPath:'/package.json',maxEntryBytes:64*1024,optional:true},
 ]);
 const source=manifestEntry.bytes.toString('utf8');
 const remaining=deadline-Date.now();if(remaining<=0)throw failCatalog('MODEL_CATALOG_CHILD_TIMEOUT',{timeoutMs:0});
 const spawnExecPath=spawn===spawnSync&&execPath!==process.execPath&&isNonExecutablePaseo(execPath)?process.execPath:execPath;
 const spawnEnv={...(env??process.env),ELECTRON_RUN_AS_NODE:'1'};
 const child=spawn(spawnExecPath,[MODEL_MANIFEST_PROBE,claudeVersion==null?'__undefined__':String(claudeVersion)],{input:source,encoding:'utf8',timeout:Math.max(1,Math.min(timeoutMs,remaining)),maxBuffer:4*1024*1024,windowsHide:true,stdio:['pipe','pipe','pipe'],env:spawnEnv});
 if(child?.error?.code==='ETIMEDOUT'||child?.signal)throw failCatalog('MODEL_CATALOG_CHILD_TIMEOUT',{timeoutMs:Math.max(1,Math.min(timeoutMs,remaining))});
 if(child?.error)throw failCatalog('MODEL_CATALOG_CHILD_FAILED',{code:child.error.code});
 if(child?.status!==0)throw failCatalog('MODEL_CATALOG_CHILD_FAILED',{status:child?.status??null});
 let parsed;try{parsed=JSON.parse(String(child.stdout??'').trim());}catch{throw failCatalog('MODEL_CATALOG_CHILD_FAILED',{reason:'INVALID_JSON'});}
 if(parsed?.ok!==true)throw failCatalog('MODEL_CATALOG_CHILD_FAILED',{childCode:parsed?.code??null,message:parsed?.message??null});
 validateModelDefinitions(parsed.all);validateModelDefinitions(parsed.visible);
 let paseoVersion=null;
 if(pkgEntry.error){if(pkgEntry.error?.code==='MODEL_CATALOG_UNPACKED_NOT_ALLOWED')throw pkgEntry.error;}
 else{try{paseoVersion=JSON.parse(pkgEntry.bytes.toString('utf8')).version??null;}catch{}}
 const result={all:parsed.all,visible:parsed.visible,paseoVersion,entry:MODEL_MANIFEST_ENTRY,sha256:createHash('sha256').update(source).digest('hex'),root};
 if(canCache&&isOrdinaryStat(asarStat)){
  if(manifestCache.size>64)manifestCache.clear();
  const {dev,ino,size,mtimeNs,ctimeNs,nlink}=asarStat;
  manifestCache.set(cacheKey,{dev,ino,size,mtimeNs,ctimeNs,nlink,cachedAtNs:nowNs(),result:structuredClone(result)});
 }
 return result;
}
const initial=vendorClaudeManifestModels(undefined,undefined),initialVisible=vendorClaudeManifestModels(undefined,new Set());
const manifestModels=[...initial];
export const catalog=initialVisible.filter(isCatalogModel);
export const modelCatalogStatus={source:'vendor',reason:'not-initialized',paseoVersion:null,claudeVersion:null,manifestCount:manifestModels.length,catalogCount:catalog.length,error:null,installRoot:null,entry:null,sha256:null,removedModels:[]};
export function getManifestModels(){return manifestModels;}
function applyModelCatalog(all,visible,status){
 validateModelDefinitions(all);validateModelDefinitions(visible);
 const removedModels=[],next=[];
 for(const model of visible.filter(isCatalogModel)){
  const accepted=model.thinkingOptions.filter(option=>isClaudeThinkingEffort(option.id));
  if(!accepted.length)removedModels.push({id:model.id,reason:'UNSUPPORTED_EFFORT'});
  else if(!accepted.some(option=>option.id===model.defaultThinkingOptionId))removedModels.push({id:model.id,reason:'UNSUPPORTED_DEFAULT_EFFORT'});
  else next.push(model);
 }
 if(!next.length)throw failCatalog('MODEL_CATALOG_NO_USABLE_MODELS',{removedModels});
 manifestModels.length=0;manifestModels.push(...all);
 catalog.length=0;catalog.push(...next);
 Object.assign(modelCatalogStatus,status,{manifestCount:manifestModels.length,catalogCount:catalog.length,removedModels});
}
export function initializeModelCatalog({installRoot,asarPath,claudePath,claudeVersion,log,readManifest=loadInstalledClaudeManifest,execPath,env,defaultInstallRoot,allowUserLocal}={}){
 let version=claudeVersion??null,error=null;
 try{
  if(version===null&&claudePath)version=readClaudePackageVersion(claudePath)??readClaudeFileVersion(claudePath)??null;
  const installed=readManifest({installRoot,asarPath,claudeVersion:version??undefined,discoveredModelIds:new Set(),deadline:Date.now()+MODEL_CATALOG_BUDGET_MS,execPath,env,defaultInstallRoot,allowUserLocal});
  applyModelCatalog(installed.all,installed.visible,{source:'installed',reason:null,paseoVersion:installed.paseoVersion??null,claudeVersion:version,error:null,installRoot:installed.root??null,entry:installed.entry??MODEL_MANIFEST_ENTRY,sha256:installed.sha256??null});
 }catch(cause){
  error=cause;
  try{
   const all=vendorClaudeManifestModels(version??undefined,undefined),visible=vendorClaudeManifestModels(version??undefined,new Set());
   applyModelCatalog(all,visible,{source:'vendor',reason:error?.code??'READ_FAILED',paseoVersion:null,claudeVersion:version,error:error?.message??String(error),installRoot:null,entry:null,sha256:null});
  }catch(fallback){
   Object.assign(modelCatalogStatus,{source:'vendor',reason:'VENDOR_FALLBACK_FAILED',claudeVersion:version,error:String(fallback?.message??fallback)});
  }
 }
 try{log?.('model-catalog',{...modelCatalogStatus});}catch{}
 return modelCatalogStatus;
}
export const modes=['default','acceptEdits','auto','plan','bypassPermissions'];
const modeNames={default:'Ask every time',acceptEdits:'Accept file edits',auto:'Auto',plan:'Plan',bypassPermissions:'Bypass permissions'};
export function sessionModes(v){return {currentModeId:v.mode,availableModes:modes.map(id=>({id,name:modeNames[id]}))};}
const model=id=>{const m=catalog.find(m=>m.id===id);if(!m)throw Error('Unsupported model: '+id);return m;};
const efforts=m=>m.thinkingOptions.filter(o=>isClaudeThinkingEffort(o.id));
export function defaults(id=(catalog.find(m=>m.isDefault)??catalog[0]).id){const m=model(id);return {model:id,effort:m.defaultThinkingOptionId,mode:'default'};}
export function select(current,id,value){const next={...current};if(id==='model'){const m=model(value);next.model=value;if(!efforts(m).some(o=>o.id===next.effort))next.effort=m.defaultThinkingOptionId;}else if(id==='effort'){if(!efforts(model(next.model)).some(o=>o.id===value))throw Error('Unsupported effort');next.effort=value;}else if(id==='mode'){if(!modes.includes(value))throw Error('Unsupported mode');next.mode=value;}else throw Error('Unsupported config option');return next;}
export function configOptions(v){return [{id:'model',category:'model',name:'Model',type:'select',currentValue:v.model,options:catalog.map(m=>({value:m.id,name:m.label}))},{id:'effort',category:'thought_level',name:'Thinking',type:'select',currentValue:v.effort,options:efforts(model(v.model)).map(o=>({value:o.id,name:o.label}))},{id:'mode',category:'mode',name:'Permission mode',type:'select',currentValue:v.mode,options:modes.map(value=>({value,name:modeNames[value]}))}];}
export function providerCatalog(){
 const options=defaults(),{currentModeId,availableModes}=sessionModes(options),configuration=configOptions(options);
 const choices=id=>configuration.find(option=>option.id===id).options.map(({value,name})=>({id:value,label:name}));
 return {modes:availableModes.map(({id,name})=>({id,label:name,...(id==='bypassPermissions'?{isUnattended:true}:{})})),defaultMode:currentModeId,
  models:choices('model'),defaultModel:options.model,thinkingOptions:choices('effort'),defaultThinkingOption:options.effort};
}
export function argv(v,resume){if(resume&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(resume))throw Error('Invalid Claude session UUID');select(select(select(defaults(),'model',v.model),'effort',v.effort),'mode',v.mode);return ['--model',v.model,'--effort',v.effort,'--permission-mode',v.mode,...(resume?['--resume',resume]:[])];}
export const notice='Paseo sent an automatic resume prompt after restarting. Terminal Claude ignored it so your terminal was not affected. If you sent that message yourself, please send it again.';
export function readResumePrompt(file,log=()=>{}){try{const c=JSON.parse(fs.readFileSync(file,'utf8'));return typeof c.agents?.resumePrompt==='string'?c.agents.resumePrompt:'Resume working.';}catch(e){log('resume-config-default',{code:e.code??'INVALID_JSON'});return 'Resume working.';}}
export class ResumeGuard{
 constructor(prompt='Resume working.',now=Date.now){this.prompt=prompt;this.now=now;this.sessions=new Map();}
 loaded(id){if(!this.sessions.has(id))this.sessions.set(id,{at:this.now(),seen:false});}
 intercept(id,text){const s=this.sessions.get(id);if(!s||s.seen)return false;s.seen=true;return this.now()-s.at<=120000&&this.now()>=s.at&&text.trim()===this.prompt;}
}
export function action(agent,binding){if(agent.archivedAt)return 'stop';if(binding.state==='archived')return 'resume';return 'keep';}
