import fs from 'node:fs';
import path from 'node:path';

export function stripExtendedPrefix(value) {
  const slash = value.replace(/\//g, '\\');
  if (/^\\\\\?\\UNC\\/i.test(slash)) return '\\\\' + slash.slice(8);
  if (/^\\\\\?\\[A-Za-z]:\\/.test(slash)) return slash.slice(4);
  return value;
}

export function isQualifiedWindowsPath(value) {
  if (typeof value !== 'string' || !value || /\p{Cc}/u.test(value)) return false;
  const stripped = stripExtendedPrefix(value).replace(/\//g, '\\');
  if (stripped.startsWith('\\\\?\\') || stripped.startsWith('\\\\.\\')) return false;
  return /^[A-Za-z]:\\/.test(stripped) || /^\\\\[^\\]+\\[^\\]+/.test(stripped);
}

export function canonicalPath(value) {
  const stripped = stripExtendedPrefix(value);
  let resolved = path.resolve(value);
  try { resolved = fs.realpathSync.native(resolved); } catch {
    try { resolved = fs.realpathSync.native(path.resolve(stripped)); }
    catch { resolved = path.resolve(stripped); }
  }
  return path.normalize(stripExtendedPrefix(resolved));
}

export const forComparison = value => path.normalize(value).replace(/[\\/]+$/, '').toLowerCase();
export const isInsideRoot = (root, candidate) => {
  const parent = forComparison(root), child = forComparison(candidate);
  return child === parent || child.startsWith(parent + path.sep);
};

export function defaultProtectedRoots(home) {
  const env = process.env;
  const roots = [
    ...(env.TERMINAL_CHAT_PROTECTED_ROOTS ? env.TERMINAL_CHAT_PROTECTED_ROOTS.split(path.delimiter) : []),
    env.TERMINAL_CHAT_PRIVATE_ROOT, env.TERMINAL_CHAT_REGISTRY, env.TERMINAL_CHAT_STATE_DIR,
    env.TERMINAL_CHAT_CERT_DIR, env.TERMINAL_CHAT_INSTALL_ROOT, env.PASEO_HOME, path.join(home, '.paseo'),
  ];
  return roots.filter(value => typeof value === 'string' && value.trim() !== '' && isQualifiedWindowsPath(value));
}

export const RACY_CLEAN_NS = 100_000_000n;
const COMMIT_RE = /^[a-f0-9]{40}$/;
const REG_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export const nowNs = () => BigInt(Date.now()) * 1_000_000n;
export const statSnapshot = st => ({
  dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, nlink: st.nlink,
});
export const sameBigStat = (cached, stat) => Boolean(cached && stat) && stat.ino !== 0n &&
  cached.dev === stat.dev && cached.ino === stat.ino && cached.size === stat.size &&
  cached.mtimeNs === stat.mtimeNs && cached.ctimeNs === stat.ctimeNs && cached.nlink === stat.nlink &&
  cached.cachedAtNs - (stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) >= RACY_CLEAN_NS;

export function insideRoot(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function ordinaryFileStat(file, {allowHardlink = false, bigint = false, maxBytes = Infinity} = {}) {
  const resolved = path.resolve(file);
  const stat = fs.lstatSync(resolved, bigint ? {bigint: true} : undefined);
  const one = bigint ? 1n : 1;
  if (stat.isSymbolicLink() || !stat.isFile() || (!allowHardlink && stat.nlink !== one) || Number(stat.size) > maxBytes) {
    throw new TypeError();
  }
  if (fs.realpathSync.native(resolved).toLowerCase() !== resolved.toLowerCase()) throw new TypeError();
  return stat;
}

export function ordinaryDirStat(directory, {walkAncestors = false} = {}) {
  try {
    const resolved = path.resolve(directory);
    if (walkAncestors) {
      for (let at = resolved; ; at = path.dirname(at)) {
        const stat = fs.lstatSync(at);
        if (stat.isSymbolicLink() || (at === resolved && !stat.isDirectory())) return null;
        const parent = path.dirname(at);
        if (parent === at) break;
      }
    } else {
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    }
    return fs.realpathSync.native(resolved).toLowerCase() === resolved.toLowerCase() ? resolved : null;
  } catch {
    return null;
  }
}

const sameFileIdentity = (left, right) => right.isFile() && right.nlink === 1n &&
  left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
  left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

function readBoundedFd(fd, maxBytes) {
  if (!Number.isFinite(maxBytes)) return fs.readFileSync(fd);
  const limit = Math.max(0, Math.floor(maxBytes));
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(Math.min(65536, limit + 1));
  for (;;) {
    const want = Math.min(buf.length, limit + 1 - total);
    const n = fs.readSync(fd, buf, 0, want, null);
    if (n === 0) break;
    total += n;
    if (total > limit) throw new TypeError();
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

export function readOrdinaryFdBytes(file, {optional = false, maxBytes = Infinity} = {}) {
  const resolved = path.resolve(file);
  let before;
  try {
    before = ordinaryFileStat(resolved, {bigint: true, maxBytes});
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return null;
    throw error;
  }
  const fd = fs.openSync(resolved, 'r');
  try {
    const opened = fs.fstatSync(fd, {bigint: true});
    if (!sameFileIdentity(before, opened) || Number(opened.size) > maxBytes) throw new TypeError();
    const bytes = readBoundedFd(fd, maxBytes);
    const afterFd = fs.fstatSync(fd, {bigint: true});
    const afterPath = ordinaryFileStat(resolved, {bigint: true, maxBytes});
    if (!sameFileIdentity(opened, afterFd) || !sameFileIdentity(opened, afterPath) || BigInt(bytes.length) !== opened.size) {
      throw new TypeError();
    }
    return {
      bytes,
      stat: {
        dev: Number(afterFd.dev), ino: Number(afterFd.ino), nlink: Number(afterFd.nlink), size: Number(afterFd.size),
        mtimeMs: Number(afterFd.mtimeNs) / 1e6, ctimeMs: Number(afterFd.ctimeNs) / 1e6,
        mtimeNs: afterFd.mtimeNs, ctimeNs: afterFd.ctimeNs, isFile: () => true,
      },
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readOrdinaryJson(file, options = {}) {
  const res = readOrdinaryFdBytes(file, options);
  return res ? {value: JSON.parse(res.bytes.toString('utf8')), stat: res.stat} : null;
}

export const validManagedSessionId=value=>typeof value==='string'&&/^terminal-[a-zA-Z0-9-]+$/.test(value);

export function readManagedOpenState(directory,sid,agentId){
  if(!validManagedSessionId(sid))throw Object.assign(Error('MCP_OPEN_CONFIG_INVALID'),{code:'MCP_OPEN_CONFIG_INVALID'});
  const name=sid+'.json',read=folder=>readOrdinaryJson(path.join(directory,folder,name),{optional:true})?.value;
  const activeIntent=read('intents'),old=activeIntent??read('intents-done'),binding=read('managed');
  if([old,binding].some(row=>row&&(row.agentId!==agentId||row.acpSessionId!==undefined&&row.acpSessionId!==sid))){
    throw Object.assign(Error('MANAGED_IDENTITY_CONFLICT'),{code:'MANAGED_IDENTITY_CONFLICT'});
  }
  return {old,binding,activeIntent};
}

export function readCurrentCommit(trusted, readRecord = file => readOrdinaryJson(file).value) {
  const isCommit = value => typeof value === 'string' && COMMIT_RE.test(value);
  if (isCommit(trusted?.pluginCommit)) return trusted.pluginCommit;
  try {
    const row = readRecord(path.join(trusted.protectedRoots[2], 'current-plugin.json'));
    if (row.v === 1 && path.isAbsolute(row.pluginRoot) && path.relative(row.pluginRoot, trusted.pluginRoot) === '' &&
        isCommit(row.commit)) return row.commit;
  } catch {}
  return null;
}

export function matchesActivationRegistry(trusted, value) {
  if (value?.v !== 1 || value.kind !== 'terminal-chat-activation' ||
      typeof value.registry !== 'string' || !path.isAbsolute(value.registry) ||
      path.relative(value.registry, trusted.registry) !== '') return false;
  return ordinaryDirStat(trusted.registry) !== null;
}

export function readCoordinatorLockState(registry, now, {ignoreCleanupTool = false} = {}) {
  const lock = path.join(registry, 'coordinator.lock');
  const data = readOrdinaryJson(lock, {optional: true});
  if (!data) {
    return ordinaryDirStat(registry) && !fs.lstatSync(lock, {throwIfNoEntry: false})
      ? {running: false, since: null}
      : {running: null, since: null};
  }
  const {stat, value} = data;
  const since = Date.parse(value.startedAt);
  if (!Number.isSafeInteger(value.pid) || value.pid <= 0 || typeof value.token !== 'string' || !value.token ||
      !Number.isFinite(since) || since < 0 || since > now || stat.mtimeMs <= now - 15000) {
    return {running: null, since: null};
  }
  process.kill(value.pid, 0);
  if (ignoreCleanupTool && value.tool === 'plugin-cleanup') return {running: false, since: null};
  return {running: true, since};
}

export function isLiveManagedRegistration(registry, row, bindings, {strictBinding = false} = {}) {
  if (typeof row.terminalId !== 'string' || !REG_ID_RE.test(row.terminalId) ||
      typeof row.runId !== 'string' || !REG_ID_RE.test(row.runId)) return false;
  const binding = bindings?.[row.terminalId];
  if (binding && (binding.managed !== true || binding.archived ||
      (strictBinding && (binding.agentId !== row.agentId || binding.runId !== row.runId)))) return false;
  const reg = readOrdinaryJson(path.join(registry, row.terminalId + '.json'), {optional: strictBinding})?.value;
  const workspaceId = row.terminalWorkspaceId ?? row.workspaceId;
  return reg?.v === 1 && reg.ended === false && reg.terminalId === row.terminalId &&
    reg.runId === row.runId && reg.managedAgentId === row.agentId && reg.managedSessionId === row.acpSessionId &&
    typeof workspaceId === 'string' && reg.workspaceId === workspaceId;
}
