import assert from "node:assert/strict";
import { test } from "node:test";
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
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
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

test("incomplete page, duplicate cursor and missing cursor degrade conservatively with one coalesced retry", async () => {
  for (const first of [
    { ...page([chief, worker("a")]), complete: false },
    { ...page([chief, worker("a")]), pageInfo: { hasMore: true } },
    page([chief, worker("a")], "loop"),
  ]) {
    const source = fixture(first);
    const hub = new WorkspaceBadgeHub(source.ports);
    hub.subscribe(() => {});
    await wait(15);
    assert.equal(hub.snapshot().complete, false);
    assert.deepEqual(hub.snapshot().rows, []);
    assert.ok(source.counts().scans >= 1 && source.counts().scans <= 3);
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
