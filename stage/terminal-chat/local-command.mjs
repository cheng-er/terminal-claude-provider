import {stripVTControlCharacters} from 'node:util';
import {isTranscriptSummary} from './pasted-content.mjs';
import fs from 'node:fs';import path from 'node:path';import {createHash,randomUUID} from 'node:crypto';
export const recordText=r=>{const c=r.message?.content??r.content;return typeof c==='string'?c:Array.isArray(c)?c.filter(b=>b.type==='text').map(b=>b.text??'').join('\n'):'';};
const tag=(s,n)=>s.match(new RegExp('<'+n+'>([\\s\\S]*?)</'+n+'>'))?.[1]?.trim();
export function localCommand(r){if(r.type!=='system'||r.subtype!=='local_command'||r.isSidechain)return null;const text=recordText(r),name=tag(text,'command-name'),args=tag(text,'command-args')??'';return name&&/^\/[^\s<>]+$/.test(name)?{name,args,text:name+(args?' '+args:'')}:null;}
export function localStdout(r){if(!['system','user'].includes(r.type)||r.isSidechain||isTranscriptSummary(r))return null;const text=recordText(r),value=tag(text,'local-command-stdout');return value===undefined?null:stripVTControlCharacters(value);}
export function compactionTitle(metadata={}){const n=metadata.preTokens;return '上下文已'+(metadata.trigger==='manual'?'手动':'自动')+'压缩'+(Number.isFinite(n)&&n>=0?'（压缩前 '+Math.floor(n/1000)+'K tokens）':'');}

export function queueLocalOutput(ctx,row,choices,show,flush){
 if(ctx.localOutputSent.has(row.id))return;
 if(row.format==='markdown'||choices?.read(row.id)){show(ctx,row);return;}
 const previous=ctx.localOutputs.get(row.id);
 const timer=previous?.timer??setTimeout(()=>flush(ctx),1500);
 ctx.localOutputs.set(row.id,{row,at:previous?.at??Date.now(),timer});
 flush(ctx);
}

// ACP assistant chunks append. Freeze the first displayed format durably;
// later rich records must not make replay disagree with the live timeline.
export class LocalOutputChoices {
 constructor({directory}){this.directory=path.join(directory,'local-command-output');}
 file(id){return path.join(this.directory,createHash('sha256').update(id).digest('hex')+'.json');}
 read(id){try{const row=JSON.parse(fs.readFileSync(this.file(id),'utf8'));if(row.v!==1||row.id!==id||!['plain','markdown'].includes(row.format)||typeof row.text!=='string')throw Error('Invalid local output choice');return row;}catch(e){if(e.code==='ENOENT')return null;throw e;}}
 choose(row){const known=this.read(row.id);if(known)return known;fs.mkdirSync(this.directory,{recursive:true});const file=this.file(row.id),tmp=file+'.'+randomUUID()+'.tmp',choice={v:1,id:row.id,format:row.format,text:row.text};
  try{fs.writeFileSync(tmp,JSON.stringify(choice));try{fs.linkSync(tmp,file);return choice;}catch(e){if(e.code!=='EEXIST')throw e;return this.read(row.id);}}finally{fs.unlinkSync(tmp);}
 }
}
