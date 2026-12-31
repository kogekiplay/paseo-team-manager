import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { success, swarmHost } from "./helpers/swarm-host.ts";

const hour = 60 * 60_000;
type Host = Awaited<ReturnType<typeof swarmHost>>;
const mention = (taskId: string) => ({
  action: "post", messageKind: "mention", toTaskId: taskId, operationId: "reply", body: "Continue review",
});

async function receive(host: Host, reason: string) {
  assert.ok(host.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === reason));
  for (let i = 0; i < 30 && host.state().pendingNotifications?.length; i++) await host.advance(500);
  assert.deepEqual(host.opens, [{ id: host.agent().id, trigger: "message" }]);
  assert.ok(host.state().journal?.events.some(event => event.targetAgentId === host.agent().id &&
    event.kind === "peer_wake" && event.deliveryStatus === "queued"));
}

async function sleepPool(host: Host, count = 1, sleeping = count) {
  success(await host.submit({ operationId: "pool", pool: [{ roleId: "backend", count }] }));
  for (let i = 0; i < sleeping; i++) await host.complete(host.agent(i));
  const reads = host.calls.get("timeline.refetch");
  await host.advance(hour);
  await host.flushScheduler();
  assert.equal(host.calls.get("timeline.refetch"), reads);
  for (let i = 0; i < sleeping; i++) assert.equal(host.agent(i).status, "closed");
  assert.deepEqual(host.opens, []);
  assert.deepEqual(host.pauses(), []);
}

for (const restart of [false, true]) {
  test("reloads only the required idle residents once" + (restart ? " across restart" : ""), async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, concurrency: 3 });
    await sleepPool(host, 3);
    if (restart) await host.reload();
    success(await host.enqueue(0, 2));
    await Promise.all([host.flushScheduler(), host.flushScheduler()]);
    const claims = host.state().board.claims ?? [];
    assert.equal(claims.length, 2);
    assert.deepEqual(host.opens, claims.map(claim => ({ id: claim.agentId, trigger: "reload" })));
    assert.equal(host.creates.length, 3);
    for (let i = 0; i < 30 && host.state().pendingNotifications?.length; i++) await host.advance(500);
    await host.reload();
    await host.flushScheduler();
    assert.deepEqual(host.state().board.claims, claims);
    assert.equal(host.calls.get("agents.reload"), 2);
    for (const claim of claims) {
      assert.equal(host.notifications.filter(item => item.recipient === claim.agentId).length, 2);
    }
    assert.deepEqual(host.pauses(), []);
  });
}

test("a worker closed again before the next scan is replaced after one reload", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, firstReload: "closeAgain" });
  await sleepPool(host);
  success(await host.enqueue(0, 1));
  await host.flushScheduler();
  assert.equal(host.calls.get("agents.reload"), 1);
  assert.equal(host.state().workerPool!.workers[0].state, "retired");
  assert.equal(host.creates.length, 2);
  await host.complete(host.agent(1));
  await host.flushScheduler();
  assert.equal(host.state().board.claims?.[0]?.agentId, host.agent(1).id);
});

for (const firstReload of ["lostReply", "lostReplyAndRead"] as const) {
  test("an open worker survives a reload timeout: " + firstReload, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, firstReload });
    await sleepPool(host);
    success(await host.enqueue(0, 1));
    await host.flushScheduler();
    assert.equal(host.calls.get("agents.reload"), 1);
    assert.equal(host.creates.length, 1);
    assert.equal(host.state().board.claims?.[0]?.agentId, host.agent().id);
  });
}

test("releasing a claim permits a new reload after the next hour idle", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
  await sleepPool(host);
  success(await host.enqueue(0, 1));
  await host.flushScheduler();
  const first = host.state().board.claims![0];
  success(await host.board({ action: "update", operationId: "finish", status: "done", evidence: "reviewed",
    claimId: first.claimId, taskId: first.taskId, expectedVersion: first.version }, host.agent()));
  await host.complete(host.agent());
  await host.advance(hour);
  assert.equal(host.agent().status, "closed");
  success(await host.enqueue(1, 1));
  await host.flushScheduler();
  assert.equal(host.calls.get("agents.reload"), 2);
  assert.equal(host.state().board.claims?.[0]?.agentId, first.agentId);
});

test("restart removes a legacy closed pause only from a verified sleeping idle resident", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
  await sleepPool(host);
  await host.seedClosedCursor();
  assert.deepEqual(host.pauses(), ["closed"]);
  await host.reload();
  assert.deepEqual(host.pauses(), []);
  success(await host.enqueue(0, 1));
  await host.flushScheduler();
  assert.equal(host.state().board.claims?.[0]?.agentId, host.agent().id);
});

test("prefers a compatible awake worker and respects a reduced concurrency limit", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, concurrency: 2 });
  await sleepPool(host, 2, 1);
  await host.complete(host.agent(1));
  success(await host.enqueue(0, 1));
  await host.flushScheduler();
  assert.equal(host.state().board.claims?.[0]?.agentId, host.agent(1).id);
  assert.deepEqual(host.opens, []);
  host.setConcurrency(1);
  success(await host.enqueue(1, 1));
  await host.flushScheduler();
  assert.deepEqual(host.opens, []);
  assert.equal(host.state().board.claims?.length, 1);
});

test("a task pinned to a worktree wakes its resident even when a main worker is awake", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
  const tree = join(host.root.cwd, "tree");
  execFileSync("git", ["init", "-q", "-b", "main", host.root.cwd]);
  execFileSync("git", ["worktree", "add", "--orphan", "-b", "topic", tree], { cwd: host.root.cwd, stdio: "pipe" });
  host.workspaces.set("tree", { id: "tree", workspaceDirectory: tree, workspaceKind: "worktree",
    projectId: "project", parentWorkspaceId: host.root.workspaceId, branch: "topic", metadata: {} });
  const task = { roleId: "backend", title: "Inspect", isolation: "worktree", existingWorkspaceId: "tree",
    branchName: "topic", goal: "Check files" };
  success(await host.submit({ operationId: "pool", pool: [{ roleId: "backend", count: 2 }],
    tasks: [{ ...task, taskId: "first" }] }));
  const index = host.state().workerPool!.workers.findIndex(w => w.workspaceId === "tree");
  const actor = host.agent(index);
  const pull = success(await host.board({ action: "claim_next", operationId: "pull",
    expectedVersion: host.state().workerPool!.workers[index].workerVersion }, actor));
  assert.ok("claim" in pull && pull.claim);
  success(await host.board({ action: "update", operationId: "finished", status: "done", evidence: "checked",
    claimId: pull.claim.claimId, taskId: "first", expectedVersion: pull.claim.version }, actor));
  await host.complete(actor);
  await host.advance(hour);
  await host.complete(host.agent(1 - index));
  success(await host.submit({ operationId: "more", pool: [], tasks: [{ ...task, taskId: "second" }] }));
  await host.flushScheduler();
  assert.deepEqual(host.opens, [{ id: actor.id, trigger: "reload" }]);
  assert.equal(host.state().board.claims?.[0]?.agentId, actor.id);
  assert.equal(host.creates.length, 2);
});

for (const refused of [false, true]) {
  test("retires a failed reload once and " + (refused ? "reports a refused replacement" : "fills its seat"), async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, faults: {
      "agents.reload": { failAt: [1], code: "AGENT_NOT_FOUND" },
      ...(refused && { "agents.create": { failAt: [2], code: "PROVIDER_UNAVAILABLE" } }),
    } });
    await sleepPool(host);
    success(await host.enqueue(0, 1));
    await host.flushScheduler();
    assert.equal(host.state().workerPool?.workers[0].state, "retired");
    assert.equal(host.calls.get("agents.create"), 2);
    if (refused) {
      const alert = host.state().parentAlerts?.find(alert => alert.kind === "dispatch_failed");
      assert.equal(alert?.lastErrorCode, "PROVIDER_UNAVAILABLE");
      assert.match(alert.frozenText ?? "", /提供商不可用/);
      await host.reload();
    } else {
      await host.complete(host.agent(1));
      await host.flushScheduler();
      assert.equal(host.state().board.claims?.[0]?.agentId, host.agent(1).id);
    }
    await host.advance(60_000);
    await host.flushScheduler();
    assert.equal(host.calls.get("agents.reload"), 1);
    assert.equal(host.calls.get("agents.create"), 2);
  });
}

for (const restart of [false, true]) {
  test("a sleeping owner receives a reply once" + (restart ? " after restart" : ""), async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
    const [claim] = await host.start();
    const actor = host.agent();
    await host.complete(actor);
    await host.advance(hour - 1);
    assert.equal(actor.status, "idle");
    const reads = host.calls.get("timeline.refetch") ?? 0;
    await host.advance(1);
    assert.equal(actor.status, "closed");
    if (restart) await host.reload();
    const summary = await host.summary();
    assert.ok(summary);
    assert.equal(host.calls.get("timeline.refetch"), reads + (restart ? 2 : 1));
    assert.deepEqual(host.state().board.claims, [claim]);
    assert.equal((await host.board({ action: "read" }, actor)).ok, false);
    const drop = await host.board({ action: "resolve", resolution: "drop_task", operationId: "drop",
      taskId: claim.taskId, expectedVersion: host.state().board.tasks[0].version });
    assert.ok(!drop.ok && drop.code === "INVALID_TRANSITION");
    const prior = host.notifications.length;
    success(await host.board(mention(claim.taskId)));
    await receive(host, "mention");
    assert.equal(summary.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"), false);
    assert.equal(actor.status, "idle");
    await host.reload();
    await host.advance(5000);
    assert.equal(host.notifications.slice(prior).filter(item => item.recipient === actor.id).length, 1);
    assert.deepEqual(host.state().board.claims, [claim]);
    assert.deepEqual(host.pauses(), []);
  });
}

test("a sleeping reviewer receives a new version of its contract", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
  success(await host.submit({ operationId: "launch", pool: [{ roleId: "backend", count: 1 }],
    tasks: [{ roleId: "backend", title: "Review", taskId: "review", goal: "Check API", contractRefs: ["spec@1"] }] }));
  const contract = (body: string) => host.board({ action: "post", messageKind: "contract", operationId: body,
    contractKey: "spec", body, expectedVersion: host.state().board.revision });
  success(await contract("first"));
  success(await host.board({ action: "resolve", operationId: "accept", resolution: "accept_contract",
    contractKey: "spec", expectedVersion: 1 }));
  success(await host.board({ action: "claim_next", operationId: "pull",
    expectedVersion: host.state().workerPool!.workers[0].workerVersion }, host.agent()));
  await host.complete(host.agent());
  await host.advance(hour);
  success(await contract("second"));
  await receive(host, "contract");
});

test("a sleeping owner receives the completion of its last awaited task", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
  const [owner, peer] = await host.start(2);
  success(await host.board({ action: "update", status: "blocked", operationId: "wait", taskId: owner.taskId,
    claimId: owner.claimId, expectedVersion: owner.version, waitingOn: [peer.taskId] }, host.agent()));
  await host.complete(host.agent());
  await host.advance(hour);
  success(await host.board({ action: "update", status: "done", operationId: "finished", taskId: peer.taskId,
    claimId: peer.claimId, expectedVersion: peer.version, evidence: "checked" }, host.agent(1)));
  await receive(host, "dependency");
});

const grace = 5 * 60_000;
const exitReported = (host: Host) => host.state().journal?.events.some(event =>
  event.kind === "watchdog_flagged" && event.warningKind === "agent_exited_unsubmitted");

for (const tail of [0, 19, 20]) {
  test("interruption probes at most 20 rows, untagged tail=" + tail, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    await host.start();
    await host.complete(host.agent());
    await host.before(host.agent(), "next");
    for (let i = 0; i < tail; i++) host.appendTimeline(host.agent(),
      { type: "plugin", id: "p" + i, pluginId: "other", kind: "status", version: 1, data: {} });
    await host.reload();
    const reads = host.calls.get("timeline.refetch") ?? 0;
    await host.close(host.agent());
    assert.equal(!!exitReported(host), tail < 20);
    assert.equal((await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"), tail < 20);
    assert.equal(host.calls.get("timeline.refetch"), reads + 1);
  });
}

test("a reported exit stays actionable on reload until the owner reopens", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  await host.before(host.agent(), "interrupted");
  await host.close(host.agent());
  for (let i = 0; i < 20 && !host.state().parentAlerts?.some(item => item.status === "settled"); i++) {
    await host.advance(500);
  }
  const sent = host.state().parentAlerts?.find(alert => alert.claimId === claim.claimId);
  assert.equal(sent?.status, "settled");
  assert.ok(host.notifications.some(item => item.id === sent?.messageId));
  const withdrawals = host.calls.get("queue.withdraw");
  await host.reload();
  assert.equal(host.calls.get("queue.withdraw"), withdrawals);
  assert.ok((await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"));
  assert.equal(host.notifications.filter(item => item.id === sent?.messageId).length, 1);
  await host.reopen(host.agent());
  assert.deepEqual(host.pauses(), []);
  await host.complete(host.agent());
  await host.close(host.agent());
  await host.reload();
  assert.ok(!(await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"));
});

for (const resume of [true, false]) {
  test("shutdown persists an unsent exit before startup recovery, resume=" + resume, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    const [claim] = await host.start();
    await host.pause(host.root, "stopped");
    await host.before(host.agent(), "interrupted");
    // The daemon snapshots running agents before closeAllAgents and drains the hooks before disposal.
    await host.close(host.agent());
    const alert = (await host.snapshot()).saved.parentAlerts?.find(item => item.claimId === claim.claimId);
    assert.equal(alert?.status, "pending");
    await host.reload();
    await host.complete(host.root);
    await host.advance(5000);
    assert.equal(host.notifications.some(item => item.id === alert?.messageId), false);
    if (resume) {
      await host.reopen(host.agent());
      await host.before(host.agent(), "startup-resume");
    }
    await host.advance(grace);
    for (let i = 0; i < 20; i++) await host.advance(500);
    assert.equal(host.notifications.filter(item => item.id === alert?.messageId).length, resume ? 0 : 1);
  });
}

for (const resume of [false, true]) {
  test("a daemon restart waits for interrupted owners, resumeOnStartup=" + resume, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    const [claim] = await host.start();
    await host.before(host.agent(), "first-turn");
    const reads = host.calls.get("timeline.refetch") ?? 0;
    await host.restart(resume);
    assert.ok(!exitReported(host));
    await host.advance(grace - 1);
    assert.ok(!exitReported(host));
    assert.equal(host.agent().status, resume ? "running" : "closed");
    await host.advance(1);
    assert.equal(exitReported(host), !resume);
    assert.equal((await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"), !resume);
    assert.deepEqual(host.state().board.claims, [claim]);
    assert.deepEqual(host.opens, resume ? [{ id: claim.agentId, trigger: "startup" }] : []);
    if (!resume) {
      assert.equal(host.calls.get("timeline.refetch"), reads + 1);
      await host.reload();
      assert.ok((await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"));
      success(await host.board({ action: "resolve", resolution: "drop_task", operationId: "drop",
        taskId: claim.taskId, expectedVersion: host.state().board.tasks[0].version }));
    }
  });
}

test("a persistently unreadable timeline keeps a sleeping owner reachable after five probes", async t => {
  const failAt: number[] = [];
  const host = await swarmHost(t, { timers: t.mock.timers, faults: { "timeline.refetch": { failAt } } });
  const [claim] = await host.start();
  await host.before(host.agent(), "unfinished");
  await host.reload();
  const reads = host.calls.get("timeline.refetch") ?? 0;
  for (let i = 1; i <= 5; i++) failAt.push(reads + i);
  await host.close(host.agent());
  await host.advance(grace);
  for (let i = 0; i < 8; i++) await host.summary();
  assert.ok(!exitReported(host));
  assert.equal(host.calls.get("timeline.refetch"), reads + 5);
  success(await host.board(mention(claim.taskId)));
  await receive(host, "mention");
});

for (const reason of ["archive", "delete", "interrupted"] as const) {
  test("an unavailable owner still reports exit on " + reason, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    const [claim] = await host.start();
    const actor = host.agent();
    if (reason === "interrupted") await host.before(actor, "work");
    else await host.complete(actor);
    await host.close(actor, reason === "interrupted" ? undefined : reason);
    assert.ok((await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"));
    await host.reload();
    if (reason === "interrupted") await host.advance(grace);
    assert.ok((await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"));
    assert.equal((await host.board(mention(claim.taskId))).ok, false);
    assert.deepEqual(host.opens, []);
    if (reason === "interrupted") {
      await host.reopen(actor);
      assert.deepEqual(host.pauses(), []);
      assert.equal((await host.board({ action: "read" }, actor)).ok, true);
    }
  });
}
