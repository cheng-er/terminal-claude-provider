import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile, execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {emitDiagnostic} from './diagnostic-outlet.ts';
import {ordinaryFileStat} from './fs-read.mjs';

const run = promisify(execFile);
const fileTimeEpoch = 504911232000000000n;
const unixEpoch = 621355968000000000n;
export const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff;
const digits = value => typeof value === 'string' && /^\d+$/.test(value);

export function systemPowerShell() {
  const file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!/^[a-z]:[\\/]/i.test(file) || !path.isAbsolute(file) || !fsSync.statSync(file).isFile() ||
      fsSync.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) throw Error('System PowerShell unavailable');
  return file;
}

const psArgs = pid => [
  '-NoProfile', '-NonInteractive', '-Command',
  `[Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)`,
];
const psOpts = {encoding: 'utf8', windowsHide: true, timeout: 5000};
const startField = stat => stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
const checked = value => { if (!digits(value)) throw Error('Owner process creation time unavailable'); return value; };

async function queryCreated(pid) {
  if (process.platform === 'win32') return checked((await run(systemPowerShell(), psArgs(pid), psOpts)).stdout.trim());
  return checked(startField(await fs.readFile('/proc/' + pid + '/stat', 'utf8')));
}

function queryCreatedSync(pid) {
  return checked(process.platform === 'win32'
    ? execFileSync(systemPowerShell(), psArgs(pid), {...psOpts, stdio: ['ignore', 'pipe', 'pipe']}).trim()
    : startField(fsSync.readFileSync('/proc/' + pid + '/stat', 'utf8')));
}

function expectedCreation(owner) {
  if (digits(owner.processCreated)) return {ticks: BigInt(owner.processCreated), precision: 1n};
  if (process.platform !== 'win32' || typeof owner.createdAt !== 'string') return null;
  if (/^\d{17,18}$/.test(owner.createdAt)) return {ticks: BigInt(owner.createdAt) + fileTimeEpoch, precision: 1n};
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,7}))?(?:Z|[+-]\d\d:\d\d)$/i.exec(owner.createdAt);
  const millis = Date.parse(owner.createdAt);
  if (!iso || !Number.isFinite(millis)) return null;
  const fraction = (iso[1] ?? '').padEnd(7, '0');
  return {ticks: BigInt(millis) * 10000n + unixEpoch + BigInt(fraction.slice(3)), precision: 10n ** BigInt(7 - (iso[1]?.length ?? 0))};
}

const matches = (expected, observed) => !digits(observed) || expected.ticks / expected.precision === BigInt(observed) / expected.precision;
const defaultLog = () => emitDiagnostic('PROBE_FAILED');

export function processPresence(pid, kill = pid => process.kill(pid, 0), onError = () => {}) {
  if (!validPid(pid)) return null;
  try { kill(pid); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; onError(error); return null; }
}

export function createProcessIdentity({query = queryCreated, kill = pid => process.kill(pid, 0), log = defaultLog} = {}) {
  const cache = new Map(), killErrors = new Set();
  const present = (pid, logger) => processPresence(pid, kill, error => {
    if (!killErrors.has(pid)) {
      killErrors.add(pid);
      logger('interaction-owner-liveness-unavailable', {pid, code: error.code ?? 'QUERY_FAILED'});
    }
  });
  const entry = (pid, logger = log) => {
    if (!validPid(pid)) throw Error('Invalid owner PID');
    if (cache.has(pid)) return cache.get(pid);
    const row = {value: undefined};
    cache.set(pid, row);
    row.ready = Promise.resolve().then(() => query(pid)).then(value => {
      if (typeof value !== 'string' || !value) throw Error('Owner process creation time unavailable');
      return row.value = value;
    }).catch(error => {
      if (cache.get(pid) === row) cache.delete(pid);
      logger('interaction-owner-identity-unavailable', {pid, code: error.code ?? 'QUERY_FAILED'});
      return null;
    });
    return row;
  };
  return {
    read: (pid, logger) => entry(pid, logger).ready,
    cached: (pid, logger) => entry(pid, logger).value,
    peek: pid => cache.get(pid)?.value,
    alive(owner, logger = log) {
      const status = present(owner.pid, logger);
      if (status === false) { cache.delete(owner.pid); killErrors.delete(owner.pid); return false; }
      const expected = expectedCreation(owner);
      return status === null || !expected ? true : matches(expected, entry(owner.pid, logger).value);
    },
    async confirm(owner, logger = log) {
      const status = present(owner.pid, logger);
      if (status !== true) return status !== false;
      const expected = expectedCreation(owner);
      if (!expected) return true;
      try {
        const observed = owner.pid === process.pid && query === queryCreated
          ? await entry(owner.pid, logger).ready : await query(owner.pid);
        return matches(expected, observed);
      } catch { return present(owner.pid, logger) !== false; }
    },
  };
}

const identities = createProcessIdentity();
export const processCreated = (pid, log) => identities.read(pid, log);
export const cachedProcessCreated = (pid, log) => identities.cached(pid, log);
export const peekProcessCreated = pid => identities.peek(pid);
export const ownerProcessAlive = (owner, log) => identities.alive(owner, log);
export const confirmOwnerProcessAlive = (owner, log) => identities.confirm(owner, log);

export function confirmOwnerProcessAliveSync(owner) {
  const status = processPresence(owner.pid);
  if (status !== true) return status !== false;
  const expected = expectedCreation(owner);
  if (!expected) return true;
  try { return matches(expected, queryCreatedSync(owner.pid)); }
  catch { return processPresence(owner.pid) !== false; }
}

export const sameLockFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino && Boolean(a && b);
export const sameLockSnapshot = (a, b) => sameLockFile(a, b) && a.mtimeNs === b.mtimeNs && a.size === b.size;

export function fileLockSnapshot(file) {
  const stat = fsSync.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw Error('Unsafe lock file: ' + file);
  try {
    const raw = fsSync.readFileSync(file);
    if (!sameLockSnapshot(stat, fsSync.lstatSync(file, {bigint: true, throwIfNoEntry: false}))) return null;
    let owner;
    try { owner = JSON.parse(raw); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    return {stat, raw, owner};
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export const sameFileLockOwner = (a, b) => Boolean(a && b) &&
  ['pid', 'token', 'processCreated', 'createdAt'].every(key => a[key] === b[key]);
export const ownsFileLock = (file, owner) => sameFileLockOwner(fileLockSnapshot(file)?.owner, owner);
export const releaseFileLock = (file, owner) => { if (ownsFileLock(file, owner)) fsSync.unlinkSync(file); };

export function writeLockRecord(file, data, assertOwner) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fsSync.writeFileSync(temp, data, {flag: 'wx'});
    assertOwner?.();
    fsSync.renameSync(temp, file);
  } finally {
    try { fsSync.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export async function mutateLock(file, work, {signal, waitMs = 0} = {}) {
  signal?.throwIfAborted();
  const owner = {pid: process.pid, processCreated: await processCreated(process.pid), token: randomUUID(), ticket: 0};
  const directory = path.dirname(file), prefix = path.basename(file) + '.claim-';
  const mine = path.join(directory, prefix + owner.token);
  const peers = () => fsSync.readdirSync(directory).filter(name => name.startsWith(prefix) &&
    /^[a-f0-9-]{36}$/.test(name.slice(prefix.length)) && name !== path.basename(mine)).map(name => path.join(directory, name));
  writeLockRecord(mine, JSON.stringify(owner));
  try {
    owner.ticket = 1 + Math.max(0, ...peers().map(p => fileLockSnapshot(p)?.owner?.ticket ?? 0));
    writeLockRecord(mine, JSON.stringify(owner));
    const deadline = Date.now() + waitMs;
    for (;;) {
      signal?.throwIfAborted();
      let busy = false;
      for (const peer of peers()) {
        let other = fileLockSnapshot(peer)?.owner;
        if (!other && fsSync.existsSync(peer)) other = fileLockSnapshot(peer)?.owner;
        if (!other || other.ticket > owner.ticket || (other.ticket === owner.ticket && other.token > owner.token)) continue;
        if (await confirmOwnerProcessAlive(other)) { busy = true; break; }
        if (ownsFileLock(peer, other)) fsSync.unlinkSync(peer);
      }
      if (!busy) { signal?.throwIfAborted(); return await work(); }
      if (Date.now() >= deadline) return null;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally { releaseFileLock(mine, owner); }
}

function executableKey(file) {
  let resolved = path.resolve(file);
  try { resolved = fsSync.realpathSync.native(resolved); } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isHostExecutable = file => typeof file === 'string' && (/^(?:paseo|electron)(?:\.exe)?$/i.test(path.basename(file)) ||
  (process.versions.electron && executableKey(file) === executableKey(process.execPath)));

function usableNodeExecutable(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || isHostExecutable(file)) return null;
  try { ordinaryFileStat(file, {allowHardlink: true}); return path.resolve(file); } catch { return null; }
}

function configuredProviderCommand(paseoHome) {
  if (typeof paseoHome !== 'string' || !path.isAbsolute(paseoHome)) return null;
  try {
    const file = path.resolve(paseoHome, 'config.json');
    ordinaryFileStat(file);
    const command = JSON.parse(fsSync.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.agents?.providers?.['terminal-claude']?.command;
    return Array.isArray(command) && typeof command[0] === 'string' ? command[0] : null;
  } catch { return null; }
}

export function resolveCoordinatorNodePath(nodePath, oldImage, {
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'),
  env = process.env, fallbackCandidates,
} = {}) {
  if (typeof nodePath === 'string' && nodePath && !isHostExecutable(nodePath)) return nodePath;
  const defaults = fallbackCandidates ?? (process.platform === 'win32' ? [
    env.ProgramFiles && path.join(env.ProgramFiles, 'nodejs', 'node.exe'),
    'C:\\Program Files\\nodejs\\node.exe',
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'),
  ] : ['/usr/local/bin/node', '/usr/bin/node']);
  for (const candidate of [configuredProviderCommand(paseoHome), oldImage, ...defaults]) {
    const usable = usableNodeExecutable(candidate);
    if (usable) return usable;
  }
  return null;
}

async function pollUntil(deadline, intervalMs, signal, step) {
  for (;;) {
    signal?.throwIfAborted();
    const result = await step();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) return undefined;
    await wait(intervalMs, undefined, {signal});
  }
}

export async function handoffCoordinatorIfNeeded({
  registry, stateRoot, pluginRoot, pluginCommit, runtimeFile, url, nodePath, timeoutMs = 15000, signal,
}) {
  const deadline = Date.now() + timeoutMs;
  const lock = path.join(registry, 'coordinator.lock');
  const readLease = async () => {
    const until = Math.min(deadline, Date.now() + 250);
    let lastError;
    const lease = await pollUntil(until, 10, signal, async () => {
      try {
        let row;
        try { row = JSON.parse(await fs.readFile(lock, 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        if (row && (!Number.isSafeInteger(row.pid) || row.pid < 1 || typeof row.token !== 'string' || !row.token)) {
          throw SyntaxError('Incomplete coordinator lease');
        }
        return row;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        lastError = error;
      }
    });
    if (lease === undefined) throw lastError ?? SyntaxError('Incomplete coordinator lease');
    return lease;
  };
  const old = await readLease();
  if (!old || !await confirmOwnerProcessAlive(old)) return {status: 'none'};
  const current = lease => lease?.directMcpReady && lease.pluginRoot === pluginRoot && lease.pluginCommit === pluginCommit;
  if (current(old)) return {status: 'current'};
  if (old.protocolVersion !== undefined && old.protocolVersion !== 1) {
    return {status: 'incompatible', code: 'COORDINATOR_PROTOCOL_INCOMPATIBLE'};
  }
  const timeout = {status: 'timeout', code: 'COORDINATOR_HANDOFF_TIMEOUT'};
  const bootNode = old.tool === 'plugin-cleanup' ? null : resolveCoordinatorNodePath(nodePath, old.image);
  if (!bootNode) return timeout;
  const file = path.join(registry, 'stop-request.json');
  const request = {token: old.token, reason: 'plugin-upgrade', nextPluginRoot: pluginRoot, requestedAt: new Date().toISOString()};
  let ticket = null;
  const published = await mutateLock(file, () => {
    let latest;
    try { latest = JSON.parse(fsSync.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    const lease = fileLockSnapshot(lock)?.owner;
    if (lease?.token !== old.token || lease.pid !== old.pid) return false;
    if (latest?.token === old.token) { if (latest.reason === 'plugin-upgrade') ticket = latest; }
    else { writeLockRecord(file, JSON.stringify(request) + '\n'); ticket = request; }
    return true;
  }, {signal, waitMs: Math.max(0, deadline - Date.now())});
  if (published === null) return timeout;
  let deadToken, oldGone = false;
  try {
    const handed = await pollUntil(deadline, 40, signal, async () => {
      const lease = await readLease();
      if (!lease) { oldGone = true; return false; }
      if (lease.token !== old.token) oldGone = true;
      if (!await confirmOwnerProcessAlive(lease)) { oldGone = true; deadToken = lease.token; return false; }
      if (current(lease)) { oldGone = true; return true; }
    });
    if (handed === true) return {status: 'handed-off'};
    if (handed === undefined) return timeout;
  } finally {
    if (oldGone && ticket) {
      await mutateLock(file, () => {
        if (JSON.stringify(fileLockSnapshot(file)?.owner) === JSON.stringify(ticket)) fsSync.unlinkSync(file);
      }, {waitMs: Math.max(0, deadline - Date.now())});
    }
  }
  signal?.throwIfAborted();
  if (Date.now() >= deadline) return timeout;
  const bootEnv = {...process.env, TERMINAL_CHAT_HOT_STATE_ROOT: stateRoot};
  if (deadToken) bootEnv.TERMINAL_CHAT_HANDOFF_DEAD_TOKEN = deadToken;
  else delete bootEnv.TERMINAL_CHAT_HANDOFF_DEAD_TOKEN;
  delete bootEnv.ELECTRON_RUN_AS_NODE;
  const launched = await new Promise(resolve => execFile(
    bootNode, [path.join(pluginRoot, 'managed-boot.mjs'), registry, url, runtimeFile, '--terminal-chat-direct-mcp'],
    {timeout: Math.max(1, deadline - Date.now()), signal, windowsHide: true, env: bootEnv}, error => resolve(!error),
  ));
  if (!launched) return timeout;
  const ready = await pollUntil(deadline, 40, signal, async () => {
    const lease = await readLease();
    if (current(lease) && await confirmOwnerProcessAlive(lease)) return true;
  });
  return ready ? {status: 'handed-off'} : timeout;
}
