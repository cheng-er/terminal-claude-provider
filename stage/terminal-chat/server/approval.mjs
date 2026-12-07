import {emitDiagnostic} from './diagnostic-outlet.ts';
import {buildToolDetail} from './tool-detail-transformer.mjs';
import {wrapSessionConnector} from './transport.mjs';

const bind = '_terminal_chat/permission_bind';
const show = '_terminal_chat/permission_requested';
const withdraw = '_terminal_chat/permission_resolved';
const reply = '_terminal_chat/permission_reply';
const methods = new Set([bind, show, withdraw]);
const kinds = new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always']);
const cardId = ({runId, requestId, questionIndex}) => `permission:${runId}:${requestId}:${questionIndex}`;
const key = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const behavior = option => option.kind.startsWith('allow') ? 'allow' : 'deny';

function approvalToolName({name, title, rawInput}) {
  if (name) return name;
  if (typeof rawInput?.command === 'string') return 'Bash';
  if (Array.isArray(rawInput?.edits)) return 'MultiEdit';
  if (typeof rawInput?.old_string === 'string') return 'Edit';
  if (typeof rawInput?.file_path === 'string') return typeof rawInput.content === 'string' ? 'Write' : 'Read';
  if (typeof rawInput?.plan === 'string') return 'ExitPlanMode';
  return title;
}

export class ApprovalCards {
  constructor(sessionId, emit, diagnostic, {confirmResolution} = {}) {
    this.sessionId = sessionId;
    this.emit = emit;
    this.confirmResolutionOverride = confirmResolution;
    this.diagnostics = new Map();
    this.diagnostic = code => {
      this.diagnostics.set(code, (this.diagnostics.get(code) ?? 0) + 1);
      emitDiagnostic('TYPE');
      diagnostic?.(code);
    };
    this.pending = new Map();
    this.retiredRuns = new Set();
    this.seen = new Set();
    this.latestRevision = new Map();
  }

  open(nativeSession, send) {
    if (this.send && (this.send !== send || this.nativeSession !== nativeSession)) this.close(this.send);
    this.nativeSession = nativeSession;
    this.send = send;
  }

  resolve(id, error) {
    const card = this.pending.get(id);
    if (!this.pending.delete(id)) return;
    if (error) card.answering?.reject(error);
    else card.answering?.resolve();
    card.answering = null;
    this.emit({type: 'session.permission_resolved', sessionId: this.sessionId, permissionId: id});
  }

  close(owner) {
    if (owner && this.send && owner !== this.send) return;
    this.nativeSession = null;
    this.send = null;
    this.confirmResolution = false;
    for (const id of this.pending.keys()) {
      this.seen.delete(id);
      this.resolve(id, Error('Approval transport closed'));
    }
  }

  receive(method, params) {
    if (!methods.has(method)) return false;
    if (!this.nativeSession || params?.sessionId !== this.nativeSession || !key(params.runId)) {
      this.diagnostic('APPROVAL_BINDING_MISMATCH');
      return true;
    }
    if (method === bind) {
      if (this.retiredRuns.has(params.runId)) {
        this.diagnostic('APPROVAL_RETIRED_RUN');
        return true;
      }
      this.confirmResolution = params.confirmResolution === true;
      if (params.runId !== this.runId) {
        if (this.runId) this.retiredRuns.add(this.runId);
        for (const id of this.pending.keys()) this.resolve(id);
        this.latestRevision.clear();
        this.runId = params.runId;
      }
      return true;
    }
    if (params.runId !== this.runId || !key(params.requestId) ||
        !Number.isSafeInteger(params.questionIndex) || params.questionIndex < 0) {
      this.diagnostic('APPROVAL_BINDING_MISMATCH');
      return true;
    }
    const id = cardId(params);
    if (method === withdraw) {
      if (!this.seen.has(id)) this.diagnostic('APPROVAL_UNKNOWN_REQUEST');
      this.seen.add(id);
      this.resolve(id);
      return true;
    }
    const {toolCall, options} = params;
    if (!toolCall || typeof toolCall.title !== 'string' || !Array.isArray(options) || !options.length ||
        options.some(o => typeof o?.optionId !== 'string' || typeof o.name !== 'string' || !kinds.has(o.kind)) ||
        new Set(options.map(o => o.optionId)).size !== options.length) {
      this.diagnostic('APPROVAL_INVALID_CARD');
      return true;
    }
    const previous = this.latestRevision.get(params.requestId);
    const pending = this.pending.get(id);
    const failureId = toolCall._meta?.['terminal-chat/answer-failure'];
    if (this.seen.has(id) || (previous !== undefined && params.questionIndex < previous)) {
      if (!pending) this.diagnostic('APPROVAL_SETTLED_REPLAY');
      else if (key(failureId) && !pending.failures.has(failureId)) {
        pending.failures.add(failureId);
        pending.answering?.reject(Error('答复未能写入，请在原卡片重试。'));
        pending.answering = null;
      }
      return true;
    }
    if (previous !== undefined && previous < params.questionIndex) {
      this.resolve(cardId({...params, questionIndex: previous}));
    }
    this.latestRevision.set(params.requestId, params.questionIndex);
    this.seen.add(id);
    const binding = {sessionId: params.sessionId, runId: params.runId, requestId: params.requestId, questionIndex: params.questionIndex};
    this.pending.set(id, {binding, options, answering: null, failures: new Set(key(failureId) ? [failureId] : [])});
    const built = buildToolDetail(approvalToolName(toolCall), toolCall.rawInput, toolCall.rawOutput);
    const descriptions = toolCall.content?.map(item => item?.content?.text).filter(value => typeof value === 'string');
    const json = built && descriptions?.length ? JSON.stringify(toolCall.rawInput, null, 2) : undefined;
    const command = toolCall.rawInput?.command;
    const shellPreview = json !== undefined && typeof command === 'string' ? '$ ' + command + '\n\n' + json : undefined;
    const description = descriptions?.filter(value => value !== json && value !== shellPreview).join('\n');
    this.emit({
      type: 'session.permission', sessionId: this.sessionId,
      request: {
        id, kind: 'tool', name: toolCall.title, title: toolCall.title, input: toolCall.rawInput,
        ...(built ? {detail: built.detail} : {}),
        ...(description ? {description} : {}),
        actions: options.map(o => ({id: o.optionId, label: o.name, behavior: behavior(o)})),
      },
    });
    return true;
  }

  async answer({sessionId, permissionId, response}) {
    const card = this.pending.get(permissionId);
    if (sessionId !== this.sessionId || !this.seen.has(permissionId)) {
      this.diagnostic('APPROVAL_UNKNOWN_REQUEST');
      throw Error('Unknown ACP permission');
    }
    if (!card || !this.send) return;
    if (card.answering) return card.answering.promise;
    const choice = response.selectedActionId === undefined
      ? card.options.find(o => behavior(o) === response.behavior)
      : card.options.find(o => o.optionId === response.selectedActionId && behavior(o) === response.behavior);
    if (!choice && (response.selectedActionId !== undefined || response.behavior !== 'deny')) {
      this.diagnostic('APPROVAL_INVALID_ACTION');
      return;
    }
    const outcome = choice ? {outcome: 'selected', optionId: choice.optionId} : {outcome: 'cancelled'};
    const answering = Promise.withResolvers();
    const send = this.send;
    const confirmResolution = this.confirmResolutionOverride ?? this.confirmResolution;
    card.answering = answering;
    try {
      Promise.resolve().then(async () => {
        if (card.answering === answering && this.send === send) {
          await send({jsonrpc: '2.0', method: reply, params: {...card.binding, result: {outcome}}});
          if (!confirmResolution && card.answering === answering) this.resolve(permissionId);
        }
      }).catch(answering.reject);
      await answering.promise;
    } finally {
      if (card.answering === answering) card.answering = null;
    }
  }
}

export function approvalConnector(connect, cards) {
  let generation = 0, active = 0;
  return wrapSessionConnector(connect, {
    forwardFail: true,
    onConnect: () => ({generation: ++generation, early: []}),
    onOpen(nativeSession, send, _fail, fromNew, state) {
      if (state.generation < active || (fromNew && !nativeSession)) return;
      active = state.generation;
      cards.open(nativeSession, send);
      if (fromNew) for (const notice of state.early.splice(0)) cards.receive(notice.method, notice.params);
    },
    onInbound(value, {opening, nativeSession, send, state}) {
      if (!methods.has(value.method)) return false;
      if (state.generation < active) return true;
      if (!nativeSession && opening !== undefined) {
        if (state.early.length < 128) state.early.push(value);
        return true;
      }
      if (send !== cards.send) return true;
      return cards.receive(value.method, value.params);
    },
    onClose(send) { cards.close(send); },
  });
}
