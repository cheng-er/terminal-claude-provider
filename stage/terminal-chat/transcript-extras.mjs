import {ClaudeTaskState} from './vendor/task-state.mjs';
import {UsageMapper} from './usage.mjs';
import {isTranscriptSummary} from './pasted-content.mjs';

const PLAN_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList']);
const asObj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined);

function resultValue(record, block, count) {
  if (count === 1) { const s = asObj(record.toolUseResult ?? record.tool_use_result); if (s) return s; }
  const text = typeof block.content === 'string' ? block.content : undefined;
  if (text?.trimStart().startsWith('{')) { try { return asObj(JSON.parse(text)); } catch {} }
  return undefined;
}

export class ThinkingMapper {
  #blocks = new Map();
  #owners = new Map();
  #turns = new Map();
  observe(record, {onConflict, sessionId, turnId} = {}) {
    if (!record || isTranscriptSummary(record) || record.isSidechain || record.agent_id != null || record.agent_type ||
        sessionId && sessionId !== record.sessionId || turnId && record.turn_id && turnId !== record.turn_id) return [];
    const session = record.sessionId ?? sessionId;
    const content = record.message?.content;
    const human = record.type === 'user' && !record.isMeta && !(Array.isArray(content) && content.some(b => b?.type === 'tool_result'));
    if (human || record.type === 'attachment' && record.attachment?.type === 'queued_command' && record.attachment?.origin?.kind === 'human') {
      this.#turns.set(session, {boundary: record.uuid ?? record.id ?? record.turn_id, turnId: record.turn_id});
    }
    if (record.type !== 'assistant' || !Array.isArray(content)) return [];
    const id = record.message.id ?? record.uuid ?? record.id;
    if (!id) return [];
    const current = this.#turns.get(session), previousOwner = this.#owners.get(id);
    const observedTurn = record.turn_id ?? turnId ?? current?.turnId;
    if (current?.turnId && observedTurn !== current.turnId) return [];
    if (previousOwner && (previousOwner.session !== session || previousOwner.boundary !== current?.boundary ||
        previousOwner.turnId && observedTurn && previousOwner.turnId !== observedTurn)) return [];
    const owner = {session, boundary: current?.boundary, turnId: observedTurn ?? previousOwner?.turnId};
    const updates = [];
    for (const [index, block] of record.message.content.entries()) {
      if (block?.type !== 'thinking' || block.display === 'omitted' || block.hidden === true || typeof block.thinking !== 'string' || !block.thinking) continue;
      const key = `${id}:${(record.apiBlockIndex ?? 0) + index}`, previous = this.#blocks.get(key) ?? '';
      this.#owners.set(id, owner);
      if (!block.thinking.startsWith(previous)) {
        onConflict?.({reason: 'non-prefix', sessionId: session, turnId: record.turn_id ?? turnId, messageId: id,
          blockIndex: (record.apiBlockIndex ?? 0) + index, previousLength: previous.length, snapshotLength: block.thinking.length});
        continue;
      }
      this.#blocks.set(key, block.thinking);
      const text = block.thinking.slice(previous.length);
      if (text) updates.push({sessionUpdate: 'agent_thought_chunk', messageId: `thought:${key}`, content: {type: 'text', text}});
    }
    return updates;
  }
  reset() { this.#blocks.clear(); this.#owners.clear(); this.#turns.clear(); }
}

export class PlanMapper {
  #tasks = new ClaudeTaskState(); #calls = new Map(); #finished = new Set(); #snapshot = null;
  observe(record) {
    if (!record || record.isSidechain || !Array.isArray(record.message?.content)) return [];
    if (record.type === 'assistant') {
      for (const b of record.message.content) {
        if (b?.type === 'tool_use' && b.id && PLAN_TOOLS.has(b.name) && !this.#finished.has(b.id)) this.#calls.set(b.id, structuredClone(b));
      }
      return [];
    }
    if (record.type !== 'user') return [];
    const results = record.message.content.filter(b => b?.type === 'tool_result'), updates = [];
    for (const b of results) {
      const call = this.#calls.get(b.tool_use_id);
      if (!call || this.#finished.has(b.tool_use_id)) continue;
      this.#calls.delete(b.tool_use_id); this.#finished.add(b.tool_use_id);
      const value = resultValue(record, b, results.length);
      if (b.is_error || value?.success === false) continue;
      const legacy = this.#tasks.observe({type: 'assistant', message: {content: [call]}});
      const snapshot = this.#tasks.observe({type: 'user', message: {content: [b]}, toolUseResult: value}) ?? legacy;
      if (!snapshot) continue;
      const update = {
        sessionUpdate: 'plan',
        entries: snapshot.items.map(i => ({content: i.text, status: i.status ?? (i.completed ? 'completed' : 'pending'), priority: 'medium'})),
      };
      this.#snapshot = update; updates.push(structuredClone(update));
    }
    return updates;
  }
  snapshot() { return structuredClone(this.#snapshot); }
  reset() { this.#tasks.reset(); this.#calls.clear(); this.#finished.clear(); this.#snapshot = null; }
}

export class TranscriptExtras {
  thinking = new ThinkingMapper(); plan = new PlanMapper(); usage; #exitPlans = new Set(); #title; #customTitle;
  constructor(options = {}) { this.usage = new UsageMapper(options); }
  observe(record, options) {
    if (!record || record.isSidechain) return [];
    if (record.type === 'ai-title' || record.type === 'custom-title') {
      const raw = record.type === 'custom-title' ? record.customTitle : record.aiTitle;
      if (typeof raw !== 'string' || !raw.trim()) return [];
      if (record.type === 'custom-title') this.#customTitle = raw.trim();
      const title = this.#customTitle ?? raw.trim();
      if (title === this.#title) return [];
      this.#title = title;
      return [{sessionUpdate: 'session_info_update', title}];
    }
    const updates = [...this.thinking.observe(record, options), ...this.plan.observe(record)];
    if (record.type === 'assistant' && Array.isArray(record.message?.content)) {
      for (const b of record.message.content) {
        if (b?.type !== 'tool_use' || b.name !== 'ExitPlanMode' || !b.id || typeof b.input?.plan !== 'string' || this.#exitPlans.has(b.id)) continue;
        this.#exitPlans.add(b.id);
        updates.push({
          sessionUpdate: 'tool_call', toolCallId: b.id, title: 'ExitPlanMode', kind: 'other', status: 'pending',
          rawInput: structuredClone(b.input), content: [{type: 'content', content: {type: 'text', text: b.input.plan}}],
        });
      }
    }
    const usage = this.usage.observe(record);
    if (usage) updates.push(usage);
    return updates;
  }
  reset() { this.thinking.reset(); this.plan.reset(); this.usage.reset(); this.#exitPlans.clear(); this.#title = undefined; this.#customTitle = undefined; }
}
