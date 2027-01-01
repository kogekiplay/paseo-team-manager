import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { SWARM_DOORBELL_LIMITS as limits } from "../../shared/swarm-routing.ts";
import { swarmDeliveryKey } from "../../shared/swarm-runtime-state.ts";
import { evaluateSwarmStall } from "../swarm-stall.ts";
import { roleId, success, swarmHost } from "./helpers/swarm-host.ts";

async function terminalRun(t: TestContext) {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [old, latest] = await host.start(2);
  success(await host.board({ action: "update", operationId: "fail", status: "failed", blocker: "blocked",
    taskId: old.taskId, claimId: old.claimId, expectedVersion: old.version }, host.agent()));
  await host.complete(host.agent());
  await host.advance(100);
  success(await host.board({ action: "update", operationId: "finish", status: "done", evidence: "checked",
    taskId: latest.taskId, claimId: latest.claimId, expectedVersion: latest.version }, host.agent(1)));
  await host.complete(host.agent(1));
  const { board, stallState } = host.state();
  assert.ok(stallState && !stallState.paused);
  assert.ok(board.tasks.find(task => task.taskId === old.taskId)!.updatedAtMs < stallState.lastProgressAtMs);
  return { host, prior: stallState };
}

for (const action of ["read", "events", "shrink"] as const) {
  test("commander " + action + " persists a terminal pause through later watchdog checks", async t => {
    const { host, prior } = await terminalRun(t);
    if (action === "shrink") {
      success(await host.submit({ operationId: "shrink", pool: [{ roleId, count: 0 }] }));
      assert.equal(host.state().workerPool!.desiredByRole[roleId], 0);
      assert.ok(host.state().journal!.events.some(event => event.kind === "pool_changed" && event.seq > prior.lastProgressEventSeq));
    } else if (action === "events") {
      const key = swarmDeliveryKey(host.state().board);
      const page = success(await host.board({ action, afterSeq: prior.lastProgressEventSeq - 1, limit: 1 }));
      assert.ok("events" in page && page.events[0]?.seq === prior.lastProgressEventSeq);
      assert.ok(host.state().deliveryState![key].lastReadSeq < prior.lastProgressEventSeq);
    } else {
      success(await host.board({ action }));
    }
    const { saved } = await host.snapshot();
    assert.deepEqual(saved.stallState, { ...prior, paused: true, lastReminderAtMs: Date.now() });
    await host.advance(4 * limits.stallAfterMs);
    assert.deepEqual(host.state().stallState, saved.stallState);
    assert.ok(!host.state().journal!.events.some(event => event.wakeReason === "stall"));
    const idle = { swarmActive: true, nowMs: Date.now(), members: [],
      activeTurnAgentIds: new Set<string>(), pendingWakeupAgentIds: new Set<string>() };
    const result = evaluateSwarmStall({ ...saved, ...idle, lastProgressEventSeq: saved.journal!.seq });
    assert.equal(result.stallState.paused, true);
    assert.equal(result.nextDeadlineMs, null);
  });
}

test("a new pool plan restarts the stopped watchdog at zero capacity without a board read", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  success(await host.board({ action: "update", operationId: "finish", status: "done", evidence: "checked",
    taskId: claim.taskId, claimId: claim.claimId, expectedVersion: claim.version }, host.agent()));
  await host.complete(host.agent());
  for (let i = 0; i < 10 && !host.sent.length; i++) await host.advance(limits.mergeWindowMs);
  await host.consumeWake();
  success(await host.submit({ operationId: "shrink", pool: [{ roleId, count: 0 }] }));
  await host.advance(limits.stallAfterMs);
  const watchdog = host.runtime["watchdog"];
  assert.equal(host.state().stallState?.paused, true);
  assert.equal(watchdog.getNextDeadlineMs(), null);

  success(await host.enqueue(1, 1));
  await host.runtime.flush();
  assert.equal(host.state().workerPool!.desiredByRole[roleId], 0);
  assert.equal(watchdog.getNextDeadlineMs(), Date.now() + limits.stallAfterMs);
  await host.advance(limits.stallAfterMs);
  const reminder = host.state().journal!.events.find(event => event.wakeReason === "stall");
  assert.partialDeepStrictEqual(reminder, { taskId: "job-1", targetAgentId: host.root.id,
    deliveryStatus: "deferred", summary: "dispatch_ready" });
});

test("a pool enqueue retires an unsent failure review while the new task is still claimed", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  success(await host.board({ action: "update", operationId: "fail", status: "failed", blocker: "blocked",
    taskId: claim.taskId, claimId: claim.claimId, expectedVersion: claim.version }, host.agent()));
  await host.complete(host.agent());
  const bell = host.runtime["bells"].get(host.state().serverId)!;
  await bell.flush(host.root.id, host.root.id);
  await host.consumeWake();
  const delivered = [...host.sent];
  await host.advance(limits.stallAfterMs);
  const before = host.state();
  const review = before.pendingNotifications?.find(item => !item.needsResync && item.wakeReason === "stall");
  assert.ok(review && !review.needsResync && review.taskId === claim.taskId);
  assert.equal(before.stallState?.paused, true);

  success(await host.enqueue(1, 1));
  await host.flushScheduler();
  const { saved } = await host.snapshot();
  assert.equal(saved.board.tasks.find(task => task.taskId === "job-1")?.status, "claimed");
  await bell.flush(host.root.id, host.root.id);
  assert.deepEqual(host.sent, delivered);
  assert.ok(!host.state().pendingNotifications?.some(item => item.throughSeq === review.throughSeq));
  assert.deepEqual(saved.stallState, {
    lastProgressAtMs: Date.now(), lastProgressEventSeq: before.journal!.seq + 1,
    reminderCount: 0, lastReminderAtMs: null, paused: false,
  });
});

test("reading just the last review event across a gap pauses an older snapshot", async t => {
  const { host, prior } = await terminalRun(t);
  const { serverId, rootCommanderId, board } = host.state();
  const reminder = { ...prior, reminderCount: 1, lastReminderAtMs: Date.now() };
  success(await host.runtime["store"].mutateRoot(serverId, rootCommanderId, () => ({
    stallState: reminder,
    context: { explicitEvents: [{ kind: "peer_wake", targetAgentId: rootCommanderId, wakeReason: "stall",
      deliveryStatus: "queued", summary: "review" }] },
  })));
  const page = success(await host.board({ action: "events", limit: 1 }));
  assert.ok("events" in page && page.events[0]?.wakeReason === "stall");
  const { saved } = await host.snapshot();
  assert.ok(saved.deliveryState![swarmDeliveryKey(board)].lastReadSeq < prior.lastProgressEventSeq);
  assert.deepEqual(saved.stallState, { ...reminder, paused: true });
});

test("adding pool capacity leaves a pending terminal review eligible", async t => {
  const { host, prior } = await terminalRun(t);
  success(await host.submit({ operationId: "grow", pool: [{ roleId, count: 3 }] }));
  assert.deepEqual(host.state().stallState, prior);
});
