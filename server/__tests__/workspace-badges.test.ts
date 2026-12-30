import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as wait } from "node:timers/promises";
import {
  getWorkspaceBadgeHub, WorkspaceBadgeHub, type BadgeDirectoryPage, type BadgeRun,
  type WorkspaceBadgesEvent, type WorkspaceBadgePorts,
} from "../workspace-badges.ts";
import type { HostPaseoApi } from "../paseo-types.ts";

type Agent = BadgeDirectoryPage["entries"][number]["agent"];
type Observer = Parameters<NonNullable<BadgeDirectoryPage["subscription"]>["subscribe"]>[0];
const chief: Agent = { id: "chief", workspaceId: "main", status: "running" };
function worker(id: string, changes: Partial<Agent> = {}): Agent {
  return {
    id, parentAgentId: chief.id, workspaceId: "work", status: "running",
    labels: { "paseo-team-manager.role": "dev" }, ...changes,
  };
}
function page(agents: Agent[], nextCursor?: string): BadgeDirectoryPage {
  return { entries: agents.map(agent => ({ agent })), pageInfo: { hasMore: !!nextCursor, nextCursor } };
}

function fixture(first = page([chief, worker("a")]), more?: WorkspaceBadgePorts["list"]) {
  const observers: Observer[] = [];
  let streams = 0;
  let released = 0;
  let unsubscribed = 0;
  let scans = 0;
  let hooks = 0;
  const ports: WorkspaceBadgePorts = {
    serverId: "local", flushMs: 0,
    subscribeChanges() {
      hooks++;
      return () => { hooks--; };
    },
    async list(options) {
      if (!options.subscribe) {
        scans++;
        return more ? more(options) : first;
      }
      streams++;
      const bootstrap = { ...first, subscriptionId: "stream" + streams };
      return {
        ...bootstrap,
        subscription: {
          async release() { released++; },
          subscribe(observer) {
            observers.push(observer);
            observer.snapshot(bootstrap);
            return () => { unsubscribed++; };
          },
        },
      };
    },
  };
  return {
    ports, observers, counts: () => ({ streams, released, unsubscribed, scans, hooks }),
    update(agent: Agent) {
      observers.at(-1)!.update({ type: "agent_update", payload: { kind: "upsert", agent } });
    },
  };
}

test("300 consumers and simultaneous RPCs share one owned host directory, batch bursts, then release on the last abort", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  const source = fixture();
  const paseo = { agents: { list: source.ports.list } } as unknown as HostPaseoApi;
  const hub = getWorkspaceBadgeHub(paseo, source.ports);
  const signal = new AbortController();
  const events: WorkspaceBadgesEvent[] = [];
  const release = Array.from({ length: 300 }, (_, i) => getWorkspaceBadgeHub(paseo, source.ports)
    .subscribe(event => { if (i === 0) events.push(event); }, i === 299 ? signal.signal : undefined));
  const snapshots = await Promise.all([hub.readSnapshot(), hub.readSnapshot()]);
  assert.equal(snapshots[0].complete, true);
  assert.equal(snapshots[1].rows[0].running, 1);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.deepEqual(source.counts(), { streams: 1, released: 0, unsubscribed: 0, scans: 0, hooks: 1 });
  for (let i = 0; i < 100; i++) source.update(worker("b" + i));
  t.mock.timers.tick(125);
  await setImmediate();
  assert.deepEqual(events.map(event => event.type), ["snapshot", "delta"]);
  assert.equal(hub.snapshot().rows[0].running, 101);
  assert.equal(source.counts().scans, 0);
  release.slice(0, 299).forEach(fn => fn());
  assert.equal(source.counts().released, 0);
  signal.abort();
  assert.deepEqual(source.counts(), { streams: 1, released: 1, unsubscribed: 1, scans: 0, hooks: 0 });
  assert.deepEqual(hub.snapshot().rows, []);
  await hub.dispose();
});

test("a transient EACCES retries only unloaded Roots after 250 ms and restores the counts", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const source = fixture(page([chief]));
  const batches: string[][] = [];
  const runs: BadgeRun[] = [];
  const hub = new WorkspaceBadgeHub({
    ...source.ports, readRuns: () => runs,
    async loadRuns(ids) {
      batches.push([...ids]);
      if (batches.length === 2) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      if (ids.includes("added")) runs.push({
        rootCommanderId: "added", boundAgentIds: new Set(["worker-added"]),
        status: "active", blockedTasks: 0, warnings: 0, errors: 0,
      });
    },
  });
  t.after(() => hub.dispose());
  hub.subscribe(() => {});
  await setImmediate();
  source.update({ ...chief, id: "added" });
  source.update(worker("worker-added", { parentAgentId: "added", workspaceId: "main" }));
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(hub.snapshot().complete, false);
  hub.invalidate("runs");
  t.mock.timers.tick(249);
  await setImmediate();
  assert.deepEqual(batches, [[chief.id], ["added"]]);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(batches, [[chief.id], ["added"], ["added"]]);
  assert.partialDeepStrictEqual(hub.snapshot(), {
    complete: true, rows: [{
      workspaceId: "main", running: 1, activeRuns: 1, swarmRunning: 1, swarmRootCommanderIds: ["added"],
    }],
  });
  assert.equal(source.counts().scans, 0);
});

const retryDelays = [250, 500, 1000, 2000, 4000, 15_000, 30_000, 60_000];

test("a quiet directory recovers after repeated EACCES at the one-minute retry cap", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const source = fixture(page([chief]));
  const runs: BadgeRun[] = [];
  let attempts = 0;
  let readable = false;
  const hub = new WorkspaceBadgeHub({
    ...source.ports, readRuns: () => runs,
    async loadRuns(ids) {
      if (!ids.includes("added")) return;
      attempts++;
      if (!readable) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      runs.push({ rootCommanderId: "added", status: "active", blockedTasks: 0, warnings: 0, errors: 0 });
    },
  });
  t.after(() => hub.dispose());
  const snapshots: boolean[] = [];
  hub.subscribe(event => { if (event.type === "snapshot") snapshots.push(event.complete); });
  await setImmediate();
  source.update({ ...chief, id: "added" });
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(attempts, 1);
  const expectRetryAfter = async (ms: number) => {
    const previous = attempts;
    t.mock.timers.tick(ms - 1);
    await setImmediate();
    assert.equal(attempts, previous);
    assert.equal(hub.snapshot().complete, false);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(attempts, previous + 1);
  };
  for (const ms of retryDelays) await expectRetryAfter(ms);
  assert.equal(attempts, 9);
  assert.ok(snapshots.slice(1).every(complete => !complete));
  readable = true;
  await expectRetryAfter(60_000);
  assert.partialDeepStrictEqual(hub.snapshot(), {
    complete: true, rows: [{ workspaceId: "main", activeRuns: 1, swarmRootCommanderIds: ["added"] }],
  });
  assert.equal(snapshots.at(-1), true);
  assert.equal(source.counts().scans, 0);
  assert.equal(hub["timer"], undefined);
  t.mock.timers.tick(120_000);
  await setImmediate();
  assert.equal(attempts, 10);
});

async function cappedRetry(t: TestContext, rescan?: WorkspaceBadgePorts["list"]) {
  const source = fixture(page([chief, worker("other", { status: "idle" })]),
    rescan ?? (async () => page([chief, worker("other"), { ...chief, id: "added" }])));
  const events: WorkspaceBadgesEvent[] = [];
  let attempts = 0;
  const hub = new WorkspaceBadgeHub({
    ...source.ports, flushMs: 125,
    async loadRuns(ids) {
      if (!ids.includes("added")) return;
      attempts++;
      throw Object.assign(new Error("unreadable"), { code: "EACCES" });
    },
  });
  t.after(() => hub.dispose());
  const release = hub.subscribe(event => { events.push(event); });
  await setImmediate();
  source.update({ ...chief, id: "added" });
  for (const ms of [125, ...retryDelays]) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  assert.equal(attempts, 9);
  assert.equal(hub.snapshot().complete, false);
  return { hub, source, events, release, attempts: () => attempts };
}

test("another workspace refreshes within 125 ms without advancing or postponing the capped retry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { hub, source, events, attempts } = await cappedRetry(t);
  const count = events.length;
  t.mock.timers.tick(10_000);
  source.update(worker("other"));
  t.mock.timers.tick(124);
  await setImmediate();
  assert.equal(events.length, count);
  hub.invalidate("runs");
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(events.length, count + 1);
  assert.partialDeepStrictEqual(events.at(-1), {
    type: "delta", rows: [{ workspaceId: "work", running: 1 }],
  });
  assert.equal(hub.snapshot().complete, false);
  assert.equal(attempts(), 9);
  t.mock.timers.tick(60_000 - 10_000 - 125 - 1);
  await setImmediate();
  assert.equal(attempts(), 9);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(attempts(), 10);
});

test("a directory rescan during backoff keeps the pending Root on its original retry deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { hub, source, attempts } = await cappedRetry(t);
  hub.invalidate("directory");
  t.mock.timers.tick(125);
  await setImmediate();
  assert.equal(source.counts().scans, 1);
  assert.partialDeepStrictEqual(hub.snapshot(), {
    complete: false, rows: [{ workspaceId: "work", running: 1 }],
  });
  t.mock.timers.tick(60_000 - 125 - 1);
  await setImmediate();
  assert.equal(attempts(), 9);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(attempts(), 10);
});

for (const failure of ["throws", "is incomplete"]) {
  test(`a rescan that ${failure} preserves both capped retry intervals`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    let scans = 0;
    const { hub, attempts } = await cappedRetry(t, async () => {
      if (++scans === 1) {
        if (failure === "throws") throw new Error("directory unavailable");
        return { ...page([chief]), complete: false };
      }
      return page([chief, { ...chief, id: "added" }]);
    });
    for (let scan = 1; scan <= 2; scan++) {
      hub.invalidate("directory");
      t.mock.timers.tick(125);
      await setImmediate();
      assert.equal(scans, scan);
      assert.equal(hub.snapshot().complete, false);
      assert.equal(attempts(), 9);
    }
    for (const [delay, expected] of [[60_000 - 250, 10], [60_000, 11]]) {
      t.mock.timers.tick(delay - 1);
      await setImmediate();
      assert.equal(attempts(), expected - 1);
      t.mock.timers.tick(1);
      await setImmediate();
      assert.equal(attempts(), expected);
    }
  });
}

test("an overdue capped retry waits for a complete directory and resumes at the same step", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let complete = false;
  const { hub, attempts } = await cappedRetry(t, async () => ({
    ...page([chief, { ...chief, id: "added" }]), complete,
  }));
  hub.invalidate("directory");
  t.mock.timers.tick(125);
  await setImmediate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(attempts(), 9);
  assert.equal(hub.snapshot().complete, false);
  complete = true;
  hub.invalidate("directory");
  t.mock.timers.tick(125);
  await setImmediate();
  assert.equal(attempts(), 10);
  t.mock.timers.tick(59_999);
  await setImmediate();
  assert.equal(attempts(), 10);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(attempts(), 11);
});

test("only a full rescan can confirm removal of the pending Root and reset backoff", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let complete = false;
  const { hub, attempts } = await cappedRetry(t, async () => ({ ...page([chief]), complete }));
  const deadline = hub["retryDeadlineMs"];
  hub.invalidate("directory");
  t.mock.timers.tick(125);
  await setImmediate();
  assert.equal(hub.snapshot().complete, false);
  assert.equal(hub["retryDeadlineMs"], deadline);
  complete = true;
  hub.invalidate("directory");
  t.mock.timers.tick(125);
  await setImmediate();
  assert.equal(hub.snapshot().complete, true);
  assert.equal(hub["timer"], undefined);
  assert.equal(hub["retryDeadlineMs"], undefined);
  assert.equal(hub["runLoadRetryStep"], 0);
  assert.equal(attempts(), 9);
});

test("removing the last unloaded Root restores completeness in 125 ms and cancels its capped retry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { hub, source, events, attempts } = await cappedRetry(t);
  const count = events.length;
  source.observers[0].update({ type: "agent_update", payload: { kind: "remove", agentId: "added" } });
  t.mock.timers.tick(125);
  await setImmediate();
  assert.equal(events.length, count + 1);
  assert.partialDeepStrictEqual(events.at(-1), { type: "snapshot", complete: true });
  assert.equal(hub.snapshot().complete, true);
  assert.equal(hub["timer"], undefined);
  assert.equal(hub["runLoadRetryStep"], 0);
  t.mock.timers.tick(120_000);
  await setImmediate();
  assert.equal(attempts(), 9);
  assert.equal(events.length, count + 1);
});

test("unsubscribing or disposing cancels a pending run retry immediately", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const dispose of [false, true]) {
    const { hub, source, events, release, attempts } = await cappedRetry(t);
    const releaseSecond = hub.subscribe(() => {});
    const timer = hub["timer"];
    assert.ok(timer);
    releaseSecond();
    assert.equal(hub["timer"], timer);
    source.update(worker("other"));
    const count = events.length;
    if (dispose) await hub.dispose();
    else release();
    assert.equal(hub["timer"], undefined);
    assert.equal(hub["refreshDeadlineMs"], undefined);
    assert.equal(hub["retryDeadlineMs"], undefined);
    t.mock.timers.tick(120_000);
    await setImmediate();
    assert.equal(attempts(), 9);
    assert.equal(events.length, count);
    assert.equal(hub["timer"], undefined);
  }
});

test("live run loads yield after three passes and ignore a late batch after cancellation", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const source = fixture(page([chief]));
  const batches: string[][] = [];
  const events: WorkspaceBadgesEvent[] = [];
  let finish!: () => void;
  let pendingSignal: AbortSignal | undefined;
  const hub = new WorkspaceBadgeHub({
    ...source.ports,
    async loadRuns(ids, signal) {
      if (ids.includes(chief.id)) return;
      batches.push([...ids]);
      if (batches.length <= 3) {
        source.update({ ...chief, id: "new-" + batches.length });
      } else {
        pendingSignal = signal;
        await new Promise<void>(resolve => { finish = resolve; });
      }
    },
  });
  t.after(() => hub.dispose());
  const unsubscribe = hub.subscribe(event => { events.push(event); });
  await setImmediate();
  source.update({ ...chief, id: "new-0" });
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(batches, [["new-0"], ["new-1"], ["new-2"]]);
  assert.equal(hub.snapshot().complete, false);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(batches.at(-1), ["new-3"]);
  const count = events.length;
  unsubscribe();
  assert.equal(pendingSignal?.aborted, true);
  finish();
  await setImmediate();
  assert.equal(events.length, count);
  assert.deepEqual(hub.snapshot().rows, []);
});

test("a live Root after the first complete snapshot publishes incomplete until its run is loaded", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const source = fixture(page([chief]));
  const batches: string[][] = [];
  const events: WorkspaceBadgesEvent[] = [];
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const runs: BadgeRun[] = [];
  const hub = new WorkspaceBadgeHub({
    ...source.ports, readRuns: () => runs,
    async loadRuns(ids) {
      batches.push([...ids]);
      if (!ids.includes("added")) return;
      await blocked;
      runs.push({
        rootCommanderId: "added", boundAgentIds: new Set(["attached"]),
        status: "active", blockedTasks: 0, warnings: 0, errors: 0,
      });
    },
  });
  t.after(() => hub.dispose());
  hub.subscribe(event => { events.push(event); });
  await setImmediate();
  assert.equal(hub.snapshot().complete, true);
  const added = { ...chief, id: "added" };
  source.update(added);
  source.update(worker("attached", { parentAgentId: "added", workspaceId: "main" }));
  assert.equal(hub.snapshot().complete, false);
  // The initial incomplete push settles before the next timer turn.
  await setImmediate();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.partialDeepStrictEqual(events.at(-1), { type: "delta", rows: [{ workspaceId: "main", running: 1 }] });
  assert.deepEqual(batches, [[chief.id], ["added"]]);
  assert.equal(hub.snapshot().complete, false);
  source.update(added);
  source.update({ ...chief, id: "concurrent" });
  finish();
  await setImmediate();
  assert.deepEqual(batches, [[chief.id], ["added"], ["concurrent"]]);
  assert.partialDeepStrictEqual(hub.snapshot(), {
    complete: true, rows: [{
      workspaceId: "main", running: 1, swarmRunning: 1, activeRuns: 1, swarmRootCommanderIds: ["added"],
    }],
  });
  assert.deepEqual(events.filter(event => event.type === "snapshot").map(event => event.complete), [true, false, true]);
  source.update(added);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(batches.length, 3);
  assert.equal(source.counts().scans, 0);
});

test("cold EACCES leaves the complete directory's running and attention counts available", async t => {
  const source = fixture(page([chief, worker("a", { requiresAttention: true })]));
  const hub = new WorkspaceBadgeHub({
    ...source.ports,
    async loadRuns() { throw Object.assign(new Error("unreadable"), { code: "EACCES" }); },
  });
  t.after(() => hub.dispose());
  const snapshot = await hub.readSnapshot();
  assert.equal(snapshot.complete, false);
  assert.partialDeepStrictEqual(snapshot.rows, [{
    workspaceId: "work", running: 1, attention: 1, swarmRunning: 0, activeRuns: 0, swarmRootCommanderIds: [],
  }]);
});

test("a Root arriving during cold load is loaded before the first complete publication", async t => {
  const source = fixture(page([chief]));
  const batches: string[][] = [];
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const runs: BadgeRun[] = [];
  const hub = new WorkspaceBadgeHub({
    ...source.ports,
    async loadRuns(ids) {
      batches.push([...ids]);
      if (batches.length === 1) await blocked;
      if (ids.includes("added")) runs.push({
        rootCommanderId: "added", boundAgentIds: new Set(["attached"]),
        status: "active", blockedTasks: 0, warnings: 0, errors: 0,
      });
    },
    readRuns: () => runs,
  });
  t.after(() => hub.dispose());
  const pending = hub.readSnapshot();
  await setImmediate();
  assert.deepEqual(batches, [[chief.id]]);
  source.update({ ...chief, id: "added" });
  source.update(worker("attached", { parentAgentId: "added", workspaceId: "main" }));
  finish();
  const snapshot = await pending;
  assert.deepEqual(batches, [[chief.id], ["added"]]);
  assert.equal(snapshot.complete, true);
  assert.partialDeepStrictEqual(snapshot.rows, [{
    workspaceId: "main", running: 1, swarmRunning: 1, activeRuns: 1, swarmRootCommanderIds: ["added"],
  }]);
});

test("Swarm counters only include running bindings of enabled, active or draining Roots", async t => {
  const source = fixture(page([
    chief, { ...chief, id: "aaa" }, { ...chief, id: "disabled" }, { ...chief, id: "done" }, { ...chief, id: "regular" },
    worker("cross-tree"), worker("helper", { parentAgentId: "cross-tree", status: "initializing" }),
    worker("manual", { parentAgentId: "aaa", labels: { '"paseo-team-manager.ptm_swarm"': "ticket" } }),
    worker("inactive", { status: "idle" }), worker("ordinary"), worker("other", { parentAgentId: "regular" }),
    worker("foreign", { parentServerId: "elsewhere" }), worker("excluded", { parentAgentId: "disabled" }),
    worker("completed", { parentAgentId: "done" }), worker("nested", {
      workspaceId: "main", labels: { "paseo-team-manager.kind": "commander" },
    }),
    worker("nested-child", { parentAgentId: "nested" }),
  ]));
  const run: BadgeRun = {
    rootCommanderId: chief.id, status: "active", blockedTasks: 0, warnings: 0, errors: 0,
    boundAgentIds: new Set(["cross-tree", "helper", "inactive", "foreign", "nested-child"]),
  };
  const hub = new WorkspaceBadgeHub({
    ...source.ports, isEnabled: id => id !== "disabled",
    readRuns: () => [run, run,
      { ...run, rootCommanderId: "aaa", boundAgentIds: new Set(["manual"]), status: "draining" },
      { ...run, rootCommanderId: "disabled", boundAgentIds: new Set(["excluded"]) },
      { ...run, rootCommanderId: "done", boundAgentIds: new Set(["completed"]), status: "completed" },
    ],
  });
  t.after(() => hub.dispose());
  hub.subscribe(() => {});
  await setImmediate();
  const rows = hub.snapshot().rows;
  assert.partialDeepStrictEqual(rows.find(item => item.workspaceId === "main"), {
    swarmRootCommanderIds: ["aaa", "chief"], swarmRunning: 3, running: 0, activeRuns: 1, drainingRuns: 1,
  });
  assert.partialDeepStrictEqual(rows.find(item => item.workspaceId === "work"), {
    swarmRootCommanderIds: [], swarmRunning: 0, running: 6,
  });
});

test("the 32-Root badge cap also bounds the population used for swarmRunning", async t => {
  const roots = Array.from({ length: 34 }, (_, i) => "root-" + String(i).padStart(2, "0"));
  const source = fixture(page(roots.flatMap(id => [
    { ...chief, id }, worker("worker-" + id, { parentAgentId: id, workspaceId: "main" }),
  ])));
  const hub = new WorkspaceBadgeHub({
    ...source.ports, readRuns: () => roots.toReversed().map(rootCommanderId => ({
      rootCommanderId, boundAgentIds: new Set(["worker-" + rootCommanderId]),
      status: "active" as const, blockedTasks: 0, warnings: 0, errors: 0,
    })),
  });
  t.after(() => hub.dispose());
  hub.subscribe(() => {});
  await setImmediate();
  assert.partialDeepStrictEqual(hub.snapshot().rows[0], {
    swarmRootCommanderIds: roots.slice(0, 32), swarmRunning: 32, running: 34, activeRuns: 34,
  });
});

test("initial pagination buffers upserts and removals; new epochs replace data and discard late callbacks", async () => {
  let resolvePage!: (page: BadgeDirectoryPage) => void;
  const source = fixture(page([chief], "next"), async () => new Promise(resolve => { resolvePage = resolve; }));
  const hub = new WorkspaceBadgeHub(source.ports);
  const events: WorkspaceBadgesEvent[] = [];
  hub.subscribe(event => { events.push(event); });
  await setImmediate();
  source.update(worker("a", { workspaceId: "updated" }));
  const observer = source.observers[0];
  observer.update({ type: "agent_update", payload: { kind: "remove", agentId: "b" } });
  resolvePage(page([worker("a"), worker("b")]));
  await setImmediate();
  const snapshot = hub.snapshot();
  assert.deepEqual(snapshot.rows.map(item => item.workspaceId), ["updated"]);
  observer.snapshot({ ...page([chief, worker("c")]), subscriptionId: "reconnected" });
  assert.notEqual(hub.snapshot().epoch, snapshot.epoch);
  assert.equal(hub.snapshot().rows[0].workspaceId, "work");
  observer.update({ type: "agent_update", payload: { kind: "remove", agentId: "c", subscriptionId: "stream1" } });
  await wait(5);
  assert.equal(hub.snapshot().rows.length, 1);
  observer.error(new Error("lost connection"));
  await setImmediate();
  assert.equal(source.counts().streams, 2);
  assert.equal(source.counts().released, 1);
  observer.snapshot(page([chief, worker("stale")]));
  assert.deepEqual(hub.snapshot().rows, []);
  await hub.dispose();
  resolvePage(page([worker("stale")]));
  await setImmediate();
  assert.equal(source.counts().released, 2);
  assert.deepEqual(hub.snapshot().rows, []);
});

test("an upstream gap, generation change or incomplete window invalidates even an in-flight first page", async () => {
  for (const change of [{ seq: 3 }, { generation: "b" }, { complete: false }, { windowChanged: true }]) {
    const pending: ((page: BadgeDirectoryPage) => void)[] = [];
    const source = fixture(page([chief], "next"), async () => new Promise(resolve => pending.push(resolve)));
    const hub = new WorkspaceBadgeHub(source.ports);
    const events: WorkspaceBadgesEvent[] = [];
    hub.subscribe(event => { events.push(event); });
    await setImmediate();
    const message = { generation: "a", kind: "upsert", agent: worker("a") };
    source.observers[0].update({ type: "agent_update", payload: { ...message, seq: 1 } });
    source.observers[0].update({ type: "agent_update", payload: { ...message, seq: 2, ...change } });
    pending[0](page([worker("stale")]));
    await wait(10);
    assert.equal(hub.snapshot().complete, false);
    assert.ok(events.every(event => event.type === "snapshot" && !event.complete));
    assert.equal(pending.length, 2);
    pending[1](page([chief, worker("new")]));
    await setImmediate();
    assert.equal(hub.snapshot().complete, true);
    assert.equal(hub.snapshot().rows[0].running, 1);
    await hub.dispose();
  }
});

test("incomplete page, duplicate cursor and missing cursor degrade conservatively with one coalesced retry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const [first, startupScans, totalScans] of [
    [{ ...page([chief, worker("a")]), complete: false }, 0, 1],
    [{ ...page([chief, worker("a")]), pageInfo: { hasMore: true } }, 0, 1],
    [page([chief, worker("a")], "loop"), 1, 3],
  ] as const) {
    const source = fixture(first);
    const hub = new WorkspaceBadgeHub({ ...source.ports, flushMs: 10 });
    t.after(() => hub.dispose());
    hub.subscribe(() => {});
    await setImmediate();
    t.mock.timers.tick(9);
    await setImmediate();
    assert.equal(source.counts().scans, startupScans);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(hub.snapshot().complete, false);
    assert.deepEqual(hub.snapshot().rows, []);
    assert.equal(source.counts().scans, totalScans);
    t.mock.timers.tick(100);
    await setImmediate();
    assert.equal(source.counts().scans, totalScans);
    await hub.dispose();
  }
});

test("slow push receives one newest snapshot, fast push receives deltas and rejected push is released", async () => {
  const source = fixture();
  const hub = new WorkspaceBadgeHub(source.ports);
  const slow: WorkspaceBadgesEvent[] = [];
  let resume!: () => void;
  const release = hub.subscribe(async event => {
    slow.push(event);
    if (slow.length === 1) await new Promise<void>(resolve => { resume = resolve; });
  });
  const fast: WorkspaceBadgesEvent[] = [];
  const stop = hub.subscribe(event => { fast.push(event); });
  hub.subscribe(async () => { throw new Error("closed"); });
  await setImmediate();
  for (let i = 0; i < 4; i++) {
    source.update(worker("b" + i));
    await wait(6);
  }
  assert.equal(fast.length, 5);
  assert.equal(slow.length, 1);
  resume();
  await setImmediate();
  assert.deepEqual(slow[1], hub.snapshot());
  assert.equal(slow.length, 2);
  source.observers[0].update({ type: "agent_update", payload: { kind: "remove", agentId: "a" } });
  stop();
  release();
  await wait(5);
  assert.equal(fast.length, 5);
  assert.equal(source.counts().released, 1);
  await hub.dispose();
});

test("count only verified local members, and root or nested Swarm stats in their own workspaces", async () => {
  const source = fixture(page([
    chief, worker("a"), worker("a", { status: "initializing", requiresAttention: true }),
    worker("b", { archivedAt: "past" }), worker("c", { background: true }), worker("d", { status: "closed" }),
    worker("e", { parentServerId: "foreign" }), worker("f", { parentAgentId: "orphan" }),
    worker("x", { labels: { "paseo-team-manager.role": "dev", "paseo.parent-agent-id": "conflict" } }),
    worker("nested", { labels: { "paseo-team-manager.kind": "commander" }, workspaceId: "nested" }),
    worker("helper", { parentAgentId: "a" }),
  ]));
  const run: BadgeRun = { rootCommanderId: "chief", status: "active", blockedTasks: 2, warnings: 3, errors: 1 };
  let enabled = true;
  const hub = new WorkspaceBadgeHub({
    ...source.ports, isEnabled: () => enabled,
    readRuns: () => [run, run, { ...run, rootCommanderId: "nested", status: "draining" }],
  });
  const events: WorkspaceBadgesEvent[] = [];
  hub.subscribe(event => { events.push(event); });
  await setImmediate();
  const rows = hub.snapshot().rows;
  assert.ok(rows.every(row => row.swarmRunning === 0), "ancestry alone is insufficient for a Swarm binding");
  assert.deepEqual(rows.map(row => [row.workspaceId, row.running, row.attention, row.activeRuns,
    row.drainingRuns, row.blockedTasks, row.warnings, row.errors]), [
    ["work", 2, 1, 0, 0, 0, 0, 0], ["main", 0, 0, 1, 0, 2, 3, 1], ["nested", 0, 0, 0, 1, 2, 3, 1],
  ]);
  enabled = false;
  hub.invalidate("settings");
  await wait(5);
  assert.deepEqual(hub.snapshot().rows, []);
  const event = events.at(-1);
  assert.ok(event?.type === "delta");
  assert.deepEqual(event.removedWorkspaceIds, ["work", "main", "nested"]);
  await hub.dispose();
});

test("legacy directory fallback performs one scan per lifecycle burst and no periodic work", async () => {
  let scans = 0;
  const hub = new WorkspaceBadgeHub({
    serverId: "local", flushMs: 0,
    async list(options) {
      if (options.subscribe) throw new Error("unsupported");
      scans++;
      return page([chief, worker("a")]);
    },
  });
  hub.subscribe(() => {});
  await setImmediate();
  assert.equal(scans, 1);
  for (let i = 0; i < 100; i++) hub.invalidate();
  await wait(12);
  assert.equal(scans, 2);
  await hub.dispose();
});

test("disposing while bootstrap is pending settles snapshot RPCs and releases a late owned subscription", async () => {
  let respond!: (page: BadgeDirectoryPage) => void;
  let released = false;
  const hub = new WorkspaceBadgeHub({
    serverId: "local", list: async () => new Promise(resolve => { respond = resolve; }),
  });
  const pending = hub.readSnapshot();
  await hub.dispose();
  assert.equal((await pending).complete, false);
  respond({
    ...page([chief]), subscription: {
      subscribe() { throw new Error("late subscription"); },
      async release() { released = true; },
    },
  });
  await setImmediate();
  assert.equal(released, true);
  assert.deepEqual(hub.snapshot().rows, []);
});
