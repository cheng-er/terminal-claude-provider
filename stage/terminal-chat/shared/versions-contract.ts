import {defineRpc} from "@getpaseo/plugin";
import {z} from "zod";

const reading = <T extends z.ZodType, const R extends string>(value: T, unavailable: R) => z.union([
  z.strictObject({value, reason: z.null()}),
  z.strictObject({value: z.null(), reason: z.literal(unavailable)}),
]);
const commitId = z.string().regex(/^[a-f0-9]{40}$/);
const moment = z.number().int().min(0).max(8640000000000000);
const diagnostic = z.union([
  z.strictObject({code: z.literal("TYPE"), message: z.literal("Invalid input")}),
  z.strictObject({code: z.literal("PROBE_FAILED"), message: z.literal("Probe failed")}),
  z.strictObject({code: z.literal("unknown"), message: z.literal("Unknown error")}),
]);

export const versionHistoryEntrySchema = z.strictObject({
  at: moment, action: z.enum(["update", "rollback"]),
  fromCommit: commitId.nullable(), toCommit: commitId.nullable(),
});
export const backupRecordSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), kind: z.literal("cleanup"),
  createdAt: moment, itemCount: z.number().int().nonnegative(),
  status: z.enum(["done", "partial"]), path: z.string().min(1).max(4096),
});
export const versionsSchema = z.strictObject({
  commit: reading(commitId, "COMMIT_UNAVAILABLE"),
  installedAt: reading(moment, "INSTALL_TIME_UNAVAILABLE"),
  rollback: reading(z.enum(["available", "switched"]), "ROLLBACK_UNDETERMINED"),
  latestChange: reading(z.enum(["installed", "updated"]), "CHANGE_RECORD_UNAVAILABLE"),
  backups: reading(z.array(backupRecordSchema).max(20), "BACKUP_RECORDS_UNAVAILABLE"),
  history: reading(z.array(versionHistoryEntrySchema).max(20), "HISTORY_UNAVAILABLE").optional(),
  hotUpgradeReady: z.boolean().optional(),
});
export type VersionsData = z.infer<typeof versionsSchema>;
export type VersionHistoryEntry = z.infer<typeof versionHistoryEntrySchema>;
export type BackupRecord = z.infer<typeof backupRecordSchema>;
export const versionsRpc = defineRpc({
  name: "versions", input: z.strictObject({}), output: z.union([versionsSchema, diagnostic]),
});
