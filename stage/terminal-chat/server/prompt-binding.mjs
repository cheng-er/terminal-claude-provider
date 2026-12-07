// One admission per session remains held until its actual ACP RPC is serialized.
export class PromptBinding {
  constructor({timeoutMs = 30000} = {}) {
    this.lane = Promise.resolve();
    this.pending = null;
    this.admissions = new Set();
    this.closed = false;
    this.timeoutMs = timeoutMs;
  }
  admit(clientMessageId, send) {
    if (this.closed) return Promise.reject(Error('Prompt transport is closed'));
    const serialized = Promise.withResolvers();
    const done = Promise.withResolvers();
    const entry = {clientMessageId, serialized, done, timer: undefined, writeConfirmed: false};
    const finish = () => {
      clearTimeout(entry.timer);
      this.admissions.delete(entry);
    };
    this.admissions.add(entry);
    entry.timer = setTimeout(() => {
      const error = Error('ACP prompt serialization timed out');
      if (this.pending === entry) this.fail(error);
      else done.reject(error);
    }, this.timeoutMs);
    const operation = this.lane.then(async () => {
      if (!this.admissions.has(entry) || this.closed) return;
      this.pending = entry;
      try {
        const sent = Promise.resolve().then(send);
        await Promise.race([Promise.all([sent, serialized.promise]), done.promise]);
        done.resolve();
      } catch (error) {
        this.fail(error);
      } finally {
        this.pending = null;
      }
    });
    this.lane = operation;
    return done.promise.finally(finish);
  }
  serialize(message, written) {
    if (this.closed) throw Error('Prompt transport is closed');
    if (message.method !== 'session/prompt') return message;
    if (!this.pending || message.id === undefined) throw Error('ACP prompt has no admitted identity');
    if (message.params.messageId && message.params.messageId !== this.pending.clientMessageId) throw Error('ACP prompt identity conflicts with admission');
    const value = {...message, params: {...message.params, messageId: this.pending.clientMessageId}};
    const entry = this.pending;
    if (written) {
      entry.serialized.resolve(written.then(() => {entry.writeConfirmed = true;}));
    } else {
      entry.writeConfirmed = true;
      entry.serialized.resolve();
    }
    return value;
  }
  fail(error) {
    const wasClosed = this.closed;
    this.close(error);
    if (!wasClosed) this.onFailure?.(error);
  }
  close(error = undefined) {
    this.closed = true;
    const reason = error ?? Error('Prompt transport closed before serialization');
    for (const entry of this.admissions) {
      if (error || entry !== this.pending || !entry.writeConfirmed) entry.done.reject(reason);
    }
  }
}
