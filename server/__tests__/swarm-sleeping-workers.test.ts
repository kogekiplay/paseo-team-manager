import assert from "node:assert/strict";
import { test } from "node:test";
import { success, swarmHost } from "./helpers/swarm-host.ts";

const hour = 60 * 60_000;
const mention = (taskId: string) => ({
  action: "post", messageKind: "mention", toTaskId: taskId, operationId: "reply", body: "Continue review",
});

async function receive(host: Awaited<ReturnType<typeof swarmHost>>, reason: string) {
  assert.ok(host.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === reason));
  for (let i = 0; i < 30 && host.state().pendingNotifications?.length; i++) await host.advance(500);
  assert.deepEqual(host.opens, [{ id: host.agent().id, trigger: "message" }]);
  assert.ok(host.state().journal?.events.some(event => event.targetAgentId === host.agent().id &&
    event.kind === "peer_wake" && event.deliveryStatus === "queued"));
}

for (const restart of [false, true]) {
  test("a sleeping owner receives a reply once" + (restart ? " after restart" : ""), async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
    const [claim] = await host.start();
    const actor = host.agent();
    await host.complete(actor);
    await host.advance(hour - 1);
    assert.equal(actor.status, "idle");
    await host.advance(1);
    assert.equal(actor.status, "closed");
    if (restart) await host.reload();
    const summary = await host.summary();
    assert.ok(summary);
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

for (const reason of ["archive", "delete", "interrupted"] as const) {
  test("an unavailable owner still reports exit on " + reason, async t => {
    const host = await swarmHost(t);
    const [claim] = await host.start();
    const actor = host.agent();
    if (reason === "interrupted") await host.before(actor, "work");
    else await host.complete(actor);
    await host.close(actor, reason === "interrupted" ? undefined : reason);
    assert.ok((await host.summary())?.watchdog.warnings.some(w => w.kind === "agent_exited_unsubmitted"));
    assert.deepEqual((await host.board(mention(claim.taskId))).ok, false);
    assert.deepEqual(host.opens, []);
  });
}
