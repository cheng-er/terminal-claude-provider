export const visibleRestartTimeoutNotice='终端没有按时退出。请到项目工作区的可操作终端确认 Claude 已退出，再发送 /restart-terminal 重试。当前终端仍保留。';

export function managedNoticeEvent(binding){
 if(!binding)return null;
 const visibleFailure=binding.state==='close-timeout'&&binding.terminalVisible===true;
 const visibleTimeout=visibleFailure&&binding.stopFailure?.stage!=='identity';
 // A retained success notice must not lend its already-acked ID to a later
 // startup/stop failure. Legacy errors get a stable ID scoped to the operation.
 const notice=visibleFailure||!binding.error||binding.notice?.text===binding.error?binding.notice:null;
 const text=visibleTimeout?visibleRestartTimeoutNotice:binding.error??(['mcp-control-unavailable','empty-session'].includes(notice?.kind)?null:notice?.text);
 if(!text)return null;
 const originalId=notice?.id??JSON.stringify([binding.runId,binding.epoch,binding.state,binding.lastVisibleRestartRequest??binding.lastRestartRequest,text]);
 const level=binding.error||visibleFailure?'error':notice?.kind==='options-restart-blocked'?'warning':'info';
 const message=binding.stopFailure?.stage==='identity'&&binding.state==='close-timeout'?'无法确认旧终端，未执行关闭。请先核对工作区里的终端。':
  visibleTimeout||notice?.kind==='close-timeout'?'旧终端还开着，没能重开。确认 Claude 退出后，再输入 /restart-terminal。':
  notice?.kind==='stop-waiting-mcp'?(binding.stopWait?.overLimit?'工具结果还没确认。请先核对，再决定是否重试。':'工具还在运行，请等结果。'):
  notice?.kind==='options-restart-blocked'?'设置未切换，本条消息未发出。请等后台任务结束，再切换设置并重新发送。':
  notice?.kind==='bypass-confirmation-required'?'终端没启动。请先在 Claude 终端确认权限提示，再重试。':
  notice?.kind==='stop-persist-failed'?'终端已停止，关闭记录还没更新。请在「状态与会话」里重新检查。':
  binding.state==='close-timeout'?'关闭是否完成还未确认。请先在工作区核对旧终端。':
  binding.recoveryRestart?.status==='failed'?'上次会话没能接回。请核对旧终端，或在 Paseo 新建会话。':
  binding.error?'终端没能就绪。请检查工作区里的终端，再用 /restart-terminal 重试。':
  notice?.kind==='forced-restart'?'终端已重开，可以继续发消息。':
  '终端状态已更新。如遇异常，请输入 /restart-terminal。';
 return {id:originalId,level,message,
  operationId:notice?.operationId,text,commandResult:visibleFailure||notice?.kind==='forced-restart'||notice?.kind==='options-restart-blocked'};
}

// Ownership is local to the live ACP command; the event and its ack are durable.
export function commandOwnsNotice(event,command,transportClosed=false){
 return !!event?.commandResult&&!!event.operationId&&!transportClosed&&
  command?.noticeOperation===event.operationId&&command.controller?.signal.aborted===false;
}
