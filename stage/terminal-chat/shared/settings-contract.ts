import { defineRpc, defineSettings, settingsRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const RUNTIME_SETTINGS_ID = "runtime";
export const RUNTIME_SETTINGS_VERSION = 1;
export const RUNTIME_STATIC_SETTING_FIELDS = [
  "claudePath", "claudeMinVersion", "paseoInstallRoot", "hookPort", "hiddenTerminal",
] as const;
export const RUNTIME_SETTING_FIELDS = [...RUNTIME_STATIC_SETTING_FIELDS, "idleCloseTerminal"] as const;

export type RuntimeSettingField = (typeof RUNTIME_SETTING_FIELDS)[number];
export type SettingsFormField = RuntimeSettingField | "settings";

export const RUNTIME_SETTING_LABELS: Record<RuntimeSettingField, string> = {
  claudePath: "Claude 程序位置",
  claudeMinVersion: "最低 Claude 版本",
  paseoInstallRoot: "Paseo 安装位置",
  hookPort: "内部通信端口",
  hiddenTerminal: "在后台隐藏终端窗口",
  idleCloseTerminal: "空闲 1 小时后自动关闭后台终端",
};

export const EMPTY_RUNTIME_SETTINGS = {
  claudePath: null, claudeMinVersion: null, paseoInstallRoot: null,
  hookPort: null, nativeMcpHttpsPort: null, hiddenTerminal: null, idleCloseTerminal: null,
} as const;

const CONTROL_CHARACTERS = /\p{Cc}/u;
export function isWindowsAbsolutePath(value: string): boolean {
  if (!value || CONTROL_CHARACTERS.test(value)) return false;
  const normalized = value.replace(/\//g, "\\");
  if (normalized.startsWith("\\\\?\\") || normalized.startsWith("\\\\.\\")) return false;
  return /^[A-Za-z]:\\/.test(normalized) || /^\\\\[^\\]+\\[^\\]+/.test(normalized);
}

export function stripExtendedPrefix(value: string): string {
  const slash = value.replace(/\//g, "\\");
  if (/^\\\\\?\\UNC\\/i.test(slash)) return "\\\\" + slash.slice(8);
  if (/^\\\\\?\\[A-Za-z]:\\/.test(slash)) return slash.slice(4);
  return value;
}

export function isQualifiedWindowsPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || CONTROL_CHARACTERS.test(value)) return false;
  const stripped = stripExtendedPrefix(value);
  return !stripped.startsWith("\\\\?\\") && !stripped.startsWith("\\\\.\\") && isWindowsAbsolutePath(stripped);
}

const str = z.string().min(1);
const nullStr = str.nullable().default(null);
const nullBool = z.boolean().nullable().default(null);
const fieldEnum = z.enum(RUNTIME_SETTING_FIELDS);
const formFieldEnum = z.enum([...RUNTIME_SETTING_FIELDS, "settings"]);
const LoopbackPortSchema = z.number().int().min(1).max(65535);
const SettingsPathSchema = z.string().max(4096)
  .refine(value => !CONTROL_CHARACTERS.test(value), "路径不能包含 NUL 或控制字符")
  .transform(value => value.trim())
  .refine(value => value.length > 0, "路径不能为空")
  .refine(isWindowsAbsolutePath, "必须是绝对路径，且不能包含 NUL、控制字符或设备路径前缀");
const ClaudeVersionSchema = z.string().trim()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);

export const RuntimeSettingsSchema = z.strictObject({
  claudePath: SettingsPathSchema.nullable().default(null),
  claudeMinVersion: ClaudeVersionSchema.nullable().default(null),
  paseoInstallRoot: SettingsPathSchema.nullable().default(null),
  hookPort: LoopbackPortSchema.nullable().default(null),
  nativeMcpHttpsPort: LoopbackPortSchema.nullable().default(null),
  hiddenTerminal: nullBool,
  idleCloseTerminal: nullBool,
});
export type RuntimeSettings = z.infer<typeof RuntimeSettingsSchema>;
export type RuntimeSettingsInput = z.input<typeof RuntimeSettingsSchema>;

export const SettingsFormIssueSchema = z.strictObject({ field: formFieldEnum, message: str });
export type SettingsFormIssue = z.infer<typeof SettingsFormIssueSchema>;

export const RUNTIME_UNAPPLIED_REASON = "需要通过部署工具重新应用。";
const DIAGNOSTICS_META = {
  "settings.storage.invalid": ["error", "保存的设置读不出来了，请点「恢复默认」后重新填写。"],
  "settings.read.failed": ["error", "暂时读不到保存的设置，请点「刷新」重试。"],
  "settings.ports.empty": ["warning", "端口号不对，请填 1 到 65535 之间的数字，或者留空让它自动分配。"],
  "settings.path.missing": ["warning", "这个位置上找不到文件，请确认后重新保存，或点「自动查找」。"],
  "settings.active.unknown": ["warning", "暂时看不出设置有没有生效，请稍后点「刷新」。"],
  "settings.unapplied": ["info", RUNTIME_UNAPPLIED_REASON],
  "settings.diagnostics.failed": ["error", "暂时读不到设置状态，请稍后点「刷新」。"],
  "settings.probe.failed": ["warning", "自动查找失败，请手动填写。"],
} as const;

export type RuntimeDiagnosticCode = keyof typeof DIAGNOSTICS_META;
type DiagnosticSeverity = "info" | "warning" | "error";
const DIAGNOSTIC_CODES = Object.keys(DIAGNOSTICS_META) as [RuntimeDiagnosticCode, ...RuntimeDiagnosticCode[]];

export const RUNTIME_DIAGNOSTIC_HINTS = Object.fromEntries(
  DIAGNOSTIC_CODES.map(code => [code, DIAGNOSTICS_META[code][1]]),
) as { readonly [K in RuntimeDiagnosticCode]: (typeof DIAGNOSTICS_META)[K][1] };

export const RUNTIME_DIAGNOSTIC_SEVERITY = Object.fromEntries(
  DIAGNOSTIC_CODES.map(code => [code, DIAGNOSTICS_META[code][0]]),
) as Record<RuntimeDiagnosticCode, DiagnosticSeverity>;

export const RuntimeDiagnosticCodeSchema = z.enum(DIAGNOSTIC_CODES);
export const RuntimeDiagnosticSchema = z.strictObject({
  code: RuntimeDiagnosticCodeSchema,
  field: formFieldEnum.nullable().default(null),
  hint: str,
}).refine(value => value.hint === RUNTIME_DIAGNOSTIC_HINTS[value.code], {
  path: ["hint"],
  message: "诊断提示必须来自固定错误码表",
});
export type RuntimeDiagnostic = z.infer<typeof RuntimeDiagnosticSchema>;

export function runtimeDiagnostic(code: RuntimeDiagnosticCode, field: SettingsFormField | null = null): RuntimeDiagnostic {
  return { code, field, hint: RUNTIME_DIAGNOSTIC_HINTS[code] };
}

export const ProbeCandidateSchema = z.strictObject({
  field: z.enum(["claudePath", "paseoInstallRoot"]),
  value: str,
  source: z.enum(["path", "env", "default", "registered"]),
  exists: nullBool,
  note: nullStr,
});
export type ProbeCandidate = z.infer<typeof ProbeCandidateSchema>;

export const ActiveRuntimeSettingsSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("applied"), revision: str, values: RuntimeSettingsSchema, appliedAt: nullStr }),
  z.strictObject({ status: z.literal("unapplied"), revision: nullStr, reason: str, changedFields: z.array(fieldEnum).default([]) }),
  z.strictObject({ status: z.literal("unknown"), revision: nullStr, reason: str }),
]);
export type ActiveRuntimeSettings = z.input<typeof ActiveRuntimeSettingsSchema>;

export const RuntimeActiveSummarySchema = z.strictObject({
  status: z.enum(["applied", "unapplied", "unknown"]),
  revision: nullStr,
  appliedAt: nullStr,
  reason: nullStr,
  changedFields: z.array(fieldEnum).default([]),
  hiddenTerminal: nullBool,
});
export type RuntimeActiveSummary = z.infer<typeof RuntimeActiveSummarySchema>;

export const RuntimeDiagnosticsSchema = z.strictObject({
  expectedRevision: str,
  pending: z.strictObject({
    status: z.enum(["ready", "invalid", "missing"]),
    error: RuntimeDiagnosticCodeSchema.nullable(),
    issues: z.array(SettingsFormIssueSchema),
  }),
  active: RuntimeActiveSummarySchema,
  diagnostics: z.array(RuntimeDiagnosticSchema),
  generatedAt: str,
});
export type RuntimeDiagnostics = z.infer<typeof RuntimeDiagnosticsSchema>;

export const RuntimeCandidatesStatusSchema = z.enum(["ok", "none", "probe_failed"]);
export type RuntimeCandidatesStatus = z.infer<typeof RuntimeCandidatesStatusSchema>;
export const RuntimeCandidatesSchema = z.strictObject({
  status: RuntimeCandidatesStatusSchema,
  candidates: z.array(ProbeCandidateSchema),
  generatedAt: str,
});
export type RuntimeCandidates = z.infer<typeof RuntimeCandidatesSchema>;

export function candidateStatusMessage(status: RuntimeCandidatesStatus): string | null {
  if (status === "probe_failed") return RUNTIME_DIAGNOSTIC_HINTS["settings.probe.failed"];
  return status === "none" ? "没有找到 Claude，请手动填写。" : null;
}

export const runtimeSettingsDefinition = defineSettings({
  id: RUNTIME_SETTINGS_ID, scope: "host", version: RUNTIME_SETTINGS_VERSION, schema: RuntimeSettingsSchema,
});
export const runtimeSettingsRpc = settingsRpc(RUNTIME_SETTINGS_ID);
export const runtimeDiagnosticsRpc = defineRpc({
  name: `settings.${RUNTIME_SETTINGS_ID}.diagnostics`, input: z.object({}), output: RuntimeDiagnosticsSchema,
});
export const runtimeCandidatesRpc = defineRpc({
  name: `settings.${RUNTIME_SETTINGS_ID}.candidates`, input: z.object({}), output: RuntimeCandidatesSchema,
});

export type SettingsWriteResult =
  | { status: "saved"; revision: string; values: unknown }
  | { status: "conflict"; error: string }
  | { status: "invalid"; error: string };
export type SettingsWriteRpc = (input: { revision: string; values: unknown }) => Promise<SettingsWriteResult>;
export type SettingsResetRpc = (input: { revision: string }) => Promise<SettingsWriteResult>;
export type SettingsParseResult = { ok: true; values: RuntimeSettings } | { ok: false; issues: SettingsFormIssue[] };

const ISSUE_MESSAGES: Record<SettingsFormField, string> = {
  claudePath: "请填写完整的位置，例如 C:\Program Files\…",
  paseoInstallRoot: "请填写完整的位置，例如 C:\Program Files\…",
  claudeMinVersion: "版本号的格式像 2.1.0 这样。",
  hookPort: "端口号要填 1 到 65535 之间的整数。",
  hiddenTerminal: "请选择开或关。",
  idleCloseTerminal: "请选择开或关。",
  settings: "设置值无效。",
};

export function safeParseRuntimeSettings(values: unknown): SettingsParseResult {
  const parsed = RuntimeSettingsSchema.safeParse(values ?? {});
  if (parsed.success) return { ok: true, values: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map(issue => {
      const first = issue.path[0];
      const field: SettingsFormField = RUNTIME_SETTING_FIELDS.includes(first as RuntimeSettingField)
        ? (first as RuntimeSettingField) : "settings";
      return { field, message: ISSUE_MESSAGES[field] };
    }),
  };
}

export function withRuntimeDefaults(values: RuntimeSettingsInput | null | undefined): RuntimeSettings {
  const parsed = RuntimeSettingsSchema.safeParse(values ?? {});
  if (parsed.success) return parsed.data;
  const out: Record<string, unknown> = { ...EMPTY_RUNTIME_SETTINGS };
  if (values) {
    for (const key of Object.keys(EMPTY_RUNTIME_SETTINGS) as Array<keyof RuntimeSettings>) {
      out[key] = values[key] ?? null;
    }
  }
  return out as RuntimeSettings;
}

export type SettingsRowState = "unchanged" | "pending" | "active-only";
export type SettingsRow = {
  field: RuntimeSettingField; label: string; pending: string; active: string; changed: boolean; state: SettingsRowState;
};

export function displaySettingValue(
  field: RuntimeSettingField,
  value: RuntimeSettings[RuntimeSettingField] | undefined,
): string {
  if (value === null || value === undefined) return "未设置";
  if (field === "hiddenTerminal") return value ? "隐藏" : "显示";
  if (field === "idleCloseTerminal") return value ? "开启" : "关闭";
  return String(value);
}

export function buildSettingsRows(pending: RuntimeSettings | null, active: RuntimeSettings | null): SettingsRow[] {
  return RUNTIME_SETTING_FIELDS.map(field => {
    const pendingValue = pending ? pending[field] : null;
    const activeValue = active ? active[field] : null;
    const changed = JSON.stringify(pendingValue) !== JSON.stringify(activeValue);
    const state: SettingsRowState = pendingValue === null && activeValue !== null
      ? "active-only" : changed ? "pending" : "unchanged";
    return {
      field, label: RUNTIME_SETTING_LABELS[field],
      pending: displaySettingValue(field, pendingValue),
      active: displaySettingValue(field, activeValue),
      changed, state,
    };
  });
}

const SAVE_FAILED = "保存没成功，请点「刷新」后再试一次。";
export const staleRevisionNotice = (): string =>
  "设置刚在别处改过了，请点「刷新」后再改，这次的修改不会覆盖它。";

export type SettingsSaveOutcome =
  | { kind: "saved"; revision: string; values: RuntimeSettings; message: string }
  | { kind: "conflict"; message: string; requiresReload: true }
  | { kind: "invalid"; message: string; issues: SettingsFormIssue[] };

export function describeSaveResult(
  result: SettingsWriteResult,
  message = "已保存到宿主配置。" + RUNTIME_UNAPPLIED_REASON,
): SettingsSaveOutcome {
  if (result.status === "saved") {
    const parsed = safeParseRuntimeSettings(result.values);
    return parsed.ok
      ? { kind: "saved", revision: result.revision, values: parsed.values, message }
      : { kind: "invalid", message: "保存结果读不懂，请点「刷新」看看现在的设置。", issues: parsed.issues };
  }
  if (result.status === "conflict") return { kind: "conflict", message: staleRevisionNotice(), requiresReload: true };
  return { kind: "invalid", message: SAVE_FAILED, issues: [] };
}

async function runSettingsWrite(op: () => Promise<SettingsWriteResult>, message?: string): Promise<SettingsSaveOutcome> {
  try { return describeSaveResult(await op(), message); }
  catch { return { kind: "invalid", message: SAVE_FAILED, issues: [] }; }
}

export async function saveRuntimeSettings(
  rpc: { write: SettingsWriteRpc }, draft: unknown, revision: string,
): Promise<SettingsSaveOutcome> {
  const parsed = safeParseRuntimeSettings(draft);
  if (!parsed.ok) return { kind: "invalid", message: "有几项填得不对，请先改好。", issues: parsed.issues };
  return runSettingsWrite(() => rpc.write({ revision, values: parsed.values }));
}

export function resetRuntimeSettings(rpc: { reset: SettingsResetRpc }, revision: string): Promise<SettingsSaveOutcome> {
  return runSettingsWrite(
    () => rpc.reset({ revision }),
    "已清空宿主保存的自定义设置（当前仍沿用运行配置）。",
  );
}
