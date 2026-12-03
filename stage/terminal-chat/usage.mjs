import {normalizeClaudeManifestModelId} from './vendor/claude-model-manifest.mjs';
import {getManifestModels} from './managed-contract.mjs';
import {transcriptReceipt} from './delivery-receipt.mjs';
import {readUsageTokenTotal,readCompactionMetadata,ClaudeContextUsageState} from './vendor/claude-usage-rules.mjs';
const fields={input_tokens:'inputTokens',output_tokens:'outputTokens',cache_creation_input_tokens:'cacheCreationInputTokens',cache_read_input_tokens:'cacheReadInputTokens'};
const valid=value=>Number.isSafeInteger(value)&&value>=0;
const extended=id=>typeof id==='string'&&id.trim().toLowerCase().endsWith('[1m]');
function manifestId(id){
 if(typeof id!=='string')return null;
 return normalizeClaudeManifestModelId(id.trim().replace(/^(?:[\w-]+\.)?anthropic\./i,'').replace(/-v\d+:\d+$/,'').replace(/@(?=\d{8}$)/,'-'));
}
export function modelCapacity(id){
 if(extended(id))return 1000000;
 const models=getManifestModels(),canonical=manifestId(id);
 return (models.find(m=>m.id===id)??models.find(m=>m.id===canonical))?.contextWindowMaxTokens;
}

function effectiveModel(recorded,bound){
 if(!recorded)return bound;
 if(extended(bound)&&!extended(recorded)){
  const base=manifestId(bound.trim().slice(0,-4));
  if(base&&base===manifestId(recorded))return bound;
 }
 return bound && modelCapacity(recorded)===undefined ? bound : recorded;
}
export class UsageMapper{
 #seen=new Set();#snapshot=null;#size;#model;#lastModel;
 constructor({contextWindowSize,getContextWindowSize,model,getModel}={}){
  if(contextWindowSize!==undefined&&(!valid(contextWindowSize)||!contextWindowSize))throw new RangeError('contextWindowSize must be a known positive capacity');
  this.#model=getModel??(()=>model);
  this.#size=getContextWindowSize??((record,modelId)=>contextWindowSize??modelCapacity(modelId));
 }
 observe(record){
  if(!record||record.isSidechain)return null;
  if((record.type==='user'||record.type==='attachment')&&transcriptReceipt(record)?.hasUserText)this.#lastModel=undefined;
  if(record.type==='system'&&record.subtype==='compact_boundary'){
   const id=record.uuid;if(!id||this.#seen.has(id))return null;
   const post=readCompactionMetadata(record)?.postTokens;
   if(!valid(post))return null;
   this.#seen.add(id);
   const size=this.#size(record,this.#lastModel??this.#model());
   const native=new ClaudeContextUsageState(size).buildCompactionUsageEvent(post);
   this.#snapshot={messageId:id,usage:structuredClone(native.usage)};
   return this.#update(native.usage.contextWindowUsedTokens,size);
  }
  if(record.type!=='assistant')return null;
  const {id,usage}=record.message??{};
  if(!id||!usage||typeof usage!=='object'||!valid(usage.input_tokens)){
   if(record.message?.model)this.#lastModel=effectiveModel(record.message.model,this.#model());
   return null;
  }
  const counts={};for(const [key,target]of Object.entries(fields))if(Object.hasOwn(usage,key)){if(!valid(usage[key]))return null;counts[target]=usage[key];}
  if(!Object.keys(counts).length)return null;
  const signature=id+':'+JSON.stringify(counts);if(this.#seen.has(signature))return null;this.#seen.add(signature);
  this.#lastModel=effectiveModel(record.message.model,this.#model());
  this.#snapshot={messageId:id,usage:counts};
  return this.#update(readUsageTokenTotal(usage),this.#size(record,this.#lastModel));
 }
 #update(used,size){if(!valid(used)||!valid(size)||!size)return null;return {sessionUpdate:'usage_update',used,size,_meta:{'terminal-chat/usage':structuredClone(this.#snapshot)}};}
 snapshot(){return structuredClone(this.#snapshot);}
 reset(){this.#seen.clear();this.#snapshot=null;this.#lastModel=undefined;}
}
