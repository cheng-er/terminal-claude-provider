import fs from 'node:fs';
import path from 'node:path';
import type {PluginHandlerContext, PluginServerContext} from '@getpaseo/plugin/server';
import {SESSION_FAILURE_HINTS, sessionsListRpc, sessionsListSchema, type SessionItem} from '../shared/sessions-contract.ts';
import {registerReadModel} from './diagnostic-outlet.ts';
import {
  isLiveManagedRegistration, ordinaryDirStat, readCoordinatorLockState, readOrdinaryJson,
} from './fs-read.mjs';

export type ResolveSessionsRuntime = () => {registry: string} | null;
type Agents = PluginHandlerContext['paseo']['agents'];
type AgentHandle = ReturnType<Agents['ref']>;
type Agent = NonNullable<Awaited<ReturnType<AgentHandle['refresh']>>>['agent'];
const sessionId = /^terminal-[a-zA-Z0-9-]+$/;
const registrationId = /^[a-zA-Z0-9_-]{1,128}$/;

export function readManagedSession(registry: string, id: string) {
  if (!sessionId.test(id)) return null;
  const row = readOrdinaryJson(path.join(registry, 'managed', id + '.json'), {optional: true})?.value;
  if (row?.v !== 1 || row.acpSessionId !== id ||
      typeof row.agentId !== 'string' || !registrationId.test(row.agentId)) return null;
  return row;
}

function matchesNativeSession(value: unknown, id: string) {
  if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 || !('data' in value)) return false;
  const {data} = value;
  return !!data && typeof data === 'object' && 'sessionId' in data && data.sessionId === id;
}

export function matchesSessionAgent(agent: Agent, id: string, agentId: string) {
  if (agent.id !== agentId || agent.provider !== 'terminal-claude' || !agent.persistence) return false;
  const {sessionId: sid, metadata} = agent.persistence;
  const native = metadata?.pluginProviderPersistence;
  if (native !== undefined && !matchesNativeSession(native, id)) return false;
  if (sid?.startsWith('plugin:')) {
    try { return matchesNativeSession(JSON.parse(sid.slice(7)), id); } catch { return false; }
  }
  return sid === id || (!sid && native !== undefined);
}

function liveCoordinator(registry: string, now: number) {
  try {
    return readCoordinatorLockState(registry, now).running === true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

const textField = (value: unknown) => typeof value === 'string' && value.trim() ? value : null;

function timeField(...values: unknown[]) {
  for (const value of values) {
    const time = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
    if (Number.isSafeInteger(time) && time >= 0) return time;
  }
  return null;
}

function readBindingsMap(registry: string) {
  const bindings = readOrdinaryJson(path.join(registry, 'bindings.json'), {optional: true})?.value;
  if (bindings && (bindings.v !== 1 || !bindings.bindings ||
      typeof bindings.bindings !== 'object' || Array.isArray(bindings.bindings))) throw new TypeError();
  return (bindings?.bindings ?? null) as Record<string, Record<string, unknown>> | null;
}

function visibleTerminal(registry: string, row: Record<string, unknown>, bindings?: Record<string, Record<string, unknown>> | null) {
  if (row.terminalVisible === true) return true;
  if (typeof row.terminalId !== 'string' || !registrationId.test(row.terminalId)) return null;
  try {
    const map = bindings !== undefined ? bindings : readBindingsMap(registry);
    if (map?.[row.terminalId]?.terminalVisible === true) return true;
    return typeof row.terminalVisible === 'boolean' ? row.terminalVisible : null;
  } catch {
    return null;
  }
}

type SessionObservation = (result: 'pass' | 'degraded' | 'unverified', running: number | null) => void;

async function collectSessions(registry: string, agents: Agents, observe?: SessionObservation) {
  const checkedAt = Date.now();
  const directory = path.join(registry, 'managed');
  const items: SessionItem[] = [];
  if (!ordinaryDirStat(registry)) throw new Error();
  if (!fs.lstatSync(directory, {throwIfNoEntry: false})) {
    observe?.('unverified', null);
    return {items, checkedAt};
  }
  if (!ordinaryDirStat(directory)) throw new TypeError();
  const running = liveCoordinator(registry, checkedAt);
  let verified = false, hostReadFailed = false;
  for (const name of fs.readdirSync(directory).sort()) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    try {
      const row = readManagedSession(registry, id);
      if (!row) continue;
      let agent: Agent | null;
      try { agent = (await agents.ref(row.agentId).refresh())?.agent ?? null; }
      catch { hostReadFailed = true; continue; }
      if (agent && (!matchesSessionAgent(agent, id, row.agentId) || agent.archivedAt != null)) continue;
      let state: SessionItem['state'];
      let bindings: Record<string, Record<string, unknown>> | null | undefined;
      if (!agent) state = 'leftover';
      else if (row.state === 'start-failed') state = 'failed';
      else if (running && ['starting', 'running'].includes(row.state)) {
        bindings = readBindingsMap(registry);
        if (isLiveManagedRegistration(registry, row, bindings, {strictBinding: true})) state = 'running';
        else continue;
      } else continue;
      const startedAt = typeof row.startedAt === 'string' ? Date.parse(row.startedAt) : NaN;
      const activity = agent as {lastActivityAt?: unknown; updatedAt?: unknown} | null;
      items.push({
        id, state, startedAt: Number.isFinite(startedAt) && startedAt >= 0 ? startedAt : null,
        title: agent ? textField(agent.title) ?? textField(row.title) : null,
        cwd: textField(agent?.cwd) ?? textField(row.cwd),
        agentRef: state === 'running' && agent ? {agentId: agent.id} : null,
        lastActivityAt: timeField(activity?.lastActivityAt, activity?.updatedAt, row.updatedAt),
        terminalVisible: state === 'running' ? visibleTerminal(registry, row, bindings) : null,
        failureHint: state === 'failed' ? SESSION_FAILURE_HINTS[0] : state === 'leftover' ? SESSION_FAILURE_HINTS[1] : null,
      });
      if (agent) verified = true;
    } catch {
      continue;
    }
  }
  observe?.(hostReadFailed ? 'degraded' : verified ? 'pass' : 'unverified',
    verified && !hostReadFailed ? items.filter(item => item.state === 'running').length : null);
  return {items, checkedAt};
}

export function registerSessionsReadModel(host: PluginServerContext, resolveRuntime: ResolveSessionsRuntime, observe?: () => SessionObservation) {
  registerReadModel(host, sessionsListRpc, sessionsListSchema, (_input, {paseo}: PluginHandlerContext) => {
    const runtime = resolveRuntime();
    if (!runtime) throw new Error();
    return collectSessions(runtime.registry, paseo.agents, observe?.());
  });
}
