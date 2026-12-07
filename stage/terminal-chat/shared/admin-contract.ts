import {defineRpc} from "@getpaseo/plugin";
import {z} from "zod";

export const TESTED_PASEO_VERSIONS = ["0.16.2", "0.17.4", "0.18.0", "0.18.2", "0.19.1"] as const;
const reason = z.enum(["PASEO_UNTESTED", "CLAUDE_UNUSABLE", "SERVICE_DOWN", "SERVICE_STATUS_UNAVAILABLE", "PROVIDER_UNAVAILABLE"]);
type Reason = z.infer<typeof reason>;
export const overviewStatus = (reasons: readonly Reason[]) =>
  reasons.some(v => v !== "PASEO_UNTESTED") ? "unavailable" : reasons.length ? "attention" : "ok";

const version = z.string().max(128).regex(/^\d+\.\d+\.\d+(?:\.\d+)?(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/).nullable();
const timestamp = z.number().int().nonnegative();
const hostQualificationReply = z.strictObject({
  hostRejection: z.string(), version: version.optional(), qualifiedAt: timestamp.nullable().optional(),
});
const overviewDataSchema = z.strictObject({
  status: z.enum(["ok", "attention", "unavailable"]),
  reasons: z.array(reason),
  plugin: z.strictObject({commit: z.string().regex(/^[a-f0-9]{40}$/).nullable(), installedAt: timestamp.nullable()}),
  paseo: z.strictObject({version, tested: z.boolean()}),
  claude: z.strictObject({version, usable: z.boolean()}),
  service: z.strictObject({running: z.boolean().nullable(), since: timestamp.nullable()}),
  sessions: z.strictObject({running: timestamp.nullable()}),
  checkedAt: timestamp,
}).refine(data => data.status === overviewStatus(data.reasons));
export const overviewSchema = Object.assign(overviewDataSchema, {hostQualificationReply});
export type OverviewData = z.infer<typeof overviewSchema>;

export const candidateVersionSchema = z.union([
  z.strictObject({version: version.unwrap(), reason: z.null()}),
  z.strictObject({version: z.null(), reason: z.literal("VERSION_UNAVAILABLE")}),
]);
const diagnosticSchema = z.union([
  z.strictObject({code: z.literal("TYPE"), message: z.literal("Invalid input")}),
  z.strictObject({code: z.literal("PROBE_FAILED"), message: z.literal("Probe failed")}),
  z.strictObject({code: z.literal("unknown"), message: z.literal("Unknown error")}),
]);
export const candidateVersionRpc = defineRpc({
  name: "settings.runtime.candidate-version",
  input: z.strictObject({selected: z.string().min(1)}),
  output: z.union([candidateVersionSchema, diagnosticSchema]),
});
export const overviewRpc = defineRpc({
  name: "overview", input: z.strictObject({}), output: z.union([overviewSchema, diagnosticSchema]),
});
