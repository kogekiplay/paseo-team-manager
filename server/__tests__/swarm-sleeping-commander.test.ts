import assert from "node:assert/strict";
import { test } from "node:test";
import { success, swarmHost } from "./helpers/swarm-host.ts";

type Host = Awaited<ReturnType<typeof swarmHost>>;
const hour = 60 * 60_000;

function scope(host: Host) {
  const { workspaceId, id: rootCommanderId } = host.root;
  const { runId, generation } = host.state().board;
  return { workspaceId, rootCommanderId, runId, generation };
}

async function propose(host: Host) {
  const [claim] = await host.start();
  const actor = host.agent();
  success(await host.board({
    action: "propose_tasks", operationId: "post", claimId: claim.claimId, expectedVersion: claim.version,
    tasks: [{ title: "Review", roleId: "backend", goal: "Review the change" }],
  }, actor));
  success(await host.board({ action: "update", operationId: "finish", claimId: claim.claimId, taskId: claim.taskId,
    expectedVersion: claim.version, status: "done", evidence: "checked" }, actor));
  await host.complete(actor);
  const task = host.state().board.tasks[1];
  assert.equal(task.approvalState, "proposed");
  return { ...scope(host), taskId: task.taskId, expectedVersion: task.version, operationId: "approve",
    decision: "approve_task" as const };
}

test("after an hour idle, approval wakes the commander and only the needed resident", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
  const request = await propose(host);
  await host.advance(hour);
  assert.equal(host.agent().status, "closed");
  await host.close(host.root);
  await host.reload();
  const { runtime, paseo, root } = host;
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, {
    workspaceId: root.workspaceId, dashboardVersion: 1, allowClosedRootRead: true,
  });
  assert.equal(snapshot?.state?.board.runId, request.runId);
  assert.deepEqual(host.opens, []);
  success(await runtime.decideSwarmPool(paseo, root, request));
  await host.flushScheduler();
  assert.deepEqual(host.opens, [{ id: root.id, trigger: "reload" }, { id: host.agent().id, trigger: "reload" }]);
  assert.equal(host.state().board.claims?.find(row => row.taskId === request.taskId)?.agentId, host.agent().id);
});

test("brief confirmation and pool scaling load a closed commander", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const { runtime, paseo, root } = host;
  success(await host.board({ action: "set_brief", operationId: "brief", brief: "Review", briefApproval: "required",
    expectedVersion: 0 }));
  await host.close(root);
  success(await runtime.decideBrief(paseo, { ...scope(host), operationId: "confirm", decision: "confirm",
    expectedVersion: host.state().board.revision, briefVersion: host.state().board.brief!.version }));
  assert.equal(host.state().board.brief?.status, "confirmed");
  success(await host.enqueue(0, 1));
  await host.close(root);
  success(await runtime.mutateSwarmPool(paseo, root, { ...scope(host), action: "scale_pool",
    operationId: "scale", pool: [{ roleId: "backend", count: 1 }], expectedVersion: host.state().workerPool!.poolVersion }));
  assert.equal(host.creates.length, 1);
  assert.equal(host.calls.get("agents.reload"), 2);
});

test("approval of a changed worker configuration dispatches from a sleeping commander", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  success(await host.enqueue(0, 1));
  const frontend = host.settings.presets[0].members.find(member => member.roleId === "frontend")!;
  frontend.model = "candidate";
  success(await host.submit({ operationId: "scale", pool: [{ roleId: "backend", count: 1 }] }));
  const job = host.state().workerDispatchJobs![0];
  assert.equal(job.phase, "awaiting_authorization");
  await host.close(host.root);
  success(await host.runtime.decideSwarmPool(host.paseo, host.root, { ...scope(host), operationId: "authorize",
    decision: "approve_authorization", authorizationId: job.workerId, expectedVersion: host.state().workerPool!.poolVersion }));
  assert.equal(host.state().workerDispatchJobs![0].phase, "queued");
  assert.equal(host.calls.get("agents.reload"), 1);
});

test("concurrent decisions share one reload and replay the same operation", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, faults: { "agents.reload": { delayMs: 25 } } });
  const input = await propose(host);
  await host.close(host.root);
  const reject = () => host.runtime.decideSwarmPool(host.paseo, host.root, { ...input, decision: "reject_task" });
  const responses = await Promise.all([reject(), reject()]);
  assert.equal(host.calls.get("agents.reload"), 1);
  assert.deepEqual(responses.map(item => item.replayed).sort(), [false, true], JSON.stringify(responses));
});

test("a failed commander reload is retryable and makes no decision", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const input = await propose(host);
  await host.close(host.root);
  const decide = () => host.runtime.decideSwarmPool(host.paseo, host.root, input);
  host.timeoutNext("agents.reload");
  assert.partialDeepStrictEqual(await decide(), { ok: false, code: "COMMANDER_WAKE_FAILED" });
  assert.equal(host.state().board.tasks[1].approvalState, "proposed");
  success(await decide());
  assert.equal(host.calls.get("agents.reload"), 2);
});

test("commander reload times out before the host RPC and keeps the outstanding load shared", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const input = await propose(host);
  await host.close(host.root);
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const loading = new Promise<void>(resolve => { finish = resolve; });
  const ref = host.paseo.agents.ref;
  const reload = t.mock.fn(async () => {
    start();
    await loading;
    await host.reopen(host.root);
  });
  t.mock.method(host.paseo.agents, "ref", (id: string) => ({ ...ref(id), reload }));
  const decide = () => host.runtime.decideSwarmPool(host.paseo, host.root, input);
  const first = decide();
  await started;
  await host.advance(15_000);
  assert.partialDeepStrictEqual(await first, { ok: false, code: "COMMANDER_WAKE_FAILED" });
  assert.equal(host.state().board.tasks[1].approvalState, "proposed");
  const retry = decide();
  finish();
  success(await retry);
  assert.equal(reload.mock.callCount(), 1);
});

test("a sleeping commander still sees a reported worker exit across restart", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  await host.before(host.agent(), "work");
  await host.close(host.agent());
  for (let i = 0; i < 20; i++) await host.advance(500);
  assert.equal(host.state().parentAlerts?.[0].status, "settled");
  await host.close(host.root);
  await host.reload();
  const snapshot = await host.runtime.getWorkspaceBoardSnapshot(host.paseo, host.root.id, {
    workspaceId: host.root.workspaceId, dashboardVersion: 1, allowClosedRootRead: true,
  });
  assert.ok(snapshot?.summary?.watchdog.warnings.some(warning =>
    warning.kind === "agent_exited_unsubmitted" && warning.claimId === claim.claimId));
  assert.deepEqual(host.opens, []);
});

test("a sleeping commander between queue inspection and the close hook keeps its alert", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  await host.start();
  await host.pause(host.agent(), "failed");
  const alert = host.state().parentAlerts![0];
  assert.equal(alert.status, "pending");
  host.root.status = "closed";
  for (let i = 0; i < 10; i++) await host.advance(500);
  assert.equal(host.state().parentAlerts![0].status, "pending");
  await host.close(host.root);
  await host.reload();
  assert.deepEqual(host.opens, []);
  await host.reopen(host.root);
  for (let i = 0; i < 20; i++) await host.advance(500);
  assert.equal(host.notifications.filter(item => item.id === alert.messageId).length, 1);
});

for (const outcome of ["canceled", "failed"] as const) {
  test("completion survives " + outcome + ", idle cleanup and plugin reload until a clean user turn", async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
    const [claim] = await host.start();
    await host.pause(host.root, "stop", outcome);
    success(await host.board({ action: "update", operationId: "deliver", taskId: claim.taskId, claimId: claim.claimId,
      expectedVersion: claim.version, status: "done", evidence: "reviewed" }, host.agent()));
    await host.complete(host.agent());
    await host.advance(hour);
    const { pendingNotifications, deliveryState, criticalAlerts, capacityDeferrals } = host.state();
    assert.ok(pendingNotifications?.length || criticalAlerts?.length);
    await host.close(host.root);
    await host.reload();
    assert.deepEqual(host.state().deliveryState, deliveryState);
    assert.deepEqual(host.state().pendingNotifications, pendingNotifications);
    assert.deepEqual(host.state().criticalAlerts, criticalAlerts);
    assert.deepEqual(host.state().capacityDeferrals, capacityDeferrals);
    assert.deepEqual(host.opens, []);
    await host.reopen(host.root);
    await host.advance(10000);
    assert.deepEqual(host.sent, []);
    await host.complete(host.root);
    for (let i = 0; i < 20; i++) await host.advance(500);
    assert.equal(host.sent.length, 1);
    assert.deepEqual(host.pauses(), []);
  });
}
