// Locked Node SDK artifact. tools/build-sdk.mjs builds sdk/ from
// package-lock.json; production loads exactly that committed artifact and
// never runs npm or honours an arbitrary dist override. The complete artifact
// is validated before any SDK module executes.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {readSdkArtifact} from './sdk-artifact.mjs';

export const artifactRoot = path.join(import.meta.dirname, 'sdk');
export const artifactManifest = path.join(artifactRoot, 'manifest.json');
const clientEntry = 'node_modules/@getpaseo/client/dist/daemon-client.js';
const apiEntry = 'node_modules/@getpaseo/client/dist/index.js';
const protocolEntry = 'node_modules/@getpaseo/protocol/dist/agent-title-limits.js';

function entryUrl(root, relative) {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) throw Error(`SDK 工件入口缺失 (missing): ${relative}；请重新安装受审阅的插件工件。`);
  return pathToFileURL(file).href;
}

export async function loadSdkFrom(root) {
  try {
    readSdkArtifact({root, fresh: true});
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`终端 Claude 已拒绝启动：${reason}`);
    throw error;
  }
  const [daemon, api, protocol] = await Promise.all([
    import(entryUrl(root, clientEntry)),
    import(entryUrl(root, apiEntry)),
    import(entryUrl(root, protocolEntry)),
  ]);
  return {
    DaemonClient: daemon.DaemonClient,
    createPaseoApi: api.createPaseoApi,
    MAX_EXPLICIT_AGENT_TITLE_CHARS: protocol.MAX_EXPLICIT_AGENT_TITLE_CHARS,
  };
}

const sdk = await loadSdkFrom(artifactRoot);
export const {DaemonClient, createPaseoApi, MAX_EXPLICIT_AGENT_TITLE_CHARS} = sdk;
export default sdk;
