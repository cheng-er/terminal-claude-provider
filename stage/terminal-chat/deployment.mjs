import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {registrationCommand} from './hook-settings.mjs';
import {readClaudeFileVersion,readClaudePackageVersion} from './claude-version.mjs';
export const PASEO_INSTALL_ROOT_DEFAULT='C:\\Program Files\\Paseo';
export const events=['SessionStart','UserPromptSubmit','SessionEnd'];
export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=file=>fs.existsSync(file)?fs.readFileSync(file):null;
const json=bytes=>bytes?JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')):{};
const encode=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const ownedGroup=(group,event)=>Object.keys(group).every(k=>['matcher','hooks'].includes(k))&&group.matcher===(event==='PreToolUse'?'AskUserQuestion':undefined);
export function resolveClaudeExecutable(input){
 if(!path.isAbsolute(input))throw Error('--claude-path must be absolute');
 const exe=p=>path.extname(p).toLowerCase()==='.exe'&&fs.existsSync(p)&&fs.statSync(p).isFile();
 if(exe(input))return path.normalize(input);
 if(/\.(cmd|bat|ps1)$/i.test(input)||path.basename(input).toLowerCase()==='claude'){
  const dir=path.dirname(input);const candidates=[path.join(dir,'bin','claude.exe'),path.join(dir,'node_modules','@anthropic-ai','claude-code','bin','claude.exe')];
  const found=candidates.find(exe);if(found)return found;
 }
 throw Error('--claude-path requires .exe; no same-package bin\\claude.exe found');
}
function deploymentVersion(executable){
 try{return readClaudeFileVersion(executable)??readClaudePackageVersion(executable)??undefined;}catch{return undefined;}
}
export function options(argv){
 const value=(key,fallback)=>{const i=argv.indexOf('--'+key);return i<0?fallback:argv[i+1];};
 const settings=path.resolve(value('settings',path.join(os.homedir(),'.claude/settings.json'))),config=path.resolve(value('config',path.join(os.homedir(),'.paseo/config.json'))),state=path.resolve(value('state',path.join(os.homedir(),'.paseo/terminal-chat-deploy.json')));
 const runtime=path.join(path.dirname(state),'terminal-chat-runtime.json'),registry=path.join(path.dirname(state),'terminal-chat-registry');
 const url=value('url');if(url){const u=new URL(url);if(u.protocol!=='ws:'||!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw Error('Explicit local websocket URL required');}
 for(const file of [settings,config,state,runtime])if(/\.key$|\.credentials\.json$/i.test(file))throw Error('Credential files are forbidden');
 if(new Set([settings,config,state,runtime]).size!==4)throw Error('Deployment targets must be distinct');
 const hookPort=value('hook-port');if(hookPort&&(!/^\d+$/.test(hookPort)||+hookPort<1||+hookPort>65535))throw Error('Invalid --hook-port');
 const rawClaude=value('claude-path'),claudePath=rawClaude?resolveClaudeExecutable(rawClaude):undefined,claudeVersion=claudePath?deploymentVersion(claudePath):undefined,claudeSha256=value('claude-sha256');const managed=value('managed');if(managed!==undefined&&managed!=='off')throw Error('--managed supports off only');if(managed==='off'&&claudePath)throw Error('--managed off conflicts with --claude-path');if(claudeSha256!==undefined&&!/^[a-f0-9]{64}$/.test(claudeSha256))throw Error('--claude-sha256 requires 64 lowercase hex characters');
 const rawPaseo=value('paseo-root',PASEO_INSTALL_ROOT_DEFAULT),paseoInstallRoot=path.win32.normalize(rawPaseo);if(!path.win32.isAbsolute(paseoInstallRoot))throw Error('--paseo-root must be absolute');
 if(argv.includes('--interaction-hooks')&&!hookPort)throw Error('--interaction-hooks requires --hook-port');
 return {settings,config,state,runtime,registry,url,claudePath,claudeVersion,claudeSha256,paseoInstallRoot,managed,interactionHooks:argv.includes('--interaction-hooks'),hookPort:hookPort?+hookPort:undefined,apply:argv.includes('--apply'),reload:argv.includes('--reload')};
}
export function owned(o){
 const command=registrationCommand(o.runtime);
 const provider={extends:'acp',label:'终端 Claude（只读）',command:[process.execPath,path.resolve(import.meta.dirname,'bridge.mjs')],options:{supportsMcpServers:false}};
 if(o.claudePath){provider.label='终端 Claude';provider.env={TERMINAL_CHAT_RUNTIME:o.runtime,TERMINAL_CHAT_REGISTRY:o.registry,TERMINAL_CHAT_DAEMON_URL:o.url,TERMINAL_CHAT_PASEO_CONFIG:o.config,TERMINAL_CHAT_LOG_DIR:o.registry};}
 const httpHooks=o.hookPort?Object.fromEntries(['MessageDisplay','Stop','StopFailure'].map(event=>[event,{type:'http',url:`http://127.0.0.1:${o.hookPort}/terminal-chat/${event}`,timeout:1,headers:{'X-Paseo-Terminal-Id':'$PASEO_TERMINAL_ID'},allowedEnvVars:['PASEO_TERMINAL_ID']}])):undefined;
 if(o.interactionHooks&&httpHooks)for(const event of ['PermissionRequest','PreToolUse'])httpHooks[event]={...httpHooks.MessageDisplay,url:`http://127.0.0.1:${o.hookPort}/terminal-chat/${event}`,timeout:1800};
 return {command,provider,...(httpHooks?{httpHooks}:{})};
}
export function planDeploy(o){
 if(!o.url)throw Error('--url is required; no implicit daemon endpoint');
 const previous=read(o.state),manifest=previous?json(previous):null;
 if(manifest&&(!equal(manifest.targets,[o.settings,o.config,o.runtime])||manifest.v!==1))throw Error('Deployment manifest target mismatch');
 const own=owned({...o,interactionHooks:o.interactionHooks||!!manifest?.owned.httpHooks?.PermissionRequest}),settings=json(read(o.settings)),config=json(read(o.config));
 if(config.agents?.providers?.['terminal-claude']&&!equal(config.agents.providers['terminal-claude'],manifest?.owned.provider))throw Error('Provider terminal-claude already belongs to another configuration');
 settings.hooks??={};
 for(const event of events){
  settings.hooks[event]??=[];
  if(!Array.isArray(settings.hooks[event]))throw Error('Invalid hook array: '+event);
  const commands=settings.hooks[event].flatMap(g=>g.hooks??[]).filter(h=>h.command===own.command);
  if(!commands.length)settings.hooks[event].push({hooks:[{type:'command',command:own.command,timeout:1}]});
 }
 config.agents??={};config.agents.providers??={};config.agents.providers['terminal-claude']=own.provider;
 for(const [event,hook]of Object.entries(own.httpHooks??{})){
  settings.hooks[event]??=[];if(!Array.isArray(settings.hooks[event]))throw Error('Invalid hook array: '+event);
  const existing=settings.hooks[event].flatMap(g=>g.hooks??[]).find(h=>h.url===hook.url);
  if(existing&&!equal(existing,manifest?.owned.httpHooks?.[event]))throw Error('HTTP hook already belongs to another configuration');
  const prior=manifest?.owned.httpHooks?.[event];settings.hooks[event]=settings.hooks[event].flatMap(g=>{const before=g.hooks??[],hooks=before.filter(h=>!prior||h.url!==prior.url),removed=hooks.length!==before.length;if(!own.httpHooks.PermissionRequest)return hooks.length||Object.keys(g).length>1?[{...g,hooks}]:[];return !hooks.length&&removed&&ownedGroup(g,event)?[]:[{...g,hooks}];});settings.hooks[event].push({...event==='PreToolUse'?{matcher:'AskUserQuestion'}:{},hooks:[hook]});
  if(Array.isArray(settings.allowedHttpHookUrls)&&!settings.allowedHttpHookUrls.includes(hook.url))settings.allowedHttpHookUrls.push(hook.url);
  if(Array.isArray(settings.httpHookAllowedEnvVars)&&!settings.httpHookAllowedEnvVars.includes('PASEO_TERMINAL_ID'))throw Error('Header environment interpolation blocked by existing allowlist; main session must decide');
 }
 const runtime={...json(read(o.runtime)),url:o.url,registry:o.registry,...(o.hookPort?{hookPort:o.hookPort}:{})};
 if(o.claudePath){runtime.managedEnabled=true;runtime.hiddenTerminal=true;runtime.claudePath=o.claudePath;runtime.claudeMinVersion=o.claudeVersion??'0.0.0';runtime.paseoInstallRoot=o.paseoInstallRoot??PASEO_INSTALL_ROOT_DEFAULT;if(o.claudeSha256)runtime.claudeSha256=o.claudeSha256;else delete runtime.claudeSha256;}
 if(o.managed==='off'){runtime.managedEnabled=false;runtime.hiddenTerminal=false;}
 const after=[encode(settings),encode(config),encode(runtime)];
 const targets=[o.settings,o.config,o.runtime];
 const changes=targets.map((file,i)=>({file,before:read(file),after:after[i]}));
 const original=manifest?.original??changes.map(c=>c.before?.toString('base64')??null);
 const newCycle=!manifest||manifest.status==='rolledBack'||!equal(manifest.owned,own);
 const cycleOriginal=newCycle?changes.map(c=>c.before?.toString('base64')??null):manifest.cycleOriginal;
 const canRestore=changes.map((c,i)=>newCycle||!!manifest.canRestore?.[i]&&!!c.before&&hash(c.before)===manifest.applied[i]);
 return {claudePath:o.claudePath,changes,manifest:{v:1,targets,owned:own,original,cycleOriginal,canRestore,status:'active',applied:after.map(hash),createdAt:manifest?.createdAt??new Date().toISOString()}};
}
export function atomic(file,bytes){
 if(bytes===null){if(fs.existsSync(file))fs.unlinkSync(file);return;}
 fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.terminal-chat-'+randomUUID();
 try{fs.writeFileSync(temp,bytes,{flag:'wx'});fs.renameSync(temp,file);}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
}
export function applyDeploy(o,plan){
 // Persist exact-byte backups before touching either application configuration.
 atomic(o.state,encode(plan.manifest));
 const applied=[];
 try{for(const change of plan.changes){if(!equal(read(change.file)?.toString('base64'),change.before?.toString('base64')))throw Error('Concurrent configuration edit: '+change.file);atomic(change.file,change.after);applied.push(change);}}
 catch(e){for(const change of applied.reverse()){const current=read(change.file);if(current&&hash(current)===hash(change.after))atomic(change.file,change.before);}throw e;}
}
export function planRollback(o){
 const manifest=json(read(o.state));if(manifest.v!==1||!equal(manifest.targets,[o.settings,o.config,o.runtime]))throw Error('Missing or mismatched deployment manifest');
 const changes=[];
 if(manifest.status==='rolledBack')return {changes,manifest};
 for(let i=0;i<3;i++){
  const file=manifest.targets[i],before=read(file),snapshot=manifest.cycleOriginal?.[i],original=snapshot===undefined||snapshot===null?null:Buffer.from(snapshot,'base64');
  if(before===null)continue;
  if(manifest.canRestore?.[i]&&hash(before)===manifest.applied[i]){if(!equal(before.toString('base64'),original?.toString('base64')))changes.push({file,before,after:original});continue;}
  let after;
  if(i===2){if(hash(before)!==manifest.applied[i])throw Error('Runtime configuration was edited after deployment');after=manifest.canRestore?.[i]?original:null;}
  else {
   const current=json(before),base=json(original??(manifest.original[i]?Buffer.from(manifest.original[i],'base64'):null));let removed=false;
   if(i===0){for(const event of [...events,...Object.keys(manifest.owned.httpHooks??{})]){
    if(!Array.isArray(current.hooks?.[event]))continue;
    let removedEvent=false;
    current.hooks[event]=current.hooks[event].flatMap(g=>{if(!Array.isArray(g.hooks))return [g];const hooks=g.hooks.filter(h=>h.command!==manifest.owned.command&&!equal(h,manifest.owned.httpHooks?.[event]));if(hooks.length===g.hooks.length)return [g];removed=removedEvent=true;return !hooks.length&&ownedGroup(g,event)?[]:[{...g,hooks}];});
    if(removedEvent&&!current.hooks[event].length&&!base.hooks?.[event])delete current.hooks[event];
   }if(removed&&current.hooks&&!Object.keys(current.hooks).length&&!base.hooks)delete current.hooks;
   if(Array.isArray(current.allowedHttpHookUrls)){const ownedUrls=new Set(Object.values(manifest.owned.httpHooks??{}).map(h=>h.url).filter(url=>!base.allowedHttpHookUrls?.includes(url)));const retained=current.allowedHttpHookUrls.filter(url=>!ownedUrls.has(url));if(retained.length!==current.allowedHttpHookUrls.length){current.allowedHttpHookUrls=retained;removed=true;}}
   }else{
    const provider=current.agents?.providers?.['terminal-claude'];if(provider&&!equal(provider,manifest.owned.provider))throw Error('Owned provider was modified; refusing to overwrite');
    if(provider){delete current.agents.providers['terminal-claude'];removed=true;}
    if(removed&&current.agents?.providers&&!Object.keys(current.agents.providers).length&&!base.agents?.providers)delete current.agents.providers;
    if(removed&&current.agents&&!Object.keys(current.agents).length&&!base.agents)delete current.agents;
   }
   after=!removed?before:manifest.canRestore?.[i]&&hash(before)===manifest.applied[i]&&equal(current,json(original))?original:encode(current);
  }
  if(!equal(before?.toString('base64'),after?.toString('base64')))changes.push({file,before,after});
 }
 return {changes,manifest};
}
export function showPlan(kind,plan){return {kind,dryRun:true,claudePath:plan.claudePath,changes:plan.changes.map(c=>({file:c.file,before:c.before?hash(c.before):null,after:c.after?hash(c.after):null})),note:'No daemon restart is required for provider changes when daemon.config.reload is explicitly requested. Existing running agents require reload to use new launch settings.'};}
