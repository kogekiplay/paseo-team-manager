import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { requiredFreefallTools, type DesktopQaIdentity, type DesktopQaScenario } from "../../shared/freefall-qa.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import type { HostPaseoApi } from "../paseo-types.ts";

function applicant(ownerAgentId: string) {
  return { ownerAgentId, turnId: "turn-" + ownerAgentId, parentAgentId: "team-" + ownerAgentId,
    workspaceId: "workspace-" + ownerAgentId, scenarioId: "fixture" };
}

function lease(lock: DesktopQaCoordinator, ownerAgentId = "A"): DesktopQaIdentity {
  const result = lock.acquire(applicant(ownerAgentId));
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
  activeTaskIds: [], unknownPendingCommands: false, mode: "background", appName: "FixtureApp",
  syntheticMarker: "QA-9827", privateModeBound: true, frameSeq: 1,
  blankFrame: false, errorLabel: false, missingPermissions: false, fullScreenPrivacy: false,
};
const request = { scenario, preflight, capabilities: [...requiredFreefallTools] };

function toolFixture(lock: DesktopQaCoordinator) {
  const settings = { ...DEFAULT_TEAM_SETTINGS, enableFreefallMcp: true };
  const tool = createDesktopQaLockTool(() => settings, "/tmp", lock);
  const agent = {
    id: "A", parentAgentId: "team-A", workspaceId: "workspace-A", provider: "codex",
    title: "[qa] fixture", cwd: "/tmp/fixture", background: false, metadata: {},
  };
  const labels = { [LABEL_KEYS.role]: "qa", [PARENT_AGENT_ID_LABEL]: agent.parentAgentId };
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { ...agent, labels, status: "running" } }) }) } } as unknown as HostPaseoApi;
  const context = { agent, paseo, signal: new AbortController().signal };
  return { tool, call: (input: object) => tool.execute(input, context) };
}

test("MCP input is one closed object with discoverable nested report and action fields", () => {
  const { tool } = toolFixture(new DesktopQaCoordinator());
  const schema = z.toJSONSchema(tool.input, { io: "input" });
  assert.equal(schema.type, "object");
  assert.ok(!("oneOf" in schema) && !("anyOf" in schema));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["action"]);
  assert.deepEqual(Object.keys(schema.properties!).sort(), [
    "action", "scenarioId", "turnId", "leaseToken", "singleStep", "scenario", "capabilities", "preflight", "retry",
    "taskId", "observedTasks", "userTakeover", "reason", "externalTaskStillRunning", "report",
  ].sort());
  assert.partialDeepStrictEqual(schema.properties, {
    action: { enum: ["acquire", "status", "renew", "prepare_submit", "bind_task", "check_stop", "release"] },
    scenario: { properties: { steps: { items: { properties: { hasSideEffect: { type: "boolean" } } } } } },
    preflight: { properties: { frameSeq: { type: "integer" } } },
    report: { type: "object", properties: { assertions: { type: "array", items: {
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

test("release accepts intermediate task records and app events without frame numbers after a single bound submission", async (t) => {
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
    assert.partialDeepStrictEqual(response.structuredContent, { status: "released", report: { status: "passed", taskId: 42 } });
    assert.equal(lock.status("A").status, "idle");
  }
});

test("simultaneous A/B/C requests across workspaces share one holder and FIFO, without leaking the holder", async (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const names = ["A", "B", "C"];
  const results = await Promise.all(names.map(async (id) => lock.acquire(applicant(id))));
  assert.deepEqual(results.map((result) => result.status), ["held", "queued", "queued"]);
  const first = lease(lock);
  assert.equal(results[0].status, "held");
  assert.equal(results[0].leaseToken, first.leaseToken);
  assert.equal(results[0].renewAfterMs, 30_000);
  for (const [index, id] of ["B", "C"].entries()) {
    const ticket = lock.acquire(applicant(id));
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
  lock.acquire(applicant("B"));
  lock.acquire(applicant("C"));
  assert.equal(lock.release({ ownerAgentId: "B" }).status, "withdrawn");
  for (now = 100_000; now <= 600_000; now += 100_000) {
    const renewal = lock.renew(held);
    assert.equal(renewal.status, "held");
    assert.equal(renewal.expiresAt, now + 120_000);
  }
  assert.equal(lock.status("C").status, "idle");
  assert.equal(lock.acquire(applicant("D")).status, "queued");
  now = 720_000;
  assert.equal(lock.status("D").status, "held");
  assert.equal(lock.release(held).status, "blocked");
});

test("external activity and abnormal expiry require fresh idle preflight, never stopping an external task", (t) => {
  let now = 0;
  const lock = new DesktopQaCoordinator({ now: () => now, ttlMs: 200 });
  t.after(() => lock.dispose());
  const first = lease(lock);
  lock.acquire(applicant("B"));
  const external = { ...request, preflight: { ...preflight, activeTaskIds: [87] } };
  assert.deepEqual(lock.prepareSubmit({ ...first, ...external }), { status: "blocked", reason: "external-task-active" });
  assert.equal(lock.getRosterSummary("team-B").state, "waiting-external");
  assert.equal(lock.release({ ...first, externalTaskStillRunning: true }).status, "released");
  const second = lease(lock, "B");
  assert.equal(lock.prepareSubmit({ ...second, ...external }).status, "blocked");
  assert.equal(lock.prepareSubmit({ ...second, ...request }).status, "prepared");
  assert.equal(lock.getRosterSummary("team-A").state, "held");
  lock.acquire(applicant("C"));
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
  assert.deepEqual(lock.acquire(applicant("A")), { status: "blocked", reason: "permit-consumed" });
});

test("binding is idempotent per attempt, retry cannot change the scenario or repeat a completed side effect", (t) => {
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
  assert.equal(lock.bindTask(bind).status, "held");
  assert.equal(lock.bindTask(bind).status, "held");
  assert.equal(lock.bindTask({ ...bind, taskId: 8 }).status, "blocked");
  const retry = {
    diagnosis: "Blocked on render", blockedTaskId: 7, authorizationScope: scenario.authorizationScope,
    steps: [
      { id: "1", status: "executed" as const, safeToRetry: true },
      { id: "2", status: "not-executed" as const, safeToRetry: true },
    ],
  };
  assert.equal(lock.prepareSubmit({ ...input, retry, scenario: { ...scenario, syntheticData: ["changed"] } }).status, "blocked");
  assert.equal(lock.prepareSubmit({ ...input, retry: { ...retry, authorizationScope: "another" } }).status, "blocked");
  const second = lock.prepareSubmit({ ...input, retry, preflight: { ...preflight, frameSeq: 3 } });
  assert.equal(second.status, "prepared");
  assert.equal(second.attempt, 2);
  assert.doesNotMatch(second.freefallRunTaskParams.text, /Enter once/);
  assert.match(second.freefallRunTaskParams.text, /Read result/);
  assert.equal(lock.bindTask(bind).status, "blocked");
  assert.equal(lock.bindTask({ ...bind, taskId: 8 }).status, "held");
  assert.equal(lock.prepareSubmit({ ...input, retry: { ...retry, blockedTaskId: 8 } }).status, "blocked");
  now = 9_000;
  const result = lock.release({ ...held, externalTaskStillRunning: false, report: {
    taskStatus: "done", targetMatches: true, postFrameSeq: 4, assertions: [
      { checkpointId: "result", requirement: "status", frameSeq: 4, status: "passed", evidence: "Visible token=masked" },
    ],
  } });
  assert.equal(result.status, "released");
  assert.equal(result.report?.status, "passed");
  assert.equal(result.report.taskId, 8);
  assert.equal(result.report.elapsedMs, now);
  assert.doesNotMatch(JSON.stringify(result.report), /masked/);
  assert.equal(lock.getRosterSummary("team-A").state, "idle");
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
  assert.equal(lock.checkStop(input).allowed, true);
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
  lock.acquire({ ...applicant("A"), refresh: () => pending });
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
  lock.acquire({ ...applicant("A"), refresh });
  lock.acquire(applicant("B"));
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
  assert.deepEqual(lock.acquire(applicant("A")), { status: "blocked", reason: "disposed" });
});

test("turn identity, end hooks and disposal clear holders and tickets, including pending liveness", async () => {
  const lock = new DesktopQaCoordinator();
  const pending = () => new Promise<never>(() => {});
  lock.acquire({ ...applicant("A"), refresh: pending });
  const check = lock.checkLiveness();
  lock.acquire(applicant("B"));
  lock.acquire(applicant("C"));
  lock.onAgentTurnAfter("A", "old");
  lock.onAgentTurnAfter("B", "turn-B");
  assert.equal(lock.status("B").status, "idle");
  assert.equal(lock.status("A").status, "held");
  lock.onAgentTurnAfter("A", "turn-A");
  assert.equal(lock.status("C").status, "held");
  lock.onAgentEnded("C");
  await check;
  lock.acquire({ ...applicant("A"), refresh: pending });
  lock.acquire(applicant("B"));
  const final = lock.checkLiveness();
  lock.dispose();
  await final;
  assert.equal(lock.getRosterSummary("team-A").queueLength, 0);
  assert.equal(lock.getRosterSummary("team-A").state, "idle");
  assert.equal(lock.acquire(applicant("C")).status, "blocked");
});

test("takeover even before submission freezes this turn across release and changes of scenario", (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const held = lease(lock);
  assert.equal(lock.release({ ...held, reason: "user-takeover" }).status, "released");
  assert.deepEqual(lock.acquire({ ...applicant("A"), scenarioId: "other" }), { status: "blocked", reason: "user-takeover" });
  lock.onAgentTurnAfter("A", held.turnId);
  const next = lease(lock);
  const taken = lock.prepareSubmit({ ...next, ...request, preflight: { ...preflight, userTakeover: true } });
  assert.deepEqual(taken, { status: "blocked", reason: "user-takeover" });
  assert.equal(lock.checkAct(next, preflight, "user-request"), false);
  assert.equal(lock.release(next).status, "released");
  assert.deepEqual(lock.acquire(applicant("A")), { status: "blocked", reason: "user-takeover" });
});

test("reporting at a TTL boundary cannot release the next holder", (t) => {
  let now = 0;
  const lock = new DesktopQaCoordinator({ now: () => now++, ttlMs: 100 });
  t.after(() => lock.dispose());
  const held = lease(lock);
  lock.prepareSubmit({ ...held, ...request });
  lock.bindTask({ ...held, taskId: 42 });
  lock.acquire(applicant("B"));
  const current = lock.status("A");
  assert.equal(current.status, "held");
  now = current.expiresAt - 1;
  const result = lock.release({ ...held, report: { taskStatus: "blocked", targetMatches: true, assertions: [] } });
  assert.equal(result.status, "released");
  assert.equal(result.report?.status, "blocked");
  assert.equal(lock.status("B").status, "held");
});
