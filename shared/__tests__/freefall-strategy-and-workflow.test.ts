import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DESKTOP_QA_SETTINGS } from "../desktop-qa-settings.ts";
import {
  buildBatchVerificationQuestions, buildDesktopQaPerformanceSummary, DesktopQaMetricsSchema,
  evaluateFrameProgress, evaluateLunaBatchVerification, nextSettleDelay, requiredFreefallTools,
  selectDesktopQaStrategy, validateScopedFreefallCapabilities, type FrameProgress,
} from "../freefall-strategy.ts";
import {
  extractCandidateWorkflowFromExplore, invalidateWorkflowSteps, resolveWorkflowBatchFromAxTable,
  sanitizeWorkflowForStorage, type AxTableSnapshot, type ReusableQaWorkflow,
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
  const answers = questions.map(({ name }) => ({ name, latency_ms: 405, probability: name === "unexpected_error" ? 0.1 : 0.9 }));
  const verify = (values = answers, after = before) => evaluateLunaBatchVerification(questions, { before, after, answers: values });
  assert.deepEqual(verify(), { status: "passed", latencyMs: 405 });
  assert.equal(verify(answers.slice(1)).status, "needsReview");
  assert.equal(verify([answers[0], answers[0], answers[2]]).status, "needsReview");
  assert.equal(verify([{ ...answers[0], probability: 0.89 }, ...answers.slice(1)]).status, "needsReview");
  assert.equal(verify(answers.map((a) => ({ ...a, probability: 0.95 }))).status, "failed");
  assert.equal(verify(answers, { ...before, controlsMatch: false }).status, "conflict");
  assert.equal(verify(answers, { ...before, frameSeq: 43 }).status, "conflict");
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
  assert.deepEqual(invalidateWorkflowSteps(workflow, { pageSignature: "new", stepId: "input" }).invalidSteps, ["input","send"]);
  assert.equal(invalidateWorkflowSteps(workflow, { appVersion: "2" }).invalidSteps.length, 3);
  const proof = workflow.steps.map(({ id, expectedState }, frameSeq) => ({ id, expectedState, observed: true as const, frameSeq }));
  assert.equal(extractCandidateWorkflowFromExplore(workflow, proof.slice(1)), null);
  assert.equal(extractCandidateWorkflowFromExplore(workflow, proof.reverse()), null);
  assert.equal(extractCandidateWorkflowFromExplore(workflow, proof.reverse())?.successCount, 0);
});
