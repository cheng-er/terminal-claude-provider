import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runAcpProvider} from '@getpaseo/plugin/server/acp';
import {negotiateProviderCapabilities, PROVIDER_PROTOCOL_VERSION} from '@getpaseo/plugin/server/provider';
import type {
  ProviderCatalogOptions, ProviderConnection, ProviderConnectRequest,
  ProviderEvent, ProviderInput, ProviderLaunch, ProviderRegistration, ProviderStatus, ProviderStatusRequest,
} from '@getpaseo/plugin/server/provider';
import type {AcpTransformer} from '@getpaseo/plugin/server/acp';
import type {PluginServerContext} from '@getpaseo/plugin/server';
import {registerHostSettings} from './server/host-settings';
import * as hostSettingsModule from './server/host-settings';
import {wrapTerminalConnection} from './server/lifecycle.mjs';
import {PromptBinding} from './server/prompt-binding.mjs';
import {archiveProviderSession, bridgeConnector as connectBridge, readProviderCatalog} from './server/transport.mjs';
import {bridgeEnvironment, bridgeLaunch} from './server/bridge-launch.mjs';
import {noticeTransformer} from './server/notice-transformer.mjs';
import {toolDetailTransformer} from './server/tool-detail-transformer.mjs';
import {ApprovalCards, approvalConnector} from './server/approval.mjs';
import {SteerSession, steerConnector} from './server/steer.mjs';
import {runtime} from './server/trusted-bootstrap';
import * as bootstrap from './server/trusted-bootstrap';
import {registerFirstRunSetup} from './server/first-run-setup.ts';
import {registerAdminReadings as registerReadings} from './server/admin-readings.mjs';
import {createExperienceEvidence, legacyQualificationReply, registerAdminExperience} from './server/admin-experience.ts';
import {registerSessionsReadModel} from './server/sessions-read-model.ts';
import {registerSessionsActions} from './server/sessions-actions.ts';
import {registerCleanupReadingsAndActions} from './server/cleanup-service.mjs';
import {registerVersionsReadModel} from './server/versions-read-model.mjs';
import {createTerminalClaudeUsageSource} from './server/usage-source.ts';
import {overviewSchema} from './shared/admin-contract.ts';
import {emitDiagnostic} from './server/diagnostic-outlet.ts';
import {commitCurrentPlugin as publishCurrentPlugin, preparePluginShims, usesManagedShims} from './server/plugin-shims.mjs';
import {handoffCoordinatorIfNeeded} from './server/coordinator-handoff.mjs';
import {readManagedOpenState, readOrdinaryJson} from './server/fs-read.mjs';
import {preflightMcpOpen} from './shared/mcp-open.mjs';
import {
  CLOSE_ACK_MS, CLOSE_EXIT_MS, CLOSE_FORCE_MS, CLOSE_TOTAL_MS, PLUGIN_SHUTDOWN_MS, PLUGIN_GRACE_MS,
} from './shared/close-budgets.mjs';

const STATUS_CODES = {
  unavailable: 'TRUSTED_ROOTS_UNAVAILABLE',
  runtimeInvalid: 'TERMINAL_CHAT_RUNTIME_INVALID',
  registryMissing: 'TERMINAL_CHAT_REGISTRY_MISSING',
  artifactMissing: 'TERMINAL_CHAT_ARTIFACT_MISSING',
} as const;

const PATH_SPAWNED_OR_READ_ARTIFACTS: ReadonlyArray<readonly [string, string]> = [
  ['bridge.mjs', 'bridge entry point'], ['managed-boot.mjs', 'coordinator bootstrap'],
  ['coordinator.mjs', 'coordinator entry point'], ['managed-launcher.mjs', 'managed terminal launcher'],
  ['model-manifest-probe.mjs', 'model manifest probe'], ['hook/register.mjs', 'session registration hook'],
  ['hook/notify.mjs', 'permission notification hook'], ['sdk/manifest.json', 'SDK manifest'],
  ['package-lock.json', 'SDK lockfile'],
];

const UNTRUSTED_ERROR = {code: STATUS_CODES.unavailable, message: `Trusted runtime directories are unavailable (${STATUS_CODES.unavailable}).`};
const ARCHIVED_OPEN_ERROR = {message: 'This session is archived and cannot be reopened.'};
const CANCELLED_OPEN_ERROR = {message: 'The session was closed before it finished opening.'};
const TRANSPORT_LOST_ERROR = {
  code: 'BRIDGE_TRANSPORT_LOST',
  message: 'Terminal bridge connection lost; verify the terminal output before retrying.',
};
const DIRECT_OPEN_REQUIRED = {code: 'DIRECT_MCP_OPEN_REQUIRED', message: '暂时无法打开终端，请查看状态与兼容情况。'};
const INVALID_OPEN_CONFIG = {code: 'MCP_OPEN_CONFIG_INVALID', message: 'Invalid Terminal Claude MCP open configuration.'};
const OPEN_IDENTITY_CONFLICT = {code: 'MANAGED_IDENTITY_CONFLICT', message: 'This terminal session belongs to another agent.'};
const FOREIGN_SESSION_CLOSE = {
  code: 'SESSION_OWNED_BY_OTHER_CONNECTION',
  message: 'This session belongs to another connection and cannot be closed from this connection.',
};
const UNCONFIRMED_EXIT = {code: 'DIRECT_MCP_EXIT_UNCONFIRMED', message: 'The bridge process has not confirmed its exit. Retry closing the session.'};
const CLOSE_ERRORS = {
  bridge: {code: 'DIRECT_MCP_BRIDGE_CLOSE_FAILED', message: 'The bridge process exited before the close request completed.'},
  run: {code: 'DIRECT_MCP_EXIT_UNCONFIRMED', message: 'The bridge process exited, but the previous run has not confirmed its exit.'},
  pending: UNCONFIRMED_EXIT,
} as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function isKind(target: string, kind: 'file' | 'dir'): boolean {
  try {
    const stat = fs.lstatSync(target);
    return !stat.isSymbolicLink() && (kind === 'file' ? stat.isFile() : stat.isDirectory());
  } catch { return false; }
}

function hasValidSdkManifestEntries(manifestFile: string): boolean {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const entries = isPlainObject(parsed) ? parsed.entries : null;
    if (!Array.isArray(entries) || !entries.length) return false;
    const sdkDir = path.dirname(manifestFile);
    return entries.every((entry: unknown) => {
      if (typeof entry !== 'string' || !entry || path.isAbsolute(entry)) return false;
      const resolved = path.resolve(sdkDir, entry), inside = path.relative(sdkDir, resolved);
      return !inside.startsWith('..') && !path.isAbsolute(inside) && isKind(resolved, 'file');
    });
  } catch { return false; }
}

type TrustedRuntime = NonNullable<ReturnType<typeof bootstrap.resolveTrustedRuntime>>;
type Connector = ReturnType<typeof steerConnector>;
type OpenCleanupResult = 'done' | keyof typeof CLOSE_ERRORS;
type PendingOpenEntry = {
  sessionId: string; requestId: string; nativeId?: string; draft?: boolean; waitForArchive?: Promise<void>; archived: boolean;
  cancelled: boolean; cancelWait: () => void; connector?: Connector; connecting?: Promise<ProviderConnection>;
  cancel: () => Promise<OpenCleanupResult>;
  closeHandles?: () => void; session?: SessionRecord; opened?: boolean; cleanup?: Promise<OpenCleanupResult>;
  finalized?: boolean; watchingLateExit?: boolean;
};
type ClosingState = {
  requestId: string; events: ProviderEvent[]; settle: () => void; accepting: boolean; failedOpen: boolean;
  running: Promise<{code: string; message: string} | undefined> | undefined; checkingIdle: boolean;
  idleRequestIds?: Set<string>;
  ownerFailureWaiters?: Set<(error: {code: string; message: string}) => void>;
  abortIdleCheck?: () => void;
  shutdownResult?: {code: string; message: string};
};
type SessionRecord = {
  sessionId: string; nativeId?: string; binding: PromptBinding; connection: ProviderConnection;
  emit: (event: ProviderEvent) => void;
  unsubscribe: () => void; connector: Connector; closing: ClosingState; approvals: ApprovalCards;
  steer: SteerSession; draft: boolean; promptInFlight: number; detaching: boolean; released: boolean; closedEmitted: boolean;
  disconnected?: boolean; idleCanStopAt?: number; transportLostError?: typeof TRANSPORT_LOST_ERROR; runtimeFailedEmitted?: boolean;
  idleRetryRequestIds?: Set<string>; detachPromise?: Promise<void>;
  isIdle: () => boolean;
  emitClosed: () => void; detach: () => Promise<void>; release: () => boolean;
};

function classifyOpenExit(entry: PendingOpenEntry): OpenCleanupResult {
  const connector = entry.connector;
  if (!connector) return 'done';
  const status = connector.exitStatus();
  if (!status) return 'pending';
  if (!('code' in status)) return 'done';
  if (status.code === 73) return 'run';
  if (status.code !== 0 || (entry.draft !== true && connector.sessionOpenWritten() && !connector.explicitCloseSent())) return 'bridge';
  return 'done';
}

function persistentNativeId(persistence: {version?: unknown; data?: unknown} | null | undefined): string | undefined {
  if (persistence?.version !== undefined && persistence.version !== 1) return undefined;
  const nativeId = (persistence?.data as {sessionId?: unknown} | null)?.sessionId;
  return typeof nativeId === 'string' && /^terminal-[a-zA-Z0-9-]+$/.test(nativeId) ? nativeId : undefined;
}

function rejectOpenConfig(): never {
  throw Object.assign(Error(INVALID_OPEN_CONFIG.message), {code: INVALID_OPEN_CONFIG.code});
}

function preflightProviderOpen(input: Extract<ProviderInput, {type: 'session.open'}>, launch: ProviderLaunch, trusted: TrustedRuntime) {
  const nativeId = persistentNativeId(input.persistence);
  if (input.persistence != null && !nativeId) rejectOpenConfig();

  const env = {...launch.env, ...input.config.env};
  const agentIds = Object.entries(env).filter(([key]) => key.toUpperCase() === 'PASEO_AGENT_ID').map(([, value]) => value);
  if (new Set(agentIds).size > 1) rejectOpenConfig();
  const agentId = agentIds[0];
  const serverMap = input.config.mcpServers ?? {};
  if (!isPlainObject(serverMap)) rejectOpenConfig();
  const servers = Object.entries(serverMap).filter(([name]) => name.toLowerCase() === 'paseo').map(([name, server]) => {
    if (!isPlainObject(server)) rejectOpenConfig();
    const headers = server.headers ?? {};
    if (!isPlainObject(headers)) rejectOpenConfig();
    return {name, type: server.type, url: server.url, headers: Object.entries(headers).map(([name, value]) => ({name, value}))};
  });

  let daemonUrl: unknown;
  if (servers.length) {
    let runtimeConfig: unknown;
    try { runtimeConfig = readOrdinaryJson(trusted.runtimeFile).value; } catch { rejectOpenConfig(); }
    if (!isPlainObject(runtimeConfig) || !runtimeConfig.managedEnabled) rejectOpenConfig();
    daemonUrl = runtimeConfig.url;
  }
  const upstream = preflightMcpOpen({servers, agentId, sessionId: nativeId ?? 'terminal-preflight', load: !!nativeId, daemonUrl});
  if (nativeId && upstream) readManagedOpenState(trusted.registry, nativeId, agentId);
  return upstream === null;
}

async function closePhase(work: () => Promise<unknown>, budget: number, deadline: number) {
  const remaining = Math.min(budget, deadline - Date.now());
  if (remaining <= 0) return 'timeout';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), remaining); });
  try { return await Promise.race([Promise.resolve().then(work).then(() => 'done' as const), timeout]); }
  catch { return 'failed'; }
  finally { clearTimeout(timer); }
}

const closeWithin = (work: () => Promise<unknown>, budget: number) => closePhase(work, budget, Date.now() + budget);

export default function contribute(server: PluginServerContext) {
  const experience = createExperienceEvidence();
  const resolveTrustedRuntime = () => {
    let selection: ReturnType<typeof bootstrap.resolveTrustedRuntimeInfo> | undefined;
    const trusted = bootstrap.resolveTrustedRuntime(info => { selection = info; });
    const home = path.resolve(process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'));
    experience.rememberRuntime(trusted, home, selection);
    return trusted;
  };
  const commitCurrentPlugin = async (stateRoot: string, pluginRoot: string, commit: string | null, options: {signal: AbortSignal}) => {
    const observed = experience.peek();
    await publishCurrentPlugin(stateRoot, pluginRoot, commit, options);
    if (!options.signal.aborted) experience.currentPluginPublished(observed);
  };
  const registerAdminReadings = (
    host: PluginServerContext, resolve: () => TrustedRuntime | null, provider: ProviderRegistration, observed: typeof qualifications,
  ) => registerReadings(host, resolve, provider, observed, experience.observeOverview);
  const bridgeConnector = (launch: ProviderLaunch, env: Record<string, string>, binding: PromptBinding, callbacks: {
    onHostRejection?: (message: string) => void;
    onHostQualification?: (bridge: symbol, message: unknown) => void;
    isCapabilityProbe?: () => boolean;
    onTransportLost?: () => void;
  }) => {
    const active = experience.current(), bridges = new Set<symbol>();
    let disconnected = false;
    return connectBridge(launch, env, binding, {...callbacks,
      onHostQualification(bridge: symbol, message: unknown) {
        callbacks.onHostQualification?.(bridge, legacyQualificationReply(message));
        if (disconnected) return;
        if (message === null) bridges.delete(bridge);
        else bridges.add(bridge);
        experience.qualification(active, bridge, message);
      },
      onTransportLost() {
        disconnected = true;
        for (const bridge of bridges) experience.qualification(active, bridge, null);
        bridges.clear();
        callbacks.onTransportLost?.();
      },
    });
  };
  const qualifications = new Map<symbol, {version: string | null; qualifiedAt: number}>();
  function rememberQualification(bridge: symbol, message: unknown) {
    const reply = overviewSchema.hostQualificationReply.safeParse(message);
    if (!reply.success || reply.data.qualifiedAt == null || reply.data.version === undefined) {
      qualifications.delete(bridge);
      return;
    }
    const {version, qualifiedAt} = reply.data;
    if (qualifiedAt >= (qualifications.get(bridge)?.qualifiedAt ?? 0)) qualifications.set(bridge, {version, qualifiedAt});
  }
  const closingSessions = new Map<string, SessionRecord>();
  const closingOpens = new Map<string, PendingOpenEntry>();
  const openCloseWaiters = new WeakMap<Promise<OpenCleanupResult>, Array<(result: OpenCleanupResult) => void>>();
  const settledOpenCloseFailures = new Map<string, keyof typeof CLOSE_ERRORS>();
  const activeConnections = new Set<() => Promise<void>>();
  let stopping = false;
  const upgrade = new AbortController();
  let startup: Promise<void> | undefined;
  function initializeManagedRelease(trusted: TrustedRuntime) {
    if (startup) return startup;
    const currentPromise = (async () => {
      upgrade.signal.throwIfAborted();
      let parsed: unknown;
      try { parsed = JSON.parse(fs.readFileSync(trusted.runtimeFile, 'utf8')); }
      catch (error) { throw Error(STATUS_CODES.runtimeInvalid, {cause: error}); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          !('url' in parsed) || typeof parsed.url !== 'string' || !parsed.url.trim()) {
        throw Error(STATUS_CODES.runtimeInvalid);
      }
      const {url} = parsed;
      await preparePluginShims(trusted.stateRoot, trusted.pluginRoot, trusted.pluginCommit);
      upgrade.signal.throwIfAborted();
      const handoff = await handoffCoordinatorIfNeeded({...trusted, url, nodePath: process.execPath, signal: upgrade.signal});
      const code = handoff.code;
      if (code === 'COORDINATOR_HANDOFF_TIMEOUT' || code === 'COORDINATOR_PROTOCOL_INCOMPATIBLE') {
        emitDiagnostic(code);
        throw Error(code);
      }
      if (!stopping && !upgrade.signal.aborted) {
        await commitCurrentPlugin(trusted.stateRoot, trusted.pluginRoot, trusted.pluginCommit, {signal: upgrade.signal});
      }
    })().catch(error => {
      if (startup === currentPromise && !stopping) startup = undefined;
      throw error;
    });
    startup = currentPromise;
    return currentPromise;
  }
  async function shutdownBridge(connector:ReturnType<typeof steerConnector>,graceful:()=>Promise<unknown>,deadline:number){
    const remaining = Math.max(0, Math.min(PLUGIN_SHUTDOWN_MS, deadline - Date.now()));
    const finalizationMs = 100;
    const finishBy = performance.now() + remaining;
    const phase = (work: () => Promise<unknown>, reserve: number) =>
      closePhase(work, Math.max(0, finishBy - performance.now() - reserve), deadline);
    const drainReserve = PLUGIN_SHUTDOWN_MS - PLUGIN_GRACE_MS + finalizationMs;
    const normal = await phase(async () => {
      const {bridgeDrainDeadlines} = await import('./shared/close-budgets.mjs');
      const exit = connector.waitForExit();
      bridgeDrainDeadlines.set(exit, Math.min(bridgeDrainDeadlines.get(exit) ?? Infinity, finishBy - drainReserve));
      await graceful();
    }, drainReserve);
    if (connector.exitStatus()) {
      if (normal === 'timeout' && await phase(() => connector.shutdown(true), finalizationMs) === 'timeout') {
        emitDiagnostic('PROBE_FAILED');
      }
      return;
    }
    if (await phase(() => connector.forceShutdown(true), finalizationMs) !== 'done') emitDiagnostic('PROBE_FAILED');
  }
  const hostSettings = registerHostSettings(server, {protectedRoots: runtime.protectedRoots, resolveRuntime: resolveTrustedRuntime});
  registerFirstRunSetup(server, bootstrap.resolveTrustedRuntimeInfo);
  const idleCloseTerminal = async () => {
    const read = await hostSettings.settings.read();
    return read.status === 'ready' && (read.values as Record<string, unknown>)?.idleCloseTerminal === true;
  };
  const archiving = new Map<string, Promise<void>>();
  const activeSessions = new Set<SessionRecord>();
  const pendingOpens = new Set<PendingOpenEntry>();
  registerSessionsReadModel(server, resolveTrustedRuntime, experience.observeSessions);
  registerSessionsActions(server, resolveTrustedRuntime);
  registerCleanupReadingsAndActions(experience.cleanupObserver(server), resolveTrustedRuntime);
  registerVersionsReadModel(server, resolveTrustedRuntime);
  registerAdminExperience(server, experience, undefined, {hostSettings, compareWithRuntime: hostSettingsModule.compareWithRuntime},
    resolveTrustedRuntime);
  const usageSource = createTerminalClaudeUsageSource(resolveTrustedRuntime);
  if (typeof server.registerUsageSource === 'function') server.registerUsageSource(usageSource.source);

  server.registerProvider(registerAdminReadings(server, resolveTrustedRuntime, {
    id: 'terminal-claude', label: 'Terminal Claude', icon: 'provider/icon.svg', command: ['node'],
    async getCatalogCacheKey(options: ProviderCatalogOptions) {
      const trusted = resolveTrustedRuntime();
      if (!trusted) return 'trusted-roots-unavailable';
      const cwd = options.scope === 'workspace' ? options.cwd : null;
      return createHash('sha256').update(JSON.stringify([trusted.runtimeFile, trusted.registry, cwd])).digest('hex');
    },
    async status(_request?: ProviderStatusRequest): Promise<ProviderStatus> {
      const unavailable = (diagnostic: string) => ({available: false, diagnostic});
      if (process.platform !== 'win32') return unavailable('Terminal Claude currently supports Windows only (UNSUPPORTED_PLATFORM).');
      const trusted = resolveTrustedRuntime();
      if (!trusted) return unavailable(UNTRUSTED_ERROR.message);
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(trusted.runtimeFile, 'utf8'));
        if (!isPlainObject(parsed)) return unavailable(`Invalid terminal runtime configuration (${STATUS_CODES.runtimeInvalid}).`);
      } catch {
        return unavailable(`Could not read the terminal runtime configuration (${STATUS_CODES.runtimeInvalid}).`);
      }
      if (!isKind(trusted.registry, 'dir')) return unavailable(`The terminal registry directory is unavailable (${STATUS_CODES.registryMissing}).`);
      for (const [relative, category] of PATH_SPAWNED_OR_READ_ARTIFACTS) {
        const file = path.join(trusted.pluginRoot, relative);
        if (!isKind(file, 'file')) return unavailable(`The plugin ${category} is missing or unreadable (${STATUS_CODES.artifactMissing}).`);
        if (relative === 'sdk/manifest.json' && !hasValidSdkManifestEntries(file)) {
          return unavailable(`A plugin SDK entry point is missing or unreadable (${STATUS_CODES.artifactMissing}).`);
        }
      }
      return {available: true, diagnostic: 'Ready'};
    },
    async connect(request: ProviderConnectRequest) {
      if (stopping) throw Error('Provider closed');
      if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) throw Error('ACP adapter requires provider protocol 1');
      const launch = request.launch;
      if (!launch) throw Error('Terminal Claude launch is unavailable');
      let receive: (event: Record<string, unknown>) => void = () => {};
      const turnTransformer: AcpTransformer = {
        notification(notification, context) {
          if (notification.method === '_terminal_chat/turn') receive({...notification.params, sessionId: context.sessionId});
          return null;
        },
      };
      const options = {
        id: 'terminal-claude', label: 'Terminal Claude', command: ['node'],
        transformers: [turnTransformer, noticeTransformer(), toolDetailTransformer()],
      };
      const listeners = new Set<(event: ProviderEvent) => void>();
      const sessions = new Map<string, SessionRecord>();
      const opening = new Map<string, PendingOpenEntry>();
      const openingConnectors = new Set<Connector>();
      const inFlightCloseRequests = new Map<string, Promise<void>>();
      let closed = false, shutdown: Promise<void> | undefined;
      let catalog: Promise<ProviderConnection> | undefined, unsubscribeCatalog: (() => void) | undefined;
      const emit = (event: ProviderEvent) => listeners.forEach(listener => listener(event));
      const failReq = (requestId: string, error: {code?: string; message: string}) =>
        emit({type: 'request.failed', requestId, error} as ProviderEvent);
      const completeReq = (requestId: string) => emit({type: 'request.completed', requestId} as ProviderEvent);
      const closeSessionHandles = (s: {steer: SteerSession; approvals: ApprovalCards; binding: PromptBinding}) => {
        s.steer.close(); s.approvals.close(); s.binding.close();
      };
      const hasUnfinishedWork = (session: SessionRecord) => wrapped.hasUnfinishedTurn(session.sessionId) ||
        session.steer.hasActiveTurn() || session.promptInFlight > 0 ||
        session.steer.pending.size > 0 || session.approvals.pending.size > 0;
      const isSessionIdle = (session: SessionRecord) => !session.closing.running && !session.detaching &&
        !session.released && !hasUnfinishedWork(session);
      const waitClosing = async (entry: SessionRecord) => {
        if (entry.closing.running) await entry.closing.running.catch(() => {});
      };
      const buildTrustedRequest = (trusted: TrustedRuntime, sessionEnv?: Readonly<Record<string, string>>) => {
        const paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');
        const trustedEnv = {TERMINAL_CHAT_RUNTIME: trusted.runtimeFile, TERMINAL_CHAT_REGISTRY: trusted.registry};
        const managedRelease = usesManagedShims(trusted.pluginRoot);
        const currentLaunch = bridgeLaunch(launch, trusted);
        const trustedLaunch = {
          ...currentLaunch,
          env: {...currentLaunch.env, ...bridgeEnvironment(currentLaunch, trusted, paseoHome, sessionEnv), ...trustedEnv},
        };
        const trustedRequest = {
          ...request, capabilities: aggregate.capabilities,
          launch: managedRelease
            ? {...trustedLaunch, env: {...trustedLaunch.env, TERMINAL_CHAT_HOT_STATE_ROOT: trusted.stateRoot}}
            : trustedLaunch,
        };
        return {trustedEnv, managedRelease, trustedLaunch, trustedRequest};
      };
      const forceStopConnector = (connector: Connector, detachFlag: boolean, deadline: number) =>
        closePhase(async () => {
          try { await connector.forceShutdown(detachFlag); } catch { await connector.waitForExit(); }
        }, CLOSE_FORCE_MS, deadline);
      const releaseOpening = (entry: PendingOpenEntry) => {
        if (opening.get(entry.sessionId) === entry) opening.delete(entry.sessionId);
        pendingOpens.delete(entry);
      };
      const finalizeOpening = (entry: PendingOpenEntry, outcome: OpenCleanupResult) => {
        if (entry.finalized) return;
        entry.finalized = true;
        if (!stopping && entry.watchingLateExit && (outcome === 'run' || outcome === 'bridge')) {
          settledOpenCloseFailures.set(entry.sessionId, outcome);
        }
        entry.session?.release();
        releaseOpening(entry);
        try {
          if (!closed) {
            failReq(entry.requestId, CANCELLED_OPEN_ERROR);
            if (entry.opened) entry.session?.emitClosed();
          }
        } finally {
          if (closingOpens.get(entry.sessionId) === entry) closingOpens.delete(entry.sessionId);
        }
      };
      const watchLateExit = (entry: PendingOpenEntry) => {
        const connector = entry.connector;
        if (!connector) return;
        const alreadyWatching = entry.watchingLateExit;
        entry.watchingLateExit = true;
        const settleExited = () => {
          if (entry.finalized || entry.cleanup || !connector.exitStatus()) return false;
          finalizeOpening(entry, classifyOpenExit(entry));
          return true;
        };
        if (settleExited() || alreadyWatching) return;
        void connector.waitForExit().then(settleExited, () => {});
      };
      const cancelOpening = (entry: PendingOpenEntry) => {
        if (entry.cleanup) return entry.cleanup;
        closingOpens.set(entry.sessionId, entry);
        entry.cancelled = true;
        entry.cancelWait();
        const cleanup = Promise.withResolvers<OpenCleanupResult>();
        entry.cleanup = cleanup.promise;
        const {connector, connecting} = entry;
        const detach = entry.draft === true;
        try {
          if (connector) {
            const stopBridge = detach ? connector.shutdown(true) : connector.shutdown(false, entry.nativeId ? 'cancel-open' : true);
            const sdkClosed = connecting?.then(connection => connection.close(), () => {});
            void Promise.allSettled([stopBridge, sdkClosed]);
            entry.closeHandles?.();
          }
        } catch (error) {
          cleanup.reject(error);
          return cleanup.promise;
        }
        void Promise.resolve().then(async () => {
          if (connector) {
            const deadline = Date.now() + CLOSE_TOTAL_MS;
            if (!connector.exitStatus()) await closePhase(() => connector.waitForExit(), CLOSE_EXIT_MS, deadline);
            if (!connector.exitStatus()) await forceStopConnector(connector, detach, deadline);
          }
          const raw = classifyOpenExit(entry);
          const result = raw === 'done' ? (settledOpenCloseFailures.get(entry.sessionId) ?? 'done') : raw;
          if (result === 'pending') {
            entry.cleanup = undefined;
            watchLateExit(entry);
          } else {
            finalizeOpening(entry, raw);
          }
          const waiters = openCloseWaiters.get(cleanup.promise);
          openCloseWaiters.delete(cleanup.promise);
          for (const deliver of waiters ?? []) deliver(result);
          cleanup.resolve(result);
        }).catch(cleanup.reject);
        return cleanup.promise;
      };
      function finishDetach(session: SessionRecord, deferClosed = false) {
        session.unsubscribe();
        if (!session.release()) return;
        if (!closed && !stopping) session.closing.abortIdleCheck?.();
        if (!session.detaching) {
          wrapped.stopReceivingTurns(session.sessionId);
          closeSessionHandles(session);
        }
        if (!deferClosed) session.emitClosed();
      }
      const shouldDeferDetachClosed = (session: SessionRecord, status = session.connector.exitStatus()) =>
        Boolean(!closed && !stopping && session.closing.running && session.detaching && status && 'code' in status && status.code !== 0);

      async function detachSession(session: SessionRecord, reason: 'idle' | 'archive' | 'transport' = 'idle') {
        if (session.released) return;
        if (reason === 'transport' && session.connector.exitStatus()) { finishDetach(session); return; }
        if (!session.detaching) {
          session.detaching = true;
          closingSessions.set(session.sessionId, session);
          if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId);
          session.unsubscribe();
          wrapped.stopReceivingTurns(session.sessionId);
          void session.connector.waitForExit().then(() => {
            const status = session.connector.exitStatus();
            if (status) finishDetach(session, shouldDeferDetachClosed(session, status));
          });
        }
        if (!session.detachPromise) {
          const clearDetach = () => { session.detachPromise = undefined; };
          session.detachPromise = closeWithin(() => session.connector.shutdown(true), CLOSE_TOTAL_MS).then(result => {
            if (result !== 'done') throw Error('Terminal detach unavailable');
          }).finally(() => {
            const {running} = session.closing;
            if (running) void running.then(clearDetach, clearDetach);
            else clearDetach();
          });
        }
        closeSessionHandles(session);
        try { await session.detachPromise; }
        catch (error) {
          const status = session.connector.exitStatus();
          if (reason === 'transport') {
            if (status) { finishDetach(session, shouldDeferDetachClosed(session, status)); return; }
            if (!closed && !stopping && session.closing.checkingIdle) session.closing.abortIdleCheck?.();
            if (session.transportLostError && !session.runtimeFailedEmitted && !session.closedEmitted && !closed) {
              session.runtimeFailedEmitted = true;
              session.emit({type: 'session.runtime_failed', sessionId: session.sessionId, error: session.transportLostError});
            }
          }
          if (reason === 'archive' && status && 'code' in status) {
            emitDiagnostic('PROBE_FAILED');
            finishDetach(session);
            return;
          }
          throw error;
        }
        finishDetach(session);
      }
      const diagnoseCloseFailure = (reason: keyof typeof CLOSE_ERRORS = 'pending') => {
        emitDiagnostic('PROBE_FAILED');
        return CLOSE_ERRORS[reason];
      };
      async function runSessionClose(input: Extract<ProviderInput, {type: 'session.close'}>): Promise<void> {
        if (closed || stopping) throw Error('Provider closed');
        const closeFailed = (reason: keyof typeof CLOSE_ERRORS = 'pending') => {
          const error = diagnoseCloseFailure(reason);
          failReq(input.requestId, error);
          return error;
        };
        const localSession = sessions.get(input.sessionId);
        const pendingOpen = opening.get(input.sessionId) ?? (localSession && !localSession.released ? undefined :
          (closingOpens.get(input.sessionId) ?? [...pendingOpens].find(entry => entry.sessionId === input.sessionId)));
        if (pendingOpen) {
          const run = pendingOpen.cleanup ?? pendingOpen.cancel();
          const receipt = Promise.withResolvers<void>();
          let waiters = openCloseWaiters.get(run);
          if (!waiters) openCloseWaiters.set(run, waiters = []);
          waiters.push(result => {
            try {
              if (!closed && !stopping) {
                if (result === 'done') completeReq(input.requestId);
                else closeFailed(result);
              }
              receipt.resolve();
            } catch (error) { receipt.reject(error); }
          });
          await Promise.all([run, receipt.promise]);
          return;
        }
        const pending = closingSessions.get(input.sessionId);
        const session = pending ?? localSession;
        if (!session) {
          const settledFailure = settledOpenCloseFailures.get(input.sessionId);
          if (settledFailure) closeFailed(settledFailure);
          else if ([...activeSessions].some(entry => entry.sessionId === input.sessionId && !entry.released)) {
            failReq(input.requestId, FOREIGN_SESSION_CLOSE);
          }
          else completeReq(input.requestId);
          return;
        }
        const closing = session.closing;
        const running = closing.running;
        if (running) {
          const owner = session.emit === emit;
          let notified = false;
          const notifyFailure = (error: {code: string; message: string}) => {
            if (notified || closed || stopping) return;
            notified = true;
            failReq(input.requestId, error);
          };
          if (owner) {
            if (closing.checkingIdle) closing.idleRequestIds?.add(input.requestId);
            (closing.ownerFailureWaiters ??= new Set()).add(notifyFailure);
          }
          try {
            const error = await running;
            if (closed || stopping) return;
            if (error) notifyFailure(error);
            else completeReq(input.requestId);
          } finally {
            closing.ownerFailureWaiters?.delete(notifyFailure);
          }
          return;
        }
        if (session.released) { completeReq(input.requestId); return; }
        if (session.detaching) {
          const status = session.connector.exitStatus();
          if (!status) failReq(input.requestId, UNCONFIRMED_EXIT);
          else if ('code' in status && status.code !== 0) {
            finishDetach(session, true);
            closeFailed('bridge');
            session.emitClosed();
          } else {
            finishDetach(session);
            completeReq(input.requestId);
          }
          return;
        }
        const failDetachAndClose = (reason: keyof typeof CLOSE_ERRORS = 'bridge') => {
          const failure = closeFailed(reason);
          for (const notify of [...(closing.ownerFailureWaiters ?? [])]) notify(failure);
          if (session.released) session.emitClosed();
          return failure;
        };
        const idleAuthorizedAt = session.idleCanStopAt;
        const canIdleDetach = () => !pending && !session.detaching && !session.released &&
          !hasUnfinishedWork(session) && !archiving.has(session.nativeId ?? '');
        const idleRetry = session.idleRetryRequestIds?.has(input.requestId) === true;
        const shouldCheckIdle = canIdleDetach() && (idleRetry ||
          (idleAuthorizedAt !== undefined && performance.now() - idleAuthorizedAt <= 3000));
        closingSessions.set(input.sessionId, session);
        closing.requestId = input.requestId;
        const run = Promise.withResolvers<{code: string; message: string} | undefined>();
        const clearClosingRun = () => {
          if (closing.running === run.promise) {
            closing.checkingIdle = false;
            closing.idleRequestIds = undefined;
            closing.ownerFailureWaiters = undefined;
            closing.abortIdleCheck = undefined;
            closing.shutdownResult = undefined;
            closing.events.length = 0;
            closing.running = undefined;
          }
        };
        closing.running = run.promise;
        closing.checkingIdle = shouldCheckIdle;
        void (async () => {
          if (shouldCheckIdle) {
            closing.idleRequestIds = new Set([input.requestId]);
            const clearIdleClose = () => {
              if (!pending && closingSessions.get(input.sessionId) === session && !session.detaching) {
                closing.requestId = '';
                closingSessions.delete(input.sessionId);
              }
            };
            const aborted = Symbol('idle-check-aborted');
            const idleAbort = Promise.withResolvers<typeof aborted>();
            closing.abortIdleCheck = () => idleAbort.resolve(aborted);
            const settingsRead = idleCloseTerminal();
            void settingsRead.catch(() => {});
            let closeTerminal: boolean | typeof aborted;
            try {
              try {
                closeTerminal = await Promise.race([settingsRead, idleAbort.promise]);
                if (closeTerminal !== aborted) session.idleRetryRequestIds = undefined;
              } catch (error) {
                if (!session.released && !session.detaching && !closed && !stopping) {
                  session.idleRetryRequestIds = new Set([
                    ...(session.idleRetryRequestIds ?? []), ...(closing.idleRequestIds ?? [input.requestId]),
                  ]);
                  clearIdleClose();
                  clearClosingRun();
                  throw error;
                }
                session.idleRetryRequestIds = undefined;
                closeTerminal = session.detaching && !session.released && !closed && !stopping ? false : aborted;
              }
              if (closed || stopping) closeTerminal = await idleAbort.promise;
            } finally {
              if (closing.running === run.promise) {
                closing.checkingIdle = false;
                closing.abortIdleCheck = undefined;
              }
            }
            if (closing.shutdownResult !== undefined) {
              if (!session.released) clearIdleClose();
              return closing.shutdownResult;
            }
            if (session.released) {
              const status = session.connector.exitStatus();
              if (session.detaching && status && 'code' in status && status.code !== 0) {
                return failDetachAndClose();
              }
              if (!closed && !stopping) {
                session.emitClosed();
                completeReq(input.requestId);
              }
              return undefined;
            }
            if (closed || stopping) {
              clearIdleClose();
              return session.connector.exitStatus() ? undefined : UNCONFIRMED_EXIT;
            }
            if (closeTerminal === aborted && session.detaching) {
              const status = session.connector.exitStatus();
              if (status) {
                const nonZero = 'code' in status && status.code !== 0;
                finishDetach(session, nonZero);
                if (nonZero) return failDetachAndClose();
                if (!closed && !stopping) completeReq(input.requestId);
                return undefined;
              }
              return closeFailed('pending');
            }
            const idleDetach = closeTerminal === false && canIdleDetach();
            if (session.detaching || idleDetach) {
              if (idleDetach) session.idleCanStopAt = undefined;
              try { await detachSession(session); }
              catch { return failDetachAndClose(session.connector.exitStatus() ? 'bridge' : 'pending'); }
              if (!closed && !stopping) completeReq(input.requestId);
              return undefined;
            }
          }
          session.steer.close(null, 'The session is closing');
          const deadline = Date.now() + CLOSE_TOTAL_MS;
          let acknowledged = true;
          if (!pending) {
            closing.accepting = true;
            const ack = new Promise<void>(resolve => { closing.settle = resolve; });
            acknowledged = await closePhase(
              async () => { await session.connection.send(input); await ack; }, CLOSE_ACK_MS, deadline,
            ) === 'done';
            if (!acknowledged) { closing.accepting = false; session.unsubscribe(); }
            closing.settle();
          }
          const graceful = pending ? 'done' : await closePhase(() => session.connector.shutdown(false, true), CLOSE_EXIT_MS, deadline);
          let status = session.connector.exitStatus();
          if (!status) { await forceStopConnector(session.connector, false, deadline); status = session.connector.exitStatus(); }
          closing.accepting = false;
          session.unsubscribe();
          if (!status) return closeFailed();
          session.release();
          if (status.code === 73) return closeFailed('run');
          if (('code' in status && status.code !== 0) || !acknowledged || graceful !== 'done') return closeFailed('bridge');
          if (pending) {
            if (!closing.failedOpen) session.emitClosed();
            completeReq(input.requestId);
          } else {
            const failure = closing.events.find(event => event.type === 'request.failed');
            if (failure) emitDiagnostic('PROBE_FAILED');
            for (const event of closing.events) {
              if (event.type === 'session.closed') session.emitClosed();
              else emit(event);
            }
            return failure && 'error' in failure ? (failure.error as {code: string; message: string}) : undefined;
          }
        })().then(run.resolve, run.reject);
        try { await run.promise; } finally { clearClosingRun(); }
      }
      const aggregate = {
        version: PROVIDER_PROTOCOL_VERSION,
        capabilities: negotiateProviderCapabilities(request.capabilities, [
          'prompt.message', 'prompt.command', 'prompt.image', 'prompt.steer',
          'session.configure', 'session.persistence', 'permission', 'session.can_stop_runtime', 'session.archive',
        ]),
        onEvent(listener: (event: ProviderEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
        async send(input: ProviderInput): Promise<void> {
          if (closed || stopping) throw Error('Provider closed');
          if (input.type === 'session.close') {
            const key = `${input.sessionId}\0${input.requestId}`;
            const existing = inFlightCloseRequests.get(key);
            if (existing) { await existing; return; }
            const {promise: work, resolve, reject} = Promise.withResolvers<void>();
            inFlightCloseRequests.set(key, work);
            try {
              void runSessionClose(input).then(resolve, reject);
              await work;
            } finally {
              if (inFlightCloseRequests.get(key) === work) inFlightCloseRequests.delete(key);
            }
            return;
          }
          const reportCloseFailure = (error: {code: string; message: string}) => {
            if (input.type === 'session.prompt') {
              emit({type: 'session.prompt_result', sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
                result: {type: 'failed', error}});
            } else if ('requestId' in input && input.requestId !== undefined) failReq(input.requestId, error);
          };
          const rejectClosingSteer = (session?: SessionRecord) => {
            if (input.type !== 'session.prompt' || input.prompt.delivery !== 'steer') return false;
            const message = 'The session is closing and cannot accept inserted messages';
            if (session?.emit === emit) session.steer.reject(input.prompt.clientMessageId, message);
            else reportCloseFailure({code: 'STEER_UNAVAILABLE', message});
            return true;
          };
          const closeFailed = (reason: keyof typeof CLOSE_ERRORS = 'pending') => {
            reportCloseFailure(diagnoseCloseFailure(reason));
          };
          if ('sessionId' in input) {
            const closingOpen = closingOpens.get(input.sessionId);
            if (closingOpen && input.type !== 'session.can_stop_runtime') {
              if (rejectClosingSteer(closingOpen.session)) return;
              if (input.type === 'session.prompt' || closingOpen.cleanup || !closingOpen.connector?.exitStatus()) { closeFailed(); return; }
              await closingOpen.cancel();
              if (closed || stopping) throw Error('Provider closed');
              if (closingOpens.has(input.sessionId)) { closeFailed(); return; }
            }
          }
          if (input.type === 'session.can_stop_runtime') {
            const isOpenInFlight = () => closingOpens.has(input.sessionId) ||
              [...pendingOpens].some(entry => entry.sessionId === input.sessionId);
            const findSession = () => sessions.get(input.sessionId) ?? [...activeSessions].find(entry => entry.sessionId === input.sessionId);
            const openInFlight = isOpenInFlight();
            let session = findSession();
            if (openInFlight || session?.draft) {
              const canStop = !openInFlight && !closingSessions.has(input.sessionId) && (!session || session.isIdle());
              emit({type: 'session.can_stop_runtime', requestId: input.requestId, sessionId: input.sessionId, canStop});
              return;
            }
            const probedSession = session;
            if (probedSession && sessions.get(input.sessionId) === probedSession &&
                !probedSession.closing.running && !closingSessions.has(input.sessionId)) {
              probedSession.idleRetryRequestIds = undefined;
            }
            const closeTerminal = await idleCloseTerminal();
            session = findSession();
            const canStop = !isOpenInFlight() && !closingSessions.has(input.sessionId) && (!session || session.isIdle());
            if (session && session === probedSession && sessions.get(input.sessionId) === session &&
                !session.closing.running && !closingSessions.has(input.sessionId)) {
              session.idleCanStopAt = canStop && !closeTerminal ? performance.now() : undefined;
              session.idleRetryRequestIds = undefined;
            }
            emit({type: 'session.can_stop_runtime', requestId: input.requestId, sessionId: input.sessionId, canStop});
            return;
          }
          if (input.type === 'session.archive') {
            const {requestId, persistence} = input;
            const nativeId = persistence.version === 1 ? persistentNativeId(persistence) : undefined;
            if (!nativeId) { failReq(requestId, {message: 'Could not read the session recovery information.'}); return; }
            let operation = archiving.get(nativeId);
            if (!operation) {
              operation = (async () => {
                const trusted = resolveTrustedRuntime();
                if (!trusted) throw Error('Trusted runtime unavailable');
                for (const entry of [...activeSessions].filter(item => item.nativeId === nativeId)) await waitClosing(entry);
                const {trustedLaunch} = buildTrustedRequest(trusted);
                await archiveProviderSession(trustedLaunch, nativeId);
                for (const pendingOpen of pendingOpens) {
                  if (pendingOpen.nativeId === nativeId && pendingOpen.waitForArchive !== operation) pendingOpen.archived = true;
                }
                let detachError: unknown;
                for (const entry of [...activeSessions].filter(item => item.nativeId === nativeId)) {
                  await waitClosing(entry);
                  if (!activeSessions.has(entry)) continue;
                  try { await entry.detach(); } catch (error) { detachError ??= error; }
                }
                if (detachError !== undefined) { emitDiagnostic('PROBE_FAILED'); throw detachError; }
              })();
              archiving.set(nativeId, operation);
            }
            try { await operation; completeReq(requestId); }
            catch { failReq(requestId, {message: 'Could not archive the terminal session. Retry archiving.'}); }
            finally { if (archiving.get(nativeId) === operation) archiving.delete(nativeId); }
            return;
          }
          if (input.type === 'session.open' && input.config.toolPolicy !== undefined) {
            failReq(input.requestId, {
              code: 'TOOL_POLICY_UNSUPPORTED',
              message: 'Terminal Claude does not support tool pre-approval policies. Remove the policy and retry.',
            });
            return;
          }
          let pending = 'sessionId' in input ? closingSessions.get(input.sessionId) : undefined;
          if (pending && input.type === 'session.open' && pending.connector.exitStatus()) {
            if (pending.detaching) finishDetach(pending, shouldDeferDetachClosed(pending));
            else {
              if (pending.closing.running) await pending.closing.running;
              if (closingSessions.get(input.sessionId) === pending) pending.release();
            }
            pending = closingSessions.get(input.sessionId);
          }
          if (pending) {
            if (rejectClosingSteer(pending)) return;
            if (pending.detaching) reportCloseFailure(UNCONFIRMED_EXIT);
            else closeFailed();
            return;
          }
          if (input.type === 'session.open' || !('sessionId' in input)) {
            if (input.type !== 'session.open') {
              const trusted = resolveTrustedRuntime();
              if (!trusted) {
                if (input.type === 'catalog') emit({type: 'catalog', requestId: input.requestId, catalog: {models: [], modes: []}});
                else failReq(input.requestId, UNTRUSTED_ERROR);
                return;
              }
              const {trustedRequest} = buildTrustedRequest(trusted);
              if (input.type === 'catalog') {
                emit({type: 'catalog', requestId: input.requestId, catalog: await readProviderCatalog(trustedRequest.launch)});
                return;
              }
              catalog ??= runAcpProvider(options).connect(trustedRequest).then(connection => {
                unsubscribeCatalog = connection.onEvent(emit);
                return connection;
              }).catch(error => { catalog = undefined; throw error; });
              await (await catalog).send(input);
              return;
            }
            if (closed || stopping) throw Error('Provider closed');
            const openNativeId = persistentNativeId(input.persistence);
            if (closingOpens.has(input.sessionId)) { closeFailed(); return; }
            if (sessions.has(input.sessionId) || [...activeSessions].some(session => session.sessionId === input.sessionId) ||
                [...pendingOpens].some(entry => entry.sessionId === input.sessionId)) {
              throw Error('Session already open');
            }
            const waitForArchive = openNativeId ? archiving.get(openNativeId) : undefined;
            const cancellation = Promise.withResolvers<void>();
            const pendingOpen: PendingOpenEntry = {
              sessionId: input.sessionId, requestId: input.requestId, nativeId: openNativeId, waitForArchive,
              archived: false, cancelled: false, cancelWait: cancellation.resolve, cancel: () => cancelOpening(pendingOpen),
            };
            opening.set(input.sessionId, pendingOpen);
            pendingOpens.add(pendingOpen);
            let dispatched = false;
            try {
              if (waitForArchive) await Promise.race([waitForArchive.catch(() => {}), cancellation.promise]);
              if (pendingOpen.cancelled) return;
              if (closed || stopping) throw Error('Provider closed');
              if (pendingOpen.archived) { failReq(input.requestId, ARCHIVED_OPEN_ERROR); return; }
              const trusted = resolveTrustedRuntime();
              if (!trusted) { failReq(input.requestId, UNTRUSTED_ERROR); return; }
              const {trustedEnv, managedRelease, trustedRequest} = buildTrustedRequest(trusted, input.config.env);
              let draft: boolean;
              try { draft = preflightProviderOpen(input, trustedRequest.launch, trusted); }
              catch (error) {
                const code = (error as {code?: string} | null)?.code;
                const failure = code === DIRECT_OPEN_REQUIRED.code ? DIRECT_OPEN_REQUIRED :
                  code === OPEN_IDENTITY_CONFLICT.code ? OPEN_IDENTITY_CONFLICT : INVALID_OPEN_CONFIG;
                failReq(input.requestId, failure);
                return;
              }
              pendingOpen.draft = draft;
              if (managedRelease && !draft) {
                const initialized = await Promise.race([
                  closeWithin(async () => { if (!pendingOpen.cancelled) await initializeManagedRelease(trusted); }, 2000),
                  cancellation.promise,
                ]);
                if (pendingOpen.cancelled) return;
                if (closed || stopping) throw Error('Provider closed');
                if (initialized !== 'done') {
                  failReq(input.requestId, {
                    code: 'DIRECT_MCP_COORDINATOR_NOT_READY', message: 'Coordinator handoff is pending or unavailable',
                  });
                  return;
                }
                if (pendingOpen.archived) { failReq(input.requestId, ARCHIVED_OPEN_ERROR); return; }
              }
              if (sessions.has(input.sessionId) || [...activeSessions].some(session => session.sessionId === input.sessionId)) {
                throw Error('Session already open');
              }
              if (Object.hasOwn(input.config.settings ?? {}, 'mode')) {
                const {mode: legacyMode, ...settings} = input.config.settings as Record<string, unknown>;
                input = {...input, config: {...input.config, mode: input.config.mode ?? (legacyMode as string | undefined), settings}};
              }
              const binding = new PromptBinding(), {command: _command, ...sessionOptions} = options;
              const approvals = new ApprovalCards(input.sessionId, emit);
              const steer = new SteerSession(input.sessionId, emit, {
                enabled: aggregate.capabilities.includes('prompt.steer'),
                hasPendingPermissions: () => approvals.pending.size > 0,
              });
              const openRequestId = input.requestId, openSessionId = input.sessionId;
              let capabilityProbe = true, hostRejection: string | undefined, opened = false;
              let pendingTransportLost: (() => void) | undefined;
              const connector = steerConnector(approvalConnector(bridgeConnector(
                trustedRequest.launch, {...input.config.env, ...trustedEnv}, binding, {
                  onHostRejection: (message: string) => { hostRejection = message; },
                  onHostQualification: rememberQualification,
                  isCapabilityProbe: () => capabilityProbe,
                  onTransportLost: () => {
                    const lost = sessions.get(openSessionId);
                    if (lost?.binding !== binding || (lost.closing.running && !lost.closing.checkingIdle) || lost.detaching ||
                        (closingSessions.get(openSessionId) === lost && !lost.closing.checkingIdle) ||
                        pendingOpen.cancelled || closed || stopping) return;
                    if (opening.get(openSessionId) === pendingOpen) { pendingTransportLost?.(); return; }
                    if (!opened) return;
                    if (hasUnfinishedWork(lost)) {
                      lost.transportLostError = TRANSPORT_LOST_ERROR;
                      emitDiagnostic('PROBE_FAILED');
                    }
                    void detachSession(lost, 'transport').catch(() => emitDiagnostic('PROBE_FAILED'));
                  },
                },
              ), approvals), steer);
              pendingOpen.connector = connector;
              pendingOpen.closeHandles = () => closeSessionHandles({steer, approvals, binding});
              openingConnectors.add(connector);
              let connection: ProviderConnection;
              try {
                pendingOpen.connecting = runAcpProvider({...sessionOptions, connector})
                  .connect({...trustedRequest, capabilities: aggregate.capabilities});
                connection = await pendingOpen.connecting;
              } catch (error) {
                if (pendingOpen.cancelled) return;
                await closeWithin(() => connector.shutdown(true), CLOSE_TOTAL_MS);
                if (pendingOpen.cancelled) return;
                throw error;
              } finally {
                capabilityProbe = false;
                openingConnectors.delete(connector);
              }
              const abortPendingOpen = async (unsub?: () => void) => {
                unsub?.();
                closeSessionHandles({steer, approvals, binding});
                await closeWithin(() => Promise.allSettled([connection.close(), connector.shutdown(true)]), CLOSE_TOTAL_MS);
                if (!closed && pendingOpen.archived) failReq(openRequestId, ARCHIVED_OPEN_ERROR);
              };
              if (pendingOpen.cancelled) return;
              if (closed || pendingOpen.archived) { await abortPendingOpen(); return; }
              const closing: ClosingState = {
                requestId: '', events: [], settle: () => {}, accepting: false, failedOpen: false,
                running: undefined, checkingIdle: false,
              };
              function cleanupFailedOpen() {
                if (closing.running || closing.failedOpen) return closing.running;
                closing.failedOpen = true;
                if (sessions.get(openSessionId) === sessionRecord) closingSessions.set(openSessionId, sessionRecord);
                const deadline = Date.now() + CLOSE_TOTAL_MS;
                closing.running = Promise.resolve().then(async () => {
                  closeSessionHandles({steer, approvals, binding});
                  if (!connector.exitStatus()) {
                    await closePhase(() => Promise.allSettled([connector.shutdown(true), connection.close()]), CLOSE_EXIT_MS, deadline);
                  }
                  if (!connector.exitStatus()) await forceStopConnector(connector, true, deadline);
                  unsubscribe();
                  if (connector.exitStatus()) { sessionRecord.release(); return; }
                  emitDiagnostic('PROBE_FAILED');
                  return UNCONFIRMED_EXIT;
                }).finally(() => { closing.running = undefined; });
                return closing.running;
              }
              const unsubscribe = connection.onEvent(event => {
                if (pendingOpen.cancelled || pendingOpen.archived || closing.failedOpen) return;
                if (event.type === 'request.failed' && event.requestId === openRequestId) {
                  if (hostRejection) {
                    event = {...event, error: {code: 'DIRECT_MCP_COORDINATOR_NOT_READY', message: hostRejection}};
                    hostRejection = undefined;
                  }
                  if (!opened && sessions.get(openSessionId)?.binding === binding) {
                    const failure = event;
                    void Promise.resolve(cleanupFailedOpen()).then(() => {
                      if (pendingOpen.cancelled) return;
                      releaseOpening(pendingOpen);
                      if (!closed && !pendingOpen.archived) emit(failure);
                    });
                    return;
                  }
                  releaseOpening(pendingOpen);
                }
                if ((event.type === 'session.opened' || event.type === 'session.ready') && event.sessionId === openSessionId) {
                  settledOpenCloseFailures.delete(openSessionId);
                  opened = pendingOpen.opened = true;
                  if (event.type === 'session.ready') releaseOpening(pendingOpen);
                }
                if (event.type === 'session.opened') {
                  const record = sessions.get(event.sessionId), openedNativeId = persistentNativeId(event.persistence);
                  if (draft) {
                    const {persistence: _persistence, ...openedEvent} = event;
                    const capabilities = aggregate.capabilities.filter((cap: string) => cap === 'session.configure' || cap === 'session.can_stop_runtime');
                    event = {...openedEvent, capabilities};
                  } else {
                    if (record?.binding === binding && openedNativeId) record.nativeId = openedNativeId;
                    const allowed = event.capabilities.filter((cap: string) => aggregate.capabilities.includes(cap));
                    for (const cap of ['prompt.steer', 'session.can_stop_runtime', 'session.archive']) {
                      if (aggregate.capabilities.includes(cap) && !allowed.includes(cap)) allowed.push(cap);
                    }
                    event = {...event, capabilities: allowed};
                  }
                }
                const isCloseEvent = closing.requestId &&
                  (event.type === 'session.closed' || ('requestId' in event && event.requestId === closing.requestId));
                if (isCloseEvent) {
                  if (closing.accepting) {
                    closing.events.push(event);
                    if (event.type === 'request.completed' || event.type === 'request.failed') closing.settle();
                  }
                } else emit(event);
              });
              if (pendingOpen.archived) { await abortPendingOpen(unsubscribe); return; }
              if (closingSessions.has(input.sessionId)) { unsubscribe(); await connection.close(); closeFailed(); return; }
              const sessionId = input.sessionId;
              const sessionRecord: SessionRecord = {
                sessionId, nativeId: openNativeId, binding, connection, emit, unsubscribe, connector, closing, approvals, steer, draft,
                promptInFlight: 0, detaching: false, released: false, closedEmitted: false,
                isIdle: () => isSessionIdle(sessionRecord),
                emitClosed: () => {
                  if (!sessionRecord.closedEmitted) {
                    sessionRecord.closedEmitted = true;
                    const closeError = sessionRecord.runtimeFailedEmitted ? undefined : sessionRecord.transportLostError;
                    emit(closeError ? {type: 'session.closed', sessionId, error: closeError} : {type: 'session.closed', sessionId});
                  }
                },
                detach: async () => {
                  if (!sessionRecord.released &&
                      (sessions.get(sessionId) === sessionRecord || closingSessions.get(sessionId) === sessionRecord)) {
                    await detachSession(sessionRecord, 'archive');
                  }
                },
                release: () => {
                  if (sessionRecord.released) return false;
                  sessionRecord.released = true;
                  activeSessions.delete(sessionRecord);
                  if (!pendingOpen.cancelled) releaseOpening(pendingOpen);
                  if (sessions.get(sessionId) === sessionRecord) sessions.delete(sessionId);
                  if (closingSessions.get(sessionId) === sessionRecord) closingSessions.delete(sessionId);
                  return true;
                },
              };
              pendingTransportLost = () => {
                setImmediate(() => {
                  if (closed) { releaseOpening(pendingOpen); return; }
                  if (pendingOpen.cancelled || pendingOpen.archived || closing.failedOpen ||
                      opening.get(openSessionId) !== pendingOpen) return;
                  void Promise.resolve(cleanupFailedOpen()).then(() => {
                    if (pendingOpen.cancelled && !closed) return;
                    releaseOpening(pendingOpen);
                    if (closed) return;
                    failReq(openRequestId, CLOSE_ERRORS.bridge);
                    if (opened && sessionRecord.released) sessionRecord.emitClosed();
                  });
                });
              };
              pendingOpen.session = sessionRecord;
              pendingOpen.closeHandles = () => {
                unsubscribe();
                closeSessionHandles({steer, approvals, binding});
              };
              sessions.set(sessionId, sessionRecord);
              activeSessions.add(sessionRecord);
              try { await connection.send(input); dispatched = true; }
              catch (error) {
                if (pendingOpen.cancelled) return;
                if (!pendingOpen.archived) {
                  if (!opened) await cleanupFailedOpen();
                  if (!pendingOpen.cancelled) throw error;
                }
              }
              if (closing.failedOpen) await closing.running;
              return;
            } finally { if (closed || (!dispatched && !pendingOpen.cancelled)) releaseOpening(pendingOpen); }
          }
          const session = sessions.get(input.sessionId);
          if (!session) {
            if (input.type === 'session.prompt') emit({type: 'session.closed', sessionId: input.sessionId});
            throw Error('Unknown terminal session');
          }
          if (session.draft && input.type !== 'session.configure') {
            if (input.type === 'session.prompt') {
              emit({type: 'session.prompt_result', sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
                result: {type: 'failed', error: DIRECT_OPEN_REQUIRED}});
            } else if ('requestId' in input) failReq(input.requestId, DIRECT_OPEN_REQUIRED);
            else throw Object.assign(Error(DIRECT_OPEN_REQUIRED.message), {code: DIRECT_OPEN_REQUIRED.code});
            return;
          }
          if (input.type === 'session.permission') { await session.approvals.answer(input); return; }
          if (input.type === 'session.prompt') {
            session.idleCanStopAt = undefined;
            session.idleRetryRequestIds = undefined;
            if (input.prompt.delivery === 'steer') await session.steer.submit(input);
            else {
              session.promptInFlight++;
              try { await session.binding.admit(input.prompt.clientMessageId, () => session.connection.send(input)); }
              finally { session.promptInFlight--; }
            }
          } else await session.connection.send(input);
        },
        close() {
          if (shutdown) return shutdown;
          closed = true;
          return shutdown = (async () => {
            const deadline = Date.now() + PLUGIN_SHUTDOWN_MS;
            const work: Promise<unknown>[] = [];
            const shutdownSessionBridge = (session: SessionRecord, graceful: () => Promise<unknown>) => {
              const {abortIdleCheck, running} = session.closing;
              const wasReleased = session.released;
              const bridgeShutdown = shutdownBridge(session.connector, graceful, deadline);
              if (!abortIdleCheck) return bridgeShutdown;
              return bridgeShutdown.finally(async () => {
                if (!wasReleased) {
                  const status = session.connector.exitStatus();
                  if (status) {
                    if ('code' in status && status.code !== 0) {
                      session.closing.shutdownResult = diagnoseCloseFailure('bridge');
                    }
                    session.release();
                  } else {
                    session.closing.shutdownResult = diagnoseCloseFailure('pending');
                    if (!session.detaching) {
                      void session.connector.waitForExit().then(() => {
                        if (session.connector.exitStatus()) session.release();
                      });
                    }
                    session.detaching = true;
                    session.disconnected = true;
                  }
                }
                abortIdleCheck();
                await running;
              });
            };
            const shutdownDisconnectedSession = (session: SessionRecord, graceful: () => Promise<unknown>) => {
              closingSessions.set(session.sessionId, session);
              session.detaching = true;
              session.closedEmitted = true;
              const disconnectRun = Promise.withResolvers<{code: string; message: string} | undefined>();
              session.closing.running = disconnectRun.promise;
              return shutdownBridge(session.connector, graceful, deadline).finally(() => {
                const status = session.connector.exitStatus();
                let result: {code: string; message: string} | undefined;
                if (status) {
                  if ('code' in status && status.code !== 0) result = diagnoseCloseFailure('bridge');
                  session.release();
                } else {
                  result = diagnoseCloseFailure('pending');
                  session.disconnected = true;
                  void session.connector.waitForExit().then(() => { if (session.connector.exitStatus()) session.release(); });
                }
                if (session.closing.running === disconnectRun.promise) session.closing.running = undefined;
                disconnectRun.resolve(result);
              });
            };
            const covered = new Set<Connector>();
            const pendingEntries = [...opening.values()];
            for (const entry of pendingEntries) {
              entry.cancelWait();
              entry.closeHandles?.();
              const cleanup = entry.cleanup;
              if (!cleanup) continue;
              if (entry.connector) covered.add(entry.connector);
              work.push(closePhase(() => cleanup, PLUGIN_SHUTDOWN_MS, deadline));
            }
            for (const [sid, session] of sessions) {
              closeSessionHandles(session);
              session.unsubscribe();
              if (covered.has(session.connector)) { activeSessions.delete(session); continue; }
              covered.add(session.connector);
              const pending = closingSessions.get(sid) === session;
              const detach = () => Promise.all([session.connector.shutdown(true), session.connection.close()]);
              if (!pending && !session.released) {
                work.push(shutdownDisconnectedSession(session, detach));
                continue;
              }
              activeSessions.delete(session);
              if (pending && !session.closing.running && !stopping) { session.disconnected = true; continue; }
              const waitForClose = pending && !session.closing.checkingIdle;
              work.push(shutdownSessionBridge(session, waitForClose ? () => session.closing.running! : detach));
            }
            for (const session of closingSessions.values()) {
              if (!session.detaching || session.emit !== emit || covered.has(session.connector)) continue;
              session.closedEmitted = true;
              covered.add(session.connector);
              const detach = () => session.connector.shutdown(true);
              work.push(!session.closing.running && !session.released
                ? shutdownDisconnectedSession(session, detach)
                : shutdownSessionBridge(session, detach));
            }
            for (const connector of openingConnectors) {
              if (covered.has(connector)) continue;
              covered.add(connector);
              work.push(shutdownBridge(connector, () => connector.shutdown(true), deadline));
            }
            for (const {connector, connecting} of pendingEntries) {
              if (!connector || covered.has(connector)) continue;
              work.push(shutdownBridge(connector, () => Promise.allSettled([
                connector.shutdown(true),
                connecting?.then(connection => connection.close(), () => {}),
              ]), deadline));
            }
            if (catalog) {
              work.push(closePhase(async () => {
                const connection = await catalog;
                unsubscribeCatalog?.();
                await connection?.close();
              }, PLUGIN_SHUTDOWN_MS, deadline).then(result => { if (result !== 'done') emitDiagnostic('PROBE_FAILED'); }));
            }
            try { await Promise.all(work); }
            finally {
              for (const entry of pendingEntries) {
                if (closingOpens.get(entry.sessionId) === entry && !entry.cleanup && entry.connector?.exitStatus()) {
                  await entry.cancel();
                }
              }
              for (const entry of opening.values()) releaseOpening(entry);
              opening.clear();
              sessions.clear(); listeners.clear();
              activeConnections.delete(disconnect);
            }
          })();
        },
      };
      const wrapped = wrapTerminalConnection(aggregate);
      wrapped.connection.onEvent((event: ProviderEvent) => {
        if (event.type === 'session.turn') sessions.get(event.sessionId)?.steer.observeTurn(event);
      });
      const disconnect = () => wrapped.connection.close();
      activeConnections.add(disconnect);
      receive = wrapped.receive;
      return wrapped.connection;
    },
  }, qualifications));

  setImmediate(() => {
    if (stopping) return;
    void Promise.resolve().then(() => {
      const trusted = resolveTrustedRuntime();
      if (trusted && usesManagedShims(trusted.pluginRoot)) return initializeManagedRelease(trusted);
    }).catch(() => { if (!stopping) emitDiagnostic('PROBE_FAILED'); });
  });
  return async () => {
    stopping = true;
    settledOpenCloseFailures.clear();
    usageSource.close();
    upgrade.abort();
    const deadline = Date.now() + PLUGIN_SHUTDOWN_MS;
    const detached = [...closingSessions.values()].filter(session => session.disconnected);
    await Promise.all([
      startup?.catch(() => {}),
      ...[...activeConnections].map(disconnect => disconnect()),
      ...detached.map(session => shutdownBridge(session.connector, () => session.connector.shutdown(true), deadline)),
    ]);
  };
}
