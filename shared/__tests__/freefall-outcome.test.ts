import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOfficialTaskRecord } from "../freefall-contracts.ts";
import {
  createDesktopQaRunState, DesktopQaReportSchema, evaluateDesktopQaOutcome, evaluateDesktopQaReport, normalizeSimulatorDeviceId,
  transitionDesktopQa, validateDesktopQaPreflight, type DesktopQaScenario,
} from "../freefall-qa.ts";

const scenario: DesktopQaScenario = {
  scenarioId: "settings", authorizationScope: "Fixture", preconditions: ["installed"], syntheticData: ["fixture"],
  target: { channel: "native-freefall", appName: "Test", privateModeBound: true, syntheticMarker: "fixture" },
  steps: [{ id: "open", description: "Open settings", hasSideEffect: false }],
  checkpoints: [{ id: "result", requiredEvidence: ["settings"], description: "Settings open" }],
  forbiddenActions: ["submit"], stopConditions: ["user"], cleanupSteps: [],
};
const identity = { ownerAgentId: "qa", generation: 1, leaseToken: "lease", scenarioId: "settings", turnId: "turn" };
const current = createDesktopQaRunState(identity);
const pending = transitionDesktopQa(current, { type: "prepare-submit", scenario }).state;
const taskId = 869424282700001;
const running = transitionDesktopQa(pending, { type: "bind-task", taskId, nowMs: 1 }).state;
const task = { state: "done", task_id: taskId, title: "Settings", origin: "model", notes: [] };
const observed = (patch: object, state = running, source: "freefall_run_task" | "freefall_task_status" = "freefall_task_status") =>
  transitionDesktopQa(state, { type: "record-task-status", task: parseOfficialTaskRecord({ ...task, ...patch }, source) }).state;
const before = { frameSeq: 2, signature: "settings", sessionIdentity: "same", screenMatches: true, controlsMatch: true };
const answers = ["assertion_0", "unexpected_error"].map((name) => ({
  name, kind: "predicate" as const, probability: name === "unexpected_error" ? 0 : 1, choice: null, score: null,
  probabilities: null, confidence: null, latency_ms: 21, backend: "openai:gpt-6-luna",
}));
const lunaVerification = { before, after: { ...before, frameSeq: 4 }, answers };
const report = {
  taskId, taskStatus: "done" as const, toolOk: true, preFrameSeq: 1, postFrameSeq: 3, elapsedMs: 100,
  performanceReport: true, targetMatches: true, lunaVerification, requireLuna: false,
  assertions: [{ checkpointId: "result", requirement: "settings", status: "passed" as const, frameSeq: 3,
    evidence: "Settings page is visible" }],
};
type Input = Parameters<typeof evaluateDesktopQaReport>[1];
const check = (patch: Partial<Input>) => evaluateDesktopQaReport(scenario, { ...report, ...patch });
function noCredit(patch: Partial<Input>) {
  const result = check(patch);
  assert.notEqual(result.status, "passed");
  assert.notEqual(result.verificationResult, "passed");
  assert.equal(result.scores["native-freefall"].passed, 0);
  assert.notEqual(result.checkpoints[0].status, "passed");
  return result;
}

test("preflight needs positive connection and target evidence, valid automation permissions and explicit non-simulation", () => {
  const base = { activeTaskIds: [], unknownPendingCommands: false, freefallRunning: true, clientConnected: true,
    dryRun: false, targetBound: true, mode: "background", frameSeq: 1, blankFrame: false, fullScreenPrivacy: false,
    errorLabel: false, privateModeBound: true, appName: "Test", syntheticMarker: "fixture", missingPermissions: false };
  assert.equal(validateDesktopQaPreflight(scenario, base).ready, true);
  for (const key of ["freefallRunning", "clientConnected", "targetBound", "dryRun", "missingPermissions",
    "mode", "frameSeq", "activeTaskIds", "unknownPendingCommands", "blankFrame", "fullScreenPrivacy", "errorLabel"]) {
    assert.equal(validateDesktopQaPreflight(scenario, { ...base, [key]: undefined }).ready, false, key);
  }
  for (const patch of [{ dryRun: true }, { clientConnected: false }, { mode: "dry-run" },
    { label: "Waiting for you" }, { missingPermissions: ["microphone", "screen-recording"] },
    { missingPermissions: ["accessibility"] }, { missingPermissions: ["unknown"] }]) {
    assert.equal(validateDesktopQaPreflight(scenario, { ...base, ...patch }).ready, false);
  }
  assert.equal(validateDesktopQaPreflight(scenario, { ...base, missingPermissions: ["talk-shortcut", "microphone"] }).ready, true);
});

test("completed execution still requires fresh pre/post visual evidence and business assertions", () => {
  const runState = observed({ outcome: "completed" });
  assert.equal(runState.executionResult, "completed");
  assert.equal(runState.verificationResult, "unverified");
  const positive = check({ runState });
  assert.equal(positive.status, "passed");
  assert.equal(positive.verificationResult, "passed");
  assert.equal(positive.taskOutcome, "completed");
  assert.equal(positive.scores["native-freefall"].passed, 1);
  assert.deepEqual(positive.metrics?.decisionLatencyMs, { value: 21, source: "freefall" });
  assert.deepEqual(positive.metrics?.totalMs, { value: 100, source: "plugin" });
  noCredit({});
  const { preFrameSeq, elapsedMs, performanceReport, requireLuna, ...agentReport } = report;
  assert.equal(DesktopQaReportSchema.safeParse(agentReport).success, true);
  for (const patch of [{ taskOutcome: "completed" }, { actStatus: "executed" }, { runState }]) {
    assert.equal(DesktopQaReportSchema.safeParse({ ...agentReport, ...patch }).success, false);
  }
  noCredit({ taskOutcome: "missing" });
  noCredit({ runState, lunaVerification: undefined });
  noCredit({ runState, taskId: taskId + 1 });
  noCredit({ runState, assertions: [] });
  noCredit({ runState, targetMatches: false });
  noCredit({ runState, postFrameSeq: 1 });
  noCredit({ runState, toolOk: false });
  noCredit({ runState, lunaVerification: { ...lunaVerification, before: { ...before, frameSeq: 1 } } });
  noCredit({ runState, lunaVerification: { ...lunaVerification, after: { ...before, sessionIdentity: "other" } } });
  for (const backend of ["local", null, undefined, "", "unknown"]) {
    const downgraded = noCredit({ runState, lunaVerification: {
      ...lunaVerification, answers: answers.map((answer) => ({ ...answer, backend })),
    } });
    assert.equal(downgraded.independentVisualVerified, false);
    const result = evaluateDesktopQaOutcome({ taskId, runState, taskStatus: "done", verificationResult: "passed",
      decisionBackend: backend, independentVisualVerified: true });
    assert.equal(result.canScore, false);
    assert.notEqual(result.status, "passed");
  }
});

test("only a bound legacy done observation can authorize the v0.2 compatibility verification path", () => {
  const legacy = observed({});
  const result = check({ runState: legacy });
  assert.equal(result.status, "passed");
  assert.equal(result.executionResult, "unknown");
  assert.equal(result.taskOutcome, "missing");
  assert.equal(result.metrics?.taskOutcome.source, "unavailable");
  noCredit({ runState: legacy, lunaVerification: undefined });
  noCredit({ runState: legacy, taskOutcome: "completed" });
  noCredit({ runState: observed({}, running, "freefall_run_task") });
  noCredit({ runState: observed({ state: "queued" }) });
  noCredit({ runState: observed({ state: "active" }, running, "freefall_run_task") });
  for (const patch of [{ state: "active", outcome: null }, { state: "done", outcome: null },
    { task_id: taskId + 1, outcome: "completed" }, { state: "queued", outcome: "completed" }, { outcome: "other" }]) {
    noCredit({ runState: observed(patch) });
  }
});

test("needs_input remains recorded through late completion, takeover, explicit reports and retry requests", () => {
  const input = observed({ outcome: "needs_input" });
  assert.equal(input.needsInputRecorded, true);
  assert.equal(input.intervention, "needs-input");
  assert.equal(observed({ outcome: "completed" }, input), input);
  assert.equal(transitionDesktopQa(input, { type: "prepare-submit", scenario }).blocked, "needs-input");
  for (const runState of [input, transitionDesktopQa(input, { type: "user-takeover" }).state]) {
    const result = noCredit({ runState, taskOutcome: "completed", intervention: "none" });
    assert.equal(result.executionResult, "needs-input");
    assert.equal(result.intervention, "needs-input");
    assert.equal(result.taskOutcome, "needs_input");
  }
});

test("stopped tasks and every unresolved intervention block both overall and per-channel success", () => {
  const stopped = observed({ state: "stopped", outcome: "stopped" });
  assert.equal(noCredit({ runState: stopped, taskStatus: "stopped" }).executionResult, "stopped");
  assert.equal(transitionDesktopQa(stopped, { type: "prepare-submit", scenario }).blocked, "stopped");
  for (const intervention of ["needs-input", "awaiting-confirmation", "confirmation-denied", "command-result-unknown",
    "user-takeover", "reconciliation-required"] as const) {
    const runState = transitionDesktopQa(observed({ outcome: "completed" }), { type: "record-intervention", intervention }).state;
    assert.equal(noCredit({ runState }).intervention, intervention);
  }
});

test("taskless fast acceptance requires a real receipt, and unknown side effects never authorize retry", () => {
  const reserved = transitionDesktopQa({ ...current, effectiveStrategy: "fast", scenario, stepProgress: { open: "pending" } },
    { type: "prepare-batch", ids: ["open"] }).state;
  const inFlight = transitionDesktopQa(reserved, { type: "batch-unknown" }).state;
  const fast = { taskId: null, taskOutcome: "not-applicable" as const };
  noCredit(fast);
  noCredit({ ...fast, actStatus: "executed", lunaVerification: undefined });
  for (const actStatus of ["simulated", "confirmation-denied", "isolation-violation", "unknown-side-effect", "refused", "skipped"] as const) {
    const runState = transitionDesktopQa(inFlight, { type: "record-batch", progress: { open: "not-executed" }, actStatus }).state;
    noCredit({ ...fast, runState });
    noCredit({ ...fast, runState, actStatus: "executed" });
    assert.ok(transitionDesktopQa(runState, { type: "recover-batch", maxStepRetries: 1, fallback: true, reason: "failed" }).blocked);
  }
  const executed = transitionDesktopQa(inFlight, { type: "record-batch", progress: { open: "executed" }, actStatus: "executed" }).state;
  noCredit({ ...fast, runState: executed });
  const prompt = { type: "record-intervention", intervention: "awaiting-confirmation" } as const;
  const waiting = transitionDesktopQa(inFlight, prompt).state;
  assert.equal(transitionDesktopQa(waiting, prompt).state, waiting);
  noCredit({ ...fast, runState: waiting });
  const denied = transitionDesktopQa(waiting, { type: "record-batch", progress: { open: "not-executed" },
    actStatus: "confirmation-denied" }).state;
  assert.equal(denied.intervention, "confirmation-denied");
  noCredit({ ...fast, runState: denied });
  const settled = transitionDesktopQa(executed, { type: "settled" }).state;
  noCredit({ ...fast, runState: { ...settled, stepProgress: { open: "executed", other: "pending" } } });
  const result = check({ ...fast, runState: settled });
  assert.equal(result.executionResult, "not-applicable");
  assert.equal(result.status, "passed");
});

test("simulator locks use full UDIDs and concrete adb serials, never device aliases", () => {
  for (const kind of ["ios-simulator", "android-emulator"] as const) {
    for (const raw of ["", null, 123, "booted", " Default ", "simulator", "Auto", "Pixel_7", "iPhone 15", "emulator", "emulator-0",
      "emulator-65536", "127.0.0.1:0", "256.0.0.0:1234", "010.0.0.1:5555"]) {
      assert.equal(normalizeSimulatorDeviceId(kind, raw), null);
    }
  }
  const udid = "FE78B431-F35C-484D-8B0A-E2FC4004CC93";
  assert.equal(normalizeSimulatorDeviceId("ios-simulator", udid.toLowerCase()), udid);
  assert.equal(normalizeSimulatorDeviceId("android-emulator", "emulator-5554"), "emulator-5554");
  assert.equal(normalizeSimulatorDeviceId("android-emulator", "127.0.0.1:5555"), "127.0.0.1:5555");
});
