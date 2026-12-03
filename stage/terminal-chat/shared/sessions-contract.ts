import {defineRpc} from "@getpaseo/plugin";
import {z} from "zod";

const diagnosticSchema = z.union([
  z.strictObject({code: z.literal("TYPE"), message: z.literal("Invalid input")}),
  z.strictObject({code: z.literal("PROBE_FAILED"), message: z.literal("Probe failed")}),
  z.strictObject({code: z.literal("unknown"), message: z.literal("Unknown error")}),
]);
const timestamp = z.number().int().nonnegative();
export const SESSION_FAILURE_HINTS = [
  "终端没能启动，归档后可以重新开始。",
  "原会话已经不在了，留下的记录可以去清理。",
] as const;

const itemSchema = z.strictObject({
  id: z.string(), title: z.string().nullable(), cwd: z.string().nullable(),
  state: z.enum(["running", "failed", "leftover"]), startedAt: timestamp.nullable(),
  agentRef: z.strictObject({agentId: z.string()}).nullable(),
  lastActivityAt: timestamp.nullable().optional(),
  terminalVisible: z.boolean().nullable().optional(),
  failureHint: z.enum(SESSION_FAILURE_HINTS).nullable().optional(),
});
export type SessionItem = z.infer<typeof itemSchema>;
export const sessionsListSchema = z.strictObject({items: z.array(itemSchema), checkedAt: timestamp});
export const sessionsListRpc = defineRpc({
  name: "sessions.list", input: z.strictObject({}), output: z.union([sessionsListSchema, diagnosticSchema]),
});
export const sessionsArchiveSchema = {
  input: z.strictObject({id: z.string()}),
  output: z.union([z.strictObject({ok: z.literal(true)}), z.strictObject({ok: z.literal(false), code: z.string()})]),
};
export const sessionsArchiveRpc = defineRpc({
  name: "sessions.archive", input: sessionsArchiveSchema.input, output: z.union([sessionsArchiveSchema.output, diagnosticSchema]),
});
export const sessionsArchiveBlockersSchema = z.strictObject({blockedIds: z.array(z.string())});
export const sessionsArchiveBlockersRpc = defineRpc({
  name: "sessions.archive-blockers",
  input: z.strictObject({ids: z.array(z.string())}),
  output: z.union([sessionsArchiveBlockersSchema, diagnosticSchema]),
});
