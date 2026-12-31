import assert from "node:assert/strict";
import { test } from "node:test";
import { success, swarmHost } from "./helpers/swarm-host.ts";

type Host = Awaited<ReturnType<typeof swarmHost>>;
type Actor = Host["root"];
const grace = 5 * 60_000;
const hour = 60 * 60_000;

// Short steps let each delivery finish before the next timer. An idle commander takes its queued messages.
async function run(host: Host, ms: number) {
  for (let left = ms; left > 0; left -= 500) {
    await host.advance(Math.min(left, 500));
    if (host.root.status === "idle" && (await host.paseo.agents.ref(host.root.id).queue.list()).items.length) {
      await host.consumeWake();
    }
  }
}

const exits = (host: Host, taskId = "") => host.sent.filter(text => text.includes("已退出") && text.includes(taskId));
const stalls = (host: Host) => host.sent.filter(text => text.includes("暂时无法推进"));

// Paseo closes every agent at once. Their hooks can arrive in any order before the plugin stops.
async function shutdown(host: Host, first: "commander" | "worker", workers: Actor[]) {
  for (const actor of first === "commander" ? [host.root, ...workers] : [...workers, host.root]) await host.close(actor);
  await host.reload();
}

async function resume(host: Host, actor: Actor, turnId: string) {
  await host.reopen(actor);
  await host.before(actor, turnId);
}

for (const first of ["commander", "worker"] as const) {
  for (const resumed of [false, true]) {
    test(`a shutdown closing the ${first} first reports each unresumed claim once, resumed=${resumed}`, async t => {
      const host = await swarmHost(t, { timers: t.mock.timers });
      const claims = await host.start(2);
      const workers = [host.agent(0), host.agent(1)];
      for (const actor of workers) await host.before(actor, "work-" + actor.id);
      await shutdown(host, first, workers);
      if (resumed) await resume(host, workers[0], "startup");
      await host.reopen(host.root);
      await run(host, grace - 1000);
      assert.deepEqual(exits(host), []);
      await run(host, 15_000);
      assert.equal(exits(host, claims[0].taskId).length, resumed ? 0 : 1);
      assert.equal(exits(host, claims[1].taskId).length, 1);
      const delivered = exits(host).length;
      await host.reload();
      await run(host, grace + 15_000);
      await shutdown(host, first, resumed ? [workers[0]] : []);
      if (resumed) await resume(host, workers[0], "startup-again");
      await host.reopen(host.root);
      await run(host, grace + 15_000);
      assert.equal(exits(host).length, delivered);
      assert.deepEqual(stalls(host), []);
      assert.deepEqual(host.state().board.claims?.map(claim => claim.claimId), claims.map(claim => claim.claimId));
    });
  }
}

for (const commander of ["stopped", "closed"] as const) {
  test(`a ${commander} commander never receives an exit from before the worker reopened`, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
    const [claim] = await host.start();
    if (commander === "stopped") await host.pause(host.root, "stopped", "canceled");
    await host.before(host.agent(), "work");
    await shutdown(host, "worker", [host.agent()]);
    assert.equal(host.state().parentAlerts?.find(alert => alert.claimId === claim.claimId)?.status, "pending");
    if (commander === "stopped") await host.reopen(host.root);
    await run(host, 60_000);
    await resume(host, host.agent(), "startup");
    await host.after(host.agent(), "startup", "completed");
    assert.equal(host.state().parentAlerts?.find(alert => alert.claimId === claim.claimId)?.status, "suppressed");
    await host.reload();
    await host.advance(hour);
    assert.equal(host.agent().status, "closed");
    assert.deepEqual(host.sent, []);
    if (commander === "closed") await host.reopen(host.root);
    await host.complete(host.root);
    await run(host, 15_000);
    assert.deepEqual(exits(host), []);
    assert.deepEqual(host.state().board.claims, [claim]);
  });
}

for (const first of ["commander", "worker"] as const) {
  for (const interrupted of [false, true]) {
    test(`a paused worker gets startup grace when the ${first} closes first, interrupted=${interrupted}`, async t => {
      const host = await swarmHost(t, { timers: t.mock.timers });
      const [claim] = await host.start();
      const actor = host.agent();
      await host.pause(actor, "paused", "canceled");
      await run(host, 10_000);
      if (interrupted) await host.before(actor, "interrupted");
      await shutdown(host, first, [actor]);
      await host.reopen(host.root);
      await run(host, grace - 1);
      assert.deepEqual(exits(host), []);
      await run(host, 15_000);
      assert.equal(exits(host, claim.taskId).length, 1);
      assert.ok(host.pauses().includes("user_canceled"));
      await host.reload();
      await run(host, grace + 15_000);
      assert.equal(exits(host).length, 1);
      assert.deepEqual(stalls(host), []);
    });
  }
}

test("two shutdowns on one claim retire only the first interrupted turn", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  const actor = host.agent();
  await host.before(actor, "first");
  await shutdown(host, "worker", [actor]);
  const first = host.state().parentAlerts![0].messageId;
  await resume(host, actor, "second");
  await host.reopen(host.root);
  await shutdown(host, "commander", [actor]);
  await host.reopen(host.root);
  await run(host, grace - 1);
  assert.deepEqual(exits(host), []);
  await run(host, 15_000);
  assert.equal(exits(host, claim.taskId).length, 1);
  assert.ok(!host.notifications.some(item => item.id === first));
});

test("a recorded interruption survives two restarts and a failed timeline lookup", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  await host.before(host.agent(), "interrupted");
  await shutdown(host, "commander", [host.agent()]);
  await host.reload();
  host.timeoutNext("timeline.refetch");
  await host.reopen(host.root);
  await run(host, grace - 1);
  assert.deepEqual(host.sent, []);
  await run(host, 15_000);
  assert.equal(exits(host, claim.taskId).length, 1);
  await host.reload();
  await run(host, grace + 10_000);
  assert.equal(host.sent.length, 1);
});

test("a crash without close hooks stages one exit at the end of startup grace", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  await host.before(host.agent(), "interrupted");
  await host.restart();
  await run(host, grace - 1);
  assert.deepEqual(host.sent, []);
  await run(host, 15_000);
  assert.equal(exits(host, claim.taskId).length, 1);
  await host.reload();
  await run(host, grace + 10_000);
  assert.equal(host.sent.length, 1);
});

test("a crash without close hooks retries a timed out timeline scan and reports exactly one exit", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  await host.before(host.agent(), "interrupted");
  const reads = host.calls.get("timeline.refetch") ?? 0;
  host.timeoutNext("timeline.refetch");
  await host.restart();
  await host.summary();
  await run(host, grace - 1);
  assert.deepEqual(exits(host), []);
  await run(host, 15_000);
  assert.equal(exits(host, claim.taskId).length, 1);
  await host.summary();
  await run(host, 15_000);
  assert.equal(exits(host).length, 1);
  assert.equal(host.calls.get("timeline.refetch"), reads + 2);
});

test("reopening after delivery leaves the receipt and allows a later interruption", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  const actor = host.agent();
  await host.before(actor, "first");
  await host.close(actor);
  await run(host, 10_000);
  const first = host.state().parentAlerts![0];
  assert.equal(first.status, "settled");
  await resume(host, actor, "second");
  await shutdown(host, "commander", [actor]);
  await host.reopen(host.root);
  await run(host, grace - 1);
  assert.deepEqual(host.state().parentAlerts?.find(alert => alert.messageId === first.messageId), first);
  assert.equal(exits(host, claim.taskId).length, 1);
  await run(host, 15_000);
  assert.equal(exits(host, claim.taskId).length, 2);
  assert.equal(host.notifications.filter(item => item.id === first.messageId).length, 1);
});

test("a confirmed pending exit survives a reload while the commander is stopped", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  await host.pause(host.root, "stop", "canceled");
  await host.before(host.agent(), "work");
  await shutdown(host, "commander", [host.agent()]);
  await host.reopen(host.root);
  await host.advance(grace);
  await host.reload();
  assert.deepEqual(host.sent, []);
  await host.complete(host.root);
  await run(host, 15_000);
  assert.equal(exits(host, claim.taskId).length, 1);
});

for (const resolution of ["reassign_task", "drop_task"] as const) {
  test(`${resolution} retires only the affected claim's pending exit`, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    const [first, second] = await host.start(2);
    await host.pause(host.root, "stop", "canceled");
    const actors = [host.agent(), host.agent(1)];
    for (const actor of actors) await host.before(actor, "work-" + actor.id);
    await shutdown(host, "worker", actors);
    await host.reopen(host.root);
    await host.advance(grace);
    success(await host.board({ action: "resolve", resolution, operationId: "resolve",
      taskId: first.taskId, expectedVersion: host.state().board.tasks[0].version }));
    await host.complete(host.root);
    await run(host, 15_000);
    assert.deepEqual(exits(host, first.taskId), []);
    assert.equal(exits(host, second.taskId).length, 1);
  });
}

test("a second claim on the same worker has its own exit", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [first] = await host.start(1, 2);
  const actor = host.agent();
  await host.before(actor, "first");
  await shutdown(host, "worker", [actor]);
  await host.reopen(host.root);
  await resume(host, actor, "resume-first");
  const result = success(await host.board({
    action: "update", operationId: "next", claimId: first.claimId, taskId: first.taskId,
    expectedVersion: first.version, status: "done", evidence: "checked", next: true,
  }, actor));
  const second = host.state().board.claims!.find(claim => claim.claimId !== first.claimId);
  assert.ok(second && second.agentId === actor.id, JSON.stringify(result));
  await shutdown(host, "worker", [actor]);
  await host.reopen(host.root);
  await run(host, grace - 1);
  assert.deepEqual(exits(host), []);
  await run(host, 15_000);
  assert.deepEqual(exits(host, first.taskId), []);
  assert.equal(exits(host, second.taskId).length, 1);
});
