import {defineRpc} from '@getpaseo/plugin';
import {z} from 'zod';
import {cleanupApplyErrorCodeSchema, cleanupBlockedReasonSchema} from './cleanup-contract.ts';

export const ExperienceCode = z.enum([
  'PASEO_UNTESTED', 'CLAUDE_UNUSABLE', 'SERVICE_DOWN', 'SERVICE_STATUS_UNAVAILABLE', 'PROVIDER_UNAVAILABLE',
  'VERSION_UNAVAILABLE', 'TRUSTED_ROOTS_UNAVAILABLE', 'TERMINAL_CHAT_RUNTIME_INVALID',
  'TERMINAL_CHAT_REGISTRY_MISSING', 'TERMINAL_CHAT_ARTIFACT_MISSING',
  'settings.storage.invalid', 'settings.read.failed', 'settings.ports.empty', 'settings.path.missing',
  'settings.active.unknown', 'settings.unapplied', 'settings.diagnostics.failed', 'settings.probe.failed',
  'MISSING_CAPABILITY', 'MISSING_STATUS_METHOD', 'WRONG_IDENTITY', 'UNKNOWN_ABI', 'no_server_info', 'host_unreachable',
  'REVIEWED_HOST_UNKNOWN', 'REVIEWED_HOST_BUILD_MISMATCH', 'REVIEWED_HOST_REGISTRY_INVALID', 'CLI_PIN_FILE_CHANGED',
  'COORDINATOR_HANDOFF_TIMEOUT', 'COORDINATOR_PROTOCOL_INCOMPATIBLE',
  'ARCHIVE_IN_PROGRESS', 'SESSIONS_UNAVAILABLE', 'NOT_FAILED', 'HAS_CHILD_SESSIONS', 'DIRECT_MCP_BRIDGE_CLOSE_FAILED',
  'DIRECT_MCP_EXIT_UNCONFIRMED', 'DIRECT_MCP_COORDINATOR_NOT_READY', 'NATIVE_RUN_SEND_UNRESOLVED', 'MCP_UPSTREAM_TIMEOUT',
  'MANAGED_STOP_IDENTITY_UNAVAILABLE', 'STEER_UNAVAILABLE', 'PromptNotSent',
  ...cleanupBlockedReasonSchema.options, ...cleanupApplyErrorCodeSchema.options,
  'COMMIT_UNAVAILABLE', 'INSTALL_TIME_UNAVAILABLE', 'ROLLBACK_UNDETERMINED', 'CHANGE_RECORD_UNAVAILABLE',
  'BACKUP_RECORDS_UNAVAILABLE', 'HISTORY_UNAVAILABLE', 'ROLLBACK_UNAVAILABLE', 'HOT_UPDATE_LOCKED',
  'HOT_UPDATE_LOCK_LOST', 'PLUGIN_BUSY', 'PASEO_UPDATE_FAILED', 'PASEO_UPDATE_UNCONFIRMED', 'HOT_UPDATE_INTERRUPTED',
  'TYPE', 'PROBE_FAILED', 'unknown', 'OTHER', 'CHECK_TIMEOUT', 'CATALOG_FALLBACK', 'SAMPLE_EXPIRED',
  'CURRENT_ALREADY_TARGET', 'HISTORY_TARGET_MISMATCH', 'BACKUP_UNAVAILABLE', 'BACKUP_RECORD_INVALID',
]);
export type ExperienceCode = z.infer<typeof ExperienceCode>;
export const experienceCode = (value: unknown): ExperienceCode => ExperienceCode.safeParse(value).data ?? 'OTHER';

const versionPattern = /^(\d{1,5}(?:\.\d{1,5}){2,3})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export function normalizeVersion(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 128) return null;
  const match = versionPattern.exec(value);
  if (!match || match[2]?.split('.').some(part => /^0\d+$/.test(part))) return null;
  const parts = match[1].split('.').map(Number);
  return parts.every(part => part <= 65535) ? parts.join('.') : null;
}

export const Version = z.string().refine(value => normalizeVersion(value) === value).nullable();
export const Commit = z.string().regex(/^[a-f0-9]{40}$/).nullable();
export const Instant = z.number().int().min(0).max(8640000000000000);
export const Count = z.number().int().min(0).max(1000000).nullable();
export const BackupId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const StaticField = z.enum(['claudePath', 'claudeMinVersion', 'paseoInstallRoot', 'hookPort', 'hiddenTerminal']);
export const CheckItem = z.strictObject({
  state: z.enum(['pass', 'degraded', 'blocked', 'unverified']),
  source: z.enum(['rpc', 'qualification', 'pe', 'settings', 'session', 'catalog', 'delivery', 'none']),
  checkedAt: Instant.nullable(),
  code: ExperienceCode.nullable(),
}).refine(item => item.source === 'none'
  ? item.state === 'unverified' && item.checkedAt === null
  : item.checkedAt !== null && (item.state !== 'pass' || item.code === null));
export type CheckItem = z.infer<typeof CheckItem>;

const PaseoEvidence = z.strictObject({
  runningVersion: Version, installedVersion: Version, displayTested: z.boolean().nullable(),
  deployment: z.enum(['approved', 'blocked', 'unverified']), deploymentCode: ExperienceCode.nullable(),
});
const Checks = z.strictObject({
  admin_rpc: CheckItem, runtime_host: CheckItem, claude_version: CheckItem, sessions_read: CheckItem,
  models: CheckItem, terminal_session: CheckItem, message_delivery: CheckItem,
});
export const CompatibilityData = z.strictObject({schemaVersion: z.literal(1), checkedAt: Instant, paseo: PaseoEvidence, checks: Checks});
export type CompatibilityData = z.infer<typeof CompatibilityData>;

const RollbackState = z.enum(['candidate', 'already_target', 'offline_only', 'unavailable', 'unknown']);
const CleanupOutcome = z.enum(['done', 'partial', 'unknown']);
const unique = (values: readonly string[]) => new Set(values).size === values.length;
export const DiagnosticSettings = z.strictObject({
  state: z.enum(['applied', 'unapplied', 'unknown']), idleCloseTerminal: z.boolean().nullable(),
  changedFields: z.array(StaticField).max(5).refine(unique),
});
export const DiagnosticSummary = z.strictObject({
  schemaVersion: z.literal(1), createdAt: Instant,
  plugin: z.strictObject({version: Version, commit: Commit}), paseo: PaseoEvidence,
  claude: z.strictObject({version: Version, usable: z.boolean().nullable()}),
  service: z.strictObject({state: z.enum(['running', 'stopped', 'unknown'])}),
  settings: DiagnosticSettings,
  counts: z.strictObject({sessionsRunning: Count, cleanupCleanable: Count, cleanupBlocked: Count}),
  recovery: z.strictObject({hotRollback: RollbackState, lastCleanup: CleanupOutcome}),
  checks: Checks, recentCodes: z.array(ExperienceCode).max(16).refine(unique),
}).refine(summary => new TextEncoder().encode(JSON.stringify(summary)).length <= 8192);

export const RollbackPreview = z.strictObject({
  schemaVersion: z.literal(1), checkedAt: Instant, currentCommit: Commit, targetCommit: Commit, state: RollbackState,
  source: z.enum(['hot_history', 'offline_transaction', 'none']), code: ExperienceCode.nullable(),
}).refine(v => v.state !== 'candidate' || (v.source === 'hot_history' && v.currentCommit !== null &&
  v.targetCommit !== null && v.currentCommit !== v.targetCommit));
export type RollbackPreview = z.infer<typeof RollbackPreview>;

export const CleanupBackupPreview = z.strictObject({
  schemaVersion: z.literal(1), id: BackupId, status: z.enum(['metadata_verified', 'unavailable', 'invalid']),
  completedAt: Instant.nullable(), outcome: CleanupOutcome, cleanedCount: Count, updateCount: Count, deleteCount: Count,
  code: ExperienceCode.nullable(),
});

const DiagnosticError = z.strictObject({ok: z.literal(false), error: z.union([
  z.strictObject({code: z.literal('TYPE'), message: z.literal('Invalid input')}),
  z.strictObject({code: z.literal('PROBE_FAILED'), message: z.literal('Probe failed')}),
  z.strictObject({code: z.literal('unknown'), message: z.literal('Unknown error')}),
])});
const result = <Data extends z.ZodType>(data: Data) => z.union([
  z.strictObject({ok: z.literal(true), data}), DiagnosticError,
]);
const empty = z.strictObject({});
export const compatibilityRpc = defineRpc({
  name: 'compatibility.v1', input: z.strictObject({refresh: z.boolean().optional()}), output: result(CompatibilityData),
});
export const diagnosticSummaryRpc = defineRpc({name: 'diagnostics.summary.v1', input: empty, output: result(DiagnosticSummary)});
export const rollbackPreviewRpc = defineRpc({name: 'versions.rollback-preview.v1', input: empty, output: result(RollbackPreview)});
export const cleanupBackupPreviewRpc = defineRpc({
  name: 'cleanup.backup-preview.v1', input: z.strictObject({id: BackupId}), output: result(CleanupBackupPreview),
});
