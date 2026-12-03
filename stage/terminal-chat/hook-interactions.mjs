import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {noticeUpdate} from './server/notice-transformer.mjs';
import {atomicJson} from './registration.mjs';
import {interactionDir,recoverInteractions} from './interactions.mjs';
import {currentManagedRun} from './managed-run.mjs';
import {processCreated} from './process-created.mjs';
import {createPermissionRequest as makePermissionRequest} from './permission.mjs';
import {createQuestionRequest as makeQuestionRequest} from './question.mjs';

export const TERMINAL_NOTICE='已请 Claude 在正文中重新提问，请在对话输入框中继续回复。';
export const QUESTION_DENY_REASON='这个界面不支持自由填写或无法显示的提问格式。请改为在回复正文里写出问题和选项，用户会在下一条消息里回答。';

export function denyHook(event,reason){
  return {
    hookSpecificOutput:event==='PermissionRequest'
      ?{hookEventName:event,decision:{behavior:'deny',message:reason}}
      :{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason},
  };
}

const IDENTITY_KEYS=['sessionId','claudeSessionId','terminalId','runEpoch'];
const TOOL_KINDS=new Map([['Bash','execute'],['PowerShell','execute'],['Read','read'],['Write','edit'],['Edit','edit']]);
const RULE_DESTINATIONS=new Map([
  ['session','仅本次会话'],
  ['localSettings','本项目，仅本机（.claude/settings.local.json）'],
  ['projectSettings','本项目，随项目共享（.claude/settings.json）'],
  ['userSettings','所有项目，写入全局配置 ~/.claude/settings.json'],
]);
const RULE_ACTIONS=new Map([['addRules','添加'],['replaceRules','替换'],['removeRules','移除']]);
const RULE_BEHAVIORS=new Map([['allow','允许'],['deny','拒绝'],['ask','询问']]);
const sameIdentity=(a,b)=>a&&b&&IDENTITY_KEYS.every(key=>a[key]===b[key]);
const selectedOption=response=>response?.outcome?.outcome==='selected'?response.outcome.optionId:undefined;
const chooserCancelled=response=>response?.outcome?.outcome==='cancelled';
const textContent=text=>({type:'content',content:{type:'text',text}});
const isPermissionUpdate=s=>s&&typeof s==='object'&&!Array.isArray(s)&&
  ['addRules','replaceRules','removeRules'].includes(s.type)&&Array.isArray(s.rules)&&
  typeof s.behavior==='string'&&typeof s.destination==='string';

export class Interaction{
  #state='pending';
  #resolve;
  #timer;
  #completion;
  #deps;
  #context;
  #abort=new AbortController();

  constructor({hook,context,hookTimeoutSeconds,receivedAt,managed=false},deps,namespace){
    if(typeof deps?.getContext!=='function')throw new TypeError('getContext is required');
    if(!context||IDENTITY_KEYS.some(key=>context[key]===undefined||context[key]===null)||
       IDENTITY_KEYS.slice(0,3).some(key=>typeof context[key]!=='string'||!context[key])||
       !['string','number'].includes(typeof context.runEpoch)||
       (typeof context.runEpoch==='number'&&!Number.isSafeInteger(context.runEpoch))){
      throw new TypeError('Complete terminal/session/run binding is required');
    }
    if(hook?.session_id!==context.claudeSessionId)throw new TypeError('Hook session does not match binding');
    if(!Number.isFinite(hookTimeoutSeconds)||hookTimeoutSeconds<=5||hookTimeoutSeconds*1000>2147483647){
      throw new RangeError('hookTimeoutSeconds must be > 5 and fit a timer');
    }
    this.#deps={now:Date.now,setTimer:setTimeout,clearTimer:clearTimeout,...deps};
    this.#context=Object.freeze({...context});
    this.managed=managed;
    this.hookEvent=hook.hook_event_name;
    const start=receivedAt??this.#deps.now();
    if(!Number.isFinite(start)||start>this.#deps.now()){
      throw new RangeError('receivedAt must be a finite arrival timestamp, not in the future');
    }
    this.deadline=start+(hookTimeoutSeconds-5)*1000;
    this.requestId=`${namespace}:${randomUUID()}`;
    this.toolCallId=typeof hook.tool_use_id==='string'&&hook.tool_use_id?hook.tool_use_id:this.requestId;
    this.result=new Promise(resolve=>{this.#resolve=resolve;});
    if(this.refresh()){
      this.#timer=this.#deps.setTimer(()=>this.refresh(),Math.max(0,this.deadline-this.#deps.now()));
    }
  }

  get state(){return this.#state;}
  get signal(){return this.#abort.signal;}
  get context(){return this.#context;}

  refresh(){
    if(this.#state!=='pending')return false;
    const live=this.#deps.getContext();
    if(!sameIdentity(live,this.#context)||live.active===false){this.cancel('binding_changed');return false;}
    if(this.#deps.now()>=this.deadline){
      this.settle(
        'expired',this.managed?denyHook(this.hookEvent,'用户没有在期限内回应'):'',
        'deadline',this.managed?'已过期，已拒绝；可以让 Claude 重试':'已过期，请到终端处理',
      );
      return false;
    }
    return true;
  }

  accepts(identity){return this.refresh()&&sameIdentity(identity,this.#context);}

  settle(state,body,reason,statusText,error,detail){
    if(this.#state!=='pending')return false;
    this.#state=state;
    if(this.#timer!==undefined)this.#deps.clearTimer(this.#timer);
    const update={
      sessionUpdate:'tool_call_update',toolCallId:this.toolCallId,title:statusText,kind:'other',status:'completed',
      content:[textContent(statusText+(detail?'\n'+detail:''))],
    };
    const notice=reason==='unsupported_question'
      ?noticeUpdate('warning',TERMINAL_NOTICE,undefined,'notice:'+this.requestId)
      :undefined;
    this.#completion=Object.freeze({
      requestId:this.requestId,state,reason,body,statusText,update,
      ...(notice?{notice}:{}),...(error?{error}:{}),
    });
    this.#resolve(this.#completion);
    this.#abort.abort(reason);
    return true;
  }

  cancel(reason='cancelled',error){
    return this.settle(
      'cancelled',this.managed?denyHook(this.hookEvent,'审批或提问已取消，请重试'):'',
      reason,this.managed?'已取消，已拒绝；可以让 Claude 重试':'已取消，请到终端处理',error,
    );
  }
  terminalHandled(){return this.settle('cancelled','','terminal_handled',this.managed?'已取消':'已在终端处理');}
  handoff(){return this.settle('cancelled',denyHook('PreToolUse',QUESTION_DENY_REASON),'unsupported_question',TERMINAL_NOTICE);}
}

class PermissionRequest extends Interaction{
  #params;
  #suggestions;
  #rulesText;

  constructor(options,deps){
    super(options,deps,'permission-display');
    const {hook}=options;
    this.#suggestions=Array.isArray(hook.permission_suggestions)
      ?structuredClone(hook.permission_suggestions.filter(isPermissionUpdate)):[];
    let ruleCount=0,emptyUpdates=0;
    const rules=this.#suggestions.flatMap(s=>{
      const scope=RULE_DESTINATIONS.get(s.destination)??`未知存储位置（${s.destination}）`;
      const action=RULE_ACTIONS.get(s.type),behavior=RULE_BEHAVIORS.get(s.behavior)??s.behavior;
      if(!s.rules.length){
        emptyUpdates++;
        return [`${action}${behavior}规则：（空规则列表） → ${scope}`];
      }
      return s.rules.map(rule=>{
        const name=rule&&typeof rule.toolName==='string'
          ?rule.toolName+(typeof rule.ruleContent==='string'?`(${rule.ruleContent})`:'')
          :JSON.stringify(rule);
        return `${++ruleCount}. ${action}${behavior}规则：${name} → ${scope}`;
      });
    });
    this.#rulesText=rules.join('\n');
    const title=typeof hook.tool_input.description==='string'?hook.tool_input.description:hook.tool_name;
    const original=hook.tool_name==='ExitPlanMode'&&typeof hook.tool_input.plan==='string'
      ?hook.tool_input.plan:JSON.stringify(hook.tool_input,null,2);
    const preview=this.#suggestions.length&&typeof hook.tool_input.command==='string'
      ?`$ ${hook.tool_input.command}\n\n${original}`:original;
    const kind=this.#suggestions.length?'other'
      :hook.tool_name==='ExitPlanMode'?'switch_mode':TOOL_KINDS.get(hook.tool_name)??'other';
    this.#params={
      sessionId:this.context.sessionId,
      toolCall:{
        toolCallId:this.toolCallId,title,kind,status:'pending',
        rawInput:structuredClone(hook.tool_input),content:[textContent(preview)],
      },
      options:[
        {optionId:'allow_once',name:'允许这一次',kind:'allow_once'},
        {optionId:'reject_once',name:'拒绝',kind:'reject_once'},
      ],
    };
    if(this.#suggestions.length){
      const actions=[...new Set(this.#suggestions.map(s=>RULE_ACTIONS.get(s.type)+(RULE_BEHAVIORS.get(s.behavior)??s.behavior)))];
      const scopes=[...new Set(this.#suggestions.map(s=>RULE_DESTINATIONS.get(s.destination)??`未知存储位置（${s.destination}）`))];
      const summary=[ruleCount&&`${ruleCount} 条规则`,emptyUpdates&&`${emptyUpdates} 项空列表操作`].filter(Boolean).join('、');
      this.#params.toolCall.title=`${hook.tool_name} · ${actions.join('、')}规则 · ${scopes.join('、')} · ${summary}${title===hook.tool_name?'':' · '+title}`;
      this.#params.toolCall.content.push(textContent(`总是允许将${emptyUpdates?'应用':'保存'}以下 ${summary}：\n${this.#rulesText}`));
      this.#params.options.splice(1,0,{
        optionId:'allow_always',name:`总是允许（见上方 ${summary}）`,kind:'allow_always',
      });
    }
  }

  get params(){return structuredClone(this.#params);}

  answer(response,identity){
    if(!this.accepts(identity))return false;
    if(chooserCancelled(response))return this.cancel('chooser_cancelled');
    const id=selectedOption(response);
    if(!['allow_once','reject_once',...(this.#suggestions.length?['allow_always']:[])].includes(id))return false;
    const behavior=id==='reject_once'?'deny':'allow';
    const decision={behavior,...(id==='allow_always'?{updatedPermissions:structuredClone(this.#suggestions)}:{})};
    const status=id==='allow_always'?'已按 Claude 建议允许并保存权限':behavior==='allow'?'已允许这一次':'已拒绝';
    return this.settle(
      'answered',{hookSpecificOutput:{hookEventName:'PermissionRequest',decision}},
      'user_answer',status,undefined,id==='allow_always'?this.#rulesText:undefined,
    );
  }
}

function needsFreeText(option){
  const label=option.label,text=label+' '+(option.description??'');
  if(!/\bother\b|\bcustom\b|\bsomething else\b|其他|自定义/i.test(label))return false;
  const neg=/(?:无需|不用|不必|不需要)(?:额外|另外|再)?(?:填写|输入|说明|自己写)|\bno need to (?:specify|fill(?: in)?|enter|type|write|explain)\b/gi;
  return /\bspecify\b|\bfill\b|\benter\b|\btype\b|\bwrite\b|填写|输入|说明|自己写/i.test(text.replace(neg,''));
}

const isSupportedQuestions=questions=>Array.isArray(questions)&&questions.length>0&&
  new Set(questions.map(q=>q?.question)).size===questions.length&&questions.every(q=>
    q&&typeof q.question==='string'&&q.question.trim()&&
    (q.multiSelect===undefined||typeof q.multiSelect==='boolean')&&
    !q.allowFreeText&&!q.freeText&&!q.allowOther&&!q.allowCustomAnswer&&!['text','freeform'].includes(q.type)&&
    Array.isArray(q.options)&&q.options.length>=2&&q.options.every(o=>o&&typeof o.label==='string'&&o.label.trim())&&
    new Set(q.options.map(o=>o.label)).size===q.options.length&&
    q.options.every(o=>!o.allowFreeText&&!o.freeText&&!['text','freeform'].includes(o.type)&&!needsFreeText(o)));

class QuestionRequest extends Interaction{
  #input;
  #index=0;
  #revision=0;
  #selected=new Set();
  #answers=Object.create(null);

  constructor(options,deps){
    super(options,deps,'question-display');
    this.#input=structuredClone(options.hook.tool_input??{});
    if(!isSupportedQuestions(this.#input.questions))this.handoff();
  }

  get questionIndex(){return this.#revision;}

  get params(){
    const q=this.#input.questions?.[this.#index];
    if(!q||this.state!=='pending')return null;
    const picked=q.options.filter((_,i)=>this.#selected.has(i)).map(o=>o.label).join('、')||'无';
    const title=`第 ${this.#index+1} 题 / 共 ${this.#input.questions.length} 题 · ${q.question}\n已选：${picked}${q.multiSelect?'':' · 选择后提交本题'}`;
    const choices=q.options.map((o,i)=>({
      optionId:`${this.requestId}:${this.#revision}:${i}`,
      name:(q.multiSelect?(this.#selected.has(i)?'取消 ':'选 '):'')+o.label,
      kind:'allow_once',
    }));
    if(q.multiSelect&&this.#selected.size){
      choices.push({optionId:`${this.requestId}:${this.#revision}:submit`,name:'提交本题',kind:'allow_once'});
    }
    const descriptions=q.options.filter(o=>o.description).map(o=>`· ${o.label}：${o.description}`).join('\n');
    const detail=descriptions||(q.multiSelect?'选择所需选项后提交。':'请选择下方选项。');
    return {
      sessionId:this.context.sessionId,
      toolCall:{
        toolCallId:this.toolCallId,title,kind:'other',status:'pending',
        rawInput:structuredClone(q),content:[textContent(detail)],
      },
      options:choices,
    };
  }

  answer(response,identity,questionIndex){
    if(!this.accepts(identity)||questionIndex!==this.#revision)return false;
    if(chooserCancelled(response))return this.cancel('chooser_cancelled');
    const selected=this.params.options.findIndex(o=>o.optionId===selectedOption(response));
    if(selected<0)return false;
    const q=this.#input.questions[this.#index];
    if(q.multiSelect){
      if(this.params.options[selected].optionId.endsWith(':submit')){
        if(!this.#selected.size)return false;
        this.#answers[q.question]=q.options.filter((_,i)=>this.#selected.has(i)).map(o=>o.label).join(', ');
      }else{
        if(this.#selected.has(selected))this.#selected.delete(selected);else this.#selected.add(selected);
        this.#revision++;
        return true;
      }
    }else this.#answers[q.question]=q.options[selected].label;
    this.#index++;
    this.#revision++;
    this.#selected.clear();
    if(this.#index===this.#input.questions.length){
      this.settle('answered',{
        hookSpecificOutput:{
          hookEventName:'PreToolUse',permissionDecision:'allow',
          updatedInput:{...this.#input,answers:{...this.#answers}},
        },
      },'user_answer','已回答');
    }
    return true;
  }
}

export function createPermissionRequest(options,deps){
  const {hook}=options;
  if(hook?.hook_event_name!=='PermissionRequest'||typeof hook.tool_name!=='string'||!hook.tool_name||
     !hook.tool_input||typeof hook.tool_input!=='object'||Array.isArray(hook.tool_input)){
    throw new TypeError('Expected PermissionRequest hook JSON');
  }
  return new PermissionRequest(options,deps);
}

export function createQuestionRequest(options,deps){
  if(options.hook?.hook_event_name!=='PreToolUse'||options.hook.tool_name!=='AskUserQuestion'){
    throw new TypeError('Expected PreToolUse AskUserQuestion hook');
  }
  return new QuestionRequest(options,deps);
}

export class HookInteractions{
  constructor({directory,log=()=>{},hookTimeoutSeconds=1800,now=Date.now,pollMs=50,recover=true}){
    Object.assign(this,{directory,log,hookTimeoutSeconds,now,pollMs});
    this.active=new Set();
    this.owner={pid:process.pid,token:randomUUID(),startedAt:Date.now(),processCreated:null};
    this.ready=processCreated(process.pid,log).then(created=>{this.owner.processCreated=created;});
    const dir=path.join(directory,'interaction-owners');
    fsSync.mkdirSync(dir,{recursive:true});
    this.ownerFile=path.join(dir,this.owner.token+'.json');
    fsSync.writeFileSync(this.ownerFile,JSON.stringify(this.owner));
    if(recover)this.activate();
    this.heartbeat=setInterval(()=>{
      try{const at=new Date();fsSync.utimesSync(this.ownerFile,at,at);}
      catch(e){this.log('interaction-owner-heartbeat-error',{code:e.code});}
    },1000);
    this.heartbeat.unref();
  }

  activate(){recoverInteractions(this.directory,this.owner.token);}

  async handle(req,res,event,reg,receivedAt){
    const disconnected=Promise.withResolvers();
    let controller,timer,closed=false,pendingWrite;
    const abort=()=>{if(res.writableFinished)return;closed=true;disconnected.resolve();controller?.terminalHandled();};
    const requestClosed=()=>{if(!req?.complete||req?.aborted)abort();};
    req?.on?.('close',requestClosed);
    req?.socket?.on?.('close',abort);
    res.on('close',abort);
    const checkClosed=()=>{
      if(res.destroyed||req?.socket?.destroyed||req?.aborted||req?.destroyed&&!req?.complete)abort();
      return closed;
    };
    try{
      if(checkClosed())return;
      await Promise.race([this.ready,disconnected.promise]);
      if(checkClosed())return;
      const managed=!!reg.managedAgentId&&reg.terminalVisible!==true;
      const context={
        sessionId:reg.managedSessionId??reg.acpSessionId,claudeSessionId:reg.sessionId,
        terminalId:reg.terminalId,runEpoch:reg.runId,
      };
      if(!context.sessionId){
        const bindings=await Promise.race([fs.readFile(path.join(this.directory,'bindings.json'),'utf8'),disconnected.promise]);
        if(checkClosed())return;
        context.sessionId=JSON.parse(bindings).bindings?.[reg.terminalId]?.acpSessionId;
      }
      if(!context.sessionId)throw Error('ACP session binding is not ready');
      const id=randomUUID(),dir=interactionDir(this.directory,reg.runId);
      const file=path.join(dir,id+'.json'),answerFile=path.join(dir,id+'.answer');
      const ownsRow=row=>row.id===id&&row.owner?.token===this.owner.token&&sameIdentity(row.context,context);
      let live=context,lastIndex=-1,lastParams=null,checking=false,published=false,invalidated=false;
      const factory=event.hook_event_name==='PreToolUse'?makeQuestionRequest:makePermissionRequest;
      controller=factory(
        {hook:event,context,managed,hookTimeoutSeconds:this.hookTimeoutSeconds,receivedAt},
        {now:this.now,getContext:()=>live},
      );
      this.active.add(controller);
      const settled=controller.result.then(completion=>{clearInterval(timer);this.active.delete(controller);return completion;});
      const writable=()=>controller.state==='pending'&&!checkClosed();
      const readOptions={encoding:'utf8',signal:controller.signal};
      const writePending=()=>{
        const questionIndex=controller.questionIndex??0,params=controller.params;
        const payload={id,context,owner:this.owner,state:'pending',deadline:controller.deadline,questionIndex,params};
        const write=atomicJson(file,payload)
          .then(()=>{published=true;lastIndex=questionIndex;lastParams=params;})
          .finally(()=>{pendingWrite=undefined;});
        pendingWrite=write;
        return write;
      };
      if(writable())await Promise.race([writePending(),settled]);
      if(writable())timer=setInterval(async()=>{
        if(checking||!writable())return;
        checking=true;
        try{
          const fresh=JSON.parse(await fs.readFile(path.join(this.directory,reg.terminalId+'.json'),readOptions));
          if(!writable())return;
          live=fresh.runId===reg.runId&&fresh.sessionId===reg.sessionId&&fresh.terminalId===reg.terminalId&&
            fresh.managedSessionId===reg.managedSessionId&&!fresh.ended?context:null;
          controller.refresh();
          if(!writable())return;
          const row=JSON.parse(await fs.readFile(file,readOptions));
          if(!writable())return;
          if(row.state!=='pending'||row.invalidated||!ownsRow(row)||!currentManagedRun(this.directory,fresh)){
            invalidated=!!row.invalidated;
            controller.cancel('owner_replaced');
            return;
          }
          let answer;
          try{answer=JSON.parse(await fs.readFile(answerFile,readOptions));}
          catch(e){if(e.code!=='ENOENT')throw e;}
          if(!writable())return;
          if(answer?.id===id&&answer.ownerToken===this.owner.token&&answer.questionIndex===(controller.questionIndex??0)){
            const latest=JSON.parse(fsSync.readFileSync(file,'utf8'));
            if(!ownsRow(latest)||latest.state!=='pending'||latest.invalidated||latest.questionIndex!==answer.questionIndex){
              controller.cancel('owner_replaced');return;
            }
            controller.answer(answer.response,answer.context,answer.questionIndex);
          }
          if(writable()&&lastIndex!==(controller.questionIndex??0))await writePending();
          if(answer&&writable())await fs.unlink(answerFile);
        }catch(e){
          if(writable()){
            controller.cancel('mailbox_error',String(e));
            this.log('interaction-mailbox-error',{id,code:e.code??'INVALID_INPUT'});
          }
        }finally{checking=false;}
      },this.pollMs);
      const completion=await settled;
      if(!checkClosed()){
        await new Promise(resolve=>{
          const done=()=>{res.off('finish',done);res.off('close',done);resolve();};
          res.once('finish',done);res.once('close',done);
          const body=completion.body===''?'':JSON.stringify(completion.body);
          res.writeHead(200,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)});
          res.end(body);
        });
      }
      const publishCompletion=async()=>{
        if(published){
          const latest=JSON.parse(await fs.readFile(file,'utf8'));
          if(!ownsRow(latest)||latest.state!=='pending')return;
        }
        if(published||!closed){
          await atomicJson(file,{
            id,context,owner:this.owner,state:completion.state,httpFinished:!closed,
            ...(closed||invalidated?{invalidated:true}:{}),questionIndex:lastIndex,params:lastParams,completion,
          });
        }
        try{await fs.unlink(answerFile);}catch(e){if(e.code!=='ENOENT')throw e;}
        this.log('interaction-settled',{id,state:completion.state,reason:completion.reason});
      };
      if(pendingWrite){
        if(published&&closed)await publishCompletion();
        void pendingWrite.then(publishCompletion,publishCompletion)
          .catch(e=>this.log('interaction-mailbox-error',{id,code:e.code??'INVALID_INPUT'}));
      }else await publishCompletion();
    }finally{
      clearInterval(timer);controller?.cancel('mailbox_error');this.active.delete(controller);
      req?.off?.('close',requestClosed);req?.socket?.off?.('close',abort);res.off('close',abort);
    }
  }

  close(){
    clearInterval(this.heartbeat);
    for(const c of this.active)c.cancel('server_closed');
    try{fsSync.unlinkSync(this.ownerFile);}catch(e){if(e.code!=='ENOENT')throw e;}
  }
}
