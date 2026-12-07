import http from 'node:http';import fs from 'node:fs/promises';import path from 'node:path';
import {appendStream} from './streaming.mjs';
import {currentManagedRun} from './managed-run.mjs';
import {HookInteractions} from './hook-interactions.mjs';
const RESERVED_RE=/^\/(?:native-mcp|native-cli)(?:\/|$)/;
const RESERVED_CI_RE=/^\/(?:native-mcp|native-cli)(?:\/|$)/i;
function classifyHookRequestTarget(target){
 if(typeof target!=='string'||!target||/[\\#\x00-\x1f\x7f]/.test(target))return 'invalid';
 const query=target.indexOf('?'),reqPath=query<0?target:target.slice(0,query);
 if(!reqPath.startsWith('/')||reqPath.startsWith('//')||!/^[\x21-\x7e]+$/.test(reqPath)||reqPath.includes('%')||reqPath.slice(1).includes('//')||reqPath.split('/').some(s=>s==='.'||s==='..'))return 'invalid';
 return RESERVED_CI_RE.test(reqPath)?(RESERVED_RE.test(reqPath)?'reserved':'invalid'):'allowed';
}
// Reject without reading the body or Authorization. Connection: close lets a
// still-streaming client receive the answer; resuming discards bounded input
// instead of buffering it and never waits for EOF before rejecting.
function rejectHttp(req,res,status){
 if(res.destroyed)return;
 if(res.headersSent){res.destroy();return;}
 res.writeHead(status,{'Content-Length':'0','Connection':'close','Cache-Control':'no-store'}).end();
 req.on?.('error',()=>{});
 req.resume?.();
}
export function createHookHandler({directory,log=()=>{},interactions=new HookInteractions({directory,log}),handleRequest}){
 return async(req,res)=>{
  const receivedAt=Date.now();
  try{
   const target=classifyHookRequestTarget(req.url);
   if(target==='invalid'){rejectHttp(req,res,400);return;}
   if(target==='reserved'){rejectHttp(req,res,404);return;}
   if(handleRequest&&await handleRequest(req,res))return;
   if(req.method!=='POST'||!/^\/terminal-chat\/(MessageDisplay|Stop|StopFailure|PermissionRequest|PreToolUse)$/.test(req.url)){res.writeHead(404).end();return;}
   let body='';for await(const b of req){body+=b;if(Buffer.byteLength(body)>1048576){res.writeHead(413).end();return;}}
   const event=JSON.parse(body);if(!['MessageDisplay','Stop','StopFailure','PermissionRequest','PreToolUse'].includes(event.hook_event_name)||req.url!==('/terminal-chat/'+event.hook_event_name)||typeof event.session_id!=='string'){res.writeHead(400).end();return;}
   if(event.hook_event_name==='MessageDisplay'&&(!Number.isInteger(event.index)||event.index<0||typeof event.delta!=='string'||typeof event.final!=='boolean'||typeof event.message_id!=='string'||typeof event.turn_id!=='string')){res.writeHead(400).end();return;}
   const header=req.headers['x-paseo-terminal-id'];
   // A global hook also fires for Claude sessions that are not in a Paseo
   // terminal. Without our header there is nothing to record: answer empty 200
   // without scanning the registry directory.
   if(typeof header!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(header)){res.writeHead(200,{'Content-Length':'0'}).end();return;}
   const terminalId=header,reg=JSON.parse(await fs.readFile(path.join(directory,terminalId+'.json'),'utf8'));
   if(reg.sessionId!==event.session_id||reg.terminalId!==terminalId||reg.ended||!currentManagedRun(directory,reg)||!/^[a-zA-Z0-9_-]{1,128}$/.test(terminalId)){res.writeHead(409).end();return;}
   if(event.hook_event_name==='PermissionRequest'||event.hook_event_name==='PreToolUse'){
    if(event.hook_event_name==='PreToolUse'&&event.tool_name!=='AskUserQuestion'){res.writeHead(200,{'Content-Length':'0'}).end();return;}
    await interactions.handle(req,res,event,reg,receivedAt);return;
   }
   const row={receivedAt:Date.now(),terminalId,runId:reg.runId,hook_event_name:event.hook_event_name,session_id:event.session_id,turn_id:event.turn_id,message_id:event.message_id,index:event.index,final:event.final,delta:event.delta,agent_id:typeof event.agent_id==='string'?event.agent_id:undefined,agent_type:typeof event.agent_type==='string'?event.agent_type:undefined,error:typeof event.error==='string'?event.error:undefined};
   await appendStream(directory,terminalId,reg.runId,row);
   res.writeHead(200,{'Content-Length':'0'}).end();
  }catch(e){if(!res.headersSent)res.writeHead(e.code==='ENOENT'?404:500).end();log('http-hook-error',{code:e.code??'INVALID_INPUT'});}
 };
}
export async function startHookServer({directory,port,log=()=>{},handleRequest}){
 if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid hook port');
 await fs.mkdir(path.join(directory,'streams'),{recursive:true});
 const interactions=new HookInteractions({directory,log,recover:false}),server=http.createServer(createHookHandler({directory,log,interactions,handleRequest}));
 try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});interactions.activate();}catch(e){interactions.close();if(server.listening)server.close();throw e;}
 return {server,close:()=>{interactions.close();return new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}};
}
