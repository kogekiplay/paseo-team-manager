import { commanderSnapshot, notifications } from "./test-helpers.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { resolveWorkflowBatchFromAxTable, type SemanticPlan } from "../../shared/freefall-workflow.ts";
import { type FreefallAxAdapter, type AxBatchResult } from "../freefall-ax-adapter.ts";
import { WorkflowStore } from "../workflow-store.ts";
import { applyDesktopQaPatch, type DesktopQaSettingsPatch } from "../../shared/desktop-qa-settings.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { requiredFreefallTools, type DesktopQaIdentity, type DesktopQaScenario } from "../../shared/freefall-qa.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import type { HostPaseoApi } from "../paseo-types.ts";

function applicant(lock: DesktopQaCoordinator, ownerAgentId: string) {
  lock.onAgentTurnBefore(ownerAgentId, "turn-" + ownerAgentId);
  return { ownerAgentId, turnId: "turn-" + ownerAgentId, parentAgentId: "team-" + ownerAgentId,
    workspaceId: "workspace-" + ownerAgentId, scenarioId: "fixture" };
}

function lease(lock: DesktopQaCoordinator, ownerAgentId = "A"): DesktopQaIdentity {
  const result = lock.acquire(applicant(lock, ownerAgentId));
  assert.equal(result.status, "held");
  const { generation, leaseToken, turnId, scenarioId } = result;
  return { ownerAgentId, generation, leaseToken, turnId, scenarioId };
}

const scenario: DesktopQaScenario = {
  scenarioId: "fixture", authorizationScope: "test window", preconditions: ["Empty"], syntheticData: ["QA-9827"],
  target: { channel: "native-freefall", privateModeBound: true, syntheticMarker: "QA-9827", appName: "FixtureApp" },
  steps: [{ id: "1", description: "Enter once", hasSideEffect: true }, { id: "2", description: "Read result", hasSideEffect: false }],
  checkpoints: [{ id: "result", description: "Visible", requiredEvidence: ["status"] }],
  forbiddenActions: ["Send"], stopConditions: ["Wrong app"], cleanupSteps: [],
};
const preflight = {
  freefallRunning: true, targetBound: true, clientConnected: true, dryRun: false,
  activeTaskIds: [], unknownPendingCommands: false, mode: "background", appName: "FixtureApp",
  syntheticMarker: "QA-9827", privateModeBound: true, frameSeq: 1,
  blankFrame: false, errorLabel: false, missingPermissions: false, fullScreenPrivacy: false,
};
const request = { scenario, preflight, capabilities: [...requiredFreefallTools] };

function toolFixture(lock: DesktopQaCoordinator, policy: DesktopQaSettingsPatch = {}, owner = "A", signal = new AbortController().signal,
    now = () => 0) {
  lock.onAgentTurnBefore(owner, "turn-" + owner);
  const settings = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled: true, ...policy });
  const tool = createDesktopQaLockTool(() => settings, "/tmp", lock);
  const agent = {
    id: owner, parentAgentId: "team-" + owner, workspaceId: "workspace-" + owner, provider: "codex",
    title: "[qa] fixture", cwd: "/tmp/fixture", background: false, metadata: {},
  };
  const labels = { [LABEL_KEYS.role]: "qa", [PARENT_AGENT_ID_LABEL]: agent.parentAgentId };
  const entries: object[] = [];
  const emit = (name: string, input: object, output: unknown) => {
    entries.push({ turnId: "turn-" + owner, seqEnd: entries.length + 1, timestamp: new Date(now()).toISOString(),
      item: { type: "tool_call", name, status: "completed", detail: { type: "unknown", input, output } } });
  };
  const timeline = { refetch: async () => ({ agentId: owner, projection: "canonical", epoch: "test", entries }) };
  const paseo = { agents: { ref: (id: string) => ({ timeline, refresh: async () => ({ agent: id === agent.parentAgentId ? commanderSnapshot(id) : { ...agent, labels, status: "running" } }) }) } } as unknown as HostPaseoApi;
  const context = { notifications, agent, paseo, signal };
  return { tool, emit, call: (input: object) => tool.execute(input, context) };
}

test("MCP input is one closed object with discoverable nested report and action fields", () => {
  const { tool } = toolFixture(new DesktopQaCoordinator());
  const schema = z.toJSONSchema(tool.input, { io: "input" });
  assert.equal(schema.type, "object");
  const json = JSON.stringify(schema);
  assert.doesNotMatch(json, /"\$ref"|"\$defs"|"lunaVerification"|"metrics"|"rawTaskEvidence"|"quotaExhausted"/);
  assert.ok(json.length < 25000);
  assert.ok(!("oneOf" in schema) && !("anyOf" in schema));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["action"]);
  assert.deepEqual(Object.keys(schema.properties!).sort(), [
    "action", "scenarioId", "turnId", "leaseToken", "singleStep", "scenario", "capabilities", "preflight", "retry",
    "taskId", "observedTasks", "userTakeover", "reason", "externalTaskStillRunning", "report",
    "channel", "deviceId", "idleConfirmed", "launchIfNeeded", "discovery", "workflowTarget", "semanticPlan", "parameters", "stepEvidence", "batchId",
  ].sort());
  assert.partialDeepStrictEqual(schema.properties, {
    action: { enum: ["acquire", "status", "renew", "prepare_submit", "bind_task", "check_stop", "release", "prepare_plan", "prepare_batch", "record_batch", "verify", "device_acquire", "device_release", "sync_task", "prepare_verification"] },
    discovery: { properties: { routes: { items: { properties: { sessionIdentity: { type: "string" } } } } } },
    semanticPlan: { properties: { steps: { items: { properties: { semanticLocator: { properties: { role: { type: "string" } } } } } } } },
    parameters: { items: { properties: { ref: { type: "string" }, value: { type: "string" } } } },
    scenario: { properties: { steps: { items: { properties: { hasSideEffect: { type: "boolean" } } } } } },
    preflight: { properties: { frameSeq: { type: "integer" } } },
    report: { type: "object", properties: {
      assertions: { type: "array", items: {
      type: "object", properties: {
        checkpointId: { type: "string" }, requirement: { type: "string" }, status: { type: "string" },
        frameSeq: { type: "integer", minimum: 0 }, source: { enum: ["frame", "task-record", "app-event"] },
        evidence: { type: "string" },
      },
    } } } },
  });
});

test("action validation rejects unrelated fields and limits diagnostics to five safe, actionable paths", async () => {
  const { call } = toolFixture(new DesktopQaCoordinator());
  const invalid = async (input: object) => {
    const result = await call(input);
    assert.equal(result.isError, true);
    assert.equal(result.text, JSON.stringify(result.structuredContent));
    assert.doesNotMatch(result.text!, /private-token|secret@example.org/);
    const body = result.structuredContent as { status: string; reason: string; issues: { path: string; message: string }[] };
    assert.equal(body.status, "blocked");
    assert.equal(body.reason, "invalid-input");
    assert.ok(body.issues.every(({ message }) => message.length > 0 && message.length <= 120));
    return body.issues.map(({ path }) => path);
  };
  assert.deepEqual(await invalid({ action: "renew" }), ["leaseToken"]);
  assert.deepEqual(await invalid({ action: "status", leaseToken: "private-token" }), ["leaseToken"]);
  assert.deepEqual(await invalid({ action: "status", "secret@example.org": "private-token" }), ["$"]);
  const report = { taskStatus: "done", targetMatches: true, assertions: [
    { checkpointId: "result", status: "passed", evidence: "private-token" },
  ] };
  assert.deepEqual(await invalid({ action: "release", report }), [
    "report.assertions[0].requirement", "report.assertions[0].frameSeq",
  ]);
  const issues = await invalid({ action: "release", report: { ...report, assertions: [{}, {}, {}] } });
  assert.equal(issues.length, 5);
});

test("release cannot promote self-reported intermediate records or done without official task and frame evidence", async (t) => {
  for (const source of ["task-record", "app-event"]) {
    const lock = new DesktopQaCoordinator();
    t.after(() => lock.dispose());
    const { call } = toolFixture(lock);
    const held = lease(lock);
    const checkpoints = [{ id: "input", description: "Typed once", requiredEvidence: ["typed"] }, ...scenario.checkpoints];
    const prepared = lock.prepareSubmit({ ...held, ...request, scenario: { ...scenario, checkpoints } });
    assert.equal(prepared.status, "prepared");
    lock.bindTask({ ...held, taskId: 42 });
    const release = { action: "release", leaseToken: held.leaseToken, externalTaskStillRunning: false };
    const final = { checkpointId: "result", requirement: "status", status: "passed", evidence: "Result 2 opened" };
    const report = { taskStatus: "done", toolOk: true, postFrameSeq: 2, targetMatches: true };
    const invalid = await call({ ...release, report: { ...report, assertions: [final] } });
    assert.equal(invalid.isError, true);
    assert.equal(lock.status("A").status, "held");
    const response = await call({ ...release, report: { ...report, assertions: [
      { checkpointId: "input", requirement: "typed", status: "passed", source, evidence: "Typed QA-9827 once" },
      { ...final, frameSeq: 2 },
    ] } });
    assert.partialDeepStrictEqual(response.structuredContent, { status: "released", report: { taskId: null } });
    assert.notEqual((response.structuredContent as { report: { status: string } }).report.status, "passed");
    assert.equal(lock.status("A").status, "idle");
  }
});

test("simultaneous A/B/C requests across workspaces share one holder and FIFO, without leaking the holder", async (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const names = ["A", "B", "C"];
  const results = await Promise.all(names.map(async (id) => lock.acquire(applicant(lock, id))));
  assert.deepEqual(results.map((result) => result.status), ["held", "queued", "queued"]);
  const first = lease(lock);
  assert.equal(results[0].status, "held");
  assert.equal(results[0].leaseToken, first.leaseToken);
  assert.equal(results[0].renewAfterMs, 30_000);
  for (const [index, id] of ["B", "C"].entries()) {
    const ticket = lock.acquire(applicant(lock, id));
    assert.equal(ticket.status, "queued");
    assert.equal(ticket.position, index + 1);
    assert.ok(ticket.retryAfterMs > 0);
    assert.ok(!("leaseToken" in ticket));
  }
  assert.deepEqual(lock.getRosterSummary("team-B", "workspace-B"), {
    state: "held", queueLength: 2, occupiedByOtherWorkspace: true, ownedByCurrentTeam: false,
  });
  assert.equal(lock.getRosterSummary("team-A").ownedByCurrentTeam, true);
  assert.equal(lock.getRosterSummary("team-D", "workspace-A").occupiedByOtherWorkspace, false);
  assert.equal(lock.release({ ...first, ownerAgentId: "B" }).status, "blocked");
  assert.equal(lock.release({ ...first, leaseToken: "wrong" }).status, "blocked");
  let previous: DesktopQaIdentity | undefined;
  for (const id of names) {
    assert.deepEqual(names.filter((name) => lock.status(name).status === "held"), [id]);
    const held = lease(lock, id);
    if (previous) {
      assert.notEqual(held.leaseToken, previous.leaseToken);
      assert.equal(held.generation, previous.generation + 1);
      assert.equal(lock.renew(previous).status, "blocked");
    }
    previous = held;
    assert.equal(lock.release(held).status, "released");
  }
  assert.equal(lock.getRosterSummary("team-A").state, "idle");
});

test("renewal validates token, owner and generation, stale queue tickets expire, withdrawal advances FIFO", (t) => {
  let now = 0;
  const lock = new DesktopQaCoordinator({ now: () => now });
  t.after(() => lock.dispose());
  const held = lease(lock);
  for (const patch of [{ leaseToken: "bad" }, { ownerAgentId: "B" }, { generation: 0 }, { turnId: "other" }]) {
    assert.equal(lock.renew({ ...held, ...patch }).status, "blocked");
  }
  lock.acquire(applicant(lock, "B"));
  lock.acquire(applicant(lock, "C"));
  assert.equal(lock.release({ ownerAgentId: "B" }).status, "withdrawn");
  for (now = 100_000; now <= 600_000; now += 100_000) {
    const renewal = lock.renew(held);
    assert.equal(renewal.status, "held");
    assert.equal(renewal.expiresAt, now + 120_000);
  }
  assert.equal(lock.status("C").status, "idle");
  assert.equal(lock.acquire(applicant(lock, "D")).status, "queued");
  now = 720_000;
  assert.equal(lock.status("D").status, "held");
  assert.equal(lock.release(held).status, "blocked");
});

test("external activity and abnormal expiry require fresh idle preflight, never stopping an external task", (t) => {
  let now = 0;
  const lock = new DesktopQaCoordinator({ now: () => now, ttlMs: 200 });
  t.after(() => lock.dispose());
  const first = lease(lock);
  lock.acquire(applicant(lock, "B"));
  const external = { ...request, preflight: { ...preflight, activeTaskIds: [87] } };
  assert.deepEqual(lock.prepareSubmit({ ...first, ...external }), { status: "blocked", reason: "external-task-active" });
  assert.equal(lock.getRosterSummary("team-B").state, "waiting-external");
  assert.equal(lock.release({ ...first, externalTaskStillRunning: true }).status, "released");
  const second = lease(lock, "B");
  assert.equal(lock.prepareSubmit({ ...second, ...external }).status, "blocked");
  assert.equal(lock.prepareSubmit({ ...second, ...request }).status, "prepared");
  assert.equal(lock.getRosterSummary("team-A").state, "held");
  lock.acquire(applicant(lock, "C"));
  now += 201;
  assert.equal(lock.getRosterSummary("team-A").state, "recovering");
  const third = lease(lock, "C");
  assert.equal(lock.prepareSubmit({ ...third, ...external }).status, "blocked");
  assert.equal(lock.prepareSubmit({ ...third, ...request }).status, "prepared");
});

test("parallel preparations consume one permit, missing tools, bad target or invalid scenarios never consume it", async (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const held = lease(lock);
  const input = { ...held, ...request };
  for (const invalid of [
    { scenario: {} }, { scenario: { ...scenario, scenarioId: "other" } }, { leaseToken: "bad" },
    { capabilities: ["run_code"] }, { preflight: { ...preflight, privateModeBound: false } },
  ]) assert.equal(lock.prepareSubmit({ ...input, ...invalid }).status, "blocked");
  const results = await Promise.all([1, 2, 3].map(async () => lock.prepareSubmit(input)));
  assert.deepEqual(results.map(({ status }) => status), ["prepared", "blocked", "blocked"]);
  const status = lock.status("A");
  assert.equal(status.status, "held");
  assert.equal(status.phase, "submit-unknown");
  assert.equal(lock.prepareSubmit(input).status, "blocked");
  assert.equal(lock.release({ ...held, externalTaskStillRunning: false }).status, "released");
  assert.equal(lock.getRosterSummary("team-A").state, "recovering");
  assert.deepEqual(lock.acquire(applicant(lock, "A")), { status: "blocked", reason: "permit-consumed" });
});

test("untrusted binding and retry cannot change the scenario or repeat a completed side effect", (t) => {
  let now = 0;
  const lock = new DesktopQaCoordinator({ now: () => now });
  t.after(() => lock.dispose());
  const held = lease(lock);
  const input = { ...held, ...request };
  const bind = { ...held, taskId: 7 };
  assert.equal(lock.bindTask(bind).status, "blocked");
  assert.equal(lock.checkAct(held, preflight, "diagnose"), true);
  lock.prepareSubmit(input);
  assert.equal(lock.checkAct(held, preflight, "diagnose"), false);
  assert.equal(lock.bindTask(bind).status, "blocked");
  const retry = {
    diagnosis: "Blocked on render", blockedTaskId: 7, authorizationScope: scenario.authorizationScope,
    steps: [
      { id: "1", status: "executed" as const, safeToRetry: true },
      { id: "2", status: "not-executed" as const, safeToRetry: true },
    ],
  };
  assert.equal(lock.prepareSubmit({ ...input, retry, scenario: { ...scenario, syntheticData: ["changed"] } }).status, "blocked");
  assert.equal(lock.prepareSubmit({ ...input, retry: { ...retry, authorizationScope: "another" } }).status, "blocked");
  assert.equal(lock.prepareSubmit({ ...input, retry, preflight: { ...preflight, frameSeq: 3 } }).status, "blocked");
  now = 9_000;
  const result = lock.release({ ...held, externalTaskStillRunning: false, report: {
    taskStatus: "done", targetMatches: true, postFrameSeq: 4, assertions: [
      { checkpointId: "result", requirement: "status", frameSeq: 4, status: "passed", evidence: "Visible token=masked" },
    ],
  } });
  assert.equal(result.status, "released");
  assert.ok(result.report);
  assert.notEqual(result.report.status, "passed");
  assert.equal(result.report.taskId, null);
  assert.equal(result.report.elapsedMs, now);
  assert.doesNotMatch(JSON.stringify(result.report), /masked/);
  assert.equal(lock.getRosterSummary("team-A").state, "recovering");
});

test("stop validation denies mismatched callers and permanently freezes a taken-over lease", (t) => {
  const lock = new DesktopQaCoordinator({ now: () => 700 });
  t.after(() => lock.dispose());
  lock.onAgentTurnBefore("A", "turn-A");
  const held = lease(lock);
  const observedTasks = {
    activeTaskIds: [7], unknownPendingCommands: false, turnId: held.turnId, scenarioId: held.scenarioId,
    generation: held.generation, observedAtMs: 700,
  };
  const input = { ...held, observedTasks };
  lock.prepareSubmit({ ...held, ...request });
  assert.equal(lock.checkStop(input).allowed, false);
  lock.bindTask({ ...held, taskId: 7 });
  for (const patch of [{ turnId: "other" }, { ownerAgentId: "B" }, { leaseToken: "other" }, { generation: 2 },
    { observedTasks: { ...observedTasks, activeTaskIds: [7, 9] } }]) {
    assert.equal(lock.checkStop({ ...input, ...patch }).allowed, false);
  }
  assert.equal(lock.checkStop(input).allowed, false);
  assert.equal(lock.checkStop({ ...input, userTakeover: true }).allowed, false);
  assert.equal(lock.checkStop(input).reason, "user-takeover");
  assert.equal(lock.checkAct(held, preflight, "user-request"), false);
  assert.equal(lock.renew(held).status, "blocked");
  assert.deepEqual(lock.prepareSubmit({ ...held, ...request }), { status: "blocked", reason: "user-takeover" });
  assert.equal(lock.release(held).status, "released");
});

test("late liveness result cannot revoke a newer generation owned by the same agent", async (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  let finish!: (result: null) => void;
  const pending = new Promise<null>((resolve) => { finish = resolve; });
  lock.acquire({ ...applicant(lock, "A"), refresh: () => pending });
  const first = lease(lock);
  const check = lock.checkLiveness();
  finish(null);
  lock.release(first);
  const next = lease(lock);
  await check;
  assert.notEqual(next.generation, first.generation);
  assert.equal(lock.renew(next).status, "held");
});

test("idle has no timers, liveness failure/timeout preserves TTL and confirmed closure promotes FIFO", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const set = t.mock.method(globalThis, "setInterval");
  const clear = t.mock.method(globalThis, "clearInterval");
  let now = 0;
  const lock = new DesktopQaCoordinator({ now: () => now });
  t.after(() => lock.dispose());
  assert.equal(lock.getRosterSummary("team-A").state, "idle");
  assert.equal(set.mock.callCount(), 0);
  let calls = 0;
  const refresh = async () => {
    calls++;
    if (calls === 1) throw new Error("Transient");
    if (calls === 2) return new Promise<never>(() => {});
    return { status: "closed" };
  };
  lock.acquire({ ...applicant(lock, "A"), refresh });
  lock.acquire(applicant(lock, "B"));
  assert.equal(set.mock.callCount(), 1);
  await lock.checkLiveness();
  assert.equal(lock.status("A").status, "held");
  const timed = lock.checkLiveness();
  t.mock.timers.tick(1_000);
  await timed;
  assert.equal(lock.status("A").status, "held");
  t.mock.timers.tick(14_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 3);
  assert.equal(lock.status("B").status, "held");
  now = 120_000;
  assert.equal(lock.status("B").status, "idle");
  assert.equal(clear.mock.callCount(), 1);
  lock.dispose();
  assert.deepEqual(lock.acquire(applicant(lock, "A")), { status: "blocked", reason: "disposed" });
});

test("turn identity, end hooks and disposal clear holders and tickets, including pending liveness", async () => {
  const lock = new DesktopQaCoordinator();
  const pending = () => new Promise<never>(() => {});
  lock.acquire({ ...applicant(lock, "A"), refresh: pending });
  const check = lock.checkLiveness();
  lock.acquire(applicant(lock, "B"));
  lock.acquire(applicant(lock, "C"));
  lock.onAgentTurnAfter("A", "old");
  lock.onAgentTurnAfter("B", "turn-B");
  assert.equal(lock.status("B").status, "idle");
  assert.equal(lock.status("A").status, "held");
  lock.onAgentTurnAfter("A", "turn-A");
  assert.equal(lock.status("C").status, "held");
  lock.onAgentEnded("C");
  await check;
  lock.acquire({ ...applicant(lock, "A"), refresh: pending });
  lock.acquire(applicant(lock, "B"));
  const final = lock.checkLiveness();
  lock.dispose();
  await final;
  assert.equal(lock.getRosterSummary("team-A").queueLength, 0);
  assert.equal(lock.getRosterSummary("team-A").state, "idle");
  assert.equal(lock.acquire(applicant(lock, "C")).status, "blocked");
});

test("takeover even before submission freezes this turn across release and changes of scenario", (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const held = lease(lock);
  assert.equal(lock.release({ ...held, reason: "user-takeover" }).status, "released");
  assert.deepEqual(lock.acquire({ ...applicant(lock, "A"), scenarioId: "other" }), { status: "blocked", reason: "user-takeover" });
  lock.onAgentTurnAfter("A", held.turnId);
  const next = lease(lock);
  const taken = lock.prepareSubmit({ ...next, ...request, preflight: { ...preflight, userTakeover: true } });
  assert.deepEqual(taken, { status: "blocked", reason: "user-takeover" });
  assert.equal(lock.checkAct(next, preflight, "user-request"), false);
  assert.equal(lock.release(next).status, "released");
  assert.deepEqual(lock.acquire(applicant(lock, "A")), { status: "blocked", reason: "user-takeover" });
});

test("reporting at a TTL boundary cannot release the next holder", (t) => {
  let now = 0;
  const lock = new DesktopQaCoordinator({ now: () => now++, ttlMs: 100 });
  t.after(() => lock.dispose());
  const held = lease(lock);
  lock.prepareSubmit({ ...held, ...request });
  lock.bindTask({ ...held, taskId: 42 });
  lock.acquire(applicant(lock, "B"));
  const current = lock.status("A");
  assert.equal(current.status, "held");
  now = current.expiresAt - 1;
  const result = lock.release({ ...held, report: { taskStatus: "blocked", targetMatches: true, assertions: [] } });
  assert.deepEqual(result, { status: "blocked", reason: "invalid-lease" });
  assert.equal(lock.status("B").status, "held");
});

const target = {
  channel: "native-freefall" as const, bundleId: "test.fixture", appVersion: "1.0", pageSignature: "form",
  workflowId: "input", workflowVersion: 1,
};
const semanticPlan: SemanticPlan = {
  ...target, preconditions: ["empty"], assertions: ["visible"], steps: [
    { id: "1", operation: "type", semanticLocator: { role: "AXTextField", axIdentifier: "query" },
      parameterRef: "value", expectedState: "typed", endsBatch: true, hasSideEffect: true },
    { id: "2", operation: "press", semanticLocator: { role: "AXButton", label: "Next" },
      expectedState: "visible", hasSideEffect: false },
  ],
};
const fixtureScenario = { ...scenario, target: { ...scenario.target, bundleId: target.bundleId, appVersion: "1.0" } };
const frame = { ...preflight, freefallRunning: true, targetBound: true, pageIdentifier: "form", bundleId: target.bundleId };
const route = { routeId: "direct", sessionIdentity: "session", tools: [...requiredFreefallTools, "freefall_act"] };
const planInput = { scenario: fixtureScenario, preflight: frame, discovery: { routes: [route] }, semanticPlan };
const submit = { action: "prepare_submit", scenario: fixtureScenario, preflight: frame, capabilities: route.tools };
const evidence = semanticPlan.steps.map(({ id, expectedState }, i) => ({ id, expectedState, observed: true, frameSeq: i + 2 }));
const view = { signature: "visible", frameSeq: 3, screenMatches: true, controlsMatch: true };
const answers = [
  { name: "assertion_0", probability: 0.98, latency_ms: 92 },
  { name: "unexpected_error", probability: 0.01, latency_ms: 92 },
];
const finalReport = {
  taskStatus: "done", toolOk: true, postFrameSeq: 3, targetMatches: true, controlsMatch: true,
  assertions: [{ checkpointId: "result", requirement: "status", frameSeq: 3, status: "passed", evidence: "Visible result" }],

};

function qaHarness(t: TestContext, options: {
  store?: WorkflowStore; official?: boolean; replies?: (AxBatchResult | null)[]; heartbeat?: boolean; offset?: number;
  onExecute?: FreefallAxAdapter["executeBoundBatch"];
} = {}) {
  let time = 0;
  const batches: string[][] = [];
  const delays: number[] = [];
  let frameSeq = 1;
  const adapter: FreefallAxAdapter = {
    async probe() {
      return { available: true, routeId: route.routeId, sessionIdentity: route.sessionIdentity,
        sameSessionConsistent: true, axAdapterReady: true, sameSessionBound: true, targetBound: true,
        tableConsistentOnSubmit: true };
    },
    async snapshot() {
      const number = (options.offset ?? 0) + frameSeq * 10;
      return { sessionId: "session", targetBundleId: target.bundleId, processIdentity: "p", windowId: "w",
        captureMode: "private", tableId: "t" + frameSeq, frameSeq, frameSize: { width: 800, height: 600 },
        signature: "frame" + frameSeq,
        elements: semanticPlan.steps.map((step, index) => ({ ...step.semanticLocator, enabled: true, index: number + index })) };
    },
    resolve: resolveWorkflowBatchFromAxTable,
    async executeBoundBatch(input) {
      assert.equal(input.isCurrent(), true);
      assert.equal(input.binding.tableId, "t" + frameSeq);
      batches.push(input.lines);
      if (options.onExecute) return options.onExecute(input);
      const reply = options.replies?.length ? options.replies.shift()! : { result: input.lines.map(() => "ok") };
      if (!reply || "reason" in reply) return reply;
      return { result: reply.result.map((v, i) => input.lines[i] + " (" + v + ")") };
    },
    async waitForState({ delayMs, binding }) {
      delays.push(delayMs);
      time += delayMs;
      frameSeq = binding.frameSeq + 1;
      return { frameSeq, signature: "frame" + (options.heartbeat ? binding.frameSeq : frameSeq),
        expectedStateReached: true, appValid: true, windowValid: true, targetValid: true };
    },
  };
  const lock = new DesktopQaCoordinator({ now: () => time, monotonicNow: () => time, workflowStore: options.store,
    axAdapter: options.official ? undefined : adapter });
  t.after(() => lock.dispose());
  function session(policy: DesktopQaSettingsPatch = { strategy: "fast" }, owner = "A", signal?: AbortSignal) {
    const { call, emit } = toolFixture(lock, policy, owner, signal, () => time);
    const frameAt = (seq: number, content: string) => emit("freefall_observe", {}, { content: [
      { type: "text", text: JSON.stringify({ mode: "background", seq }) },
      { type: "image", data: Buffer.from(content).toString("base64") },
    ] });
    let params: object | undefined;
    let questions: object[] = [];
    let task: object | undefined;
    let decisionSent = false;
    lock.onAgentTurnBefore(owner, "turn-" + owner);
    let leaseToken: string | undefined;
    return async (action: string, data: object = {}) => {
      if (["prepare_plan", "prepare_batch", "prepare_submit"].includes(action)) {
        emit("freefall_tasks", {}, []);
        frameAt((data as { preflight: typeof frame }).preflight.frameSeq, "frame" + frameSeq);
      }
      if (action === "bind_task" && params) {
        task = { task_id: (data as {taskId: number}).taskId, title: "fixture", state: "active", notes: [], origin: "user" };
        emit("freefall_run_task", params, task);
      }
      if (action === "check_stop" && task) emit("freefall_tasks", {}, [task]);
      if (action === "verify" && !decisionSent) {
        if (task) {
          emit("freefall_tasks", {}, [{ ...task, state: "done", outcome: "completed" }]);
          frameAt(2, "typed");
        }
        const { visual, ...rest } = data as { visual?: { answers: typeof answers; after: typeof view } | null };
        data = rest;
        if (visual !== null) {
          decisionSent = true;
          await call({ action: "prepare_verification", leaseToken });
          frameAt(3, "visible");
          emit("freefall_decide", { questions }, (visual?.answers ?? answers).map(a => ({
            ...a, backend: "openai:gpt-6-luna", kind: "predicate",
          })));
          frameAt(visual?.after.frameSeq ?? 3, !visual || visual.after.screenMatches ? "visible" : "other");
        }
      }
      const response = await call({
        action, ...(action === "acquire" ? { scenarioId: "fixture" } : action === "status" ? {} : { leaseToken }), ...data,
      });
      const result = response.structuredContent as {
        status: string; leaseToken: string; batchId: string; reason: string; workflowSaved: boolean;
        questions: { name: string }[]; freefallRunTaskParams: { text: string }; report: { status: string };
      };
      if (result.questions) questions = result.questions;
      if (result.freefallRunTaskParams) params = result.freefallRunTaskParams;
      if (result.status === "held") leaseToken = result.leaseToken;
      return result;
    };
  }
  return { lock, session, delays, batches };
}
type QaSession = ReturnType<ReturnType<typeof qaHarness>["session"]>;
async function executeBatch(call: QaSession, frameSeq: number, value = "QA-9827") {
  const issued = await call("prepare_batch", { preflight: { ...frame, frameSeq }, parameters: [{ ref: "value", value }] });
  assert.equal(issued.status, "batch-unknown");
  assert.equal((await call("record_batch", { batchId: "wrong" })).reason, "invalid-batch");
  return call("record_batch", { batchId: issued.batchId });
}

test("duplicate inputs in a single batch or across fresh tables stop before the repeated dispatch", async t => {
  for (const endsBatch of [false, true]) {
    const { session, batches } = qaHarness(t);
    const call = session();
    await call("acquire");
    const steps = [
      { ...semanticPlan.steps[0], endsBatch },
      { ...semanticPlan.steps[0], id: "2", hasSideEffect: false },
    ];
    const plan = await call("prepare_plan", { ...planInput, semanticPlan: { ...semanticPlan, steps } });
    assert.partialDeepStrictEqual(plan, { effectiveStrategy: "fast" });
    if (endsBatch) assert.equal((await executeBatch(call, 1)).status, "next-batch");
    const blocked = await call("prepare_batch", {
      preflight: { ...frame, frameSeq: endsBatch ? 2 : 1 }, parameters: [{ ref: "value", value: "QA-9827" }],
    });
    assert.partialDeepStrictEqual(blocked, { reason: "repeated-input", resultStatus: "stopped_no_progress", canResubmit: false });
    assert.equal(batches.length, Number(endsBatch));
    assert.equal((await call("prepare_submit", submit)).reason, "reconciliation-required");
  }
});

test("trusted AX resolves two batches against distinct tables, then verifies once with one Luna latency and no task", async (t) => {
  const { session, batches, delays } = qaHarness(t);
  const call = session();
  await call("acquire");
  const planned = await call("prepare_plan", planInput);
  assert.partialDeepStrictEqual(planned, { effectiveStrategy: "fast", batchActionsAllowed: true, workflowCandidateUsed: false });
  assert.deepEqual(planned.questions.map(({ name }) => name), ["assertion_0", "unexpected_error"]);
  assert.equal((await call("prepare_submit", submit)).reason, "strategy-mismatch");
  assert.equal((await executeBatch(call, 1)).status, "next-batch");
  assert.equal((await executeBatch(call, 2)).status, "next-batch");
  assert.deepEqual(batches, [['type #10 "QA-9827"'], ["press #21"]]);
  assert.deepEqual(delays, [80,80,80,80,80,30,80,80,80,80,80,30]);
  assert.equal((await call("prepare_batch", { preflight: frame })).status, "blocked");
  const verified = await call("verify", { report: { ...finalReport, taskId: null } });
  assert.partialDeepStrictEqual(verified, { status: "verified", report: { status: "passed", taskId: null, metrics: {
    lunaDecisionMs: { value: 92, source: "freefall" }, batchCount: { value: 2 }, settleWaitMs: { value: 860 },
    freefallInternalPlanTurns: { value: null, source: "unavailable" },
  } } });
  assert.partialDeepStrictEqual(await call("status"), { phase: "verified", submissions: 0, stepProgress: { 1: "verified", 2: "verified" } });
  assert.deepEqual((await call("release")).report, verified.report);
  assert.equal((await call("acquire")).reason, "permit-consumed");
});

test("hybrid learns only from complete Explore evidence and a fresh store rebinds parameters, IDs and scope", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qa-regression-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "workflows.v1.json");
  await writeFile(file, "corrupt");
  for (const complete of [false, true]) {
    const { session } = qaHarness(t, { store: new WorkflowStore({ directory }) });
    const call = session({});
    await call("acquire");
    assert.partialDeepStrictEqual(await call("prepare_plan", { ...planInput, workflowTarget: target, semanticPlan: undefined }),
      { effectiveStrategy: "explore", fallbackReason: "workflow-miss" });
    assert.equal((await call("prepare_submit", submit)).status, "prepared");
    assert.equal((await call("prepare_submit", submit)).status, "blocked");
    await call("bind_task", { taskId: 42 });
    assert.equal((await call("verify", { report: finalReport, stepEvidence: evidence,
      semanticPlan: { ...semanticPlan, bundleId: "other" } })).reason, "workflow-mismatch");
    const result = await call("verify", { report: finalReport, semanticPlan, stepEvidence: complete ? evidence : evidence.slice(0,1) });
    assert.equal(result.workflowSaved, complete);
    assert.equal((await call("release", { externalTaskStillRunning: false })).status, "released");
    assert.equal((await call("status")).status, "idle");
  }
  const { session, batches } = qaHarness(t, { store: new WorkflowStore({ directory }), offset: 40 });
  const call = session({});
  await call("acquire");
  const replay = { ...planInput, workflowTarget: target, semanticPlan: undefined,
    scenario: { ...fixtureScenario, syntheticData: ["QA-4567"] } };
  assert.partialDeepStrictEqual(await call("prepare_plan", replay), { effectiveStrategy: "fast", workflowCandidateUsed: true });
  await executeBatch(call, 1, "QA-4567");
  await executeBatch(call, 2);
  assert.deepEqual(batches, [['type #50 "QA-4567"'], ["press #61"]]);
  assert.equal((await call("verify", { report: finalReport })).workflowSaved, true);
  await call("release");
  const serialized = await readFile(join(directory, "v3", "workflows.v1.json"), "utf8");
  assert.doesNotMatch(serialized, /#\d|QA-4567|QA-9827|Enter once|workspace-A|test window/);
  assert.equal(JSON.parse(serialized)[0].successCount, 2);
  const other = session({}, "B");
  await other("acquire");
  assert.partialDeepStrictEqual(await other("prepare_plan", replay), { effectiveStrategy: "explore", fallbackReason: "workflow-miss" });
});

test("partial stale AX response relocates only untouched steps once then allows remaining-only Explore", async (t) => {
  const { session, batches } = qaHarness(t, { replies: [{ result: ["ok", "stale_target"] }] });
  const call = session();
  await call("acquire");
  const plan = { ...semanticPlan, steps: semanticPlan.steps.map((step) => ({ ...step, endsBatch: false })) };
  await call("prepare_plan", { ...planInput, semanticPlan: plan });
  assert.partialDeepStrictEqual(await executeBatch(call, 1), { status: "relocate", stepId: "2", remaining: ["2"] });
  assert.partialDeepStrictEqual(await call("prepare_batch", { preflight: frame }),
    { status: "fallback", remaining: ["2"], effectiveStrategy: "explore" });
  assert.deepEqual(batches, [['type #10 "QA-9827"', "press #11"]], "unchanged stale command must not be resent");
  const next = await call("prepare_submit", submit);
  assert.equal(next.status, "prepared");
  assert.doesNotMatch(next.freefallRunTaskParams.text, /Enter once/);
  assert.match(next.freefallRunTaskParams.text, /Read result/);
  assert.equal((await call("prepare_submit", submit)).status, "blocked");
});

test("mixed Fast and Explore sessions serialize across workspaces, and stop only the freshly bound Explore task", async (t) => {
  const { session } = qaHarness(t);
  const fast = session();
  const explore = session({ strategy: "explore" }, "B");
  const third = session({}, "C");
  const results = await Promise.all([fast("acquire"), explore("acquire"), third("acquire")]);
  assert.deepEqual(results.map((item) => item.status), ["held", "queued", "queued"]);
  await fast("prepare_plan", planInput);
  const observedTasks = { activeTaskIds: [8], unknownPendingCommands: false, turnId: "turn-A", scenarioId: "fixture",
    generation: 1, observedAtMs: 0 };
  assert.partialDeepStrictEqual(await fast("check_stop", { observedTasks }), { allowed: false });
  assert.equal((await explore("prepare_plan", planInput)).status, "blocked");
  await fast("release");
  assert.equal((await explore("status")).status, "held");
  assert.equal((await third("status")).status, "queued");
  assert.partialDeepStrictEqual(await explore("prepare_plan", planInput), { effectiveStrategy: "explore" });
  await explore("prepare_submit", submit);
  await explore("bind_task", { taskId: 8 });
  const observation = { ...observedTasks, generation: 2, turnId: "turn-B" };
  assert.partialDeepStrictEqual(await explore("check_stop", { observedTasks: observation }), { allowed: true });
  assert.partialDeepStrictEqual(await explore("check_stop", { observedTasks: { ...observation, activeTaskIds: [8,9] } }), { allowed: false });
  assert.partialDeepStrictEqual(await explore("check_stop", { observedTasks: observation, userTakeover: true }), { allowed: false });
  assert.partialDeepStrictEqual(await explore("check_stop", { observedTasks: observation }), { allowed: false });
  await explore("release", { externalTaskStillRunning: true });
  assert.partialDeepStrictEqual(await third("status"), { status: "held", recovery: "waiting-external" });
});

test("preflight failures and route mixing block both strategies, return taskless reports and release", async (t) => {
  const split = [{ ...route, tools: route.tools.slice(0, 3) }, { ...route, routeId: "other", tools: route.tools.slice(3) }];
  for (const patch of [
    { preflight: { ...frame, freefallRunning: false } }, { preflight: { ...frame, missingPermissions: true } },
    { preflight: { ...frame, targetBound: false } }, { preflight: { ...frame, userTakeover: true } },
    { discovery: { routes: split } }, { discovery: { routes: [{ ...route, tools: ["freefall_tasks"] }] } },
  ]) {
    const { session, batches } = qaHarness(t);
    const call = session();
    await call("acquire");
    const takeover = patch.preflight && "userTakeover" in patch.preflight;
    assert.partialDeepStrictEqual(await call("prepare_plan", { ...planInput, ...patch }), takeover ?
      { status: "blocked", reason: "user-takeover" } : { status: "blocked", effectiveStrategy: "blocked" });
    assert.equal((await call("prepare_batch", { preflight: frame })).status, "blocked");
    assert.equal((await call("prepare_submit", submit)).status, "blocked");
    assert.partialDeepStrictEqual(await call("release", { report: finalReport }), {
      status: "released", ...(takeover ? {} : { report: { taskId: null, status: "blocked" } }),
    });
    assert.equal((await call("status")).status, "idle");
    assert.equal(batches.length, 0);
  }
});

test("official adapter degrades to Explore and an unknown submission cannot pass or repeat", async (t) => {
  const { session, batches } = qaHarness(t, { official: true });
  const call = session({ strategy: "fast", performanceReport: false });
  await call("acquire");
  assert.partialDeepStrictEqual(await call("prepare_plan", planInput), { effectiveStrategy: "explore", fallbackReason: "ax-table-unavailable" });
  assert.equal((await call("prepare_submit", submit)).status, "prepared");
  assert.equal((await call("prepare_submit", submit)).status, "blocked");
  const result = await call("release", { report: finalReport });
  assert.partialDeepStrictEqual(result.report, { taskId: null, status: "blocked" });
  assert.equal("metrics" in result.report, false);
  assert.equal(batches.length, 0);
});

test("Fast heartbeat timeout and partial or absent results can never be converted to success or retried", async (t) => {
  for (const reply of [null, { result: ["ok", "error"] }, { result: ["ok", "rejected"] },
    { result: ["skipped","skipped"] }, { result: ["ok"] }, { result: ["ok","ok"] }]) {
    const { session, batches, delays } = qaHarness(t, { replies: [reply], heartbeat: true });
    const call = session();
    await call("acquire");
    await call("prepare_plan", { ...planInput, semanticPlan: {
      ...semanticPlan, steps: semanticPlan.steps.map((step) => ({ ...step, endsBatch: false })),
    } });
    const result = await executeBatch(call, 1);
    assert.equal(result.status, "blocked");
    if (reply?.result[1] === "ok") {
      assert.equal(result.reason, "settle-timeout");
      assert.equal(delays.reduce((sum, delay) => sum + delay, 0), 3000);
    }
    assert.equal((await call("prepare_batch", { preflight: frame })).status, "blocked");
    assert.equal((await call("prepare_submit", submit)).status, "blocked");
    assert.notEqual((await call("verify", { report: finalReport })).report.status, "passed");
    await call("release");
    assert.equal((await call("acquire")).reason, "permit-consumed");
    assert.equal(batches.length, 1);
  }
});

test("low probability, missing answers, frame changes, negative predicates and control conflicts veto toolOk", async (t) => {
  const { session } = qaHarness(t);
  const cases = [{ controlsMatch: false }, { visual: null },
    ...[{ answers: answers.slice(0,1) }, { answers: [{ ...answers[0], probability: 0.83 }, answers[1]] },
      { answers: [answers[0], { ...answers[1], probability: 0.99 }] }, { after: { ...view, frameSeq: 2 } },
      { after: { ...view, screenMatches: false } }].map((change) => ({ visual: { answers, after: view, ...change } }))];
  for (const [index, patch] of cases.entries()) {
    const call = session({ strategy: "explore" }, "QA-" + index);
    await call("acquire");
    await call("prepare_plan", planInput);
    await call("prepare_submit", submit);
    await call("bind_task", { taskId: index + 1 });
    const result = await call("verify", { report: { ...finalReport, ...("controlsMatch" in patch ? patch : {}) },
      ...("visual" in patch ? patch : {}) });
    assert.notEqual(result.report.status, "passed");
    assert.deepEqual((await call("release", { report: finalReport })).report, result.report);
  }
});

test("reset, release, takeover, turn end, close and dispose revoke in-flight Fast execution before submit", async (t) => {
  for (const reason of ["reset", "release", "takeover", "turn", "close", "dispose", "abort"]) {
    const controller = new AbortController();
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let executed = 0;
    const { session, lock } = qaHarness(t, { onExecute: async ({ signal, isCurrent }) => {
      ready();
      await pending;
      if (isCurrent() && !signal.aborted) executed++;
      return { result: ["ok"] };
    } });
    const call = session({ strategy: "fast" }, "A", controller.signal);
    await call("acquire");
    await call("prepare_plan", planInput);
    const promise = call("prepare_batch", { preflight: frame, parameters: [{ ref: "value", value: "x" }] });
    await started;
    if (reason === "reset") lock.reset();
    if (reason === "abort") controller.abort();
    if (reason === "release") await call("release");
    if (reason === "takeover") await call("prepare_batch", { preflight: { ...frame, userTakeover: true } });
    if (reason === "turn") lock.onAgentTurnAfter("A", "turn-A");
    if (reason === "close") lock.onAgentEnded("A");
    if (reason === "dispose") lock.dispose();
    finish();
    assert.equal((await promise).status, "blocked");
    assert.equal(executed, 0);
    if (reason === "takeover") {
      assert.equal((await call("renew")).reason, "user-takeover");
      await call("release");
      assert.equal((await call("acquire")).reason, "user-takeover");
    }
    if (reason === "reset" || reason === "release") assert.equal((await call("acquire")).reason, "permit-consumed");
  }
});

test("a settle timeout preserves executed progress and degrades only remaining work", async (t) => {
  const { session, batches } = qaHarness(t, { heartbeat: true });
  const call = session();
  await call("acquire");
  await call("prepare_plan", planInput);
  assert.partialDeepStrictEqual(await executeBatch(call, 1), {
    status: "fallback", reason: "settle-timeout", remaining: ["2"], effectiveStrategy: "explore",
  });
  const prepared = await call("prepare_submit", { ...submit, preflight: { ...frame, frameSeq: 2 } });
  assert.equal(prepared.status, "prepared");
  assert.doesNotMatch(prepared.freefallRunTaskParams.text, /Enter once/);
  assert.equal(batches.length, 1);
});

test("a different plan target never borrows a successful probe for the requested workflow target", async (t) => {
  const { session, batches } = qaHarness(t);
  const call = session();
  await call("acquire");
  const mismatch = await call("prepare_plan", {
    ...planInput, workflowTarget: target, semanticPlan: { ...semanticPlan, bundleId: "other.app" },
  });
  assert.equal(mismatch.reason, "target-mismatch");
  assert.equal((await call("prepare_batch", { preflight: frame })).status, "blocked");
  assert.equal(batches.length, 0);
});

test("Explore submission rechecks the selected scope, including confirmed run_code aliases", async (t) => {
  const { session } = qaHarness(t, { official: true });
  const call = session({});
  await call("acquire");
  const direct = route.tools.slice(0, 3);
  const delegated = route.tools.slice(3).map((name) => ({ via: "run_code", name: "freefall__" + name }));
  const discovery = { routes: [{ ...route, tools: direct }, { ...route, tools: delegated }] };
  assert.partialDeepStrictEqual(await call("prepare_plan", { ...planInput, discovery }), { effectiveStrategy: "explore" });
  assert.equal((await call("prepare_submit", submit)).reason, "missing-tools");
  assert.equal((await call("prepare_submit", { ...submit, capabilities: [...direct, ...delegated] })).status, "prepared");
});

test("acquiring either kind of lease requires a live host turn, never an untrusted or null token", t => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const device = { kind: "android-emulator" as const, deviceId: "emulator-5554" };
  for (const turnId of ["forged", null]) {
    assert.deepEqual(lock.acquire({ ownerAgentId: "C", parentAgentId: "B", workspaceId: null, scenarioId: "test", turnId }),
      { status: "blocked", reason: "missing-turn-id" });
    assert.deepEqual(lock.deviceAcquire("C", turnId, device), { status: "blocked", reason: "missing-turn-id" });
  }
  lock.onAgentTurnBefore("C", null);
  assert.equal(lock.deviceAcquire("C", null, device).status, "blocked");
  lock.onAgentTurnBefore("C", "real");
  assert.equal(lock.deviceAcquire("C", "forged", device).status, "blocked");
  assert.equal(lock.deviceAcquire("C", "real", device).status, "held");
  lock.onAgentTurnAfter("C", "real");
  assert.equal(lock.getProtectedAgentIds().size, 0);
});
