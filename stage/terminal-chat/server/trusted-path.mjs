import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const checkAttributes = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$at = [Console]::In.ReadToEnd()
while ($at) {
  if ([IO.File]::GetAttributes($at) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  $at = [IO.Path]::GetDirectoryName($at)
}
`;

const cache = new Map();

function keyOf(file) {
  return path.resolve(file);
}

function ancestors(file) {
  const chain = [];
  let current = path.resolve(file);
  while (true) {
    chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) return chain;
    current = parent;
  }
}

function defaultStat(file) {
  try {
    const info = fs.lstatSync(file, {bigint: true});
    return {
      dev: info.dev,
      ino: info.ino,
      birthtimeNs: info.birthtimeNs,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
      isDir: info.isDirectory(),
      isSym: info.isSymbolicLink(),
    };
  } catch {
    return null;
  }
}

function sameSnapshot(a, b) {
  if (a === null || b === null || a.isSym || b.isSym || a.dev !== b.dev || a.ino !== b.ino) return false;
  if (a.isDir === true && b.isDir === true) return a.birthtimeNs === b.birthtimeNs;
  return a.isDir === b.isDir && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function runPowerShell(file) {
  const system = process.env.SystemRoot;
  if (!system || !path.isAbsolute(system)) throw Error('TRUSTED_ROOTS_OS_PATH');
  const powershell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const timeouts = [5000, 10000, 20000];
  for (let attempt = 0; attempt < timeouts.length; attempt += 1) {
    const result = childProcess.spawnSync(powershell, ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', checkAttributes], {
      input: file, stdio: ['pipe', 'ignore', 'ignore'], timeout: timeouts[attempt], windowsHide: true,
    });
    if (result.status === 0) return;
    if (result.error?.code === 'ETIMEDOUT' && attempt < timeouts.length - 1) continue;
    throw Error('TRUSTED_ROOTS_LINK');
  }
}

export function resetTrustedPathCache() {
  cache.clear();
}

export function assertNoReparsePoint(file, {check = runPowerShell, stat = defaultStat, store = cache} = {}) {
  if (process.platform !== 'win32') return;
  const resolved = path.resolve(file);
  const chain = ancestors(resolved);
  let hit = true;
  for (const entry of chain) {
    const cached = store.get(keyOf(entry));
    const current = cached ? stat(entry) : null;
    if (!cached || !sameSnapshot(cached, current)) {
      hit = false;
      break;
    }
  }
  if (hit) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const pre = chain.map(entry => [keyOf(entry), stat(entry)]);
    if (!pre.length || pre.some(([, snapshot]) => snapshot === null || snapshot.isSym === true)) {
      for (const [key] of pre) store.delete(key);
      throw Error('TRUSTED_ROOTS_LINK');
    }
    try {
      check(resolved);
    } catch (error) {
      for (const [key] of pre) store.delete(key);
      throw error;
    }
    const post = chain.map(entry => stat(entry));
    const unchanged = pre.every(([, snapshot], index) => sameSnapshot(snapshot, post[index]));
    if (unchanged) {
      for (const [key, snapshot] of pre) store.set(key, snapshot);
      return;
    }
    for (const [key] of pre) store.delete(key);
  }
  throw Error('TRUSTED_ROOTS_LINK');
}
