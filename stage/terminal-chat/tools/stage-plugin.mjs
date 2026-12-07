import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {stampInstanceFile} from './stamp-instance.mjs';

const stage = path.resolve(import.meta.dirname, '..');
const pluginFiles = ['sdk.mjs', 'vendor-version.mjs', 'vendor-sync.mjs', 'provisional-title.mjs'];
const EXCLUDED = new Set([
  'node_modules', 'tools/plugin-files', 'tools/stage-plugin.mjs', stampInstanceFile,
  '.instance-nonce.json', 'server/trusted-roots-location.ts', 'server/legacy-history', 'vendor/node_modules',
]);
const editJson = (file, mutate) => {
  if (!fs.existsSync(file)) return;
  const next = mutate(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (next !== undefined) fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
};

export function stagePlugin(source, destination) {
  const root = fs.realpathSync(source), out = path.resolve(destination);
  const relative = path.relative(root, out);
  if (relative === '' || (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep))) {
    throw Error('Plugin destination must be outside the source tree');
  }
  fs.mkdirSync(out);
  fs.cpSync(root, out, {
    recursive: true,
    filter(file) {
      const name = path.relative(root, file).split(path.sep).join('/');
      return !EXCLUDED.has(name) && (!name.startsWith('provider/') || name === 'provider/icon.svg');
    },
  });
  for (const file of pluginFiles) {
    fs.copyFileSync(path.join(root, 'tools/plugin-files', file), path.join(out, file));
  }
  editJson(path.join(out, 'paseo-plugin.json'), plugin => {
    if (!plugin.build) return undefined;
    delete plugin.build;
    return plugin;
  });
  editJson(path.join(out, 'package.json'), manifest => {
    if (!Object.hasOwn(manifest.scripts ?? {}, 'freeze:legacy-history')) return undefined;
    delete manifest.scripts['freeze:legacy-history'];
    return manifest;
  });
  editJson(path.join(out, 'vendor', 'VERSION.json'), ({entries, packages, excludedOptionalPeers, ...vendor}) => ({
    ...vendor,
    sdkArtifact: 'sdk/manifest.json',
    files: Object.fromEntries(Object.entries(vendor.files).filter(([name]) => !name.startsWith('node_modules/'))),
  }));
  return out;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [destination, source = stage] = process.argv.slice(2);
  if (!destination) throw Error('Usage: node tools/stage-plugin.mjs <new directory> [source stage directory]');
  console.log(stagePlugin(source, destination));
}
