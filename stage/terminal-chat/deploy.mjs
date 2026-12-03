import {options,planDeploy,applyDeploy,showPlan} from './deployment.mjs';
const o=options(process.argv.slice(2)),plan=planDeploy(o);console.log(JSON.stringify(showPlan('deploy',plan),null,2));
if(o.apply){applyDeploy(o,plan);console.log('Applied; exact-byte backups are in '+o.state);if(o.reload){const {DaemonClient}=await import('./sdk.mjs');const client=new DaemonClient({url:o.url,clientId:'terminal-chat-deploy',clientType:'cli',reconnect:{enabled:false}});try{await client.connect();console.log(JSON.stringify(await client.reloadDaemonConfig()));}finally{await client.close();}}}
