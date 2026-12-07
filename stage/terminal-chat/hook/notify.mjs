// Independent of the HTTP owner: Notification still works after its crash.
import fs from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {isRegistryDirectory,atomicJson} from '../registration.mjs';
import {pendingInteraction} from '../interactions.mjs';
export const fallbackNotice='Claude 正在等你审批。请先到终端处理；如果看不到终端，请输入 /restart-terminal 重开后再试。';
export async function notifyPermission(input,{directory,terminalId,managedRun,managedAgent}){
 if(!isRegistryDirectory(directory)||!/^[a-zA-Z0-9_-]{1,128}$/.test(terminalId??''))return false;
 if(input?.hook_event_name!=='Notification'||input.notification_type!=='permission_prompt')return false;
 const reg=JSON.parse(fs.readFileSync(path.join(directory,terminalId+'.json'),'utf8'));
 if(reg.ended||!reg.managedAgentId||reg.terminalVisible===true||!/^[a-zA-Z0-9_-]{1,128}$/.test(reg.runId))return false;
 if(managedRun&&managedRun!==reg.runId||managedAgent&&managedAgent!==reg.managedAgentId)return false;
 // A binding/session mismatch is itself one cause of HTTP 409. A private
 // launch's exact agent+run identity still permits a warning, never a decision.
 if(reg.sessionId!==input.session_id&&!(managedRun===reg.runId&&managedAgent===reg.managedAgentId))return false;
 if(pendingInteraction(directory,reg.runId))return false;
 const id=randomUUID();await atomicJson(path.join(directory,'notifications',reg.runId,id+'.json'),{id,sessionId:reg.sessionId,notificationSessionId:input.session_id,terminalId,runId:reg.runId,text:fallbackNotice});return true;
}
if(process.argv[1]&&path.resolve(process.argv[1])===import.meta.filename){
 try{const i=process.argv.indexOf('--runtime');if(i<0)throw Error('--runtime required');const runtime=JSON.parse(fs.readFileSync(process.argv[i+1],'utf8'));let body='';for await(const chunk of process.stdin){body+=chunk;if(Buffer.byteLength(body)>1048576)throw Error('Notification exceeds 1 MiB');}await notifyPermission(JSON.parse(body),{directory:runtime.registry,terminalId:process.env.PASEO_TERMINAL_ID,managedRun:process.env.TERMINAL_CHAT_MANAGED_RUN,managedAgent:process.env.TERMINAL_CHAT_MANAGED_AGENT});}catch(e){console.error('terminal-chat notification:',e.message);process.exitCode=1;}
}
