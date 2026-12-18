import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DESKTOP_QA_SETTINGS } from "../desktop-qa-settings.ts";
import {
  buildBatchVerificationQuestions, buildDesktopQaPerformanceSummary, DesktopQaMetricsSchema,
  evaluateFrameProgress, evaluateLunaBatchVerification, nextSettleDelay, requiredFreefallTools,
  resolveRunTaskDeciderParam, selectDesktopQaStrategy, validateScopedFreefallCapabilities, type FrameProgress,
} from "../freefall-strategy.ts";
import {
  extractCandidateWorkflowFromExplore, invalidateWorkflowSteps, resolveWorkflowBatchFromAxTable,
  recordWorkflowExecution, sanitizeWorkflowForStorage, type AxTableSnapshot, type ReusableQaWorkflow,
} from "../freefall-workflow.ts";
import { validateFreefallCapabilities } from "../freefall-qa.ts";

const policy = { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true };
const route = { routeId: "one", sessionIdentity: "s", tools: [...requiredFreefallTools, "freefall_act"] };
const proof = { routeId: "one", sessionIdentity: "s", axAdapterReady: true, sameSessionBound: true,
  targetBound: true, tableConsistentOnSubmit: true };

test("discovery groups by both route and session, and a complete MCP tool list alone never proves AX", () => {
  const first = { ...route, tools: route.tools.slice(0, 3) };
  const second = { ...route, tools: route.tools.slice(3).map((name) => ({ name: "freefall__" + name, via: "run_code" as const })) };
  assert.equal(validateFreefallCapabilities([...first.tools, ...second.tools]).ready, false);
  for (const override of [{ routeId: "two" }, { sessionIdentity: "another" }]) {
    const scoped = validateScopedFreefallCapabilities({ routes: [first, { ...second, ...override }] }, proof);
    assert.equal(scoped.exploreReady, false);
    assert.equal(scoped.fastActReady, false);
  }
  const snapshot = { routes: [first, second] };
  assert.equal(validateScopedFreefallCapabilities(snapshot).exploreReady, true);
  assert.equal(validateScopedFreefallCapabilities(snapshot).fastActReady, false);
  assert.equal(validateScopedFreefallCapabilities(snapshot, proof).fastActReady, true);
  for (const override of [{ routeId: "other" }, { sessionIdentity: "s2" }, { targetBound: false },
    { axAdapterReady: false }, { tableConsistentOnSubmit: false }, { sameSessionBound: false }]) {
    assert.equal(validateScopedFreefallCapabilities(snapshot, { ...proof, ...override }).fastActReady, false);
  }
});

test("strategy matrix selects only safe runnable paths", () => {
  const input = { desktopQA: policy, capabilities: { exploreReady: true, fastActReady: true }, preflight: { ready: true },
    validSemanticPlan: true, workflowVerified: true };
  const select = (patch: Partial<typeof input> = {}) => selectDesktopQaStrategy({ ...input, ...patch });
  assert.deepEqual(select(), { requestedStrategy: "hybrid", effectiveStrategy: "fast", batchActionsAllowed: true,
    workflowCandidateUsed: true, fallbackReason: null });
  assert.equal(select({ workflowVerified: false }).fallbackReason, "workflow-miss");
  assert.equal(selectDesktopQaStrategy({ ...input, workflowInvalid: true }).fallbackReason, "workflow-invalid");
  assert.equal(select({ preflight: { ready: false } }).effectiveStrategy, "blocked");
  assert.equal(select({ desktopQA: { ...policy, strategy: "explore" } }).effectiveStrategy, "explore");
  const fast = { ...policy, strategy: "fast" as const };
  assert.equal(select({ desktopQA: fast, workflowVerified: false }).effectiveStrategy, "fast");
  assert.equal(select({ desktopQA: fast, validSemanticPlan: false }).fallbackReason, "missing-semantic-plan");
  assert.equal(select({ desktopQA: { ...fast, batchActions: false } }).fallbackReason, "batch-disabled");
  assert.equal(select({ desktopQA: fast, capabilities: { exploreReady: true, fastActReady: false } }).fallbackReason, "ax-table-unavailable");
  assert.equal(select({ capabilities: { exploreReady: false, fastActReady: false } }).effectiveStrategy, "blocked");
});

test("monotonic settling ignores heartbeats, resets on semantic changes, and stops at deadline", () => {
  let time = 0;
  const clock = () => time;
  const seed = { startedAt: 0, initialFrameSeq: 1, initialSignature: "initial" };
  let progress: FrameProgress = seed;
  const frame = { frameSeq: 2, signature: "initial", expectedStateReached: true, appValid: true, windowValid: true, targetValid: true };
  const advance = (at: number, signature: string, expectedStateReached = true) => {
    time = at;
    progress = evaluateFrameProgress(progress, { ...frame, frameSeq: at, signature, expectedStateReached }, policy, clock);
  };
  assert.equal(nextSettleDelay(progress, policy, clock), 80);
  advance(80, "initial");
  assert.equal(progress.stableSince, undefined);
  advance(160, "spinner", false);
  assert.equal(progress.stableSince, undefined);
  advance(240, "result");
  advance(560, "second");
  assert.equal(progress.stableSince, 560);
  advance(880, "second");
  assert.equal(progress.stable, false);
  assert.equal(nextSettleDelay(progress, policy, clock), 30);
  assert.equal(nextSettleDelay(progress, { ...policy, adaptiveWait: false }, clock), 80);
  advance(910, "second");
  assert.equal(progress.stable, true);
  assert.equal(nextSettleDelay(progress, policy, clock), 0);
  assert.equal(evaluateFrameProgress(seed, { ...frame, windowValid: false }, policy, clock).blocked, "stale_target");
  assert.equal(evaluateFrameProgress(seed, { ...frame, userTakeover: true }, policy, clock).blocked, "user-takeover");
  assert.equal(evaluateFrameProgress(seed, frame, policy, () => 3000).timedOut, true);
});

test("one Luna batch has one measured duration and requires consistent views and complete predicate answers", () => {
  const questions = buildBatchVerificationQuestions(["title", "state"]);
  const before = { signature: "done", frameSeq: 42, screenMatches: true, controlsMatch: true };
  const answers = questions.map(({ name }) => ({ name, backend: "openai:gpt-6-luna", latency_ms: 405, probability: name === "unexpected_error" ? 0.1 : 0.9 }));
  const verify = (values = answers, after = before) => evaluateLunaBatchVerification(questions, { before, after, answers: values });
  assert.deepEqual(verify(), { status: "passed", latencyMs: 405, backend: "openai:gpt-6-luna", independentVisualVerified: true });
  assert.equal(verify(answers.slice(1)).status, "needsReview");
  assert.equal(verify([answers[0], answers[0], answers[2]]).status, "needsReview");
  assert.equal(verify([{ ...answers[0], probability: 0.89 }, ...answers.slice(1)]).status, "needsReview");
  assert.equal(verify(answers.map((a) => ({ ...a, probability: 0.95 }))).status, "failed");
  assert.equal(verify(answers, { ...before, controlsMatch: false }).status, "conflict");
  assert.equal(verify(answers, { ...before, frameSeq: 43 }).status, "passed");
  assert.equal(verify(answers, { ...before, signature: "other" }).status, "conflict");
  const summary = buildDesktopQaPerformanceSummary({ lunaDecisionMs: { value: verify().latencyMs!, source: "freefall" } });
  assert.deepEqual(summary.freefallInternalPlanTurns, { source: "unavailable", value: null });
  assert.equal(summary.lunaDecisionMs.value, 405);
  assert.equal(DesktopQaMetricsSchema.safeParse({ ...summary, mcpCallCount: { source: "unavailable", value: 0 } }).success, false);
});

const locator = { role: "AXTextField", label: "Query" };
const workflow: ReusableQaWorkflow = {
  schemaVersion: 1, workflowId: "search", workflowVersion: 1, scopeKey: "workspace", channel: "native-freefall",
  bundleId: "test.fixture", appVersion: "1", pageSignature: "start", preconditions: ["empty"], assertions: ["visible"],
  steps: [
    { id: "focus", semanticLocator: locator, operation: "focus", expectedState: "focused", hasSideEffect: false },
    { id: "input", semanticLocator: locator, operation: "type", parameterRef: "query", expectedState: "typed",
      hasSideEffect: false, endsBatch: true },
    { id: "send", semanticLocator: { role: "AXButton" }, operation: "press", expectedState: "sent", hasSideEffect: true },
  ], settlePolicy: { settleMs: 350, framePollMs: 80, frameTimeoutMs: 3000, adaptiveWait: true },
  lastDurationMs: null, successCount: 1, failureCount: 0, lastVerifiedAt: 42, invalidSteps: [],
};
test("semantic resolver binds to the exact live table, folds redundant focus, and stops before new controls", () => {
  const table: AxTableSnapshot = { sessionId: "s", targetBundleId: "test.fixture", processIdentity: "p", windowId: "w",
    tableId: "t", frameSeq: 1, signature: "start", captureMode: "private", frameSize: { width: 800, height: 600 },
    elements: [{ ...locator, enabled: true, index: 7 }] };
  const params = [{ ref: "query", value: 'a"b' }];
  const resolve = (snapshot = table, steps = workflow.steps) => resolveWorkflowBatchFromAxTable(steps, snapshot, table, params);
  assert.deepEqual(resolve(), { ok: true, lines: ['type #7 ' + JSON.stringify(params[0].value)], groups: [["focus", "input"]] });
  for (const patch of [{ sessionId: "2" }, { targetBundleId: "other" }, { tableId: "2" }, { windowId: "other" },
    { frameSeq: 2 }, { processIdentity: "new" }, { elements: [{ ...table.elements[0], enabled: false }] }]) {
    assert.deepEqual(resolve({ ...table, ...patch }), { ok: false, reason: "stale_target", stepId: "focus" });
  }
  assert.deepEqual(resolve({ ...table, elements: [...table.elements, ...table.elements] }),
    { ok: false, reason: "ambiguous_target", stepId: "focus" });
  assert.deepEqual(resolve(table, workflow.steps.map((step) => ({ ...step, endsBatch: false }))),
    { ok: false, reason: "stale_target", stepId: "send" });
});

test("storage whitelist rejects transient identifiers, credentials, captures and arbitrary task fields", () => {
  assert.deepEqual(sanitizeWorkflowForStorage(workflow), workflow);
  for (const value of ["#42", "17,42", "token", "password", "api key", "sk-private", "a@example.test",
    "+1234567890", "data:image/png;base64,abc", "截图", "213x42"]) {
    assert.equal(sanitizeWorkflowForStorage({ ...workflow, steps: [{ ...workflow.steps[0], semanticLocator: { ...locator, title: value } }] }), null);
  }
  for (const extra of [{ text: "raw task" }, { screenshot: "data" }, { x: 1, y: 2 }, { parameters: ["private"] }]) {
    assert.equal(sanitizeWorkflowForStorage({ ...workflow, ...extra }), null);
  }
  assert.deepEqual(invalidateWorkflowSteps(workflow, { pageSignature: "new", stepId: "input" }).invalidSteps, ["input"]);
  assert.equal(invalidateWorkflowSteps(workflow, { appVersion: "2" }).invalidSteps.length, 3);
  const proof = workflow.steps.map(({ id, expectedState }, frameSeq) => ({ id, expectedState, observed: true as const, frameSeq }));
  assert.equal(extractCandidateWorkflowFromExplore(workflow, proof.slice(1)), null);
  assert.equal(extractCandidateWorkflowFromExplore(workflow, proof.reverse()), null);
  assert.equal(extractCandidateWorkflowFromExplore(workflow, proof.reverse())?.successCount, 0);
});

test("static heartbeats prove liveness and settle idempotent actions only when the expected state is observed", () => {
  const seed = { startedAt: 0, initialFrameSeq: 10, initialSignature: "panel", sessionIdentity: "one" };
  const frame = { frameSeq: 11, signature: "panel", sessionIdentity: "one", appValid: true, windowValid: true,
    targetValid: true, expectedStateReached: true };
  const unchanged = evaluateFrameProgress(seed, frame, policy, () => 10);
  assert.equal(unchanged.freshFrameObserved, true);
  assert.equal(unchanged.expectedChangeObserved, false);
  assert.equal(unchanged.stableSince, undefined);
  assert.equal(unchanged.blocked, undefined);
  const first = evaluateFrameProgress({ ...seed, expectChange: false }, frame, policy, () => 10);
  assert.equal(first.stableSince, 10);
  const heartbeat = evaluateFrameProgress(first, { ...frame, frameSeq: 12 }, policy, () => 360);
  assert.equal(heartbeat.stableSince, 10);
  assert.equal(heartbeat.stable, true);
  assert.equal(evaluateFrameProgress({ ...seed, expectChange: false }, { ...frame, expectedStateReached: false },
    policy, () => 10).stableSince, undefined);
  assert.equal(evaluateFrameProgress(seed, { ...frame, signature: "new", expectedChangeObserved: false },
    policy, () => 10).stableSince, undefined);
  assert.equal(evaluateFrameProgress(seed, { ...frame, signature: "different", signatureKind: "content-hash" },
    policy, () => 10).expectedChangeObserved, false);
  assert.equal(evaluateFrameProgress(seed, { ...frame, signature: "12345", signatureKind: "byte-length" },
    policy, () => 10).blocked, "stale_target");
  assert.equal(evaluateFrameProgress(seed, { ...frame, sessionIdentity: "two" }, policy, () => 10).blocked, "stale_target");
});

test("run_task decider parameters respect consent and decide questions never carry a per-call model", () => {
  const decider = "gemini:gemini-decision-2";
  assert.deepEqual(resolveRunTaskDeciderParam(policy, {}), { params: {}, fallbackReason: null });
  assert.deepEqual(resolveRunTaskDeciderParam({ decider }, {}), { params: {}, fallbackReason: "gemini-not-configured" });
  assert.deepEqual(resolveRunTaskDeciderParam({ decider }, { geminiConfigured: true }),
    { params: {}, fallbackReason: "gemini-not-authorized" });
  assert.deepEqual(resolveRunTaskDeciderParam({ decider }, { geminiConfigured: true, geminiAuthorized: true }),
    { params: { decider }, fallbackReason: null });
  assert.deepEqual(resolveRunTaskDeciderParam({ decider: "openai:gpt-6-luna" }, {}),
    { params: { decider: "openai:gpt-6-luna" }, fallbackReason: null });
  for (const question of buildBatchVerificationQuestions(["ok"])) assert.equal("decider" in question, false);
});

test("unavailable AX proof, overlapping phase durations and metrics sources remain explicit", () => {
  const axCapabilities = { axTrusted: true, semanticTreeAvailable: true, targetValidated: true,
    coordinateMappingAvailable: false, freefallElementTableAvailable: true, fastExecutionAvailable: true, failureReason: null };
  const probe = (patch: Partial<typeof axCapabilities>) =>
    validateScopedFreefallCapabilities({ routes: [route] }, { ...proof, axCapabilities: { ...axCapabilities, ...patch } });
  assert.equal(probe({}).axAdapterAvailable, true);
  assert.equal(probe({ coordinateMappingAvailable: true, freefallElementTableAvailable: false }).axAdapterAvailable, false);
  for (const property of ["axTrusted", "semanticTreeAvailable", "targetValidated", "freefallElementTableAvailable", "fastExecutionAvailable"]) {
    assert.equal(probe({ [property]: false }).axAdapterAvailable, false);
  }
  const summary = buildDesktopQaPerformanceSummary({
    planningMs: { value: 400, source: "executor" }, executionMs: { value: 300, source: "executor" },
    totalMs: { value: 500, source: "plugin" }, firstAttemptPassed: { value: false, source: "plugin" },
  });
  assert.equal(summary.totalMs.value, 500);
  assert.equal(summary.firstAttemptPassed.value, false);
  const empty = buildDesktopQaPerformanceSummary({});
  for (const key of ["queueWaitMs", "startupMs", "planningMs", "observationMs", "executionMs", "settleMs",
    "verificationMs", "recoveryMs", "totalMs", "operationToVisibleMs", "operationToVerifiedMs", "freefallTaskMs",
    "plannerTurns", "mcpCalls", "batchCount", "retries", "riskTimeouts", "fallbackCount", "executionStrategy",
    "taskOutcome", "verificationResult", "decisionBackend", "decisionLatencyMs", "decisionTimeouts", "firstAttemptPassed"] as const) {
    assert.deepEqual(empty[key], { value: null, source: "unavailable" });
  }
});

test("v2 locators store normalized constraints only and resolve indexes 1 through 100000 against the live table", () => {
  const window = { role: "AXWindow", title: "Search", normalizedBounds: { x: 0, y: 0, width: 0.8, height: 1 } };
  const semanticLocator = { ...locator, window, hierarchyPath: [{ role: "AXGroup", label: "Find" }],
    relativePosition: { x: 0.2, y: 0.5 }, isOverlay: false, isModal: false };
  const steps = [{ ...workflow.steps[0], semanticLocator, sideEffect: "read-only" as const }];
  const candidate = { ...workflow, steps, schemaVersion: 2 };
  assert.deepEqual(sanitizeWorkflowForStorage(candidate), candidate);
  const resolve = (index: number, isModal = false) => {
    const table: AxTableSnapshot = { sessionId: "s", targetBundleId: "test.fixture", processIdentity: "p", windowId: "w",
      tableId: "t", frameSeq: 1, signature: "start", captureMode: "private", frameSize: { width: 800, height: 600 },
      elements: [{ ...structuredClone(semanticLocator), isModal, index, enabled: true }] };
    return resolveWorkflowBatchFromAxTable(steps, table, table);
  };
  for (const index of [1, 100000]) assert.equal(resolve(index).ok, true);
  for (const index of [0, -1, 1.1, 100001]) assert.equal(resolve(index).ok, false);
  assert.equal(resolve(1, true).ok, false);
  for (const patch of [{ index: 1 }, { value: "private" }, { title: "typed value" }, { role: "AXSecureTextField" },
    { window: { ...window, title: "#1" } }, { hierarchyPath: [{ role: "AXGroup", value: "raw" }] },
    { relativePosition: { x: 35, y: 20 } }, { window: { ...window, normalizedBounds: { x: 0.8, y: 0, width: 0.3, height: 1 } } }]) {
    assert.equal(sanitizeWorkflowForStorage({ ...candidate, steps: [
      { ...steps[0], semanticLocator: { ...semanticLocator, ...patch } },
    ] }), null);
  }
});

test("local invalidation preserves verified prefixes and independent steps, traverses dependencies and bounds history", () => {
  const original = { ...workflow, steps: [
    workflow.steps[0], { ...workflow.steps[1], dependsOn: ["focus"] }, { ...workflow.steps[2], dependsOn: ["input"] },
    { ...workflow.steps[0], id: "independent", dependsOn: ["focus"] },
    { ...workflow.steps[0], id: "receipt", dependsOn: ["send"] },
  ].map((step) => ({ ...step, verificationStatus: "verified" as const })) };
  const invalidated = invalidateWorkflowSteps(original, { stepId: "input" });
  assert.deepEqual(invalidated.invalidSteps, ["input", "send", "receipt"]);
  assert.deepEqual(invalidated.steps.map((step) => step.verificationStatus),
    ["verified", "pending-recovery", "pending-recovery", "verified", "pending-recovery"]);
  assert.equal(original.steps[1].verificationStatus, "verified");
  assert.deepEqual(sanitizeWorkflowForStorage(invalidated), invalidated);
  for (const dependencies of [["input"], ["later"], ["focus", "focus"]]) {
    assert.equal(sanitizeWorkflowForStorage({ ...original, steps: [
      original.steps[0], { ...original.steps[1], dependsOn: dependencies },
    ] }), null);
  }
  let history = workflow;
  for (let i = 1; i <= 21; i++) history = recordWorkflowExecution(history, i !== 1, i);
  assert.equal(history.successRate, 21 / 22);
  assert.deepEqual(history.recentDurationsMs, Array.from({ length: 20 }, (_, i) => i + 2));
  assert.equal(sanitizeWorkflowForStorage({ ...history, recentDurationsMs: Array(21).fill(2) }), null);
});
