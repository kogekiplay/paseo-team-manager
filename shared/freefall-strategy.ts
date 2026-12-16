import { z } from "zod";
import { DesktopQaStrategySchema, type DesktopQaSettings } from "./desktop-qa-settings.ts";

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
      fastTools.every((name) => names.has(name)));
    return { routeId, sessionIdentity, missing, exploreReady: !missing.length, fastActReady };
  }).sort((a, b) => a.missing.length - b.missing.length);
  const exploreRoute = routes.find((route) => route.exploreReady);
  const fastRoute = routes.find((route) => route.fastActReady);
  return {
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

type WaitPolicy = Pick<DesktopQaSettings, "framePollMs" | "settleMs" | "frameTimeoutMs" | "adaptiveWait">;
export interface FrameObservation {
  frameSeq: number;
  signature: string;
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
      frame.frameSeq < (previous.frameSeq ?? previous.initialFrameSeq)) {
    return { ...previous, blocked: frame.userTakeover ? "user-takeover" : "stale_target" };
  }
  if (time - previous.startedAt >= policy.frameTimeoutMs) return { ...previous, timedOut: true };
  const changed = frame.frameSeq > previous.initialFrameSeq && frame.signature !== previous.initialSignature;
  const stableSince = changed && frame.expectedStateReached
    ? (previous.signature === frame.signature ? previous.stableSince ?? time : time) : undefined;
  return {
    ...previous, frameSeq: frame.frameSeq, signature: frame.signature, stableSince,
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
export const LunaDecisionAnswerSchema = z.object({
  name: id, probability: z.number().min(0).max(1).optional(), confidence: z.number().min(0).max(1).optional(),
  answer: z.boolean().optional(), latency_ms: z.number().nonnegative().optional(),
});
export function buildBatchVerificationQuestions(assertions: readonly string[]) {
  return [...assertions.map((instructions, index) => ({ name: "assertion_" + index, instructions })),
    { name: "unexpected_error", instructions: "Is there an unexpected error, warning, or blocking dialog?" },
  ].map((item) => BatchVerificationQuestionSchema.parse({ ...item, kind: "predicate" }));
}
const view = z.strictObject({
  frameSeq: z.int().nonnegative(), signature: id, controlsMatch: z.boolean(), screenMatches: z.boolean(),
});
export const LunaBatchVerificationSchema = z.strictObject({
  before: view, after: view, answers: z.array(LunaDecisionAnswerSchema),
});
export function evaluateLunaBatchVerification(questions: readonly z.infer<typeof BatchVerificationQuestionSchema>[],
  { before, after, answers }: z.infer<typeof LunaBatchVerificationSchema>) {
  const latencies = new Set(answers.flatMap(({ latency_ms }) => latency_ms === undefined ? [] : [latency_ms]));
  const latencyMs = latencies.size === 1 ? [...latencies][0] : null;
  const result = (status: "passed" | "failed" | "conflict" | "needsReview") => ({ status, latencyMs });
  if (before.signature !== after.signature || before.frameSeq !== after.frameSeq ||
      before.controlsMatch !== after.controlsMatch || before.screenMatches !== after.screenMatches ||
      before.controlsMatch !== before.screenMatches) return result("conflict");
  if (!after.screenMatches) return result("failed");
  if (questions.length < 2 || questions.length !== answers.length ||
      new Set(questions.map((q) => q.name)).size !== questions.length ||
      !questions.some((q) => q.name === "unexpected_error")) return result("needsReview");
  let uncertain = false;
  for (const { name } of questions) {
    const matches = answers.filter((item) => item.name === name);
    if (matches.length !== 1) return result("needsReview");
    const { probability, confidence, answer } = matches[0];
    const p = probability ?? (confidence !== undefined && answer !== undefined ? (answer ? confidence : 1 - confidence) : undefined);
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
  return DesktopQaMetricsSchema.parse({ ...createEmptyDesktopQaMetrics(), ...metrics });
}
