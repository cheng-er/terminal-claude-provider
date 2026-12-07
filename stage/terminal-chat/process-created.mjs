import {confirmOwnerProcessAlive,processPresence,validPid} from './server/coordinator-handoff.mjs';
export {cachedProcessCreated,confirmOwnerProcessAlive,confirmOwnerProcessAliveSync,createProcessIdentity,ownerProcessAlive,
 peekProcessCreated,processCreated,processPresence,systemPowerShell} from './server/coordinator-handoff.mjs';

export async function foregroundWorkAlive(row,mtimeMs,log){
 if(row?.v!==1||row.state!=='foreground'||!validPid(row.pid))return null;
 if(row.processCreated===undefined){
  const status=processPresence(row.pid);
  return status===null||status&&Date.now()-mtimeMs<15000;
 }
 if(typeof row.processCreated!=='string'||!/^\d+$/.test(row.processCreated))return null;
 return confirmOwnerProcessAlive(row,log);
}
