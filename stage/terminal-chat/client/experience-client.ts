import * as React from "react";
import {useCallback, useEffect, useState} from "react";
import {useRpc} from "@getpaseo/plugin/client";
import {z} from "zod";
import type {SetupErrorCode, SetupInitializeData, SetupInitializeInput, SetupPreviewData, setupInitializeRpc, setupPreviewRpc} from "../shared/setup-contract";
import type {UiI18n, UiLocale} from "./i18n";
import type {Tokens} from "./theme-tokens";

export type {UiI18n, UiLocale};

export const pureUiCopy = {
  "后台服务已停止": "Background service is stopped",
  "插件文件缺失或读不到": "Plugin files are missing or unreadable",
  "Claude 未就绪": "Claude is not ready",
  "暂时读不到后台状态": "Could not read background service status",
  "这个 Paseo 版本还在验证": "This Paseo version is still being tested",
  "读不到 Paseo 版本": "Could not read the Paseo version",
  "暂时读不到运行状态": "Could not read runtime status",
  "正在检查…": "Checking…",
  "后台服务正在运行": "Background service is running",
  "还不能确认旧终端已退出。请在工作区核对，再重新检查。": "The previous terminal may still be running. Verify in the workspace, then check again.",
  "有消息还没确认送到，请回原会话核对，再重新检查。": "Message delivery is unconfirmed. Verify in the original session, then check again.",
  "后台服务还在用这项记录。等后台停止后再检查。": "The background service is still using this record. Check again after it stops.",
  "旧终端还在切换，请等切换完成后重新检查。": "The terminal is still switching over. Check again after the switch completes.",
  "「{name}」": "“{name}”",
  "有一个会话": "A session",
  "{name}正在使用这项记录，暂时不能清理。请在 Paseo 结束对应会话后重新检查。": "{name} is using this record. End the session in Paseo, then check again.",
  "{name}上次没能启动，请先收起失败会话，再重新检查。": "{name} failed to start. Archive the failed session, then check again.",
  "有 {count} 项旧记录需要人工核对，请复制诊断摘要。": "Manual review required for old records ({count}). Copy the diagnostic summary.",
  "记录已有变化，请重新检查并确认这次要清理的内容。": "Records have changed. Check again and confirm the items to clean up.",
  "清理结果尚未确认。请先核对清理记录和最新检查结果，再决定是否重试。": "The cleanup result is unconfirmed. Review the cleanup history and latest preview before retrying.",
  "有几项记录需要一起清理。请重新检查，再确认选中的记录。": "Some records must be cleaned up together. Check again, then confirm your selection.",
  "有会话还没完全退出。请确认它已结束，再重新检查。": "A session is still exiting. Confirm it has ended, then check again.",
  "这次未清理。请先检查备份位置是否可用。": "Cleanup could not start. Verify that the backup location is available.",
  "另一项操作正在使用这些记录，请稍后重新检查。": "Another operation is using these records. Check again in a moment.",
  "重新检查": "Check again",
  "稍后重新检查": "Check again later",
  "已清理 {count} 项。": "Items cleaned up: {count}.",
  "这次跳过了 {count} 项。": "Items skipped: {count}.",
  "已有部分操作写入。": "Some changes were saved.",
  "其余结果尚未确认。": "Remaining results are unconfirmed.",
  "剩 {count} 项未完成。": "Items left incomplete: {count}.",
  "{month} 月 {day} 日": "{month}/{day}",
  "刚刚": "just now",
  "{minutes} 分钟前": "{minutes}m ago",
  "今天 {time}": "Today {time}",
  "昨天 {time}": "Yesterday {time}",
  "{value} 天": "{value}d",
  "{value} 小时": "{value}h",
  "{value} 分钟": "{value}m",
  "不到 1 分钟": "less than 1 minute",
} satisfies Readonly<Record<string, string>>;

type Copy = Readonly<Record<string, string>>;

function lookupCopy(copy: Copy | undefined, message: string): string | undefined {
  return copy && Object.hasOwn(copy, message) ? copy[message] : undefined;
}

export function createUiI18n(
  locale: UiLocale,
  english: Copy,
  singularEnglish?: Copy,
): UiI18n {
  const t: UiI18n["t"] = (message, values) => {
    const template = locale === "zh-CN" ? message
      : (values?.count === 1 ? lookupCopy(singularEnglish, message) : undefined) ?? lookupCopy(english, message) ?? message;
    return template.replace(/\{(\w+)\}/g, (match: string, name: string) => String(values?.[name] ?? match));
  };
  return {locale, t};
}

type LocalizedProps = {children: React.ReactNode};
type SetupGuideProps = {tokens: Tokens; onInitialized: () => void; fallback?: React.ReactNode; refreshKey?: number};
const UiContext = typeof React.createContext === "function" ? React.createContext<UiI18n | null>(null) : null;
const Localization = UiContext && typeof React.lazy === "function" ? React.lazy(async () => {
  const {useUiI18n} = await import("./i18n");
  return {default: function Localized({children}: LocalizedProps) {
    return React.createElement(UiContext.Provider, {value: useUiI18n()}, children);
  }};
}) : null;
const Setup = typeof React.lazy === "function"
  ? React.lazy(() => import("./first-run-card").then(module => ({default: module.FirstRunSetup})))
  : null;

const pureRenderers = {
  en: createUiI18n("en", pureUiCopy),
  "zh-CN": createUiI18n("zh-CN", pureUiCopy),
};

export function resolveUiI18n(locale: UiLocale = "zh-CN"): UiI18n {
  return pureRenderers[locale];
}

export function useUiI18n(): UiI18n {
  return (UiContext && React.useContext(UiContext)) || resolveUiI18n();
}

export function withUiI18n<Props extends object>(Screen: React.ComponentType<Props>): React.ComponentType<Props> {
  if (!Localization) return Screen;
  return function LocalizedScreen(props: Props) {
    return React.createElement(React.Suspense, {fallback: null},
      React.createElement(Localization, {children: React.createElement(Screen, props)}));
  };
}

export function SetupGuide({tokens, fallback = null, onInitialized, refreshKey = 0}: SetupGuideProps): React.ReactNode {
  if (!Setup) return fallback;
  return React.createElement(React.Suspense, {fallback}, React.createElement(Setup, {tokens, fallback, onInitialized, refreshKey}));
}

type SetupFailure = {status: "unavailable" | "invalid"} | {status: "error"; code: SetupErrorCode};
type SetupResult<Data> = {status: "ok"; data: Data} | SetupFailure;
export type SetupPreview = {status: "loading" | "failed"} | SetupResult<SetupPreviewData>;

function useOptionalSetupRpc<I extends z.ZodType, O extends z.ZodType>(contract: {name: string; input: I; output: O}) {
  try { return useRpc(contract); } catch { return undefined; }
}

function isMissingSetupPreview(error: unknown): boolean {
  const rpc = typeof error === "object" && error !== null
    ? error as {code?: unknown; requestType?: unknown; method?: unknown; userMessage?: unknown; message?: unknown}
    : undefined;
  if (rpc?.requestType !== undefined && rpc.requestType !== "plugin.rpc.invoke.request") return false;
  if (rpc?.method !== undefined && rpc.method !== "setup.preview.v1") return false;
  const code = rpc?.code;
  if (code === -32601 || (typeof code === "string" && /^(?:method|rpc)_not_found$/i.test(code))) return true;

  return [rpc?.userMessage, rpc?.message ?? error].some(message => {
    if (typeof message !== "string") return false;
    const detail = message.trim().replace(/^Request failed:\s*/i, "")
      .replace(/\s+(?:\(requestType=plugin\.rpc\.invoke\.request code=handler_error\)|requestType=plugin\.rpc\.invoke\.request code=handler_error)$/i, "");
    return /^(?:RPC )?method not found\.?$/i.test(detail) ||
      /^(?:unknown (?:plugin )?rpc (?:method|tool):?|Plugin (?:"[^"]+"|[^\s"]+) does not contribute RPC)\s+(?:"setup\.preview\.v1"|setup\.preview\.v1)\.?$/i.test(detail);
  });
}

export function useSetupPreview(contract: typeof setupPreviewRpc, refreshKey: number) {
  const invoke = useOptionalSetupRpc(contract);
  const [preview, setPreview] = useState<SetupPreview>({status: "loading"});
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => { setAttempt(value => value + 1); }, []);
  useEffect(() => {
    let current = true;
    async function load(): Promise<SetupPreview> {
      if (!invoke) return {status: "unavailable"};
      try {
        const result = contract.output.safeParse(await invoke({}));
        if (!result.success) return {status: "invalid"};
        return result.data.ok ? {status: "ok", data: result.data.data} : {status: "error", code: result.data.error.code};
      } catch (error) {
        if (isMissingSetupPreview(error)) return {status: "unavailable"};
        return {status: error instanceof z.ZodError ? "invalid" : "failed"};
      }
    }
    void load().then(result => { if (current) setPreview(result); });
    return () => { current = false; };
  }, [contract, invoke, refreshKey, attempt]);
  return {preview, retry};
}

export function useSetupInitialize(contract: typeof setupInitializeRpc) {
  const invoke = useOptionalSetupRpc(contract);
  return useCallback(async (input: SetupInitializeInput): Promise<SetupResult<SetupInitializeData>> => {
    if (!invoke) return {status: "unavailable"};
    const request = contract.input.safeParse(input);
    if (!request.success) return {status: "invalid"};
    try {
      const result = contract.output.safeParse(await invoke(request.data));
      if (!result.success) return {status: "invalid"};
      return result.data.ok ? {status: "ok", data: result.data.data} : {status: "error", code: result.data.error.code};
    } catch (error) {
      return {status: error instanceof z.ZodError ? "invalid" : "unavailable"};
    }
  }, [contract, invoke]);
}

const code = z.enum([
  "PASEO_UNTESTED", "CLAUDE_UNUSABLE", "SERVICE_DOWN", "SERVICE_STATUS_UNAVAILABLE", "PROVIDER_UNAVAILABLE",
  "VERSION_UNAVAILABLE", "TRUSTED_ROOTS_UNAVAILABLE", "TERMINAL_CHAT_RUNTIME_INVALID", "TERMINAL_CHAT_REGISTRY_MISSING",
  "TERMINAL_CHAT_ARTIFACT_MISSING", "settings.storage.invalid", "settings.read.failed", "settings.ports.empty",
  "settings.path.missing", "settings.active.unknown", "settings.unapplied", "settings.diagnostics.failed", "settings.probe.failed",
  "MISSING_CAPABILITY", "MISSING_STATUS_METHOD", "WRONG_IDENTITY", "UNKNOWN_ABI", "no_server_info", "host_unreachable",
  "REVIEWED_HOST_UNKNOWN", "REVIEWED_HOST_BUILD_MISMATCH", "REVIEWED_HOST_REGISTRY_INVALID", "CLI_PIN_FILE_CHANGED",
  "COORDINATOR_HANDOFF_TIMEOUT", "COORDINATOR_PROTOCOL_INCOMPATIBLE", "ARCHIVE_IN_PROGRESS", "SESSIONS_UNAVAILABLE",
  "NOT_FAILED", "HAS_CHILD_SESSIONS", "DIRECT_MCP_BRIDGE_CLOSE_FAILED", "DIRECT_MCP_EXIT_UNCONFIRMED",
  "DIRECT_MCP_COORDINATOR_NOT_READY", "NATIVE_RUN_SEND_UNRESOLVED", "MCP_UPSTREAM_TIMEOUT", "MANAGED_STOP_IDENTITY_UNAVAILABLE",
  "STEER_UNAVAILABLE", "PromptNotSent", "SESSION_RUNNING", "PROCESS_ALIVE_OR_UNCONFIRMED", "SESSION_START_FAILED",
  "DELIVERY_UNCONFIRMED", "SERVICE_RUNNING_GLOBAL_LEDGER", "LEGACY_TAKEOVER_PENDING", "NEEDS_MANUAL_REVIEW",
  "STALE_PREVIEW", "SELECTION_INVALID", "LOCK_BUSY", "SERVICE_STATE_CHANGED", "RUN_PROCESS_ALIVE", "STATE_DRIFT",
  "BACKUP_FAILED", "APPLY_FAILED", "COMMIT_UNAVAILABLE", "INSTALL_TIME_UNAVAILABLE", "ROLLBACK_UNDETERMINED",
  "CHANGE_RECORD_UNAVAILABLE", "BACKUP_RECORDS_UNAVAILABLE", "HISTORY_UNAVAILABLE", "ROLLBACK_UNAVAILABLE",
  "HOT_UPDATE_LOCKED", "HOT_UPDATE_LOCK_LOST", "PLUGIN_BUSY", "PASEO_UPDATE_FAILED", "PASEO_UPDATE_UNCONFIRMED",
  "HOT_UPDATE_INTERRUPTED", "TYPE", "PROBE_FAILED", "unknown", "OTHER", "CHECK_TIMEOUT", "CATALOG_FALLBACK",
  "SAMPLE_EXPIRED", "CURRENT_ALREADY_TARGET", "HISTORY_TARGET_MISMATCH", "BACKUP_UNAVAILABLE", "BACKUP_RECORD_INVALID",
]);
const instant = z.number().int().min(0).max(8640000000000000);
const count = z.number().int().min(0).max(1000000).nullable();
const version = z.string().max(23).regex(/^\d{1,5}(?:\.\d{1,5}){2,3}$/)
  .refine(value => value.split(".").every(part => !/^0\d+$/.test(part) && Number(part) <= 65535)).nullable();
const commit = z.string().length(40).regex(/^[a-f0-9]{40}$/).nullable();
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const check = z.strictObject({
  state: z.enum(["pass", "degraded", "blocked", "unverified"]),
  source: z.enum(["rpc", "qualification", "pe", "settings", "session", "catalog", "delivery", "none"]),
  checkedAt: instant.nullable(), code: code.nullable(),
}).refine(value => value.source === "none"
  ? value.state === "unverified" && value.checkedAt === null
  : value.checkedAt !== null && (value.state !== "pass" || value.code === null));
const checks = z.strictObject({
  admin_rpc: check, runtime_host: check, claude_version: check, sessions_read: check,
  models: check, terminal_session: check, message_delivery: check,
});
const paseo = z.strictObject({
  runningVersion: version, installedVersion: version, displayTested: z.boolean().nullable(),
  deployment: z.enum(["approved", "blocked", "unverified"]), deploymentCode: code.nullable(),
});
const compatibility = z.strictObject({schemaVersion: z.literal(1), checkedAt: instant, paseo, checks});
const rollbackState = z.enum(["candidate", "already_target", "offline_only", "unavailable", "unknown"]);
const cleanupOutcome = z.enum(["done", "partial", "unknown"]);
const staticField = z.enum(["claudePath", "claudeMinVersion", "paseoInstallRoot", "hookPort", "hiddenTerminal"]);
const unique = <T,>(values: T[]) => new Set(values).size === values.length;
const summary = z.strictObject({
  schemaVersion: z.literal(1), createdAt: instant, plugin: z.strictObject({version, commit}), paseo,
  claude: z.strictObject({version, usable: z.boolean().nullable()}),
  service: z.strictObject({state: z.enum(["running", "stopped", "unknown"])}),
  settings: z.strictObject({
    state: z.enum(["applied", "unapplied", "unknown"]), idleCloseTerminal: z.boolean().nullable(),
    changedFields: z.array(staticField).max(5).refine(unique),
  }),
  counts: z.strictObject({sessionsRunning: count, cleanupCleanable: count, cleanupBlocked: count}),
  recovery: z.strictObject({hotRollback: rollbackState, lastCleanup: cleanupOutcome}), checks,
  recentCodes: z.array(code).max(16).refine(unique),
});
const rollback = z.strictObject({
  schemaVersion: z.literal(1), checkedAt: instant, currentCommit: commit, targetCommit: commit,
  state: rollbackState, source: z.enum(["hot_history", "offline_transaction", "none"]), code: code.nullable(),
}).refine(value => value.state !== "candidate" || (value.source === "hot_history" &&
  value.currentCommit !== null && value.targetCommit !== null && value.currentCommit !== value.targetCommit));
const backup = z.strictObject({
  schemaVersion: z.literal(1), id, status: z.enum(["metadata_verified", "unavailable", "invalid"]),
  completedAt: instant.nullable(), outcome: cleanupOutcome, cleanedCount: count, updateCount: count, deleteCount: count,
  code: code.nullable(),
});
const diagnostic = z.union([
  z.strictObject({code: z.literal("TYPE"), message: z.literal("Invalid input")}),
  z.strictObject({code: z.literal("PROBE_FAILED"), message: z.literal("Probe failed")}),
  z.strictObject({code: z.literal("unknown"), message: z.literal("Unknown error")}),
]);
const errorEnvelope = z.strictObject({ok: z.literal(false), error: diagnostic});
const empty = z.strictObject({});
const wire = z.unknown();
const envelope = z.discriminatedUnion("ok", [z.strictObject({ok: z.literal(true), data: wire}), errorEnvelope]);
const invalid = {ok: false, issue: "invalid"} as const;
const unavailable = {ok: false, issue: "unavailable"} as const;
const timeout = {ok: false, issue: "timeout"} as const;
const expired = Symbol();

export type CompatibilityData = z.infer<typeof compatibility>;
export type DiagnosticSummary = z.infer<typeof summary>;
export type RollbackPreview = z.infer<typeof rollback>;
export type CleanupBackupPreview = z.infer<typeof backup>;
export type ExperienceFailure = typeof invalid | typeof unavailable | typeof timeout |
  {ok: false; issue: "server"; code: z.infer<typeof diagnostic>["code"]};
export type ExperienceResult<T> = {ok: true; data: T} | ExperienceFailure;

function summaryText(data: DiagnosticSummary): string | null {
  const text = JSON.stringify(data, null, 2);
  return /^[\x00-\x7f]*$/.test(text) && text.length <= 8 * 1024 ? text : null;
}

export function serializeSummary(value: unknown): string | null {
  const parsed = summary.safeParse(value);
  return parsed.success ? summaryText(parsed.data) : null;
}

function makeRoute<I extends z.ZodType, O extends z.ZodType>(name: string, input: I, data: O,
  accept?: (value: z.output<O>, request: z.output<I>) => boolean) {
  return {contract: {name, input: wire, output: wire}, input, data, accept};
}

const compatibilityRoute = makeRoute("compatibility.v1", z.strictObject({refresh: z.boolean().optional()}), compatibility);
const summaryRoute = makeRoute("diagnostics.summary.v1", empty, summary, value => summaryText(value) !== null);
const rollbackRoute = makeRoute("versions.rollback-preview.v1", empty, rollback);
const backupRoute = makeRoute("cleanup.backup-preview.v1", z.strictObject({id}), backup, (value, request) => value.id === request.id);

function useExperienceRoute<I extends z.ZodType, O extends z.ZodType>(route: ReturnType<typeof makeRoute<I, O>>) {
  const invoke = useRpc(route.contract);
  return useCallback(async (request: z.input<I>): Promise<ExperienceResult<z.output<O>>> => {
    const input = route.input.safeParse(request);
    if (!input.success) return invalid;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const budget = new Promise<symbol>(resolve => { timer = setTimeout(() => resolve(expired), 5000); });
      const raw = await Promise.race([invoke(input.data), budget]);
      if (raw === expired) return timeout;
      const result = envelope.safeParse(raw);
      if (!result.success) return invalid;
      const value = result.data;
      if (!value.ok) return {ok: false, issue: "server", code: value.error.code};
      const parsed = route.data.safeParse(value.data);
      if (!parsed.success || route.accept && !route.accept(parsed.data, input.data)) return invalid;
      return {ok: true, data: parsed.data};
    } catch { return unavailable; }
    finally { clearTimeout(timer); }
  }, [invoke, route]);
}

export const useCompatibility = () => useExperienceRoute(compatibilityRoute);
export const useDiagnosticSummary = () => useExperienceRoute(summaryRoute);
export const useRollbackPreview = () => useExperienceRoute(rollbackRoute);
export const useBackupPreview = () => useExperienceRoute(backupRoute);
