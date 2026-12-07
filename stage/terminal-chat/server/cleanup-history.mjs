import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {cleanupActionCodeSchema} from '../shared/cleanup-contract.ts';
import {insideRoot, ordinaryDirStat, ordinaryFileStat, readOrdinaryJson} from './fs-read.mjs';
export {insideRoot, ordinaryDirStat, ordinaryFileStat, readOrdinaryJson};

const identifierPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const isObj = v => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isNonNeg = v => Number.isSafeInteger(v) && v >= 0;

function safeJson(file, maxBytes = 1024 * 1024) {
  try {
    return readOrdinaryJson(file, {maxBytes}).value;
  } catch { return null; }
}

function validMeta(meta, runDir, id) {
  if (!isObj(meta) || Object.keys(meta).sort().join(',') !== 'actionCount,backupDir,cleanedCount,completedAt,id,mode,reviewHash,v') {
    return null;
  }
  if (meta.v !== 1 || meta.id !== id || !identifierPattern.test(meta.id) ||
      !isNonNeg(meta.completedAt) || !isNonNeg(meta.cleanedCount) || !isNonNeg(meta.actionCount) ||
      !digestPattern.test(meta.reviewHash ?? '') || typeof meta.backupDir !== 'string' || !path.isAbsolute(meta.backupDir) ||
      !['online-running', 'online-stopped'].includes(meta.mode) ||
      path.resolve(meta.backupDir) !== path.resolve(path.join(runDir, 'backup')) || !insideRoot(runDir, meta.backupDir)) {
    return null;
  }
  return {id: meta.id, completedAt: meta.completedAt, cleanedCount: meta.cleanedCount, backupPath: meta.backupDir, status: 'done'};
}

function validPartial(runDir, id) {
  const partial = safeJson(path.join(runDir, 'partial.json'));
  if (!isObj(partial) || Object.keys(partial).sort().join(',') !== 'backupPath,cleanedKeys,completedAt,id,remainingKeys,v') return null;
  if (partial.v !== 1 || partial.id !== id || !isNonNeg(partial.completedAt) ||
      !Array.isArray(partial.cleanedKeys) || !Array.isArray(partial.remainingKeys) ||
      ![...partial.cleanedKeys, ...partial.remainingKeys].every(key => digestPattern.test(key)) ||
      partial.backupPath !== path.join(runDir, 'backup')) return null;
  return {id, completedAt: partial.completedAt, cleanedCount: partial.cleanedKeys.length, backupPath: partial.backupPath, status: 'partial'};
}

const actionKey = action => JSON.stringify([
  action.class, action.action === 'end-run-current' ? action.summary?.sameAs ?? action.path : action.path, action.id,
]);

function preparedActionLanded(registry, backupPath, entry) {
  if (!registry || typeof entry.path !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(entry.path) || entry.path.includes('..') ||
      path.isAbsolute(entry.path) || !digestPattern.test(entry.beforeSha256 ?? '') ||
      (entry.afterSha256 !== null && !digestPattern.test(entry.afterSha256 ?? '')) ||
      entry.beforeSha256 === entry.afterSha256) return false;
  try {
    ordinaryFileStat(path.join(backupPath, 'objects', entry.beforeSha256 + '.bin'));
    const target = path.join(registry, entry.path);
    if (!ordinaryDirStat(path.dirname(target))) return false;
    try { fs.lstatSync(target); } catch (error) { return error?.code === 'ENOENT' && entry.afterSha256 === null; }
    ordinaryFileStat(target, {maxBytes: 1024 * 1024});
    return entry.afterSha256 !== null && createHash('sha256').update(fs.readFileSync(target)).digest('hex') === entry.afterSha256;
  } catch { return false; }
}

function journalFallback(runDir, id, registry) {
  const journalFile = path.join(runDir, 'journal.json');
  const journal = safeJson(journalFile);
  if (!isObj(journal) || Object.keys(journal).some(key => !['version', 'reviewHash', 'status', 'entries'].includes(key)) ||
      journal.version !== 1 || !['done', 'applying'].includes(journal.status) || !digestPattern.test(journal.reviewHash ?? '') ||
      !Array.isArray(journal.entries) || journal.entries.some(e => !e || !['pending', 'prepared', 'applied'].includes(e.state))) {
    return null;
  }
  const backupPath = path.join(runDir, 'backup');
  if (!ordinaryDirStat(backupPath)) return null;
  const preview = safeJson(path.join(backupPath, 'preview.json'));
  const actions = preview?.version === 1 && preview.reviewHash === journal.reviewHash && Array.isArray(preview.actions) &&
    preview.actions.every(isObj) ? preview.actions : null;
  const completedAt = Math.trunc(fs.lstatSync(journalFile).mtimeMs);
  if (journal.status === 'done') {
    return actions ? {id, completedAt, cleanedCount: new Set(actions.map(actionKey)).size, backupPath, status: 'done'} : null;
  }
  const matched = actions?.length === journal.entries.length && journal.entries.every((entry, i) =>
    entry.path === actions[i].path && entry.action === actions[i].action &&
    entry.beforeSha256 === actions[i].beforeSha256 && entry.afterSha256 === actions[i].afterSha256);
  const groups = new Map(), preparedRuns = new Set();
  if (matched) {
    for (const [i, entry] of journal.entries.entries()) {
      if (entry.action === 'end-run' && entry.state !== 'pending') preparedRuns.add(actionKey(actions[i]));
    }
  }
  let anyLanded = false;
  for (const [i, entry] of journal.entries.entries()) {
    const action = matched ? actions[i] : null;
    const key = action ? actionKey(action) : entry.path;
    const prepared = action && (entry.state === 'prepared' || entry.action === 'end-run-current' && preparedRuns.has(key));
    const landed = entry.state === 'applied' || Boolean(prepared && preparedActionLanded(registry, backupPath, entry));
    anyLanded ||= landed;
    if (!action && entry.action === 'end-run-current') continue;
    groups.set(key, (groups.get(key) ?? true) && landed);
  }
  return anyLanded ? {id, completedAt, cleanedCount: [...groups.values()].filter(Boolean).length, backupPath, status: 'partial'} : null;
}

export function readCleanupHistory(stateRoot, {limit = 20, registry} = {}) {
  const runsDir = path.join(stateRoot, 'cleanup', 'runs');
  let names;
  try {
    if (!ordinaryDirStat(runsDir)) return [];
    names = fs.readdirSync(runsDir);
  } catch { return []; }
  const entries = [];
  for (const name of names) {
    if (!identifierPattern.test(name)) continue;
    const runDir = path.join(runsDir, name);
    if (!ordinaryDirStat(runDir)) continue;
    let entry;
    try {
      entry = validMeta(safeJson(path.join(runDir, 'meta.json')), runDir, name) ??
        validPartial(runDir, name) ?? journalFallback(runDir, name, registry);
    } catch { continue; }
    if (entry && isNonNeg(entry.cleanedCount)) entries.push(entry);
  }
  entries.sort((left, right) => right.completedAt - left.completedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return entries.slice(0, Math.max(0, limit));
}

const previewLimit = 4 * 1024 * 1024;
const digest = value => typeof value === 'string' && digestPattern.test(value);
const backupJson = (dir, file) => readOrdinaryJson(path.join(dir, file), {optional: true, maxBytes: previewLimit});

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (isObj(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function validBackupAction(action) {
  return isObj(action) && action.root === 'registry' && typeof action.class === 'string' && action.class.length > 0 &&
    typeof action.id === 'string' && typeof action.path === 'string' && /^[a-zA-Z0-9_./-]+$/.test(action.path) &&
    !action.path.includes('..') && !path.isAbsolute(action.path) && cleanupActionCodeSchema.safeParse(action.action).success &&
    digest(action.beforeSha256) && (action.afterSha256 === null || digest(action.afterSha256)) &&
    action.beforeSha256 !== action.afterSha256 && isObj(action.summary);
}

function backupGroups(actions, entries) {
  const groups = new Map();
  for (const [i, action] of actions.entries()) {
    const entry = entries[i];
    if (!validBackupAction(action) || !['pending', 'prepared', 'applied'].includes(entry?.state) ||
        !isDeepStrictEqual(entry, {
          path: action.path, action: action.action, beforeSha256: action.beforeSha256, afterSha256: action.afterSha256,
          ...(action.action === 'end-run' && isObj(action.summary.pointer) ? {pointer: action.summary.pointer} : {}),
          ...(action.action === 'mark-attachment-verified' && isObj(action.summary.host) ? {host: action.summary.host} : {}),
          state: entry.state,
        })) throw new TypeError();
    const target = action.action === 'end-run-current' ? action.summary.sameAs : action.path;
    const key = createHash('sha256').update(canonical({class: action.class, root: action.root, path: target, id: action.id})).digest('hex');
    const group = groups.get(key) ?? [];
    group.push({action: action.action, state: entry.state});
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.some(entry => entry.action === 'end-run' || entry.action === 'end-run-current')) {
      if (group.length !== 2 || group[0].action !== 'end-run' || group[1].action !== 'end-run-current') throw new TypeError();
    }
  }
  return groups;
}

export function readCleanupBackupPreview(stateRoot, id) {
  const result = (status, code, completedAt = null, outcome = 'unknown', cleanedCount = null, updateCount = null, deleteCount = null) => ({
    schemaVersion: 1, id, status, completedAt, outcome, cleanedCount, updateCount, deleteCount, code,
  });
  const unavailable = () => result('unavailable', 'BACKUP_UNAVAILABLE');
  const invalid = () => result('invalid', 'BACKUP_RECORD_INVALID');
  if (typeof id !== 'string' || !identifierPattern.test(id)) return invalid();
  if (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot)) return unavailable();
  try {
    const cleanup = path.join(stateRoot, 'cleanup'), runs = path.join(cleanup, 'runs');
    const run = path.join(runs, id), backup = path.join(run, 'backup');
    for (const dir of [stateRoot, cleanup, runs, run, backup]) {
      if (!fs.lstatSync(dir, {throwIfNoEntry: false})) return unavailable();
      if (!ordinaryDirStat(dir, {walkAncestors: true})) return invalid();
    }
    const metaFile = backupJson(run, 'meta.json'), partialFile = backupJson(run, 'partial.json');
    const journalFile = backupJson(run, 'journal.json'), previewFile = backupJson(backup, 'preview.json');
    if (!journalFile || !previewFile) return unavailable();
    const journal = journalFile.value, preview = previewFile.value;
    if (!isObj(journal) || Object.keys(journal).sort().join(',') !== 'entries,reviewHash,status,version' ||
        journal.version !== 1 || !['done', 'applying'].includes(journal.status) || !digest(journal.reviewHash) ||
        !isObj(preview) || preview.version !== 1 || preview.reviewHash !== journal.reviewHash ||
        !Array.isArray(preview.actions) || !preview.actions.length || !Array.isArray(preview.untouched) || preview.untouched.length ||
        !Array.isArray(journal.entries) || journal.entries.length !== preview.actions.length ||
        createHash('sha256').update(canonical({version: 1, actions: preview.actions, untouched: preview.untouched})).digest('hex') !== journal.reviewHash) {
      return invalid();
    }
    const groups = backupGroups(preview.actions, journal.entries);
    let completedAt, cleanedCount, outcome;
    if (journal.status === 'done') {
      if (partialFile || journal.entries.some(entry => entry.state !== 'applied')) return invalid();
      const meta = metaFile ? validMeta(metaFile.value, run, id) : null;
      if (metaFile && (!meta || metaFile.value.reviewHash !== journal.reviewHash ||
          metaFile.value.actionCount !== preview.actions.length || meta.cleanedCount !== groups.size)) return invalid();
      completedAt = meta?.completedAt ?? Math.trunc(journalFile.stat.mtimeMs);
      cleanedCount = groups.size;
      outcome = 'done';
    } else {
      if (metaFile) return invalid();
      if (!partialFile) {
        const applied = [...groups.values()].filter(group => group.every(entry => entry.state === 'applied')).length;
        if (!journal.entries.some(entry => entry.state === 'applied')) return unavailable();
        completedAt = Math.trunc(journalFile.stat.mtimeMs);
        cleanedCount = applied;
        outcome = 'partial';
      } else {
        const partial = partialFile.value;
        if (!isObj(partial) || Object.keys(partial).sort().join(',') !== 'backupPath,cleanedKeys,completedAt,id,remainingKeys,v' ||
            partial.v !== 1 || partial.id !== id || typeof partial.backupPath !== 'string' || !path.isAbsolute(partial.backupPath) ||
            path.resolve(partial.backupPath) !== path.resolve(backup) || !isNonNeg(partial.completedAt) ||
            !Array.isArray(partial.cleanedKeys) || !Array.isArray(partial.remainingKeys)) return invalid();
        const keys = new Set([...partial.cleanedKeys, ...partial.remainingKeys]);
        if (keys.size !== groups.size || keys.size !== partial.cleanedKeys.length + partial.remainingKeys.length ||
            [...keys].some(key => !groups.has(key)) || partial.cleanedKeys.some(key => groups.get(key).every(entry => entry.state === 'pending'))) return invalid();
        completedAt = partial.completedAt;
        cleanedCount = partial.cleanedKeys.length;
        outcome = 'partial';
      }
    }
    if (!isNonNeg(completedAt) || completedAt > 8640000000000000) return invalid();
    const deletes = preview.actions.filter(action => action.afterSha256 === null).length;
    return result('metadata_verified', null, completedAt, outcome, cleanedCount, preview.actions.length - deletes, deletes);
  } catch {
    return invalid();
  }
}
