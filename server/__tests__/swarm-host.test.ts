import assert from "node:assert/strict";
import { test } from "node:test";
import { isActiveSwarmClaim, type SwarmClaim } from "../../shared/swarm-board.ts";
import { success, swarmHost } from "./helpers/swarm-host.ts";

function randomIndex(seed: number) {
  let value = seed;
  return (length: number) => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return Math.floor(value / 2 ** 32 * length);
  };
}

for (const seed of [235, 619, 20261230]) {
  test("resident lifecycle, seed " + seed, async t => {
    const choose = randomIndex(seed);
    const steps: string[] = [];
    const host = await swarmHost(t, {
      pageSize: 2, timers: t.mock.timers, pluginRows: 2,
      faults: { "agents.list": { delayMs: 1 }, "timeline.refetch": { delayMs: 2 } },
    });
    const workers = 3;
    let operation = 0;
    const nextId = () => "op-" + ++operation;
    const claims = () => host.state().board.claims!.filter(isActiveSwarmClaim);
    const indexOf = (claim: SwarmClaim) => host.state().workerPool!.workers.findIndex(w => w.agentId === claim.agentId);
    async function update(claim: SwarmClaim, status: "in_progress" | "done", next = false) {
      const actor = host.agent(indexOf(claim));
      actor.status = "running";
      return success(await host.board({
        action: "update", operationId: nextId(), taskId: claim.taskId, claimId: claim.claimId,
        expectedVersion: claim.version, status, ...(status === "done" && { evidence: "verified", next }),
      }, actor));
    }
    async function interrupt(index: number, outcome: "failed" | "canceled") {
      const actor = index < 0 ? host.root : host.agent(index);
      await host.pause(actor, nextId(), outcome);
      if (actor !== host.root) await host.checkAlert(actor, outcome);
      await host.complete(actor);
      assert.deepEqual(host.pauses(), []);
    }
    const actions = {
      async progress() {
        const active = claims();
        assert.equal(active.length, workers);
        await Promise.all(active.map(claim => update(claim, "in_progress")));
      },
      async next(index: number) {
        const result = await update(claims()[index], "done", true);
        assert.ok("next" in result && result.next);
      },
      async pull(index: number) {
        const claim = claims()[index];
        const workerIndex = indexOf(claim);
        await update(claim, "done");
        const worker = host.state().workerPool!.workers[workerIndex];
        const result = success(await host.board({
          action: "claim_next", operationId: nextId(), expectedVersion: worker.workerVersion,
        }, host.agent(workerIndex)));
        assert.ok("claim" in result && result.claim);
      },
      async post() {
        success(await host.board({ action: "post", operationId: nextId(), expectedVersion: host.state().board.revision,
          messageKind: "finding", body: "Review complete" }));
      },
      worker: (index: number) => interrupt(index, "failed"),
      commander: () => interrupt(-1, "failed"),
      cancel: (index: number) => interrupt(index, "canceled"),
      reload: host.reload,
      async timeout() {
        host.timeoutNext("agents.list");
        const result = await host.board({ action: "read" });
        assert.equal(result.ok, false);
        success(await host.board({ action: "read" }));
      },
    };
    try {
      await host.start(workers, workers + 2);
      assert.ok(host.calls.get("agents.list")! > host.scans());
      const remaining = Object.keys(actions) as (keyof typeof actions)[];
      while (remaining.length) {
        const [action] = remaining.splice(choose(remaining.length), 1);
        const index = choose(workers);
        steps.push(action + "(" + index + ")");
        await actions[action](index);
      }
      steps.push("deliver");
      for (const claim of claims()) await update(claim, "done");
      assert.ok(host.state().board.tasks.every(task => task.status === "done"));
      await host.verify();
    } catch (error) {
      t.diagnostic("seed " + seed + ": " + steps.join(" -> "));
      throw error;
    }
  });
}

test("closed commander reopens with the same resident claim", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, pageSize: 1, pluginRows: 1 });
  const [claim] = await host.start();
  await host.close(host.root);
  assert.equal(host.root.status, "closed");
  await host.reopen(host.root);
  assert.equal(host.root.status, "idle");
  await host.complete(host.root);
  success(await host.board({ action: "update", operationId: "submit", taskId: claim.taskId, claimId: claim.claimId,
    expectedVersion: claim.version, status: "done", evidence: "verified" }, host.agent()));
  await host.verify();
});

test("worker failure stays visible across a cold reload and a transient list timeout", async t => {
  const host = await swarmHost(t, {
    timers: t.mock.timers, pluginRows: 2, pageSize: 1,
    faults: { "agents.list": { failAt: [1] } },
  });
  assert.equal((await host.board({ action: "read" })).ok, false);
  const [claim] = await host.start();
  await host.pause(host.root, "commander-stop", "canceled");
  await host.pause(host.agent(), "worker-stop");
  await host.reload();
  await host.checkAlert(host.agent(), "failed");
  await host.complete(host.root);
  await host.complete(host.agent());
  success(await host.board({ action: "update", operationId: "deliver", taskId: claim.taskId, claimId: claim.claimId,
    expectedVersion: claim.version, status: "done", evidence: "reviewed" }, host.agent()));
  await host.verify();
});

test("two residents submit independent seats on one collaborative task", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, collaborativeSeats: 2, pageSize: 2 });
  const claims = await host.start(2, 1);
  assert.equal(claims[0].taskId, claims[1].taskId);
  assert.notEqual(claims[0].slotId, claims[1].slotId);
  for (const [index, claim] of claims.entries()) {
    success(await host.board({ action: "update", operationId: "seat-" + index, taskId: claim.taskId,
      claimId: claim.claimId, expectedVersion: claim.version, status: "done", evidence: "verified" }, host.agent(index)));
  }
  assert.equal(host.state().board.tasks[0].status, "done");
  await host.verify();
});
