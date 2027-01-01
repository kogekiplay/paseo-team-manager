import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import { SwarmRuntimeService } from "../swarm-runtime.ts";
import { createSwarmPlanTool } from "../swarm-tools.ts";
import type { SwarmWorkerDispatchJob } from "../swarm-worker-dispatch.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

const model = "auto/gpt-6.2-astra";
const task = (roleId: string) => ({ roleId, taskId: roleId, title: roleId, goal: "Review changes" });
const rootKey = JSON.stringify(["local", "root"]);

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

async function fixture(t: TestContext, poolEnabled = true) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-model-"));
  const root = commanderSnapshot("root", directory);
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: member.roleId === "backend" ? model : "main", additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, { durationHours: null }), poolEnabled },
  };
  const env = {
    now: Date.now(), models: ["main"], refreshes: 0, sent: [] as string[], busy: false,
    provider: "codex", empty: false, offline: false, reads: 0, aliases: new Map<string, string[]>(),
    messages: new Set<string>(), withdrawals: [] as string[],
    refresh: async () => {}, invalidate: () => {},
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent: root }], pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({
        address: { serverId: "local", agentId: id },
        refresh: async () => id === root.id ? { agent: { ...root, status: env.busy ? "running" : "idle" } } : null,
        queue: {
          list: async () => ({ held: false, items: [...env.messages].map(id => ({ id })) }),
          async withdraw(messageId: string) {
            env.withdrawals.push(messageId);
            return { withdrawn: env.messages.delete(messageId) };
          },
        },
        async send(text: string, { messageId }: { messageId: string }) {
          if (id !== root.id) return;
          env.sent.push(text);
          env.messages.add(messageId);
        },
      }),
    },
    workspaces: { ref: (id: string) => ({ refresh: async () => ({ id, workspaceDirectory: directory }) }) },
    providers: {
      subscribe(callback: () => void) { env.invalidate = callback; return () => {}; },
      async refresh() { env.refreshes++; await env.refresh(); },
      async snapshot() {
        env.reads++;
        if (env.offline) throw new Error("offline");
        return { generatedAt: String(env.now), entries: env.empty ? [] : [{ provider: env.provider, status: "ready",
          models: env.models.map(id => ({ id, label: id, aliases: env.aliases.get(id) })) }] };
      },
      listControls: async () => ({ controls: [] }),
    },
  } as unknown as HostPaseoApi;
  const catalogCache = createProviderCatalogCache(directory);
  const options = {
    directory: join(directory, "state"), homeDir: directory, catalogCache, now: () => env.now,
    getSettings: () => settings, isReady: () => true,
  };
  let runtime = new SwarmRuntimeService(options);
  t.after(async () => {
    await runtime.dispose();
    catalogCache.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const plan = (operationId: string, roleId = "backend") => createSwarmPlanTool(runtime).execute({
    operationId, tasks: [task(roleId)], ...(poolEnabled ? { pool: [] } : { autoDispatch: false }),
  }, { agent: root, paseo, notifications, signal: new AbortController().signal });
  return {
    env, root, paseo, get runtime() { return runtime; }, plan, settings,
    state: () => runtime["store"].getState("local", root.id),
    async restart() {
      await runtime.dispose();
      runtime = new SwarmRuntimeService(options);
      await runtime.getWorkspaceBoardSnapshot(paseo, root.id);
    },
  };
}

for (const pool of [false, true]) {
  test("missing configured model blocks the whole plan with public diagnostics, pool=" + pool, async t => {
    const { env, plan, state } = await fixture(t, pool);
    const response = await plan("missing");
    assert.partialDeepStrictEqual(response.structuredContent, {
      ok: false, code: "UNRESOLVED_MODEL", missingModels: [{ roleId: "backend", provider: "codex", model }],
    });
    const hint = (response.structuredContent as { hint: string }).hint;
    assert.match(hint, /backend.*auto.*gpt-6\.2-astra.*刷新.*更换/);
    assert.ok(hint.length <= 240);
    assert.match(response.text!, /UNRESOLVED_MODEL/);
    assert.equal(env.refreshes, 1);
    assert.ok(!state());
  });
}

test("a host alias dispatches the canonical model without a missing-model refresh or alert", async t => {
  const { env, runtime, root, paseo } = await fixture(t);
  env.aliases.set("main", [model]);
  const dispatched: string[] = [];
  t.mock.method(runtime["dispatcher"](paseo, "local"), "dispatchWorkers", async (jobs: readonly SwarmWorkerDispatchJob[]) => {
    dispatched.push(...jobs.map(job => job.model));
    return [];
  });
  const result = await runtime.planSwarm(paseo, root, {
    operationId: "aliased", tasks: [task("backend")], pool: [{ roleId: "backend", count: 1 }],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(dispatched, ["main"]);
  assert.equal(env.refreshes, 0);
  assert.deepEqual(env.sent, []);
});

test("a forced host refresh that publishes a new epoch restores the requested model before dispatch", async t => {
  const { env, plan, state } = await fixture(t);
  env.refresh = async () => { env.models.push(model); env.invalidate(); };
  assert.partialDeepStrictEqual((await plan("recover")).structuredContent, { ok: true, enqueued: 1 });
  assert.equal(env.refreshes, 1);
  assert.equal(state()?.board.tasks.length, 1);
});

test("concurrent missing plans share a failed refresh and retry only after 60 seconds", async t => {
  const { env, plan } = await fixture(t);
  env.refresh = async () => { throw new Error("unavailable"); };
  const responses = await Promise.all([plan("first"), plan("second")]);
  for (const result of responses) assert.partialDeepStrictEqual(result.structuredContent, { code: "UNRESOLVED_MODEL" });
  env.now += 59_999;
  await plan("third");
  assert.equal(env.refreshes, 1);
  assert.partialDeepStrictEqual((await plan("ok", "frontend")).structuredContent, { ok: true, enqueued: 1 });
  env.now++;
  env.refresh = async () => { env.models.push(model); };
  assert.partialDeepStrictEqual((await plan("first")).structuredContent, { ok: true, enqueued: 1 });
  assert.equal(env.refreshes, 2);
});

test("a stalled model refresh leaves a different role dispatchable and times out as missing", { timeout: 10_000 }, async t => {
  const { env, plan } = await fixture(t);
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  env.refresh = () => {
    notify();
    return new Promise<never>(() => {});
  };
  const stalled = plan("stalled");
  await started;
  const result = await Promise.race([stalled, plan("other", "frontend")]);
  assert.partialDeepStrictEqual(result.structuredContent, { ok: true, enqueued: 1 });
  assert.partialDeepStrictEqual((await stalled).structuredContent, { code: "UNRESOLVED_MODEL" });
  env.now += 60_000;
  env.refresh = async () => { env.models.push(model); };
  assert.partialDeepStrictEqual((await plan("stalled")).structuredContent, { ok: true, enqueued: 1 });
  assert.equal(env.refreshes, 2);
});

test("a mixed plan lists each missing role once, including collaborative slots and pool-only demand", async t => {
  const { runtime, env, settings, root, paseo } = await fixture(t);
  const reviewer = settings.presets[0].members.find(member => member.roleId === "reviewer")!;
  reviewer.provider = "another";
  reviewer.model = "custom/large";
  const result = await runtime.planSwarm(paseo, root, {
    operationId: "batch", tasks: [{
      ...task("frontend"), claimMode: "collaborative", slots: [{ roleId: "frontend" }, { roleId: "backend" }],
    }], pool: [{ roleId: "backend", count: 1 }, { roleId: "reviewer", count: 1 }],
  });
  assert.ok(!result.ok && "missingModels" in result, JSON.stringify(result));
  assert.deepEqual(result.missingModels, [
    { roleId: "backend", provider: "codex", model },
    { roleId: "reviewer", provider: "another", model: "custom/large" },
  ]);
  assert.match(result.hint!, /backend.*gpt-6\.2-astra.*reviewer.*large.*刷新.*更换/);
  assert.equal(env.refreshes, 1);
});

async function queued(t: TestContext, roles: string[], existing?: Awaited<ReturnType<typeof fixture>>) {
  const f = existing ?? await fixture(t);
  const { env, runtime, root, paseo } = f;
  env.models.push(model);
  const scheduler = runtime["scheduler"](paseo, "local");
  const hold = t.mock.method(scheduler, "schedule", async () => {});
  const dispatched: string[] = [];
  t.mock.method(runtime["dispatcher"](paseo, "local"), "dispatchWorkers", async (jobs: readonly SwarmWorkerDispatchJob[]) => {
    dispatched.push(...jobs.map(job => job.model));
    return [];
  });
  const result = await runtime.planSwarm(paseo, root, {
    operationId: "enqueue", tasks: roles.map((role, index) => ({ ...task(role), taskId: "queued-" + index, priority: 9 })),
    pool: [...new Set(roles)].map(roleId => ({ roleId, count: 1 })),
  });
  assert.equal(result.ok, true);
  hold.mock.restore();
  env.models.pop();
  env.invalidate();
  return { f, scheduler, dispatched, flushAlert: () => f.runtime["doorbell"](paseo, "local").flush(root.id, root.id) };
}

test("pool keeps missing-model work queued, alerts once and scales independently through recovery", async t => {
  const { f: { env, state }, scheduler, dispatched, flushAlert } = await queued(t, ["backend", "frontend"]);
  await scheduler.schedule(rootKey);
  await scheduler.schedule(rootKey);
  await flushAlert();
  assert.deepEqual(state()?.workerPool?.workers.map(w => w.roleId), ["frontend"]);
  assert.equal(state()?.board.tasks.find(row => row.roleId === "backend")?.status, "pending");
  assert.equal(env.refreshes, 1);
  assert.equal(env.sent.length, 1);
  assert.match(env.sent[0], /backend.*auto.*gpt-6\.2-astra/);
  env.refresh = async () => { env.models.push(model); };
  env.now += 60_000;
  await scheduler.flush(rootKey);
  assert.deepEqual(dispatched, ["main", model]);
  assert.equal(env.sent.length, 1);
  assert.deepEqual(env.withdrawals, [state()?.parentAlerts?.[0].messageId]);
  assert.equal(env.messages.size, 0);
  assert.equal(state()?.board.tasks.length, 2);
});

test("a different queued task and a runtime restart retain the same model alert receipt", async t => {
  const { f, scheduler, flushAlert } = await queued(t, ["backend", "backend"]);
  await scheduler.schedule(rootKey);
  await flushAlert();
  const alert = f.state()?.parentAlerts?.[0];
  assert.equal(alert?.status, "settled");
  assert.equal(f.env.sent.length, 1);
  f.env.messages.clear();
  const result = await f.runtime.executeBoardAction(f.paseo, f.root, {
    action: "resolve", resolution: "cancel_task", taskId: "queued-0", operationId: "cancel", expectedVersion: 1,
  });
  assert.equal(result.ok, true);
  f.env.now += 60_000;
  await f.restart();
  await f.runtime["scheduler"](f.paseo, "local").flush(rootKey);
  await flushAlert();
  assert.equal(f.env.refreshes, 2);
  assert.deepEqual(f.state()?.parentAlerts?.map(row => row.digest), [alert!.digest]);
  assert.equal(f.env.sent.length, 1);
});

test("an undelivered model alert expires when the model returns and the worker deficit is filled", async t => {
  const { f, scheduler, flushAlert } = await queued(t, ["backend"]);
  f.env.busy = true;
  await scheduler.schedule(rootKey);
  await flushAlert();
  assert.equal(f.state()?.parentAlerts?.[0].status, "pending");
  f.env.models.push(model);
  f.env.invalidate();
  await scheduler.schedule(rootKey);
  assert.equal(f.state()?.workerPool?.workers[0].model, model);
  f.env.busy = false;
  await flushAlert();
  assert.equal(f.state()?.parentAlerts?.[0].status, "suppressed");
  assert.deepEqual(f.env.sent, []);
});

for (const scoped of [false, true]) {
  test("empty reads after invalidation retain a confirmed missing model until recovery, scoped=" + scoped, async t => {
    const { env, settings, plan, state } = await fixture(t);
    if (scoped) settings.swarmMode.providers = ["codex"];
    env.refresh = async () => { env.invalidate(); env.empty = true; };
    for (const id of ["initial", "cooldown"]) {
      const result = await plan(id);
      assert.partialDeepStrictEqual(result.structuredContent, {
        code: "UNRESOLVED_MODEL", missingModels: [{ roleId: "backend", provider: "codex", model }],
      });
      assert.match((result.structuredContent as { hint: string }).hint, /backend.*astra/);
      assert.ok(!state());
    }
    assert.equal(env.refreshes, 1);
    env.empty = false;
    env.models.push(model);
    env.invalidate();
    assert.partialDeepStrictEqual((await plan("initial")).structuredContent, { ok: true, enqueued: 1 });
  });

  test("an equivalent forced read preserves a concurrent healthy plan, scoped=" + scoped, async t => {
    const { env, settings, runtime, plan } = await fixture(t);
    if (scoped) settings.swarmMode.providers = ["codex"];
    const paused = gate();
    const resume = gate();
    const store = runtime["store"];
    const load = store.ensureLoaded.bind(store);
    let held = false;
    t.mock.method(store, "ensureLoaded", async (...args: Parameters<typeof load>) => {
      if (env.reads && !held) {
        held = true;
        paused.open();
        await resume.wait;
      }
      return load(...args);
    });
    const healthy = plan("other", "frontend");
    await paused.wait;
    try {
      assert.partialDeepStrictEqual((await plan("missing")).structuredContent, { code: "UNRESOLVED_MODEL" });
    } finally {
      resume.open();
    }
    assert.partialDeepStrictEqual((await healthy).structuredContent, { ok: true, enqueued: 1 });
    assert.equal(env.refreshes, 1);
  });
}

test("a legacy host with no model directory still accepts a configured named model", async t => {
  const { env, plan } = await fixture(t);
  env.empty = true;
  assert.partialDeepStrictEqual((await plan("legacy")).structuredContent, { ok: true, enqueued: 1 });
  assert.equal(env.refreshes, 0);
});

test("a ready provider that has never published a model list still accepts named models", async t => {
  const { env, plan } = await fixture(t);
  env.models = [];
  assert.partialDeepStrictEqual((await plan("legacy-provider")).structuredContent, { ok: true, enqueued: 1 });
  assert.equal(env.refreshes, 0);
});

test("an empty provider model list cannot clear a confirmed miss, even when another provider lists the model", async t => {
  const { env, plan, state } = await fixture(t);
  env.refresh = async () => { env.models = []; };
  const missing = { code: "UNRESOLVED_MODEL", missingModels: [{ roleId: "backend", provider: "codex", model }] };
  assert.partialDeepStrictEqual((await plan("try")).structuredContent, missing);
  assert.partialDeepStrictEqual((await plan("again")).structuredContent, missing);
  env.provider = "other";
  env.models = [model];
  env.invalidate();
  assert.partialDeepStrictEqual((await plan("elsewhere")).structuredContent, missing);
  env.provider = "codex";
  env.models = [];
  env.invalidate();
  assert.partialDeepStrictEqual((await plan("unknown")).structuredContent, missing);
  assert.ok(!state());
  env.models = [model];
  env.invalidate();
  assert.partialDeepStrictEqual((await plan("try")).structuredContent, { ok: true, enqueued: 1 });
  assert.equal(env.refreshes, 1);
});

test("the pool waits through empty provider model lists and launches the same-family replacement on the next retry", async t => {
  const { f, scheduler, dispatched } = await queued(t, ["backend"]);
  f.env.refresh = async () => { f.env.models = []; };
  await scheduler.schedule(rootKey);
  await scheduler.schedule(rootKey);
  assert.deepEqual(dispatched, []);
  assert.equal(f.state()?.board.tasks[0].status, "pending");
  assert.equal(f.state()?.workerPool?.workers.length, 0);
  assert.equal(f.env.refreshes, 1);
  f.env.refresh = async () => { f.env.models = ["main", "gpt-6.3-astra"]; };
  f.env.now += 60_000;
  await scheduler.flush(rootKey);
  assert.deepEqual(dispatched, ["gpt-6.3-astra"]);
  assert.equal(f.env.refreshes, 2);
});

for (const empty of ["directory", "model list"]) {
  test("a family replacement leaves the configured ID missing through an empty " + empty, async t => {
    const { env, plan, runtime, paseo, root, state } = await fixture(t);
    assert.partialDeepStrictEqual((await plan("missing")).structuredContent, { code: "UNRESOLVED_MODEL" });
    env.models.push("gpt-6.3-astra");
    env.invalidate();
    assert.partialDeepStrictEqual((await plan("family")).structuredContent, { ok: true });
    env.empty = empty === "directory";
    env.models = [];
    env.invalidate();
    const result = await runtime.planSwarm(paseo, root, { operationId: "scale", pool: [{ roleId: "backend", count: 1 }] });
    assert.partialDeepStrictEqual(result, { code: "UNRESOLVED_MODEL", missingModels: [{ roleId: "backend", provider: "codex", model }] });
    assert.equal(state()?.workerDispatchJobs?.length ?? 0, 0);
  });
}

for (const match of ["exact", "alias"]) {
  test("a fresh " + match + " match clears a missing ID even while the preset uses a different model", async t => {
    const { env, settings, plan } = await fixture(t);
    const { members } = settings.presets[0];
    assert.partialDeepStrictEqual((await plan("missing")).structuredContent, { code: "UNRESOLVED_MODEL" });
    members.find(member => member.roleId === "backend")!.model = "main";
    if (match === "alias") env.aliases.set("main", [model]);
    else env.models.push(model);
    env.invalidate();
    assert.partialDeepStrictEqual((await plan("other")).structuredContent, { ok: true });
    members.find(member => member.roleId === "frontend")!.model = model;
    env.models = [];
    env.invalidate();
    assert.partialDeepStrictEqual((await plan("reuse", "frontend")).structuredContent, { ok: true });
  });
}

test("a confirmed miss applies to the configured model only and expires with the runtime", async t => {
  const f = await fixture(t);
  assert.partialDeepStrictEqual((await f.plan("missing")).structuredContent, { code: "UNRESOLVED_MODEL" });
  f.env.models = [];
  f.env.invalidate();
  assert.partialDeepStrictEqual((await f.plan("frontend", "frontend")).structuredContent, { ok: true });
  assert.partialDeepStrictEqual((await f.plan("missing")).structuredContent, { code: "UNRESOLVED_MODEL" });
  const backend = f.settings.presets[0].members.find(member => member.roleId === "backend")!;
  backend.model = "new-model";
  assert.partialDeepStrictEqual((await f.plan("changed")).structuredContent, { ok: true });
  backend.model = model;
  await f.restart();
  const restarted = await f.runtime.planSwarm(f.paseo, f.root, {
    operationId: "restarted", tasks: [{ ...task("backend"), taskId: "after-restart" }], pool: [],
  });
  assert.equal(restarted.ok, true);
});

for (const outcome of ["missing", "recovered", "offline", "timeout"]) {
  test("scoped recovery rereads an invalidated directory within the original deadline: " + outcome, async t => {
    const { env, settings, plan } = await fixture(t);
    settings.swarmMode.providers = ["codex"];
    const entered = gate();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    env.refresh = async () => {
      env.invalidate();
      entered.open();
      if (outcome === "recovered" || outcome === "timeout") env.models.push(model);
      if (outcome === "offline") env.offline = true;
      if (outcome === "timeout") return new Promise<never>(() => {});
      throw new Error("refresh failed");
    };
    const request = plan("recheck");
    await entered.wait;
    await new Promise(resolve => setImmediate(resolve));
    if (outcome === "timeout") {
      t.mock.timers.tick(1_500);
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(500);
    }
    const result = await request;
    if (outcome === "recovered" || outcome === "timeout") {
      assert.partialDeepStrictEqual(result.structuredContent, { ok: true, enqueued: 1 });
    } else {
      assert.partialDeepStrictEqual(result.structuredContent, {
        code: "UNRESOLVED_MODEL", missingModels: [{ roleId: "backend", provider: "codex", model }],
      });
      assert.match((result.structuredContent as { hint: string }).hint, /backend.*astra/);
    }
    assert.equal(env.reads, 2);
    if (outcome === "offline") {
      assert.partialDeepStrictEqual((await plan("healthy", "frontend")).structuredContent, { code: "CATALOG_STALE" });
    }
  });
}

test("a cold worker deficit without any alert schedules the queue and keeps it pending through an empty response", async t => {
  const { f } = await queued(t, ["backend"]);
  assert.equal(f.state()?.parentAlerts?.length ?? 0, 0);
  f.env.refresh = async () => { f.env.invalidate(); f.env.empty = true; };
  await f.restart();
  const scheduler = f.runtime["scheduler"](f.paseo, "local");
  const launched: string[] = [];
  t.mock.method(f.runtime["dispatcher"](f.paseo, "local"), "dispatchWorkers", async (jobs: readonly SwarmWorkerDispatchJob[]) => {
    launched.push(...jobs.map(job => job.model));
    return [];
  });
  await scheduler.flush(rootKey);
  assert.equal(f.env.refreshes, 1);
  await scheduler.schedule(rootKey);
  assert.deepEqual(launched, []);
  assert.equal(f.state()?.board.tasks[0].status, "pending");
  f.env.refresh = async () => { f.env.empty = false; f.env.models.push(model); };
  f.env.now += 60_000;
  await scheduler.flush(rootKey);
  assert.deepEqual(launched, [model]);
});

test("a persistent worker deficit wakes once across repeated reads and unrelated progress revisions", async t => {
  const f = await fixture(t);
  const scheduler = f.runtime["scheduler"](f.paseo, "local");
  // Enqueue restarts the watchdog, which can observe the deficit before the first read.
  const dirty = t.mock.method(scheduler, "markDirty", () => {});
  await queued(t, ["backend"], f);
  await f.runtime["watchdog"].flush();
  assert.equal(dirty.mock.callCount(), 1);
  const state = f.state()!;
  for (const change of [0, 0, 1, 2]) {
    f.runtime["wakeIdleWorkers"](f.paseo, {
      ...state, board: { ...state.board, revision: state.board.revision + change },
      workerPool: { ...state.workerPool!, poolVersion: state.workerPool!.poolVersion + change },
    });
  }
  assert.equal(dirty.mock.callCount(), 1);
});
