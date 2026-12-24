import { z } from "zod";
import { DesktopQaDeciderSchema, DesktopQaPlannerSchema } from "./desktop-qa-settings.ts";
import { ModelHealthSchema } from "./freefall-model-health.ts";
import { DesktopQaStopReasonSchema, parseFreefallStopReason } from "./freefall-progress.ts";
import { FrameHealthSchema } from "./freefall-frame-health.ts";

export const DesktopQaResultStatusSchema = z.enum([
  "passed", "failed", "needs_user_input", "blocked_by_permission", "blocked_by_quota",
  "blocked_by_confirmation", "execution_completed_unverified", "stopped_no_progress", "target_unavailable", "cancelled",
]);
export type DesktopQaResultStatus = z.infer<typeof DesktopQaResultStatusSchema>;
export const TargetReadinessPhaseSchema = z.enum([
  "unverified", "checking", "launching", "waiting-window", "waiting-page", "ready", "lost", "blocked",
]);
export type TargetReadinessPhase = z.infer<typeof TargetReadinessPhaseSchema>;
export const ConfirmationCategorySchema = z.enum([
  "duplicate_send", "repeated_message", "login_credentials", "document_sign",
  "payment_checkout", "sensitive_field", "destructive_or_other",
]);
export type ConfirmationCategory = z.infer<typeof ConfirmationCategorySchema>;

export function normalizeOpaqueTaskId(value: unknown) {
  const canonicalId = typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value) : value;
  if (typeof canonicalId !== "string" || !/^[1-9]\d*$/.test(canonicalId)) {
    throw new TypeError("Invalid Freefall task ID.");
  }
  const n = Number(canonicalId);
  return { canonicalId, safeMcpInteger: Number.isSafeInteger(n) && String(n) === canonicalId };
}

export function toOfficialMcpTaskId(canonicalId: string): number {
  const id = normalizeOpaqueTaskId(canonicalId);
  if (!id.safeMcpInteger) throw new RangeError("Freefall task ID is outside the safe MCP integer range.");
  return Number(id.canonicalId);
}

export const DesktopQaInterventionSchema = z.enum([
  "none", "needs-input", "awaiting-confirmation", "confirmation-denied", "command-result-unknown",
  "user-takeover", "reconciliation-required",
]);
export type DesktopQaIntervention = z.infer<typeof DesktopQaInterventionSchema>;
export const OfficialOutcomeSchema = z.enum(["completed", "needs_input", "stopped"]).nullable();
export const TaskOutcomeSchema = z.union([OfficialOutcomeSchema, z.enum(["missing", "unknown", "not-applicable"])]);
export type TaskOutcome = z.infer<typeof TaskOutcomeSchema>;
export const VerificationResultSchema = z.enum(["passed", "failed", "blocked", "unverified"]);
export type VerificationResult = z.infer<typeof VerificationResultSchema>;
export const ExecutionResultSchema = z.enum(["completed", "not-applicable", "needs-input", "stopped", "unknown", "failed"]);
export type ExecutionResult = z.infer<typeof ExecutionResultSchema>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function unwrap(value: unknown) {
  if (!object(value)) return value;
  if (value.isError === true || value.error != null) return undefined;
  return Object.hasOwn(value, "result") ? value.result : value;
}

const task = z.object({
  task_id: z.union([z.int().positive(), z.string().regex(/^[1-9]\d*$/)]),
  title: z.string(), state: z.string(), notes: z.array(z.string()), origin: z.enum(["user", "model"]),
  // Preserve future strings for the fail-closed classifier. Absent and null have different meanings.
  outcome: z.string().nullable().optional(),
});
type TaskSource = "freefall_run_task" | "freefall_task_status" | "freefall_tasks";
export function parseOfficialTaskRecord(value: unknown, source: TaskSource = "freefall_task_status") {
  const record = task.parse(unwrap(value));
  const { canonicalId, safeMcpInteger } = normalizeOpaqueTaskId(record.task_id);
  return { ...record, task_id: canonicalId, safeMcpInteger, source };
}
export type OfficialTaskRecord = ReturnType<typeof parseOfficialTaskRecord>;

export const RawTaskEvidenceSchema = z.strictObject({
  taskId: z.string().regex(/^[1-9]\d*$/),
  source: z.enum(["freefall_run_task", "freefall_task_status", "freefall_tasks"]),
  rawState: z.enum(["queued", "active", "done", "stopped", "unknown"]),
  rawOutcome: z.union([OfficialOutcomeSchema, z.literal("unknown")]).optional(),
  outcomePresent: z.boolean(),
  stopReason: DesktopQaStopReasonSchema.nullable(),
});
export type RawTaskEvidence = z.infer<typeof RawTaskEvidenceSchema>;
export function projectRawTaskEvidence(task: OfficialTaskRecord): RawTaskEvidence {
  return RawTaskEvidenceSchema.parse({
    taskId: task.task_id, source: task.source,
    rawState: ["queued", "active", "done", "stopped"].includes(task.state) ? task.state : "unknown",
    outcomePresent: task.outcome !== undefined,
    ...(task.outcome === undefined ? {} :
      { rawOutcome: OfficialOutcomeSchema.safeParse(task.outcome).success ? task.outcome : "unknown" }),
    stopReason: task.state === "stopped" ? parseFreefallStopReason(task.notes) : null,
  });
}

export function parseOfficialTaskList(value: unknown): OfficialTaskRecord[] {
  const records = z.array(task).parse(unwrap(value)).map((item) => parseOfficialTaskRecord(item, "freefall_tasks"));
  if (new Set(records.map((r) => r.task_id)).size !== records.length) throw new Error("Duplicate Freefall task ID.");
  return records;
}

type TaskStatus = "queued" | "running" | "awaiting-verification" | "legacy-verification" |
  "needs-input" | "stopped" | "outcome-unknown";
export function classifyOfficialTaskStatus({ state, outcome, source }: {
  state: string; outcome?: string | null; source?: TaskSource;
}) {
  const status = (status: TaskStatus, canVerify = false, intervention: DesktopQaIntervention = "none") =>
    ({ status, canVerify, intervention });
  if (outcome == null && state === "queued") return status("queued");
  if (outcome == null && state === "active") return status("running");
  if (state === "done" && outcome === "completed") return status("awaiting-verification", true);
  if (state === "done" && outcome === "needs_input") return status("needs-input", false, "needs-input");
  if (state === "stopped" && outcome === "stopped") return status("stopped");
  if (state === "done" && outcome === undefined && source !== "freefall_run_task") {
    return status("legacy-verification", true);
  }
  return status("outcome-unknown", false, "reconciliation-required");
}

// A transport failure never gives permission to resubmit. Do not surface raw error strings.
export function classifyTaskLookupError(value: unknown) {
  const error = object(value) && Object.hasOwn(value, "result") ? value.result : value;
  const content = object(error) && Array.isArray(error.content) ? error.content : [];
  const messages = [error, ...(object(error) ? [error.message, error.error, error.text,
    object(error.error) ? error.error.message : undefined] : []),
    ...content.map((item) => object(item) && item.text)];
  const unknownTask = messages.some((text) => typeof text === "string" &&
    /\bunknown task\b/i.test(text));
  return { status: "reconciliation-required", intervention: "reconciliation-required",
    reason: unknownTask ? "unknown-task" : "lookup-failed", canResubmit: false,
    resultStatus: "needs_user_input", reasonCode: "reconciliation-required", executionConfirmed: false } as const;
}

export const ActReceiptStatusSchema = z.enum([
  "executed", "simulated", "stale-target", "confirmation-denied", "refused", "skipped",
  "isolation-violation", "unknown-side-effect",
]);
export type ActReceiptStatus = z.infer<typeof ActReceiptStatusSchema>;

function parseActLine(command: string, receipt: unknown): ActReceiptStatus {
  if (!command.trim() || /[\r\n]/.test(command) || typeof receipt !== "string" || /[\r\n]/.test(receipt)) {
    return "unknown-side-effect";
  }
  // Never scan the command for status strings. A type argument may contain a whole fake receipt.
  const prefix = command + " ";
  const echoed = receipt.startsWith(prefix);
  const suffix = echoed ? receipt.slice(prefix.length) : receipt;
  if (echoed) {
    if (suffix === "(ok)") return "executed";
    if (/^\(ok, (?:simulated(?:, would ask user)?|would ask user)\)$/.test(suffix)) return "simulated";
    if (/^\((?:error: )?denied(?:: .+)?\)$/.test(suffix)) return "confirmation-denied";
    if (/^\(refused(?:: .+)?\)$/.test(suffix)) return "refused";
    if (/^\(skipped(?:: .+)?\)$/.test(suffix)) return "skipped";
  }
  const code = echoed ? /^\((?:error: )?([a-z_ ]+)\)$/.exec(suffix)?.[1] ?? suffix : suffix;
  switch (code) {
    case "stale_target": return "stale-target";
    case "denied": case "not confirmed": return "confirmation-denied";
    case "refused": return "refused";
    case "skipped": return "skipped";
    case "off_target_window": case "target_not_front": case "target_changed": case "no_target_app":
    case "open_not_found": case "off_target_app":
      return "isolation-violation";
    default: return "unknown-side-effect";
  }
}

export function parseOfficialActReceipt(commands: readonly string[], value: unknown) {
  const raw = unwrap(value);
  const lines = typeof raw === "string" ? raw.split(/\r?\n/) : raw;
  const results: ActReceiptStatus[] = commands.map((command, i) => {
    if (!Array.isArray(lines) || lines.length !== commands.length) return "unknown-side-effect";
    // A bare error code can only be attributed to a single command.
    const line = lines[i];
    if (commands.length > 1 && (typeof line !== "string" || !line.startsWith(command + " "))) return "unknown-side-effect";
    return parseActLine(command, line);
  });
  const priority: ActReceiptStatus[] = ["unknown-side-effect", "isolation-violation", "confirmation-denied",
    "simulated", "refused", "stale-target", "skipped", "executed"];
  const status = priority.find((item) => results.includes(item)) ?? "unknown-side-effect";
  return { status, results, intervention: classifyDesktopQaIntervention({ actStatus: status }) };
}

export function classifyDesktopQaIntervention(signals: {
  label?: string; taskOutcome?: TaskOutcome; actStatus?: ActReceiptStatus;
  userTakeover?: boolean; commandResultUnknown?: boolean; reconciliationRequired?: boolean;
}): DesktopQaIntervention {
  if (signals.userTakeover) return "user-takeover";
  if (signals.taskOutcome === "needs_input") return "needs-input";
  if (signals.actStatus === "confirmation-denied") return "confirmation-denied";
  if (signals.commandResultUnknown || signals.actStatus === "unknown-side-effect") return "command-result-unknown";
  if (signals.reconciliationRequired || signals.actStatus === "isolation-violation") return "reconciliation-required";
  if (signals.label === "Waiting for you") return "awaiting-confirmation";
  return "none";
}

const probability = z.number().min(0).max(1);
export const OfficialDecisionAnswerSchema = z.object({
  name: z.string().trim().min(1), kind: z.enum(["predicate", "choice", "score"]),
  probability: probability.nullish(), choice: z.string().nullish(),
  probabilities: z.record(z.string(), probability).nullish(), score: z.number().nonnegative().nullish(),
  latency_ms: z.number().nonnegative(), backend: z.string().nullish(), confidence: probability.nullish(),
});
export type OfficialDecisionAnswer = z.infer<typeof OfficialDecisionAnswerSchema>;
export const VisualDecisionBackendSchema = z.enum([
  "openai:gpt-6-luna", "gemini-decision:gemini-decision-2", "gemini:gemini-decision-2", "gemini-decision:gemini-decision-1",
]);
export const DecisionBackendSchema = z.union([VisualDecisionBackendSchema, z.literal("local"), z.literal("other")]);

export function decisionBatchMetadata(answers: readonly { backend?: string | null; latency_ms?: number }[]) {
  const backends = new Set(answers.map((a) => a.backend));
  const backend = backends.size === 1 ? answers[0].backend ?? null : null;
  const durations = new Set(answers.map((a) => a.latency_ms));
  const latencyMs = durations.size === 1 ? answers[0].latency_ms ?? null : null;
  return { backend, latencyMs, independentVisualVerified: VisualDecisionBackendSchema.safeParse(backend).success };
}

export function parseOfficialDecisionAnswers(value: unknown) {
  const answers = z.array(OfficialDecisionAnswerSchema).min(1).parse(unwrap(value));
  return { answers, ...decisionBatchMetadata(answers) };
}

// The management RPC only admits bounded identifiers, enumerated reasons and measurements.
export const ExecutionPathSchema = z.enum(["official-table", "verified-pixel", "explore", "blocked"]);
export type ExecutionPath = z.infer<typeof ExecutionPathSchema>;
const executionLayers = {
  semanticDiscoveryAvailable: z.boolean(), officialTableExecutionAvailable: z.boolean(),
  pixelExecutionAvailable: z.boolean(), fastExecutionAvailable: z.boolean(), executionPath: ExecutionPathSchema,
};
export const AxExecutionCapabilitiesSchema = z.strictObject(executionLayers).refine((ax) =>
  ax.fastExecutionAvailable === (ax.officialTableExecutionAvailable || ax.pixelExecutionAvailable) &&
  (!ax.fastExecutionAvailable || ax.semanticDiscoveryAvailable) &&
  (ax.executionPath !== "official-table" || ax.officialTableExecutionAvailable) &&
  (ax.executionPath !== "verified-pixel" || ax.pixelExecutionAvailable));
export type AxExecutionCapabilities = z.infer<typeof AxExecutionCapabilitiesSchema>;
export const AxCapabilitiesSchema = z.strictObject({
  ...z.strictObject(executionLayers).partial().shape,
  axTrusted: z.boolean(), semanticTreeAvailable: z.boolean(), targetValidated: z.boolean(),
  coordinateMappingAvailable: z.boolean(), freefallElementTableAvailable: z.boolean(), fastExecutionAvailable: z.boolean(),
  failureReason: z.enum(["ax-untrusted", "ax-tree-unavailable", "ax-table-unavailable", "target-unverified",
    "mapping-unavailable", "executor-unavailable", "unsupported", "probe-failed", "ax-permission-denied",
    "target-not-running", "target-process-changed", "window-ambiguous", "secure-field", "non-macos",
    "reader-timeout", "reader-error"]).nullable(),
});
export type AxCapabilities = z.infer<typeof AxCapabilitiesSchema>;
export function isAxAdapterAvailable(ax: AxCapabilities): boolean {
  return ax.axTrusted && ax.semanticTreeAvailable && ax.targetValidated && ax.fastExecutionAvailable &&
    ax.semanticDiscoveryAvailable !== false && ax.officialTableExecutionAvailable !== false &&
    ax.freefallElementTableAvailable && ax.failureReason === null;
}
export function resolveAxExecutionCapabilities(ax: AxCapabilities, exploreReady = true): AxExecutionCapabilities {
  const semanticDiscoveryAvailable = ax.axTrusted && ax.semanticTreeAvailable && ax.targetValidated &&
    ax.semanticDiscoveryAvailable !== false;
  const officialTableExecutionAvailable = isAxAdapterAvailable(ax);
  // A coordinate transform alone cannot attest to a same-session, bound pixel executor.
  const pixelExecutionAvailable = semanticDiscoveryAvailable && ax.pixelExecutionAvailable === true &&
    ax.coordinateMappingAvailable && ax.fastExecutionAvailable &&
    (ax.failureReason === null || ax.failureReason === "ax-table-unavailable");
  return {
    semanticDiscoveryAvailable, officialTableExecutionAvailable, pixelExecutionAvailable,
    fastExecutionAvailable: officialTableExecutionAvailable || pixelExecutionAvailable,
    executionPath: officialTableExecutionAvailable ? "official-table" :
      pixelExecutionAvailable ? "verified-pixel" : exploreReady ? "explore" : "blocked",
  };
}

const duration = z.number().nonnegative();
const count = z.int().nonnegative();
const permission = z.enum(["granted", "denied", "unknown"]);
const reason = z.enum(["disabled", "unsupported", "not-installed", "freefall-unavailable", "disconnected",
  "missing-tools", "route-unverified", "permission-missing", "private-binding-unverified", "target-mismatch",
  "background-required", "dry-run", "invalid-frame", "external-task-active", "user-takeover", "awaiting-confirmation",
  "confirmation-denied", "needs-input", "reconciliation-required", "command-result-unknown", "outcome-unknown",
  "isolation-violation", "verification-failed", "timeout", "stopped", "simulated", "local", "unknown",
  "quota-exhausted", "cancelled"]);
const version = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/).nullable();
const modelServices = z.strictObject({ planner: ModelHealthSchema.optional(), decider: ModelHealthSchema.optional() });
const diagnostics = {
  cliVersion: version.optional(), coreVersion: version.optional(), diagnosticCheckedAt: count.nullable().optional(),
  readerAxTrusted: z.boolean().nullable().optional(), clientRestarted: z.boolean().optional(),
  clientUpgraded: z.boolean().optional(), versionMismatch: z.boolean().optional(),
  actualDecisionBackend: DecisionBackendSchema.nullable().optional(),
  modelHealth: modelServices.optional(), frameHealth: FrameHealthSchema.optional(),
  executionCapabilities: AxExecutionCapabilitiesSchema.optional(), targetPhase: TargetReadinessPhaseSchema.optional(),
};
export const DesktopQaHealthSnapshotSchema = z.strictObject({
  ...diagnostics,
  checkedAt: count, ageMs: duration, platform: z.enum(["darwin", "win32", "linux", "other"]),
  source: z.enum(["live", "cached", "diagnostic", "unavailable"]),
  installed: z.boolean(), appVersion: version,
  build: z.string().regex(/^\d{1,10}$/).nullable().optional(),
  freefallRunning: z.boolean(), brainOnline: z.boolean(), clientConnected: z.boolean(), mcpAvailable: z.boolean(),
  routeVerified: z.boolean(), mode: z.enum(["background", "dry-run", "drive", "guide", "unknown"]),
  screenRecording: permission, accessibility: permission, microphone: permission,
  talkShortcut: z.enum(["available", "conflict", "unavailable", "unknown"]),
  diagnosticFreshness: z.enum(["recent", "aging", "expired", "unknown"]),
  privateBinding: z.enum(["verified", "unverified", "mismatch"]), targetVerified: z.boolean(), frameAvailable: z.boolean(),
  configuredPlanner: DesktopQaPlannerSchema, runningPlanner: z.union([DesktopQaPlannerSchema, z.literal("other")]).nullable(),
  configuredDecider: DesktopQaDeciderSchema, runningDecider: DecisionBackendSchema.nullable(),
  decisionBackend: DecisionBackendSchema.nullable(), geminiConfigured: z.boolean(), geminiAuthorized: z.boolean(),
  axCapabilities: AxCapabilitiesSchema, axAdapterAvailable: z.boolean(), blockedReason: reason.nullable(),
}).refine((snapshot) => !snapshot.axAdapterAvailable || isAxAdapterAvailable(snapshot.axCapabilities),
  "AX execution requires a verified target, official element table and execution capability.");

const additionalCounts = {
  outerPlanCount: count.nullable().optional(), freefallInternalPlanTurns: count.nullable().optional(),
  batchCount: count.nullable().optional(), settleTimeouts: count.nullable().optional(),
  decisionTimeouts: count.nullable().optional(), riskTimeouts: count.nullable().optional(),
  noProgressStreak: count.nullable().optional(), confirmationCount: count.nullable().optional(),
  observedConfirmationCount: count.nullable().optional(), quotaEvents: count.nullable().optional(),
  rateLimitEvents: count.nullable().optional(),
};
export const DesktopQaMetricsSummarySchema = z.strictObject({
  ...additionalCounts, lastResultStatus: DesktopQaResultStatusSchema.nullable().optional(),
  sampleCount: count, successRate: probability.nullable(), firstAttemptPassRate: probability.nullable(),
  p50Ms: duration.nullable(), p95Ms: duration.nullable(), operationToVisibleP50Ms: duration.nullable().optional(),
  lastDurationMs: duration.nullable(), lastFailureReason: reason.nullable(),
  lastTaskOutcome: TaskOutcomeSchema.optional(), lastVerificationResult: VerificationResultSchema.optional(),
  failures: z.array(z.strictObject({ reason, count })).max(reason.options.length).optional(),
});
export const DesktopQaStatusV2Schema = z.strictObject({
  ...diagnostics, counts: z.strictObject(additionalCounts).optional(),
  axFailureReason: z.enum(["geometry-unverified", "session-mismatch", "stale-frame",
    "mapping-unverified", "target-ambiguous", "target-occluded", "target-not-visible"]).nullable().optional(),
  resultStatus: DesktopQaResultStatusSchema.nullable().optional(),
});
export type DesktopQaStatusV2 = z.infer<typeof DesktopQaStatusV2Schema>;
export const DesktopQaStatusOutputSchema = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({
    enabled: z.literal(true), health: DesktopQaHealthSnapshotSchema, metrics: DesktopQaMetricsSummarySchema.nullable(),
    v2: DesktopQaStatusV2Schema.optional(),
    lock: z.strictObject({
      state: z.enum(["idle", "held", "waiting-external", "recovering"]), queueLength: count,
      ownedByCurrentTeam: z.boolean(), occupiedByOtherWorkspace: z.boolean(), waitMs: duration.nullable(),
    }),
  }),
]);
export type DesktopQaHealthSnapshot = z.infer<typeof DesktopQaHealthSnapshotSchema>;
export type DesktopQaMetricsSummary = z.infer<typeof DesktopQaMetricsSummarySchema>;
export type DesktopQaStatusOutput = z.infer<typeof DesktopQaStatusOutputSchema>;
