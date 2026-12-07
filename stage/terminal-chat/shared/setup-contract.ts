import {defineRpc} from '@getpaseo/plugin';
import {z} from 'zod';

export const SetupIssueCode = z.enum([
  'UNSUPPORTED_PLATFORM', 'ALREADY_INITIALIZED', 'CLAUDE_NOT_FOUND', 'CLAUDE_PATH_INVALID', 'PASEO_ROOT_NOT_FOUND',
  'PASEO_CLI_NOT_FOUND', 'DATA_DIR_UNAVAILABLE', 'DAEMON_URL_INVALID', 'HOOK_PORT_UNAVAILABLE', 'WRITE_FAILED',
]);
export type SetupIssueCode = z.infer<typeof SetupIssueCode>;
export const SetupRuntimeSource = z.enum(['paseo-plugin-data', 'local-app-data', 'legacy', 'none']);
export type SetupRuntimeSource = z.infer<typeof SetupRuntimeSource>;
const port = z.number().int().min(1024).max(65535);
const inputPath = z.string().trim().min(1).max(1024);
export const SetupPreviewDataSchema = z.strictObject({
  schemaVersion: z.literal(1), platformSupported: z.boolean(), initialized: z.boolean(), source: SetupRuntimeSource,
  dataDir: z.string().nullable(), detectedClaudePath: z.string().nullable(), detectedClaudeVersion: z.string().nullable(),
  claudeCandidates: z.array(z.string()).max(8), detectedPaseoRoot: z.string().nullable(), detectedDaemonUrl: z.string(),
  suggestedHookPort: port, modifiesClaudeSettings: z.literal(false), issues: z.array(SetupIssueCode),
});
export const SetupInitializeInputSchema = z.strictObject({
  claudePath: inputPath.optional(), paseoInstallRoot: inputPath.optional(), hookPort: port.optional(),
});
export const SetupInitializeDataSchema = z.strictObject({
  schemaVersion: z.literal(1), initialized: z.literal(true), alreadyInitialized: z.boolean(), dataDir: z.string(),
  runtimeFile: z.string(), claudePath: z.string().nullable(), claudeVersion: z.string().nullable(), paseoInstallRoot: z.string().nullable(),
  daemonUrl: z.string().nullable(), hookPort: port.nullable(), modifiesClaudeSettings: z.literal(false),
}).refine(d => d.alreadyInitialized || (d.claudePath !== null && d.paseoInstallRoot !== null && d.daemonUrl !== null && d.hookPort !== null));
export const SetupErrorCode = z.enum([...SetupIssueCode.options, 'TYPE', 'PROBE_FAILED', 'unknown']);
export type SetupErrorCode = z.infer<typeof SetupErrorCode>;
export const SetupErrorSchema = z.strictObject({
  ok: z.literal(false), error: z.strictObject({code: SetupErrorCode, message: z.string()}),
});
export const SetupPreviewResultSchema = z.union([
  z.strictObject({ok: z.literal(true), data: SetupPreviewDataSchema}), SetupErrorSchema,
]);
export const SetupInitializeResultSchema = z.union([
  z.strictObject({ok: z.literal(true), data: SetupInitializeDataSchema}), SetupErrorSchema,
]);
export type SetupPreviewData = z.infer<typeof SetupPreviewDataSchema>;
export type SetupInitializeInput = z.infer<typeof SetupInitializeInputSchema>;
export type SetupInitializeData = z.infer<typeof SetupInitializeDataSchema>;
export type SetupPreviewResult = z.infer<typeof SetupPreviewResultSchema>;
export type SetupInitializeResult = z.infer<typeof SetupInitializeResultSchema>;
export const setupPreviewRpc = defineRpc({
  name: 'setup.preview.v1', input: z.strictObject({}), output: SetupPreviewResultSchema,
});
export const setupInitializeRpc = defineRpc({
  name: 'setup.initialize.v1', input: SetupInitializeInputSchema, output: SetupInitializeResultSchema,
});
