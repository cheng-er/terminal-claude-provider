import fs from 'node:fs';
import path from 'node:path';
import {matchesStartingRegistration, validManagedSessionId, validRegistrationId} from './registration.mjs';

export function legacyOperationBlocks(directory, sid) {
  if (!validManagedSessionId(sid)) return false;
  const folder = path.join(directory, 'takeover'), file = path.join(folder, sid + '.json');
  try {
    if (!fs.lstatSync(folder).isDirectory() || !fs.lstatSync(file).isFile()) return true;
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (row?.v !== 1 || row.key !== sid || !row.source) return true;
    const recovery = row.recovery ?? {}, restored = recovery.inPlaceRestored === true || recovery.hiddenRestartCompleted === true;
    if (!restored && (row.state !== 'done' || row.visibleExited === true || (row.terminalVisible === true && row.visibleExited !== true))) return true;
    if (row.pendingVisibleExit === true || row.pendingSessionStart || recovery.mode === 'preparing-hidden-restart' ||
        (recovery.hiddenRestartReady === true && recovery.hiddenRestartCompleted !== true)) return true;
    return [row.currentVisible, recovery.restoredSource].some(run => run?.sessionId && run.sessionId !== row.source.sessionId);
  } catch (error) { return error.code !== 'ENOENT'; }
}

export function currentManagedRun(directory, reg, {staged = false} = {}) {
  const {managedSessionId: sid, managedAgentId, runId, terminalId, workspaceId} = reg;
  if (!validManagedSessionId(sid) || ![managedAgentId, runId, terminalId].every(validRegistrationId) || typeof workspaceId !== 'string' || !workspaceId) return false;
  if (legacyOperationBlocks(directory, sid)) return false;
  let b;
  try { b = JSON.parse(fs.readFileSync(path.join(directory, 'managed', sid + '.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (staged) return matchesStartingRegistration(b, reg, {allowUnassignedTerminal: true});
  return !!b && b.acpSessionId === sid && b.agentId === managedAgentId &&
    b.runId === runId && b.terminalId === terminalId && (b.terminalWorkspaceId ?? b.workspaceId) === workspaceId;
}
