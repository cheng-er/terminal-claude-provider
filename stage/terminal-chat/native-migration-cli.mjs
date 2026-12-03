import {preflight} from './native-migration.mjs';
import {exportSnapshot} from './native-migration-export.mjs';

const allowed=new Set(['sourceRegistry','candidate','version','config','expectedSourceHash','expectedCandidateHash','snapshotRoot','snapshotManifest','expectedSnapshotHash']);
try{
 const args=process.argv.slice(2),options={};
 for(let i=0;i<args.length;i+=2){const key=args[i].slice(2);if(!args[i].startsWith('--')||!allowed.has(key)||!args[i+1]||args[i+1].startsWith('--')||Object.hasOwn(options,key))throw Error('Unknown, repeated, or missing argument');options[key]=args[i+1];}
 if(options.snapshotRoot&&(options.sourceRegistry||options.expectedSourceHash)||!options.snapshotRoot&&(options.snapshotManifest||options.expectedSnapshotHash))throw Error('Snapshot and normalized inventory modes are mutually exclusive');
 const plan=options.snapshotRoot?exportSnapshot(options):preflight(options);process.stdout.write(JSON.stringify(plan,null,2)+'\n');process.exitCode=2;
}catch(error){process.stderr.write(JSON.stringify({kind:'input-error',message:error.message})+'\n');process.exitCode=1;}
