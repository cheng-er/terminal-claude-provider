import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {SetupRuntimeSource} from '../shared/setup-contract.ts';
import {isWindowsAbsolutePath} from '../shared/settings-contract.ts';
import {description as file} from './trusted-roots-location';
import {assertNoReparsePoint} from './trusted-path.mjs';
import {INSTANCE_COMMIT, INSTANCE_NONCE} from './build-instance.ts';
import {ordinaryDirStat, readOrdinaryFdBytes} from './fs-read.mjs';
import {assertLocalDataAcl, localAclAncestors} from './first-run-setup.ts';

const tlsId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const pluginId = 'terminal-claude-provider';
const configMaxBytes = 1024 * 1024;
const nonceMaxBytes = 8 * 1024;
type LocalAclEntry = Parameters<typeof assertLocalDataAcl>[0][number];
type LocalAclSnapshot = {identity: string; ctimeNs: bigint; mtimeNs: bigint};
type LocalPathProof = ReadonlyMap<string, {entry: LocalAclEntry; snapshot: LocalAclSnapshot}>;
const localAclCache = new Map<string, LocalAclSnapshot>();
const absolute = (value: unknown): value is string =>
  typeof value === 'string' && isWindowsAbsolutePath(value) && path.isAbsolute(value);
const driveAbsolute = (value: unknown): value is string => absolute(value) && /^[A-Za-z]:[\\/]/.test(value);

function readOrdinary(target: unknown, maxBytes: number = configMaxBytes): string | null {
  if (!absolute(target)) return null;
  const full = path.resolve(target);
  for (let current = full; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current, {throwIfNoEntry: false});
    if (!stat && current === full) return null;
    if (!stat) throw Error('TRUSTED_ROOTS_PATH');
    if (stat.isSymbolicLink() || (current === full && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes))) return null;
    if (current === path.dirname(current)) break;
  }
  assertNoReparsePoint(full);
  return readOrdinaryFdBytes(full, {maxBytes})?.bytes.toString('utf8') ?? null;
}

function ordinaryDirectory(directory: unknown, driveOnly = false) {
  if (!absolute(directory) || (driveOnly && !driveAbsolute(directory))) return null;
  const resolved = ordinaryDirStat(directory);
  if (!resolved) return null;
  assertNoReparsePoint(resolved);
  return resolved;
}

export function currentPaseoHome(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.resolve(env.PASEO_HOME || path.join(home, '.paseo'));
}

function dataPath(value: unknown): value is string {
  if (!driveAbsolute(value) || /[!%]/.test(value)) return false;
  const parts = value.slice(3).replace(/\//g, '\\').split('\\').filter(Boolean);
  return parts.length > 0 && parts.every(part =>
    !/[<>:"|?*]|[. ]$/.test(part) && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part));
}

export function defaultLocalDataDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string | null {
  const override = env.TERMINAL_CLAUDE_DATA_DIR;
  const base = typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim() !== '' ? env.USERPROFILE : home;
  const selected = override === undefined ? path.join(base, '.terminal-claude-paseo') : override;
  if (!dataPath(selected)) return null;
  const directory = path.resolve(selected);
  if (directory.split(path.sep).some(part => part.toLowerCase() === '.paseo')) return null;
  const relative = path.relative(currentPaseoHome(env, home), directory);
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ? directory : null;
}

function childDirectories(directory: string): string[] {
  try {
    if (!ordinaryDirectory(directory)) return [];
    return fs.readdirSync(directory, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
      .map(entry => entry.name);
  } catch { return []; }
}

function npmCandidates(modules: string): string[] {
  const candidates: string[] = [];
  const pkg = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_-])?$/;
  for (const name of childDirectories(modules)) {
    const child = path.join(modules, name);
    if (pkg.test(name)) candidates.push(child);
    else if (name.startsWith('@') && pkg.test(name.slice(1))) {
      for (const scoped of childDirectories(child)) {
        if (pkg.test(scoped)) candidates.push(path.join(child, scoped));
      }
    }
  }
  return candidates;
}

export function resolveCurrentPluginRoot(paseoHome: string, legacyRoot?: unknown, driveOnly = false) {
  if (driveOnly && !driveAbsolute(paseoHome)) return null;
  if (INSTANCE_NONCE === null) {
    if (legacyRoot !== undefined) return ordinaryDirectory(legacyRoot, driveOnly);
    try {
      const config = readOrdinary(path.join(paseoHome, 'config.json'));
      return config ? ordinaryDirectory(JSON.parse(config)?.plugins?.[pluginId]?.path, driveOnly) : null;
    } catch { return null; }
  }
  const installRoot = path.join(paseoHome, 'plugins', pluginId);
  const matches: string[] = [];
  for (const version of childDirectories(installRoot)) {
    if (/[. ]$/.test(version)) continue;
    const base = path.join(installRoot, version);
    const checkout = path.join(base, 'checkout');
    const modules = path.join(base, 'node_modules');
    const candidates = [base, checkout, path.join(checkout, 'stage', 'terminal-chat'), ...npmCandidates(modules)];
    for (const candidate of candidates) {
      try {
        const marker = readOrdinary(path.join(candidate, '.instance-nonce.json'), nonceMaxBytes);
        const record = marker ? JSON.parse(marker) : null;
        if (record?.v === 1 && record.nonce === INSTANCE_NONCE && ordinaryDirectory(candidate)) matches.push(candidate);
      } catch {}
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function localLayout(localDir: string) {
  const stateRoot = path.join(localDir, 'state');
  const registry = path.join(stateRoot, 'registry');
  return {
    stateRoot, registry,
    runtimeFile: path.join(registry, 'terminal-chat-runtime.json'),
    privateRoot: path.join(localDir, 'private'),
  };
}

function aclSnapshot(entry: LocalAclEntry): LocalAclSnapshot {
  const stat = fs.lstatSync(entry.path, {bigint: true});
  const directory = entry.kind !== 'private-file';
  if (stat.ino === 0n || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) {
    throw Error('TRUSTED_ROOTS_PATH');
  }
  return {identity: [entry.kind, stat.dev, stat.ino].join(':'), ctimeNs: stat.ctimeNs, mtimeNs: stat.mtimeNs};
}

function sameAclSnapshot(left: LocalAclSnapshot | undefined, right: LocalAclSnapshot): boolean {
  return left?.identity === right.identity && left.ctimeNs === right.ctimeNs;
}

function verifyLocalPaths(localDir: string, layout: ReturnType<typeof localLayout>, selected: string): LocalPathProof {
  const entries: LocalAclEntry[] = [
    ...localAclAncestors(localDir).map((pathname, index): LocalAclEntry =>
      ({path: pathname, kind: index === 0 ? 'parent' : 'ancestor'})).reverse(),
    ...[localDir, layout.stateRoot, layout.registry, layout.privateRoot].map((pathname): LocalAclEntry =>
      ({path: pathname, kind: 'private-directory'})),
    {path: selected, kind: 'private-file'},
    {path: layout.runtimeFile, kind: 'private-file'},
  ];
  const proof = (snapshots: LocalAclSnapshot[]): LocalPathProof =>
    new Map(entries.map((entry, index) => [entry.path, {entry, snapshot: snapshots[index]}]));
  const temp = path.resolve(os.tmpdir()).toLowerCase();
  const isPowerShellTempAncestor = (entry: LocalAclEntry) =>
    (entry.kind === 'ancestor' || entry.kind === 'parent') && entry.path.toLowerCase() === temp;
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = entries.map(aclSnapshot);
    if (entries.every((entry, index) => sameAclSnapshot(localAclCache.get(entry.path), before[index]))) return proof(before);
    assertLocalDataAcl(entries.filter((entry, index) =>
      isPowerShellTempAncestor(entry) || !sameAclSnapshot(localAclCache.get(entry.path), before[index])));
    const after = entries.map(aclSnapshot);
    if (entries.every((entry, index) => sameAclSnapshot(before[index], after[index]) ||
        (isPowerShellTempAncestor(entry) && before[index].identity === after[index].identity &&
         before[index].mtimeNs !== after[index].mtimeNs))) {
      for (const [index, entry] of entries.entries()) localAclCache.set(entry.path, after[index]);
      return proof(after);
    }
  }
  throw Error('TRUSTED_ROOTS_PATH');
}

function matchesLocalPath(value: unknown, expected: string, proof: LocalPathProof): boolean {
  if (!dataPath(value)) return false;
  const resolved = path.resolve(value);
  const checked = proof.get(expected);
  return Boolean(checked && resolved.toLowerCase() === expected.toLowerCase() &&
    sameAclSnapshot(checked.snapshot, aclSnapshot({...checked.entry, path: resolved})));
}

function readLocalFile(file: string, proof: LocalPathProof): string | null {
  const checked = proof.get(file);
  if (!checked || !sameAclSnapshot(checked.snapshot, aclSnapshot(checked.entry))) return null;
  const read = readOrdinaryFdBytes(file, {maxBytes: configMaxBytes});
  return read && sameAclSnapshot(checked.snapshot, aclSnapshot(checked.entry)) ? read.bytes.toString('utf8') : null;
}

function readTrustedRuntime(selected: string, paseoHome: string, localDir: string | null) {
  const local = localDir ? localLayout(localDir) : null;
  const proof = localDir && local ? verifyLocalPaths(localDir, local, selected) : null;
  const content = proof ? readLocalFile(selected, proof) : readOrdinary(selected);
  if (!content) return null;
  const description = JSON.parse(content);
  if (!description || typeof description !== 'object') return null;
  const companion = description.kind === 'terminal-chat-protected-roots';
  if (companion && description.v !== undefined && description.v !== 1 && description.v !== 2) return null;
  const portable = companion && description.v === 2;
  let pluginRoot: string | null = null;
  if (local && proof) {
    if (!portable || !matchesLocalPath(description.stateRoot, local.stateRoot, proof) ||
        !matchesLocalPath(description.runtimeFile, local.runtimeFile, proof)) return null;
  } else {
    const legacyRoot = portable ? undefined : companion ? description.pluginRoot : description.trustedPluginRoot;
    if (!portable && (!absolute(legacyRoot) ||
        readOrdinary(path.join(legacyRoot, 'server', 'trusted-roots-location.ts')) !==
        `export const description = ${JSON.stringify(selected)};\n`)) return null;
    pluginRoot = resolveCurrentPluginRoot(paseoHome, legacyRoot);
    if (!pluginRoot) return null;
  }
  const rtPath = local?.runtimeFile ?? (companion ? description.runtimeFile : selected);
  const runtimeContent = proof ? readLocalFile(rtPath, proof) : companion ? readOrdinary(rtPath) : content;
  if (!runtimeContent) return null;
  const writer = companion ? JSON.parse(runtimeContent) : description;
  if (!writer || typeof writer !== 'object') return null;
  const {nativeMcpTlsRef} = writer;
  if (local && proof && (!matchesLocalPath(writer.registry, local.registry, proof) ||
      !matchesLocalPath(writer.nativeMcpPrivateRoot, local.privateRoot, proof))) return null;
  const nativeMcpPrivateRoot = local?.privateRoot ?? writer.nativeMcpPrivateRoot;
  const registry = local?.registry ?? writer.registry;
  const state = local?.stateRoot ?? (companion ? description.stateRoot : writer.stateRoot);
  if (!absolute(nativeMcpPrivateRoot) || !absolute(registry) || !absolute(state)) return null;
  if (path.dirname(path.resolve(rtPath)).toLowerCase() !== path.resolve(registry).toLowerCase()) return null;
  if (nativeMcpTlsRef != null && (typeof nativeMcpTlsRef.id !== 'string' || !tlsId.test(nativeMcpTlsRef.id))) return null;
  const certificates = typeof nativeMcpTlsRef?.id === 'string' && tlsId.test(nativeMcpTlsRef.id)
    ? path.join(nativeMcpPrivateRoot, nativeMcpTlsRef.id)
    : writer.certificateRoot ?? (companion ? description.certificateRoot : null);
  if (certificates != null && !(local ? dataPath(certificates) : absolute(certificates))) return null;
  if (local) pluginRoot = resolveCurrentPluginRoot(paseoHome, undefined, true);
  if (!pluginRoot) return null;
  if (localDir && local && proof) {
    const refreshed = verifyLocalPaths(localDir, local, selected);
    for (const {entry, snapshot} of proof.values()) {
      const current = refreshed.get(entry.path)?.snapshot;
      if (entry.kind === 'private-file' ? !sameAclSnapshot(current, snapshot) : current?.identity !== snapshot.identity) return null;
    }
  }
  const roots = [nativeMcpPrivateRoot, registry, state, ...(certificates == null ? [] : [certificates])];
  return {pluginRoot, pluginCommit: INSTANCE_COMMIT, runtimeFile: rtPath as string, registry, stateRoot: state, protectedRoots: Object.freeze(roots)};
}

export function resolveTrustedRuntimeInfo() {
  const paseoHome = currentPaseoHome();
  const localDir = defaultLocalDataDir();
  const localDescriptorPath = localDir && path.join(localDir, 'trusted-roots.json');
  const candidates: ReadonlyArray<readonly [SetupRuntimeSource, string | null]> = [
    ['paseo-plugin-data', path.join(paseoHome, 'plugin-data', pluginId, 'trusted-roots.json')],
    ['local-app-data', localDescriptorPath],
    ['legacy', file],
  ];
  const descriptorPaths = new Set<string>();
  let trusted: ReturnType<typeof readTrustedRuntime> = null;
  let source: SetupRuntimeSource = 'none';
  let descriptorPath: string | null = null;
  for (const [candidateSource, candidate] of candidates) {
    if (!candidate) continue;
    descriptorPaths.add(candidate);
    try {
      if (!fs.lstatSync(candidate, {throwIfNoEntry: false})) continue;
      trusted = readTrustedRuntime(candidate, paseoHome, candidateSource === 'local-app-data' ? localDir : null);
    } catch {}
    source = candidateSource;
    descriptorPath = candidate;
    break;
  }
  if (localDescriptorPath) descriptorPaths.add(localDescriptorPath);
  return {trusted, source, descriptorPath, localDescriptorPath, descriptorPaths: Object.freeze([...descriptorPaths])};
}

export function resolveTrustedRuntime(observeSelection?: (selection: ReturnType<typeof resolveTrustedRuntimeInfo>) => void) {
  const selection = resolveTrustedRuntimeInfo();
  observeSelection?.(selection);
  return selection.trusted;
}

export const runtime = Object.freeze({
  get protectedRoots() { return resolveTrustedRuntime()?.protectedRoots ?? null; },
});
