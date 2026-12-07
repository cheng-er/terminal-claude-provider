import path from 'node:path';
import {
  KNOWN_DELIVERY_STATES,PROVIDER,TERMINAL_STATES,bridge,compareText,createMaintenanceIo,
  deliveryStatesOf,emitItem,identifier,isOldEpochOnly,loadMaintenanceState,
  mcpNoticeFlags,object,scanJsonDir,settledBase,sortedCounts,
} from './no-links.mjs';
import {hasRebuildTrace,identifiesManagedSession} from '../registration.mjs';

const corruptEvidencePattern=/^bindings\.json\.corrupt-[a-f0-9-]+$/;

function classifyDeliveryAndOrphans(registry,snap,items,io){
  const {findLedgerOrphanInfo,inspectLedgerRow}=snap.lookups,now=Date.now();
  const emitUnsettled=(rel,runId,terminalId,confirmed,ownerTerminal,states,unsettledCount,orphan)=>emitItem(
    items,'DELIVERY_UNSETTLED',rel,runId,'block',
    {reason:'DELIVERY_UNSETTLED',runId,terminalId,archiveConfirmed:confirmed,ownerTerminal,states,unsettledCount,orphan},
  );
  for(const sub of ['delivery','delivery-replay']){
    const isDelivery=sub==='delivery';
    scanJsonDir(registry,sub,io,({name,rel,stem,value:row})=>{
      if(!identifier(stem)){if(isDelivery)emitUnsettled(rel,name,null,false,null,['INVALID_DELIVERY_ID'],1,false);return;}
      const info=inspectLedgerRow(stem,row,now);
      if(!info.validRow||info.unsettled.length){
        if(isDelivery)emitUnsettled(rel,stem,identifier(row?.terminalId)?row.terminalId:null,info.confirmed,
          info.ownerTerminal,info.states,info.validRow?info.unsettled.length:1,findLedgerOrphanInfo(stem,row).orphan);
        return;
      }
      const orphanInfo=findLedgerOrphanInfo(stem,row);
      if(!orphanInfo.orphan)return;
      const nonBase=row.entries.filter(i=>!settledBase(i?.state));
      const disposition=orphanInfo.orphanReason==='OWNER_MISSING'||nonBase.length?'user':'verify-then-clear';
      emitItem(items,'ORPHAN_DELIVERY_LEDGER',rel,stem,disposition,{
        reason:'ORPHAN_DELIVERY_LEDGER',orphanReason:orphanInfo.orphanReason,runId:stem,
        terminalId:identifier(row.terminalId)?row.terminalId:null,
        managedSessionId:orphanInfo.managedSessionId,managedAgentId:orphanInfo.managedAgentId,
        entryCount:row.entries.length,unsettledCount:nonBase.length,states:deliveryStatesOf(nonBase),archiveConfirmed:info.confirmed,
      });
    },isDelivery?(rel,id,reason)=>emitUnsettled(
      rel,id,null,false,null,[reason],1,rel==='delivery'?false:findLedgerOrphanInfo(id,null).orphan,
    ):undefined);
  }
}

function classifyAttachmentRetention(registry,items,io){
  const res=io.safeReadJson(path.join(registry,'attachment-retention.json'));
  if(!res.ok||res.missing||!object(res.value)||res.value.v!==1||!object(res.value.agents))return;
  const attScan=io.safeScan(path.join(registry,'attachments'));
  const attDirs=new Set(attScan.ok?attScan.entries.filter(e=>!e.isSymbolicLink()&&e.isDirectory()).map(e=>e.name.toLowerCase()):[]);
  for(const agentId of Object.keys(res.value.agents).sort(compareText)){
    const row=res.value.agents[agentId];
    if(object(row)&&row.managed===true&&row.retired===true&&row.verified!==true){
      emitItem(items,'ATTACHMENT_RETIRED_UNVERIFIED','attachment-retention.json',agentId,'verify-then-clear',{
        reason:'ATTACHMENT_RETIRED_UNVERIFIED',agentId,managed:true,retired:true,
        verified:typeof row.verified==='boolean'?row.verified:null,hasAttachmentDir:attDirs.has(agentId.toLowerCase()),
      });
    }
  }
}

function hasBindingOwnerConflict(intent,b,snap){
  if(!snap.ledgerValid)return false;
  const seen=new Set();
  const lists=[
    snap.idx.rowsBySid.get(intent.acpSessionId),
    snap.idx.rowsByAgent.get(intent.agentId),
    b?.runId&&snap.idx.rowsByRun.get(b.runId),
  ];
  for(const list of lists){
    if(!list)continue;
    for(const entry of list){
      if(seen.has(entry))continue;
      seen.add(entry);
      const row=entry.row;
      if(row.managed!==true||row.agentId!==intent.agentId||(row.acpSessionId&&row.acpSessionId!==intent.acpSessionId)||
         (b?.workspaceId&&row.workspaceId&&row.workspaceId!==b.workspaceId))return true;
    }
  }
  return false;
}

async function intentConflictReason(registry,intent,entryName,b,snap){
  if(!object(intent)||!identifier(intent.agentId)||!bridge(intent.acpSessionId)||entryName!==intent.acpSessionId+'.json'){
    return 'INTENT_IDENTITY_INVALID';
  }
  if(b&&(b.acpSessionId!==intent.acpSessionId||b.agentId!==intent.agentId))return 'MANAGED_OWNER_MISMATCH';
  if(snap.ledgerValid){
    const proj=b?.terminalId&&Object.hasOwn(snap.bindingsState.bindings,b.terminalId)?snap.bindingsState.bindings[b.terminalId]:null;
    if(proj&&(proj.managed!==true||proj.agentId!==intent.agentId||(proj.workspaceId&&b.workspaceId&&proj.workspaceId!==b.workspaceId)||
       (proj.acpSessionId&&proj.acpSessionId!==intent.acpSessionId)))return 'BINDING_PROJECTION_CONFLICT';
  }
  if(hasBindingOwnerConflict(intent,b,snap))return 'BINDING_OWNER_CONFLICT';
  const agent=snap.auxAgents.get(intent.agentId);
  if(agent&&(agent.record.id!==intent.agentId||agent.record.provider!==PROVIDER||!agent.sidValid||agent.sid!==intent.acpSessionId)){
    return 'AGENT_OWNER_MISMATCH';
  }
  const owners=snap.agentsBySid.get(intent.acpSessionId);
  if(owners&&[...owners].some(id=>id!==intent.agentId))return 'SESSION_OWNED_BY_OTHER_AGENT';
  if(snap.ledgerValid&&snap.bindingsState.unprovenBindings===true&&!identifiesManagedSession(b,intent)&&(
    b||intent.recoveryRequired||intent.resumeRequest||intent.restartRequest||intent.takeoverRequest||intent.directClosed||
    (!b&&(!agent||agent.record?.archivedAt))||await hasRebuildTrace(registry,snap.bindingsState.preRebuildFiles,intent,()=>{})
  ))return 'REBUILT_INTENT_UNPROVEN';
  return null;
}

export async function classifyAux({registry,agentsRoot,io=createMaintenanceIo()}){
  const items=[],snap=loadMaintenanceState(registry,agentsRoot,io);
  if(!snap.regOk)return items;
  if(snap.ledgerValid&&snap.bindingsState.unprovenBindings===true){
    const hasPre=Array.isArray(snap.bindingsState.preRebuildFiles);
    emitItem(items,'UNPROVEN_BINDINGS','bindings.json','bindings','verify-then-clear',{
      reason:'UNPROVEN_BINDINGS',unprovenBindings:true,hasPreRebuildFiles:hasPre,
      preRebuildFileCount:hasPre?snap.bindingsState.preRebuildFiles.length:null,
    });
  }
  for(const entry of snap.regScan.entries){
    if(!corruptEvidencePattern.test(entry.name))continue;
    const res=io.safeReadBytes(path.join(registry,entry.name));
    if(res.ok&&!res.missing){
      emitItem(items,'CORRUPT_BINDINGS_EVIDENCE',entry.name,entry.name,'verify-then-clear',{
        reason:'CORRUPT_BINDINGS_EVIDENCE',file:entry.name,size:res.size,sha256:res.sha256,
      });
    }else if(!res.ok){
      emitItem(items,'CORRUPT_BINDINGS_EVIDENCE',entry.name,entry.name,'user',{reason:res.reason,file:entry.name,size:null,sha256:null});
    }
  }
  classifyDeliveryAndOrphans(registry,snap,items,io);
  classifyAttachmentRetention(registry,items,io);
  const intents=[];
  scanJsonDir(registry,'intents',io,entry=>intents.push(entry));
  for(const {name,rel,stem,value:intent} of intents){
    const b=object(intent)&&bridge(intent.acpSessionId)?(snap.managed.get(intent.acpSessionId)?.m??null):null;
    const conflictReason=await intentConflictReason(registry,intent,name,b,snap);
    if(conflictReason){
      const sid=bridge(intent?.acpSessionId)?intent.acpSessionId:(stem||name);
      emitItem(items,'STALE_INTENT_CONFLICT',rel,sid,'verify-then-clear',{
        reason:conflictReason,conflictReason,sid:bridge(intent?.acpSessionId)?intent.acpSessionId:null,
        intentAgentId:identifier(intent?.agentId)?intent.agentId:null,managedAgentId:b?.agentId??null,
      });
    }
  }
  for(const [sid,{m,rel}] of snap.managed){
    const {hasNotice:hasMcpNotice,hasAvailability:hasMcpAvailability}=mcpNoticeFlags(m);
    if((!hasMcpNotice&&!hasMcpAvailability)||!TERMINAL_STATES.has(m.state)||!identifier(m.terminalId)||!identifier(m.runId))continue;
    const agent=snap.auxAgents.get(m.agentId);
    if(!agent?.sidValid||agent.sid!==sid)continue;
    if(snap.ledgerValid&&isOldEpochOnly(snap.idx.related(m.agentId,sid,m),m,m.agentId,sid))continue;
    emitItem(items,'MCP_CONTROL_UNAVAILABLE_NOTICE',rel,sid,'verify-then-clear',{
      reason:'MCP_CONTROL_UNAVAILABLE_NOTICE',sid,agentId:m.agentId,state:m.state,
      noticeKind:hasMcpNotice?m.notice.kind:null,hasNoticeId:hasMcpNotice&&typeof m.notice.id==='string'&&m.notice.id.length>0,
      hasMcpNotice,hasMcpAvailability,
    });
  }
  return items;
}

export async function deliveryStateStats({registry,io=createMaintenanceIo()}){
  const delivery={},replay={};let files=0;
  for(const [sub,target] of [['delivery',delivery],['delivery-replay',replay]]){
    const dir=path.join(registry,sub),scanRes=io.safeScan(dir);
    if(!scanRes.ok){target.corrupt=(target.corrupt??0)+1;continue;}
    for(const entry of scanRes.entries){
      if(entry.isDirectory()||!entry.name.endsWith('.json'))continue;
      files++;
      const res=io.safeReadJson(path.join(dir,entry.name)),row=res.ok&&!res.missing?res.value:null;
      if(!object(row)||row.v!==1||!Array.isArray(row.entries)){target.corrupt=(target.corrupt??0)+1;continue;}
      for(const item of row.entries){
        const st=object(item)&&KNOWN_DELIVERY_STATES.has(item.state)?item.state:'invalid';
        target[st]=(target[st]??0)+1;
      }
    }
  }
  return {version:1,delivery:sortedCounts(delivery),replay:sortedCounts(replay),files};
}
