import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import type {UsageReport} from '@getpaseo/plugin/server';
import {z} from 'zod';

type TrustedRuntimeLike = {runtimeFile: string} | null;
type UsageScopeLike = {kind: 'global'} | {kind: 'session'; provider: string; model?: string; env: Record<string, string>};
type UsageAccountLike = {key: string; label?: string; harness?: string; provider?: string; input: {reportId: string}};
type UsageReportPayload = Record<string, unknown> & {status: string};
type ListedUsageReport = {id: string; sourceId: string; account?: {label?: string}; report: UsageReportPayload};
type UsageSocketLike = {addEventListener: (event: string, listener: (ev: unknown) => void) => void; send: (data: string) => void; close: () => void};
type UsageSocketFactory = (url: string) => UsageSocketLike;
type UsageSourceDeps = {now?: () => number; timeoutMs?: number; createSocket?: UsageSocketFactory; readRuntimeFile?: (file: string) => string};
type ClaudeTarget = {url: string; reportId: string; key: string; label?: string; at: number; discoveredReport: UsageReportPayload | null};
type QueryOutcome = {ok: true; reports: ListedUsageReport[]} | {ok: false; error: string};

const TARGET_TTL_MS = 30 * 60_000;
const DISCOVERED_REPORT_TTL_MS = 15_000;
const FORCE_REFRESH_WINDOW_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const RESPONSE_DRAIN_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const USAGE_INPUT_SCHEMA = z.object({reportId: z.string().min(1).max(256)}).strict();
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isTruthyEnv = (v: string | undefined) => Boolean(v && ['1', 'true', 'yes'].includes(v.toLowerCase()));
const isClaudeReport = (entry: ListedUsageReport) => entry.sourceId === 'claude' && entry.id.startsWith('claude:');

export function isForeignAnthropicEnv(env: Record<string, string>): boolean {
  if (isTruthyEnv(env.CLAUDE_CODE_USE_BEDROCK) || isTruthyEnv(env.CLAUDE_CODE_USE_VERTEX)) return true;
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim();
  return Boolean(baseUrl && baseUrl.replace(/\/+$/, '') !== 'https://api.anthropic.com');
}

export function sanitizeUsageAccountKey(reportId: string): string {
  const raw = reportId.startsWith('claude:') ? reportId.slice(7) : reportId;
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'default';
}

function readLocalDaemonUrl(resolveTrusted: () => TrustedRuntimeLike, readRuntimeFile: (file: string) => string): string | null {
  try {
    const file = resolveTrusted()?.runtimeFile;
    if (!file) return null;
    const parsed: unknown = JSON.parse(readRuntimeFile(file));
    const url = isRecord(parsed) ? parsed.url : null;
    if (typeof url !== 'string' || !url) return null;
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'ws:' || !LOOPBACK_HOSTS.has(endpoint.hostname) || endpoint.username || endpoint.password) return null;
    return endpoint.toString();
  } catch { return null; }
}

function defaultSocketFactory(url: string): UsageSocketLike {
  const Ctor = (globalThis as {WebSocket?: new (target: string) => UsageSocketLike}).WebSocket;
  if (typeof Ctor !== 'function') throw Error('WebSocket unavailable');
  return new Ctor(url);
}

function messageDataText(event: unknown): string | null {
  if (!event || typeof event !== 'object' || !('data' in event)) return null;
  const {data} = event as {data: unknown};
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return null;
}

function isListedUsageReport(value: unknown): value is ListedUsageReport {
  return isRecord(value) && typeof value.id === 'string' && Boolean(value.id) &&
    typeof value.sourceId === 'string' && isRecord(value.report) && typeof value.report.status === 'string';
}

function queryDaemonUsageReports(
  url: string,
  options: {reportIds?: string[]; forceRefresh?: boolean; timeoutMs: number; signal: AbortSignal; createSocket: UsageSocketFactory; onClosed: () => void},
): Promise<QueryOutcome> {
  if (options.signal.aborted) {
    options.onClosed();
    return Promise.resolve({ok: false, error: 'Usage query canceled.'});
  }
  return new Promise<QueryOutcome>(resolve => {
    const requestId = 'tc-usage-' + randomUUID();
    const reports: ListedUsageReport[] = [];
    let settled = false, requestSent = false, socket: UsageSocketLike | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => finish({ok: false, error: 'Usage query canceled.'});
    const closeSocket = () => {
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      options.signal.removeEventListener('abort', onAbort);
      const closing = socket;
      socket = null;
      try { closing?.close(); } catch {}
      options.onClosed();
    };
    const finish = (outcome: QueryOutcome, drain = false) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      }
      if (drain && requestSent) {
        drainTimer = setTimeout(closeSocket, RESPONSE_DRAIN_MS);
        drainTimer.unref?.();
      } else {
        closeSocket();
      }
    };
    const sendJson = (payload: unknown, errMsg: string) => {
      try { socket?.send(JSON.stringify(payload)); } catch { finish({ok: false, error: errMsg}); }
    };
    const timer = setTimeout(() => finish({ok: false, error: 'Timed out reading Paseo usage.'}, true), options.timeoutMs);
    timer.unref?.();
    options.signal.addEventListener('abort', onAbort, {once: true});
    try { socket = options.createSocket(url); }
    catch { finish({ok: false, error: 'Could not connect to the local Paseo daemon.'}); return; }

    socket.addEventListener('open', () => {
      if (!settled) sendJson({
        type: 'hello', clientId: 'terminal-chat-usage-' + randomUUID(), clientType: 'cli', protocolVersion: 1, capabilities: {},
      }, 'Could not send the Paseo handshake.');
    });
    socket.addEventListener('message', event => {
      if (!socket) return;
      const text = messageDataText(event);
      if (!text) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      if (!isRecord(parsed)) return;
      const inner = parsed.type === 'session' && isRecord(parsed.message) ? parsed.message : parsed;
      const payload = inner.payload as {requestId?: unknown; report?: unknown; error?: unknown} | undefined;
      if (settled) {
        if (inner.type === 'usage.list_reports.response' && payload?.requestId === requestId) closeSocket();
        return;
      }
      if (inner.type === 'auth_required' || inner.type === 'auth_error') {
        finish({ok: false, error: 'The local Paseo connection requires authentication.'});
        return;
      }
      if (!requestSent && inner.type === 'status') {
        const features = (inner.payload as {serverInfo?: {features?: {usageSources?: unknown}}} | undefined)?.serverInfo?.features;
        if (features?.usageSources === false) { finish({ok: true, reports: []}); return; }
        requestSent = true;
        sendJson({
          type: 'session',
          message: {
            type: 'usage.list_reports.request', requestId,
            ...(options.reportIds ? {reportIds: options.reportIds} : {}),
            ...(options.forceRefresh ? {forceRefresh: true} : {}),
          },
        }, 'Could not send the usage query.');
        return;
      }
      if (payload?.requestId !== requestId) return;
      if (inner.type === 'usage.list_reports.update' && isListedUsageReport(payload.report)) reports.push(payload.report);
      else if (inner.type === 'usage.list_reports.response') {
        finish(typeof payload.error === 'string' && payload.error ? {ok: false, error: payload.error} : {ok: true, reports});
      }
    });
    socket.addEventListener('error', () => {
      if (socket) finish({ok: false, error: 'Could not connect to the local Paseo daemon.'});
    });
    socket.addEventListener('close', () => {
      if (!socket) return;
      socket = null;
      finish({ok: false, error: 'The local Paseo connection closed before the query completed.'});
    });
  });
}

export function createTerminalClaudeUsageSource(resolveTrusted: () => TrustedRuntimeLike, deps: UsageSourceDeps = {}) {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createSocket = deps.createSocket ?? defaultSocketFactory;
  const readRuntimeFile = deps.readRuntimeFile ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const endpoint = () => readLocalDaemonUrl(resolveTrusted, readRuntimeFile);
  const inFlight = new Map<string, Promise<UsageReport>>();
  const activeControllers = new Set<AbortController>();
  const lastFetchedAt = new Map<string, number>();
  let cachedTarget: ClaudeTarget | null = null;
  let syncingGlobal: {url: string; task: Promise<ClaudeTarget | null>} | null = null;
  let closed = false;

  async function runQuery(url: string, options: {reportIds?: string[]; forceRefresh?: boolean}): Promise<QueryOutcome> {
    if (closed) return {ok: false, error: 'The plugin is shutting down.'};
    const controller = new AbortController();
    activeControllers.add(controller);
    try {
      return await queryDaemonUsageReports(url, {...options, timeoutMs, signal: controller.signal, createSocket,
        onClosed: () => {activeControllers.delete(controller);},
      });
    } catch (error) {
      controller.abort();
      throw error;
    }
  }

  async function ensureTarget(url = endpoint()): Promise<ClaudeTarget | null> {
    if (closed || !url) return null;
    if (syncingGlobal?.url === url) return syncingGlobal.task;
    const task: Promise<ClaudeTarget | null> = Promise.resolve().then(async () => {
      const outcome = await runQuery(url, {});
      if (closed || syncingGlobal?.task !== task) return null;
      if (!outcome.ok) return cachedTarget?.url === url ? cachedTarget : null;
      const candidates = outcome.reports.filter(isClaudeReport);
      const picked = candidates.find(entry => entry.report.status === 'available') ?? candidates[0] ?? null;
      if (!picked) { cachedTarget = null; return null; }
      const label = typeof picked.account?.label === 'string' && picked.account.label ? picked.account.label : undefined;
      return cachedTarget = {
        url, reportId: picked.id, key: sanitizeUsageAccountKey(picked.id), ...(label ? {label} : {}), at: now(),
        discoveredReport: picked.report,
      };
    });
    syncingGlobal = {url, task};
    try { return await task; } finally { if (syncingGlobal?.task === task) syncingGlobal = null; }
  }

  async function discover(scope: UsageScopeLike): Promise<UsageAccountLike[]> {
    const deadline = Date.now() + timeoutMs;
    if (closed || scope.kind !== 'session' || scope.provider !== 'terminal-claude' || isForeignAnthropicEnv(scope.env)) return [];
    const url = endpoint();
    if (!url) return [];
    const at = now();
    if (syncingGlobal?.url === url && cachedTarget?.url !== url) {
      const remaining = Math.min(1500, deadline - Date.now());
      if (remaining <= 0) return [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!await Promise.race([syncingGlobal.task, new Promise<null>(r => { timer = setTimeout(() => r(null), remaining); })])) return [];
      } finally { clearTimeout(timer); }
    } else if (syncingGlobal?.url !== url && (cachedTarget?.url !== url || at < cachedTarget.at || at - cachedTarget.at >= TARGET_TTL_MS)) {
      await ensureTarget(url);
    }
    if (closed || cachedTarget?.url !== url) return [];
    return [{
      key: cachedTarget.key, ...(cachedTarget.label ? {label: cachedTarget.label} : {}),
      harness: 'Claude', provider: 'terminal-claude-session', input: {reportId: cachedTarget.reportId},
    }];
  }

  async function fetchReport(input: {reportId: string}): Promise<UsageReport> {
    if (closed) return {status: 'error', error: 'The plugin is shutting down.'};
    if (!input.reportId.startsWith('claude:')) return {status: 'error', error: 'Invalid Claude usage report.'};
    const url = endpoint();
    if (!url) return {status: 'error', error: 'The Terminal Claude runtime is unavailable.'};
    const {reportId} = input;
    const accountKey = JSON.stringify([url, reportId]);
    const previous = lastFetchedAt.get(accountKey);
    const at = now();
    const elapsed = previous === undefined ? Infinity : at - previous;
    const forceRefresh = elapsed >= 0 && elapsed < FORCE_REFRESH_WINDOW_MS;
    const requestKey = JSON.stringify([url, reportId, forceRefresh]);
    const pending = inFlight.get(requestKey);
    if (pending) return pending;

    const target = cachedTarget;
    const discoveredReport = target?.discoveredReport;
    let task: Promise<UsageReport>;
    if (!forceRefresh && discoveredReport && target?.url === url && target.reportId === reportId &&
        at >= target.at && at - target.at < DISCOVERED_REPORT_TTL_MS) {
      target.discoveredReport = null;
      task = Promise.resolve().then(() => {
        lastFetchedAt.set(accountKey, now());
        return discoveredReport as UsageReport;
      });
    } else {
      task = readReport(url, reportId, accountKey, forceRefresh);
    }
    inFlight.set(requestKey, task);
    try { return await task; } finally { inFlight.delete(requestKey); }
  }

  async function readReport(url: string, reportId: string, accountKey: string, forceRefresh: boolean): Promise<UsageReport> {
    const outcome = await runQuery(url, {reportIds: [reportId], forceRefresh});
    if (!outcome.ok) return {status: 'error', error: outcome.error};
    const matched = outcome.reports.find(entry => entry.id === reportId && isClaudeReport(entry));
    if (!matched) {
      if (cachedTarget?.url === url && cachedTarget.reportId === reportId) cachedTarget = null;
      lastFetchedAt.delete(accountKey);
      return {status: 'error', error: 'Claude usage report not found. Refresh and retry.'};
    }
    lastFetchedAt.set(accountKey, now());
    return matched.report as UsageReport;
  }

  return {
    source: {
      id: 'terminal-claude', label: 'Terminal Claude', icon: 'provider/icon.svg', defaultEnabled: false,
      providers: ['terminal-claude-session'], input: USAGE_INPUT_SCHEMA, discover, fetch: fetchReport,
    },
    warmup: () => ensureTarget(),
    close() {
      closed = true;
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
    },
  };
}
