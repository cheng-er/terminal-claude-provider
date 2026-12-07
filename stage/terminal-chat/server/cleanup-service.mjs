import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {registerAction, registerReadModel} from './diagnostic-outlet.ts';
import {cleanupApplyRpc, cleanupPreviewDataSchema, cleanupPreviewRpc, cleanupSchemas} from '../shared/cleanup-contract.ts';
import {
  insideRoot, ordinaryDirStat, ordinaryFileStat, readCleanupHistory, readOrdinaryJson,
} from './cleanup-history.mjs';

const PREVIEW_TTL_MS = 10000;
const WORKER_TIMEOUT_MS = 30000;
const WORKER_EXIT_TIMEOUT_MS = 2000;
const workerFailed = {ok: false, code: 'WORKER_FAILED'};

export function resolveCleanupContext(resolveRuntime) {
  let trusted;
  try { trusted = resolveRuntime(); } catch { return null; }
  if (!trusted || !Array.isArray(trusted.protectedRoots)) return null;
  const stateRoot = trusted.protectedRoots[2];
  if (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot)) return null;
  let activation;
  try { activation = readOrdinaryJson(path.join(stateRoot, 'terminal-chat-activation.json')).value; } catch { return null; }
  if (!activation || activation.v !== 1 || activation.kind !== 'terminal-chat-activation' ||
      typeof activation.registry !== 'string' || !path.isAbsolute(activation.registry) ||
      path.relative(activation.registry, trusted.registry) !== '' || !ordinaryDirStat(trusted.registry, {walkAncestors: true}) ||
      typeof activation.home !== 'string' || !path.isAbsolute(activation.home)) return null;
  const agentsRoot = path.join(activation.home, 'agents');
  if (!ordinaryDirStat(agentsRoot, {walkAncestors: true})) return null;
  const cleanupRoot = path.join(stateRoot, 'cleanup');
  if (insideRoot(trusted.registry, cleanupRoot) || insideRoot(agentsRoot, cleanupRoot) ||
      insideRoot(cleanupRoot, trusted.registry) || insideRoot(cleanupRoot, agentsRoot)) return null;
  return {trusted, stateRoot, agentsRoot};
}

function releaseWorkerLocks(pid, registry, stateRoot) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const targets = [path.join(registry, 'coordinator.lock')];
  if (stateRoot) targets.push(path.join(stateRoot, 'cleanup', 'cleanup.lock'));
  for (const file of targets) {
    try {
      const before = ordinaryFileStat(file, {bigint: true});
      const matches = stat => stat.dev === before.dev && stat.ino === before.ino &&
        stat.mtimeNs === before.mtimeNs && stat.size === before.size && stat.isFile() && stat.nlink === 1n;
      const fd = fs.openSync(file, 'r');
      let row;
      try {
        if (!matches(fs.fstatSync(fd, {bigint: true}))) continue;
        row = JSON.parse(fs.readFileSync(fd, 'utf8'));
      } finally { fs.closeSync(fd); }
      if (row?.tool === 'plugin-cleanup' && row.pid === pid && typeof row.token === 'string' && row.token &&
          matches(ordinaryFileStat(file, {bigint: true}))) fs.unlinkSync(file);
    } catch {}
  }
}

export function spawnCleanupWorker(input, {timeoutMs = WORKER_TIMEOUT_MS, workerPath} = {}) {
  return new Promise(resolve => {
    let child, timer, settled = false;
    const finish = async value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let exited = child.exitCode !== null || child.signalCode !== null;
      if (!exited) {
        let exitTimer, onExit;
        const waiting = new Promise(done => {
          onExit = () => done(true);
          child.once('exit', onExit);
          child.once('close', onExit);
          exitTimer = setTimeout(() => done(false), WORKER_EXIT_TIMEOUT_MS);
        });
        try { child.kill(); } catch {}
        exited = await waiting;
        clearTimeout(exitTimer);
        child.removeListener('exit', onExit);
        child.removeListener('close', onExit);
      }
      if (exited) { try { releaseWorkerLocks(child.pid, input.registry, input.stateRoot); } catch {} }
      else if (value.ok === true) value = workerFailed;
      resolve(value);
    };
    try {
      const env = process.versions.electron ? {...process.env, ELECTRON_RUN_AS_NODE: '1'} : process.env;
      const opts = {stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env};
      if (typeof workerPath === 'string' && workerPath.length > 0) {
        child = spawn(process.execPath, [workerPath], opts);
      } else if (typeof input?.pluginRoot === 'string' && path.isAbsolute(input.pluginRoot)) {
        const candidate = path.join(input.pluginRoot, 'maintenance', 'worker.mjs');
        ordinaryFileStat(candidate);
        child = spawn(process.execPath, [candidate], opts);
      } else if (typeof import.meta.dirname === 'string' && import.meta.dirname.length > 0) {
        child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'maintenance', 'worker.mjs')], opts);
      } else {
        throw new TypeError('WORKER_PATH_UNAVAILABLE');
      }
    } catch {
      resolve(workerFailed);
      return;
    }
    timer = setTimeout(() => finish({ok: false, code: 'WORKER_TIMEOUT'}), timeoutMs);
    timer.unref?.();
    child.once('message', msg => finish(msg && typeof msg === 'object' ? msg : workerFailed));
    child.on('error', () => finish(workerFailed));
    child.once('exit', () => finish(workerFailed));
    const {pluginRoot: _ignored, ...payload} = input ?? {};
    try { child.send(payload, error => { if (error) finish(workerFailed); }); }
    catch { finish(workerFailed); }
  });
}

export function createCleanupHandlers({resolveRuntime, spawnWorker = spawnCleanupWorker, now = Date.now}) {
  let cache = null, inflight = null, currentKey = null, generation = 0;
  const reset = () => { generation++; cache = null; inflight = null; };
  const context = () => {
    const resolved = resolveCleanupContext(resolveRuntime);
    const key = resolved ? [resolved.trusted.registry, resolved.agentsRoot, resolved.stateRoot].join('|').toLowerCase() : null;
    if (key !== currentKey) { currentKey = key; reset(); }
    if (!resolved) throw new Error('CLEANUP_UNAVAILABLE');
    return {resolved, key};
  };
  const withHistory = (resolved, value) => ({
    ...value, history: readCleanupHistory(resolved.stateRoot, {registry: resolved.trusted.registry}),
  });

  async function preview(input = {}) {
    const {resolved, key} = context();
    const refresh = input?.refresh === true;
    if (!refresh && cache && cache.key === key && now() - cache.at < PREVIEW_TTL_MS) return withHistory(resolved, cache.value);
    if (refresh) generation++;
    if (refresh || inflight?.key !== key) {
      const started = generation;
      const promise = (async () => {
        const res = await spawnWorker({
          op: 'preview', pluginRoot: resolved.trusted.pluginRoot, registry: resolved.trusted.registry, agentsRoot: resolved.agentsRoot,
        });
        if (!res?.ok || !res.preview) return null;
        if (started === generation) cache = {key, at: now(), value: res.preview};
        return res.preview;
      })().finally(() => { if (started === generation) inflight = null; });
      inflight = {key, promise};
    }
    const value = await inflight.promise;
    if (!value) throw new Error('CLEANUP_PROBE_FAILED');
    return withHistory(resolved, value);
  }

  async function apply(input) {
    const {resolved, key} = context();
    if (!cache || cache.key !== key || cache.value?.reviewHash !== input.reviewHash) return {ok: false, code: 'STALE_PREVIEW'};
    let response;
    try {
      response = await spawnWorker({
        op: 'apply', pluginRoot: resolved.trusted.pluginRoot, registry: resolved.trusted.registry,
        agentsRoot: resolved.agentsRoot, stateRoot: resolved.stateRoot, reviewHash: input.reviewHash,
        selectedKeys: input.selectedKeys, serviceRunning: cache.value.serviceRunning,
      });
    } finally { reset(); }
    if (!response || typeof response !== 'object') return {ok: false, code: 'APPLY_FAILED'};
    if (response.ok === true) return response;
    if (typeof response.code === 'string' && cleanupSchemas.apply.output.safeParse(response).success) return response;
    return {ok: false, code: 'APPLY_FAILED'};
  }

  return {preview, apply, reset};
}

export function registerCleanupReadingsAndActions(host, resolveRuntime) {
  const handlers = createCleanupHandlers({resolveRuntime});
  registerReadModel(host, cleanupPreviewRpc, cleanupPreviewDataSchema, handlers.preview);
  registerAction(host, cleanupApplyRpc, cleanupSchemas.apply, handlers.apply);
  return handlers;
}
