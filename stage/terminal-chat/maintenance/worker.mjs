import {disposeApplyOnline,disposePreviewOnline} from './dispose-core.mjs';

let replied=false;
function reply(value){
  if(replied)return;
  replied=true;
  try{process.send(value,()=>process.exit(0));}
  catch{process.exit(1);}
}

process.on('uncaughtException',()=>reply({ok:false,code:'PROBE_FAILED'}));
process.on('unhandledRejection',()=>reply({ok:false,code:'PROBE_FAILED'}));

process.once('message',async message=>{
  try{
    if(message?.op==='preview'){
      reply({ok:true,preview:await disposePreviewOnline({registry:message.registry,agentsRoot:message.agentsRoot})});
    }else if(message?.op==='apply'){
      reply(await disposeApplyOnline({
        registry:message.registry,agentsRoot:message.agentsRoot,stateRoot:message.stateRoot,
        reviewHash:message.reviewHash,selectedKeys:message.selectedKeys,serviceRunning:message.serviceRunning
      }));
    }else{
      reply({ok:false,code:'PROBE_FAILED'});
    }
  }catch{
    reply({ok:false,code:message?.op==='apply'?'APPLY_FAILED':'PROBE_FAILED'});
  }
});
