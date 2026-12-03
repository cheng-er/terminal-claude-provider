import {options,planRollback,atomic,showPlan,hash} from './deployment.mjs';
import fs from 'node:fs';
import {readCoordinatorLease} from './coordinator-lease.mjs';
const o=options(process.argv.slice(2)),plan=planRollback(o);console.log(JSON.stringify(showPlan('rollback',plan),null,2));
if(o.apply){
 for(const change of plan.changes){const current=fs.existsSync(change.file)?fs.readFileSync(change.file):null;if((current===null)!==(change.before===null)||(current&&hash(current)!==hash(change.before)))throw Error('Concurrent configuration edit: '+change.file);}
 for(const change of plan.changes)atomic(change.file,change.after);
 atomic(o.state,Buffer.from(JSON.stringify({...plan.manifest,status:'rolledBack',rolledBackAt:new Date().toISOString()},null,2)+'\n'));
 const lease=await readCoordinatorLease(o.registry);if(lease)atomic(o.registry+'/stop-request.json',Buffer.from(JSON.stringify({token:lease.token})));
 console.log('Rolled back own entries; backups retained; requested graceful stop of the owned coordinator.');
}
