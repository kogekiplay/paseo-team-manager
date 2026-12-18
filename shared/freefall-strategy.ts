import { z } from "zod";
import { DesktopQaStrategySchema, type DesktopQaSettings } from "./desktop-qa-settings.ts";

import {
  AxCapabilitiesSchema, DecisionBackendSchema, OfficialDecisionAnswerSchema, TaskOutcomeSchema, VerificationResultSchema,
  decisionBatchMetadata, isAxAdapterAvailable, type AxCapabilities,
} from "./freefall-contracts.ts";
export { AxCapabilitiesSchema, isAxAdapterAvailable, type AxCapabilities };

const id = z.string().trim().min(1);
export const requiredFreefallTools = [
  "freefall_tasks", "freefall_observe", "freefall_run_task", "freefall_task_status", "freefall_decide", "freefall_stop",
] as const;
const fastTools = ["freefall_tasks", "freefall_observe", "freefall_act", "freefall_decide"];
export const FreefallToolsSchema = z.array(z.union([id, z.strictObject({ via: z.literal("run_code"), name: id })]));
const routeSchema = z.strictObject({ routeId: id, sessionIdentity: id, tools: FreefallToolsSchema });
export const FreefallCapabilitySnapshotSchema = z.strictObject({ routes: z.array(routeSchema) });
export type FreefallCapabilitySnapshot = z.infer<typeof FreefallCapabilitySnapshotSchema>;
export interface AxBindingProof {
  routeId: string;
  sessionIdentity: string;
  axAdapterReady: boolean;
  sameSessionBound: boolean;
  targetBound: boolean;
  tableConsistentOnSubmit: boolean;
  axCapabilities?: AxCapabilities;
}

// An unscoped legacy list proves only one transport at a time.
export function legacyFreefallSnapshot(tools: z.infer<typeof FreefallToolsSchema>): FreefallCapabilitySnapshot {
  return { routes: tools.map((tool) => ({
    routeId: typeof tool !== "string" ? "run_code" :
      /^(?:mcp__magpie__)?freefall__freefall_/.test(tool) ? "magpie" : "direct",
    sessionIdentity: "legacy", tools: [tool],
  })) };
}

export function validateScopedFreefallCapabilities(snapshot: FreefallCapabilitySnapshot, proof?: AxBindingProof) {
  const groups = new Map<string, { routeId: string; sessionIdentity: string; names: Set<string> }>();
  for (const { routeId, sessionIdentity, tools } of snapshot.routes) {
    if (!routeId.trim() || !sessionIdentity.trim()) continue;
    const key = JSON.stringify([routeId, sessionIdentity]);
    const group = groups.get(key) ?? { routeId, sessionIdentity, names: new Set<string>() };
    for (const tool of tools) {
      group.names.add((typeof tool === "string" ? tool : tool.name)
        .replace(/^(?:mcp__magpie__)?freefall__|^mcp__freefall__/, ""));
    }
    groups.set(key, group);
  }
  const routes = [...groups.values()].map(({ names, routeId, sessionIdentity }) => {
    const missing = requiredFreefallTools.filter((name) => !names.has(name));
    const fastActReady = Boolean(proof && proof.routeId === routeId && proof.sessionIdentity === sessionIdentity &&
      proof.axAdapterReady && proof.sameSessionBound && proof.targetBound && proof.tableConsistentOnSubmit &&
      (!proof.axCapabilities || isAxAdapterAvailable(proof.axCapabilities)) &&
      fastTools.every((name) => names.has(name)));
    return { routeId, sessionIdentity, missing, exploreReady: !missing.length, fastActReady };
  }).sort((a, b) => a.missing.length - b.missing.length);
  const exploreRoute = routes.find((route) => route.exploreReady);
  const fastRoute = routes.find((route) => route.fastActReady);
  return {
    axCapabilities: proof?.axCapabilities, axAdapterAvailable: !!fastRoute,
    exploreReady: !!exploreRoute, fastActReady: !!fastRoute, exploreRoute, fastRoute,
    missing: routes[0]?.missing ?? [...requiredFreefallTools],
  };
}

export function selectDesktopQaStrategy({
  desktopQA, capabilities, preflight, validSemanticPlan = false, workflowVerified = false, workflowInvalid = false,
}: {
  desktopQA: DesktopQaSettings;
  capabilities: { exploreReady: boolean; fastActReady: boolean };
  preflight: { ready: boolean; blocked?: string };
  validSemanticPlan?: boolean;
  workflowVerified?: boolean;
  workflowInvalid?: boolean;
}) {
  const requestedStrategy = desktopQA.strategy;
  const decision = (effectiveStrategy: "fast" | "explore" | "blocked", fallbackReason: string | null) => ({
    requestedStrategy, effectiveStrategy, fallbackReason, batchActionsAllowed: effectiveStrategy === "fast",
    workflowCandidateUsed: effectiveStrategy === "fast" && desktopQA.reuseWorkflows && workflowVerified,
  });
  if (!desktopQA.enabled) return decision("blocked", "desktop-qa-disabled");
  if (!preflight.ready) return decision("blocked", preflight.blocked ?? "preflight-failed");
  if (requestedStrategy === "explore") return capabilities.exploreReady
    ? decision("explore", null) : decision("blocked", "missing-tools");
  const reason = !desktopQA.batchActions ? "batch-disabled"
    : !desktopQA.preferAccessibility ? "accessibility-disabled"
    : !capabilities.fastActReady ? "ax-table-unavailable"
    : workflowInvalid ? "workflow-invalid"
    : requestedStrategy === "hybrid" && !(desktopQA.reuseWorkflows && workflowVerified) ? "workflow-miss"
    : !validSemanticPlan ? "missing-semantic-plan" : null;
  if (!reason) return decision("fast", null);
  return capabilities.exploreReady ? decision("explore", reason) : decision("blocked", "missing-tools");
}

// Only freefall_run_task accepts these params. freefall_decide always uses the session backend.
export function resolveRunTaskDeciderParam(
  { decider }: Pick<DesktopQaSettings, "decider">,
  health: { geminiConfigured?: boolean; geminiAuthorized?: boolean },
) {
  const fallbackReason = decider !== "gemini:gemini-decision-2" ? null :
    health.geminiConfigured !== true ? "gemini-not-configured" :
    health.geminiAuthorized !== true ? "gemini-not-authorized" : null;
  const params = !fallbackReason && (decider === "openai:gpt-6-luna" || decider === "gemini:gemini-decision-2")
    ? { decider } : {};
  return { params, fallbackReason };
}

type WaitPolicy = Pick<DesktopQaSettings, "framePollMs" | "settleMs" | "frameTimeoutMs" | "adaptiveWait">;
export interface FrameObservation {
  frameSeq: number;
  // Existing adapters supply semantic signatures. A content hash additionally needs
  // explicit expectedChangeObserved evidence. Byte lengths prove neither identity nor change.
  signature: string;
  signatureKind?: "content-hash" | "semantic" | "byte-length";
  sessionIdentity?: string;
  expectedChangeObserved?: boolean;
  expectedStateReached: boolean;
  appValid: boolean;
  windowValid: boolean;
  targetValid: boolean;
  userTakeover?: boolean;
}
export interface FrameProgress {
  startedAt: number;
  initialFrameSeq: number;
  initialSignature: string;
  sessionIdentity?: string;
  expectChange?: boolean;
  freshFrameObserved?: boolean;
  expectedChangeObserved?: boolean;
  frameSeq?: number;
  signature?: string;
  stableSince?: number;
  stable?: boolean;
  timedOut?: boolean;
  blocked?: string;
}
export function evaluateFrameProgress(
  previous: FrameProgress, frame: FrameObservation, policy: WaitPolicy, now: () => number,
): FrameProgress {
  if (previous.stable || previous.blocked || previous.timedOut) return previous;
  const time = now();
  if (frame.userTakeover || !frame.appValid || !frame.windowValid || !frame.targetValid ||
      !Number.isSafeInteger(frame.frameSeq) || !frame.signature.trim() || frame.signatureKind === "byte-length" ||
      (previous.sessionIdentity !== undefined && frame.sessionIdentity !== previous.sessionIdentity) ||
      frame.frameSeq < (previous.frameSeq ?? previous.initialFrameSeq) ||
      (frame.frameSeq === (previous.frameSeq ?? previous.initialFrameSeq) &&
        frame.signature !== (previous.signature ?? previous.initialSignature))) {
    return { ...previous, blocked: frame.userTakeover ? "user-takeover" : "stale_target" };
  }
  if (time - previous.startedAt >= policy.frameTimeoutMs) return { ...previous, timedOut: true };
  const freshFrameObserved = frame.frameSeq > previous.initialFrameSeq;
  const expectedChangeObserved = freshFrameObserved && frame.expectedStateReached &&
    (frame.expectedChangeObserved ?? (frame.signatureKind !== "content-hash" && frame.signature !== previous.initialSignature));
  const reached = freshFrameObserved && frame.expectedStateReached &&
    (previous.expectChange === false || expectedChangeObserved);
  const stableSince = reached
    ? (previous.signature === frame.signature ? previous.stableSince ?? time : time) : undefined;
  return {
    ...previous, frameSeq: frame.frameSeq, signature: frame.signature, stableSince,
    sessionIdentity: frame.sessionIdentity, freshFrameObserved, expectedChangeObserved,
    stable: stableSince !== undefined && time - stableSince >= policy.settleMs, timedOut: false,
  };
}
export function nextSettleDelay(progress: FrameProgress, policy: WaitPolicy, now: () => number) {
  if (progress.stable || progress.timedOut || progress.blocked) return 0;
  const time = now();
  const remaining = progress.startedAt + policy.frameTimeoutMs - time;
  const stableIn = progress.stableSince === undefined ? Infinity : progress.stableSince + policy.settleMs - time;
  return Math.max(0, Math.min(remaining, policy.framePollMs, policy.adaptiveWait && stableIn > 0 ? stableIn : Infinity));
}

export const BatchVerificationQuestionSchema = z.strictObject({
  name: id, kind: z.literal("predicate"), instructions: id,
});
export const LunaDecisionAnswerSchema = OfficialDecisionAnswerSchema.extend({
  kind: OfficialDecisionAnswerSchema.shape.kind.optional(),
  answer: z.boolean().optional(), latency_ms: z.number().nonnegative().optional(),
});
export function buildBatchVerificationQuestions(assertions: readonly string[]) {
  return [...assertions.map((instructions, index) => ({ name: "assertion_" + index, instructions })),
    { name: "unexpected_error", instructions: "Is there an unexpected error, warning, or blocking dialog?" },
  ].map((item) => BatchVerificationQuestionSchema.parse({ ...item, kind: "predicate" }));
}
const view = z.strictObject({
  sessionIdentity: id.optional(), frameSeq: z.int().nonnegative(), signature: id,
  signatureKind: z.enum(["semantic", "content-hash", "redacted-image"]).optional(), controlsMatch: z.boolean(), screenMatches: z.boolean(),
});
export const LunaBatchVerificationSchema = z.strictObject({
  before: view, after: view, answers: z.array(LunaDecisionAnswerSchema),
});
export function evaluateLunaBatchVerification(questions: readonly z.infer<typeof BatchVerificationQuestionSchema>[],
  { before, after, answers }: z.infer<typeof LunaBatchVerificationSchema>) {
  const { latencyMs, backend, independentVisualVerified } = decisionBatchMetadata(answers);
  const result = (status: "passed" | "failed" | "conflict" | "needsReview") =>
    ({ status, latencyMs, backend, independentVisualVerified: independentVisualVerified && status === "passed" });
  if (before.signature !== after.signature || before.frameSeq > after.frameSeq ||
      before.sessionIdentity !== after.sessionIdentity || before.signatureKind !== after.signatureKind ||
      before.controlsMatch !== after.controlsMatch || before.screenMatches !== after.screenMatches ||
      before.controlsMatch !== before.screenMatches) return result("conflict");
  if (!independentVisualVerified || answers.some(({ kind }) => kind !== undefined && kind !== "predicate")) {
    return result("needsReview");
  }
  if (!after.screenMatches) return result("failed");
  if (questions.length < 2 || questions.length !== answers.length ||
      new Set(questions.map((q) => q.name)).size !== questions.length ||
      !questions.some((q) => q.name === "unexpected_error")) return result("needsReview");
  let uncertain = false;
  for (const { name } of questions) {
    const matches = answers.filter((item) => item.name === name);
    if (matches.length !== 1) return result("needsReview");
    const { probability, confidence, answer } = matches[0];
    const p = probability ?? (confidence != null && answer !== undefined ? (answer ? confidence : 1 - confidence) : undefined);
    if (p === undefined || !Number.isFinite(p) || p < 0 || p > 1) return result("needsReview");
    if (answer !== undefined && (answer ? p < 0.5 : p > 0.5)) return result("conflict");
    if (name === "unexpected_error" ? p >= 0.9 : p <= 0.1) return result("failed");
    if (name === "unexpected_error" ? p > 0.1 : p < 0.9) uncertain = true;
  }
  return result(uncertain ? "needsReview" : "passed");
}

const metric = <T extends z.ZodType>(value: T) => z.union([
  z.strictObject({ value, source: z.enum(["plugin", "executor", "freefall"]) }),
  z.strictObject({ value: z.null(), source: z.literal("unavailable") }),
]);
const duration = metric(z.number().nonnegative());
const count = metric(z.int().nonnegative());
export const DesktopQaMetricsSchema = z.strictObject({
  // Durations are measured independently. Overlapping intervals never define totalMs.
  startupMs: duration, planningMs: duration, observationMs: duration, executionMs: duration, settleMs: duration,
  verificationMs: duration, recoveryMs: duration, totalMs: duration, operationToVisibleMs: duration,
  operationToVerifiedMs: duration, freefallTaskMs: duration, plannerTurns: count, mcpCalls: count,
  retries: count, riskTimeouts: count, executionStrategy: metric(z.enum(["fast", "explore", "blocked"])),
  taskOutcome: metric(TaskOutcomeSchema), verificationResult: metric(VerificationResultSchema),
  decisionBackend: metric(DecisionBackendSchema), decisionLatencyMs: duration, decisionTimeouts: count,
  firstAttemptPassed: metric(z.boolean()),
  // v0.9 executor names remain readable.
  totalDurationMs: duration, queueWaitMs: duration, outerPlanCount: count, freefallInternalPlanTurns: count,
  mcpCallCount: count, batchCount: count, firstResponseMs: duration, firstActionMs: duration, lunaDecisionMs: duration,
  settleWaitMs: duration, riskCheckTimeouts: count, fallbackCount: count, retryCount: count,
  requestedStrategy: metric(DesktopQaStrategySchema), effectiveStrategy: metric(z.enum(["fast", "explore", "blocked"])),
  fallbackReason: metric(z.string().regex(/^[a-z][a-z_-]{0,60}$/)),
});
export type DesktopQaMetrics = z.infer<typeof DesktopQaMetricsSchema>;
export function createEmptyDesktopQaMetrics(): DesktopQaMetrics {
  return DesktopQaMetricsSchema.parse(Object.fromEntries(Object.keys(DesktopQaMetricsSchema.shape)
    .map((name) => [name, { value: null, source: "unavailable" }])));
}
export function buildDesktopQaPerformanceSummary(metrics: Partial<DesktopQaMetrics>) {
  const summary = DesktopQaMetricsSchema.parse({ ...createEmptyDesktopQaMetrics(), ...metrics });
  summary.totalMs = metrics.totalMs ?? summary.totalDurationMs;
  summary.settleMs = metrics.settleMs ?? summary.settleWaitMs;
  summary.plannerTurns = metrics.plannerTurns ?? summary.freefallInternalPlanTurns;
  summary.mcpCalls = metrics.mcpCalls ?? summary.mcpCallCount;
  summary.retries = metrics.retries ?? summary.retryCount;
  summary.riskTimeouts = metrics.riskTimeouts ?? summary.riskCheckTimeouts;
  summary.executionStrategy = metrics.executionStrategy ?? summary.effectiveStrategy;
  summary.decisionLatencyMs = metrics.decisionLatencyMs ?? summary.lunaDecisionMs;
  return summary;
}
