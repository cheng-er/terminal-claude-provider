import {randomUUID} from 'node:crypto';

export function wrapTerminalConnection(base, {stopTimeoutMs = 15000, generationFactory = randomUUID} = {}) {
  const listeners = new Set(), generations = new Map(), opening = new Set();
  const turns = new Map(), interrupts = new Map(), terminalIds = new Set();
  const acceptedTurns = new Map();
  const emit = event => listeners.forEach(listener => listener(event));

  function clearInterrupt(pending) {
    if (interrupts.get(pending.sessionId) !== pending) return false;
    clearTimeout(pending.timer);
    interrupts.delete(pending.sessionId);
    terminalIds.add(pending.wireId);
    return true;
  }

  function finishInterrupt(pending, event) {
    if (clearInterrupt(pending)) emit({...event, requestId: pending.requestId});
  }

  const unconfirmed = pending => finishInterrupt(pending, {
    type: 'request.failed', error: {message: 'Terminal stop was not confirmed', code: 'STOP_UNCONFIRMED'},
  });

  function stopReceivingTurns(sessionId) {
    clearTimeout(generations.get(sessionId)?.replay);
    generations.delete(sessionId);
  }

  function clearSession(sessionId) {
    stopReceivingTurns(sessionId);
    turns.delete(sessionId);
    acceptedTurns.delete(sessionId);
    const pending = interrupts.get(sessionId);
    if (pending) unconfirmed(pending);
  }

  function acceptTurn(event) {
    const {sessionId, turnId} = event;
    let state = turns.get(sessionId);
    if (!state) turns.set(sessionId, state = {active: new Set(), ended: new Set()});
    if (event.state === 'started') {
      if (state.active.has(turnId) || state.ended.has(turnId)) return;
      state.active.add(turnId);
    } else {
      const wasActive = state.active.delete(turnId);
      const accepted = acceptedTurns.get(sessionId);
      const wasAccepted = accepted?.delete(turnId);
      if (wasAccepted && !accepted.size) acceptedTurns.delete(sessionId);
      if (!wasActive && !wasAccepted) return;
      state.ended.add(turnId);
      if (state.ended.size > 512) state.ended.delete(state.ended.values().next().value);
      if (!wasActive) {
        emit({type: 'session.turn', sessionId, turnId, state: 'started'});
        if (turns.get(sessionId) !== state) return;
      }
    }
    const pending = interrupts.get(sessionId);
    if (pending?.turnId === turnId && event.state !== 'started' &&
        pending.generation === generations.get(sessionId)?.generation) pending.confirmed = true;
    emit(event);
    if (pending?.confirmed && pending.ack) finishInterrupt(pending, pending.ack);
  }

  function accept(event) {
    if (event.type === 'session.ready') {
      const candidate = [...opening].find(entry => entry.sessionId === event.sessionId && entry.requestId === event.requestId);
      if (candidate) {
        for (const entry of opening) if (entry.sessionId === event.sessionId) opening.delete(entry);
        clearSession(event.sessionId);
        generations.set(event.sessionId, candidate);
        candidate.replay = setTimeout(() => {
          if (generations.get(event.sessionId) !== candidate) return;
          const buffered = candidate.buffer;
          candidate.buffer = null;
          for (const item of buffered) {
            if (generations.get(event.sessionId) !== candidate) break;
            acceptTurn(item);
          }
        }, 0);
      }
    } else if (event.type === 'session.closed' || event.type === 'session.runtime_failed') {
      clearSession(event.sessionId);
    } else if (event.type === 'session.turn') {
      acceptTurn(event);
      return;
    } else if (event.type === 'session.prompt_result') {
      const {sessionId, result} = event;
      if (result?.type === 'turn' && typeof result.turnId === 'string') {
        turns.get(sessionId)?.ended.delete(result.turnId);
        let accepted = acceptedTurns.get(sessionId);
        if (!accepted) acceptedTurns.set(sessionId, accepted = new Set());
        accepted.add(result.turnId);
      }
    } else if (event.type === 'request.completed' || event.type === 'request.failed') {
      if (terminalIds.has(event.requestId)) return;
      const pending = [...interrupts.values()].find(entry => entry.wireId === event.requestId);
      if (pending) {
        if (event.type === 'request.failed') finishInterrupt(pending, event);
        else { pending.ack = event; if (pending.confirmed) finishInterrupt(pending, event); }
        return;
      }
      if (event.type === 'request.failed') {
        for (const candidate of opening) if (candidate.requestId === event.requestId) opening.delete(candidate);
      }
    }
    emit(event);
  }

  const unsubscribe = base.onEvent(accept);
  return {
    stopReceivingTurns,
    hasUnfinishedTurn(sessionId) {
      return (turns.get(sessionId)?.active.size ?? 0) > 0 || (acceptedTurns.get(sessionId)?.size ?? 0) > 0;
    },
    receive(event) {
      if (!['started', 'completed', 'failed', 'canceled'].includes(event.state) || typeof event.turnId !== 'string' ||
          !Number.isSafeInteger(event.sequence) || typeof event.generation !== 'string') {
        throw Error('Invalid terminal lifecycle event');
      }
      const current = generations.get(event.sessionId);
      const candidate = current?.generation === event.generation
        ? current : [...opening].find(entry => entry.sessionId === event.sessionId && entry.generation === event.generation);
      if (!candidate || candidate.generation !== event.generation || event.sequence <= candidate.sequence) return;
      candidate.sequence = event.sequence;
      const turn = {
        type: 'session.turn', sessionId: event.sessionId, turnId: event.turnId, state: event.state,
        ...(event.error ? {error: event.error} : {}),
      };
      if (candidate.buffer) candidate.buffer.push(turn);
      else acceptTurn(turn);
    },
    connection: {
      version: base.version,
      capabilities: base.capabilities,
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async send(input) {
        const {sessionId, requestId} = input;
        let candidate, pending;
        if (input.type === 'session.open') {
          const generation = generationFactory();
          candidate = {sessionId, generation, requestId, sequence: 0, buffer: [], replay: undefined};
          opening.add(candidate);
          input = {
            ...input,
            config: {
              ...input.config,
              env: {...input.config.env, TERMINAL_CHAT_FORMAL_PROVIDER: '1', TERMINAL_CHAT_LIFECYCLE_GENERATION: generation},
            },
          };
        } else if (input.type === 'session.interrupt') {
          if (interrupts.has(sessionId)) throw Error('Stop already pending');
          const turnId = [...(turns.get(sessionId)?.active ?? [])].at(-1) ??
            [...(acceptedTurns.get(sessionId) ?? [])].at(-1);
          const usedWireId = terminalIds.has(requestId) || [...interrupts.values()].some(entry => entry.wireId === requestId);
          const wireId = usedWireId ? randomUUID() : requestId;
          pending = {
            sessionId, requestId, wireId, turnId,
            generation: generations.get(sessionId)?.generation, confirmed: turnId === undefined,
          };
          pending.timer = setTimeout(() => unconfirmed(pending), stopTimeoutMs);
          interrupts.set(sessionId, pending);
          input = {...input, requestId: wireId};
        }
        try {
          await base.send(input);
        } catch (error) {
          if (candidate) opening.delete(candidate);
          if (pending) clearInterrupt(pending);
          throw error;
        }
      },
      async close() {
        unsubscribe();
        for (const pending of interrupts.values()) clearTimeout(pending.timer);
        for (const generation of generations.values()) clearTimeout(generation.replay);
        for (const col of [interrupts, terminalIds, generations, opening, turns, acceptedTurns, listeners]) col.clear();
        await base.close();
      },
    },
  };
}
