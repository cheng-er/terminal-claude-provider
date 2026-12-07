import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const validId = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const finalEnd = r => typeof r === 'string' && !!r && r !== 'clear' && r !== 'resume';
const identity = (file, row) => ({
  file, acpSessionId: row.acpSessionId ?? row.key, agentId: row.agentId ?? row.source?.agentId,
  terminalId: row.terminalId ?? row.target?.terminalId ?? row.source?.terminalId,
  runId: row.runId ?? row.target?.runId ?? row.source?.runId, state: row.state,
});

export function inspectRegistry(directory, frozenEvidence = new Map()) {
  const root = path.resolve(directory);
  const result = {registry: root, closeTimeout: [], unfinishedTakeover: [], badJson: [], quarantinedEvidence: []};
  const bindings = new Map(), canonical = new Map(), runs = new Map(), rootJson = new Map();
  const managedRows = [], deliveryLedgers = [], unsettled = new Set(), unsettledDelivery = [];
  let bindingsDigest, bindingsState;

  function walk(dir, quarantined = false) {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name), file = path.relative(root, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) { result.badJson.push({file, error: 'Symbolic path cannot be checked safely'}); continue; }
      if (entry.isDirectory()) { walk(full, quarantined || file === 'interaction-corrupt'); continue; }
      if (entry.isFile() && (quarantined || /^bindings\.json\.corrupt-[a-f0-9-]+$/.test(file))) { result.quarantinedEvidence.push({file}); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      let row, bytes;
      try { bytes = fs.readFileSync(full); row = JSON.parse(bytes); }
      catch (e) { if (!(e instanceof SyntaxError)) throw e; result.badJson.push({file, error: e.message}); continue; }
      if (file === 'bindings.json') {
        if (row?.v !== 1 || !isObj(row.bindings)) { result.badJson.push({file, error: 'Invalid bindings record shape'}); continue; }
        bindingsDigest = hash(bytes); bindingsState = row;
        for (const [id, b] of Object.entries(row.bindings)) if (b?.managed !== true) bindings.set(id, b);
      } else {
        if (!file.includes('/')) rootJson.set(file, row);
        if (row?.terminalId && file === row.terminalId + '.json' && !row.managedAgentId && !row.managedSessionId) canonical.set(row.terminalId, {row, digest: hash(bytes)});
        else if (row?.runId && file === 'runs/' + row.runId + '.json') runs.set(row.runId, {row, digest: hash(bytes)});
      }
      if (/^(delivery|delivery-replay)\/[^/]+\.json$/.test(file)) deliveryLedgers.push({file, runId: path.basename(file, '.json'), row});
      if (row?.pendingSessionStart) result.unfinishedTakeover.push({...identity(file, row), reasons: ['pending-session-start']});
      if (!file.startsWith('managed/') && !file.startsWith('takeover/')) continue;
      if (!isObj(row) || typeof row.state !== 'string') { result.badJson.push({file, error: 'Invalid managed/takeover record shape'}); continue; }
      if (file.startsWith('managed/')) { managedRows.push(row); if (row.state === 'close-timeout') result.closeTimeout.push(identity(file, row)); continue; }
      const rec = row.recovery ?? {}, restored = rec.inPlaceRestored === true || rec.hiddenRestartCompleted === true;
      const reasons = [
        row.state !== 'done' && !restored && 'not-done-or-restored',
        row.pendingVisibleExit === true && 'pending-visible-exit',
        rec.mode === 'preparing-hidden-restart' && 'preparing-hidden-restart',
        rec.hiddenRestartReady === true && rec.hiddenRestartCompleted !== true && 'hidden-restart-not-completed',
        row.terminalVisible === true && row.visibleExited !== true && !restored && 'active-visible-run',
        row.currentVisible?.sessionId && row.currentVisible.sessionId !== row.source?.sessionId && 'current-visible-session-differs-from-source',
        rec.restoredSource?.sessionId && rec.restoredSource.sessionId !== row.source?.sessionId && 'restored-session-differs-from-source',
      ].filter(Boolean);
      if (reasons.length) result.unfinishedTakeover.push({...identity(file, row), reasons});
    }
  }
  if (fs.lstatSync(root).isSymbolicLink() || !fs.statSync(root).isDirectory()) throw Error('Registry must be an ordinary directory');
  walk(root);

  const archiveConfirmedOwner = runId => {
    if (!validId(runId) || bindingsState?.v !== 1 || !isObj(bindingsState.bindings) || (bindingsState.history !== undefined && !Array.isArray(bindingsState.history))) return null;
    let ownerId = runId, reg = runs.get(runId)?.row;
    if (reg === undefined && runId.endsWith('-exit')) { ownerId = runId.slice(0, -5); reg = runs.get(ownerId)?.row; }
    if (!reg || reg.v !== 1 || reg.runId !== ownerId || !validId(reg.terminalId) || reg.ended !== true || !finalEnd(reg.endReason)) return null;
    let confirmed = false;
    for (const [tid, b] of Object.entries(bindingsState.bindings)) if (b?.runId === ownerId) { if (tid !== reg.terminalId || b.archived !== true) return null; confirmed = true; }
    for (const b of bindingsState.history ?? []) if (b?.runId === ownerId) { if (b.terminalId !== reg.terminalId || b.archived !== true) return null; confirmed = true; }
    const cur = rootJson.get(reg.terminalId + '.json');
    if (cur && (cur.v !== 1 || cur.terminalId !== reg.terminalId || !cur.runId || (cur.runId === ownerId && (cur.ended !== true || !finalEnd(cur.endReason))))) return null;
    for (const b of managedRows) if (b.runId === ownerId) { if (b.terminalId !== reg.terminalId || b.state !== 'archived' || b.nativeArchived !== true) return null; confirmed = true; }
    return confirmed ? reg.terminalId : null;
  };
  const now = Date.now();
  const entrySettled = (item, ok) => ['delivered', 'expired', 'cancelled'].includes(item?.state) ||
    (ok && (item?.state === 'unverified' || (item?.state === 'verifying' && Number.isFinite(item?.verifyDeadline) && item.verifyDeadline < now)));
  for (const {file, runId, row} of deliveryLedgers) {
    const ownerTerminal = archiveConfirmedOwner(runId);
    const ok = ownerTerminal !== null && row?.v === 1 && (row.runId === undefined || row.runId === runId) && (row.terminalId === undefined || row.terminalId === ownerTerminal);
    const bad = !Array.isArray(row?.entries) ? ['invalid-entries'] : [...new Set(row.entries.filter(item =>
      !entrySettled(item, ok && (item?.runId === undefined || item.runId === runId || archiveConfirmedOwner(item.runId) !== null)),
    ).map(item => typeof item?.state === 'string' ? item.state : 'invalid'))];
    if (bad.length) { unsettled.add(runId); unsettledDelivery.push({file, runId, terminalId: row?.terminalId, states: bad}); }
  }
  const blocked = [], frozen = [];
  for (const id of new Set([...bindings.keys(), ...canonical.keys()])) {
    const b = bindings.get(id), reg = canonical.get(id), run = runs.get(b?.runId), proof = frozenEvidence.get(id);
    if (b?.archived === true && reg?.row.ended === true && run?.row.ended === true && reg.row.runId === b.runId &&
        run.row.terminalId === id && reg.row.sessionId && run.row.sessionId === reg.row.sessionId && !run.row.managedAgentId && !run.row.managedSessionId &&
        !unsettled.has(b.runId) && proof?.ownerActive === false && proof.terminalPresent === false &&
        typeof b.agentId === 'string' && b.agentId && proof.agentId === b.agentId && proof.runId === b.runId &&
        proof.bindingsDigest === bindingsDigest && proof.registrationDigest === reg.digest && proof.runDigest === run.digest) frozen.push(id);
    else blocked.push(id);
  }
  for (const [runId, {row}] of runs) if (!row.managedAgentId && !row.managedSessionId && bindings.get(row.terminalId)?.runId !== runId) blocked.push('runs/' + runId + '.json');
  if (frozen.length) result.frozenLegacy = frozen;
  if (blocked.length) result.unverifiedLegacy = blocked;
  if (unsettledDelivery.length) result.unsettledDelivery = unsettledDelivery;
  result.counts = {
    closeTimeout: result.closeTimeout.length, unfinishedTakeover: result.unfinishedTakeover.length,
    badJson: result.badJson.length, quarantinedEvidence: result.quarantinedEvidence.length,
    ...(blocked.length ? {unverifiedLegacy: blocked.length} : {}),
    ...(unsettledDelivery.length ? {unsettledDelivery: unsettledDelivery.length} : {}),
  };
  result.safe = !blocked.length && !unsettledDelivery.length && !result.closeTimeout.length && !result.unfinishedTakeover.length && !result.badJson.length;
  return result;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 try{if(process.argv.length!==3)throw Error('Usage: node tools/rollback-preflight.mjs <registry-directory>');const result=inspectRegistry(process.argv[2]);console.log(JSON.stringify(result,null,2));process.exitCode=result.safe?0:1;}
 catch(e){console.error(JSON.stringify({safe:false,error:e.message}));process.exitCode=2;}
}
