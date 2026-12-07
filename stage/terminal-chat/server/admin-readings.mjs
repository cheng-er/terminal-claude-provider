import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readClaudeFileVersionNode, readClaudePackageVersion, readScanFile, scanClaude, scanJson, scanResourceSection,
} from './claude-version.mjs';
import {registerReadModel} from './diagnostic-outlet.ts';
import {
  canonicalPath, defaultProtectedRoots, forComparison, isInsideRoot,
  isLiveManagedRegistration, isQualifiedWindowsPath, matchesActivationRegistry, nowNs,
  ordinaryFileStat, readCoordinatorLockState, readCurrentCommit, readOrdinaryJson,
  sameBigStat, statSnapshot, stripExtendedPrefix,
} from './fs-read.mjs';
import {align4, locatePeResourceSection, readAt, readResDirEntries, readVersionNode} from './pe-version.mjs';
import {
  candidateVersionRpc, candidateVersionSchema, overviewRpc, overviewSchema, overviewStatus, TESTED_PASEO_VERSIONS,
} from '../shared/admin-contract.ts';

const RESOURCE_LIMIT = 32 * 1024 * 1024;
const claudeVersions = new Map();
const installVersions = new Map();
const versionPattern = /^\d+\.\d+\.\d+(?:\.\d+)?(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/;
const CATALOG_SOURCES = new Set(['installed', 'vendor']);
const CATALOG_REASONS = new Set([
  'not-initialized', 'READ_FAILED', 'VENDOR_FALLBACK_FAILED', 'NO_MODEL_ENTRY', 'MODEL_CATALOG_ROOT_INVALID',
  'MODEL_CATALOG_ASAR_INVALID', 'MODEL_CATALOG_ROOT_MISMATCH', 'MODEL_CATALOG_ENTRY_MISSING',
  'MODEL_CATALOG_UNPACKED_NOT_ALLOWED', 'MODEL_CATALOG_READ_FAILED', 'MODEL_CATALOG_INVALID',
  'MODEL_CATALOG_NO_USABLE_MODELS', 'MODEL_CATALOG_CHILD_TIMEOUT', 'MODEL_CATALOG_CHILD_FAILED',
]);

function packageManifestChain(file) {
  const chain = [];
  let dir = path.dirname(file);
  for (let depth = 0; depth < 5; depth++) {
    const manifest = path.join(dir, 'package.json');
    const st = fs.lstatSync(manifest, {bigint: true, throwIfNoEntry: false}) ?? null;
    chain.push({file: manifest, stat: st ? statSnapshot(st) : null});
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return chain;
}

function packageChainMatches(chain, cachedAtNs) {
  return chain.every(item => {
    const st = fs.lstatSync(item.file, {bigint: true, throwIfNoEntry: false}) ?? null;
    if (!item.stat && !st) return true;
    return Boolean(item.stat && st) && sameBigStat({...item.stat, cachedAtNs}, st);
  });
}

function versionOf(file) {
  if (!file || !path.isAbsolute(file)) return null;
  try {
    const stat = ordinaryFileStat(file, {allowHardlink: true, bigint: true});
    const key = path.resolve(file).toLowerCase();
    const cached = claudeVersions.get(key);
    if (cached && sameBigStat(cached, stat) && (cached.fromFile || packageChainMatches(cached.pkgChain, cached.cachedAtNs))) {
      return cached.version;
    }
    const fileVersion = readClaudeFileVersionNode(file);
    const fromFile = fileVersion !== null;
    const version = fromFile ? fileVersion : readClaudePackageVersion(file, {readManifest: file => readOrdinaryJson(file, {maxBytes: 1024 * 1024}).value});
    if (version !== null) {
      if (claudeVersions.size > 256) claudeVersions.clear();
      claudeVersions.set(key, {
        ...statSnapshot(stat), cachedAtNs: nowNs(), fromFile,
        pkgChain: fromFile ? null : packageManifestChain(file), version,
      });
    } else {
      claudeVersions.delete(key);
    }
    return version;
  } catch {
    return null;
  }
}

export function candidateVersion(selected, entries, protectedRoots) {
  const missing = {version: null, reason: 'VERSION_UNAVAILABLE'};
  const isClaudeName = name => /^claude(?:\.exe|\.cmd|\.bat)?$/i.test(name);
  const realNorm = target => {
    try { return path.normalize(stripExtendedPrefix(fs.realpathSync.native(target))); } catch { return null; }
  };
  if (!protectedRoots || !isQualifiedWindowsPath(selected)) return missing;
  const resolved = path.resolve(selected);
  if (!isClaudeName(path.basename(resolved))) return missing;
  let stat;
  try { stat = fs.lstatSync(resolved); } catch { return missing; }
  if (stat.isSymbolicLink() || !stat.isFile()) return missing;
  const canonicalSelected = realNorm(resolved);
  if (!canonicalSelected || !isClaudeName(path.basename(canonicalSelected))) return missing;
  const selectedDir = forComparison(path.dirname(canonicalSelected));
  const inPath = Array.isArray(entries) && entries.some(rawDir => {
    if (typeof rawDir !== 'string') return false;
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    const real = dir && isQualifiedWindowsPath(dir) ? realNorm(path.resolve(dir)) : null;
    return real !== null && forComparison(real) === selectedDir;
  });
  if (!inPath || protectedRoots.some(root => isQualifiedWindowsPath(root) && isInsideRoot(canonicalPath(root), canonicalSelected))) {
    return missing;
  }
  const version = versionOf(canonicalSelected);
  return version ? {version, reason: null} : missing;
}

function meetsMinimum(actual, minimum) {
  if (!actual || typeof minimum !== 'string' || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(minimum)) return false;
  const a = actual.split('.').map(Number), b = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff > 0;
  }
  return true;
}

function readClaude(trusted) {
  try {
    const {value} = readOrdinaryJson(trusted.runtimeFile, {maxBytes: 1024 * 1024});
    const version = versionOf(value.claudePath);
    return {version, usable: meetsMinimum(version, value.claudeMinVersion)};
  } catch {
    return {version: null, usable: false};
  }
}

function readService(trusted, now) {
  if (!trusted) return {running: null, since: null};
  try { return readCoordinatorLockState(trusted.registry, now, {ignoreCleanupTool: true}); }
  catch { return {running: null, since: null}; }
}

function readPlugin(trusted) {
  const commit = readCurrentCommit(trusted);
  try {
    const {value} = readOrdinaryJson(path.join(trusted.protectedRoots[2], 'terminal-chat-activation.json'));
    if (matchesActivationRegistry(trusted, value)) {
      return {
        commit: commit ?? (/^[a-f0-9]{40}$/.test(value.commit) ? value.commit : null),
        installedAt: Number.isSafeInteger(value.committedAt) && value.committedAt >= 0 ? value.committedAt : null,
      };
    }
  } catch {}
  return {commit, installedAt: null};
}

function readSessions(trusted) {
  try {
    const dir = path.join(trusted.registry, 'managed');
    let names;
    try {
      if (fs.realpathSync.native(dir).toLowerCase() !== path.resolve(dir).toLowerCase()) return null;
      names = fs.readdirSync(dir).filter(name => /^terminal-[a-zA-Z0-9-]+\.json$/.test(name));
    } catch (error) {
      if (error.code === 'ENOENT' && fs.statSync(trusted.registry).isDirectory()) return 0;
      throw error;
    }
    if (!names.length) return 0;
    const {bindings} = readOrdinaryJson(path.join(trusted.registry, 'bindings.json')).value;
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return null;
    let count = 0;
    for (const name of names) {
      try {
        const row = readOrdinaryJson(path.join(dir, name)).value;
        if (name !== row.acpSessionId + '.json' || !['starting', 'running'].includes(row.state) ||
            typeof row.agentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.agentId)) continue;
        if (isLiveManagedRegistration(trusted.registry, row, bindings)) count++;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return count;
  } catch {
    return null;
  }
}

export function collectOverview(trusted, version, available) {
  const checkedAt = Date.now();
  const paseo = {version, tested: TESTED_PASEO_VERSIONS.includes(version)};
  const claude = readClaude(trusted), service = readService(trusted, checkedAt);
  const checks = [
    [!paseo.tested, 'PASEO_UNTESTED'], [!claude.usable, 'CLAUDE_UNUSABLE'],
    [service.running === false, 'SERVICE_DOWN'], [service.running === null, 'SERVICE_STATUS_UNAVAILABLE'],
    [!available, 'PROVIDER_UNAVAILABLE'],
  ];
  const reasons = checks.filter(([flag]) => flag).map(([, code]) => code);
  return {
    status: overviewStatus(reasons), reasons, paseo, claude, service,
    plugin: readPlugin(trusted), sessions: {running: readSessions(trusted)}, checkedAt,
  };
}

export function normalizeProductVersion(value) {
  if (typeof value !== 'string' || value.length > 128) return null;
  const text = value.trim();
  if (!versionPattern.test(text)) return null;
  const parts = text.split('.');
  return parts.length === 4 && parts[3] === '0' ? parts.slice(0, 3).join('.') : text;
}

function allZero(data, from, to) {
  for (let i = from; i < to; i++) if (data[i] !== 0) return false;
  return true;
}

function versionChildren(data, start, limit) {
  if (start > limit) return null;
  const children = [];
  let tailStart = start, position = align4(start);
  while (position < limit) {
    if (limit - tailStart <= 3) return allZero(data, tailStart, limit) ? children : null;
    if (children.length >= 256 || position > limit || !allZero(data, tailStart, position)) return null;
    const child = readVersionNode(data, position, limit);
    if (!child) return null;
    children.push(child);
    tailStart = child.end;
    position = align4(child.end);
  }
  return limit - tailStart <= 3 && allZero(data, tailStart, limit) ? children : null;
}

function textValue(data, node) {
  let finish = node.valueStart;
  const limit = Math.min(node.end, node.valueStart + node.valueLength * 2, node.valueStart + 256);
  while (finish + 2 <= limit && data.readUInt16LE(finish) !== 0) finish += 2;
  return data.toString('utf16le', node.valueStart, finish);
}

export function productVersionFromVersionInfo(data) {
  const root = readVersionNode(data, 0, data.length);
  if (!root || root.key !== 'VS_VERSION_INFO' || root.type !== 0) return null;
  if (root.valueLength && (root.valueLength < 52 || root.valueStart + root.valueLength > root.end ||
      data.readUInt32LE(root.valueStart) !== 0xFEEF04BD)) return null;
  const childrenOf = node => versionChildren(data, node.valueStart + node.valueLength, node.end);
  const blocks = childrenOf(root);
  if (!blocks) return null;
  for (const block of blocks) {
    if (block.key !== 'StringFileInfo') continue;
    const tables = childrenOf(block);
    if (!tables) return null;
    for (const table of tables) {
      if (!/^[\da-fA-F]{8}$/.test(table.key)) continue;
      const strings = childrenOf(table);
      if (!strings) return null;
      for (const product of strings) {
        if (product.key !== 'ProductVersion' || product.type !== 1) continue;
        if (product.valueStart + product.valueLength * 2 > product.end) return null;
        const version = product.valueLength ? normalizeProductVersion(textValue(data, product)) : null;
        if (version) return version;
      }
    }
  }
  return null;
}

function readPaseoResource(loc, section, options) {
  const base = loc.rsrcRel, limit = loc.rsrcRel + loc.rsrcSize, rva = loc.sec.va;
  const slice = (off, len) => section.subarray(off, off + len);
  const readDir = offset => readResDirEntries(slice, offset, base, limit, options);
  const versions = readDir(base)?.find(entry => entry.id === 16 && entry.dir);
  if (!versions) return null;
  for (const name of readDir(base + versions.offset) ?? []) {
    if (!name.dir) continue;
    for (const lang of readDir(base + name.offset) ?? []) {
      const at = base + lang.offset;
      if (lang.dir || at + 16 > limit) continue;
      const start = section.readUInt32LE(at) - rva, size = section.readUInt32LE(at + 4);
      if (start < base || !size || start + size > limit) continue;
      const version = productVersionFromVersionInfo(section.subarray(start, start + size));
      if (version) return version;
    }
  }
  return null;
}

function executableVersion(file, stat) {
  const fd = fs.openSync(file, 'r');
  try {
    const opened = fs.fstatSync(fd);
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size ||
        opened.nlink !== 1 || stat.size < 4096) return null;
    const loc = locatePeResourceSection(fd, stat.size, {
      minOptional: 2, maxRvaDirs: 16, maxResourceSize: RESOURCE_LIMIT, headerLimit: 4096,
    });
    if (loc.status !== 'ok' || loc.sec.rawSize > RESOURCE_LIMIT ||
        loc.sec.ptr + loc.sec.rawSize > stat.size || loc.rsrcRel + loc.rsrcSize > loc.sec.rawSize) return null;
    const section = readAt(fd, loc.sec.ptr, loc.sec.rawSize);
    if (!section) return null;
    return readPaseoResource(loc, section);
  } finally {
    fs.closeSync(fd);
  }
}

export function readPaseoInstallVersion(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
  const file = path.join(path.resolve(root), 'Paseo.exe');
  try {
    const stat = ordinaryFileStat(file, {bigint: true});
    const key = file.toLowerCase();
    const cached = installVersions.get(key);
    if (cached && sameBigStat(cached, stat)) return cached.version;
    const version = executableVersion(file, {
      ino: Number(stat.ino), dev: Number(stat.dev), size: Number(stat.size), nlink: Number(stat.nlink),
    });
    if (version !== null) installVersions.set(key, {...statSnapshot(stat), cachedAtNs: nowNs(), version});
    else installVersions.delete(key);
    return version;
  } catch {
    return null;
  }
}

export function installRootCandidates(trusted, execPath = process.execPath) {
  const roots = [];
  if (typeof execPath === 'string' && /^paseo(?:\.exe)?$/i.test(path.basename(execPath))) roots.push(path.dirname(execPath));
  try {
    const configured = trusted?.runtimeFile ? readOrdinaryJson(trusted.runtimeFile).value?.paseoInstallRoot : null;
    if (typeof configured === 'string' && path.isAbsolute(configured)) roots.push(configured);
  } catch {}
  return [...new Map(roots.map(root => [path.resolve(root).toLowerCase(), path.resolve(root)])).values()];
}

export function fallbackPaseoVersion(trusted, execPath = process.execPath) {
  for (const root of installRootCandidates(trusted, execPath)) {
    const version = readPaseoInstallVersion(root);
    if (version) return version;
  }
  return null;
}

export function readModelCatalogStatus(status) {
  const source = CATALOG_SOURCES.has(status?.source) ? status.source : 'vendor';
  const reason = source === 'installed' ? null
    : CATALOG_REASONS.has(status?.reason) ? status.reason
    : status?.reason == null ? 'not-initialized' : 'READ_FAILED';
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  return Object.freeze({
    source, reason,
    paseoVersion: normalizeProductVersion(status?.paseoVersion),
    claudeVersion: normalizeProductVersion(status?.claudeVersion),
    manifestCount: count(status?.manifestCount),
    catalogCount: count(status?.catalogCount),
  });
}

export function registerAdminReadings(host, resolveRuntime, provider, qualifications = new Map(), observeOverview) {
  registerReadModel(host, overviewRpc, overviewSchema, async () => {
    const {available} = await provider.status();
    let latest;
    for (const sample of qualifications.values()) {
      if (!latest || sample.qualifiedAt >= latest.qualifiedAt) latest = sample;
    }
    const trusted = resolveRuntime();
    const reading = collectOverview(trusted, latest?.version ?? fallbackPaseoVersion(trusted), available);
    observeOverview?.(reading);
    return reading;
  });
  registerReadModel(host, candidateVersionRpc, candidateVersionSchema, ({selected}) => {
    const roots = resolveRuntime()?.protectedRoots;
    const protectedRoots = roots ? [...roots, ...defaultProtectedRoots(os.homedir())] : null;
    return candidateVersion(selected, (process.env.PATH ?? '').split(path.delimiter), protectedRoots);
  });
  return provider;
}

async function scanPaseo(configured, signal) {
  const roots = /^paseo(?:\.exe)?$/i.test(path.basename(process.execPath)) ? [path.dirname(process.execPath)] : [];
  if (typeof configured === 'string' && path.isAbsolute(configured)) roots.push(configured);
  for (const root of new Set(roots.map(root => path.resolve(root)))) {
    const version = await readScanFile(path.join(root, 'Paseo.exe'), signal, async (read, size) => {
      if (size < 4096) return null;
      const loc = scanResourceSection(await read(0, 4096), size, true);
      if (!loc) return null;
      const section = await read(loc.sec.ptr, loc.sec.rawSize);
      return section ? readPaseoResource(loc, section, {maxCount: 64, budget: {nodes: 0, max: 256}}) : null;
    }).catch(() => null);
    if (version) return version;
  }
  return null;
}

export async function sampleManagementVersions(trusted, signal) {
  const runtime = await scanJson(trusted.runtimeFile, signal, 1024 * 1024).catch(() => null);
  signal.throwIfAborted();
  const [claude, installedVersion, manifest] = await Promise.all([
    scanClaude(runtime?.claudePath, runtime?.claudeMinVersion, signal).catch(() => ({version: null, usable: null, source: null})),
    scanPaseo(runtime?.paseoInstallRoot, signal),
    scanJson(path.join(trusted.pluginRoot, 'package.json'), signal, 65536).catch(() => null),
  ]);
  return {claude, installedVersion, pluginVersion: manifest?.name === 'paseo-terminal-claude' || manifest?.name === 'terminal-claude-paseo-plugin' ? manifest.version : null};
}
