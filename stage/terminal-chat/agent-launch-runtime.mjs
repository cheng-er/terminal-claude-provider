import fs from 'node:fs/promises';
import path from 'node:path';
const keys=['PASEO_AGENT_ID','PASEO_WORKSPACE_ID','PASEO_AGENT_CWD','PASEO_HOME','PASEO_HOST'];
export function sessionIdentityEnvironment(env){
 return Object.fromEntries(keys.filter(key=>typeof env[key]==='string').map(key=>[key,env[key]]));
}
export async function runtimeForBinding(directory,runtime,binding){
 const file=path.join(directory,'intents',binding.acpSessionId+'.json');
 const intent=JSON.parse(await fs.readFile(file,'utf8'));
 const env=intent.daemonEnv;
 if(!env||env.PASEO_AGENT_ID!==binding.agentId||env.PASEO_WORKSPACE_ID!==binding.workspaceId||env.PASEO_AGENT_CWD!==binding.cwd)throw Error('Missing or conflicting per-agent daemon environment');
 return {...runtime,daemonEnv:{...env}};
}
