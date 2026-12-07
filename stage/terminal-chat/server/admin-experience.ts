import fs from 'node:fs';
import path from 'node:path';
import type {PluginRpcContract} from '@getpaseo/plugin';
import type {PluginHandlerContext, PluginServerContext} from '@getpaseo/plugin/server';
import {z} from 'zod';
import {TESTED_PASEO_VERSIONS} from '../shared/admin-contract.ts';
import {cleanupApplyRpc, cleanupApplyInputSchema, cleanupPreviewRpc} from '../shared/cleanup-contract.ts';
import {safeParseRuntimeSettings} from '../shared/settings-contract.ts';
import type {SetupRuntimeSource} from '../shared/setup-contract.ts';
import {
  Commit, CompatibilityData, Count, DiagnosticSettings, DiagnosticSummary, Instant, RollbackPreview, StaticField,
  cleanupBackupPreviewRpc, compatibilityRpc, diagnosticSummaryRpc, experienceCode,
  normalizeVersion, rollbackPreviewRpc, type CheckItem, type ExperienceCode,
} from '../shared/admin-experience-contract.ts';
import {sampleManagementVersions} from './admin-readings.mjs';
import {INSTANCE_NONCE} from './build-instance.ts';
import {scanJson} from './claude-version.mjs';
import {readCleanupBackupPreview} from './cleanup-history.mjs';
import {registerReadModel, type DiagnosticDto} from './diagnostic-outlet.ts';
import {classifyError} from './error-classification.ts';
import {readOrdinaryJson} from './fs-read.mjs';
import type {compareWithRuntime} from './host-settings.ts';
import {readRollbackPreview} from './versions-read-model.mjs';

const MAX_AGE = 300_000;
const VERSION_TTL = 10_000;
const CHECK_BUDGET = 2800;
const SETTINGS_BUDGET = 400;
const RECORD_LIMIT = 1024 * 1024;
const unverified = (code: ExperienceCode | null = null): CheckItem => ({state: 'unverified', source: 'none', checkedAt: null, code});
const pass = (source: CheckItem['source'], checkedAt: number): CheckItem => ({state: 'pass', source, checkedAt, code: null});
const displayTested: ReadonlySet<string> = new Set(TESTED_PASEO_VERSIONS);
const knownDecision: ReadonlyMap<string, ExperienceCode> = new Map([
  ['no_server_info', 'no_server_info'], ['host_unreachable', 'host_unreachable'], ['WRONG_IDENTITY', 'WRONG_IDENTITY'],
  ['MISSING_CAPABILITY', 'MISSING_CAPABILITY'], ['MISSING_STATUS_METHOD', 'MISSING_STATUS_METHOD'], ['UNKNOWN_ABI', 'UNKNOWN_ABI'],
  ['未收到宿主的握手信息。', 'no_server_info'], ['无法连接宿主或读取宿主状态。', 'host_unreachable'],
  ['握手与状态答复中的宿主身份不一致。', 'WRONG_IDENTITY'], ['宿主缺少 daemon.read 权限。', 'MISSING_CAPABILITY'],
  ['宿主缺少能力：状态方法（MISSING_STATUS_METHOD）。', 'MISSING_STATUS_METHOD'], ['宿主使用了不受支持的协议版本。', 'UNKNOWN_ABI'],
]);

type Runtime = {pluginRoot: string; pluginCommit: string | null; runtimeFile: string; registry: string; protectedRoots: readonly string[]};
type DescriptorSelection = {source?: SetupRuntimeSource; descriptorPath: string | null; descriptorPaths: readonly string[]};
type AnchorKind = 'ordinary' | 'candidate' | 'selected' | 'directory';
type Anchor = readonly [file: string, kind: AnchorKind];
type Overview = {checkedAt: number; claude: {version: string | null; usable: boolean};
  service: {running: boolean | null}; plugin: {commit: string | null}; sessions: {running: number | null}; reasons: readonly string[]};
type Timed<T> = {at: number; value: T};
type Claude = {version: string | null; usable: boolean | null};
type VersionSample = {pluginVersion: string | null; installedVersion: string | null; claude: Claude;
  claudeSource: 'pe' | 'settings'; timedOut: boolean};
type Qualification = {version: string | null; check: CheckItem};
type Rollback = z.infer<typeof RollbackPreview>['state'];
type Outcome = z.infer<typeof DiagnosticSummary>['recovery']['lastCleanup'];
type Scope = {
  trusted: Runtime; identity: string; paths: readonly Anchor[];
  pointerFile: string; pointer: string | null; configFile?: string;
  qualifications: Map<symbol, Timed<Qualification>>; expiredQualificationAt?: number;
  sessions?: Timed<{check: CheckItem; running: number | null}>;
  overview?: Timed<{service: boolean | null; commit: string | null; running: number | null; claude: Claude}>;
  versions?: Timed<VersionSample>; adminRpcAt?: number;
  cleanup?: Timed<{cleanable: number | null; blocked: number | null}>; lastCleanup?: Timed<Outcome>;
  rollback?: Timed<Rollback>;
  codes: Map<ExperienceCode, number>;
};

const pointerRecord = z.object({v: z.literal(1), pluginRoot: z.string(), commit: Commit.unwrap()});
const configRecord = z.object({plugins: z.object({'terminal-claude-provider': z.object({path: z.string()})})});
const descriptorRecord = z.object({kind: z.literal('terminal-chat-protected-roots'), v: z.literal(2)});
const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

function pointerKey(record: unknown) {
  const parsed = pointerRecord.parse(record);
  if (!path.isAbsolute(parsed.pluginRoot)) throw new TypeError();
  const root = path.resolve(parsed.pluginRoot);
  return JSON.stringify([parsed.v, process.platform === 'win32' ? root.toLowerCase() : root, parsed.commit]);
}

function configMatches(record: unknown, pluginRoot: string) {
  const configured = configRecord.safeParse(record).data?.plugins['terminal-claude-provider'].path;
  return typeof configured === 'string' && path.isAbsolute(configured) && path.relative(configured, pluginRoot) === '';
}

const readConfigMatches = (file: string, pluginRoot: string) =>
  configMatches(readOrdinaryJson(file, {maxBytes: RECORD_LIMIT})?.value, pluginRoot);

function readPointer(file: string) {
  const read = readOrdinaryJson(file, {optional: true, maxBytes: RECORD_LIMIT});
  return read ? pointerKey(read.value) : null;
}

function newScope(trusted: Runtime, paths: readonly Anchor[], identity: string, pointerFile: string, pointer: string | null, configFile?: string): Scope {
  return {trusted, identity, paths, pointerFile, pointer, configFile, qualifications: new Map(), codes: new Map()};
}

export function legacyQualificationReply(message: unknown) {
  if (typeof message !== 'object' || message === null) return message;
  const {hostRejection, version, qualifiedAt} = message as Record<string, unknown>;
  return {hostRejection, version, qualifiedAt};
}

function statIdentity(stat: fs.BigIntStats | undefined, kind: AnchorKind) {
  if (kind === 'selected' && !stat?.isFile()) throw new TypeError();
  if (kind === 'directory' && !stat?.isDirectory()) throw new TypeError();
  if (!stat) return '-';
  if (kind !== 'candidate' && (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)))) throw new TypeError();
  return stat.isDirectory() ? `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`
    : `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`;
}

function runtimeIdentity(paths: readonly Anchor[]) {
  try {
    return paths.map(([file, kind]) => statIdentity(fs.lstatSync(file, {bigint: true, throwIfNoEntry: false}), kind)).join('|');
  } catch { return null; }
}

const vacant = (): VersionSample => ({pluginVersion: null, installedVersion: null, claude: {version: null, usable: null},
  claudeSource: 'pe', timedOut: false});
const cleanupSignal = z.object({
  checkedAt: Instant, cleanableCount: Count, blocked: z.array(z.object({count: Count, reason: z.unknown()})),
  history: z.array(z.object({status: z.enum(['done', 'partial'])})),
});
const cleanupResult = z.object({ok: z.boolean(), code: z.unknown().optional()});

export function createExperienceEvidence(now = Date.now) {
  let scope: Scope | null = null;
  let cleanupGeneration = 0, cleanupInFlight = 0;
  const fresh = (at: number, checkedAt: number) => checkedAt >= at && checkedAt - at <= MAX_AGE;
  const value = <T>(sample: Timed<T> | undefined, checkedAt: number) => sample && fresh(sample.at, checkedAt) ? sample.value : undefined;

  function rememberRuntime(trusted: Runtime | null, home?: string, selection?: DescriptorSelection) {
    if (!trusted || ![trusted.pluginRoot, trusted.registry, trusted.runtimeFile, trusted.protectedRoots?.[2]]
      .every(file => typeof file === 'string' && path.isAbsolute(file))) { scope = null; return; }
    try {
      const paths = new Map<string, AnchorKind>([trusted.pluginRoot, trusted.registry, trusted.runtimeFile, trusted.protectedRoots[2],
        path.join(trusted.pluginRoot, 'package.json'), path.join(trusted.pluginRoot, '.instance-nonce.json'),
        path.join(trusted.registry, 'terminal-chat-protected-roots.json')].map(file => [file, 'ordinary']));
      const local = selection?.source === 'local-app-data';
      if (!local) paths.set(path.join(trusted.pluginRoot, 'server', 'trusted-roots-location.ts'), 'ordinary');
      for (const candidate of selection?.descriptorPaths ?? []) {
        if (!paths.has(candidate)) paths.set(candidate, 'candidate');
      }
      let configFile: string | undefined;
      const descriptor = selection?.descriptorPath;
      if (descriptor) {
        paths.set(descriptor, 'selected');
        if (local) {
          const localDir = path.dirname(descriptor);
          for (const directory of [localDir, path.dirname(localDir), trusted.protectedRoots[0]]) {
            paths.set(directory, 'directory');
          }
        }
        if (home && INSTANCE_NONCE === null) {
          if (local || descriptorRecord.safeParse(readOrdinaryJson(descriptor, {maxBytes: RECORD_LIMIT})?.value).success) {
            configFile = path.join(home, 'config.json');
          }
        }
      }
      const anchors = [...paths];
      const identity = runtimeIdentity(anchors);
      const pointerFile = path.join(trusted.protectedRoots[2], 'current-plugin.json');
      const pointer = readPointer(pointerFile);
      if (identity === null || (configFile && !readConfigMatches(configFile, trusted.pluginRoot))) {
        scope = null;
        return;
      }
      if (scope?.identity === identity && scope.pointer === pointer && scope.configFile === configFile &&
          scope.trusted.pluginCommit === trusted.pluginCommit && scope.paths.length === anchors.length &&
          scope.paths.every(([file, kind], index) => file === anchors[index][0] && kind === anchors[index][1])) return;
      scope = newScope(trusted, anchors, identity, pointerFile, pointer, configFile);
    } catch { scope = null; }
  }

  function anchorsMatch(active: Scope) {
    return runtimeIdentity(active.paths) === active.identity && (!active.configFile || readConfigMatches(active.configFile, active.trusted.pluginRoot));
  }

  function currentPluginPublished(previous: Scope | null) {
    if (!previous || (scope && scope !== previous)) return;
    try {
      if (!anchorsMatch(previous)) { scope = null; return; }
      const pointer = readPointer(previous.pointerFile);
      const expected = pointerKey({v: 1, pluginRoot: previous.trusted.pluginRoot, commit: previous.trusted.pluginCommit});
      scope = pointer !== expected ? null : pointer === previous.pointer ? previous
        : newScope(previous.trusted, previous.paths, previous.identity, previous.pointerFile, pointer, previous.configFile);
    } catch { scope = null; }
  }

  function current() {
    try {
      if (scope && (!anchorsMatch(scope) || readPointer(scope.pointerFile) !== scope.pointer)) scope = null;
    } catch { scope = null; }
    return scope;
  }

  async function verify(active: Scope, signal: AbortSignal) {
    const stat = Promise.all(active.paths.map(async ([file, kind]) => {
      try {
        return statIdentity(await fs.promises.lstat(file, {bigint: true}), kind);
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error;
        return '-';
      }
    })).then(parts => parts.join('|') === active.identity);
    const pointer = scanJson(active.pointerFile, signal, RECORD_LIMIT).then(pointerKey, (error: unknown) => {
      if (errno(error) === 'ENOENT') return null;
      throw error;
    });
    const config = active.configFile ? scanJson(active.configFile, signal, RECORD_LIMIT)
      .then((record: unknown) => configMatches(record, active.trusted.pluginRoot)) : true;
    const valid = await Promise.all([stat, pointer, config])
      .then(([unchanged, published, configured]) => unchanged && published === active.pointer && configured, () => false);
    signal.throwIfAborted();
    if (!valid && scope === active) scope = null;
    return valid && scope === active;
  }

  function recordCode(active: Scope, code: unknown, at: number) {
    const safe = experienceCode(code);
    if (at >= (active.codes.get(safe) ?? 0)) active.codes.set(safe, at);
  }

  function qualification(active: Scope | null, bridge: symbol, message: unknown) {
    if (!active || active !== scope) return;
    if (message === null) { active.qualifications.delete(bridge); return; }
    if (typeof message !== 'object' || !message || !('qualifiedAt' in message) ||
        !('hostRejection' in message) || typeof message.hostRejection !== 'string') return;
    const decision = 'decision' in message ? message.decision : message.hostRejection;
    const code = typeof decision === 'string' ? knownDecision.get(decision) : undefined;
    const receivedAt = now();
    const at = code && message.hostRejection !== '' && message.qualifiedAt === null
      ? receivedAt : Instant.safeParse(message.qualifiedAt).data;
    if (at === undefined || !fresh(at, receivedAt) || at < (active.qualifications.get(bridge)?.at ?? 0)) return;
    const version = normalizeVersion('version' in message ? message.version : null);
    let check = unverified();
    if (decision === 'AVAILABLE' && message.hostRejection === '') check = pass('qualification', at);
    else if (code) check = {state: code === 'UNKNOWN_ABI' || code === 'no_server_info' ? 'unverified' : 'blocked', source: 'qualification', checkedAt: at, code};
    else if (decision !== '') check = {state: 'unverified', source: 'qualification', checkedAt: at, code: 'OTHER'};
    if (check.code) recordCode(active, check.code, at);
    active.expiredQualificationAt = undefined;
    active.qualifications.set(bridge, {at, value: {version, check}});
  }

  function observeSessions() {
    const active = scope;
    return (result: 'pass' | 'degraded' | 'unverified', running: number | null) => {
      if (!active || active !== scope) return;
      const at = now();
      const check: CheckItem = result === 'pass' ? pass('session', at) : result === 'degraded'
        ? {state: 'degraded', source: 'session', checkedAt: at, code: 'SESSIONS_UNAVAILABLE'} : unverified();
      active.sessions = {at, value: {check, running: Count.safeParse(running).data ?? null}};
      if (check.code) recordCode(active, check.code, at);
    };
  }

  function observeOverview(reading: Overview) {
    if (!scope || !Instant.safeParse(reading.checkedAt).success) return;
    const at = reading.checkedAt;
    const version = normalizeVersion(reading.claude.version);
    scope.overview = {at, value: {service: reading.service.running, commit: Commit.safeParse(reading.plugin.commit).data ?? null,
      running: Count.safeParse(reading.sessions.running).data ?? null, claude: {version, usable: reading.claude.usable && version ? true : null}}};
    for (const code of reading.reasons) recordCode(scope, code, at);
  }

  function observeCleanup(active: Scope | null, name: string, result: unknown) {
    if (!active || active !== scope) return;
    const at = now();
    if (name === cleanupPreviewRpc.name) {
      const data = cleanupSignal.safeParse(result).data;
      if (!data) return;
      const blocked = data.blocked.reduce<number | null>((count, item) =>
        count === null || item.count === null ? null : count + item.count, 0);
      active.cleanup = {at: data.checkedAt, value: {cleanable: Count.safeParse(data.cleanableCount).data ?? null,
        blocked: Count.safeParse(blocked).data ?? null}};
      active.lastCleanup = {at, value: data.history[0]?.status ?? 'unknown'};
      for (const {reason} of data.blocked) recordCode(active, reason, at);
    } else if (name === cleanupApplyRpc.name) {
      active.cleanup = undefined;
      const data = cleanupResult.safeParse(result).data;
      active.lastCleanup = data?.ok ? {at, value: 'done'} : undefined;
      if (data && !data.ok) recordCode(active, data.code, at);
    }
  }

  function cleanupObserver(host: PluginServerContext) {
    return {handle(rpc: {name: string}, read: (input: unknown, context: PluginHandlerContext) => Promise<unknown>) {
      const isApply = rpc.name === cleanupApplyRpc.name;
      if (!isApply && rpc.name !== cleanupPreviewRpc.name) throw new TypeError();
      const observedRead = async (input: unknown, context: PluginHandlerContext) => {
        if (isApply && !cleanupApplyInputSchema.safeParse(input).success) return read(input, context);
        const active = scope;
        if (isApply) {
          cleanupGeneration++;
          cleanupInFlight++;
          if (active) active.cleanup = undefined;
        }
        const generation = cleanupGeneration;
        try {
          const result = await read(input, context);
          if (isApply || (!cleanupInFlight && generation === cleanupGeneration)) observeCleanup(active ?? scope, rpc.name, result);
          return result;
        } finally {
          if (isApply) { cleanupInFlight--; cleanupGeneration++; }
        }
      };
      if (isApply) registerReadModel(host, cleanupApplyRpc, cleanupApplyRpc.output, observedRead);
      else registerReadModel(host, cleanupPreviewRpc, cleanupPreviewRpc.output, observedRead);
    }};
  }

  return {now, current, peek: () => scope, verify, fresh, value, rememberRuntime, currentPluginPublished, qualification,
    observeSessions, observeOverview, cleanupObserver, recordCode};
}

type Evidence = ReturnType<typeof createExperienceEvidence>;
type VersionReader = (trusted: Runtime, signal: AbortSignal) =>
  Promise<{pluginVersion?: unknown; installedVersion: unknown; claude: {version: unknown; usable: unknown; source?: unknown}}>;
type HostSettingsRead = {settings: {read(): Promise<{status: string; values?: unknown}>}};
type SettingsSource = {hostSettings: HostSettingsRead; compareWithRuntime: typeof compareWithRuntime};
type Settings = z.infer<typeof DiagnosticSettings>;

const unknownSettings: Settings = {state: 'unknown', idleCloseTerminal: null, changedFields: []};

async function readSettings(active: Scope | null, source: SettingsSource | undefined, verify: Evidence['verify']): Promise<Settings> {
  if (!active || !source?.hostSettings || typeof source.compareWithRuntime !== 'function') return unknownSettings;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Settings>(resolve => {
    timer = setTimeout(() => { resolve(unknownSettings); controller.abort(); }, SETTINGS_BUDGET);
  });
  const read = async (): Promise<Settings> => {
    const saved = await source.hostSettings.settings.read();
    controller.signal.throwIfAborted();
    if (saved.status !== 'ready') return unknownSettings;
    const pending = safeParseRuntimeSettings(saved.values);
    if (!pending.ok) return unknownSettings;
    const record: unknown = await scanJson(active.trusted.runtimeFile, controller.signal, RECORD_LIMIT);
    if (!record || typeof record !== 'object' || Array.isArray(record) || !await verify(active, controller.signal)) return unknownSettings;
    const result = source.compareWithRuntime(pending.values, record as Record<string, unknown>, '');
    const fields = result.status === 'unapplied' ? result.changedFields ?? [] : [];
    const changedFields = StaticField.array().parse(fields);
    return {state: result.status, idleCloseTerminal: pending.values.idleCloseTerminal, changedFields};
  };
  try { return await Promise.race([timeout, read().catch(() => unknownSettings)]); }
  finally { clearTimeout(timer); }
}

function readPaseoAndChecks(evidence: Evidence, active: Scope | null, at: number, adminRpcAt: number | undefined): Pick<CompatibilityData, 'paseo' | 'checks'> {
  let latest: Timed<Qualification> | undefined;
  if (active) {
    for (const [key, sample] of active.qualifications) {
      if (!evidence.fresh(sample.at, at)) {
        active.qualifications.delete(key);
        const expiredAt = sample.at + MAX_AGE + 1;
        if (evidence.fresh(expiredAt, at)) {
          active.expiredQualificationAt = Math.max(active.expiredQualificationAt ?? 0, expiredAt);
          evidence.recordCode(active, 'SAMPLE_EXPIRED', expiredAt);
        }
      } else if (!latest || sample.at >= latest.at) latest = sample;
    }
  }
  const expired = active?.expiredQualificationAt !== undefined && evidence.fresh(active.expiredQualificationAt, at);
  const versions = evidence.value(active?.versions, at) ?? vacant();
  const {version, usable} = versions.claude;
  const runningVersion = latest?.value.version ?? null;
  const installedVersion = versions.installedVersion;
  const displayVersion = runningVersion ?? installedVersion;
  const claudeCheck: CheckItem = versions.timedOut
    ? {state: 'unverified', source: 'pe', checkedAt: active?.versions?.at ?? at, code: 'CHECK_TIMEOUT'}
    : version && usable !== null && active?.versions ? (usable ? pass(versions.claudeSource, active.versions.at)
      : {state: 'blocked', source: versions.claudeSource, checkedAt: active.versions.at, code: 'CLAUDE_UNUSABLE'}) : unverified();
  return {
    paseo: {runningVersion, installedVersion, displayTested: displayVersion === null ? null : displayTested.has(displayVersion),
      deployment: 'unverified', deploymentCode: null},
    checks: {
      admin_rpc: adminRpcAt === undefined || !evidence.fresh(adminRpcAt, at) ? unverified() : pass('rpc', adminRpcAt),
      runtime_host: latest?.value.check ?? unverified(expired ? 'SAMPLE_EXPIRED' : null), claude_version: claudeCheck,
      sessions_read: evidence.value(active?.sessions, at)?.check ?? unverified(), models: unverified(),
      terminal_session: unverified(), message_delivery: unverified(),
    },
  };
}

const diagnostics: Record<DiagnosticDto['code'], DiagnosticDto> = {
  TYPE: {code: 'TYPE', message: 'Invalid input'},
  PROBE_FAILED: {code: 'PROBE_FAILED', message: 'Probe failed'},
  unknown: {code: 'unknown', message: 'Unknown error'},
};

function registerExperienceRead<Input extends z.ZodType, Output extends z.ZodType>(
  host: PluginServerContext, rpc: PluginRpcContract<Input, Output>,
  read: (input: z.output<Input>) => unknown,
) {
  registerReadModel(host, rpc, rpc.output, async (input: unknown) => {
    try {
      const parsed = rpc.input.safeParse(input);
      if (!parsed.success) throw new TypeError();
      return rpc.output.parse({ok: true, data: await read(parsed.data)});
    } catch (error) {
      return {ok: false, error: diagnostics[classifyError(error)]};
    }
  });
}

export function registerAdminExperience(host: PluginServerContext, evidence: Evidence, readVersions: VersionReader = sampleManagementVersions,
  settingsSource?: SettingsSource, refreshRuntime?: () => void) {
  const {now, current, peek, verify, value} = evidence;
  let inflight: {active: Scope; refresh: boolean; work: Promise<Scope | null>} | undefined;

  function currentRuntime() {
    refreshRuntime?.();
    return current();
  }

  function sampleVersions(active: Scope, refresh: boolean) {
    if (inflight?.active === active && (!refresh || inflight.refresh)) return inflight.work;
    const controller = new AbortController();
    let confirmed = false;
    let timer: ReturnType<typeof setTimeout>;
    const TIMEOUT = Symbol();
    const timeout = new Promise<typeof TIMEOUT>(resolve => {
      timer = setTimeout(() => { resolve(TIMEOUT); controller.abort(); }, CHECK_BUDGET);
    });
    const sample = async (): Promise<VersionSample | null> => {
      confirmed = await verify(active, controller.signal);
      if (!confirmed) return null;
      const age = active.versions ? now() - active.versions.at : Infinity;
      if (!refresh && age >= 0 && age < VERSION_TTL) return null;
      let reading;
      try { reading = await readVersions(active.trusted, controller.signal); } catch { reading = null; }
      confirmed = await verify(active, controller.signal);
      if (!confirmed || !reading) return confirmed ? vacant() : null;
      const version = normalizeVersion(reading.claude.version);
      return {pluginVersion: normalizeVersion(reading.pluginVersion), installedVersion: normalizeVersion(reading.installedVersion),
        timedOut: false, claudeSource: reading.claude.source === 'settings' ? 'settings' : 'pe',
        claude: {version, usable: version && typeof reading.claude.usable === 'boolean' ? reading.claude.usable : null}};
    };
    const work = Promise.race([timeout, sample().catch(() => null)]).then(sampled => {
      if (!confirmed || peek() !== active) return null;
      if (sampled === null || inflight?.work !== work) return active;
      const result = sampled === TIMEOUT ? {...vacant(), timedOut: true} : sampled;
      const at = now();
      active.versions = {at, value: result};
      if (result.timedOut) evidence.recordCode(active, 'CHECK_TIMEOUT', at);
      else if (result.claude.usable === false) evidence.recordCode(active, 'CLAUDE_UNUSABLE', at);
      return active;
    }).finally(() => {
      clearTimeout(timer);
      if (inflight?.work === work) inflight = undefined;
    });
    inflight = {active, refresh, work};
    return work;
  }

  registerExperienceRead(host, compatibilityRpc, async ({refresh}) => {
    refreshRuntime?.();
    const active = peek();
    const confirmed = active ? await sampleVersions(active, refresh === true) : null;
    const checkedAt = now();
    const data = CompatibilityData.parse({schemaVersion: 1, checkedAt, ...readPaseoAndChecks(evidence, confirmed, checkedAt, checkedAt)});
    if (confirmed) confirmed.adminRpcAt = checkedAt;
    return data;
  });

  registerExperienceRead(host, diagnosticSummaryRpc, async () => {
    const observed = currentRuntime();
    const settings = await readSettings(observed, settingsSource, verify);
    const active = observed === peek() ? observed : null;
    const createdAt = now();
    const {paseo, checks} = readPaseoAndChecks(evidence, active, createdAt, active?.adminRpcAt);
    const versions = value(active?.versions, createdAt);
    const overview = value(active?.overview, createdAt);
    const claude = versions?.claude ?? overview?.claude ?? vacant().claude;
    const cleanupAge = active?.cleanup ? createdAt - active.cleanup.at : Infinity;
    const cleanup = cleanupAge >= 0 && cleanupAge < 10000 ? active?.cleanup?.value : undefined;
    const recentCodes = [...(active?.codes ?? [])].filter(([, at]) => evidence.fresh(at, createdAt))
      .sort((left, right) => right[1] - left[1]).slice(0, 16).map(([code]) => code);
    return {
      schemaVersion: 1, createdAt,
      plugin: {version: versions?.pluginVersion ?? null, commit: Commit.safeParse(active?.trusted.pluginCommit).data ?? overview?.commit ?? null},
      paseo,
      claude: {version: claude.version, usable: claude.usable},
      service: {state: overview?.service === true ? 'running' : overview?.service === false ? 'stopped' : 'unknown'},
      settings: active ? settings : unknownSettings,
      counts: {sessionsRunning: value(active?.sessions, createdAt)?.running ?? overview?.running ?? null,
        cleanupCleanable: cleanup?.cleanable ?? null, cleanupBlocked: cleanup?.blocked ?? null},
      recovery: {hotRollback: value(active?.rollback, createdAt) ?? 'unknown', lastCleanup: value(active?.lastCleanup, createdAt) ?? 'unknown'},
      checks, recentCodes,
    };
  });

  registerExperienceRead(host, rollbackPreviewRpc, () => {
    const active = currentRuntime(), at = now();
    const result = RollbackPreview.parse(readRollbackPreview(active?.trusted, at));
    if (active) {
      active.rollback = {at, value: result.state};
      if (result.code) evidence.recordCode(active, result.code, at);
    }
    return result;
  });

  registerExperienceRead(host, cleanupBackupPreviewRpc, ({id}) =>
    readCleanupBackupPreview(currentRuntime()?.trusted.protectedRoots[2], id));
}
