import type {PluginHandlerContext, PluginServerContext} from '@getpaseo/plugin/server';
import {
  sessionsArchiveBlockersRpc, sessionsArchiveBlockersSchema, sessionsArchiveRpc, sessionsArchiveSchema,
} from '../shared/sessions-contract.ts';
import {registerAction, registerReadModel} from './diagnostic-outlet.ts';
import {matchesSessionAgent, readManagedSession, type ResolveSessionsRuntime} from './sessions-read-model.ts';

async function hasChildren(agents: PluginHandlerContext['paseo']['agents'], agentId: string) {
  const result = await agents.list({
    filter: {labels: {'paseo.parent-agent-id': agentId}, includeArchived: false, includeBackground: true},
    page: {limit: 1},
  });
  return result.entries.length > 0 || result.pageInfo.hasMore;
}

export function registerSessionsActions(host: PluginServerContext, resolveRuntime: ResolveSessionsRuntime) {
  registerReadModel(host, sessionsArchiveBlockersRpc, sessionsArchiveBlockersSchema, async (
    {ids}: {ids: string[]}, {paseo}: PluginHandlerContext,
  ) => {
    const runtime = resolveRuntime();
    if (!runtime) throw new Error();
    const blockedIds: string[] = [];
    for (const id of new Set(ids)) {
      const row = readManagedSession(runtime.registry, id);
      if (row?.state === 'start-failed' && await hasChildren(paseo.agents, row.agentId)) blockedIds.push(id);
    }
    return {blockedIds};
  });

  const pending = new Set<string>();
  registerAction(host, sessionsArchiveRpc, sessionsArchiveSchema, async ({id}: {id: string}, {paseo}: PluginHandlerContext) => {
    if (pending.has(id)) return {ok: false, code: 'ARCHIVE_IN_PROGRESS'};
    const runtime = resolveRuntime();
    if (!runtime) return {ok: false, code: 'SESSIONS_UNAVAILABLE'};
    const row = readManagedSession(runtime.registry, id);
    if (row?.state !== 'start-failed') return {ok: false, code: 'NOT_FAILED'};
    pending.add(id);
    try {
      const handle = paseo.agents.ref(row.agentId);
      const agent = (await handle.refresh())?.agent;
      if (!agent || agent.archivedAt != null || !matchesSessionAgent(agent, id, row.agentId)) return {ok: false, code: 'NOT_FAILED'};
      const children = await hasChildren(paseo.agents, row.agentId);
      if (resolveRuntime()?.registry !== runtime.registry) return {ok: false, code: 'SESSIONS_UNAVAILABLE'};
      const current = readManagedSession(runtime.registry, id);
      if (current?.state !== 'start-failed' || current.agentId !== row.agentId ||
          current.runId !== row.runId || current.epoch !== row.epoch) return {ok: false, code: 'NOT_FAILED'};
      if (children) return {ok: false, code: 'HAS_CHILD_SESSIONS'};
      await handle.archive();
      return {ok: true};
    } finally { pending.delete(id); }
  });
}
