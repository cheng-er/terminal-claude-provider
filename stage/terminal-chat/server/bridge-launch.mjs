import path from 'node:path';
import {readOrdinaryJson} from './fs-read.mjs';

export function bridgeEnvironment(launch, trusted, paseoHome, sessionEnv = {}) {
  const env = launch.env ?? {};
  const effectiveEnv = {...env, ...sessionEnv};
  let daemonUrl;
  if (!Object.hasOwn(env, 'TERMINAL_CHAT_DAEMON_URL')) {
    try { daemonUrl = readOrdinaryJson(trusted.runtimeFile).value?.url; } catch {}
  }
  return {
    ...(typeof daemonUrl === 'string' ? {TERMINAL_CHAT_DAEMON_URL: daemonUrl} : {}),
    ...(!Object.hasOwn(effectiveEnv, 'TERMINAL_CHAT_LOG_DIR') && !Object.hasOwn(effectiveEnv, 'TERMINAL_CHAT_LOG')
      ? {TERMINAL_CHAT_LOG_DIR: trusted.registry} : {}),
    ...(!Object.hasOwn(env, 'TERMINAL_CHAT_PASEO_CONFIG') ? {TERMINAL_CHAT_PASEO_CONFIG: path.join(paseoHome, 'config.json')} : {}),
  };
}

export function bridgeLaunch(launch, trusted) {
  if (!trusted.pluginRoot) return launch;
  const args = launch.args ?? [];
  const target = path.join(trusted.pluginRoot, 'bridge.mjs');
  return {...launch, args: args.length
    ? args.map(arg => path.win32.basename(arg).toLowerCase() === 'bridge.mjs' ? target : arg)
    : [target]};
}
