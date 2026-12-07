import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  ActiveRuntimeSettingsSchema, ProbeCandidateSchema, RUNTIME_STATIC_SETTING_FIELDS, RUNTIME_UNAPPLIED_REASON,
  RuntimeCandidatesSchema, RuntimeDiagnosticsSchema, isQualifiedWindowsPath, runtimeCandidatesRpc,
  runtimeDiagnostic, runtimeDiagnosticsRpc, runtimeSettingsDefinition, safeParseRuntimeSettings,
  stripExtendedPrefix, type ActiveRuntimeSettings, type ProbeCandidate, type RuntimeActiveSummary,
  type RuntimeDiagnostic, type RuntimeDiagnosticCode, type RuntimeSettingField, type RuntimeSettings,
  type SettingsFormField, type SettingsFormIssue,
} from "../shared/settings-contract";

export type { ActiveRuntimeSettings, ProbeCandidate };

export type HostSettingsOptions = {
  homeDirectory?: string;
  readActive?: (pending: RuntimeSettings | null, revision: string) => Promise<ActiveRuntimeSettings> | ActiveRuntimeSettings;
  resolveRuntime?: () => {runtimeFile: string; protectedRoots?: readonly string[]} | null;
  probeCandidates?: () => Promise<ProbeCandidate[]> | ProbeCandidate[];
  protectedRoots: readonly string[] | null;
  now?: () => Date;
};

const CLAUDE_EXECUTABLES = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude.bat", "claude"] : ["claude"];
const ERROR_CLASSES = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError",
]);
const CANDIDATE_SOURCE_NOTES: Record<ProbeCandidate["source"], string> = {
  path: "来自 PATH", env: "来自环境变量", default: "默认位置", registered: "已登记",
};
const RUNTIME_FILE_LIMIT = 1024 * 1024;
const APPLIED_FIELDS = [...RUNTIME_STATIC_SETTING_FIELDS, "nativeMcpHttpsPort"] as const;
type AppliedField = (typeof APPLIED_FIELDS)[number];
const ACTIVE_UNKNOWN = "暂时看不出设置有没有生效。";
const unknownActive = (): RuntimeActiveSummary => ({
  status: "unknown", revision: null, appliedAt: null, reason: ACTIVE_UNKNOWN, changedFields: [], hiddenTerminal: null,
});

function errorClassName(error: unknown): string {
  try {
    if (!(error instanceof Error)) return "NonError";
    return typeof error.name === "string" && ERROR_CLASSES.has(error.name) ? error.name : "Other";
  } catch {
    return "Other";
  }
}

function logSettingsFailure(
  code: RuntimeDiagnosticCode,
  field: SettingsFormField | null,
  error: unknown,
): void {
  console.error(
    "terminal-claude settings failure",
    JSON.stringify({ code, field, errorClass: errorClassName(error) }),
  );
}

function canonicalPath(value: string): string {
  const strippedInput = stripExtendedPrefix(value);
  let resolved = path.resolve(value);
  try { resolved = realpathSync.native(resolved); } catch {
    try { resolved = realpathSync.native(path.resolve(strippedInput)); }
    catch { resolved = path.resolve(strippedInput); }
  }
  return path.normalize(stripExtendedPrefix(resolved));
}

function forComparison(value: string): string {
  return path.normalize(value).replace(/[\\/]+$/, "").toLowerCase();
}

function isInsideRoot(root: string, candidate: string): boolean {
  const parent = forComparison(root), child = forComparison(candidate);
  return child === parent || child.startsWith(parent + path.sep);
}

function defaultProtectedRoots(home: string): string[] {
  const env = process.env;
  const roots = [
    ...(env.TERMINAL_CHAT_PROTECTED_ROOTS ? env.TERMINAL_CHAT_PROTECTED_ROOTS.split(path.delimiter) : []),
    env.TERMINAL_CHAT_PRIVATE_ROOT, env.TERMINAL_CHAT_REGISTRY, env.TERMINAL_CHAT_STATE_DIR,
    env.TERMINAL_CHAT_CERT_DIR, env.TERMINAL_CHAT_INSTALL_ROOT, env.PASEO_HOME, path.join(home, ".paseo"),
  ];
  return roots.filter((value): value is string => typeof value === "string" && value.trim() !== "" && isQualifiedWindowsPath(value));
}

function resolveProtectedRoots(options: HostSettingsOptions, home: string): string[] | null {
  const runtime = options.resolveRuntime?.();
  if (runtime === null) return null;
  const supplied = runtime?.protectedRoots ?? options.protectedRoots;
  if (!supplied?.length || !supplied.every(isQualifiedWindowsPath)) return null;
  const roots = [...defaultProtectedRoots(home), ...supplied];
  return [...new Set(roots.filter(isQualifiedWindowsPath).map(canonicalPath))];
}

export function readRuntimeRecord(file: string): Record<string, unknown> | null {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  const resolved = path.resolve(file);
  if (realpathSync.native(resolved).toLowerCase() !== resolved.toLowerCase()) return null;
  const stat = lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > RUNTIME_FILE_LIMIT) return null;
  const value: unknown = JSON.parse(readFileSync(resolved, "utf8"));
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function effectiveValue(field: AppliedField, runtime: Record<string, unknown>): string | number | boolean | null {
  const value = runtime[field];
  if (field === "hiddenTerminal") return value !== false;
  if (field === "hookPort" || field === "nativeMcpHttpsPort") return typeof value === "number" && Number.isInteger(value) ? value : null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sameSetting(field: AppliedField, saved: string | number | boolean, active: string | number | boolean | null): boolean {
  if (active === null) return false;
  if (field === "claudePath" || field === "paseoInstallRoot") {
    return typeof active === "string" && forComparison(String(saved)) === forComparison(active);
  }
  return saved === active;
}

export function compareWithRuntime(pending: RuntimeSettings | null, runtime: Record<string, unknown>, revision: string): ActiveRuntimeSettings {
  const changedFields: RuntimeSettingField[] = [];
  for (const field of RUNTIME_STATIC_SETTING_FIELDS) {
    const saved = pending?.[field] ?? null;
    if (saved !== null && !sameSetting(field, saved, effectiveValue(field, runtime))) changedFields.push(field);
  }
  if (changedFields.length) return { status: "unapplied", revision, reason: RUNTIME_UNAPPLIED_REASON, changedFields };
  const values = Object.fromEntries(APPLIED_FIELDS.map(field => [field, effectiveValue(field, runtime)]));
  const parsed = safeParseRuntimeSettings({ ...values, idleCloseTerminal: pending?.idleCloseTerminal ?? null });
  return {
    status: "applied", revision, appliedAt: null,
    values: parsed.ok ? parsed.values : { hiddenTerminal: runtime.hiddenTerminal !== false },
  };
}

function runtimeReader(options: HostSettingsOptions) {
  return (pending: RuntimeSettings | null, revision: string): ActiveRuntimeSettings => {
    const runtime = options.resolveRuntime?.() ?? null;
    const record = runtime ? readRuntimeRecord(runtime.runtimeFile) : null;
    return record ? compareWithRuntime(pending, record, revision) : { status: "unknown", revision: null, reason: ACTIVE_UNKNOWN };
  };
}

export type PaseoInstallRootOptions = {
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
};

export function paseoInstallRootCandidates(options: PaseoInstallRootOptions = {}): ProbeCandidate[] {
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const normalized = path.normalize(value), key = normalized.toLowerCase();
    if (seen.has(key) || !exists(path.join(normalized, "Paseo.exe"))) return;
    seen.add(key);
    roots.push(normalized);
  };
  if (/^paseo(?:\.exe)?$/i.test(path.basename(execPath))) add(path.dirname(execPath));
  for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"]]) if (base) add(path.join(base, "Paseo"));
  if (env.LOCALAPPDATA) add(path.join(env.LOCALAPPDATA, "Programs", "Paseo"));
  add("C:\\Program Files\\Paseo");
  return roots.map(value => ({ field: "paseoInstallRoot", value, source: "default", exists: true, note: "包含 Paseo.exe" }));
}

function defaultProbeCandidates(): ProbeCandidate[] {
  const candidates: ProbeCandidate[] = [];
  const seen = new Set<string>();
  for (const rawEntry of (process.env.PATH ?? "").split(path.delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!entry || !isQualifiedWindowsPath(entry)) continue;
    const resolvedDir = canonicalPath(entry);
    for (const executable of CLAUDE_EXECUTABLES) {
      const candidate = path.normalize(path.join(resolvedDir, executable));
      const key = forComparison(candidate);
      if (seen.has(key) || !existsSync(candidate)) continue;
      try { if (lstatSync(candidate).isSymbolicLink()) continue; } catch { continue; }
      seen.add(key);
      candidates.push({ field: "claudePath", value: candidate, source: "path", exists: true, note: "来自 PATH" });
    }
  }
  return candidates.concat(paseoInstallRootCandidates());
}

function normalizeActive(state: ActiveRuntimeSettings): RuntimeActiveSummary {
  const parsed = ActiveRuntimeSettingsSchema.safeParse(state);
  if (!parsed.success) return unknownActive();
  if (parsed.data.status === "applied") {
    return {
      status: "applied", revision: parsed.data.revision, appliedAt: parsed.data.appliedAt ?? null,
      reason: null, changedFields: [], hiddenTerminal: parsed.data.values.hiddenTerminal,
    };
  }
  const unapplied = parsed.data.status === "unapplied";
  return {
    status: parsed.data.status, revision: parsed.data.revision ?? null, appliedAt: null,
    reason: unapplied ? RUNTIME_UNAPPLIED_REASON : ACTIVE_UNKNOWN,
    changedFields: unapplied ? parsed.data.changedFields : [], hiddenTerminal: null,
  };
}

function normalizeCandidate(candidate: ProbeCandidate, protectedRoots: string[]): ProbeCandidate | null {
  if (!isQualifiedWindowsPath(candidate.value)) return null;
  try { if (lstatSync(path.resolve(candidate.value)).isSymbolicLink()) return null; } catch {}
  const value = canonicalPath(candidate.value);
  if (protectedRoots.some(root => isInsideRoot(root, value))) return null;
  const parsed = ProbeCandidateSchema.safeParse({ ...candidate, value, note: CANDIDATE_SOURCE_NOTES[candidate.source] ?? null });
  return parsed.success ? parsed.data : null;
}

const pathExists = (value: string | null): boolean | null => {
  if (!value) return null;
  try { return existsSync(value); } catch { return null; }
};

type SettingsHandle = ReturnType<PluginServerContext["registerSettings"]>;
const probeFailed = (options: HostSettingsOptions) => RuntimeCandidatesSchema.parse({
  status: "probe_failed", candidates: [], generatedAt: (options.now?.() ?? new Date()).toISOString(),
});

export function registerHostSettings(server: PluginServerContext, options: HostSettingsOptions) {
  const home = options.homeDirectory ?? os.homedir();
  const settings = server.registerSettings(runtimeSettingsDefinition);

  server.handle(runtimeDiagnosticsRpc, async () => {
    try {
      return await buildDiagnostics(settings, options, Boolean(resolveProtectedRoots(options, home)));
    } catch (error) {
      logSettingsFailure("settings.diagnostics.failed", null, error);
      return RuntimeDiagnosticsSchema.parse({
        expectedRevision: "missing",
        pending: { status: "invalid", error: "settings.diagnostics.failed", issues: [] },
        active: { status: "unknown", revision: null, appliedAt: null, reason: ACTIVE_UNKNOWN },
        diagnostics: [runtimeDiagnostic("settings.diagnostics.failed")],
        generatedAt: new Date().toISOString(),
      });
    }
  });

  server.handle(runtimeCandidatesRpc, async () => {
    try {
      const protectedRoots = resolveProtectedRoots(options, home);
      if (protectedRoots) return await buildCandidates(options, protectedRoots);
      logSettingsFailure("settings.probe.failed", null, new Error("TRUSTED_ROOTS_UNAVAILABLE"));
    } catch (error) {
      logSettingsFailure("settings.probe.failed", null, error);
    }
    return probeFailed(options);
  });

  return { settings, get available() { return Boolean(resolveProtectedRoots(options, home)); } };
}

async function buildCandidates(options: HostSettingsOptions, protectedRoots: string[]) {
  let probed: ProbeCandidate[];
  try {
    const result = await (options.probeCandidates?.() ?? defaultProbeCandidates());
    if (!Array.isArray(result)) throw new TypeError("probe did not return an array");
    probed = result;
  } catch (error) {
    logSettingsFailure("settings.probe.failed", null, error);
    return probeFailed(options);
  }
  const seen = new Set<string>();
  const candidates = probed
    .map(candidate => normalizeCandidate(candidate, protectedRoots))
    .filter((candidate): candidate is ProbeCandidate => {
      if (candidate === null) return false;
      const key = `${candidate.field}\0${forComparison(candidate.value)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return RuntimeCandidatesSchema.parse({
    status: candidates.length > 0 ? "ok" : "none",
    candidates,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
  });
}

async function buildDiagnostics(settings: SettingsHandle, options: HostSettingsOptions, rootsAvailable: boolean) {
  const diagnostics: RuntimeDiagnostic[] = [];
  const issues: SettingsFormIssue[] = [];
  let expectedRevision = "missing";
  let pendingValues: RuntimeSettings | null = null;
  let pendingStatus: "ready" | "invalid" | "missing" = "missing";
  let pendingError: RuntimeDiagnosticCode | null = null;

  const markPendingInvalid = (code: RuntimeDiagnosticCode) => {
    pendingStatus = "invalid";
    pendingError = code;
    diagnostics.push(runtimeDiagnostic(code, "settings"));
  };
  try {
    const read = await settings.read();
    expectedRevision = read.revision;
    if (read.status === "ready") {
      const parsed = safeParseRuntimeSettings(read.values);
      if (parsed.ok) { pendingValues = parsed.values; pendingStatus = "ready"; }
      else { issues.push(...parsed.issues); markPendingInvalid("settings.storage.invalid"); }
    } else {
      markPendingInvalid("settings.storage.invalid");
    }
  } catch (error) {
    markPendingInvalid("settings.read.failed");
    logSettingsFailure("settings.read.failed", "settings", error);
  }

  if (pendingStatus === "ready" && pendingValues) {
    for (const field of ["claudePath", "paseoInstallRoot"] as const) {
      if (pendingValues[field] && pathExists(pendingValues[field]) === false) {
        diagnostics.push(runtimeDiagnostic("settings.path.missing", field));
      }
    }
  }

  let active: RuntimeActiveSummary;
  try {
    const readActive = options.readActive ?? runtimeReader(options);
    active = normalizeActive(await readActive(pendingStatus === "ready" ? pendingValues : null, expectedRevision));
  } catch (error) {
    active = unknownActive();
    diagnostics.push(runtimeDiagnostic("settings.active.unknown"));
    logSettingsFailure("settings.active.unknown", null, error);
  }
  if (!rootsAvailable || pendingStatus !== "ready") {
    active = unknownActive();
    if (!diagnostics.some(item => item.code === "settings.active.unknown")) {
      diagnostics.push(runtimeDiagnostic("settings.active.unknown"));
    }
  }
  if (active.status === "unapplied") diagnostics.push(runtimeDiagnostic("settings.unapplied"));

  return RuntimeDiagnosticsSchema.parse({
    expectedRevision,
    pending: { status: pendingStatus, error: pendingError, issues },
    active,
    diagnostics,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
  });
}
