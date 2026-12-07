import {capCollection} from './registration.mjs';
import {isTranscriptSummary} from './pasted-content.mjs';

const TARGET_KEYS = ['file_path', 'path', 'command', 'pattern', 'query', 'url', 'description'];
const STATUS_ICONS = {running: '⋯', complete: '✓', failed: '✗'};
const clip = (text, limit) => typeof text !== 'string' ? '' :
  text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
const line = (text, limit) => typeof text === 'string' ? clip(text.trim().replace(/\s+/g, ' '), limit) : '';
const target = input => TARGET_KEYS.map(k => line(input?.[k], 80)).find(Boolean) ?? '';
const errorText = content => line(
  Array.isArray(content) ? content.find(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())?.text : content,
  80,
);

export class SubagentProgress {
  constructor() { this.agents = new Map(); }
  observe(record, meta = {}) {
    if (record && isTranscriptSummary(record)) return null;
    const agentId = meta.agentId ?? record?.agentId;
    if (typeof agentId !== 'string' || !agentId) return null;
    let state = this.agents.get(agentId);
    if (!state) { state = {agentId, items: new Map(), seen: new Set()}; this.agents.set(agentId, state); }
    if (meta.toolUseId && state.toolUseId && meta.toolUseId !== state.toolUseId) return null;
    if (meta.toolUseId) state.toolUseId = meta.toolUseId;
    if (!record) return state;
    const id = record.uuid ?? record.id;
    if (!id || state.seen.has(id)) return state;
    state.seen.add(id);
    const blocks = record.message?.content ?? record.content;
    if (Array.isArray(blocks)) for (const b of blocks) {
      if (b?.type === 'tool_result') {
        const item = state.items.get(b.tool_use_id);
        if (!item) continue;
        item.status = b.is_error ? 'failed' : 'complete';
        item.error = b.is_error ? errorText(b.content) : '';
        if (item.error) state.lastError = item.error;
        state.phase = item.name + (b.is_error ? ' 步骤失败' : ' 步骤完成');
      } else if (record.type === 'assistant') {
        if (b?.type === 'tool_use') {
          const name = line(b.name, 52) || '工具';
          state.items.set(b.id, {name, target: target(b.input), status: 'running'});
          state.phase = '正在执行 ' + name;
        } else if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          state.reply = clip(b.text, 1200); state.thinking = ''; state.phase = '已回复';
        } else if (b?.type === 'thinking' && !state.reply) {
          state.thinking = line(b.thinking, 120);
          state.phase = '思考中';
        }
      }
    }
    capCollection(state.items, 100);
    capCollection(state.seen, 4000);
    return state;
  }
  render(state) {
    const tools = [...state.items.values()], lines = [];
    if (tools.length) {
      const complete = tools.filter(t => t.status === 'complete').length;
      const running = tools.filter(t => t.status === 'running').length;
      const failed = tools.length - complete - running;
      lines.push(`子智能体进度：已完成 ${complete}/${tools.length} 步工具${running ? `，${running} 步进行中` : ''}${failed ? `（失败 ${failed} 步）` : ''}`);
      if (state.lastError) lines.push(`最近错误：${state.lastError}`);
      if (tools.length > 12) lines.push(`已省略 ${tools.length - 12} 步`);
      for (const tool of tools.slice(-12)) {
        lines.push(`${STATUS_ICONS[tool.status]} ${tool.name}${tool.target ? ` · ${tool.target}` : ''}`);
        if (tool.error && tool.error !== state.lastError) lines.push(`错误：${tool.error}`);
      }
    }
    if (state.reply) lines.push(`回复：${state.reply}`);
    else if (state.thinking) lines.push(`思考：${state.thinking}`);
    return lines.join('\n').slice(0, 4000);
  }
}
