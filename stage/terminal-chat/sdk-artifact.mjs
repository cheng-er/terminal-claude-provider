import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const upgradeNotice =
  '终端 Claude 的锁定 SDK 工件与当前 Paseo 不一致，请安装匹配版本的插件工件后重试。';
export const artifactRoot = path.join(import.meta.dirname, 'sdk');
export const manifestFile = path.join(artifactRoot, 'manifest.json');
const lockFile = path.join(import.meta.dirname, 'package-lock.json');
export const ARTIFACT_MANIFEST_ANCHOR = '437e2ff8221ce6389b50c4d56e5cace71ac85bf74c5a960cb968ff8e592a386b';
let cached;

const fail = message => { throw Object.assign(Error(message), {code: 'SDK_ARTIFACT_INVALID'}); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const canonicalJson = value => Array.isArray(value)
  ? `[${value.map(canonicalJson).join(',')}]`
  : value && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
    : JSON.stringify(value);
export const manifestDigest = manifest => sha256(Buffer.from(canonicalJson(manifest), 'utf8'));

function relativeFile(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || path.isAbsolute(relative)) {
    fail(`SDK 工件路径非法 (invalid path): ${relative}`);
  }
  const file = path.resolve(root, relative);
  const inside = path.relative(path.resolve(root), file);
  if (inside.startsWith('..') || path.isAbsolute(inside)) fail(`SDK 工件路径越出根目录 (path escapes root): ${relative}`);
  return file;
}

function listArtifactFiles(root) {
  const files = [];
  const visit = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) fail(`SDK 工件包含符号链接 (symlink): ${relative}`);
      if (entry.isDirectory()) visit(file, relative);
      else if (entry.isFile()) files.push(relative);
      else fail(`SDK 工件包含未知文件类型 (unexpected entry): ${relative}`);
    }
  };
  visit(root, '');
  return files;
}

export function readSdkArtifact({root = artifactRoot, fresh = false} = {}) {
  if (!fresh && cached?.root === root) return cached.value;
  const manifestPath = path.join(root, 'manifest.json');
  let manifestBytes;
  try {
    manifestBytes = fs.readFileSync(manifestPath);
  } catch (error) {
    fail(`SDK 工件清单缺失或无法读取 (missing): sdk/manifest.json`);
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    fail(`SDK 工件清单不是合法 JSON (invalid manifest): sdk/manifest.json`);
  }
  if (manifestDigest(manifest) !== ARTIFACT_MANIFEST_ANCHOR) {
    fail('SDK 工件清单未通过受审阅锚点校验 (manifest anchor mismatch)：清单被改动或来自其他提交');
  }
  if (manifest.schema !== 1 || manifest.kind !== 'terminal-claude-sdk-artifact') fail('SDK 工件清单类型不受支持 (unexpected manifest)');
  if (typeof manifest.clientVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.clientVersion)) {
    fail('SDK 工件清单缺少锁定的客户端版本 (missing client version)');
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    fail('SDK 工件清单缺少文件摘要 (missing file manifest)');
  }
  const expected = Object.keys(manifest.files);
  if (manifest.fileCount !== undefined && manifest.fileCount !== expected.length) {
    fail('SDK 工件清单文件数与 fileCount 不一致 (fileCount mismatch)');
  }
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) fail('SDK 工件清单缺少包证据 (missing package evidence)');
  for (const entry of manifest.entries ?? []) {
    relativeFile(root, entry);
    if (!Object.hasOwn(manifest.files, entry)) fail(`SDK 工件入口不在文件清单中 (entry not listed): ${entry}`);
  }
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  } catch (error) {
    fail('package-lock.json 缺失或无法读取 (missing lockfile)');
  }
  const lockBytes = fs.readFileSync(lockFile);
  if (manifest.lockfile?.sha256 !== sha256(lockBytes)) fail('SDK 工件由不同的 package-lock.json 构建 (lockfile mismatch)');
  if (lock.packages?.['node_modules/@getpaseo/client']?.version !== manifest.clientVersion) {
    fail('SDK 工件客户端版本与 package-lock.json 不一致 (client version mismatch)');
  }
  for (const pkg of manifest.packages) {
    const item = lock.packages?.[`node_modules/${pkg.name}`];
    if (!item || item.version !== pkg.version || item.integrity !== pkg.integrity) {
      fail(`SDK 工件包证据与锁文件不一致 (package evidence mismatch): ${pkg.name}`);
    }
  }
  const actual = listArtifactFiles(root).filter(name => name !== 'manifest.json');
  const actualSet = new Set(actual), expectedSet = new Set(expected);
  for (const relative of expected) if (!actualSet.has(relative)) fail(`SDK 工件文件缺失 (missing): ${relative}`);
  for (const relative of actual) if (!expectedSet.has(relative)) fail(`SDK 工件包含清单外文件 (unexpected): ${relative}`);
  for (const [relative, digest] of Object.entries(manifest.files)) {
    if (sha256(fs.readFileSync(relativeFile(root, relative))) !== digest) fail(`SDK 工件文件被修改 (modified): ${relative}`);
  }
  const value = {
    clientVersion: manifest.clientVersion, packages: manifest.packages.length, files: expected.length,
    source: manifest.source?.registry ?? null, manifestSha256: ARTIFACT_MANIFEST_ANCHOR,
  };
  cached = {root, value};
  return value;
}

export const resetSdkArtifactCache = () => { cached = undefined; };
export const verifySdkArtifact = options => readSdkArtifact(options);

export async function compareVersions(client, log, notify, options = {}) {
  try {
    let artifact;
    try { artifact = readSdkArtifact(options); }
    catch (error) {
      await log('sdk-artifact-rejected', {artifact: null, error: String(error.message ?? error)});
      await notify?.(upgradeNotice);
      return false;
    }
    const {qualifyHost} = await import('./runtime/host-version-gate.ts');
    const decision = await qualifyHost(client);
    const details = {decision, artifact: artifact.clientVersion, packages: artifact.packages, source: artifact.source};
    if (decision === 'AVAILABLE') { await log('host-qualified', details); return true; }
    await log('host-unqualified', details);
    await notify?.(upgradeNotice);
    return false;
  } catch {
    try { await log('host-check-error', {kind: 'exception'}); } catch {}
    return false;
  }
}
