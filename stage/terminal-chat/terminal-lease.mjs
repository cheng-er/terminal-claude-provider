import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';

const validPid=pid=>Number.isSafeInteger(pid)&&pid>0&&pid<=0xffffffff;
const digits=value=>typeof value==='string'&&/^\d+$/.test(value);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let cachedSelfCreated,selfCreation;

function systemPowerShell(){
 const file=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 if(!/^[a-z]:[\\/]/i.test(file)||!path.isAbsolute(file)||!fs.statSync(file).isFile()||
    fs.realpathSync.native(file).toLowerCase()!==file.toLowerCase())throw Error('System PowerShell unavailable');
 return file;
}

async function readCreation(pid){
 let value;
 if(process.platform==='win32'){
  value=await new Promise((resolve,reject)=>{
   execFile(systemPowerShell(),['-NoProfile','-NonInteractive','-Command',
    `[Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)`],
    {encoding:'utf8',windowsHide:true,timeout:5000},(error,stdout)=>error?reject(error):resolve(stdout.trim()));
  });
 }else{
  const stat=await fs.promises.readFile('/proc/'+pid+'/stat','utf8');
  value=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
 }
 if(!digits(value))throw Error('Owner process creation time unavailable');
 return value;
}

function warmSelfCreation(){
 selfCreation??=Promise.resolve().then(()=>readCreation(process.pid)).then(value=>cachedSelfCreated=value,()=>undefined);
 return selfCreation;
}

function expectedCreation(owner){
 if(digits(owner.processCreated))return {ticks:BigInt(owner.processCreated),precision:1n};
 if(process.platform!=='win32'||typeof owner.createdAt!=='string')return null;
 if(/^\d{17,18}$/.test(owner.createdAt))return {ticks:BigInt(owner.createdAt)+504911232000000000n,precision:1n};
 const iso=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,7}))?(?:Z|[+-]\d\d:\d\d)$/i.exec(owner.createdAt);
 const millis=Date.parse(owner.createdAt);
 if(!iso||!Number.isFinite(millis))return null;
 const fraction=(iso[1]??'').padEnd(7,'0');
 return {ticks:BigInt(millis)*10000n+621355968000000000n+BigInt(fraction.slice(3)),
  precision:10n**BigInt(7-(iso[1]?.length??0))};
}

function processPresence(pid){
 if(!validPid(pid))return null;
 try{process.kill(pid,0);return true;}
 catch(error){return error.code==='ESRCH'?false:null;}
}

async function ownerAlive(owner,recent){
 const status=processPresence(owner.pid);
 if(status!==true)return status!==false;
 const expected=expectedCreation(owner);
 if(!expected||recent)return true;
 try{
  const observed=owner.pid===process.pid?await warmSelfCreation():await readCreation(owner.pid);
  return !observed||BigInt(observed)/expected.precision===expected.ticks/expected.precision;
 }catch{return processPresence(owner.pid)!==false;}
}

const sameFile=(a,b)=>Boolean(a&&b)&&a.dev===b.dev&&a.ino===b.ino;
const sameSnapshot=(a,b)=>sameFile(a,b)&&a.mtimeNs===b.mtimeNs&&a.size===b.size;
const statFile=file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});

function snapshot(file){
 const stat=statFile(file);
 if(!stat)return null;
 if(!stat.isFile()||stat.nlink!==1n)throw Error('Unsafe terminal lock file');
 try{
  const raw=fs.readFileSync(file);
  if(!sameSnapshot(stat,statFile(file)))return null;
  let owner;
  try{owner=JSON.parse(raw);}catch(error){if(!(error instanceof SyntaxError))throw error;}
  return {stat,raw,owner};
 }catch(error){if(error.code==='ENOENT')return null;throw error;}
}

function remove(file){
 try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')throw error;}
}

function release(file,owner){
 const current=snapshot(file)?.owner;
 if(current?.pid===owner.pid&&current.token===owner.token&&
    current.processCreated===owner.processCreated&&current.createdAt===owner.createdAt)remove(file);
}

function publish(file,owner){
 const handle=fs.openSync(file,'wx');
 let stat;
 try{
  stat=fs.fstatSync(handle,{bigint:true});
  fs.writeFileSync(handle,JSON.stringify(owner));
  fs.closeSync(handle);
 }catch(error){
  try{fs.closeSync(handle);}catch{}
  try{if(sameFile(stat,statFile(file)))remove(file);}catch{}
  throw error;
 }
}

function writeRecord(file,record){
 const temp=file+'.'+randomUUID()+'.tmp';
 try{
  fs.writeFileSync(temp,JSON.stringify(record),{flag:'wx'});
  fs.renameSync(temp,file);
 }finally{remove(temp);}
}

function selfOwner(){
 warmSelfCreation();
 return {pid:process.pid,token:randomUUID(),...(cachedSelfCreated?{processCreated:cachedSelfCreated}:{})};
}

async function reclaim(file,before,signal){
 signal?.throwIfAborted();
 const owner={...selfOwner(),ticket:0};
 const directory=path.dirname(file),prefix=path.basename(file)+'.claim-';
 const claim=path.join(directory,prefix+owner.token);
 const peers=()=>fs.readdirSync(directory).filter(name=>name.startsWith(prefix)&&name!==path.basename(claim)&&
  /^[a-f0-9-]{36}$/.test(name.slice(prefix.length))).map(name=>path.join(directory,name));
 writeRecord(claim,owner);
 try{
  owner.ticket=1+Math.max(0,...peers().map(peer=>snapshot(peer)?.owner?.ticket??0));
  writeRecord(claim,owner);
  for(const peer of peers()){
   const other=(snapshot(peer)??snapshot(peer))?.owner;
   if(!other){
    if(fs.existsSync(peer))return false;
    continue;
   }
   if(other.ticket>owner.ticket||other.ticket===owner.ticket&&other.token>owner.token)continue;
   if(await ownerAlive(other))return false;
   release(peer,other);
  }
  signal?.throwIfAborted();
  const latest=snapshot(file);
  if(!latest)return !fs.existsSync(file);
  if(!sameSnapshot(before.stat,latest.stat)||!before.raw.equals(latest.raw))return false;
  remove(file);
  return true;
 }finally{release(claim,owner);}
}

const file=(dir,id,suffix)=>{if(!/^[a-zA-Z0-9_-]+$/.test(id))throw Error('Invalid terminal identity');return path.join(dir,'terminal-writes',id+suffix);};
export function archived(dir,id,run){try{return JSON.parse(fs.readFileSync(file(dir,id,'.archive'),'utf8')).runId===run;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
export function beginArchive(dir,id,run){const target=file(dir,id,'.archive');fs.mkdirSync(path.dirname(target),{recursive:true});const temp=target+'.'+randomUUID();fs.writeFileSync(temp,JSON.stringify({runId:run}));fs.renameSync(temp,target);}
export async function withTerminalLease(dir,id,work,{waitMs=12000,signal}={}){
 const target=file(dir,id,'.lock'),end=Date.now()+waitMs;
 fs.mkdirSync(path.dirname(target),{recursive:true});
 const owner=selfOwner();
 let lastAlive;
 for(;;){
  signal?.throwIfAborted();
  try{publish(target,owner);break;}
  catch(error){if(error.code!=='EEXIST')throw error;}
  const before=snapshot(target);
  if(before){
   const identified=validPid(before.owner?.pid);
   const recent=lastAlive&&Date.now()<lastAlive.until&&sameSnapshot(lastAlive.stat,before.stat)&&lastAlive.raw.equals(before.raw);
   const stale=identified?!await ownerAlive(before.owner,recent):
    before.stat.size===0n&&Date.now()-Number(before.stat.mtimeMs)>=15000;
   if(stale&&await reclaim(target,before,signal))continue;
   if(identified&&!stale&&!recent)lastAlive={...before,until:Date.now()+750};
  }
  if(Date.now()>=end)throw Error('Terminal write lease busy');
  await wait(10);
 }
 let workError=false;
 try{signal?.throwIfAborted();return await work();}
 catch(error){workError=true;throw error;}
 finally{
  try{release(target,owner);}catch(error){if(!workError)throw error;}
 }
}
