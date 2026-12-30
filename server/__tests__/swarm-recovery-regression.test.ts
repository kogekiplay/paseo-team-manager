import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, describe, test, type TestContext } from "node:test";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmRuntimeServiceOptions } from "../swarm-runtime.ts";
import { SwarmStore } from "../swarm-store.ts";
import { agentMessageItem } from "./test-helpers.ts";

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
function createdModel(input: Create) {
  return input.config?.provider?.slice("codex/".length);
}

const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
const roleId = "backend";
const task = (taskId: string) => ({ roleId, taskId, title: "Review " + taskId, goal: "Inspect the changes" });
const pool = (count: number) => [{ roleId, count }];
const scope = { serverId: "local", rootCommanderId: "root", workspaceId: "main" };

function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

const proxyFailure = "⚠ request failed (code 503): " + JSON.stringify({
  error: "acp-proxy failure: connect-timeout upstream.invalid (circuit open, next probe +27s)",
  detail: "Error: upstream circuit open: upstream.invalid: 3 consecutive pre-response failures " +
    "since 2026-12-28T17:39:34.726Z · last failure connect-timeout " +
    "(kind=connect-timeout code=UND_ERR_CONNECT_TIMEOUT message=fetch failed) PRIVATE_DIAGNOSTIC",
});

async function fixture(t: { after(cleanup: () => Promise<void>): void }, model = "main", cached = ["main"], refreshed = cached) {
  const creates: Create[] = [];
  let scans = 0;
  let forced = false;
  const timeline = new Map<string, unknown[]>();
  const directory = await mkdtemp(join(tmpdir(), "swarm-regression-"));
  const { serverId, workspaceId } = scope;
  const root = {
    id: "root", workspaceId, cwd: directory, status: "idle", provider: "codex", model: "main",
    availableModes: modes, currentModeId: "plan", options: { auto_accept: false },
  };
  type Row = typeof root & SwarmCaller;
  const rows = new Map<string, Row>([[root.id, root]]);
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: member.roleId === roleId ? model : "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 32,
    }), poolEnabled: true },
  };
  async function readCatalog(_paseo: HostPaseoApi, options?: { cwd?: string; forceRefresh?: boolean }) {
    if (options?.forceRefresh) forced = true;
    return {
      fetchedAt: new Date().toISOString(), fresh: true, version: forced ? "0:2" : "0:1",
      providers: [{
        provider: "codex", status: "ready" as const, label: "Codex",
        enabled: true, defaultModeId: "plan", modes, controls: [],
        models: (forced ? refreshed : cached).map((id, index) => ({
          id, label: id, isDefault: index === 0, thinkingOptions: [],
        })),
      }],
    };
  }
  const catalogCache = {
    ensureFreshDetailed: readCatalog,
    refreshDetailed: readCatalog,
    refresh: readCatalog,
  };
  const options: SwarmRuntimeServiceOptions = {
    directory: join(directory, "state"), homeDir: directory, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
    catalogCache,
  };
  const store = new SwarmStore(options);
  const runtime = new SwarmRuntimeService({ ...options, store });
  const state = () => store.getState(serverId, root.id)!;
  const sent: string[] = [];
  const queue = new Map<string, { id: string; recipient: string; text: string }>();
  const failures: unknown[] = [];
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
      timeline: { refetch: async () => ({ agentId: id, projection: "projected", entries: timeline.get(id) ?? [] }) },
      queue: {
        list: async () => ({ held: false, items: [...queue.values()].filter(item => item.recipient === id) }),
        async withdraw(messageId: string) {
          return { withdrawn: queue.delete(messageId) };
        },
      },
      async send(text: string, { messageId }: { messageId: string }) {
        if (id === root.id) {
          sent.push(text);
          queue.set(messageId, { id: messageId, recipient: id, text });
        }
      },
    };
  }
  const workspace = { id: workspaceId, workspaceDirectory: directory, workspaceKind: "directory",
    projectId: "project", parentWorkspaceId: "", branch: "main", metadata: {} };
  const workspaces = new Map([[workspaceId, workspace]]);
  const paseo = {
    hosts: { list: async () => ({ self: { serverId } }) },
    agents: { ref, list: async () => {
      scans++;
      return { entries: [...rows.values()].map(agent => ({ agent })), pageInfo: { nextCursor: null } };
    } },
    providers: {
      waitForReady: async () => ({ entries: [{ provider: "codex", status: "ready", modes, models: refreshed.map(id => ({ id })) }] }),
      listControls: async () => ({ provider: "codex", options: root.options, controls: [] }),
    },
    workspaces: {
      list: async () => ({ entries: [...workspaces.values()], pageInfo: { nextCursor: null } }),
      ref: (workspaceId: string) => ({ refresh: async () => workspaces.get(workspaceId), agents: { async create(input: Create) {
        try {
          creates.push(input);
          const cwd = workspaces.get(workspaceId)!.workspaceDirectory;
          const request = { workspaceId, metadata: input.metadata, parentAgentId: root.id, config: {
            cwd, provider: root.provider, model: createdModel(input),
            modeId: input.config?.modeId, providerOptions: input.config?.options,
          } };
          await runtime.authorizeCreateBefore(paseo, request);
          const opening = { workspaceId, agentId: input.agentId!, provider: root.provider, cwd,
            labels: input.labels!, metadata: input.metadata!, purpose: "interactive" as const, reason: "create" as const,
            background: false, parentAgentId: root.id,
            capabilities: { tools: true, disabledTools: [], workspaceManage: true, appendSystemPrompt: true, mcpServers: true } };
          const auth = await runtime.authorizeOpenBefore(paseo, opening, { root, parent: root, maxDepth: 2 });
          assert.ok(auth.authorized);
          assert.ok(await auth.recordTools?.());
          rows.set(opening.agentId, { ...root, workspaceId, cwd, id: opening.agentId, parentAgentId: root.id, title: input.title,
            status: "running", model: createdModel(input) ?? root.model,
            labels: input.labels, metadata: input.metadata });
          return ref(opening.agentId);
        } catch (error) {
          failures.push(error);
          throw error;
        }
      } } }),
    },
  } as unknown as HostPaseoApi;
  const plan = (count = 1) => runtime.planSwarm(paseo, root, {
    operationId: "launch", tasks: Array.from({ length: count }, (_, i) => task("job-" + i)), pool: pool(count),
  });
  const board = (input: unknown, caller: SwarmCaller = root) => runtime.executeBoardAction(paseo, caller, input);
  const start = async (count = 1) => {
    success(await plan(count));
    const claims = [];
    for (const worker of state().workerPool!.workers) {
      const agent = rows.get(worker.agentId!)!;
      const result = success(await board({
        action: "claim_next", operationId: "pull-" + worker.workerId, expectedVersion: worker.workerVersion,
      }, agent));
      assert.ok("claim" in result && result.claim, JSON.stringify(result));
      claims.push(result.claim);
    }
    assert.equal(claims.length, count);
    return claims;
  };
  const agent = (index = 0) => rows.get(state().workerPool!.workers[index].agentId!)!;
  const before = (actor: Row, id: string) => runtime.onAgentTurnBefore(paseo, actor, id);
  const after = (actor: Row, id: string, outcome: "failed" | "completed" | "canceled") =>
    runtime.onAgentTurnAfter(paseo, actor, id, outcome);
  async function pause(actor: Row, id: string, outcome: "failed" | "canceled" = "failed") {
    await before(actor, id);
    await after(actor, id, outcome);
    assert.ok(Object.values(state().deliveryState ?? {}).some(cursor =>
      cursor.lastOutcomeTurnId === id && cursor.pausedReason === (outcome === "failed" ? "turn_failed" : "user_canceled")));
  }
  async function complete(actor: Row, tail = 0, peer = false, text = "Done") {
    const turnId = "resume-" + actor.id;
    await before(actor, turnId);
    const timestamp = new Date().toISOString();
    timeline.set(actor.id, [
      { turnId, timestamp, item: peer ? agentMessageItem(turnId, root.id) : { type: "user_message", text: "Continue" } },
      { turnId, timestamp, item: { type: "assistant_message", text } },
      ...Array.from({ length: tail }, (_, i) => ({
        timestamp, item: { type: "plugin", id: "row-" + i, pluginId: "team", kind: "status", version: 1, data: {} },
      })),
    ]);
    await after(actor, turnId, "completed");
  }
  async function consumeWake() {
    const [message] = queue.values();
    assert.ok(message, "Expected a queued commander wake");
    queue.delete(message.id);
    const turnId = "wake-" + message.id;
    await before(root, turnId);
    const timestamp = new Date().toISOString();
    timeline.set(root.id, [
      { turnId, timestamp, item: agentMessageItem(message.id, agent().id) },
      { turnId, timestamp, item: { type: "assistant_message", text: "Received" } },
    ]);
    await after(root, turnId, "completed");
  }
  const pauses = () => Object.values(state().deliveryState ?? {}).flatMap(c => c.pausedReason ? [c.pausedReason] : []);
  const alerts = () => sent.filter(text => text.includes("TURN_FAILED"));
  return { plan, start, agent, root, board, before, after, pause, complete, consumeWake, pauses, sent, alerts,
    creates, scans: () => scans, forced: () => forced };
}

function wakeClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  return () => t.mock.timers.tick(500);
}

const limit = { timeout: 5000 };
async function eventually(check: () => boolean, diagnostic: () => string, tick?: () => void) {
  const deadline = performance.now() + 1500;
  while (!check() && performance.now() < deadline) {
    tick?.();
    await delay(10);
  }
  assert.ok(check(), diagnostic());
}

for (const actor of ["commander", "worker"]) {
  for (const tail of [0, 1, 2]) {
    test("A1 " + actor + " recovers with plugin rows: " + tail, limit, async t => {
      const f = await fixture(t);
      await f.start();
      const target = actor === "commander" ? f.root : f.agent();
      await f.pause(target, "failed");
      await f.complete(target, tail);
      assert.deepEqual(f.pauses(), []);
    });
  }
}

for (const outcome of ["failed", "canceled"] as const) {
  test("A2 agent_message after " + outcome, limit, async t => {
    const f = await fixture(t);
    await f.start();
    await f.pause(f.agent(), "stop", outcome);
    await f.complete(f.agent(), 0, true);
    assert.deepEqual(f.pauses(), outcome === "failed" ? [] : ["user_canceled"]);
  });

  test("B1 both worker alerts survive commander " + outcome, limit, async t => {
    const tick = wakeClock(t);
    const f = await fixture(t);
    const claims = await f.start(2);
    await f.pause(f.root, "stop", outcome);
    await f.pause(f.agent(), "first");
    await f.pause(f.agent(1), "second");
    assert.deepEqual(f.alerts(), []);
    await f.complete(f.root);
    await eventually(() => f.alerts().length > 0, () => "Missing first alert for paused commander " + outcome, tick);
    await f.consumeWake();
    await eventually(() => claims.every(c => f.alerts().some(text => text.includes(c.taskId))),
      () => "Expected TURN_FAILED for job-0 and job-1, received " + JSON.stringify(f.sent), tick);
  });
}

test("A3 proxy error followed by plugin rows pauses worker", limit, async t => {
  const f = await fixture(t);
  await f.start();
  await f.complete(f.agent(), 2, false, proxyFailure);
  assert.deepEqual(f.pauses(), ["turn_failed"]);
});

test("B2 last task completion survives commander pause", limit, async t => {
  const f = await fixture(t);
  const [claim] = await f.start();
  await f.pause(f.root, "stop");
  success(await f.board({ action: "update", expectedVersion: claim.version, claimId: claim.claimId,
    taskId: claim.taskId, operationId: "finish", status: "done", evidence: "verified" }, f.agent()));
  assert.deepEqual(f.sent, []);
  await f.complete(f.root);
  await eventually(() => f.sent.some(text => text.includes(claim.taskId) && text.includes("done")),
    () => "Expected job-0 completion, received " + JSON.stringify(f.sent));
});

test("B3 busy commander read preserves failure alert", limit, async t => {
  const f = await fixture(t);
  await f.start();
  await f.before(f.root, "busy");
  await f.pause(f.agent(), "failure");
  success(await f.board({ action: "read" }));
  assert.deepEqual(f.alerts(), []);
  await f.after(f.root, "busy", "completed");
  await eventually(() => f.alerts().some(text => text.includes("job-0")),
    () => "Expected job-0 TURN_FAILED, received " + JSON.stringify(f.sent));
});

test("B4 only commander sees pausedMembers when worker paused", limit, async t => {
  const f = await fixture(t);
  const [claim] = await f.start();
  await f.before(f.root, "busy");
  assert.ok(!("pausedMembers" in success(await f.board({ action: "read" }))));
  await f.pause(f.agent(), "failure");
  assert.ok(!("pausedMembers" in success(await f.board({ action: "read" }, f.agent()))));
  const result = success(await f.board({ action: "read" }));
  assert.deepEqual("pausedMembers" in result ? result.pausedMembers : undefined, [{
    agentId: claim.agentId, roleId, taskId: claim.taskId, attempt: claim.taskAttempt, reason: "turn_failed",
  }]);
});

test("B5 each distinct failed turn alerts once", limit, async t => {
  const tick = wakeClock(t);
  const f = await fixture(t);
  await f.start();
  await f.pause(f.agent(), "first");
  await eventually(() => f.alerts().length > 0, () => "Missing first alert", tick);
  await f.consumeWake();
  await f.after(f.agent(), "first", "failed");
  assert.equal(f.alerts().length, 1);
  await f.complete(f.agent());
  assert.deepEqual(f.pauses(), []);
  await f.pause(f.agent(), "second");
  await eventually(() => f.alerts().length >= 2, () => "Expected second alert, received " + JSON.stringify(f.sent), tick);
  assert.equal(f.alerts().length, 2);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Claims = Awaited<ReturnType<Fixture["start"]>>;

async function updateTogether(f: Fixture, claims: Claims) {
  const initial = f.scans();
  const results = await Promise.all(claims.map((claim, index) => f.board({
    action: "update", operationId: "update-" + index, status: "in_progress",
    claimId: claim.claimId, taskId: claim.taskId, expectedVersion: claim.version,
  }, f.agent(index))));
  return { scans: f.scans() - initial, codes: results.map(r => r.ok ? "ok" : r.code) };
}

for (const count of [4, 8, 16, 32]) {
  describe("C1 simultaneous updates: " + count, () => {
    let f: Fixture;
    let claims: Claims;
    let cleanup: () => Promise<void>;
    after(() => cleanup?.());
    before(async () => {
      f = await fixture({ after: fn => { cleanup = fn; } });
      claims = await f.start(count);
    });
    test("all claims advance within scan budget", limit, async () => {
      const { scans, codes } = await updateTogether(f, claims);
      const failures = codes.filter(code => code !== "ok");
      assert.ok(!failures.length && scans <= count + 1,
        count + " updates: " + failures.length + " failures (" + [...new Set(failures)] +
        "), agents.list calls: " + scans + ", limit: " + (count + 1));
    });
  });
}

test("C2 only a stale claim conflicts among four simultaneous updates", limit, async t => {
  const f = await fixture(t);
  const claims = await f.start(4);
  const [first] = claims;
  success(await f.board({ action: "update", operationId: "advance", status: "in_progress",
    claimId: first.claimId, taskId: first.taskId, expectedVersion: first.version }, f.agent()));
  const { codes } = await updateTogether(f, claims);
  assert.deepEqual(codes, ["VERSION_CONFLICT", "ok", "ok", "ok"]);
});

test("D1 missing explicit model rejects plan after forced refresh", limit, async t => {
  const model = "custom-vision";
  const f = await fixture(t, model);
  const result = await f.plan();
  assert.deepEqual({
    code: result.ok ? "ok" : result.code, forced: f.forced(), created: f.creates.length,
    missingModels: "missingModels" in result ? result.missingModels : undefined,
  }, { code: "UNRESOLVED_MODEL", forced: true, created: 0, missingModels: [{ roleId, provider: "codex", model }] });
});

test("D2 forced refresh finds configured model", limit, async t => {
  const model = "custom-vision";
  const f = await fixture(t, model, ["main"], ["main", model]);
  success(await f.plan());
  assert.deepEqual({ forced: f.forced(), models: f.creates.map(createdModel) },
    { forced: true, models: [model] });
});

for (const configured of ["gpt-6.2-astra", "auto"]) {
  test("D3 dispatch " + configured, limit, async t => {
    const expected = configured === "auto" ? "main" : "gpt-6.3-astra";
    const f = await fixture(t, configured, configured === "auto" ? ["main"] : ["main", expected]);
    success(await f.plan());
    assert.deepEqual(f.creates.map(createdModel), [expected]);
  });
}
