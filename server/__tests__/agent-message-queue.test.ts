import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { setImmediate as flush } from "node:timers/promises";
import { LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { readAgentMessageQueues } from "../agent-message-queue.ts";
import type { HostAgent, HostPaseoApi } from "../paseo-types.ts";
import { commanderSnapshot } from "./test-helpers.ts";

const commander = commanderSnapshot("A") as HostAgent;
const scope = { enabled: true, commander };
const parent = { [PARENT_AGENT_ID_LABEL]: commander.id };
const role = { ...parent, [LABEL_KEYS.role]: "qa" };
const member = (id: string, patch: Partial<HostAgent> = {}): HostAgent => ({
  ...commander, id, labels: role, ...patch,
});
const members = (count: number, prefix = "qa") => Array.from({ length: count }, (_, i) => member(prefix + i));
const empty = { held: false, items: [] };
const zero = { queuedCount: 0, commanderQueuedCount: 0, humanQueuedCount: 0, dispatchingCount: 0, held: false, oldestWaitMs: null };
function host(list: (id: string) => unknown, serverId: string | null = "local", snapshot = (id: string) => member(id)) {
  const reads: string[] = [], writes: string[] = [], options: unknown[] = [];
  const paseo = { agents: { ref: (id: string) => ({
    ...(serverId === null ? {} : { address: { serverId } }),
    getSnapshot: () => snapshot(id),
    queue: {
      list: (params: unknown) => { reads.push(id); options.push(params); return list(id); },
      withdraw: () => writes.push("withdraw"), promote: () => writes.push("promote"),
    },
    interrupt: () => writes.push("interrupt"),
  }) } } as unknown as HostPaseoApi;
  return { paseo, reads, writes, options };
}

test("only an enabled Commander can inspect trusted, directly parented busy members", async () => {
  const { paseo, reads, writes } = host(async () => empty);
  const agents = [
    member("label"), member("metadata", { status: "initializing", labels: parent, metadata: { [METADATA_KEYS.roleId]: "qa" } }),
    member("idle", { status: "idle" }), member("closed", { status: "closed" }), member("error", { status: "error" }),
    member("archived", { archivedAt: "2026-12-22T00:00:00Z" }), member("background", { background: true }),
    member("unmanaged", { labels: parent }), member("title", { labels: parent, title: "[qa] #3" }),
    member("mismatch", { parentAgentId: "B" }), member("conflict", { metadata: { [METADATA_KEYS.kind]: "commander" } }),
    member("B", { labels: { ...parent, [LABEL_KEYS.kind]: "commander" } }),
    member("C", { labels: { ...role, [PARENT_AGENT_ID_LABEL]: "B" } }),
  ];
  const aborted = new AbortController();
  aborted.abort();
  for (const options of [
    { ...scope, enabled: false }, { enabled: true }, { ...scope, signal: aborted.signal },
    ...[member("A"), member("A", { labels: parent }), member("A", { labels: {}, background: true }),
      member("A", { labels: {}, status: "closed" }), member("A", { labels: {}, archivedAt: "today" })].map(commander => ({ enabled: true, commander })),
  ]) assert.equal((await readAgentMessageQueues(paseo, agents, options)).size, 0);
  assert.deepEqual(reads, []);
  assert.deepEqual(await readAgentMessageQueues(paseo, agents, scope), new Map([["label", zero], ["metadata", zero]]));
  assert.deepEqual(reads, ["label", "metadata"]);
  assert.deepEqual(writes, []);
});

test("missing refs are omitted while queue errors and malformed responses stay unknown with no retry", async () => {
  const attempts: string[] = [];
  const fail = () => { throw new Error("PRIVATE"); };
  const capabilities = (id: string) => {
    attempts.push(id);
    switch (id) {
      case "missing-ref": return undefined;
      case "missing-queue": return {};
      case "missing-list": return { queue: {} };
      case "ref-error": return fail();
      case "unsupported": return { queue: { list: async () => { throw new Error("feature unsupported PRIVATE"); } } };
      case "sync-error": return { queue: { list: fail } };
      case "bad-data": return { queue: { list: async () => ({ held: "PRIVATE", items: [] }) } };
      default: return { queue: { list: async () => empty } };
    }
  };
  const ref = (id: string) => {
    const features = capabilities(id);
    return features && { ...features, getSnapshot: () => member(id) };
  };
  const ids = ["missing-ref", "missing-queue", "missing-list", "ref-error", "unsupported", "sync-error", "bad-data", "ready"];
  const result = await readAgentMessageQueues({ agents: { ref } } as unknown as HostPaseoApi, ids.map(id => member(id)), scope);
  assert.deepEqual(attempts, [commander.id, ...ids]);
  assert.deepEqual([...result], ids.filter(id => id !== "missing-ref").map(id => [id, id === "ready" ? zero : null]));
});

test("concurrent batches share at most four SDK calls across all members, with no extra retries", async () => {
  let peak = 0, active = 0;
  const { paseo, reads, options, writes } = host(async () => {
    peak = Math.max(peak, ++active);
    await flush();
    active--;
    return empty;
  });
  const batches = [members(12), members(8, "other")];
  const results = await Promise.all(batches.map(agents => readAgentMessageQueues(paseo, agents, scope)));
  assert.equal(peak, 4);
  assert.equal(reads.length, 20);
  assert.equal(new Set(reads).size, 20);
  assert.deepEqual(options, Array(20).fill({ timeout: 250 }));
  assert.deepEqual(writes, []);
  for (const [index, batch] of batches.entries()) assert.deepEqual([...results[index]], batch.map(({ id }) => [id, zero]));
});

test("coalesces only matching agent, Commander and local server reads and discards settled results", async () => {
  const list = async () => {
    await flush();
    return { held: false, items: [{ state: "queued", sender: { kind: "agent_message", agentId: "A", serverId: "local" } }] };
  };
  let current = member("same");
  const first = host(list, "local", () => current), other = host(list, "remote");
  const read = () => readAgentMessageQueues(first.paseo, [member("same")], scope);
  const original = read(), duplicate = read();
  await flush();
  current = member("same", { labels: { ...role, [PARENT_AGENT_ID_LABEL]: "B" } });
  const [a, copy, remote, b] = await Promise.all([
    original, duplicate, readAgentMessageQueues(other.paseo, [member("same")], scope),
    readAgentMessageQueues(first.paseo, [current],
      { enabled: true, commander: { ...commander, id: "B" } }),
  ]);
  assert.deepEqual([a, copy, remote, b].map(sample => sample.get("same")?.commanderQueuedCount), [1, 1, 0, 0]);
  assert.equal(first.reads.length, 2);
  assert.equal(other.reads.length, 1);
  current = member("same");
  await read();
  assert.equal(first.reads.length, 3);
});

test("250 ms timeouts retain physical slots until late rejection and the whole batch exits at 500 ms", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const rejectors: ((reason: Error) => void)[] = [];
  const { paseo, reads } = host(() => new Promise((_, reject) => rejectors.push(reject)));
  const agents = members(16);
  let done = false;
  const batch = readAgentMessageQueues(paseo, agents, scope).then(result => { done = true; return result; });
  const single = readAgentMessageQueues(paseo, [agents[0]], scope);
  await flush();
  t.mock.timers.tick(250);
  await flush();
  assert.equal((await single).get(agents[0].id), null);
  t.mock.timers.tick(249);
  await flush();
  assert.equal(done, false);
  assert.equal(reads.length, 4);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(done, true);
  assert.deepEqual([...(await batch).values()], Array(16).fill(null));
  for (const reject of rejectors) reject(new Error("late PRIVATE"));
  await flush();
  assert.equal(reads.length, 4);
  assert.deepEqual([...(await readAgentMessageQueues(host(async () => empty).paseo, members(4), scope)).values()], Array(4).fill(zero));
});

test("abort stops new dispatches without canceling another caller's shared reads", async () => {
  const controller = new AbortController();
  const { paseo, reads } = host(async () => { await flush(); return empty; });
  const batch = readAgentMessageQueues(paseo, members(10), { ...scope, signal: controller.signal });
  const other = readAgentMessageQueues(paseo, members(4), scope);
  await flush();
  controller.abort();
  const result = await batch;
  assert.deepEqual([...(await other).values()], Array(4).fill(zero));
  assert.deepEqual([...result.values()], Array(10).fill(null));
  assert.equal(reads.length, 4);
});

test("queue access uses the commander's full address, never the child's address", async () => {
  for (const serverId of ["local", undefined]) {
    const reads: string[] = [];
    const paseo = { agents: { ref: (id: string) => ({
      address: { serverId: id === commander.id ? serverId : "remote" },
      getSnapshot: () => agents.find(agent => agent.id === id) ?? member(id),
      queue: { list: async () => { reads.push(id); return empty; } },
    }) } } as unknown as HostPaseoApi;
    const agents = ["remote", "local"].map(id => member(id, { labels: { ...role, "paseo.parent-server-id": id } }));
    const result = await readAgentMessageQueues(paseo, [...agents, member("implicit")], scope);
    assert.deepEqual(reads, serverId ? ["local", "implicit"] : ["implicit"]);
    assert.deepEqual([...result.keys()], reads);
  }
});

test("member checks prefer refresh, fall back only to getSnapshot and omit members without either method", async () => {
  const reads: string[] = [], snapshots: string[] = [];
  const refreshes = {
    valid: () => ({ agent: member("valid", { status: "initializing" }) }),
    missing: () => null,
    empty: () => ({}),
    thrown: () => { throw new Error("PRIVATE"); },
    rejected: () => Promise.reject(new Error("PRIVATE")),
    mismatch: () => ({ agent: member("someone-else") }),
    background: () => ({ agent: member("background", { background: true }) }),
    archived: () => ({ agent: member("archived", { archivedAt: "today" }) }),
    title: () => ({ agent: member("title", { labels: parent, title: "[qa] #3" }) }),
    conflict: () => ({ agent: member("conflict", { parentAgentId: "B" }) }),
  };
  const ids = [...Object.keys(refreshes), "snapshot", "idle", "null", "minimal"];
  const paseo = { agents: { ref: (id: string) => ({
    refresh: refreshes[id as keyof typeof refreshes],
    getSnapshot: id === "minimal" ? undefined : () => {
      snapshots.push(id);
      if (id === "null") return null;
      return id === "idle" ? member(id, { status: "idle" }) : member(id);
    },
    queue: { list: async () => { reads.push(id); return empty; } },
  }) } } as unknown as HostPaseoApi;
  const result = await readAgentMessageQueues(paseo, ids.map(id => member(id)), scope);
  assert.deepEqual([...result], ["valid", "snapshot"].map(id => [id, zero]));
  assert.deepEqual(reads.sort(), ["snapshot", "valid"]);
  assert.deepEqual(snapshots.sort(), ["idle", "null", "snapshot"]);
});

test("member refresh starts after slot acquisition, expires at 250 ms or the batch deadline and cannot dispatch late", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const waitMs of [0, 350]) {
    let release!: () => void, finish!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reads: string[] = [], refreshed: string[] = [];
    const paseo = { agents: { ref: (id: string) => ({
      refresh: !id.startsWith("qa") ? () => {
        refreshed.push(id);
        if (id === "changed") return { agent: member(id, { status: "idle" }) };
        return new Promise(resolve => { finish = () => resolve({ agent: member(id) }); });
      } : async () => ({ agent: member(id) }),
      queue: { list: async () => { reads.push(id); await gate; return empty; } },
    }) } } as unknown as HostPaseoApi;
    const blockers = readAgentMessageQueues(paseo, members(4), scope);
    await flush();
    let done = false;
    const batch = readAgentMessageQueues(paseo, [member("changed"), member("stuck")], scope)
      .then(result => { done = true; return result; });
    t.mock.timers.tick(waitMs);
    await flush();
    assert.deepEqual(refreshed, []);
    release();
    await blockers;
    await flush();
    assert.deepEqual(refreshed, ["changed", "stuck"]);
    t.mock.timers.tick(Math.min(250, 500 - waitMs) - 1);
    await flush();
    assert.equal(done, false);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(done, true);
    assert.equal((await batch).size, 0);
    finish();
    await flush();
    assert.deepEqual(reads, ["qa0", "qa1", "qa2", "qa3"]);
  }
});

test("joining a shared queue read still requires a fresh member check", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reads: string[] = [];
  let busy = true;
  const paseo = { agents: { ref: (id: string) => ({
    refresh: async () => ({ agent: member(id, { status: busy ? "running" : "idle" }) }),
    queue: { list: async () => { reads.push(id); await gate; return empty; } },
  }) } } as unknown as HostPaseoApi;
  const sample = () => readAgentMessageQueues(paseo, [member("M")], scope);
  const first = sample(), second = sample();
  await flush();
  busy = false;
  const third = sample();
  release();
  assert.equal((await third).size, 0);
  for (const batch of [first, second]) assert.deepEqual((await batch).get("M"), zero);
  assert.deepEqual(reads, ["M"]);
});

test("a failed or stalled Commander refresh after member verification prevents dispatch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const failure of ["reject", "timeout"]) {
    let verified = false;
    const { paseo, reads } = host(async () => empty, "local", id => {
      verified = true;
      return member(id);
    });
    const batch = readAgentMessageQueues(paseo, members(1), {
      ...scope,
      async refreshAuthorization() {
        if (!verified) return true;
        if (failure === "reject") throw new Error("PRIVATE");
        return new Promise<boolean>(() => {});
      },
    });
    await flush();
    assert.ok(verified);
    if (failure === "timeout") t.mock.timers.tick(500);
    assert.equal((await batch).size, 0);
    assert.deepEqual(reads, []);
  }
});

test("a failed or stalled final Commander refresh clears all samples within the batch budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const failure of ["reject", "timeout"]) {
    let checks = 0, done = false;
    const { paseo, reads } = host(async () => empty);
    const batch = readAgentMessageQueues(paseo, members(2), {
      ...scope,
      async refreshAuthorization() {
        checks++;
        if (reads.length < 2) return true;
        if (failure === "reject") throw new Error("PRIVATE");
        return new Promise<boolean>(() => {});
      },
    }).then(result => { done = true; return result; });
    await flush();
    assert.deepEqual(reads, ["qa0", "qa1"]);
    assert.equal(checks, 4);
    assert.equal(done, failure === "reject");
    t.mock.timers.tick(500);
    await flush();
    assert.equal(done, true);
    assert.equal((await batch).size, 0);
  }
});

test("independent hosts with absent server IDs cannot share summaries or consume each other's slots", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = host(async () => { await gate; return { ...empty, held: true }; }, null);
  const other = host(async () => empty, null);
  const pending = readAgentMessageQueues(blocked.paseo, members(4), scope);
  const otherResult = await readAgentMessageQueues(other.paseo, members(5), scope);
  release();
  assert.deepEqual([...(await pending).values()], Array(4).fill({ ...zero, held: true }));
  assert.deepEqual([...otherResult.values()], Array(5).fill(zero));
  assert.equal(other.reads.length, 5);
});

test("four hung reads expire, and late settlement cannot release replacement slots for the same IDs", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const rejects: ((reason: Error) => void)[] = [];
  const resolveNew: (() => void)[] = [];
  const { paseo, reads } = host(() => rejects.length < 4
    ? new Promise((_, reject) => rejects.push(reject))
    : new Promise(resolve => resolveNew.push(() => resolve(empty))));
  const read = () => readAgentMessageQueues(paseo, members(4), { ...scope, staleSlotMs: 800 });
  const timedOut = read();
  await flush();
  t.mock.timers.tick(250);
  await flush();
  assert.deepEqual([...(await timedOut).values()], Array(4).fill(null));
  assert.deepEqual([...(await read()).values()], Array(4).fill(null));
  const waiting = readAgentMessageQueues(paseo, members(4, "waiting"), scope);
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual([...(await waiting).values()], Array(4).fill(null));
  assert.equal(reads.length, 4);
  t.mock.timers.tick(50);
  const fresh = read();
  await flush();
  assert.equal(reads.length, 8);
  rejects[0](new Error("late PRIVATE"));
  await flush();
  const copy = read();
  assert.equal(reads.length, 8);
  for (const resolve of resolveNew) resolve();
  for (const result of await Promise.all([fresh, copy])) assert.deepEqual([...result.values()], Array(4).fill(zero));
  t.mock.timers.tick(10_000);
  assert.equal(reads.length, 8);
});

test("revocation discards already sampled results and prevents workers from dispatching the next wave", async () => {
  let allowed = true;
  const { paseo, reads } = host(async id => {
    if (id === "qa1") { await flush(); allowed = false; }
    else if (id !== "qa0") await flush();
    return empty;
  });
  const result = await readAgentMessageQueues(paseo, members(20), { ...scope, isStillAuthorized: () => allowed });
  assert.equal(result.size, 0);
  assert.deepEqual(reads, ["qa0", "qa1", "qa2", "qa3", "qa4"]);
});

test("a discarded host can be collected while a hung SDK slot still has a stale timer", () => {
  // Exercise actual GC in isolation without requiring --expose-gc on the test runner.
  const script = `
    import assert from "node:assert/strict";
    import { setImmediate as flush } from "node:timers/promises";
    import { readAgentMessageQueues } from "${new URL("../agent-message-queue.ts", import.meta.url).href}";
    async function discardHost() {
      const controller = new AbortController();
      let reads = 0;
      const agents = ${JSON.stringify(members(4))};
      const paseo = { agents: { ref: id => ({ getSnapshot: () => agents.find(agent => agent.id === id), queue: {
        owner: paseo, list: () => { reads++; return new Promise(() => {}); },
      } }) } };
      const pending = readAgentMessageQueues(paseo, agents, {
        ...${JSON.stringify(scope)}, signal: controller.signal,
      });
      await flush();
      assert.equal(reads, 4);
      controller.abort();
      await pending;
      return new WeakRef(paseo);
    }
    const ref = await discardHost();
    for (let i = 0; i < 8; i++) {
      await flush();
      global.gc();
      if (!ref.deref()) break;
    }
    assert.equal(ref.deref(), undefined);
  `;
  const child = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message || "GC regression check failed");
});
