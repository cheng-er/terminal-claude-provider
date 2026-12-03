import {wrapSessionConnector} from './transport.mjs';

const STEER_METHOD = '_terminal_chat/steer';
const STEER_RESULT_METHOD = '_terminal_chat/steer_result';
export const STEER_TIMEOUT_MS = 5000;
const steerFailed = message => ({type: 'failed', error: {code: 'STEER_UNAVAILABLE', message}});

function toSteerPrompt(prompt) {
  if (!prompt || typeof prompt !== 'object') return {error: 'Invalid follow-up message request.'};
  if (prompt.outputSchema !== undefined) return {error: 'Messages with structured output requirements cannot be added to the current turn.'};
  if (prompt.input?.type !== 'message') return {error: 'Commands cannot be added to the current turn.'};
  const content = prompt.input.content;
  if (!Array.isArray(content) || !content.length) return {error: 'The follow-up message is empty.'};
  const blocks = [];
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') blocks.push({type: 'text', text: part.text});
    else if (part?.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
      blocks.push({type: 'image', data: part.data, mimeType: part.mimeType});
    } else return {error: 'The follow-up message contains unsupported content or attachments.'};
  }
  return {blocks};
}

export class SteerSession {
  constructor(sessionId, emit, {enabled = false, timeoutMs = STEER_TIMEOUT_MS, hasPendingPermissions = () => false} = {}) {
    this.sessionId = sessionId;
    this.emit = emit;
    this.enabled = enabled;
    this.timeoutMs = timeoutMs;
    this.hasPendingPermissions = hasPendingPermissions;
    this.nativeSession = null;
    this.send = null;
    this.activeTurnId = null;
    this.turnEpoch = 0;
    this.pending = new Map();
    this.settled = new Set();
    this.lane = Promise.resolve();
  }

  open(nativeSession, send, failTransport) {
    if (this.send && (this.send !== send || this.nativeSession !== nativeSession)) this.close(this.send);
    this.closing = false;
    this.nativeSession = nativeSession;
    this.send = send;
    this.failTransport = failTransport;
  }

  observeTurn(event) {
    if (!event || event.type !== 'session.turn' || event.sessionId !== this.sessionId) return;
    if (event.state === 'started') {
      if (this.activeTurnId !== event.turnId) { this.activeTurnId = event.turnId; this.turnEpoch++; }
    } else if (this.activeTurnId === event.turnId) {
      this.activeTurnId = null;
      this.turnEpoch++;
    }
  }

  hasActiveTurn() {
    return typeof this.activeTurnId === 'string' && this.activeTurnId.length > 0;
  }

  recordSettled(clientMessageId, result) {
    this.settled.add(clientMessageId);
    while (!this.closing && this.settled.size > 1024) this.settled.delete(this.settled.values().next().value);
    this.emit({type: 'session.prompt_result', sessionId: this.sessionId, clientMessageId, result});
  }

  settle(clientMessageId, result) {
    const entry = this.pending.get(clientMessageId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(clientMessageId);
    this.recordSettled(clientMessageId, result);
    entry.resolve();
  }

  reject(clientMessageId, message) {
    if (typeof clientMessageId !== 'string' || !clientMessageId || this.settled.has(clientMessageId)) return;
    const entry = this.pending.get(clientMessageId);
    if (entry) this.interrupted(clientMessageId, entry, message);
    else this.recordSettled(clientMessageId, steerFailed(message));
  }

  interrupted(id, entry, reason) {
    if (this.pending.get(id) !== entry) return;
    const status = entry.send ? 'Check the conversation to see whether it was sent.' : 'The message was not sent.';
    this.settle(id, steerFailed(`${reason}. ${status}`));
  }

  submit(input) {
    const clientMessageId = input?.prompt?.clientMessageId;
    if (typeof clientMessageId !== 'string' || !clientMessageId) return Promise.resolve();
    const existing = this.pending.get(clientMessageId);
    if (existing) return existing.promise;
    if (this.settled.has(clientMessageId)) return Promise.resolve();
    const admittedActive = this.hasActiveTurn();
    const {promise, resolve} = Promise.withResolvers();
    const deadline = performance.now() + this.timeoutMs;
    const entry = {
      promise, resolve, timer: null, expectedTurnId: this.activeTurnId,
      turnEpoch: this.turnEpoch, send: null, written: false, reply: null,
    };
    const fail = message => this.settle(clientMessageId, steerFailed(message));
    entry.timer = setTimeout(() => {
      const message = 'Timed out waiting for the bridge to confirm the follow-up message';
      if (entry.send && !entry.written && entry.send === this.send) {
        this.failTransport?.(Error('Steer write timed out'));
        this.close(entry.send, message);
      } else this.interrupted(clientMessageId, entry, message);
    }, this.timeoutMs);
    this.pending.set(clientMessageId, entry);
    const task = this.lane.then(async () => {
      if (this.pending.get(clientMessageId) !== entry) return;
      const converted = toSteerPrompt(input.prompt);
      const rejectReason = !this.enabled ? 'Host did not negotiate prompt.steer support.'
        : !admittedActive ? 'There is no active turn for this follow-up message.'
        : (!this.hasActiveTurn() || this.activeTurnId !== entry.expectedTurnId || this.turnEpoch !== entry.turnEpoch)
          ? 'The active turn has ended or changed.'
        : this.hasPendingPermissions() ? 'Respond to the pending permission request or question before sending a follow-up.'
        : converted.error ? converted.error
        : (!this.send || !this.nativeSession) ? 'The bridge connection is unavailable.'
        : (deadline <= performance.now()) ? 'The follow-up request timed out before the message was sent.' : null;
      if (rejectReason) { fail(rejectReason); return; }
      const remaining = Math.ceil(deadline - performance.now());
      const ttlMs = Math.max(1, remaining - Math.min(250, Math.floor(this.timeoutMs / 4)));
      entry.send = this.send;
      try {
        await Promise.race([
          entry.send({
            jsonrpc: '2.0', method: STEER_METHOD,
            params: {
              sessionId: this.nativeSession, clientMessageId, expectedTurnId: entry.expectedTurnId,
              expiresAt: Date.now() + ttlMs, ttlMs, prompt: converted.blocks,
            },
          }),
          entry.promise,
        ]);
      } catch {
        this.interrupted(clientMessageId, entry, 'The bridge did not confirm receipt of the follow-up message');
        return;
      }
      if (this.pending.get(clientMessageId) !== entry) return;
      entry.written = true;
      if (entry.reply) this.receive(STEER_RESULT_METHOD, entry.reply, entry.send);
      await entry.promise;
    });
    this.lane = task.catch(() => {});
    return entry.promise;
  }

  receive(method, params, owner = this.send) {
    if (method !== STEER_RESULT_METHOD) return false;
    const clientMessageId = params?.clientMessageId;
    if (typeof clientMessageId !== 'string' || !clientMessageId) return true;
    const entry = this.pending.get(clientMessageId);
    if (!entry?.send || entry.send !== owner || owner !== this.send) return true;
    if (params.sessionId !== this.nativeSession || typeof params.accepted !== 'boolean') return true;
    if (!entry.written) { entry.reply ??= params; return true; }
    if (params.accepted === true) {
      this.settle(clientMessageId, {type: 'steer', turnId: entry.expectedTurnId});
    } else {
      const reason = typeof params?.reason === 'string' && params.reason.trim() ? params.reason : 'The bridge could not accept the follow-up message.';
      this.settle(clientMessageId, steerFailed(reason));
    }
    return true;
  }

  close(owner, message = 'The bridge connection closed') {
    if (owner && this.send && owner !== this.send) return;
    this.closing = true;
    this.nativeSession = null;
    this.send = null;
    this.failTransport = null;
    for (const [id, entry] of [...this.pending]) this.interrupted(id, entry, message);
  }
}

export function steerConnector(connect, steer) {
  return wrapSessionConnector(connect, {
    onOpen(nativeSession, send, failTransport, fromNew) {
      if (!fromNew || nativeSession) steer.open(nativeSession, send, failTransport);
    },
    onInbound(value, {send}) { return steer.receive(value.method, value.params, send); },
    onOutbound(message) {
      return message.method === 'session/prompt' && steer.activeTurnId && message.params && !message.params.turnId
        ? {...message, params: {...message.params, turnId: steer.activeTurnId}}
        : message;
    },
    onClose(send) { steer.close(send); },
  });
}
