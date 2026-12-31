import assert from "node:assert/strict";
import { test } from "node:test";
import { isActiveSwarmClaim, type SwarmClaim } from "../../shared/swarm-board.ts";
import { success, swarmHost } from "./helpers/swarm-host.ts";

const hour = 60 * 60_000;
type Host = Awaited<ReturnType<typeof swarmHost>>;
type Member = Host["root"];

const claimsOf = (host: Host) => host.state().board.claims?.filter(isActiveSwarmClaim) ?? [];
const residents = (host: Host) => host.state().workerPool!.workers.map((_worker, index) => host.agent(index));
const ownerOf = (host: Host, claim: SwarmClaim) => residents(host).find(actor => actor.id === claim.agentId)!;
const received = (host: Host, actor: Member) => host.notifications.filter(item => item.recipient === actor.id).length;

/** Everyone holding a slot: a resident with a task, or any session in a turn. */
function busyCount(host: Host, others: Member[] = []) {
  const running = [...residents(host), ...others].filter(actor => actor.status === "running").map(actor => actor.id);
  return new Set([...claimsOf(host).map(claim => claim.agentId), ...running]).size;
}

async function openPool(host: Host, count: number) {
  success(await host.submit({ operationId: "pool", pool: [{ roleId: "backend", count }] }));
  for (const actor of residents(host)) await host.complete(actor);
  await host.flushScheduler();
}

async function deliver(host: Host) {
  for (let i = 0; i < 30 && host.state().pendingNotifications?.length; i++) await host.advance(500);
  assert.deepEqual(host.state().pendingNotifications ?? [], []);
}

function finish(host: Host, claim: SwarmClaim, operationId: string, next: boolean) {
  return host.board({ action: "update", status: "done", operationId, taskId: claim.taskId, claimId: claim.claimId,
    expectedVersion: claim.version, evidence: "checked", next }, ownerOf(host, claim));
}

function pull(host: Host, actor: Member, operationId: string) {
  const worker = host.state().workerPool!.workers.find(row => row.agentId === actor.id)!;
  return host.board({ action: "claim_next", operationId, expectedVersion: worker.workerVersion }, actor);
}

test("15 residents finish 20 tasks after the limit drops from 128 to 8", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, concurrency: 128 });
  await openPool(host, 15);
  host.setConcurrency(8);
  success(await host.enqueue(0, 20));
  await host.flushScheduler();
  assert.equal(claimsOf(host).length, 8);
  const owners = new Set<string>();
  for (let done = 1; done <= 20; done++) {
    await host.advance(1_000);
    const [claim] = claimsOf(host);
    const actor = ownerOf(host, claim);
    owners.add(actor.id);
    await host.before(actor, "turn-" + done);
    assert.equal(busyCount(host), Math.min(8, 21 - done));
    // A worker hands off at once, pulls separately, or leaves the next task to the scheduler.
    success(await finish(host, claim, "finish-" + done, done % 3 === 0));
    if (done % 3 === 1) success(await pull(host, actor, "pull-" + done));
    await host.flushScheduler();
    assert.ok(busyCount(host) <= 8);
    await host.after(actor, "turn-" + done, "completed");
    await host.flushScheduler();
    assert.equal(busyCount(host), Math.min(8, 20 - done));
  }
  assert.ok(host.state().board.tasks.every(task => task.status === "done"));
  assert.ok(owners.size > 8);
  assert.equal(host.creates.length, 15);
});

test("a lower limit wakes and notifies only as many sleeping residents as may work", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, concurrency: 3 });
  await openPool(host, 3);
  await host.advance(hour);
  assert.ok(residents(host).every(actor => actor.status === "closed"));
  host.setConcurrency(1);
  success(await host.enqueue(0, 3));
  await host.flushScheduler();
  const [claim, ...others] = claimsOf(host);
  assert.deepEqual(others, []);
  assert.deepEqual(host.opens, [{ id: claim.agentId, trigger: "reload" }]);
  await deliver(host);
  assert.equal(received(host, ownerOf(host, claim)), 2);
  assert.equal(host.creates.length, 3);
  // The public numbers keep counting idle residents.
  assert.partialDeepStrictEqual((await host.summary())?.authoritativeCapacity, {
    totalCap: 1, totalReserved: 3, totalAvailableSlots: 0,
  });
});

test("owners still receive their assignment after the limit drops below the running work", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, concurrency: 3 });
  await openPool(host, 3);
  success(await host.enqueue(0, 4));
  await host.flushScheduler();
  const claims = claimsOf(host);
  assert.equal(claims.length, 3);
  assert.equal(host.state().pendingNotifications?.length, 3);
  host.setConcurrency(1);
  await deliver(host);
  for (const claim of claims) assert.equal(received(host, ownerOf(host, claim)), 2);
  assert.deepEqual(claimsOf(host), claims);
  assert.deepEqual(host.state().capacityDeferrals ?? [], []);
});

for (const asleep of [false, true]) {
  test("a mention reaches " + (asleep ? "a sleeping" : "an idle") + " owner while the pool exceeds the limit", async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, concurrency: 3 });
    await openPool(host, 3);
    success(await host.enqueue(0, 1));
    await host.flushScheduler();
    await deliver(host);
    const [claim] = claimsOf(host);
    const actor = ownerOf(host, claim);
    if (asleep) await host.advance(hour);
    assert.equal(actor.status, asleep ? "closed" : "idle");
    host.setConcurrency(1);
    const before = received(host, actor);
    success(await host.board({
      action: "post", messageKind: "mention", operationId: "ask", toTaskId: claim.taskId, body: "Please check",
    }));
    await deliver(host);
    assert.equal(received(host, actor), before + 1);
    assert.deepEqual(claimsOf(host), [claim]);
  });
}

test("an owner that stopped early is reminded while other tasks wait for its slot", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, concurrency: 3 });
  await openPool(host, 3);
  host.setConcurrency(1);
  success(await host.enqueue(0, 3));
  await host.flushScheduler();
  await deliver(host);
  const [claim] = claimsOf(host);
  const actor = ownerOf(host, claim);
  await host.complete(actor);
  const before = received(host, actor);
  await host.advance(180_000);
  await deliver(host);
  assert.equal(received(host, actor), before + 1);
  assert.deepEqual(claimsOf(host), [claim]);
});

for (const role of ["frontend", undefined]) {
  for (const end of ["completed", "failed", "canceled", "archive"] as const) {
    test("a waiting task starts once a member outside the pool ends: " + end + (role ? "" : ", without a role"), async t => {
      const host = await swarmHost(t, { timers: t.mock.timers, concurrency: 2 });
      await openPool(host, 2);
      host.setConcurrency(1);
      const member = host.addMember("direct", role);
      await host.before(member, "turn");
      success(await host.enqueue(0, 2));
      success(await host.board({ action: "read" }));
      await host.flushScheduler();
      assert.equal(claimsOf(host).length, 0);
      if (end === "archive") await host.close(member, end);
      else await host.after(member, "turn", end);
      await host.flushScheduler();
      assert.equal(claimsOf(host).length, 1);
      assert.equal(busyCount(host, [member]), 1);
    });
  }
}

test("residents competing for the last slot from their own turns fill it once", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, concurrency: 3 });
  await openPool(host, 3);
  host.setConcurrency(2);
  success(await host.enqueue(0, 1));
  await host.flushScheduler();
  const [held] = claimsOf(host);
  const rivals = residents(host).filter(actor => actor.id !== held.agentId);
  for (const actor of rivals) await host.before(actor, "turn-" + actor.id);
  success(await host.enqueue(1, 3));
  const answers = await Promise.all(rivals.map(actor => pull(host, actor, "pull-" + actor.id)));
  for (const answer of answers) assert.partialDeepStrictEqual(success(answer), { status: "WAITING_RESOURCE" });
  for (const [ended, actor] of rivals.entries()) {
    await host.flushScheduler();
    assert.equal(claimsOf(host).length, 1);
    assert.equal(busyCount(host), 3 - ended);
    await host.after(actor, "turn-" + actor.id, "completed");
  }
  await host.flushScheduler();
  assert.equal(claimsOf(host).length, 2);
});

test("a sleeper that cannot be reopened makes way for the next one in a pool over the limit", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true, concurrency: 3, faults: {
    "agents.reload": { failAt: [1], code: "AGENT_NOT_FOUND" },
  } });
  await openPool(host, 3);
  await host.advance(hour);
  host.setConcurrency(1);
  success(await host.enqueue(0, 1));
  await host.flushScheduler();
  assert.deepEqual(host.state().workerPool!.workers.map(worker => worker.state).sort(), ["assigned", "idle", "retired"]);
  assert.equal(host.calls.get("agents.reload"), 2);
  assert.equal(host.creates.length, 3);
});
