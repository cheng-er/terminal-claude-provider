import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const pluginId = 'terminal-claude-provider';
export const bootstrapRelative = 'terminal-chat/bootstrap.json';

const fail = (code, message) => { throw Object.assign(new Error(message), {code}); };
const inside = (dir, file) => { const r = path.relative(dir, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };
const hashFile = (file, code, label) => {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch { fail(code, `${label} is missing or unreadable: ${file}`); }
};

export function selectInstallation(listing, id = pluginId) {
  const items = Array.isArray(listing) ? listing : Array.isArray(listing?.plugins) ? listing.plugins : null;
  if (!items) fail('BOOTSTRAP_LISTING_INVALID', 'plugin ls output must be an array of plugins');
  const matches = items.filter(item => item?.id === id);
  if (matches.length === 0) fail('BOOTSTRAP_PLUGIN_NOT_FOUND', `plugin ${id} is not installed in the target home`);
  if (matches.length > 1) fail('BOOTSTRAP_PLUGIN_AMBIGUOUS', `plugin ${id} is listed more than once`);
  const item = matches[0], installPath = item.path ?? item.installation?.path;
  if (typeof installPath !== 'string' || !path.isAbsolute(installPath)) fail('BOOTSTRAP_INSTALL_PATH_INVALID', `plugin ${id} has no absolute install path`);
  const revision = item.installation?.currentRevision ?? item.commit;
  if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/i.test(revision)) fail('BOOTSTRAP_REVISION_INVALID', `plugin ${id} has no full commit revision`);
  return {installPath: path.resolve(installPath), revision: revision.toLowerCase(), source: item.installation?.identity ?? null};
}

export function buildBootstrap({home, listing, id = pluginId, bridgePath, artifactManifest, recordedAt = new Date()} = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) fail('BOOTSTRAP_HOME_INVALID', 'PASEO_HOME must be an absolute path');
  const installation = selectInstallation(listing, id);
  if (typeof bridgePath !== 'string' || !path.isAbsolute(bridgePath)) fail('BOOTSTRAP_BRIDGE_INVALID', 'bridge path must be absolute');
  const bridge = path.resolve(bridgePath);
  if (!inside(installation.installPath, bridge)) fail('BOOTSTRAP_BRIDGE_INVALID', `bridge path is outside the installed plugin: ${bridge}`);
  const manifest = artifactManifest ?? path.join(installation.installPath, 'sdk', 'manifest.json');
  if (typeof manifest !== 'string' || !path.isAbsolute(manifest) || !inside(installation.installPath, path.resolve(manifest))) {
    fail('BOOTSTRAP_ARTIFACT_INVALID', 'artifact manifest must be an absolute path inside the installed plugin');
  }
  const manifestPath = path.resolve(manifest);
  const artifactSha = hashFile(manifest, 'BOOTSTRAP_ARTIFACT_INVALID', 'artifact manifest');
  let artifactClientVersion = null;
  try { artifactClientVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).clientVersion ?? null; }
  catch { fail('BOOTSTRAP_ARTIFACT_INVALID', 'artifact manifest is not valid JSON'); }
  return {
    schema: 1, home: path.resolve(home), pluginId: id,
    installPath: installation.installPath, revision: installation.revision, source: installation.source,
    bridge: {path: bridge, sha256: hashFile(bridge, 'BOOTSTRAP_BRIDGE_INVALID', 'bridge')},
    artifact: {manifest: manifestPath, sha256: artifactSha, clientVersion: artifactClientVersion},
    recordedAt: new Date(recordedAt).toISOString(),
  };
}

export function recordBootstrap(options) {
  const record = buildBootstrap(options);
  fs.mkdirSync(path.join(record.home, 'terminal-chat'), {recursive: true, mode: 0o700});
  const file = path.join(record.home, bootstrapRelative);
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, {mode: 0o600, flag: 'wx'});
  try { fs.renameSync(temporary, file); }
  catch (error) { fs.rmSync(temporary, {force: true}); throw error; }
  return {file, record};
}
