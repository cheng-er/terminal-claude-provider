import {stripVTControlCharacters} from 'node:util';
import {localCommand,localStdout,compactionTitle} from '../../local-command.mjs';
import {SubagentProgress} from '../../subagents.mjs';
import {isTranscriptSummary,userContentText} from '../../pasted-content.mjs';
import {taskNotification,TaskNotifications,notificationState,notificationDisplay} from '../../task-notifications.mjs';

const timeOf=r=>{const t=Date.parse(r.at);return Number.isFinite(t)?t:Infinity;};
const compareRows=(a,b)=>(a.segment??0)-(b.segment??0)||
  Number(!!b.boundary)-Number(!!a.boundary)||timeOf(a)-timeOf(b)||(a.order??0)-(b.order??0);
const isSubagent=n=>n==='Agent'||n==='Task';
const INTERNAL_RE=new RegExp(
  '^<(?:local-command(?:-[\\w-]+)?|command-name|command-message|command-args|system-reminder|' +
  'artifact-content|paseo-system|teammate-message|task-notification|notification|' +
  'bash-[\\w-]+|user-prompt-submit-hook)[\\s>]',
);
const DISPATCH_LABELS=new Map([['run','派出'],['send','续接'],['close','收尾'],['wait','等待']]);

export function tokenize(command){
  const segments=[];let words=[],word='',quote=null,has=false;
  const flush=()=>{if(has){words.push(word);word='';has=false;}};
  for(let i=0;i<command.length;i++){
    const c=command[i],next=command[i+1];
    if(quote){
      if(c===quote){if(quote==="'"&&next==="'"){word+="'";i++;}else quote=null;}
      else if((c==='`'||c==='\\')&&next===quote){word+=next;i++;}
      else word+=c;
      has=true;continue;
    }
    if(c==='"'||c==="'"){quote=c;has=true;}
    else if(c===';'||c==='\n'||((c==='&'||c==='|')&&next===c)){
      flush();if(words.length)segments.push(words);words=[];if(next===c)i++;
    }else if(/\s/.test(c))flush();
    else {word+=c;has=true;}
  }
  flush();if(words.length)segments.push(words);
  return segments;
}

function calls(command,script){
  const vars=new Map(),out=[];
  for(let words of tokenize(String(command??''))){
    if(words.length===1&&/^\$\w+=/.test(words[0])){
      const p=words[0].indexOf('=');vars.set(words[0].slice(0,p),words[0].slice(p+1));continue;
    }
    if(words[0]==='&')words=words.slice(1);
    if(!/(?:^|[/\\])node(?:\.exe)?$/i.test(words[0]??''))continue;
    const ix=words.findIndex((w,i)=>i>0&&String(vars.get(w)??w).replaceAll('\\','/').split('/').at(-1)===script);
    if(ix>=1)out.push(words.slice(ix+1));
  }
  return out;
}

const option=(words,key)=>{const i=words.indexOf('--'+key);return i<0?undefined:words[i+1];};

export function parseDispatch(command){
  const actions=calls(command,'paseo-dispatch.mjs')
    .filter(w=>['run','send','close','wait'].includes(w[0]))
    .map(w=>({
      action:w[0],wait:w.includes('--wait'),title:option(w,'title'),profile:option(w,'profile'),
      session:option(w,'agent-id')??(w[1]&&!w[1].startsWith('--')?w[1]:undefined),
    }));
  return actions.length?{...actions[0],actions}:null;
}

const textOf=c=>typeof c==='string'?c:Array.isArray(c)?c.filter(b=>b.type==='text').map(b=>b.text??'').join('\n'):'';
export const isClearRecord=r=>r.type==='user'&&
  /<command-name>\s*\/clear\s*<\/command-name>/.test(textOf(r.message?.content??r.content));
const tag=(s,n)=>s.match(new RegExp('<'+n+'>([\\s\\S]*?)</'+n+'>'))?.[1]?.trim();
const short=s=>String(s??'未知').slice(0,8);
const json=s=>{try{return JSON.parse(s);}catch{return {};}};

function localOutputRow(command,record,stdout){
  if(!command||command.name==='/compact'||record.isSidechain)return null;
  const clean=text=>stripVTControlCharacters(text).replace(/\r\n?/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'');
  let format,text;
  if(stdout!==null){
    if(/^Compacted \(ctrl\+o/.test(stdout))return null;
    const body=clean(stdout);
    let width=3;
    for(const match of body.matchAll(/`+/g))width=Math.max(width,match[0].length+1);
    const fence='`'.repeat(width);
    format='plain';text=fence+'\n'+body+'\n'+fence;
  }else{
    const content=record.message?.content??record.content;
    if(record.type!=='user'||!record.isMeta||typeof content!=='string')return null;
    text=clean(content);
    if(!/^(?:#{1,6}\s|\|[^\n]+\||\*\*)/.test(text))return null;
    format='markdown';
  }
  return {id:'local-output:'+command.id,kind:'assistant',localOutput:true,commandId:command.id,format,text,at:command.at};
}

export function collectLocalCommandOutputs(records,initialCommand=null){
  const outputs=new Map();
  let current=initialCommand;
  for(const record of records){
    if(record.isSidechain||isTranscriptSummary(record))continue;
    const command=localCommand(record);
    if(command){
      const id=record.uuid??record.id;
      current=id?{...command,id,at:record.timestamp}:null;
      continue;
    }
    if(!current)continue;
    const stdout=localStdout(record),row=localOutputRow(current,record,stdout);
    if(row){
      if(row.format==='markdown'||outputs.get(current.id)?.format!=='markdown')outputs.set(current.id,row);
    }else if(stdout===null&&(
      (record.type==='user'&&!record.isMeta&&
        (!record.origin||record.origin.kind==='human')&&!taskNotification(record)&&
        userContentText(record.message?.content??record.content))||
      (record.type==='attachment'&&record.attachment?.type==='queued_command'&&record.attachment.origin?.kind==='human')
    ))current=null;
  }
  return outputs;
}

export function jsonOutputs(s){
  const out=[];let start=-1,depth=0,quoted=false,escape=false;
  for(let i=0;i<s.length;i++){
    const c=s[i];
    if(start<0){if(c==='{'){start=i;depth=1;}continue;}
    if(quoted){if(escape)escape=false;else if(c==='\\')escape=true;else if(c==='"')quoted=false;}
    else if(c==='"')quoted=true;
    else if(c==='{')depth++;
    else if(c==='}'&&--depth===0){out.push(json(s.slice(start,i+1)));start=-1;}
  }
  return out;
}

export class Normalizer {
  constructor({limit=300}={}){
    Object.assign(this,{
      limit,rows:[],toolRows:new Map(),tools:new Map(),active:new Map(),aliases:new Map(),
      seen:new Set(),journal:[],version:0,order:0,segment:0,last:null,
      subagents:new SubagentProgress(),notifications:new TaskNotifications(),
    });
  }
  #log(entry){
    this.journal.push({v:++this.version,...entry});
    if(this.journal.length>1200)this.journal=this.journal.slice(-1200);
  }
  touch(row){
    const old=this.rows.findIndex(r=>r.id===row.id),prev=this.rows[old];
    row.order=prev?.order??++this.order;row.segment=row.segment??prev?.segment??this.segment;
    if(old<0)this.rows.push(row);else this.rows[old]=row;
    this.rows.sort(compareRows);this.#log({row:structuredClone(row)});
    while(this.rows.length>this.limit)this.#log({removed:this.rows.shift().id});
  }
  delta(since){
    if(!since||since>this.version||since<(this.journal[0]?.v??0)-1){
      return {reset:true,rows:[...this.rows,...this.toolRows.values()].sort(compareRows),removed:[],version:this.version};
    }
    const map=new Map(),removed=new Set();
    for(const c of this.journal){
      if(c.v<=since)continue;
      if(c.removed){removed.add(c.removed);map.delete(c.removed);}
      else{map.set(c.row.id,c.row);removed.delete(c.row.id);}
    }
    return {reset:false,rows:[...map.values()],removed:[...removed],version:this.version};
  }
  touchTool(row){
    const prev=this.toolRows.get(row.id);
    if(isSubagent(row.name)){
      row.taskName??=row.description;
      const phase=row.state==='running'?(row.subagentPhase??'进行中'):
        ({complete:'已完成',failed:'已失败'})[row.state];
      row.description=phase?row.taskName+' · '+phase:row.taskName;
    }
    row.order=prev?.order??++this.order;row.segment??=prev?.segment??this.segment;
    this.toolRows.set(row.id,row);this.#log({row:structuredClone(row)});
    while(this.toolRows.size>this.limit){
      const c=[...this.toolRows.values()].find(r=>!(isSubagent(r.name)&&r.state==='running'));
      if(!c)break;
      this.toolRows.delete(c.id);this.#log({removed:c.id});
    }
  }
  groupState(toolId){
    for(const row of this.rows.filter(r=>r.kind==='group'&&r.toolIds?.includes(toolId))){
      const states=row.toolIds.map(id=>this.tools.get(id)?.runtimeState);
      this.touch({
        ...row,
        runningCount:states.filter(s=>s==='running').length,
        failedCount:states.filter(s=>s==='failed').length,
        unknownCount:states.filter(s=>s==='unknown').length,
      });
    }
  }
  finishTool(toolId,state,at){
    const entry=this.tools.get(toolId),row=this.toolRows.get(entry?.statusId);
    if(!row||(row.state!=='running'&&!(row.state==='unknown'&&(state==='complete'||state==='failed'))))return;
    entry.runtimeState=state;
    this.touchTool({...row,state,endedAt:state==='unknown'?null:at});
    this.groupState(toolId);
  }
  endUnresolved(){
    for(const row of [...this.toolRows.values()])if(row.state==='running')this.finishTool(row.toolId,'unknown',null);
  }
  complete(key,text,at,failed=false){
    const toolKey=this.aliases.get(key)??key,active=this.active.get(toolKey);
    if(active)this.active.delete(toolKey);
    return {
      kind:failed?'failure':'complete',
      text:(active?.title??'后台任务')+'完成'+(active?.session?' '+short(active.session):'')+(text?' · '+text:''),
      at,icon:failed?'CircleX':'Check',
    };
  }
  acceptSubagent(record,meta={}){
    if(record&&isTranscriptSummary(record))return;
    const state=this.subagents.observe(record,meta);if(!state)return;
    const toolId=state.toolUseId??this.aliases.get(state.agentId);
    const entry=this.tools.get(toolId),row=this.toolRows.get(entry?.statusId);
    if(!row||row.segment!==this.segment||!isSubagent(entry.name))return;
    const subagentText=this.subagents.render(state);
    if(subagentText!==row.subagentText||state.phase!==row.subagentPhase)this.touchTool({...row,subagentText,subagentPhase:state.phase});
  }
  notification(record,envelope){
    const n=this.notifications.observe(record,envelope);if(!n)return;
    const alias=this.subagents.agents.get(n.taskId)?.toolUseId,toolId=n.toolUseId??alias;
    const entry=this.tools.get(toolId),parent=isSubagent(entry?.name)&&(!alias||alias===toolId)?this.toolRows.get(entry.statusId):null;
    const state=notificationState(n.status),at=record.timestamp,notificationText=notificationDisplay(n);
    if(parent){
      if(['complete','failed'].includes(parent.state)&&state!==parent.state)return;
      if(state){
        entry.runtimeState=state;this.active.delete(entry.activeKey);
        this.groupState(toolId);
      }
      this.touchTool({...parent,state:state??parent.state,endedAt:state?(parent.endedAt??at):parent.endedAt,notificationText});
    }else{
      this.touchTool({
        id:n.id,kind:'tool',toolId:n.id,name:'task_notification',
        description:n.summary??'后台任务通知',state:state??'running',at,endedAt:state?at:null,notificationText,
      });
    }
  }
  accept(record){
    if(isTranscriptSummary(record))return;
    if(record.isSidechain){this.acceptSubagent(record);return;}
    const queued=record.type==='attachment'&&record.attachment?.type==='queued_command'&&
      record.attachment?.origin?.kind==='human'&&typeof record.attachment.prompt==='string';
    const notification=taskNotification(record);
    if(!['assistant','user','system'].includes(record.type)&&!queued&&!notification)return;
    const rid=record.uuid??record.id??
      (notification?JSON.stringify([record.type,record.operation,record.timestamp,notification.signature]):null);
    if(!rid||this.seen.has('record:'+rid))return;
    this.seen.add('record:'+rid);
    if(this.seen.size>4000)this.seen.delete(this.seen.values().next().value);
    if(notification){this.notification(record,notification);return;}
    const content=record.message?.content??record.content,at=record.timestamp,command=localCommand(record);
    if(command){
      this.local={...command,id:rid,at};this.touch({id:rid,kind:'user',text:command.text,at});
      if(command.name==='/compact'){
        this.touch({id:'compact:'+rid,commandId:rid,kind:'compaction',title:'正在压缩上下文…',status:'in_progress',at});
      }
      return;
    }
    const stdout=localStdout(record);
    const output=localOutputRow(this.local,record,stdout);
    if(output && (output.format==='markdown'||this.local.format!=='markdown')){
      this.local.format=output.format;
      this.touch(output);
    }
    if(stdout!==null||output)return;
    if(queued){
      this.local=null;
      this.last={type:'user',at:Date.parse(at)};
      this.touch({id:rid,kind:'user',text:record.attachment.prompt,queued:true,at});
      return;
    }
    if(record.type==='system'){
      if(record.subtype==='compact_boundary'){
        const manual=record.compactMetadata?.trigger==='manual'&&this.local?.name==='/compact';
        this.touch({
          id:manual?'compact:'+this.local.id:'compact:'+rid,
          commandId:manual?this.local.id:undefined,
          kind:'compaction',title:compactionTitle(record.compactMetadata),status:'completed',at,
        });
      }
      return;
    }
    if(record.type==='assistant'){
      const blocks=Array.isArray(content)?content:typeof content==='string'?[{type:'text',text:content}]:[];
      this.last={type:'assistant',at:Date.parse(at),tool:blocks.some(b=>b.type==='tool_use'),stopReason:record.message?.stop_reason};
      blocks.forEach((b,i)=>{
        const id=rid+':'+i;
        if(b.type==='text'){this.touch({id,kind:'assistant',text:b.text,at});return;}
        if(b.type!=='tool_use')return;
        const input=b.input??{};
        const entry={
          id,toolId:b.id,name:b.name,description:input.description??b.name,
          background:input.run_in_background===true,statusId:'tool:'+b.id,runtimeState:'running',
        };
        const summary=String(input.description??input.command??input.file_path??input.path??input.pattern??b.name)
          .split(/\r?\n/)[0].slice(0,140);
        this.touchTool({
          id:entry.statusId,kind:'tool',toolId:b.id,name:b.name,
          description:summary,state:'running',startedAt:at,endedAt:null,at,
        });
        this.tools.set(b.id,entry);
        while(this.tools.size>1000){
          const c=[...this.tools.values()].find(e=>!(isSubagent(e.name)&&e.runtimeState==='running'));
          if(!c)break;
          this.tools.delete(c.toolId);
        }
        const shell=['Bash','PowerShell'].includes(b.name),dispatch=shell?parseDispatch(input.command):null;
        if(dispatch){
          entry.dispatch=dispatch;
          for(const [j,a] of dispatch.actions.entries()){
            const actionId=id+':'+j;
            this.touch({
              id:actionId,kind:'action',action:a.action,title:a.title,profile:a.profile,session:a.session,at,
              icon:a.action==='run'?'ArrowRight':'CornerDownRight',
              text:DISPATCH_LABELS.get(a.action)+(a.title?' '+a.title:'')+(a.profile?' · '+a.profile:'')+
                (a.session?' · '+short(a.session):''),
            });
            if(['run','send'].includes(a.action)){
              const key=this.aliases.get(a.session)??a.session??b.id;
              (entry.undo??=[]).push({key,previous:this.active.get(key)});
              this.active.set(key,{title:a.title??this.active.get(key)?.title??'子会话',session:a.session,toolId:b.id});
              if(a.session)this.aliases.set(a.session,key);
              entry.activeKey=key;entry.actionRow=actionId;
            }
            if(a.action==='close'&&a.session)(entry.closures??=[]).push(this.aliases.get(a.session)??a.session);
          }
          return;
        }
        if(isSubagent(b.name)){
          this.active.set(b.id,{title:input.description??'子智能体',toolId:b.id});
          entry.activeKey=b.id;
          this.touch({id,kind:'action',text:'派出子智能体 · '+(input.description??input.subagent_type??'未知'),at,icon:'Users'});
          for(const st of this.subagents.agents.values())if(st.toolUseId===b.id)this.acceptSubagent(null,st);
          return;
        }
        const git=shell?tokenize(input.command??'').find(
          w=>/^(?:.*[/\\])?git(?:\.exe)?$/i.test(w[0])&&w.some(t=>['commit','merge','push'].includes(t)),
        ):null;
        if(git){
          this.touch({
            id,kind:'action',
            text:'git '+git.find(t=>['commit','merge','push'].includes(t))+(input.description?' · '+input.description:''),
            at,icon:'GitBranch',
          });
          return;
        }
        if(entry.background){
          this.active.set(b.id,{title:entry.description,toolId:b.id});
          entry.activeKey=b.id;
          this.touch({id,kind:'action',text:'后台任务 · '+entry.description,at,icon:'Clock'});
          return;
        }
        const last=this.rows.at(-1),read=['Read','Grep','Glob'].includes(b.name);
        if(read||shell){
          const row=last?.kind==='group'
            ?{...last,details:[...last.details],toolIds:[...(last.toolIds??[])]}
            :{id,kind:'group',reads:0,commands:0,details:[],toolIds:[],at,icon:'Search'};
          if(read)row.reads++;else row.commands++;
          row.toolIds.push(b.id);
          row.runningCount=row.toolIds.filter(tid=>this.tools.get(tid)?.runtimeState==='running').length;
          row.details.push(entry.description);
          row.text=[row.reads?'读了 '+row.reads+' 个文件':null,row.commands?'跑了 '+row.commands+' 条命令':null]
            .filter(Boolean).join('、');
          row.at=at;
          this.touch(row);
          return;
        }
        this.touch({id,kind:'action',text:b.name+(input.description?' · '+input.description:''),at,icon:'Wrench'});
      });
      return;
    }
    const blocks=Array.isArray(content)?content:[];
    if(blocks.some(b=>b.type==='tool_result')){
      this.last={type:'user',at:Date.parse(at),tool:true};
      const results=blocks.filter(b=>b.type==='tool_result');
      results.forEach((b,i)=>{
        const entry=this.tools.get(b.tool_use_id),agent=isSubagent(entry?.name);
        const meta=agent&&results.length>1?{}:record.toolUseResult??{};
        const outputs=jsonOutputs(textOf(b.content)),parsed=outputs.at(-1)??{};
        const taskId=entry?.dispatch
          ?outputs.find(o=>typeof o.agentId==='string')?.agentId
          :meta.taskId??meta.agentId??parsed.taskId??parsed.agentId;
        const end=agent?notificationState(meta.status):null;
        const launched=agent&&!end&&(entry.background||meta.isAsync===true||typeof meta.status==='string');
        if(!launched||b.is_error)this.finishTool(b.tool_use_id,b.is_error?'failed':end??'complete',at);
        if(isSubagent(entry?.name)&&meta.agentId){
          this.aliases.set(meta.agentId,b.tool_use_id);
          this.acceptSubagent(null,{agentId:meta.agentId,toolUseId:b.tool_use_id});
        }
        if(entry?.activeKey&&taskId&&!b.is_error){
          const oldKey=entry.activeKey,a=this.active.get(oldKey);
          if(a){
            a.session=taskId;
            const key=entry.dispatch?taskId:oldKey;
            if(key!==oldKey){this.active.delete(oldKey);this.active.set(key,a);entry.activeKey=key;}
            this.aliases.set(taskId,key);
            if(entry.actionRow){
              const row=this.rows.find(r=>r.id===entry.actionRow);
              if(row)this.touch({...row,session:taskId,text:row.text+' · '+short(taskId)});
            }
          }
        }
        if(b.is_error||end==='failed'){
          if(entry?.undo){
            for(const u of [...entry.undo].reverse())u.previous?this.active.set(u.key,u.previous):this.active.delete(u.key);
          }else if(entry?.activeKey)this.active.delete(entry.activeKey);
          this.touch({id:rid+':error:'+i,kind:'failure',text:'工具调用失败 · '+(entry?.description??'未知工具'),at,icon:'CircleX'});
        }else{
          for(const key of entry?.closures??[])this.active.delete(key);
          if(entry?.dispatch){
            for(const output of outputs){
              const ended=output.code===0&&(output.phase==='completed'||output.status==='idle'||output.status==='completed');
              if(ended&&entry.dispatch.actions.some(a=>a.action==='wait'||a.wait)){
                const agentId=output.agentId??taskId??entry.dispatch.session;
                const key=this.aliases.get(agentId)??agentId;
                if(agentId){
                  this.active.delete(key);
                  this.touch({id:rid+':round:'+i,kind:'complete',text:'本轮已结束（未收尾） · '+short(agentId),at,icon:'Check'});
                }
              }
            }
          }
          if(entry?.activeKey&&(!entry.background||end)&&!entry.dispatch&&!launched){
            this.touch({id:rid+':done:'+i,...this.complete(entry.activeKey,'',at)});
          }
        }
      });
      return;
    }
    if(Object.hasOwn(record,'origin')&&record.origin?.kind!=='human')return;
    const text=userContentText(content);
    if(!record.isMeta&&text.trimStart().startsWith('<bash-input>')){
      const cmd=tag(text,'bash-input');
      if(cmd){this.last={type:'user',at:Date.parse(at)};this.touch({id:rid,kind:'user',text:'! '+cmd,at});}
      return;
    }
    if(isClearRecord(record)){
      const b=this.rows.findLast(x=>x.segment===this.segment&&x.kind==='divider'&&x.boundary);
      if(b)this.touch({...b,text:'会话已清空'});
      else this.touch({id:rid,kind:'divider',text:'会话已清空',at,boundary:!this.rows.some(r=>r.segment===this.segment)});
      return;
    }
    if(record.isMeta||!text||INTERNAL_RE.test(text.trimStart())||
       /^\[Request interrupted/.test(text.trimStart()))return;
    this.last={type:'user',at:Date.parse(at)};this.local=null;
    this.touch({id:rid,kind:'user',text,at});
  }
}

export function inferredStatus(last,now=Date.now()){
  if(!last||!Number.isFinite(last.at)||now-last.at>120000||now<last.at)return '未知';
  if(last.type==='user'||last.tool)return '工作中';
  if(last.type==='assistant'&&last.stopReason==='end_turn')return '做完了';
  return '未知';
}
