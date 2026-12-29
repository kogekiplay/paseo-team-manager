import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { evaluateSwarmWatchdog, type SwarmWatchdogSummary } from "../../shared/swarm-watchdog.ts";
import { SwarmWatchdogRetry, SwarmWatchdogScheduler, type SwarmWatchdogUpdateEvent } from "../swarm-watchdog.ts";

class FakeClock {
  private timeMs = 0;
  private timer?: { atMs: number; callback: () => void; referenced: boolean; unref(): void };
  readonly now = () => this.timeMs;

  readonly setTimeoutFn = (callback: () => void, delayMs: number) => {
    assert.equal(this.timer, undefined, "overlapping timers");
    assert.ok(delayMs >= 0 && delayMs <= 2_147_483_647);
    this.timer = {
      atMs: this.timeMs + delayMs, callback, referenced: true,
      unref() { this.referenced = false; },
    };
    return this.timer;
  };

  readonly clearTimeoutFn = (handle: unknown) => {
    assert.equal(handle, this.timer);
    assert.equal(this.timer?.referenced, false);
    this.timer = undefined;
  };

  get dueMs() {
    if (this.timer) assert.equal(this.timer.referenced, false);
    return this.timer?.atMs ?? null;
  }

  async advanceTo(timeMs: number) {
    assert.ok(timeMs >= this.timeMs);
    this.timeMs = timeMs;
    const timer = this.timer;
    if (timer && timer.atMs <= timeMs) {
      this.clearTimeoutFn(timer);
      timer.callback();
      await flush();
    }
  }
}

function deferred() {
  let resolve!: (summary: SwarmWatchdogSummary | null) => void;
  const promise = new Promise<SwarmWatchdogSummary | null>(done => { resolve = done; });
  return { promise, resolve };
}

function summary(evaluatedAtMs: number, nextDeadlineMs: number | null = null): SwarmWatchdogSummary {
  return {
    evaluatedAtMs, nextDeadlineMs, warnings: [], warningCount: 0, errorCount: 0,
    bottleneckReason: "none", recommendedAction: "none",
  };
}

function warnings(nowMs: number, taskIds = ["task"], ownerAgentId = "owner") {
  return evaluateSwarmWatchdog({
    nowMs, reservations: [], agents: [{ agentId: ownerAgentId, status: "running", updatedAtMs: nowMs }],
    capacity: { totalAvailableSlots: 1, overSubscribedBy: 0 },
    tasks: [
      { taskId: "ready", status: "pending", updatedAtMs: 0 },
      ...taskIds.map(taskId => ({ taskId, status: "claimed" as const, updatedAtMs: 0, ownerAgentId })),
    ],
    thresholds: { claimedNoStartMs: 0 },
  });
}

function collect(scheduler: SwarmWatchdogScheduler) {
  const events: SwarmWatchdogUpdateEvent[] = [];
  scheduler.subscribe(event => events.push(event));
  return events;
}

test("cold Roots retain future and overdue expiry without a live summary", async () => {
  const clock = new FakeClock();
  const calls: number[] = [];
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, expiresAtMs: () => calls.length < 3 ? 10 : null,
    evaluateRoot: async (_, now) => {
      calls.push(now);
      return null;
    },
  });
  await scheduler.notifyRootActivity("cold");
  assert.equal(clock.dueMs, 10);
  await clock.advanceTo(10);
  assert.equal(clock.dueMs, 2010);
  await clock.advanceTo(2010);
  assert.deepEqual(calls, [0, 10, 2010]);
  assert.equal(clock.dueMs, null);
});

test("a retry remains scheduled from its deadline until the timer consumes it", async () => {
  const clock = new FakeClock();
  let now = 0;
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, now: () => now,
    evaluateRoot: async () => {
      if (!now) throw new SwarmWatchdogRetry();
      return null;
    },
  });
  await scheduler.notifyRootActivity("root");
  assert.equal(clock.dueMs, 2_000);
  now = 2_000;
  assert.ok(scheduler.hasScheduledWork("root"));
  await clock.advanceTo(now);
  assert.equal(scheduler.hasScheduledWork("root"), false);
  assert.equal(clock.dueMs, null);
});

test("a null summary keeps the last runtime receipt deadline until settlement", async () => {
  const clock = new FakeClock();
  let pending = true;
  let calls = 0;
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, runtimeDeadlineMs: () => pending ? 0 : null,
    evaluateRoot: async () => {
      if (++calls === 2) pending = false;
      return null;
    },
  });
  await scheduler.notifyRootActivity("draining");
  assert.equal(clock.dueMs, 2000);
  assert.deepEqual(scheduler.listSummaries(), []);
  await clock.advanceTo(2000);
  assert.equal(calls, 2);
  assert.equal(clock.dueMs, null);
});

test("idle, disabled and deadline-free roots own no timer, and null removes the last root", async () => {
  const clock = new FakeClock();
  let enabled = false;
  let calls = 0;
  let result: SwarmWatchdogSummary | null = summary(0);
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, isEnabled: () => enabled, evaluateRoot: async () => { calls++; return result; },
  });
  assert.equal(scheduler.getNextDeadlineMs(), null);
  assert.equal(clock.dueMs, null);
  await scheduler.notifyRootActivity("a");
  assert.equal(calls, 0);
  assert.equal(clock.dueMs, null);

  enabled = true;
  await scheduler.notifyRootActivity("a");
  assert.deepEqual(scheduler.listSummaries(), [{ rootKey: "a", summary: result }]);
  assert.equal(clock.dueMs, null);
  result = summary(0, 10);
  await scheduler.notifyRootActivity("a");
  assert.equal(clock.dueMs, 10);
  result = null;
  await scheduler.notifyRootActivity("a");
  assert.equal(scheduler.getSummary("a"), null);
  assert.deepEqual(scheduler.listSummaries(), []);
  assert.equal(clock.dueMs, null);

  result = summary(0, 20);
  await scheduler.notifyRootActivity("a");
  enabled = false;
  await scheduler.notifyRootActivity("b");
  assert.equal(clock.dueMs, null);
  assert.equal(calls, 4);
  enabled = true;
  await scheduler.notifyRootActivity("b");
  enabled = false;
  await clock.advanceTo(20);
  assert.equal(clock.dueMs, null);
  assert.equal(calls, 5);
});

test("a due runtime receipt retries failed draining commits with capped backoff", async () => {
  const clock = new FakeClock();
  let failures = 6;
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, runtimeDeadlineMs: () => failures >= 0 ? 0 : null,
    evaluateRoot: async () => {
      if (failures-- > 0) throw new Error("DOORBELL_COMMIT_FAILED");
      return null;
    },
  });
  await scheduler.notifyRootActivity("cold");
  for (const delay of [2000, 5000, 15000, 30000, 60000, 60000]) {
    assert.equal(clock.dueMs, clock.now() + delay);
    await clock.advanceTo(clock.now() + delay);
  }
  assert.equal(clock.dueMs, null);
});

test("runtime work skipped by a live sender retains a bounded retry", async () => {
  const clock = new FakeClock();
  let sending = true;
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, runtimeDeadlineMs: () => sending ? 0 : null,
    evaluateRoot: async () => sending ? { ...summary(clock.now()), bottleneckReason: "draining" } : null,
  });
  await scheduler.notifyRootActivity("busy");
  assert.equal(clock.dueMs, 2_000);
  sending = false;
  await clock.advanceTo(2_000);
  assert.equal(clock.dueMs, null);
  assert.deepEqual(scheduler.listSummaries(), []);
});

test("one timer moves earlier and later, evaluates only tied due roots and rearms for the rest", async () => {
  const clock = new FakeClock();
  const deadlines = new Map([["a", 40], ["b", 20], ["c", 20]]);
  const calls: [string, number][] = [];
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: async (key, now) => {
      calls.push([key, now]);
      const deadline = deadlines.get(key)!;
      return summary(now, deadline > now ? deadline : null);
    },
  });
  await scheduler.notifyRootActivity("a");
  assert.equal(clock.dueMs, 40);
  await Promise.all([scheduler.notifyRootActivity("b"), scheduler.notifyRootActivity("c")]);
  assert.equal(clock.dueMs, 20);
  deadlines.set("a", 10);
  await scheduler.notifyRootActivity("a");
  assert.equal(clock.dueMs, 10);
  deadlines.set("a", 50);
  await scheduler.notifyRootActivity("a");
  assert.equal(scheduler.getNextDeadlineMs(), 20);
  assert.equal(clock.dueMs, 20);
  calls.length = 0;
  await clock.advanceTo(19);
  assert.deepEqual(calls, []);
  await clock.advanceTo(20);
  assert.deepEqual(calls, [["b", 20], ["c", 20]]);
  assert.equal(clock.dueMs, 50);
  scheduler.removeRoot("a");
  assert.equal(clock.dueMs, null);
  assert.equal(scheduler.getNextDeadlineMs(), null);
  assert.deepEqual(scheduler.listSummaries().map(entry => entry.rootKey), ["b", "c"]);
});

test("disabling during evaluation drops late results, cancels existing deadlines and allows a fresh start", async () => {
  const clock = new FakeClock();
  const slow = deferred();
  let enabled = true;
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, isEnabled: () => enabled,
    evaluateRoot: async key => key === "slow" ? slow.promise : { ...warnings(0), nextDeadlineMs: 10 },
  });
  const events = collect(scheduler);
  await scheduler.notifyRootActivity("active");
  const pending = scheduler.notifyRootActivity("slow");
  await flush();
  assert.equal(clock.dueMs, 10);
  enabled = false;
  slow.resolve({ ...warnings(0), nextDeadlineMs: 5 });
  await pending;
  assert.equal(clock.dueMs, null);
  enabled = true;
  assert.deepEqual(scheduler.listSummaries(), []);
  await scheduler.notifyRootActivity("active");
  assert.deepEqual(events.map(event => event.rootKey), ["active", "active"]);
  assert.equal(clock.dueMs, 10);
});

test("long delays are chunked without early evaluations and late results get a zero delay", async () => {
  const clock = new FakeClock();
  const max = 2_147_483_647;
  const pending = deferred();
  const calls: number[] = [];
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: async (_, now) => {
      calls.push(now);
      if (now === 0) return summary(now, max + 10);
      if (now === max + 10) return pending.promise;
      return summary(now);
    },
  });
  await scheduler.notifyRootActivity("a");
  assert.equal(scheduler.getNextDeadlineMs(), max + 10);
  assert.equal(clock.dueMs, max);
  await clock.advanceTo(max);
  assert.deepEqual(calls, [0]);
  assert.equal(clock.dueMs, max + 10);
  await clock.advanceTo(max + 10);
  assert.equal(clock.dueMs, null);
  await clock.advanceTo(max + 30);
  pending.resolve(summary(max + 10, max + 20));
  await flush();
  assert.equal(clock.dueMs, max + 30);
  await clock.advanceTo(max + 30);
  assert.deepEqual(calls, [0, max + 10, max + 30]);
  assert.equal(clock.dueMs, null);
});

test("real progress deadlines escalate warn to error during cooldown and recovery is immediate", async () => {
  const clock = new FakeClock();
  let done = false;
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: async (_, nowMs) => evaluateSwarmWatchdog({
      nowMs, agents: [], reservations: [], capacity: { totalAvailableSlots: 1, overSubscribedBy: 0 },
      tasks: [
        { taskId: "ready", status: "pending", updatedAtMs: 0 },
        { taskId: "active", status: done ? "done" : "in_progress", updatedAtMs: 0 },
      ],
      thresholds: { staleProgressWarnMs: 10, stalledErrorMs: 20 },
    }),
  });
  const events = collect(scheduler);
  await scheduler.notifyRootActivity("root");
  assert.equal(events.length, 0);
  assert.equal(clock.dueMs, 10);
  await clock.advanceTo(10);
  assert.equal(events[0].summary.warnings[0].kind, "progress_stale");
  assert.equal(clock.dueMs, 20);
  await clock.advanceTo(20);
  assert.equal(events[1].summary.warnings[0].kind, "suspected_stall");
  assert.equal(clock.dueMs, null);
  done = true;
  await scheduler.notifyRootActivity("root");
  await scheduler.notifyRootActivity("root");
  assert.deepEqual(events.map(({ summary }) => [summary.warningCount, summary.errorCount]), [[1, 0], [0, 1], [0, 0]]);
});

test("cooldown is per root and runs from the last push, ignoring elapsed time and warning order", async () => {
  const clock = new FakeClock();
  const tasks = ["a", "b"];
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: async (_, now) => warnings(now, tasks),
  });
  const events = collect(scheduler);
  await scheduler.notifyRootActivity("first");
  await scheduler.notifyRootActivity("second");
  tasks.reverse();
  await clock.advanceTo(59_999);
  await scheduler.notifyRootActivity("first");
  assert.deepEqual(events.map(event => event.rootKey), ["first", "second"]);
  assert.deepEqual(scheduler.getSummary("first"), warnings(59_999, tasks));
  await clock.advanceTo(60_000);
  assert.equal(events.length, 2);
  await scheduler.notifyRootActivity("first");
  assert.equal(events[2].summary.evaluatedAtMs, 60_000);
  assert.equal(clock.dueMs, null);
});

test("custom cooldown, target changes, count changes and bottlenecks each refresh the summary", async () => {
  const clock = new FakeClock();
  let owner = "agent1";
  const tasks = ["a"];
  let bottleneckReason: SwarmWatchdogSummary["bottleneckReason"] = "none";
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, cooldownMs: 5, evaluateRoot: async (_, now) => ({ ...warnings(now, tasks, owner), bottleneckReason }),
  });
  const events = collect(scheduler);
  await scheduler.notifyRootActivity("root");
  await clock.advanceTo(4);
  await scheduler.notifyRootActivity("root");
  assert.equal(events.length, 1);
  await clock.advanceTo(5);
  await scheduler.notifyRootActivity("root");
  owner = "agent2";
  await scheduler.notifyRootActivity("root");
  tasks.push("b");
  await scheduler.notifyRootActivity("root");
  bottleneckReason = "capacity_limit";
  await scheduler.notifyRootActivity("root");
  assert.deepEqual(events.map(({ summary }) => [
    summary.evaluatedAtMs, summary.warnings[0].agentId, summary.warningCount, summary.bottleneckReason,
  ]), [
    [0, "agent1", 1, "none"], [5, "agent1", 1, "none"], [5, "agent2", 1, "none"],
    [5, "agent2", 2, "none"], [5, "agent2", 2, "capacity_limit"],
  ]);
});

test("bursts coalesce and in-flight activity survives a null result without blocking other roots", async () => {
  const clock = new FakeClock();
  const first = deferred();
  const calls: string[] = [];
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: async (key, now) => {
      calls.push(key);
      if (calls.length === 1) return first.promise;
      return summary(now, key === "a" ? 20 : 30);
    },
  });
  const pending = scheduler.notifyRootActivity("a");
  void scheduler.notifyRootActivity("a");
  await flush();
  void scheduler.notifyRootActivity("a");
  void scheduler.notifyRootActivity("a");
  await scheduler.notifyRootActivity("b");
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(clock.dueMs, 30);
  first.resolve(null);
  await pending;
  assert.deepEqual(calls, ["a", "b", "a"]);
  assert.equal(clock.dueMs, 20);
});

test("a slow evaluation spanning its deadline queues one follow-up and leaves other deadlines armed", async () => {
  const clock = new FakeClock();
  const slow = deferred();
  const calls: number[] = [];
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: async (key, now) => {
      if (key === "b") return summary(now, 40);
      calls.push(now);
      if (calls.length === 2) return slow.promise;
      return summary(now, now + 10);
    },
  });
  await scheduler.notifyRootActivity("a");
  await scheduler.notifyRootActivity("b");
  await clock.advanceTo(5);
  const pending = scheduler.notifyRootActivity("a");
  await flush();
  await clock.advanceTo(10);
  assert.deepEqual(calls, [0, 5]);
  assert.equal(clock.dueMs, 40);
  slow.resolve(summary(5));
  await pending;
  assert.deepEqual(calls, [0, 5, 10]);
  assert.equal(clock.dueMs, 20);
  scheduler.clearAll();
  assert.equal(clock.dueMs, null);
});

test("sync throws and rejected evaluations consume due deadlines without spinning or losing other roots", async () => {
  const clock = new FakeClock();
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: (key, now) => {
      if (key === "broken") throw new Error("sync");
      if (now === 10) return Promise.reject(new Error("async"));
      return Promise.resolve(summary(now, now === 0 ? (key === "a" ? 10 : 20) : null));
    },
  });
  await scheduler.notifyRootActivity("broken");
  assert.deepEqual(scheduler.listSummaries(), []);
  await scheduler.notifyRootActivity("a");
  await scheduler.notifyRootActivity("b");
  await clock.advanceTo(10);
  assert.equal(clock.dueMs, 20);
  assert.deepEqual(scheduler.getSummary("a"), summary(0, 10));
  await clock.advanceTo(20);
  assert.equal(clock.dueMs, null);
  await scheduler.notifyRootActivity("a");
  assert.deepEqual(scheduler.getSummary("a"), summary(20));
});

test("removed and cleared roots reject stale results even after reuse of the key", async () => {
  const clock = new FakeClock();
  const obsolete = deferred();
  const cleared = deferred();
  const results = [obsolete.promise, Promise.resolve(summary(0, 20)), cleared.promise];
  const scheduler = new SwarmWatchdogScheduler({ ...clock, evaluateRoot: () => results.shift()! });
  const events = collect(scheduler);
  const old = scheduler.notifyRootActivity("a");
  await flush();
  scheduler.removeRoot("a");
  await scheduler.notifyRootActivity("a");
  obsolete.resolve({ ...warnings(0), nextDeadlineMs: 10 });
  await old;
  assert.deepEqual(scheduler.getSummary("a"), summary(0, 20));
  assert.equal(clock.dueMs, 20);
  const next = scheduler.notifyRootActivity("a");
  await flush();
  scheduler.clearAll();
  cleared.resolve({ ...warnings(0), nextDeadlineMs: 30 });
  await next;
  assert.deepEqual(events, []);
  assert.deepEqual(scheduler.listSummaries(), []);
  assert.equal(clock.dueMs, null);
});

test("a listener resubscribing during delivery only receives each update once", async () => {
  const clock = new FakeClock();
  const scheduler = new SwarmWatchdogScheduler({ ...clock, evaluateRoot: async (_, now) => warnings(now) });
  const received: string[] = [];
  function listener(event: SwarmWatchdogUpdateEvent) {
    received.push(event.rootKey);
    if (received.length === 1) {
      unsubscribe();
      scheduler.subscribe(listener);
    }
  }
  const unsubscribe = scheduler.subscribe(listener);
  await scheduler.notifyRootActivity("a");
  await scheduler.notifyRootActivity("b");
  assert.deepEqual(received, ["a", "b"]);
});

test("subscriber failures and mutations are isolated, unsubscribe and dispose stop delivery", async () => {
  const clock = new FakeClock();
  const late = deferred();
  let calls = 0;
  const scheduler = new SwarmWatchdogScheduler({
    ...clock, evaluateRoot: async (_, now) => {
      calls++;
      if (calls === 3) return late.promise;
      return { ...warnings(now), nextDeadlineMs: 10 };
    },
  });
  scheduler.subscribe(event => { event.summary.warnings.length = 0; throw new Error("subscriber"); });
  scheduler.subscribe(async () => { throw new Error("async subscriber"); });
  const events = collect(scheduler);
  let updates = 0;
  const unsubscribe = scheduler.subscribe(() => updates++);
  await scheduler.notifyRootActivity("a");
  unsubscribe();
  await scheduler.notifyRootActivity("b");
  assert.equal(updates, 1);
  assert.equal(events[0].summary.warnings.length, 1);
  scheduler.listSummaries()[0].summary.warnings.length = 0;
  assert.equal(scheduler.getSummary("a")?.warnings.length, 1);
  assert.equal(clock.dueMs, 10);
  const pending = scheduler.notifyRootActivity("c");
  await flush();
  void scheduler.notifyRootActivity("c");
  scheduler.dispose();
  scheduler.dispose();
  assert.equal(clock.dueMs, null);
  late.resolve({ ...warnings(0), nextDeadlineMs: 5 });
  await pending;
  scheduler.subscribe(() => updates++);
  await scheduler.notifyRootActivity("d");
  assert.equal(updates, 1);
  assert.equal(calls, 3);
  assert.equal(events.length, 2);
  assert.deepEqual(scheduler.listSummaries(), []);
  assert.equal(scheduler.getNextDeadlineMs(), null);
  assert.equal(clock.dueMs, null);
});

test("expiry retries continue at the sixty-second cap until clearing or disposal", async () => {
  for (const stop of ["exhaust", "clear", "dispose"]) {
    const clock = new FakeClock();
    let evaluations = 0;
    const scheduler = new SwarmWatchdogScheduler({
      ...clock, expiresAtMs: () => 10,
      evaluateRoot: async (_, nowMs) => {
        evaluations++;
        if (nowMs >= 10) throw new Error("WRITE_FAILED");
        return summary(nowMs);
      },
    });
    await scheduler.notifyRootActivity("root");
    await clock.advanceTo(10);
    assert.equal(clock.dueMs, 2_010);
    if (stop === "clear") scheduler.clearAll();
    if (stop === "dispose") scheduler.dispose();
    if (stop === "exhaust") {
      for (const deadline of [2_010, 7_010, 22_010, 52_010, 112_010, 172_010]) {
        assert.equal(clock.dueMs, deadline);
        await clock.advanceTo(deadline);
      }
      assert.equal(clock.dueMs, 232_010);
      scheduler.clearAll();
    }
    assert.equal(clock.dueMs, null);
    await clock.advanceTo(300_000);
    assert.equal(evaluations, stop === "exhaust" ? 8 : 2);
    scheduler.dispose();
  }
});
