import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {versionsRpc, versionsSchema} from '../shared/versions-contract.ts';
import {readCleanupHistory} from './cleanup-history.mjs';
import {registerReadModel} from './diagnostic-outlet.ts';
import {
  matchesActivationRegistry, readCurrentCommit, readOrdinaryFdBytes, readOrdinaryJson,
} from './fs-read.mjs';
import {usesManagedShims} from './plugin-shims.mjs';

const RECORD_LIMIT = 1024 * 1024;
const LIST_LIMIT = 20;
const MAX_TS = 8640000000000000;
const commitPattern = /^[a-f0-9]{40}$/;
const preSwitch = ['export-settings', 'disable-old-plugin', 'stop-daemon', 'verify-writers-exited', 'snapshot-and-mark-maintenance'];
const postSwitch = ['verify-revision', 'import-settings', 'publish-projections', 'stop-management-daemon', 'commit-activation'];
const migrationSteps = new Map([
  ['migrate-plugin', [...preSwitch, 'clear-provider-override', 'start-management-daemon', 'remove-directory-plugin', 'install-git-plugin', ...postSwitch]],
  ['update-plugin', [...preSwitch, 'start-management-daemon', 'update-git-plugin', ...postSwitch]],
]);

const readBytes = file => readOrdinaryFdBytes(file, {maxBytes: RECORD_LIMIT}).bytes;
const readJson = file => readOrdinaryJson(file, {maxBytes: RECORD_LIMIT}).value;
const commitOrNull = value => typeof value === 'string' && commitPattern.test(value) ? value : null;
const reading = (value, reason) => value === null ? {value, reason} : {value, reason: null};

function readHotUpdateRows(stateRoot) {
  try {
    const rows = readJson(path.join(stateRoot, 'hot-update-history.json'));
    return Array.isArray(rows) ? rows : null;
  } catch (error) {
    return error?.code === 'ENOENT' ? [] : null;
  }
}

function displayHistory(rows) {
  const entries = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !['update', 'rollback'].includes(row.action)) continue;
    const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (!Number.isSafeInteger(at) || at < 0 || at > MAX_TS) continue;
    entries.push({at, action: row.action, fromCommit: commitOrNull(row.fromCommit), toCommit: commitOrNull(row.toCommit)});
  }
  return entries.sort((left, right) => right.at - left.at).slice(0, LIST_LIMIT);
}

export function readHotUpdateHistory(stateRoot) {
  const rows = readHotUpdateRows(stateRoot);
  return rows === null ? null : displayHistory(rows);
}

function readBackups(stateRoot, registry) {
  try {
    return readCleanupHistory(stateRoot, {limit: LIST_LIMIT, registry})
      .filter(entry => typeof entry.backupPath === 'string' && path.isAbsolute(entry.backupPath) && entry.backupPath.length <= 4096)
      .map(entry => ({
        id: entry.id, kind: 'cleanup', createdAt: entry.completedAt, itemCount: entry.cleanedCount,
        status: entry.status === 'partial' ? 'partial' : 'done', path: entry.backupPath,
      }));
  } catch {
    return null;
  }
}

function hotUpgradeReady(trusted, stateRoot) {
  try { if (usesManagedShims(trusted.pluginRoot)) return true; } catch {}
  try {
    const pointer = readJson(path.join(stateRoot, 'current-plugin.json'));
    return pointer?.v === 1 && typeof pointer.pluginRoot === 'string' && path.isAbsolute(pointer.pluginRoot) &&
      commitPattern.test(pointer.commit ?? '');
  } catch {
    return false;
  }
}

export function collectVersions(trusted) {
  const stateRoot = trusted?.protectedRoots?.[2];
  let permit = null;
  if (stateRoot) {
    try {
      const record = readJson(path.join(stateRoot, 'terminal-chat-activation.json'));
      if (matchesActivationRegistry(trusted, record)) permit = record;
    } catch {}
  }
  const commit = readCurrentCommit(trusted, readJson) ?? commitOrNull(permit?.commit);
  const installedAt = Number.isSafeInteger(permit?.committedAt) && permit.committedAt >= 0 && permit.committedAt <= MAX_TS
    ? permit.committedAt : null;
  const change = permit?.operation === 'migrate-plugin' ? 'installed' : permit?.operation === 'update-plugin' ? 'updated' : null;
  const latestChange = commit !== null && installedAt !== null ? change : null;
  const rows = stateRoot ? readHotUpdateRows(stateRoot) : null;
  const history = rows === null ? null : displayHistory(rows);
  const ready = stateRoot ? hotUpgradeReady(trusted, stateRoot) : false;
  const canHotRollback = ready && rows !== null && rows.some(
    row => row && typeof row === 'object' && row.action === 'update' && commitOrNull(row.fromCommit) !== null,
  );
  let maintenanceOk = false;
  if (!canHotRollback && latestChange && stateRoot) {
    try {
      const bytes = readBytes(path.join(stateRoot, 'terminal-chat-maintenance.json'));
      maintenanceOk = createHash('sha256').update(bytes).digest('hex') === permit.markerSha256;
    } catch {}
  }
  const rollback = canHotRollback ? 'available'
    : maintenanceOk ? (latestChange === 'updated' ? 'switched' : 'available') : null;
  return {
    commit: reading(commit, 'COMMIT_UNAVAILABLE'),
    installedAt: reading(installedAt, 'INSTALL_TIME_UNAVAILABLE'),
    rollback: reading(rollback, 'ROLLBACK_UNDETERMINED'),
    latestChange: reading(latestChange, 'CHANGE_RECORD_UNAVAILABLE'),
    backups: reading(stateRoot ? readBackups(stateRoot, trusted.registry) : null, 'BACKUP_RECORDS_UNAVAILABLE'),
    history: reading(history, 'HISTORY_UNAVAILABLE'),
    hotUpgradeReady: ready,
  };
}

export function registerVersionsReadModel(host, resolveRuntime) {
  registerReadModel(host, versionsRpc, versionsSchema, () => collectVersions(resolveRuntime()));
}

function readActivation(trusted, stateRoot) {
  const file = path.join(stateRoot, 'terminal-chat-activation.json');
  const record = readOrdinaryFdBytes(file, {optional: true, maxBytes: RECORD_LIMIT});
  if (!record) return null;
  const permit = JSON.parse(record.bytes.toString('utf8'));
  if (!matchesActivationRegistry(trusted, permit) || !commitOrNull(permit.commit) ||
      typeof permit.installPath !== 'string' || !path.isAbsolute(permit.installPath) ||
      path.relative(permit.installPath, trusted.pluginRoot) !== '' || !['migrate-plugin', 'update-plugin'].includes(permit.operation) ||
      typeof permit.evidence !== 'string' || !path.isAbsolute(permit.evidence) ||
      typeof permit.reviewHash !== 'string' || !/^[a-f0-9]{64}$/.test(permit.reviewHash)) throw new TypeError();
  return {permit, sha256: createHash('sha256').update(record.bytes).digest('hex')};
}

function offlineRollbackEvidence(activation, stateRoot, currentCommit) {
  const {permit, sha256} = activation;
  if (permit.commit !== currentCommit) return false;
  const marker = readBytes(path.join(stateRoot, 'terminal-chat-maintenance.json'));
  if (createHash('sha256').update(marker).digest('hex') !== permit.markerSha256) return false;
  const tx = readJson(path.join(permit.evidence, 'migration-transaction.json'));
  const steps = migrationSteps.get(permit.operation);
  return tx?.version === 1 && tx.status === 'applied' && tx.operation === permit.operation && tx.reviewHash === permit.reviewHash &&
    Array.isArray(tx.steps) && tx.steps.length === steps.length &&
    tx.steps.every((step, index) => step?.name === steps[index] && step.state === 'verified') &&
    tx.steps.at(-1).journal?.permitSha256 === sha256 &&
    !fs.lstatSync(path.join(permit.evidence, 'migration-rollback.json'), {throwIfNoEntry: false});
}

export function readRollbackPreview(trusted, checkedAt) {
  const stateRoot = trusted?.protectedRoots?.[2];
  let currentCommit = readCurrentCommit(trusted, readJson);
  const result = (state, source, code, targetCommit = null) => ({
    schemaVersion: 1, checkedAt, currentCommit, targetCommit, state, source, code,
  });
  const unknown = (source = 'none', code = 'HISTORY_UNAVAILABLE') => result('unknown', source, code);
  if (!stateRoot) return unknown('none', 'COMMIT_UNAVAILABLE');
  try {
    let activation;
    if (!currentCommit) {
      activation = readActivation(trusted, stateRoot);
      currentCommit = activation?.permit.commit ?? null;
      if (!currentCommit) return unknown('none', 'COMMIT_UNAVAILABLE');
    }
    if (fs.lstatSync(path.join(stateRoot, 'hot-update.lock'), {throwIfNoEntry: false})) return unknown('hot_history', 'HOT_UPDATE_LOCKED');
    const history = readOrdinaryJson(path.join(stateRoot, 'hot-update-history.json'), {optional: true, maxBytes: RECORD_LIMIT});
    const rows = history?.value;
    if (history && !Array.isArray(rows)) return unknown('hot_history');
    if (rows?.length) {
      const pointerCommit = readCurrentCommit({...trusted, pluginCommit: null}, readJson);
      if (!pointerCommit || pointerCommit !== currentCommit) return unknown('hot_history', 'HISTORY_TARGET_MISMATCH');
      let previous = null, targetCommit = null;
      for (const row of rows) {
        const from = commitOrNull(row?.fromCommit), to = commitOrNull(row?.toCommit);
        const at = typeof row?.at === 'string' ? Date.parse(row.at) : NaN;
        if (!['update', 'rollback'].includes(row?.action) || !from || !to || !Number.isSafeInteger(at) || at < 0) {
          return unknown('hot_history');
        }
        if (previous && previous !== from) return unknown('hot_history', 'HISTORY_TARGET_MISMATCH');
        if (row.action === 'update') targetCommit = from;
        previous = to;
      }
      if (previous !== pointerCommit) return unknown('hot_history', 'HISTORY_TARGET_MISMATCH');
      if (targetCommit === currentCommit) return result('already_target', 'hot_history', 'CURRENT_ALREADY_TARGET', targetCommit);
      if (targetCommit) return result('candidate', 'hot_history', null, targetCommit);
    }
    activation ??= readActivation(trusted, stateRoot);
    if (activation) return offlineRollbackEvidence(activation, stateRoot, currentCommit)
      ? result('offline_only', 'offline_transaction', null) : unknown('offline_transaction');
    return history ? result('unavailable', 'hot_history', 'ROLLBACK_UNAVAILABLE') : unknown();
  } catch {
    return unknown();
  }
}
