import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {
  TERMINAL_STATES,compareText,createMaintenanceIo,currentEpochMatches,emitItem,identifier,
  isOldEpochOnly,isValidOldEpochRow,loadMaintenanceState,object,scanJsonDir,uuid,
} from './no-links.mjs';
import {directExitMatches,directProcessIdentity} from '../direct-mcp.mjs';
import {legacyOperationBlocks} from '../managed-run.mjs';

const takeoverSessionKey=v=>typeof v==='string'&&/^terminal-[A-Za-z0-9-]+$/.test(v);

function verifyRunProcessGone(registry,runId,agentId,safeReadJson){
  const exitRel='launch/'+runId+'.exit.json',startedRel='launch/'+runId+'.started.json';
  const exitRes=safeReadJson(path.join(registry,exitRel)),startedRes=safeReadJson(path.join(registry,startedRel));
  if(!exitRes.ok)return {confirmedGone:false,method:'directExitMatches',reason:exitRes.reason,receipt:exitRel};
  if(!startedRes.ok)return {confirmedGone:false,method:'directProcessIdentity',reason:startedRes.reason,receipt:startedRel};
  const started=startedRes.missing?null:startedRes.value;
  if(!exitRes.missing){
    const exit=exitRes.value,codeValid=object(exit)&&Object.hasOwn(exit,'code')&&(exit.code===null||Number.isInteger(exit.code));
    const matches=object(exit)&&directExitMatches({runId,agentId},exit)&&codeValid;
    let consistent=true;
    if(matches&&started!==null){
      if(!object(started)||started.runId!==runId||started.agentId!==agentId||
         started.pid!==exit.pid||exit.neverStarted===true)consistent=false;
      else if(typeof started.createdAt==='string'&&/^\d{17,18}$/.test(started.createdAt)&&
        BigInt(started.createdAt)/10000n>BigInt(Date.parse(exit.exitedAt))+11644473600000n)consistent=false;
    }
    return matches&&consistent
      ?{
        confirmedGone:true,method:'directExitMatches',reason:'EXIT_RECEIPT_CONFIRMED',receipt:exitRel,
        pid:exit.pid??null,code:exit.code,exitedAt:exit.exitedAt,neverStarted:exit.neverStarted===true,
      }
      :{confirmedGone:false,method:'directExitMatches',reason:'EXIT_RECEIPT_INVALID',receipt:exitRel};
  }
  if(started!==null){
    const probeFail=(reason,extra={})=>({confirmedGone:false,method:'directProcessIdentity',reason,receipt:startedRel,...extra});
    if(!object(started)||started.runId!==runId||started.agentId!==agentId)return probeFail('STARTED_RECEIPT_INVALID');
    if(started.identityPending===true)return probeFail('PROCESS_IDENTITY_PENDING',{pid:started.pid??null});
    if(!Number.isSafeInteger(started.pid)||started.pid<=0||typeof started.createdAt!=='string'||!/^\d{17,18}$/.test(started.createdAt)){
      return probeFail('DIRECT_MCP_PROCESS_IDENTITY_INVALID');
    }
    let observed;
    try{observed=directProcessIdentity(started.pid);}catch(e){
      return probeFail(e?.code==='DIRECT_MCP_PROCESS_IDENTITY_INVALID'?e.code:'DIRECT_MCP_PROCESS_PROBE_FAILED',{pid:started.pid});
    }
    if(observed){
      return observed.createdAt===started.createdAt
        ?probeFail('PROCESS_STILL_ALIVE',{pid:started.pid,createdAt:started.createdAt})
        :{
          confirmedGone:true,method:'directProcessIdentity',reason:'PID_REUSED',receipt:startedRel,
          pid:started.pid,expectedCreatedAt:started.createdAt,observedCreatedAt:observed.createdAt,
        };
    }
    try{process.kill(started.pid,0);}catch(e){
      if(e?.code==='ESRCH'){
        return {
          confirmedGone:true,method:'directProcessIdentity',reason:'PROCESS_NOT_FOUND',
          receipt:startedRel,pid:started.pid,createdAt:started.createdAt,
        };
      }
    }
    return probeFail('DIRECT_MCP_PROCESS_PROBE_FAILED',{pid:started.pid});
  }
  return {confirmedGone:false,method:'none',reason:'NO_PROCESS_RECEIPT'};
}

const managedEvidence=(reason,sid,m,extra={})=>({
  reason,sid,agentId:m.agentId,state:m.state,
  epoch:Number.isSafeInteger(m.epoch)?m.epoch:null,
  terminalId:identifier(m.terminalId)?m.terminalId:null,
  runId:identifier(m.runId)?m.runId:null,...extra,
});

const MANAGED_STATE_RULES=new Map([
  ['start-failed',['MANAGED_START_FAILED','archive-then-retry']],
  ['running',['MANAGED_RUNNING','block']],
  ['starting',['MANAGED_RUNNING','block']],
]);

function classifyManagedState(items,rel,sid,m,hasRelated){
  const direct=typeof m.state==='string'?MANAGED_STATE_RULES.get(m.state):undefined;
  if(direct){emitItem(items,direct[0],rel,sid,direct[1],managedEvidence(direct[0],sid,m));return true;}
  if(m.state==='recovery-missing'||(m.terminalId==null&&m.runId==null&&!hasRelated)){
    emitItem(items,'MANAGED_RECOVERY_MISSING',rel,sid,'user',{
      reason:'MANAGED_RECOVERY_MISSING',sid,agentId:m.agentId,state:typeof m.state==='string'?m.state:null,
      epoch:Number.isSafeInteger(m.epoch)?m.epoch:null,hasTerminalId:m.terminalId!=null,hasRunId:m.runId!=null,
    });
    return true;
  }
  if(typeof m.state!=='string'){emitItem(items,'PROJECTION_OTHER',rel,sid,'user',{reason:'INVALID_MANAGED_STATE_TYPE',sid});return true;}
  if(!TERMINAL_STATES.has(m.state)){
    emitItem(items,'MANAGED_OTHER_STATE',rel,sid,'user',managedEvidence('MANAGED_OTHER_STATE',sid,m));
    return true;
  }
  return false;
}

export async function classifyRegistry({registry,agentsRoot,io=createMaintenanceIo()}){
  const snap=loadMaintenanceState(registry,agentsRoot,io),items=[...snap.loadIssues];
  if(!snap.regOk)return items;
  const {safeReadJson}=io;
  const {managed,managedAgents,agents,storedIds,duplicateAgentIds,corruptAgentIds,ledgerValid,bindingsState:state,idx}=snap;
  const other=(rel,id,ev,root)=>emitItem(items,'PROJECTION_OTHER',rel,id,'user',ev,root);
  const scanErr=sub=>(rel,id,reason,sha256)=>other(rel,id,rel===sub?{reason}:{reason,sha256});
  const emitMissingRun=(runRel,runId,terminalId,agentId,sid,hasBinding)=>emitItem(
    items,'RUN_REGISTRATION_MISSING',runRel,runId,'user',
    {reason:'RUN_REGISTRATION_MISSING',runId,terminalId,agentId,sid,source:hasBinding?'binding':'managed'},
  );
  const readJsonOrOther=(rel,id)=>{
    const res=safeReadJson(path.join(registry,rel));
    if(!res.ok){other(rel,id,{reason:res.reason,sha256:res.sha256??null});return null;}
    return res;
  };

  for(const [agentId,agent] of agents){
    if(!duplicateAgentIds.has(agentId)&&storedIds.get(agentId)!==1){
      other(agent.rel,agentId,{reason:'STORED_AGENT_ID_COUNT',count:storedIds.get(agentId)??0},'agentsRoot');
    }
  }
  const used=new Set(),additions=new Set();
  if(ledgerValid){
    for(const [agentId,agent] of agents){
      if(duplicateAgentIds.has(agentId)||storedIds.get(agentId)!==1)continue;
      if(!agent.checked.ok){other(agent.rel,agentId,{reason:agent.checked.reason},'agentsRoot');continue;}
      const {sid}=agent.checked,mEntry=managed.get(sid),m=mEntry?.m,related=idx.related(agentId,sid,m);
      if(!m&&!related.length){
        if(!managedAgents.has(agentId)){
          emitItem(items,'ORPHAN_AGENT',agent.rel,agentId,'user',{
            reason:'ORPHAN_AGENT',agentId,sid,provider:agent.record.provider,
            archivedAt:typeof agent.record.archivedAt==='string'?agent.record.archivedAt:null,
          },'agentsRoot');
        }else other(agent.rel,agentId,{reason:'AGENT_MANAGED_SID_MISMATCH',sid},'agentsRoot');
        continue;
      }
      if(used.has(sid)){other(agent.rel,agentId,{reason:'DUPLICATE_SESSION_ID',sid},'agentsRoot');continue;}
      used.add(sid);
      if(m){
        if(m.agentId!==agentId){other(mEntry.rel,sid,{reason:'MANAGED_AGENT_MISMATCH',sid,agentId,managedAgentId:m.agentId});continue;}
        if((m.state==='archived'||(m.state==='starting'&&Boolean(agent.record?.archivedAt)))&&isOldEpochOnly(related,m,agentId,sid)){
          emitItem(items,'ARCHIVED_WHILE_STARTING',mEntry.rel,sid,'user',managedEvidence('ARCHIVED_WHILE_STARTING',sid,m,{
            oldBindingCount:related.length,oldTerminalIds:related.map(e=>e.terminalId).sort(compareText),
          }));
          continue;
        }
        if(classifyManagedState(items,mEntry.rel,sid,m,related.length>0))continue;
      }
      let found;
      if(related.length>1){
        if(!m){other('bindings.json',agentId,{reason:'MULTIPLE_NON_MANAGED_BINDINGS',agentId,count:related.length});continue;}
        const matches=currentEpochMatches(related,m);
        if(matches.length!==1){
          other('bindings.json',agentId,{
            reason:'AMBIGUOUS_CURRENT_BINDING',agentId,sid,relatedCount:related.length,currentMatches:matches.length,
          });
          continue;
        }
        found=matches[0];
        let oldInvalid=false;
        for(const entry of related){
          if(entry===found)continue;
          if(!isValidOldEpochRow(entry,m,agentId,sid)){
            oldInvalid=true;
            other('bindings.json',identifier(entry.terminalId)?entry.terminalId:agentId,{
              reason:'OLD_EPOCH_BINDING_INVALID',agentId,sid,
              oldTerminalId:typeof entry.terminalId==='string'?entry.terminalId:null,
              oldRunId:typeof entry.row?.runId==='string'?entry.row.runId:null,
              archived:typeof entry.row?.archived==='boolean'?entry.row.archived:null,history:Boolean(entry.history),
            });
            continue;
          }
          const oldRel='runs/'+entry.row.runId+'.json',oldRes=readJsonOrOther(oldRel,entry.row.runId);
          if(oldRes&&!oldRes.missing&&oldRes.value?.v===1&&oldRes.value.runId===entry.row.runId&&oldRes.value.ended===false){
            emitItem(items,'OLD_EPOCH_NOT_ENDED',oldRel,entry.row.runId,'record-only',{
              reason:'OLD_EPOCH_NOT_ENDED',runId:entry.row.runId,terminalId:entry.terminalId,agentId,sid,
              currentRunId:identifier(m.runId)?m.runId:null,currentTerminalId:identifier(m.terminalId)?m.terminalId:null,ended:false,
            });
          }
        }
        if(oldInvalid)continue;
      }else found=related[0];

      const old=found?.row,terminalId=m?.terminalId??found?.terminalId,runId=m?.runId??old?.runId;
      const archived=m?TERMINAL_STATES.has(m.state):old?.archived;
      if(!identifier(terminalId)||!identifier(runId)||typeof archived!=='boolean'){
        other(m?mEntry.rel:'bindings.json',m?sid:agentId,{
          reason:'INVALID_TERMINAL_OR_RUN_ID',agentId,sid,
          terminalId:typeof terminalId==='string'?terminalId:null,runId:typeof runId==='string'?runId:null,
        });
        continue;
      }
      if(old&&(found.terminalId!==terminalId||(old.terminalId!==undefined&&old.terminalId!==terminalId)||
        old.agentId!==agentId||old.runId!==runId||old.archived!==archived||
        (old.acpSessionId!==undefined&&old.acpSessionId!==sid)||
        (m?old.managed!==true||(old.workspaceId!==undefined&&old.workspaceId!==m.workspaceId)
          :(old.managed!==undefined&&old.managed!==false)))){
        other('bindings.json',terminalId,{reason:'BINDING_MISMATCH',agentId,sid,terminalId,runId});continue;
      }
      const runRel='runs/'+runId+'.json',termRel=terminalId+'.json',runRes=readJsonOrOther(runRel,runId);
      if(!runRes)continue;
      if(runRes.missing){emitMissingRun(runRel,runId,terminalId,agentId,sid,Boolean(found));continue;}
      const run=runRes.value;
      if(!object(run)||run.v!==1||run.runId!==runId||run.terminalId!==terminalId){
        other(runRel,runId,{reason:'RUN_IDENTITY_INVALID',runId,terminalId,agentId,sid});
        continue;
      }
      if(run.ended!==true){
        const verification=verifyRunProcessGone(registry,runId,agentId,safeReadJson);
        emitItem(items,'RUN_NOT_ENDED',runRel,runId,verification.confirmedGone?'verify-then-clear':'block',
          {reason:'RUN_NOT_ENDED',runId,terminalId,agentId,sid,ended:run.ended??null,verification});
        continue;
      }
      if(run.pendingSessionStart||!uuid(run.sessionId)||typeof run.startId!=='string'||!run.startId||
         typeof run.workspaceId!=='string'||!run.workspaceId||!path.isAbsolute(run.transcriptPath??'')||
         (m?(m.claudeSessionId!==run.sessionId||run.managedAgentId!==agentId||run.managedSessionId!==sid||
             (m.terminalWorkspaceId??m.workspaceId)!==run.workspaceId)
           :(run.managedAgentId!==undefined||run.managedSessionId!==undefined))){
        other(runRel,runId,{
          reason:run.pendingSessionStart?'PENDING_SESSION_START':'RUN_REGISTRATION_MISMATCH',
          runId,terminalId,agentId,sid,
        });
        continue;
      }
      const termRes=readJsonOrOther(termRel,terminalId);
      if(!termRes)continue;
      const terminal=termRes.missing?null:termRes.value;
      if(found?.history){
        if(!archived||!object(terminal)||terminal.v!==1||terminal.terminalId!==terminalId){
          other(termRel,terminalId,{reason:'HISTORY_TERMINAL_INVALID',terminalId,runId,agentId});
          continue;
        }
        if(terminal.runId===runId&&!equal(terminal,run)){
          other(termRel,terminalId,{reason:'RUN_TERMINAL_MISMATCH',terminalId,runId,agentId});
          continue;
        }
        if(terminal.runId!==runId){
          if(!Object.hasOwn(state.bindings,terminalId)||state.bindings[terminalId].runId!==terminal.runId||!identifier(terminal.runId)){
            other(termRel,terminalId,{
              reason:'HISTORY_TERMINAL_OWNER_MISMATCH',terminalId,runId,
              activeRunId:typeof terminal.runId==='string'?terminal.runId:null,
            });
            continue;
          }
          const activeRel='runs/'+terminal.runId+'.json',activeRes=readJsonOrOther(activeRel,terminal.runId);
          if(!activeRes)continue;
          if(activeRes.missing){emitMissingRun(activeRel,terminal.runId,terminalId,agentId,sid,true);continue;}
          if(!equal(activeRes.value,terminal)){
            other(termRel,terminalId,{reason:'RUN_TERMINAL_MISMATCH',terminalId,runId:terminal.runId});
            continue;
          }
        }
      }else if(!equal(run,terminal)){other(termRel,terminalId,{reason:'RUN_TERMINAL_MISMATCH',terminalId,runId,agentId});continue;}
      if(m&&!found){
        if(Object.hasOwn(state.bindings,terminalId)||additions.has(terminalId)||
           !Number.isFinite(Date.parse(m.startedAt))||typeof m.workspaceId!=='string'||!m.workspaceId){
          other(mEntry.rel,sid,{reason:'SYNTHESIS_BINDING_CONFLICT',sid,terminalId,agentId});
          continue;
        }
        additions.add(terminalId);
      }
      if(found?.history&&(state.history??[]).filter(b=>b?.agentId===agentId).length!==1){
        other('bindings.json',agentId,{reason:'DUPLICATE_HISTORY_AGENT',agentId});
      }
    }
    for(const [sid,{m,rel}] of managed){
      if(!used.has(sid)&&!corruptAgentIds.has(m.agentId)&&!classifyManagedState(items,rel,sid,m,false)){
        other(rel,sid,{reason:'MANAGED_AGENT_MISSING',sid,agentId:m.agentId,state:m.state});
      }
    }
  }
  const now=Date.now();
  scanJsonDir(registry,'delivery-replay',io,({name,rel,stem,value:row})=>{
    if(!identifier(stem)){other(rel,name,{reason:'INVALID_REPLAY_ID'});return;}
    const info=snap.lookups.inspectLedgerRow(stem,row,now);
    if(!info.validRow||info.unsettled.length){
      emitItem(items,'REPLAY_UNVERIFIED',rel,stem,'block',{
        reason:'REPLAY_UNVERIFIED',runId:stem,terminalId:identifier(row?.terminalId)?row.terminalId:null,
        archiveConfirmed:info.confirmed,ownerTerminal:info.ownerTerminal,
        states:info.states,unsettledCount:info.validRow?info.unsettled.length:1,
      });
    }
  },scanErr('delivery-replay'));
  scanJsonDir(registry,'takeover',io,({name,rel,stem,value:row})=>{
    if(!takeoverSessionKey(stem)){other(rel,name,{reason:'INVALID_TAKEOVER_ID'});return;}
    if(!object(row)||row.v!==1||row.key!==stem||typeof row.state!=='string'||!object(row.source)){
      other(rel,stem,{reason:'INVALID_TAKEOVER_RECORD'});
      return;
    }
    if(legacyOperationBlocks(registry,stem)){
      emitItem(items,'LEGACY_TAKEOVER_PENDING',rel,stem,'block',{
        reason:'LEGACY_TAKEOVER_PENDING',sid:stem,state:row.state,agentId:identifier(row.source?.agentId)?row.source.agentId:null,
      });
    }
  },scanErr('takeover'));
  return items;
}
