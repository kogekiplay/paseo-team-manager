import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import type { HostPaseoApi } from "../paseo-types.ts";

type PaseoApi = HostPaseoApi;

function paseoFixture() {
  let snapshots = 0;
  let refreshes = 0;
  let listener: (() => void) | null = null;
  const paseo = {
    providers: {
      async snapshot() {
        snapshots += 1;
        return { generatedAt: `snapshot-${snapshots}`, entries: [] };
      },
      async refresh() {
        refreshes += 1;
        return { acknowledged: true };
      },
      subscribe(callback: () => void) {
        listener = callback;
        return () => { listener = null; };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, counts: () => ({ snapshots, refreshes }), notify: () => listener?.() };
}

test("provider catalog cache reuses snapshots and refreshes on demand", async () => {
  const fixture = paseoFixture();
  const cache = createProviderCatalogCache("/home/tester");
  assert.deepEqual(cache.getCachedProviders(), []);
  await cache.ensureFresh(fixture.paseo, { cwd: "/repo" });
  assert.deepEqual(fixture.counts(), { snapshots: 1, refreshes: 0 });
  await cache.ensureFresh(fixture.paseo, { cwd: "/repo" });
  assert.deepEqual(fixture.counts(), { snapshots: 1, refreshes: 0 });
  await cache.refresh(fixture.paseo, { cwd: "/repo", forceRefresh: true });
  assert.deepEqual(fixture.counts(), { snapshots: 2, refreshes: 1 });
  cache.dispose();
});

test("a stalled missing-model refresh leaves the current snapshot readable and can be retried after cancellation", async t => {
  const { paseo } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const original = await cache.ensureFreshDetailed(paseo);
  const controller = new AbortController();
  const hung = t.mock.method(paseo.providers, "refresh", () => new Promise<never>(() => {}));
  const recovery = cache.refreshDetailed(paseo, { forceRefresh: true, modelRecovery: controller.signal });
  let version: string | null | undefined;
  const ordinary = cache.ensureFreshDetailed(paseo).then(result => { version = result.version; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(version, original.version);
  assert.equal(hung.mock.callCount(), 1);
  controller.abort();
  await assert.rejects(recovery, { name: "AbortError" });
  await ordinary;
  hung.mock.restore();
  const next = await cache.refreshDetailed(paseo, { forceRefresh: true });
  assert.equal(next.fresh, true);
  assert.notEqual(next.version, original.version);
});

test("a manual refresh after Swarm recovery can commit an empty host directory", async t => {
  const { paseo, notify } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  Object.assign(paseo.providers, { listControls: async () => ({ controls: [] }) });
  const initial = t.mock.method(paseo.providers, "snapshot", async () => ({
    generatedAt: "before", entries: [{ provider: "codex", status: "ready", models: [{ id: "other", label: "Other" }] }],
  }));
  const original = await cache.ensureFreshDetailed(paseo);
  await cache.refreshDetailed(paseo, { forceRefresh: true, modelRecovery: new AbortController().signal });
  initial.mock.restore();
  notify();
  const manual = await cache.refreshDetailed(paseo, { forceRefresh: true });
  assert.deepEqual(manual.providers, []);
  assert.equal(manual.fresh, true);
  assert.ok(manual.version);
  assert.equal(original.unchanged, false);
  assert.deepEqual(cache.getCachedProviders(), []);
});

test("model recovery preserves a live snapshot across identical directory reads but detects changed content", async t => {
  const { paseo } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const entries = ["codex", "other"].map(provider => ({ provider, status: "ready", models: [{ id: "main", label: "Main" }] }));
  let reads = 0;
  Object.assign(paseo.providers, {
    snapshot: async () => ({ generatedAt: String(++reads), entries }),
    listControls: async () => ({ controls: [] }),
  });
  const original = await cache.ensureFreshDetailed(paseo);
  const version = original.version;
  const recover = () => cache.refreshDetailed(paseo, { forceRefresh: true, modelRecovery: new AbortController().signal });
  entries.reverse();
  const same = await recover();
  assert.equal(same.version, version);
  assert.equal(same.providers, original.providers);
  assert.equal(original.unchanged, true);
  entries[0].models[0].id = "other";
  assert.notEqual((await recover()).version, version);
  assert.equal(original.unchanged, false);
});

test("provider catalog cache subscribes lazily, invalidates, and tolerates a slow host", async () => {
  const fixture = paseoFixture();
  const cache = createProviderCatalogCache();
  cache.bind(fixture.paseo);
  await cache.ensureFresh(fixture.paseo);
  assert.deepEqual(fixture.counts(), { snapshots: 1, refreshes: 0 });
  fixture.notify();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.counts(), { snapshots: 1, refreshes: 0 });
  await cache.ensureFresh(fixture.paseo);
  assert.deepEqual(fixture.counts(), { snapshots: 2, refreshes: 0 });
  cache.dispose();

  const slow = createProviderCatalogCache();
  const slowPaseo = { providers: { snapshot: () => new Promise<never>(() => {}) } } as unknown as PaseoApi;
  const started = Date.now();
  assert.deepEqual(await slow.ensureFresh(slowPaseo, { timeoutMs: 5 }), []);
  assert.ok(Date.now() - started < 500);
  slow.dispose();
});

for (const method of ["ensureFreshDetailed", "refreshDetailed"] as const) {
  test(`${method} retries discovery invalidated by provider updates and shares the new epoch`, async (t) => {
    const cache = createProviderCatalogCache();
    t.after(() => cache.dispose());
    const { paseo, notify } = paseoFixture();
    const cwd = "/repo";
    const waits: unknown[] = [];
    let reads = 0;
    const ready = (model: string) => ({
      generatedAt: model, entries: [{ provider: "codex", status: "ready", models: [{ id: model, label: model }] }],
    });
    Object.assign(paseo.providers, {
      snapshot: async () => ++reads === 1
        ? { generatedAt: "loading", entries: [{ provider: "codex", status: "loading" }] }
        : ready("current"),
      waitForReady: async (options: unknown) => {
        waits.push(options);
        notify();
        notify();
        return ready("superseded");
      },
      listControls: async () => ({ controls: [] }),
    });
    const [first, second] = await Promise.all([cache[method](paseo, { cwd }), cache[method](paseo, { cwd })]);
    assert.deepEqual(waits, [{ cwd, timeoutMs: 3500 }]);
    assert.equal(reads, 2);
    assert.equal(first.fresh, true);
    assert.equal(first.version, "2:1");
    assert.equal(second.version, first.version);
    assert.equal(first.providers, cache.getCachedProviders(cwd));
    assert.partialDeepStrictEqual(first.providers[0], { provider: "codex", status: "ready", models: [{ id: "current" }] });
    notify();
    assert.equal(first.fresh, false);
    assert.equal(second.version, null);
  });
}

test("wall-clock rollback cannot extend a reader's deadline across epochs or shorten shared discovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => 1000 - elapsed);
  const { paseo, notify } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const waits: number[] = [];
  let resume!: () => void;
  const second = new Promise<void>(resolve => { resume = resolve; });
  Object.assign(paseo.providers, {
    snapshot: async () => ({ generatedAt: "loading", entries: [{ provider: "codex", status: "loading" }] }),
    waitForReady: async ({ timeoutMs }: { timeoutMs: number }) => {
      waits.push(timeoutMs);
      if (waits.length === 1) {
        elapsed += 70;
        t.mock.timers.tick(70);
        notify();
      } else await second;
      return { generatedAt: "ready", entries: [{ provider: "codex", status: "ready" }] };
    },
  });
  const short = cache.ensureFreshDetailed(paseo, { timeoutMs: 100 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(waits, [3500, 3500]);
  elapsed += 30;
  t.mock.timers.tick(30);
  assert.equal((await short).fresh, false);
  const pending = cache.ensureFreshDetailed(paseo);
  resume();
  const result = await pending;
  assert.equal(waits.length, 2);
  assert.equal(result.fresh, true);
  assert.equal(result.unchanged, true);
});

for (const stage of ["discovery", "controls"]) {
  test(`a 5ms reader cannot truncate shared ${stage} or poison a later cache hit`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
    const { paseo } = paseoFixture();
    const cache = createProviderCatalogCache();
    t.after(() => cache.dispose());
    const controls = [{ type: "toggle", key: "plan", label: "Plan", defaultValue: true }];
    const ready = { generatedAt: "ready", entries: [
      { provider: "codex", status: "ready", models: [{ id: "main", label: "Main" }] },
    ] };
    const calls: string[] = [];
    let resume!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    Object.assign(paseo.providers, {
      snapshot: async () => {
        calls.push("snapshot");
        return stage === "discovery" ? { generatedAt: "cold", entries: [{ provider: "codex", status: "loading" }] } : ready;
      },
      waitForReady: async ({ timeoutMs }: { timeoutMs: number }) => {
        calls.push(`wait:${timeoutMs}`);
        await blocked;
        return ready;
      },
      listControls: async () => {
        calls.push("controls");
        await blocked;
        return { controls };
      },
    });
    const short = cache.ensureFreshDetailed(paseo, { timeoutMs: 5 });
    const long = cache.ensureFreshDetailed(paseo);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5);
    assert.deepEqual(await short, { providers: [], fresh: false, version: null });
    t.mock.timers.tick(500);
    resume();
    const result = await long;
    assert.equal(result.fresh, true);
    assert.equal(result.version, "0:1");
    assert.partialDeepStrictEqual(result.providers[0], { provider: "codex", status: "ready", controls });
    assert.equal((await cache.refreshDetailed(paseo)).providers, result.providers);
    assert.deepEqual(calls, stage === "discovery" ? ["snapshot", "wait:3500", "controls"] : ["snapshot", "controls"]);
  });
}

test("an incomplete loading response serves ready providers and the next same-epoch reads share one retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { paseo } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  let reads = 0;
  let waits = 0;
  Object.assign(paseo.providers, {
    snapshot: async () => ({ generatedAt: "now", entries: [
      { provider: "codex", status: "ready" },
      { provider: "other", status: ++reads <= 2 ? "loading" : "ready" },
      { provider: "disabled", enabled: false, status: "loading" },
    ] }),
    waitForReady: async () => { waits++; return new Promise<never>(() => {}); },
  });
  const first = cache.ensureFreshDetailed(paseo);
  const raw = cache.refresh(paseo);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(3500);
  const partial = await first;
  assert.equal(partial.fresh, true);
  assert.equal(partial.version, "0:1");
  assert.equal(partial.providers[0].status, "ready");
  assert.equal(partial.providers[1].status, "loading");
  assert.equal((await raw).incomplete, true);
  assert.deepEqual(Object.keys(await raw), ["fetchedAt", "providers"]);
  const [next, shared] = await Promise.all([cache.refreshDetailed(paseo), cache.ensureFreshDetailed(paseo)]);
  assert.equal(partial.fresh, false);
  assert.equal(next.version, "0:2");
  assert.equal(next.providers[1].status, "ready");
  assert.equal(next.providers, shared.providers);
  assert.equal((await cache.refresh(paseo)).providers, next.providers);
  assert.equal(reads, 3);
  assert.equal(waits, 1);
});

test("an equivalent incomplete retry finishing after the reader's deadline preserves the tracked snapshot", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { paseo, notify } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const cwd = "/repo";
  let reads = 0;
  Object.assign(paseo.providers, {
    snapshot: async () => {
      const attempt = ++reads;
      if (attempt === 2) await new Promise(resolve => setTimeout(resolve, 100));
      return { generatedAt: `snapshot-${attempt}`, entries: [
        { provider: "codex", status: "ready" },
        { provider: "other", status: attempt < 3 ? "loading" : "ready" },
      ] };
    },
  });
  const initial = await cache.refresh(paseo, { cwd });
  assert.equal(initial.incomplete, true);
  const short = cache.ensureFreshDetailed(paseo, { cwd, timeoutMs: 50 });
  t.mock.timers.tick(50);
  const read = await short;
  assert.equal(read.providers, initial.providers);
  assert.equal(read.version, "0:1");

  const retry = cache.refresh(paseo, { cwd });
  t.mock.timers.tick(50);
  const committed = await retry;
  assert.equal(reads, 2);
  assert.equal(read.fresh, true);
  assert.equal(read.unchanged, true);
  assert.equal(read.version, "0:1");
  assert.equal(committed, initial);

  const recovered = await cache.ensureFreshDetailed(paseo, { cwd });
  assert.equal((await cache.refresh(paseo, { cwd })).incomplete, undefined);
  assert.equal(recovered.providers[1].status, "ready");
  assert.equal(recovered.version, "0:2");
  assert.equal(read.unchanged, false);
  notify();
  assert.equal(recovered.fresh, false);
  assert.equal(recovered.unchanged, false);
  assert.equal(recovered.version, null);
});

test("repeated control timeouts keep the version until controls recover even if another provider is loading", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { paseo } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const controls = [{ type: "toggle", key: "plan", label: "Plan", defaultValue: true }];
  let blocked = true;
  Object.assign(paseo.providers, {
    snapshot: async () => ({ generatedAt: "now", entries: [
      { provider: "codex", status: "ready", models: [{ id: "main", label: "Main" }] },
      { provider: "other", status: "loading" },
    ] }),
    listControls: async () => blocked ? new Promise<never>(() => {}) : { controls },
  });
  const first = cache.ensureFreshDetailed(paseo);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5000);
  const partial = await first;
  assert.equal(partial.providers[0].error, "Timed out loading provider controls.");
  const short = cache.ensureFreshDetailed(paseo, { timeoutMs: 2000 });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2000);
  const read = await short;
  const retry = cache.refreshDetailed(paseo);
  t.mock.timers.tick(3000);
  assert.equal((await retry).version, "0:1");
  assert.equal(read.providers, partial.providers);
  assert.equal(read.fresh, true);
  assert.equal(read.unchanged, true);

  blocked = false;
  const recovered = await cache.refreshDetailed(paseo);
  assert.equal(recovered.version, "0:2");
  assert.deepEqual(recovered.providers[0].controls, controls);
  assert.equal(recovered.providers[1].status, "loading");
  assert.equal(read.fresh, false);
  assert.equal(read.unchanged, false);
});

test("partial catalogs advance on provider progress, model changes, force refresh and invalidation", async t => {
  const { paseo, notify } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const provider = { provider: "codex", status: "loading", models: [{ id: "a", label: "A" }] };
  const entries = [provider, { provider: "other", status: "loading" }];
  Object.assign(paseo.providers, {
    snapshot: async () => ({ generatedAt: "now", entries }),
    listControls: async () => ({ controls: [] }),
  });
  const first = await cache.ensureFreshDetailed(paseo);
  entries.reverse();
  assert.equal((await cache.refreshDetailed(paseo)).version, "0:1");
  provider.status = "ready";
  assert.equal((await cache.refreshDetailed(paseo)).version, "0:2");
  assert.equal(first.unchanged, false);
  provider.models = [{ id: "b", label: "B" }];
  const changed = await cache.refreshDetailed(paseo);
  assert.equal(changed.version, "0:3");
  assert.equal(changed.providers[1].models[0].id, "b");
  assert.equal((await cache.refreshDetailed(paseo, { forceRefresh: true })).version, "0:4");
  notify();
  assert.equal((await cache.refreshDetailed(paseo)).version, "1:5");
});

test("a loading sibling cannot hide provider degradation, errors or same-length capability changes", async t => {
  const { paseo } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const first = { provider: "codex", status: "ready", models: [{ id: "main", label: "Main" }], error: "" };
  const control = { type: "toggle", key: "plan", label: "Plan", defaultValue: true };
  Object.assign(paseo.providers, {
    snapshot: async () => ({ generatedAt: "now", entries: [first, { provider: "other", status: "loading" }] }),
    listControls: async () => ({ controls: [control] }),
  });
  const original = await cache.ensureFreshDetailed(paseo);
  assert.equal(original.version, "0:1");
  first.status = "error";
  first.error = "offline";
  const failed = await cache.refreshDetailed(paseo);
  assert.equal(failed.version, "0:2");
  assert.equal(original.unchanged, false);
  assert.partialDeepStrictEqual(failed.providers, [{ status: "error", error: "offline" }, { status: "loading" }]);
  first.error = "unavailable";
  assert.equal((await cache.refreshDetailed(paseo)).version, "0:3");
  first.status = "ready";
  first.error = "";
  assert.equal((await cache.refreshDetailed(paseo)).version, "0:4");
  control.defaultValue = false;
  assert.equal((await cache.refreshDetailed(paseo)).version, "0:5");
  assert.equal((await cache.refreshDetailed(paseo)).version, "0:5");
  first.status = "loading";
  assert.equal((await cache.refreshDetailed(paseo)).version, "0:6");
});

test("disposal stops discovery without starting a fallback read or controls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { paseo } = paseoFixture();
  const cache = createProviderCatalogCache();
  const calls: string[] = [];
  Object.assign(paseo.providers, {
    snapshot: async () => {
      calls.push("snapshot");
      return { generatedAt: "cold", entries: [
        { provider: "codex", status: "ready", models: [{ id: "main", label: "Main" }] },
        { provider: "other", status: "loading" },
      ] };
    },
    waitForReady: async () => { calls.push("wait"); return new Promise<never>(() => {}); },
    listControls: async () => { calls.push("controls"); return { controls: [] }; },
  });
  const pending = cache.ensureFreshDetailed(paseo);
  await new Promise(resolve => setImmediate(resolve));
  cache.dispose();
  assert.equal((await pending).fresh, false);
  t.mock.timers.tick(6000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["snapshot", "wait"]);
  assert.deepEqual(cache.getCachedProviders(), []);
});

test("the initial settings read retains a stale response if the new epoch is offline", async (t) => {
  const { paseo, notify } = paseoFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  let reads = 0;
  Object.assign(paseo.providers, {
    snapshot: async () => {
      if (++reads > 1) throw new Error("offline");
      notify();
      return { generatedAt: "stale", entries: [{ provider: "codex", status: "ready" }] };
    },
  });
  const result = await cache.refreshDetailed(paseo);
  assert.equal(reads, 2);
  assert.equal(result.providers[0].provider, "codex");
  assert.equal(result.fresh, false);
  assert.equal(result.version, null);
  assert.deepEqual(cache.getCachedProviders(), []);
});

function pendingCatalogFixture() {
  let listener: (() => void) | undefined;
  let forceRefreshes = 0;
  const requests: { cwd?: string; complete: (label: string, status?: "loading" | "ready") => void; fail: () => void }[] = [];
  const paseo = {
    providers: {
      snapshot: ({ cwd }: { cwd?: string }) => new Promise((resolve, reject) => {
        requests.push({
          cwd,
          complete: (label, status = "ready") => resolve({ generatedAt: label, entries: [{ provider: label, status }] }),
          fail: () => reject(new Error("superseded")),
        });
      }),
      refresh: async () => { forceRefreshes++; },
      subscribe(callback: () => void) {
        listener = callback;
        return () => { listener = undefined; };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, requests, notify: () => listener?.(), forceRefreshes: () => forceRefreshes };
}

for (const first of ["immediate", "discovery"]) {
  test(`concurrent loading and discovery reads coalesce independently when ${first} finishes first`, async t => {
    const { paseo, requests } = pendingCatalogFixture();
    const cache = createProviderCatalogCache();
    t.after(() => cache.dispose());
    const waitForReady = t.mock.fn(async () => ({
      generatedAt: "ready", entries: [{ provider: "codex", status: "ready" }],
    }));
    Object.assign(paseo.providers, { waitForReady });
    const immediate = cache.ensureFreshDetailed(paseo, { waitForReady: false });
    const another = cache.ensureFreshDetailed(paseo, { waitForReady: false });
    const discovery = cache.ensureFreshDetailed(paseo);
    const shared = cache.ensureFreshDetailed(paseo, { waitForReady: true });
    assert.equal(requests.length, 2);
    if (first === "immediate") {
      requests[0].complete("codex", "loading");
      assert.equal((await immediate).providers[0].status, "loading");
      assert.equal(waitForReady.mock.callCount(), 0);
    }
    requests[1].complete("codex", "loading");
    const ready = await discovery;
    assert.equal(waitForReady.mock.callCount(), 1);
    assert.equal(ready.providers[0].status, "ready");
    assert.equal((await shared).providers, ready.providers);
    if (first === "discovery") requests[0].complete("codex", "loading");
    assert.equal((await another).providers, (await immediate).providers);
    assert.equal(cache.getCachedProviders(), ready.providers);
    assert.equal(ready.fresh, true);
  });
}

test("a late loading fallback preserves the immediate ready snapshot and its version", async t => {
  const { paseo, requests } = pendingCatalogFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const cwd = "/repo";
  const waitForReady = t.mock.fn(async () => { throw new Error("discovery failed"); });
  Object.assign(paseo.providers, { waitForReady });
  const immediate = cache.ensureFreshDetailed(paseo, { cwd, waitForReady: false });
  const discovery = cache.ensureFreshDetailed(paseo, { cwd, waitForReady: true });
  const shared = cache.refresh(paseo, { cwd });
  requests[0].complete("codex");
  const ready = await immediate;
  assert.equal(ready.providers[0].status, "ready");
  assert.equal(ready.version, "0:1");

  requests[1].complete("codex", "loading");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waitForReady.mock.callCount(), 1);
  assert.equal(requests.length, 3);
  requests[2].complete("codex", "loading");
  const late = await discovery;
  assert.equal(late.version, "0:1");
  assert.equal(late.fresh, true);
  assert.equal(late.providers, ready.providers);
  assert.equal((await shared).providers, ready.providers);
  assert.equal(cache.getCachedProviders(cwd), ready.providers);
  assert.equal(ready.fresh, true);
});

for (const reader of ["new", "invalidated"]) {
  test(`scoped reads retry an immediate loading snapshot (${reader} reader)`, async t => {
    const { paseo, notify } = pendingCatalogFixture();
    const cache = createProviderCatalogCache();
    t.after(() => cache.dispose());
    const pending = reader === "invalidated" ? cache.ensureFreshDetailed(paseo) : undefined;
    if (pending) notify();
    const snapshot = t.mock.fn(async () => ({
      generatedAt: "loading", entries: [{ provider: "codex", status: "loading" }],
    }));
    const waitForReady = t.mock.fn(async () => ({
      generatedAt: "ready", entries: [{ provider: "codex", status: "ready" }],
    }));
    Object.assign(paseo.providers, { snapshot, waitForReady });
    const initial = await cache.ensureFreshDetailed(paseo, { waitForReady: false });
    assert.equal(initial.providers[0].status, "loading");
    const scoped = await (pending ?? cache.ensureFreshDetailed(paseo));
    assert.equal(scoped.providers[0].status, "ready");
    assert.equal(scoped.fresh, true);
    assert.equal(initial.fresh, false);
    assert.equal(snapshot.mock.callCount(), 2);
    assert.equal(waitForReady.mock.callCount(), 1);
  });
}

test("twelve invalidations and force refreshes release all abort listeners on hung snapshots", async t => {
  const { paseo, requests, notify, forceRefreshes } = pendingCatalogFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const addListener = t.mock.method(AbortSignal.prototype, "addEventListener");
  const cwd = "/repo";
  cache.bind(paseo);
  for (let i = 0; i < 12; i++) {
    notify();
    const read = cache.ensureFreshDetailed(paseo, { cwd });
    // Never resolve the ordinary snapshot, even after the forced read returns.
    const forced = cache.refreshDetailed(paseo, { cwd, forceRefresh: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 2 * (i + 1));
    requests.at(-1)!.complete(`forced-${i}`);
    const [reader, latest] = await Promise.all([read, forced]);
    assert.equal(reader.providers, latest.providers);
    assert.equal(reader.version, `${i + 1}:${i + 1}`);
    assert.equal(reader.fresh, true);
  }
  assert.equal(forceRefreshes(), 12);
  const signals = new Set(addListener.mock.calls
    .filter(call => call.arguments[0] === "abort")
    .map(call => call.this as AbortSignal));
  assert.equal([...signals].filter(signal => signal.aborted).length, 12);
  for (const signal of signals) assert.equal(getEventListeners(signal, "abort").length, 0);
});

for (const stage of ["snapshot", "refresh"]) {
  test(`synchronous disposal and throw in providers.${stage} leave no abort listeners or unhandled rejection`, async t => {
    const { paseo } = paseoFixture();
    const cache = createProviderCatalogCache();
    const abort = t.mock.method(AbortController.prototype, "abort");
    Object.assign(paseo.providers, {
      [stage]() {
        cache.dispose();
        throw new Error("synchronous host failure");
      },
    });
    if (stage === "snapshot") {
      assert.equal((await cache.ensureFreshDetailed(paseo)).fresh, false);
    } else {
      await assert.rejects(cache.refresh(paseo, { forceRefresh: true }), /synchronous host failure/);
    }
    await new Promise(resolve => setImmediate(resolve));
    const controller = abort.mock.calls[0].this as AbortController;
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
    assert.deepEqual(cache.getCachedProviders(), []);
  });
}

test("disposal immediately releases a blocked retry and rejects late cache writes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { paseo, requests, notify } = pendingCatalogFixture();
  const cache = createProviderCatalogCache();
  const pending = cache.ensureFreshDetailed(paseo);
  notify();
  requests[0].complete("old");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  cache.dispose();
  assert.deepEqual(await pending, { providers: [], fresh: false, version: null });
  requests[1].complete("late");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache.getCachedProviders(), []);
  assert.equal((await cache.ensureFreshDetailed(paseo)).fresh, false);
  assert.equal(requests.length, 2);
});

test("provider catalog isolates snapshots and work in flight by normalized cwd, including the default scope", async () => {
  const fixture = pendingCatalogFixture();
  const cache = createProviderCatalogCache("/home/tester");
  const first = cache.refresh(fixture.paseo, { cwd: "~/repo//" });
  const duplicate = cache.refresh(fixture.paseo, { cwd: "/home/tester/repo" });
  const other = cache.refresh(fixture.paseo, { cwd: "/other" });
  const unspecified = cache.refresh(fixture.paseo);
  assert.deepEqual(fixture.requests.map(({ cwd }) => cwd), ["/home/tester/repo", "/other", undefined]);
  fixture.requests[1].complete("other");
  fixture.requests[0].complete("repo");
  fixture.requests[2].complete("default");
  assert.deepEqual((await Promise.all([first, duplicate, other, unspecified])).map(({ fetchedAt }) => fetchedAt), ["repo", "repo", "other", "default"]);
  assert.deepEqual(cache.getCachedProviders("/other").map(({ provider }) => provider), ["other"]);

  fixture.notify();
  assert.deepEqual((await cache.ensureFresh(fixture.paseo, { cwd: "~/repo", timeoutMs: 1 })).map(({ provider }) => provider), ["repo"]);
  assert.deepEqual(await cache.ensureFresh(fixture.paseo, { cwd: "/new", timeoutMs: 1 }), []);
  cache.dispose();
});

test("an invalidation or disposal prevents an older request from restoring a cached snapshot", async () => {
  const fixture = pendingCatalogFixture();
  const cache = createProviderCatalogCache();
  const beforeInvalidation = cache.refresh(fixture.paseo, { cwd: "/repo" });
  fixture.notify();
  const afterInvalidation = cache.refresh(fixture.paseo, { cwd: "/repo" });
  assert.equal(fixture.requests.length, 2);
  await beforeInvalidation;
  assert.deepEqual(cache.getCachedProviders("/repo"), []);
  fixture.requests[1].complete("fresh");
  assert.equal((await afterInvalidation).fetchedAt, "fresh");
  fixture.requests[0].complete("stale");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.getCachedProviders("/repo")[0].provider, "fresh");
  const pending = cache.refresh(fixture.paseo, { cwd: "/other" });
  cache.dispose();
  await assert.rejects(pending, { name: "AbortError" });
  fixture.requests[2].complete("disposed");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache.getCachedProviders("/repo"), []);
  assert.deepEqual(cache.getCachedProviders("/other"), []);
});

for (const stage of ["refresh", "snapshot"]) {
  test(`dispose releases refresh and refreshDetailed blocked in providers.${stage} before the host returns`, async () => {
    const { paseo, requests } = pendingCatalogFixture();
    const cache = createProviderCatalogCache();
    let resume!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    let refreshes = 0;
    Object.assign(paseo.providers, { refresh: async () => { refreshes++; await blocked; } });
    const options = { forceRefresh: stage === "refresh" };
    const pending = cache.refresh(paseo, options);
    const shared = cache.refreshDetailed(paseo, options);
    assert.equal(refreshes, stage === "refresh" ? 1 : 0);
    const expectedSnapshots = stage === "snapshot" ? 1 : 0;
    assert.equal(requests.length, expectedSnapshots);
    cache.dispose();
    await Promise.all([pending, shared].map(read => assert.rejects(read, { name: "AbortError" })));
    resume();
    requests[0]?.complete("late");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, expectedSnapshots);
    assert.deepEqual(cache.getCachedProviders(), []);
  });
}

for (const initial of ["cold", "incomplete"]) {
  test(`a force refresh wakes the reader of a ${initial === "cold" ? "cold" : "partial"} catalog before the old request or deadline`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { paseo, requests } = pendingCatalogFixture();
    const cache = createProviderCatalogCache();
    t.after(() => cache.dispose());
    if (initial === "incomplete") {
      const first = cache.ensureFreshDetailed(paseo);
      requests[0].complete("partial", "loading");
      assert.equal((await first).version, "0:1");
    }
    const settled = t.mock.fn();
    const reader = cache.ensureFreshDetailed(paseo).then(result => { settled(); return result; });
    const ordinary = requests.at(-1)!;
    const forced = cache.refreshDetailed(paseo, { forceRefresh: true });
    if (initial === "incomplete") ordinary.complete("superseded");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled.mock.callCount(), 0);
    assert.equal(requests.length, initial === "cold" ? 2 : 3);
    requests.at(-1)!.complete("codex");
    const committed = await forced;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled.mock.callCount(), 1);
    const result = await reader;
    assert.equal(result.version, initial === "cold" ? "0:1" : "0:2");
    assert.equal(result.providers, committed.providers);
    assert.equal(result.providers[0].provider, "codex");
    if (initial === "cold") ordinary.fail();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(result.fresh, true);
  });
}

for (const outcome of ["completes", "fails"]) {
  test(`a superseded reader waits for the same-epoch force refresh when the ordinary request ${outcome} first`, async (t) => {
    const fixture = pendingCatalogFixture();
    const cache = createProviderCatalogCache();
    t.after(() => cache.dispose());
    const options = { cwd: "/repo" };
    const read = cache.ensureFreshDetailed(fixture.paseo, options);
    const forced = cache.refreshDetailed(fixture.paseo, { ...options, forceRefresh: true });
    if (outcome === "fails") fixture.requests[0].fail();
    else fixture.requests[0].complete("superseded");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.requests.length, 2);
    assert.deepEqual(cache.getCachedProviders(options.cwd), []);
    fixture.requests[1].complete("forced");
    const result = await read;
    assert.equal(result.fresh, true);
    assert.equal(result.version, "0:1");
    assert.equal(result.providers[0].provider, "forced");
    assert.equal(result.providers, (await forced).providers);
    assert.equal(fixture.forceRefreshes(), 1);
    assert.equal(fixture.requests.length, 2);
  });
}

test("forced refresh supersedes a non-forced request and coalesces other forced refreshes", async () => {
  const fixture = pendingCatalogFixture();
  const cache = createProviderCatalogCache();
  const ordinary = cache.refresh(fixture.paseo, { cwd: "/repo" });
  const force = cache.refresh(fixture.paseo, { cwd: "/repo", forceRefresh: true });
  const duplicateForce = cache.refresh(fixture.paseo, { cwd: "/repo", forceRefresh: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.requests.length, 2);
  assert.equal(fixture.forceRefreshes(), 1);
  fixture.requests[1].complete("forced");
  assert.equal((await force).fetchedAt, "forced");
  assert.deepEqual(await duplicateForce, await force);
  assert.equal(await ordinary, await force);
  fixture.requests[0].complete("ordinary");
  assert.equal((await cache.refresh(fixture.paseo, { cwd: "/repo" })).fetchedAt, "forced");
  cache.dispose();
});

test("LRU eviction aborts both hung reads and releases their listeners before a new force refresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { paseo, requests, notify } = pendingCatalogFixture();
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const addListener = t.mock.method(AbortSignal.prototype, "addEventListener");
  const cwd = "/repo/a";
  const discovery = cache.ensureFreshDetailed(paseo, { cwd });
  const immediate = cache.ensureFreshDetailed(paseo, { cwd, waitForReady: false });
  const settings = cache.refreshDetailed(paseo, { cwd });
  const signals = addListener.mock.calls.filter(call => call.arguments[0] === "abort")
    .map(call => call.this as AbortSignal);
  assert.equal(signals.length, 2);
  for (const signal of signals) assert.equal(getEventListeners(signal, "abort").length, 1);

  // Leave both original snapshots unresolved, with reader deadlines frozen.
  for (let i = 0; i < 32; i++) {
    const read = cache.refresh(paseo, { cwd: `/repo/other-${i}` });
    // Invalidation before the cancelled readers resume must not recreate the evicted entry.
    if (i === 31) notify();
    requests.at(-1)!.complete("other");
    await read;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 34);
  for (const signal of signals) {
    assert.equal(signal.aborted, true);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
  for (const read of await Promise.all([discovery, immediate, settings])) {
    assert.equal(read.fresh, false);
    assert.deepEqual(read.providers, []);
  }
  const forced = cache.refreshDetailed(paseo, { cwd, forceRefresh: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 35);
  requests.at(-1)!.complete("codex");
  assert.equal((await forced).fresh, true);
  assert.equal(cache.getCachedProviders(cwd)[0].provider, "codex");
  for (const signal of signals) assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("provider catalog retains at most 32 recently used cwd scopes", async () => {
  const fixture = paseoFixture();
  const cache = createProviderCatalogCache();
  const get = (index: number) => cache.refresh(fixture.paseo, { cwd: `/repo/${index}` });
  for (let index = 0; index < 32; index++) {
    assert.equal((await get(index)).fetchedAt, `snapshot-${index + 1}`);
  }
  assert.equal((await get(0)).fetchedAt, "snapshot-1");
  await get(32);
  assert.equal((await get(0)).fetchedAt, "snapshot-1");
  assert.equal((await get(1)).fetchedAt, "snapshot-34");
  cache.dispose();
});
