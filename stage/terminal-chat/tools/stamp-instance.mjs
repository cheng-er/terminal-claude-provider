import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import {homedir} from 'node:os';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export const stampInstanceFile = 'tools/stamp-instance.mjs';

export const ARTIFACT_MANIFEST_ANCHOR = '437e2ff8221ce6389b50c4d56e5cace71ac85bf74c5a960cb968ff8e592a386b';
const SDK_ARTIFACT_MODULE_SHA256 = '66c02d965ca18c0bcab68a0a47b86df708f0ada14d97218407eb120cf374823a';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const canonicalJson = value => Array.isArray(value)
  ? `[${value.map(canonicalJson).join(',')}]`
  : value && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
    : JSON.stringify(value);
export const manifestDigest = manifest => sha256(Buffer.from(canonicalJson(manifest), 'utf8'));

const pathSnapshots = new Map();
const checkAttributes = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$at = [Console]::In.ReadToEnd()
while ($at) {
  if ([IO.File]::GetAttributes($at) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  $at = [IO.Path]::GetDirectoryName($at)
}
`;

function pathSnapshot(file) {
  const stat = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  if (!stat || stat.isSymbolicLink()) throw Error('TRUSTED_ROOTS_LINK');
  const identity = `${stat.dev}:${stat.ino}`;
  return stat.isDirectory() ? `${identity}:dir:${stat.birthtimeNs}`
    : `${identity}:file:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function checkWindowsAttributes(file) {
  const system = process.env.SystemRoot;
  if (!system || !path.isAbsolute(system)) throw Error('TRUSTED_ROOTS_OS_PATH');
  const powershell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const timeout of [5000, 10000, 20000]) {
    try {
      execFileSync(powershell, ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', checkAttributes], {
        input: file, stdio: ['pipe', 'ignore', 'ignore'], timeout, windowsHide: true,
      });
      return;
    } catch (error) {
      if (error.code !== 'ETIMEDOUT') break;
    }
  }
  throw Error('TRUSTED_ROOTS_LINK');
}

function assertNoReparsePoint(file) {
  if (process.platform !== 'win32') return;
  const resolved = path.resolve(file);
  const chain = [resolved];
  for (let parent = path.dirname(resolved); parent !== chain.at(-1); parent = path.dirname(parent)) {
    chain.push(parent);
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = chain.map(pathSnapshot);
    if (chain.every((entry, index) => pathSnapshots.get(entry) === before[index])) return;
    checkWindowsAttributes(resolved);
    if (chain.every((entry, index) => pathSnapshot(entry) === before[index])) {
      chain.forEach((entry, index) => pathSnapshots.set(entry, before[index]));
      return;
    }
  }
  throw Error('TRUSTED_ROOTS_LINK');
}

function ordinaryFileExists(file) {
  const stat = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw Error('TRUSTED_ROOTS_LINK');
  assertNoReparsePoint(file);
  return true;
}

function requireOrdinaryFile(file) {
  if (!ordinaryFileExists(file)) throw Error('Missing staging file: ' + file);
}

const typeScriptImport = /\b(?:import\s*(?:\(\s*)?|(?:import|export)\b[^;"'()]*?\bfrom\s*)(['"])(\.{1,2}\/[^'"\r\n]+\.ts)\1/;
const commentsAndStrings = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/;
const moduleTokens = new RegExp(typeScriptImport.source + '|' + commentsAndStrings.source, 'g');
const localTypeScriptPath = /['"]\.{1,2}\/[^'"\r\n]+\.ts(?:[?#][^'"\r\n]*)?['"]/;

function rewriteImports(file, source, specifiers) {
  const remaining = new Set(specifiers);
  const rewritten = source.replace(moduleTokens, (match, quote, specifier) => {
    if (!specifiers.includes(specifier)) return match;
    remaining.delete(specifier);
    return match.slice(0, -4) + '.mjs' + quote;
  });
  if (remaining.size) throw Error('Missing expected TypeScript import in ' + file + ': ' + [...remaining].join(', '));
  return rewritten;
}

function prepareNpmChildModules(root, instanceSource, stripTypeScriptTypes, sdkArtifactSource) {
  const companions = new Map([
    ['server/error-classification.mjs', null],
    ['server/diagnostic-outlet.mjs', null],
    ['runtime/host-version-gate.mjs', null],
    ['server/build-instance.mjs', instanceSource],
  ]);
  for (const file of companions.keys()) {
    const target = path.join(root, file);
    if (ordinaryFileExists(target)) throw Error('Unexpected npm staging file: ' + target);
  }
  for (const [file, content] of companions) {
    if (content !== null) continue;
    const sourceFile = path.join(root, file.slice(0, -4) + '.ts');
    requireOrdinaryFile(sourceFile);
    let source = stripTypeScriptTypes(fs.readFileSync(sourceFile, 'utf8'), {mode: 'strip'});
    if (file === 'server/diagnostic-outlet.mjs') source = rewriteImports(file, source, ['./error-classification.ts']);
    if (localTypeScriptPath.test(source)) throw Error('Unexpected TypeScript import in ' + file);
    companions.set(file, source);
  }

  const diagnostic = './server/diagnostic-outlet.ts';
  const classification = './server/error-classification.ts';
  const hostGate = './runtime/host-version-gate.ts';
  const imports = [
    ['bridge.mjs', [diagnostic, classification]],
    ['coordinator.mjs', ['./server/build-instance.ts']],
    ['managed-bridge.mjs', [hostGate, diagnostic]],
    ['managed-launcher.mjs', [diagnostic, classification]],
    ['readiness.mjs', [hostGate, diagnostic]],
    ['sdk-artifact.mjs', [hostGate]],
    ['server/coordinator-handoff.mjs', ['./diagnostic-outlet.ts']],
  ];
  const rewritten = imports.map(([file, specifiers]) => {
    const target = path.join(root, file);
    requireOrdinaryFile(target);
    const source = file === 'sdk-artifact.mjs' ? sdkArtifactSource : fs.readFileSync(target, 'latin1');
    return [target, rewriteImports(file, source, specifiers)];
  });
  return {companions, rewritten};
}

function checkoutCommit(root, stagingSlot) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  let gitOutput;
  try {
    gitOutput = execFileSync('git', ['rev-parse', '--show-toplevel', '--revs-only', 'HEAD', '--'], {
      cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {...env, GIT_CEILING_DIRECTORIES: stagingSlot},
    });
  } catch {
    return null;
  }
  const [topLevel, hash] = gitOutput.trimEnd().split(/\r?\n/);
  if (!path.isAbsolute(topLevel) || path.relative(path.join(stagingSlot, 'checkout'), topLevel) !== '') return null;
  return /^[a-f0-9]{40}$/.test(hash) ? hash : null;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const nodeVersionError = 'Instance stamping requires Node.js >=22.18.0 <23.0.0 || >=23.6.0';
  const [major, minor] = process.versions.node.split('.').map(Number);
  const supported = major === 22 ? minor >= 18 : major === 23 ? minor >= 6 : major >= 24;
  if (!supported) throw Error(nodeVersionError);

  const root = path.resolve(import.meta.dirname, '..');
  const staging = path.resolve(process.env.PASEO_HOME || path.join(homedir(), '.paseo'), 'plugins', '.staging');
  const relative = path.relative(staging, root).split(path.sep);
  const rest = relative.slice(1);
  const packageName = seg => !seg.endsWith('.') && /^[a-z0-9][a-z0-9._-]*$/.test(seg);
  const gitLayout = rest.join('/') === 'checkout' || rest.join('/') === 'checkout/stage/terminal-chat';
  const npmLayout = rest[0] === 'node_modules' && (
    (rest.length === 2 && packageName(rest[1])) ||
    (rest.length === 3 && rest[1].startsWith('@') && packageName(rest[1].slice(1)) && packageName(rest[2]))
  );
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(relative[0]) || !(gitLayout || npmLayout)) {
    throw Error('Instance stamping requires managed plugin staging');
  }
  const {stripTypeScriptTypes} = nodeModule;
  if (npmLayout && typeof stripTypeScriptTypes !== 'function') throw Error(nodeVersionError);
  const server = path.join(root, 'server');
  const tools = path.join(root, 'tools');
  const pluginSource = path.join(tools, 'plugin-files');
  for (const dir of [root, server, tools, pluginSource]) assertNoReparsePoint(dir);

  const lockFile = path.join(root, 'package-lock.json');
  const bundledLock = path.join(tools, 'sdk-lock.json');
  const hasLock = ordinaryFileExists(lockFile);
  const hasBundledLock = ordinaryFileExists(bundledLock);
  if (!hasLock && !hasBundledLock) throw Error('Missing SDK lock: package-lock.json or tools/sdk-lock.json');
  const manifestFile = path.join(root, 'sdk', 'manifest.json');
  if (!ordinaryFileExists(manifestFile)) throw Error('Missing SDK manifest: ' + manifestFile);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const selectedLock = hasLock ? lockFile : bundledLock;
  const lockBytes = fs.readFileSync(selectedLock);
  if (sha256(lockBytes) !== manifest?.lockfile?.sha256) {
    throw Error('SDK lock SHA-256 mismatch: ' + selectedLock);
  }
  if (manifestDigest(manifest) !== ARTIFACT_MANIFEST_ANCHOR) {
    throw Error('SDK manifest anchor mismatch: ' + manifestFile);
  }

  const sdkArtifactFile = path.join(root, 'sdk-artifact.mjs');
  requireOrdinaryFile(sdkArtifactFile);
  const sdkArtifactBytes = fs.readFileSync(sdkArtifactFile);
  if (sha256(sdkArtifactBytes) !== SDK_ARTIFACT_MODULE_SHA256) {
    throw Error('SDK artifact module SHA-256 mismatch: ' + sdkArtifactFile);
  }
  const trustedRootsLocation = path.join(server, 'trusted-roots-location.ts');
  const nonceFile = path.join(root, '.instance-nonce.json');
  for (const fresh of [trustedRootsLocation, nonceFile]) {
    if (ordinaryFileExists(fresh)) throw Error('Unexpected staging file: ' + fresh);
  }
  const buildInstance = path.join(server, 'build-instance.ts');
  const buildInstanceExists = ordinaryFileExists(buildInstance);
  const pluginFiles = ['sdk.mjs', 'vendor-version.mjs', 'vendor-sync.mjs', 'provisional-title.mjs'];
  const pluginCopies = pluginFiles.map(file => {
    const source = path.join(pluginSource, file);
    const target = path.join(root, file);
    requireOrdinaryFile(source);
    return {source, target, exists: ordinaryFileExists(target)};
  });

  const commit = gitLayout ? checkoutCommit(root, path.join(staging, relative[0])) : null;
  const nonce = randomBytes(32).toString('hex');
  const instanceNonce = JSON.stringify(nonce);
  const instanceCommit = JSON.stringify(commit);
  let npmModules;
  if (npmLayout) {
    assertNoReparsePoint(path.join(root, 'runtime'));
    npmModules = prepareNpmChildModules(root,
      `export const INSTANCE_NONCE = ${instanceNonce};\nexport const INSTANCE_COMMIT = ${instanceCommit};\n`,
      stripTypeScriptTypes, sdkArtifactBytes.toString('latin1'));
  }

  if (!hasLock) fs.writeFileSync(lockFile, lockBytes, {flag: 'wx'});
  for (const {source, target, exists} of pluginCopies) {
    if (exists) requireOrdinaryFile(target);
    fs.copyFileSync(source, target, exists ? 0 : fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(trustedRootsLocation, 'export const description: string | null = null;\n', {flag: 'wx'});
  if (buildInstanceExists) requireOrdinaryFile(buildInstance);
  fs.writeFileSync(buildInstance,
    `export const INSTANCE_NONCE: string | null = ${instanceNonce};\nexport const INSTANCE_COMMIT: string | null = ${instanceCommit};\n`,
    {flag: !buildInstanceExists ? 'wx' : 'w'});
  if (npmModules) {
    for (const [file, source] of npmModules.companions) {
      fs.writeFileSync(path.join(root, file), source, {flag: 'wx'});
    }
    for (const [file, source] of npmModules.rewritten) {
      requireOrdinaryFile(file);
      fs.writeFileSync(file, source, {encoding: 'latin1', flag: 'r+'});
    }
  }
  fs.writeFileSync(nonceFile, JSON.stringify({v: 1, nonce, commit}) + '\n', {flag: 'wx'});
}
