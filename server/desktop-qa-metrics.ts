const timings = [
  "queueWaitMs", "startupMs", "planningMs", "observationMs", "executionMs", "settleMs",
  "verificationMs", "recoveryMs", "totalMs", "operationToVisibleMs", "operationToVerifiedMs",
  "freefallTaskMs", "decisionLatencyMs",
] as const;
const counts = [
  "plannerTurns", "mcpCalls", "batchCount", "retries", "fallbackCount",
  "settleTimeouts", "decisionTimeouts", "riskTimeouts", "outerPlanCount", "noProgressStreak",
  "confirmationCount", "observedConfirmationCount", "quotaEvents", "rateLimitEvents",
] as const;

export type DesktopQaMetricName = typeof timings[number] | typeof counts[number];
export type MetricSource = "plugin" | "executor" | "freefall" | "mcp" | "agent" | "unavailable";
export type Metric<T> = { value: T; source: Exclude<MetricSource, "unavailable"> }
  | { value: null; source: "unavailable" };
type Input<T> = Metric<T> | T | null;

const strategies = ["fast", "explore", "blocked", "workflow", "auto", "hybrid"] as const;
const outcomes = ["completed", "needs_input", "stopped", "unknown", "failed", "not-applicable"] as const;
const verification = ["passed", "failed", "blocked", "unknown", "unverified", "timeout", "skipped"] as const;
const resultStatuses = [
  "passed", "failed", "needs_user_input", "blocked_by_permission", "blocked_by_quota", "blocked_by_confirmation",
  "execution_completed_unverified", "stopped_no_progress", "target_unavailable", "cancelled",
] as const;
const executionPaths = ["official-table", "verified-pixel", "explore", "blocked"] as const;
const modelStates = [
  "available", "rate_limited", "quota_exhausted", "authentication_failed", "timeout",
  "provider_unavailable", "local_fallback", "unknown",
] as const;
const reasons = new Set([
  "timeout", "decision-timeout", "risk-timeout", "verification-failed", "execution-failed", "needs-input",
  "stopped", "blocked", "cancelled", "user-takeover", "stale-frame", "backend-mismatch", "no-new-frame",
  "control-disabled", "control-not-visible", "window-ambiguous", "mapping-unverified", "out-of-bounds",
  "secure-field", "ax-permission-denied", "target-process-changed", "target-not-running", "reader-timeout",
  "reader-error", "private-binding-unverified", "multi-client-conflict", "port-conflict", "offline",
  "settle-timeout", "quota-exhausted", "rate-limited", "authentication-failed", "provider-unavailable",
  "local-fallback", "local", "stopped-no-progress", "target-unavailable", "blocked-by-confirmation",
  "blocked-by-permission", "blocked-by-quota", "execution-completed-unverified", "reconciliation-required",
  "awaiting-confirmation", "confirmation-denied", "command-result-unknown", "needs-user-input",
  "scroll-no-change", "scroll-at-end", "scroll-wrong-target", "not-scrollable", "scroll-failed",
  "privacy-masked", "version-upgraded", "client-restarted", "screen-permission-missing", "empty-capture",
  "target-unbound", "stream-interrupted", "permission-missing", "permissions-unverified", "route-unverified",
  "target-mismatch", "dry-run", "dry-run-suspected", "simulated", "isolation-violation", "invalid-frame",
  "lease-expired", "task-failed", "unknown-task", "unknown", "other",
]);

export interface DesktopQaSample extends Partial<Record<DesktopQaMetricName, Input<number>>> {
  passed: boolean;
  firstAttemptPassed?: Input<boolean>;
  executionStrategy?: Input<typeof strategies[number]>;
  taskOutcome?: Input<typeof outcomes[number]>;
  verificationResult?: Input<typeof verification[number]>;
  resultStatus?: Input<typeof resultStatuses[number]>;
  executionPath?: Input<typeof executionPaths[number]>;
  modelHealth?: Input<typeof modelStates[number]>;
  actualPlanner?: Input<string>;
  actualDecisionBackend?: Input<string>;
  decisionBackend?: Input<string>;
  failureReason?: string | null;
  /** Unix epoch milliseconds. Durations must be measured independently with a monotonic clock. */
  completedAt?: number;
}

function unavailable(): Metric<never> { return { value: null, source: "unavailable" }; }

function metric<T extends string | boolean | number>(input: Input<T> | undefined, valid: (v: T) => boolean): Metric<T> {
  if (input == null) return unavailable();
  const source = typeof input === "object" ? input.source : "plugin";
  const value = typeof input === "object" ? input.value : input;
  if (source === "unavailable" || !["plugin", "executor", "freefall", "mcp", "agent"].includes(source) ||
      value == null || !valid(value)) return unavailable();
  return { source, value };
}

/** Measure the enclosing interval separately. Concurrent stages can overlap. */
export function elapsedMetric(start: number, end: number): Metric<number> {
  return Number.isFinite(start) && Number.isFinite(end) && end >= start && Number.isFinite(end - start)
    ? { value: end - start, source: "plugin" } : unavailable();
}

function normalize(sample: DesktopQaSample, now: () => number) {
  const values = {} as Record<DesktopQaMetricName, Metric<number>>;
  for (const key of timings) values[key] = metric(sample[key], n => Number.isFinite(n) && n >= 0);
  for (const key of counts) values[key] = metric(sample[key], n => Number.isSafeInteger(n) && n >= 0);
  const total = values.totalMs.value;
  if (total !== null) {
    for (const key of timings) if ((values[key].value ?? 0) > total) values[key] = unavailable();
  }
  const visible = values.operationToVisibleMs.value, verified = values.operationToVerifiedMs.value;
  if (visible !== null && verified !== null && verified < visible) values.operationToVerifiedMs = unavailable();
  const executionStrategy = metric(sample.executionStrategy, v => strategies.includes(v));
  const taskOutcome = metric(sample.taskOutcome, v => outcomes.includes(v));
  const verificationResult = metric(sample.verificationResult, v => verification.includes(v));
  const resultStatus = metric(sample.resultStatus, v => resultStatuses.includes(v));
  const executionPath = metric(sample.executionPath, v => executionPaths.includes(v));
  const modelHealth = metric(sample.modelHealth, v => modelStates.includes(v));
  const safeModel = (v: string) => typeof v === "string" &&
    !/(?:sk-|AIza|secret|token|api[_-]?key|[a-zA-Z\d_-]{40}|\.\.|\/\/)/i.test(v);
  const backend = (v: string) => safeModel(v) &&
    /^(?:openai|gemini|gemini-decision|ollama|openai-compatible|structured|local|jev|nemotron)(?::[a-zA-Z\d./_-]{1,80})?$/.test(v);
  const decisionBackend = metric(sample.decisionBackend, backend);
  const actualDecisionBackend = metric(sample.actualDecisionBackend, backend);
  const actualPlanner = metric(sample.actualPlanner, v => safeModel(v) &&
    /^(?:(?:openai|ollama|openai-compatible|gemini|codex):[a-zA-Z\d][a-zA-Z\d./_-]{0,79}|codex\/[a-zA-Z\d._-]{1,80})$/.test(v));
  const passed = sample.passed === true && verificationResult.value === "passed" &&
    (sample.resultStatus == null || resultStatus.value === "passed") && executionPath.value !== "blocked" &&
    modelHealth.value !== "local_fallback" && actualDecisionBackend.value !== "local" && decisionBackend.value !== "local" &&
    executionStrategy.value !== "blocked" && !["needs_input", "stopped", "failed", "unknown"].includes(taskOutcome.value ?? "") &&
    (executionStrategy.value !== "explore" || taskOutcome.value === "completed");
  const first = metric(sample.firstAttemptPassed, v => typeof v === "boolean");
  const firstAttemptPassed = first.value === null ? first : {
    ...first, value: first.value && passed && !values.retries.value && !values.recoveryMs.value,
  };
  const failureReason = passed ? null : sample.failureReason && reasons.has(sample.failureReason) ? sample.failureReason : "other";
  const completedAt = sample.completedAt;
  return { ...values, passed, firstAttemptPassed, executionStrategy, taskOutcome, verificationResult,
    resultStatus, executionPath, modelHealth, actualPlanner, actualDecisionBackend,
    decisionBackend, failureReason, completedAt: completedAt !== undefined && Number.isSafeInteger(completedAt) && completedAt >= 0
      ? completedAt : now() };
}

export type DesktopQaMeasurement = ReturnType<typeof normalize>;

export function nearestRank(values: readonly (number | null)[], percentile: number): number | null {
  if (!(percentile > 0 && percentile <= 100)) throw new RangeError("invalid-percentile");
  const valid = values.filter((n): n is number => n !== null && Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  return valid[Math.ceil(valid.length * percentile / 100) - 1] ?? null;
}

export class DesktopQaMetrics {
  private samples: DesktopQaMeasurement[] = [];
  private limit: number;
  private now: () => number;

  constructor(limit = 100, now: () => number = Date.now) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("invalid-sample-limit");
    this.limit = limit;
    this.now = now;
  }

  record(sample: DesktopQaSample): DesktopQaMeasurement {
    const run = normalize(sample, this.now);
    if (this.samples.length === this.limit) this.samples.shift();
    this.samples.push(run);
    return structuredClone(run);
  }

  clear() { this.samples = []; }

  /** Detailed evidence remains available independently of the legacy management summary. */
  latest(): DesktopQaMeasurement | null {
    return structuredClone(this.samples.at(-1) ?? null);
  }

  summary() {
    const sampleCount = this.samples.length;
    const rate = (predicate: (s: DesktopQaMeasurement) => boolean) =>
      sampleCount ? this.samples.filter(predicate).length / sampleCount : null;
    const percentile = (key: DesktopQaMetricName, p: number) => nearestRank(this.samples.map(s => s[key].value), p);
    const failureReasonCounts: Record<string, number> = {};
    for (const { failureReason } of this.samples) {
      if (failureReason) failureReasonCounts[failureReason] = (failureReasonCounts[failureReason] ?? 0) + 1;
    }
    return {
      sampleCount, firstAttemptPassRate: rate(s => s.firstAttemptPassed.value === true), passRate: rate(s => s.passed),
      p50OperationToVisibleMs: percentile("operationToVisibleMs", 50),
      p50OperationToVerifiedMs: percentile("operationToVerifiedMs", 50),
      p95OperationToVerifiedMs: percentile("operationToVerifiedMs", 95),
      p50TotalMs: percentile("totalMs", 50), p95TotalMs: percentile("totalMs", 95), failureReasonCounts,
      recentRuns: this.samples.slice(-10).reverse().map(s => ({
        executionStrategy: s.executionStrategy.value, taskOutcome: s.taskOutcome.value,
        verificationResult: s.verificationResult.value, totalMs: s.totalMs.value,
        operationToVisibleMs: s.operationToVisibleMs.value, operationToVerifiedMs: s.operationToVerifiedMs.value,
        decisionBackend: s.decisionBackend.value, completedAt: s.completedAt,
      })),
    };
  }
}

export type DesktopQaMetricsSummary = ReturnType<DesktopQaMetrics["summary"]>;
