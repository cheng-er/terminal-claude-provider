import {createHash} from 'node:crypto';
const text=c=>typeof c==='string'?c:Array.isArray(c)?c.flatMap(b=>[b?.text,b?.input].filter(x=>typeof x==='string')).join('\n\n'):'';
const tag=(s,n)=>s.match(new RegExp('<'+n+'>\\s*([\\s\\S]*?)\\s*</'+n+'>','i'))?.[1]?.trim()??null;
const failureStates=new Set(['failed','error','stopped','canceled','cancelled']);
export function notificationState(value){
 const status=typeof value==='string'?value.trim().toLowerCase():'';
 if(status==='completed')return 'complete';
 return failureStates.has(status)?'failed':null;
}
export function notificationDisplay(n){
 const status=typeof n.status==='string'&&n.status.trim()?n.status.trim():'未知';
 const lines=[n.summary,'状态：'+status,tag(n.raw,'result')??(n.raw.trimStart().startsWith('<task-notification>')?null:n.raw),n.output].filter(s=>typeof s==='string'&&s.trim());
 const detail=[...new Set(lines)].join('\n');
 return detail.length>24000?detail.slice(0,24000)+'\n[通知内容已截断]':detail;
}
export function taskNotification(record){
 const raw=text(record.message?.content??record.content),system=record.type==='system'&&record.subtype==='task_notification';
 const queue=record.type==='queue-operation'&&record.operation==='enqueue';
 const user=record.type==='user'&&(!Object.hasOwn(record,'origin')||['human','task-notification'].includes(record.origin?.kind));
 if(!system&&(!(queue||user)||!raw.trimStart().startsWith('<task-notification>')))return null;
 const taskId=record.task_id??tag(raw,'task-id'),toolUseId=record.tool_use_id??tag(raw,'tool-use-id')??tag(raw,'tool_use_id'),status=record.status??tag(raw,'status'),summary=record.summary??tag(raw,'summary'),output=record.output_file??tag(raw,'output-file')??tag(raw,'output_file');
 const remainder=raw.replace(/<\/?task-notification>/gi,'').replace(/<(task-id|tool-use-id|tool_use_id|status|summary|output-file|output_file)>[\s\S]*?<\/\1>/gi,'').trim();
 const signature=createHash('sha1').update(JSON.stringify([taskId,toolUseId,status,summary,output,remainder])).digest('hex');
 return {taskId,toolUseId,status,summary,output,raw,signature,source:queue?'queue-enqueue':record.type};
}
// As in assignTaskNotificationReplayIds, count occurrences separately per source.
// Identical later events survive; queue + delivered user copies share one ID.
export class TaskNotifications {
 constructor(){this.occurrences=new Map();this.seen=new Set();}
 observe(record,envelope){
  const n=envelope??taskNotification(record);if(!n)return null;
  const counts=this.occurrences.get(n.signature)??new Map(),count=(counts.get(n.source)??0)+1;counts.set(n.source,count);this.occurrences.set(n.signature,counts);
  const id=record.notificationId??'task_notification_'+n.signature+'_'+count;if(this.seen.has(id))return null;this.seen.add(id);return {...n,id};
 }
}
