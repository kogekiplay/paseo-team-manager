import test from "node:test";
import assert from "node:assert/strict";
import { DesktopQaMetrics, elapsedMetric, nearestRank, type DesktopQaSample } from "../desktop-qa-metrics.ts";

const pass = { passed: true, verificationResult: "passed", firstAttemptPassed: true, taskOutcome: "completed",
  executionStrategy: "fast", decisionBackend: "openai:gpt-6-luna" } as const;

test("nearest rank and empty measurements", () => {
  assert.equal(nearestRank([null, Infinity, NaN, -1], 50), null);
  assert.equal(nearestRank([8, 2, 1, 9], 50), 2);
  assert.equal(nearestRank([2, 0, null], 50), 0);
  assert.equal(nearestRank(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
  assert.throws(() => nearestRank([], 0), /invalid-percentile/);
  assert.deepEqual(new DesktopQaMetrics().summary(), {
    sampleCount: 0, firstAttemptPassRate: null, passRate: null, p50OperationToVisibleMs: null,
    p50OperationToVerifiedMs: null, p95OperationToVerifiedMs: null, p50TotalMs: null, p95TotalMs: null,
    failureReasonCounts: {}, recentRuns: [],
  });
});

test("overlapping stages use a separate elapsed interval and preserve unavailable sources", () => {
  const metrics = new DesktopQaMetrics();
  const run = metrics.record({
    ...pass, queueWaitMs: 5, startupMs: 10, planningMs: 11, observationMs: elapsedMetric(10, 90),
    executionMs: elapsedMetric(20, 95), settleMs: 8, verificationMs: 20, recoveryMs: 0,
    totalMs: elapsedMetric(0, 100), plannerTurns: { value: null, source: "unavailable" },
    mcpCalls: 4, batchCount: 2, retries: 0, riskTimeouts: 0, fallbackCount: 1,
    freefallTaskMs: { value: 85, source: "freefall" }, decisionLatencyMs: { value: 8.25, source: "mcp" },
    decisionTimeouts: 0, operationToVisibleMs: 50, operationToVerifiedMs: 75,
  });
  assert.equal(run.totalMs.value, 100);
  assert.equal(run.observationMs.value, 80);
  assert.equal(run.executionMs.value, 75);
  assert.equal(run.plannerTurns.source, "unavailable");
  assert.equal(run.freefallTaskMs.source, "freefall");
  assert.equal(run.decisionLatencyMs.value, 8.25);
  assert.equal(run.decisionLatencyMs.source, "mcp");
  assert.equal(run.riskTimeouts.value, 0);
  assert.equal(run.decisionTimeouts.value, 0);
  assert.equal(metrics.record({ ...pass, verificationMs: 55, executionMs: 99 }).totalMs.value, null);
  assert.equal(elapsedMetric(2, 1).source, "unavailable");
});

test("exclude invalid intervals and fractional counts without inventing zero values", () => {
  const metrics = new DesktopQaMetrics();
  const bad = metrics.record({ ...pass, startupMs: -1, planningMs: Infinity, totalMs: 100, verificationMs: 105,
    mcpCalls: 0.5, retries: -1, operationToVisibleMs: 80, operationToVerifiedMs: 70 });
  for (const key of ["startupMs", "planningMs", "verificationMs", "mcpCalls", "retries", "operationToVerifiedMs"] as const) {
    assert.deepEqual(bad[key], { value: null, source: "unavailable" });
  }
  assert.equal(metrics.summary().p95OperationToVerifiedMs, null);
});

test("rates include failures and timeouts, retries cannot count as first-attempt passes", () => {
  const metrics = new DesktopQaMetrics(10, () => 100);
  for (let i = 1; i <= 10; ++i) metrics.record({
    ...pass, totalMs: i * 10, operationToVisibleMs: i, operationToVerifiedMs: i * 2, retries: i === 8 ? 1 : 0,
    passed: i !== 9, taskOutcome: i === 10 ? "needs_input" : "completed",
    failureReason: i === 9 ? "timeout" : "needs-input",
  });
  const s = metrics.summary();
  assert.equal(s.sampleCount, 10);
  assert.equal(s.passRate, 0.8);
  assert.equal(s.firstAttemptPassRate, 0.7);
  assert.deepEqual(s.failureReasonCounts, { timeout: 1, "needs-input": 1 });
  assert.equal(s.p50TotalMs, 50);
  assert.equal(s.p95TotalMs, 100);
  assert.equal(s.p50OperationToVisibleMs, 5);
  assert.equal(s.p50OperationToVerifiedMs, 10);
  assert.equal(s.p95OperationToVerifiedMs, 20);
  assert.deepEqual(s.recentRuns[0], {
    executionStrategy: "fast", taskOutcome: "needs_input", verificationResult: "passed", totalMs: 100,
    operationToVisibleMs: 10, operationToVerifiedMs: 20, decisionBackend: "openai:gpt-6-luna", completedAt: 100,
  });
});

test("bounded sanitized history, detached outputs and independent verification", () => {
  const metrics = new DesktopQaMetrics();
  for (let i = 0; i < 101; ++i) metrics.record({ ...pass, completedAt: i, totalMs: i });
  const input = { ...pass, totalMs: 999, completedAt: 101, verificationResult: "unverified",
    decisionBackend: "private notes", notes: ["private"], screenshot: "private", failureReason: "private notes" };
  const stored = metrics.record(input as DesktopQaSample);
  assert.equal(stored.passed, false);
  assert.doesNotMatch(JSON.stringify(stored), /private|screenshot|notes/);
  stored.totalMs.value = 1;
  const summary = metrics.summary();
  assert.doesNotMatch(JSON.stringify(summary), /private|screenshot|notes/);
  assert.equal(summary.sampleCount, 100);
  assert.equal(summary.recentRuns.length, 10);
  assert.equal(summary.recentRuns[0].totalMs, 999);
  assert.equal(summary.recentRuns.at(-1)?.completedAt, 92);
  assert.deepEqual(summary.failureReasonCounts, { other: 1 });
  summary.recentRuns[0].totalMs = 0;
  assert.equal(metrics.summary().recentRuns[0].totalMs, 999);
  metrics.clear();
  assert.equal(metrics.summary().sampleCount, 0);
  assert.throws(() => new DesktopQaMetrics(101));
});

test("timeouts, observed confirmations and planner counts preserve independent sources and measured zeros", () => {
  const metrics = new DesktopQaMetrics();
  const run = metrics.record({
    passed: false, settleTimeouts: 1, decisionTimeouts: { value: 2, source: "mcp" },
    outerPlanCount: 3, noProgressStreak: 0, observedConfirmationCount: 1, quotaEvents: 1, rateLimitEvents: 0,
  });
  assert.deepEqual(run.riskTimeouts, { value: null, source: "unavailable" });
  assert.deepEqual(run.plannerTurns, { value: null, source: "unavailable" });
  assert.deepEqual(run.confirmationCount, { value: null, source: "unavailable" });
  assert.equal(run.observedConfirmationCount.value, 1);
  assert.equal(run.settleTimeouts.value, 1);
  assert.deepEqual(run.decisionTimeouts, { value: 2, source: "mcp" });
  assert.equal(run.outerPlanCount.value, 3);
  assert.equal(run.noProgressStreak.value, 0);
  assert.equal(run.quotaEvents.value, 1);
  assert.equal(run.rateLimitEvents.value, 0);
  const other = metrics.record({ passed: false, confirmationCount: { value: 2, source: "freefall" },
    riskTimeouts: { value: 1, source: "freefall" }, outerPlanCount: -1, noProgressStreak: 2.5 });
  assert.equal(other.riskTimeouts.value, 1);
  assert.equal(other.confirmationCount.value, 2);
  for (const key of ["settleTimeouts", "decisionTimeouts", "observedConfirmationCount", "outerPlanCount",
    "noProgressStreak", "actualPlanner", "actualDecisionBackend", "resultStatus", "executionPath", "modelHealth"] as const)
    assert.deepEqual(other[key], { value: null, source: "unavailable" });
});

test("actual models, result and execution evidence remain whitelisted, independent and detached", () => {
  const metrics = new DesktopQaMetrics();
  assert.equal(metrics.latest(), null);
  const record = metrics.record({ ...pass, resultStatus: { value: "passed", source: "plugin" },
    executionPath: { value: "verified-pixel", source: "executor" }, modelHealth: "available",
    actualPlanner: { value: "ollama:codex/gpt-6.1-terra", source: "freefall" },
    actualDecisionBackend: { value: "gemini-decision:gemini-decision-2", source: "mcp" } });
  assert.equal(record.passed, true);
  assert.equal(record.actualPlanner.source, "freefall");
  assert.equal(record.executionPath.source, "executor");
  assert.equal(record.decisionBackend.value, "openai:gpt-6-luna");
  assert.equal(record.actualDecisionBackend.value, "gemini-decision:gemini-decision-2");
  assert.deepEqual(record, metrics.latest());
  metrics.latest()!.actualPlanner.value = null;
  assert.equal(metrics.latest()!.actualPlanner.value, "ollama:codex/gpt-6.1-terra");
  for (const change of [{ modelHealth: "local_fallback" }, { actualDecisionBackend: "local" },
    { resultStatus: "execution_completed_unverified" }, { executionPath: "blocked" }] as const)
    assert.equal(metrics.record({ ...pass, ...change }).passed, false);
  for (const value of ["private notes", "sk-private", "openai:sk-private", "https://private", "ollama:token-private"]) {
    const bad = metrics.record({ ...pass, actualPlanner: value, actualDecisionBackend: value,
      executionPath: value, resultStatus: value, modelHealth: value } as DesktopQaSample);
    for (const key of ["actualPlanner", "actualDecisionBackend", "executionPath", "resultStatus", "modelHealth"] as const)
      assert.deepEqual(bad[key], { value: null, source: "unavailable" });
    assert.doesNotMatch(JSON.stringify(bad), /private/);
  }
});

test("all ten results, eight model states and known failure reasons survive normalization", () => {
  const metrics = new DesktopQaMetrics();
  for (const resultStatus of ["passed", "failed", "needs_user_input", "blocked_by_permission", "blocked_by_quota",
    "blocked_by_confirmation", "execution_completed_unverified", "stopped_no_progress", "target_unavailable", "cancelled"] as const)
    assert.equal(metrics.record({ ...pass, resultStatus }).resultStatus.value, resultStatus);
  for (const modelHealth of ["available", "rate_limited", "quota_exhausted", "authentication_failed",
    "timeout", "provider_unavailable", "local_fallback", "unknown"] as const)
    assert.equal(metrics.record({ passed: false, modelHealth }).modelHealth.value, modelHealth);
  for (const executionPath of ["official-table", "verified-pixel", "explore", "blocked"] as const)
    assert.equal(metrics.record({ passed: false, executionPath }).executionPath.value, executionPath);
  for (const failureReason of ["quota-exhausted", "rate-limited", "stopped-no-progress", "target-unavailable",
    "blocked-by-confirmation", "blocked-by-permission", "execution-completed-unverified", "reconciliation-required",
    "scroll-no-change", "privacy-masked", "version-upgraded", "settle-timeout"]) {
    assert.equal(metrics.record({ passed: false, failureReason }).failureReason, failureReason);
    assert.equal(metrics.summary().failureReasonCounts[failureReason], 1);
  }
});
