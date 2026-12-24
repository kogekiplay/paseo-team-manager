import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { applyDesktopQaPatch, type DesktopQaSettingsPatch, type DesktopQaDeciderProvider } from "../../shared/desktop-qa-settings.ts";
import { classifyFrameHealth } from "../../shared/freefall-frame-health.ts";
import { evaluateBusinessProgress, evaluateScrollResult, type BusinessProgressInput } from "../../shared/freefall-progress.ts";
import { requiredFreefallTools, type evaluateDesktopQaReport } from "../../shared/freefall-qa.ts";
import { resolveRunTaskDeciderParam } from "../../shared/freefall-strategy.ts";
import { checkWorkflowParameters, parseTypedPlaceholder, projectTypedInputLog } from "../../shared/freefall-workflow.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import { parseControlReply } from "../freefall-control-probe.ts";
import type { FreefallHealthReport } from "../freefall-health.ts";
import { FreefallModelHealthService } from "../freefall-model-health.ts";
import type { AxReadResult } from "../macos-ax-reader.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { WorkflowStore } from "../workflow-store.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

const luna = "openai:gpt-6-luna";
const gemini = "gemini:gemini-decision-2";
const app = { appName: "FixtureApp", bundleId: "test.fixture", privateModeBound: true, syntheticMarker: "fixture" };
const scenario = { scenarioId: "search", authorizationScope: "private", preconditions: ["empty"], syntheticData: ["fixture"],
  target: { ...app, channel: "native-freefall", appVersion: "1", pageIdentifier: "search" },
  steps: [{ id: "search", description: "Type fixture once", hasSideEffect: true }],
  checkpoints: [{ id: "end", description: "result", requiredEvidence: ["found"] }],
  forbiddenActions: ["delete"], stopConditions: ["unexpected dialog"], cleanupSteps: [] };
const tools = [...requiredFreefallTools, "freefall_act", "freefall_point", "freefall_set_mode"];
const discovery = { routes: [{ routeId: "magpie", sessionIdentity: "one", tools }] };
const task = { task_id: 123, title: "fixture", origin: "user", notes: [], state: "queued" };
const frame = { ...app, activeTaskIds: [], unknownPendingCommands: false, mode: "background",
  freefallRunning: true, clientConnected: true, targetBound: true, dryRun: false, frameSeq: 1, pageIdentifier: "search",
  blankFrame: false, fullScreenPrivacy: false, errorLabel: false, missingPermissions: ["microphone", "talk-shortcut"] };
const report = { taskStatus: "done", toolOk: true, postFrameSeq: 4, controlsMatch: true, targetMatches: true,
  assertions: [{ checkpointId: "end", requirement: "found", status: "passed", evidence: "fixture", frameSeq: 4 }] };
type Reply = {
  status: string; leaseToken: string; reason: string; phase: string; targetPhase: string; resultStatus: string;
  healthOnly: boolean; recheckPending: boolean;
  stopReason: string; canResubmit: boolean; allowed: boolean; intervention: string; questions: { name: string }[];
  freefallActParams: { lines: string[] }; freefallRunTaskParams: { mode: string; text: string };
  confirmation: { category: string; canAutoApprove: boolean; canBypass: boolean };
  report: ReturnType<typeof evaluateDesktopQaReport>;
};

// Only replace the host, AX and Freefall. Exercise the real flat tool, lease and timeline verification.
function replay(t: TestContext, patch: DesktopQaSettingsPatch = {}, allowedProviders?: () => readonly DesktopQaDeciderProvider[]) {
  let now = 1000;
  const models = new FreefallModelHealthService({ now: () => now, random: () => 0 });
  const health: FreefallHealthReport = {
    enabled: true, status: "checked", platformUnsupported: false, mode: "background", isDryRun: false, healthGeneration: 1,
    installation: { installed: true, appPath: "/fixture", version: "0.3.1", build: "24", bundleId: "ai.freefall.app" },
    control: parseControlReply('{"value":[]}'), privateBinding: "configured", captureMode: "app", privateApp: app.bundleId,
    readiness: { accessibility: true, screenRecording: true, screenFramesSeen: true, formatVersion: 1,
      microphone: "denied", talkShortcutProblem: true, appPath: null, provider: null,
      freshness: "fresh", problems: ["talk-shortcut"], checkedAt: null },
    model: null, provider: null, brainURL: null, configured: { planner: null, decider: null },
    runtime: { planner: null, decider: luna, source: "process" }, lastDecisionBackend: null,
    keys: { gemini: "not-configured", openai: "saved" }, warnings: ["microphone", "talk-shortcut"], blockers: [],
  };
  const ax: AxReadResult = { bundleId: app.bundleId, axTrusted: true, targetValidated: true, semanticTreeAvailable: false,
    freefallElementTableAvailable: false, failureReason: null, pid: 7, launchTime: 100, windowIdentity: "window",
    tree: null, windows: [] };
  const lock = new DesktopQaCoordinator({ now: () => now, modelHealth: models, allowedProviders, reader: { readTree: async () => ({ ...ax }) },
    health: { check: async () => health, clearCache() {} } });
  t.after(() => lock.dispose());
  const settings = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled: true, ...patch });
  const tool = createDesktopQaLockTool(() => settings, "/fixture", lock);
  const agent = { id: "qa", workspaceId: "workspace", parentAgentId: "root", provider: "codex",
    title: "QA", background: false, cwd: "/fixture", metadata: {}, labels: {
      [LABEL_KEYS.role]: "qa", [PARENT_AGENT_ID_LABEL]: "root" } };
  const entries: object[] = [];
  const timeline = { refetch: async () => ({ agentId: agent.id, epoch: "one", projection: "canonical", entries }) };
  const paseo = { agents: { ref: (id: string) => ({ timeline, refresh: async () => ({
    agent: id === "root" ? commanderSnapshot(id) : { ...agent, status: "running" } }) }) } } as unknown as HostPaseoApi;
  lock.onAgentTurnBefore("qa", "turn");
  const calls: string[] = [];
  function emit(name: string, input: object, output: unknown, failed = false, route = "mcp__magpie__freefall__") {
    const seq = entries.length + 1;
    calls.push(name);
    entries.push({ seqStart: seq, seqEnd: seq, turnId: "turn", timestamp: new Date(now += 10).toISOString(),
      item: { type: "tool_call", name: route + "freefall_" + name, status: failed ? "failed" : "completed",
        error: null, detail: { type: "unknown", input, output } } });
  }
  function observe(seq: number, fields: object = {}) {
    emit("observe", {}, { content: [{ type: "text", text: JSON.stringify({ seq, mode: "background", label: "", ...fields }) },
      { type: "image", mimeType: "image/jpeg", data: Buffer.from(seq < 3 ? "initial" : "final").toString("base64") }] });
  }
  let token = "";
  async function call(action: string, args: object = {}) {
    const output = await tool.execute({ action, ...(token && action !== "status" ? { leaseToken: token } : {}), ...args },
      { notifications, agent, paseo, signal: new AbortController().signal });
    const result = output.structuredContent as Reply;
    token = result.leaseToken ?? token;
    return result;
  }
  async function plan(overrides: object = {}) {
    if (!token) assert.equal((await call("acquire", { scenarioId: "search" })).status, "held");
    const preflight = { ...frame, ...overrides };
    emit("tasks", {}, []);
    observe(preflight.frameSeq);
    return call("prepare_plan", { preflight, launchIfNeeded: true, scenario, discovery });
  }
  async function submit(frameSeq = 1) {
    const prepared = await call("prepare_submit", { scenario, preflight: { ...frame, frameSeq }, capabilities: tools });
    assert.equal(prepared.status, "prepared", JSON.stringify(prepared));
    emit("run_task", prepared.freefallRunTaskParams, { result: task });
    assert.equal((await call("bind_task", { taskId: "123" })).status, "held");
    return prepared.freefallRunTaskParams;
  }
  async function start() {
    const planned = await plan();
    assert.equal(planned.status, "planned", JSON.stringify(planned));
    return submit();
  }
  function terminal(fields: object = { outcome: "completed" }) {
    emit("task_status", { id: 123 }, { ...task, state: "done", ...fields });
    return call("sync_task");
  }
  async function verify(backends: string[] = [luna], mask: boolean | "after" = false) {
    const permit = await call("prepare_verification");
    assert.ok(permit.allowed, JSON.stringify(permit));
    observe(3, mask === true ? { privacy_masked: true, mask_covers_assertion: true } : {});
    emit("decide", { questions: permit.questions }, permit.questions.map(({ name }, index) => ({
      name, kind: "predicate", probability: name === "unexpected_error" ? 0.01 : 0.99,
      latency_ms: 40, backend: backends[index % backends.length], score: null, choice: null, probabilities: null, confidence: null })));
    observe(4, mask === "after" ? { privacy_masked: true } : {});
    return (await call("verify", { report })).report;
  }
  return { lock, health, ax, models, calls, call, emit, observe, plan, submit, start, terminal, verify,
    advance: (ms: number) => { now += ms; } };
}

function stopped(f: ReturnType<typeof replay>) {
  Object.assign(f.ax, { failureReason: "target-not-running", targetValidated: false, pid: null,
    launchTime: null, windowIdentity: null });
}

test("idle coordinator distinguishes reachable MCP, an unverified route and a disconnected running app", async t => {
  const f = replay(t);
  Object.assign(f.health.control, { appProcessRunning: true, mcpPortMatches: true });
  assert.partialDeepStrictEqual(await f.lock.getStatus({ detailVersion: 2 }), {
    enabled: true, lock: { state: "idle" },
    health: { blockedReason: null, freefallRunning: true, clientConnected: true, mcpAvailable: true,
      routeVerified: false, targetVerified: false },
    v2: { executionCapabilities: { executionPath: "explore" } },
  });
  f.health.control.clientConnected = false;
  f.advance(3001);
  assert.partialDeepStrictEqual(await f.lock.getStatus({ detailVersion: 2 }), {
    health: { blockedReason: "disconnected", freefallRunning: true, clientConnected: false, mcpAvailable: false },
    v2: { executionCapabilities: { executionPath: "blocked" } },
  });
});

test("launch audits every call before open, including additional actions and foreign read routes", async t => {
  for (const name of ["run_task", "point", "set_mode", "act", "observe"]) {
    const f = replay(t);
    const running = { ...f.ax };
    stopped(f);
    const launch = await f.plan({ targetBound: false });
    f.emit(name, {}, {}, false, name === "observe" ? "mcp__freefall__" : undefined);
    f.emit("act", launch.freefallActParams, ["open FixtureApp (ok)"]);
    Object.assign(f.ax, running);
    assert.partialDeepStrictEqual(await f.plan({ frameSeq: 2 }), {
      status: "blocked", reason: "reconciliation-required", canResubmit: false,
    });
  }
});

test("preflight and terminal failures each contribute one sample with a specific reason", async t => {
  for (const failure of ["permission-missing", "target-mismatch", "invalid-frame", "cancelled", "quota-exhausted"]) {
    const f = replay(t);
    if (failure === "permission-missing") f.health.readiness.accessibility = false;
    if (failure === "target-mismatch") f.health.privateApp = "other.app";
    if (failure === "quota-exhausted") {
      f.health.runtime.planner = "ollama:codex/gpt-6.1-terra";
      f.models.record({ service: "planner", provider: "ollama", model: "codex/gpt-6.1-terra", healthGeneration: 1 },
        { source: "planner", errorCode: "insufficient_quota" });
    }
    const planned = await f.plan({ blankFrame: failure === "invalid-frame" });
    if (failure === "quota-exhausted") {
      assert.equal((await f.call("prepare_submit", { scenario, preflight: frame, capabilities: tools })).reason, failure);
    } else if (failure !== "cancelled") assert.equal(planned.reason, failure);
    const release = await f.call("release", failure === "cancelled" ? { reason: failure } : {});
    const summary = await f.lock.getStatus({ detailVersion: 2 });
    assert.ok(summary.enabled);
    assert.equal(summary.metrics?.sampleCount, 1, failure);
    assert.equal(summary.metrics?.lastFailureReason, failure);
    assert.equal(summary.metrics?.lastResultStatus, release.report.resultStatus);
  }
});

test("01 · launch alone, wait for the new window and page, then authorize input", async t => {
  const f = replay(t);
  const running = { ...f.ax };
  stopped(f);
  const launch = await f.plan({ targetBound: false });
  assert.partialDeepStrictEqual(launch, { status: "launching", endsBatch: true, allowInput: false,
    allowForeground: false, freefallActParams: { lines: ["open FixtureApp"] } });
  f.emit("tasks", {}, []);
  f.observe(1);
  f.emit("act", launch.freefallActParams, ["open FixtureApp (ok)"]);
  assert.equal((await f.plan({ frameSeq: 2, targetBound: false })).targetPhase, "waiting-window");
  Object.assign(f.ax, running);
  assert.equal((await f.plan({ frameSeq: 3, pageIdentifier: "splash" })).targetPhase, "waiting-page");
  assert.equal(f.calls.includes("run_task"), false);
  assert.equal((await f.plan({ frameSeq: 4 })).targetPhase, "ready");
  assert.match((await f.submit(4)).text, /Type fixture once/);
  assert.equal(f.calls.filter(n => n === "act").length, 1);
});

test("02 · failed launch and timeout stop with target_unavailable and zero input", async t => {
  for (const outcome of ["open_not_found", "ok", null]) {
    const f = replay(t);
    stopped(f);
    const launch = await f.plan({ targetBound: false });
    if (outcome) f.emit("act", launch.freefallActParams, ["open FixtureApp (" + outcome + ")"]);
    f.advance(5000);
    assert.equal((await f.plan({ frameSeq: 2 })).status, "blocked");
    assert.equal((await f.call("release")).report.resultStatus, "target_unavailable");
    assert.partialDeepStrictEqual(await f.lock.getStatus({ detailVersion: 2 }), {
      metrics: { sampleCount: 1, lastFailureReason: outcome === "open_not_found" ? "target-mismatch" : "timeout" },
    });
    assert.deepEqual(f.calls.filter(n => ["run_task", "act"].includes(n)), outcome ? ["act"] : []);
  }
});

test("03 · running instance skips open, a reused PID with a new launch time invalidates the binding", async t => {
  const f = replay(t);
  assert.equal((await f.plan()).targetPhase, "ready");
  f.ax.launchTime = 101;
  const submit = await f.call("prepare_submit", { preflight: frame, scenario, capabilities: tools });
  assert.equal(submit.status, "blocked");
  assert.equal(f.calls.includes("act"), false);
  assert.equal(f.calls.includes("run_task"), false);
});

test("native reader requires a verifiable bundle and drops a binding on any later omission or mismatch", async t => {
  const f = replay(t);
  f.health.privateApp = app.appName;
  await f.call("acquire", { scenarioId: "search" });
  f.emit("tasks", {}, []);
  f.observe(1);
  const preflight = { ...frame, bundleId: undefined };
  const noBundle = { ...scenario, target: { ...scenario.target, bundleId: undefined } };
  assert.equal((await f.call("prepare_plan", { preflight, scenario: noBundle, discovery })).reason, "target-unavailable");
  assert.equal((await f.call("status")).targetPhase, "lost");
  const fromScenario = replay(t);
  stopped(fromScenario);
  assert.equal((await fromScenario.plan({ bundleId: undefined, targetBound: false })).status, "launching");
  for (const bundleId of [undefined, "other.app"]) {
    const bound = replay(t);
    bound.health.privateApp = app.appName;
    assert.equal((await bound.plan()).targetPhase, "ready");
    const result = await bound.call("prepare_submit", { scenario, preflight: { ...frame, bundleId }, capabilities: tools });
    assert.equal(result.reason, "target-unavailable");
    assert.equal((await bound.call("status")).targetPhase, "lost");
    assert.equal(bound.calls.includes("run_task"), false);
  }
});

const action: BusinessProgressInput = { stepId: "step", operation: "type", semanticTarget: "search",
  parameterFeature: { kind: "text", valueRef: "query" }, beforeState: {}, afterState: {},
  expectedTransition: "results", effectStatus: "executed" };

test("04 · repeated type, drawing, open, completed steps and three refusals cannot resubmit", async t => {
  for (const operation of ["type", "draw", "open", "press"] as const) {
    const first = evaluateBusinessProgress({ ...action, operation });
    assert.ok(evaluateBusinessProgress({ ...action, operation }, [first.record]).shouldStop);
  }
  const refused = { ...action, effectStatus: "not-executed" as const, allRefused: true };
  const one = evaluateBusinessProgress(refused);
  const two = evaluateBusinessProgress(refused, [one.record]);
  assert.equal(two.shouldStop, false);
  assert.equal(evaluateBusinessProgress(refused, [one.record, two.record]).stopReason, "all-refused");
  const f = replay(t);
  await f.start();
  const stopped = await f.terminal({ state: "stopped", outcome: "stopped", notes: ["every planned line was refused"] });
  assert.equal(stopped.resultStatus, "stopped_no_progress");
  assert.equal(stopped.canResubmit, false);
  assert.equal((await f.call("prepare_submit", { preflight: frame, scenario, capabilities: tools })).status, "blocked");
  assert.equal(f.calls.filter(n => n === "run_task").length, 1);
});

test("05 · dynamic frames and an unrelated video never reset the business progress counter", () => {
  const beforeState = { contentId: "same", frameSeq: 1, hash: "a" };
  const afterState = { contentId: "same", frameSeq: 2, hash: "b", video: "playing" };
  const dynamic = { ...action, operation: "wait" as const, beforeState, afterState };
  const first = evaluateBusinessProgress(dynamic);
  const second = evaluateBusinessProgress(dynamic, [first.record]);
  assert.equal(second.record.noProgressStreak, 2);
  assert.equal(second.stopReason, "no-progress");
  assert.deepEqual(second.record.afterState, { contentId: "same" });
});

test("06 · five scroll outcomes, no frame, animation and at most one relocation", () => {
  const scroll = { targetMatches: true, scrollable: true, positionBefore: 0.4 };
  assert.equal(evaluateScrollResult({ ...scroll, positionAfter: 0.5 }).outcome, "scrolled");
  assert.equal(evaluateScrollResult({ ...scroll, lastItemVisible: true }).outcome, "at_end");
  assert.equal(evaluateScrollResult({ ...scroll, targetMatches: false }).outcome, "wrong_target");
  assert.equal(evaluateScrollResult({ ...scroll, scrollable: false }).outcome, "not_scrollable");
  for (const commandResult of ["no_change", "(ok)", "unchecked"] as const) {
    const signal = { ...scroll, commandResult, unrelatedChange: true, visibleItemsMoved: true };
    assert.deepEqual(evaluateScrollResult(signal), { outcome: "failed", certainty: "unknown", canRelocate: true });
    assert.equal(evaluateScrollResult({ ...signal, relocationCount: 1 }).canRelocate, false);
  }
});

test("07 · duplicate send after a prior send pauses and a real refusal ends the same task", async t => {
  const f = replay(t);
  await f.start();
  f.observe(2, { label: "Waiting for you", duplicate_send: true });
  const paused = await f.call("sync_task");
  assert.equal(paused.phase, "paused-confirmation");
  assert.equal(paused.confirmation.category, "duplicate_send");
  assert.equal((await f.call("prepare_verification")).status, "blocked");
  const denied = await f.terminal({ state: "stopped", outcome: "stopped", notes: ["Duplicate send declined by user"] });
  assert.equal(denied.resultStatus, "blocked_by_confirmation");
  assert.equal(denied.intervention, "confirmation-denied");
  assert.equal(f.calls.filter(n => n === "run_task").length, 1);
  assert.ok(!f.calls.includes("act"));
});

test("08 · login, payment, signing, repeated messages and sensitive prompts cannot be auto-approved", async t => {
  const prompts: [object, string][] = [
    ...["password", "username", "OTP"].map((field): [object, string] => [{ field }, "login_credentials"]),
    [{ field: "card number" }, "payment_checkout"], [{ field: "cvv" }, "payment_checkout"],
    [{ action: "buy" }, "payment_checkout"], [{ action: "sign" }, "document_sign"],
    [{ repeated_message: true }, "repeated_message"], [{ sensitive: true }, "sensitive_field"],
    [{ action: "delete" }, "destructive_or_other"],
  ];
  for (const [prompt, category] of prompts) {
    const f = replay(t);
    await f.start();
    f.observe(2, { label: "Waiting for you", ...prompt });
    const paused = await f.call("sync_task");
    assert.partialDeepStrictEqual(paused.confirmation, { category, canAutoApprove: false, canBypass: false });
    assert.equal(paused.resultStatus, "blocked_by_confirmation");
    assert.equal(f.calls.includes("act"), false);
  }
});

async function decisionError(f: ReturnType<typeof replay>, error: object | string) {
  await f.start();
  await f.terminal();
  const permit = await f.call("prepare_verification");
  assert.ok(permit.allowed);
  f.observe(3);
  f.emit("decide", { questions: permit.questions }, error, true);
  return f.call("sync_task");
}

test("09 · a provider 429 honors Retry-After, explicit quota codes win, transport errors stay unknown", async t => {
  for (const [error, expected] of [
    [{ source: "provider", status: 429, headers: { "Retry-After": "5" } }, "rate_limited"],
    [{ source: "provider", status: 429, code: "insufficient_quota" }, "quota_exhausted"],
    ["control request failed", "unknown"],
  ] as const) {
    const f = replay(t);
    await decisionError(f, error);
    const blocked = await f.call("prepare_verification");
    assert.equal(blocked.allowed, undefined);
    const status = await f.lock.getStatus({ detailVersion: 2 });
    assert.ok(status.enabled);
    assert.equal(status.v2?.modelHealth?.decider?.state, expected);
    if (expected === "rate_limited") {
      f.advance(5000);
      assert.ok((await f.call("prepare_verification")).allowed);
    }
  }

  for (const source of ["planner", "decider"] as const) {
    const f = replay(t);
    await f.plan();
    const result = await f.call("prepare_submit", { scenario, preflight: frame, capabilities: tools });
    f.emit("run_task", result.freefallRunTaskParams, { source, status: 429, error: { code: "insufficient_quota" } }, true);
    assert.equal((await f.call("sync_task")).canResubmit, false);
    await f.call("sync_task");
    const status = await f.lock.getStatus({ detailVersion: 2 });
    assert.ok(status.enabled);
    assert.equal(status.v2?.modelHealth?.[source]?.state, "quota_exhausted");
    assert.equal((await f.call("release")).report.metrics?.quotaEvents.value, 1);
  }
});

test("10 · three QA share one Luna check, exhaustion stays latched until a manual authorized Answer", async t => {
  const f = replay(t);
  await decisionError(f, { source: "provider", status: 429, error: { code: "credit_balance_exhausted", message: "Bearer hidden" } });
  const id = { service: "decider" as const, provider: "openai", model: "gpt-6-luna", healthGeneration: 1 };
  assert.equal(f.models.blocked(id), true);
  const diagnostics = await f.lock.refreshDiagnostics();
  assert.doesNotMatch(JSON.stringify(diagnostics), /Bearer|hidden/);
  assert.equal(f.models.prepareVerificationPermit(id).allowed, false);
  assert.equal((await f.lock.recheckModelHealth({ scope: "model_recheck", provider: luna })).recheckState, "pending_authorized_check");
  const permits = await Promise.all([1, 2, 3].map(async () => f.models.prepareVerificationPermit(id)));
  assert.equal(permits.filter(result => result.allowed).length, 1);
  const granted = permits.find(result => result.allowed);
  assert.ok(granted?.allowed);
  f.models.cancel(id, granted.permit);
  assert.equal(f.models.blocked(id), true);
  await f.lock.recheckModelHealth();
  assert.equal((await f.verify()).resultStatus, "passed");
  assert.equal(f.models.snapshot(id).state, "available");

  // A fresh QA lease must be able to recover before an Explore submission, with no execution credit.
  const next = replay(t);
  next.models.record(id, { source: "provider", errorCode: "insufficient_quota" });
  assert.equal((await next.lock.recheckModelHealth()).recheckState, "pending_authorized_check");
  assert.equal((await next.plan()).recheckPending, true);
  const check = await next.call("prepare_verification");
  assert.equal(check.healthOnly, true);
  assert.deepEqual(check.questions.map(q => q.name), ["unexpected_error"]);
  next.observe(2);
  next.emit("decide", { questions: check.questions }, [{ name: "unexpected_error", kind: "predicate",
    probability: 0.01, latency_ms: 40, backend: luna }]);
  next.observe(3);
  await next.call("sync_task");
  assert.equal(next.models.snapshot(id).state, "available");
  assert.equal(next.calls.includes("run_task"), false);
  assert.equal(next.models.pendingRecheck(id), false);
  next.emit("tasks", {}, []);
  next.observe(4);
  await next.submit(4);
  await next.terminal();
  assert.equal((await next.call("verify", { report })).report.resultStatus, "execution_completed_unverified");
});

test("planner and all recheck arm only one legal submission and only a matching success clears quota", async t => {
  const id = { service: "planner" as const, provider: "ollama", model: "codex/gpt-6.1-terra", healthGeneration: 1 };
  for (const service of ["planner", "all"] as const) {
    const f = replay(t);
    f.health.runtime.planner = "ollama:codex/gpt-6.1-terra";
    f.models.record(id, { source: "planner", errorCode: "insufficient_quota" });
    await f.plan();
    const prepare = (capabilities = tools) => f.call("prepare_submit", { scenario, preflight: frame, capabilities });
    assert.equal((await prepare()).reason, "quota-exhausted");
    assert.equal((await f.lock.recheckModelHealth({ scope: "model_recheck", service })).recheckState, "pending_authorized_check");
    assert.equal(f.models.snapshot(id).state, "quota_exhausted");
    assert.equal((await prepare(["freefall_observe"])).status, "blocked");
    assert.ok(f.models.pendingRecheck(id));
    const prepared = await prepare();
    assert.equal(prepared.status, "prepared");
    assert.equal(f.models.pendingRecheck(id), false);
    assert.equal(f.models.preparePlannerSubmission(id, 8000).allowed, false);
    assert.equal(f.models.snapshot(id).state, "quota_exhausted");
    f.emit("run_task", prepared.freefallRunTaskParams, { result: task });
    assert.equal((await f.call("bind_task", { taskId: "999" })).reason, "invalid-task-binding");
    assert.equal(f.models.snapshot(id).state, "quota_exhausted");
    assert.equal((await f.call("bind_task", { taskId: "123" })).status, "held");
    assert.equal(f.models.snapshot(id).state, "available");
  }
  const f = replay(t);
  f.health.runtime.planner = "ollama:codex/gpt-6.1-terra";
  f.models.record(id, { source: "planner", errorCode: "insufficient_quota" });
  await f.lock.recheckModelHealth({ scope: "model_recheck", service: "all" });
  await f.plan();
  const prepared = await f.call("prepare_submit", { scenario, preflight: frame, capabilities: tools });
  f.emit("run_task", prepared.freefallRunTaskParams, { source: "planner", status: 503 }, true);
  assert.equal((await f.call("sync_task")).canResubmit, false);
  f.advance(5000);
  assert.equal(f.models.snapshot(id).state, "quota_exhausted");
  assert.equal(f.models.preparePlannerSubmission(id, 10000).allowed, false);
});

test("rotated Brain log falls back to policy, last backend and connected Luna, with accurate cooldown causes", async t => {
  const f = replay(t);
  f.health.runtime.decider = null;
  const id = { service: "decider" as const, provider: "openai", model: "gpt-6-luna", healthGeneration: 1 };
  assert.equal((await f.lock.recheckModelHealth()).recheckState, "pending_authorized_check");
  assert.ok(f.models.pendingRecheck(id));
  for (const [httpStatus, error] of [[503, "provider_unavailable"], [429, "rate_limited"], [408, "timeout"]] as const) {
    f.models.record(id, { source: "provider", httpStatus });
    assert.partialDeepStrictEqual(await f.lock.recheckModelHealth(), { ok: false, error, recheckState: "still_blocked" });
    f.advance(31000);
  }
  f.health.keys.gemini = "saved";
  f.health.lastDecisionBackend = gemini;
  assert.equal((await f.lock.recheckModelHealth({ scope: "model_recheck", provider: gemini })).ok, true);
  const explicit = replay(t, { decider: luna });
  explicit.health.runtime.decider = null;
  explicit.health.lastDecisionBackend = gemini;
  await explicit.plan();
  assert.equal((await explicit.lock.recheckModelHealth({ scope: "model_recheck", provider: luna })).ok, true);
});

test("a verified backend survives log rotation only for the same Freefall generation", async t => {
  const f = replay(t);
  f.health.keys.gemini = "saved";
  f.health.runtime.decider = gemini;
  await f.start();
  await f.terminal();
  assert.equal((await f.verify([gemini])).resultStatus, "passed");
  await f.call("release");
  f.health.runtime.decider = null;
  f.health.lastDecisionBackend = "local";
  assert.equal((await f.lock.recheckModelHealth({ scope: "model_recheck", provider: gemini })).ok, true);
  f.health.healthGeneration = 2;
  assert.equal((await f.lock.recheckModelHealth({ scope: "model_recheck", provider: luna })).ok, true);
});

test("11 · local fallback, mixed and unknown backends leave completed execution unverified", async t => {
  for (const backends of [["local"], [luna, "local"], ["unknown"]]) {
    const f = replay(t);
    await f.start();
    await f.terminal();
    const summary = await f.verify(backends);
    assert.equal(summary.resultStatus, "execution_completed_unverified");
    assert.equal(summary.executionConfirmed, true);
    assert.equal(summary.scores["native-freefall"].passed, 0);
  }
});

test("12 · Gemini missing, unknown, unauthorized and egress denied never redirect a decide call", async t => {
  const f = replay(t);
  await f.start();
  await f.terminal();
  assert.equal((await f.lock.recheckModelHealth({ scope: "model_recheck", provider: gemini })).error, "not_configured");
  assert.ok(!Object.hasOwn(await f.call("prepare_verification"), "decider"));
  const policy = { fallbackEnabled: true, fallbackProviders: [gemini], authorizedProviders: [gemini] } as const;
  const rules = { ...policy, fallbackProviders: [...policy.fallbackProviders], authorizedProviders: [...policy.authorizedProviders] };
  const config = { runningDecider: luna, primaryState: "quota_exhausted", geminiConfigured: true, geminiAuthorized: true,
    configuredProviders: [gemini], allowedProviders: [gemini] } as const;
  for (const denied of [{ geminiConfigured: false }, { geminiConfigured: undefined, configuredProviders: [] },
    { geminiAuthorized: false }, { allowedProviders: [] }]) {
    const result = resolveRunTaskDeciderParam({ decider: "inherit" }, { ...config, ...denied }, rules);
    assert.deepEqual(result.params, {});
  }
  assert.deepEqual(resolveRunTaskDeciderParam({ decider: "inherit" }, config, rules).params, { decider: gemini });

  for (const authorized of [false, true]) {
    const next = replay(t, { desktopQADeciderPolicy: rules }, authorized ? () => [luna, gemini] : undefined);
    next.health.keys.gemini = "saved";
    next.models.record({ service: "decider", provider: "openai", model: "gpt-6-luna", healthGeneration: 1 },
      { source: "provider", errorCode: "insufficient_quota" });
    await next.plan();
    if (!authorized) {
      const blocked = await next.call("prepare_submit", { scenario, preflight: frame, capabilities: tools });
      assert.equal(blocked.resultStatus, "blocked_by_quota");
      assert.equal(next.calls.includes("run_task"), false);
      continue;
    }
    assert.partialDeepStrictEqual(await next.submit(), { decider: gemini });
    await next.terminal();
    const permit = await next.call("prepare_verification");
    assert.equal(permit.reason, "quota_exhausted");
    assert.ok(!Object.hasOwn(permit, "decider"));
    assert.equal((await next.call("release")).report.resultStatus, "execution_completed_unverified");
  }
});

test("13 · v1/v2/v3 value references, official redactions, missing parameters and transient sensitive input", async t => {
  const directory = await mkdtemp(join(tmpdir(), "freefall-031-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new WorkflowStore({ directory });
  const policy = { enabled: true, reuseWorkflows: true };
  const target = { channel: "native-freefall" as const, scopeKey: "fixture", workflowVersion: 1, bundleId: app.bundleId,
    appVersion: "1", pageSignature: "search" };
  const type = { id: "enter", operation: "type", semanticLocator: { role: "AXTextField" }, expectedState: "found", hasSideEffect: false };
  for (const schemaVersion of [1, 2, 3]) {
    const key = { ...target, workflowId: "lookup-" + schemaVersion };
    const refs = schemaVersion === 3 ? { valueRef: "query", sensitive: true } : { parameterRef: "query" };
    assert.ok(await store.save({ ...key, schemaVersion, preconditions: ["empty"], assertions: ["found"],
      steps: [{ ...type, ...refs }], successCount: 1, failureCount: 0, invalidSteps: [], lastDurationMs: 100,
      lastVerifiedAt: 1, settlePolicy: { settleMs: 350, framePollMs: 80, frameTimeoutMs: 3000, adaptiveWait: true } }, policy));
    const workflow = await store.lookup(key, policy);
    assert.equal(workflow?.schemaVersion, 3);
    assert.ok(workflow);
    assert.equal(workflow.steps[0].valueRef, "query");
    for (const value of ["[typed 2 chars: password]", "[typed 1 char: text]", "type #7 [typed 8 chars]", "Typed 4 chars", "[redacted]"]) {
      assert.ok(parseTypedPlaceholder(value));
      assert.deepEqual(checkWorkflowParameters(workflow.steps, [{ ref: "query", value }]).missingRefs, ["query"]);
    }
    const data = [{ ref: "query", value: "dynamic-test" }];
    assert.equal(checkWorkflowParameters(workflow.steps, data).ok, schemaVersion < 3);
    assert.ok(checkWorkflowParameters(workflow.steps, data, () => "fixture-only").ok);
  }
  assert.deepEqual(projectTypedInputLog("模🙂", "text", "executed"), { kind: "text", length: 2, result: "executed" });
  assert.doesNotMatch(await readFile(join(directory, "v3", "workflows.v1.json"), "utf8"), /fixture-only|dynamic-test|typed|parameterRef/);
});

test("a fresh clear frame retires a transient mask, but either masked verification frame vetoes acceptance", async t => {
  for (const mask of [false, true, "after"] as const) {
    const f = replay(t);
    await f.start();
    f.observe(2, { privacy_masked: true });
    await f.terminal();
    assert.equal((await f.call("prepare_verification")).reason, "verification-unavailable");
    f.observe(2);
    assert.equal((await f.call("prepare_verification")).reason, "verification-unavailable");
    f.observe(3);
    const result = await f.verify([luna], mask);
    assert.equal(result.frameHealth?.affectsAssertion, !!mask);
    assert.equal(result.resultStatus, mask ? "execution_completed_unverified" : "passed");
  }
});

test("14 · password manager masking protects assertions and black alone has no diagnostic meaning", async t => {
  const f = replay(t);
  await f.start();
  await f.terminal();
  const masked = await f.verify([luna], true);
  assert.equal(masked.resultStatus, "execution_completed_unverified");
  assert.partialDeepStrictEqual(masked.frameHealth, { state: "privacy_masked", affectsAssertion: true, canDisablePrivacyMask: false });
  const dark = { image: "valid" as const, targetBound: true, blackRegion: true };
  assert.equal(classifyFrameHealth(dark).state, "unknown");
  assert.equal(classifyFrameHealth({ ...dark, protectedWindowVisible: true, maskMatchesWindow: true }).state, "privacy_masked");
  assert.equal(classifyFrameHealth({ ...dark, structureVisible: true }).state, "dark_ui");
  assert.equal(classifyFrameHealth({ ...dark, connected: true, previousSeq: 1, frameSeq: 2, contentStable: true }).state, "static_frame");
  assert.equal(classifyFrameHealth({ image: "empty" }).state, "empty_capture");
  assert.equal(classifyFrameHealth({ image: "[image]" }).state, "unknown");
  assert.equal(classifyFrameHealth({ targetBound: false }).state, "target_unbound");
  assert.equal(classifyFrameHealth({ held: true }).state, "stream_interrupted");
  assert.equal(classifyFrameHealth({ screenRecording: "denied", permissionFresh: true }).state, "screen_permission_missing");
});

test("15 · upgrade, restart, port change and permission loss invalidate old bindings, voice stays optional", async t => {
  const f = replay(t);
  f.health.installation.version = "0.3.0";
  await f.start();
  f.health.installation.version = "0.3.1";
  f.health.healthGeneration = 2;
  f.health.control.brainPort = 9911;
  f.health.upgradeDetected = true;
  f.health.readiness.freshness = "stale";
  f.health.readiness.accessibility = false;
  const changed = (await f.lock.refreshDiagnostics()).status;
  assert.ok(changed?.enabled);
  assert.equal(changed.health.blockedReason, "permission-missing");
  assert.equal(changed.health.routeVerified, false);
  assert.equal(changed.v2?.targetPhase, "lost");
  assert.equal(changed.v2?.clientUpgraded, true);
  assert.partialDeepStrictEqual(await f.call("sync_task"), { canResubmit: false, reasonCode: "reconciliation-required", executionConfirmed: false });
  f.health.healthGeneration = 3;
  f.health.restartDetected = true;
  f.health.isDryRun = true;
  const restarted = (await f.lock.refreshDiagnostics()).status;
  assert.ok(restarted?.enabled);
  assert.equal(restarted.v2?.clientRestarted, true);
  assert.equal(restarted.health.blockedReason, "dry-run");
});

test("16 · v0.3.0/0.3.1 Magpie nine-tool compatibility, nulls, refusals, unknown ID and legacy status", async t => {
  assert.equal(new Set(tools).size, 9);
  for (const version of ["0.3.0", "0.3.1"]) {
    const f = replay(t);
    f.health.installation.version = version;
    assert.equal(Object.keys(task).length, 5);
    await f.start();
    assert.equal((await f.terminal({ state: "active", outcome: null })).status, "observed");
    await f.terminal();
    const result = await f.verify();
    assert.equal(result.resultStatus, "passed");
    assert.partialDeepStrictEqual(result.rawTaskEvidence, { taskId: "123", rawState: "done", rawOutcome: "completed", outcomePresent: true });
    assert.equal((await f.call("verify", { report: { ...report, rawTaskEvidence: result.rawTaskEvidence } })).reason, "invalid-input");
  }
  const missing = replay(t);
  await missing.start();
  missing.emit("task_status", { id: 123 }, "unknown task", true);
  assert.equal((await missing.call("sync_task")).canResubmit, false);
  assert.partialDeepStrictEqual((await missing.call("release")).report, { resultStatus: "needs_user_input",
    reasonCode: "reconciliation-required", executionConfirmed: false });
  const legacy = replay(t);
  await legacy.start();
  await legacy.terminal({});
  assert.equal((await legacy.verify()).taskOutcome, "missing");
});
