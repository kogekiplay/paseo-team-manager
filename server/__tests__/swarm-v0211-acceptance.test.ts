import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../../index.server.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SwarmRuntimeService, type SwarmDispatch } from "../swarm-runtime.ts";
import { capabilities, commanderSnapshot, notifications } from "./test-helpers.ts";
import { registerSwarmTasks } from "../../shared/swarm-board.ts";
import { releaseSwarmReservation, SwarmReservationSchema } from "../../shared/swarm-capacity.ts";
import { SWARM_DOORBELL_LIMITS as limits } from "../../shared/swarm-routing.ts";
import { MAX_SWARM_PARENT_ALERTS, type SwarmRuntimePrivateState } from "../../shared/swarm-runtime-state.ts";
import { stageSwarmParentAlert, SwarmDoorbell } from "../swarm-doorbell.ts";
import { SwarmStore } from "../swarm-store.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-v0211-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = "local";
  const rootId = "root";
  let now = Date.now();
  const options = { directory: join(directory, "state"), now: () => now };
  let store = new SwarmStore(options);
  const start = await store.getOrCreateRun(server, rootId, "settings");
  assert.ok(start.ok);
  const { serverId, runId, generation, rootCommanderId } = start.state.board;
  const scope = { serverId, runId, generation, rootCommanderId };
  const actor = { ...scope, agentId: rootId, roleId: "commander", bound: true };
  const commander = { ...actor, roleKind: "commander" as const, status: "idle" as const, parentAgentId: null };
  const plan = registerSwarmTasks(start.state.board, {
    actor, operationId: "plan", nowMs: now,
    tasks: [{ taskId: "api", roleId: "backend", title: "private-title", goal: "private-goal" }],
  });
  assert.ok(plan.ok);
  const ticket = SwarmReservationSchema.parse({
    runId, generation, rootCommanderId, dispatchId: "dispatch", taskId: "api", taskAttempt: 1,
    roleId: "backend", workspaceId: "main", parentAgentId: rootId, boundAgentId: "worker",
    createdAtMs: now, updatedAtMs: now, expiresAtMs: now + 1000, status: "bound", deliveryOwner: "doorbell",
    targetProvider: "codex", depth: 1, isReuse: false,
  });
  const state = () => store.getState(server, rootId)!;
  const patch: SwarmRuntimePrivateState = {};
  const source = { ...state(), board: plan.board, reservations: [ticket] };
  const alert = stageSwarmParentAlert(source, patch, { ticket, kind: "agent_exited_unsubmitted" }, now);
  assert.ok(alert);
  const release = releaseSwarmReservation(source.reservations, { dispatchId: ticket.dispatchId, reason: "ended", nowMs: now });
  const saved = await store.saveState(state(), { ...patch, board: plan.board, reservations: release.ledger });
  assert.ok(saved.ok);
  const queue: { id: string }[] = [];
  const attempts: boolean[] = [];
  const sends: { id: string; text: string; source: string; target: string }[] = [];
  let uncertain = true;
  let peerWakeEnabled = false;
  function doorbell() {
    return new SwarmDoorbell({
      now: options.now,
      withRootLock: (id, work) => store.withRootLock(server, id, work),
      readRootState: () => ({ ...state(), members: [commander], swarmActive: true, peerWakeEnabled }),
      commitRootPatch: (_, changes) => store.saveState(state(), changes),
      async inspectAgentState() {
        assert.equal(store.isRootLockHeld(), false);
        return { status: "idle", queue: { held: false, items: queue } };
      },
      async sendAgentMessage(target, text, { messageId: id, sourceAgentId: source }) {
        assert.equal(store.isRootLockHeld(), false);
        attempts.push(state().parentAlerts?.find(item => item.messageId === id)?.sendAttempted === true);
        assert.partialDeepStrictEqual(state().parentAlerts?.find(item => item.messageId === id), {
          status: "frozen", messageId: id, frozenText: text, frozenSourceAgentId: source, frozenRecipientId: target,
        });
        sends.push({ id, text, source, target });
        if (uncertain) throw new Error("private-marker");
      },
    });
  }
  let bell = doorbell();
  t.after(() => bell.dispose());
  await bell.flush(rootId, rootId);
  assert.equal(state().parentAlerts?.[0].status, "outcome_unknown");
  assert.equal(sends.length, 1);
  bell.dispose();
  uncertain = false;
  store = new SwarmStore(options);
  const loaded = await store.ensureLoaded(server, rootId);
  assert.ok(loaded && !loaded.corrupted);
  assert.ok((await store.markReconciled(server, rootId, loaded)).ok);
  assert.equal(loaded.reservations[0].status, "released");
  assert.equal(JSON.stringify([loaded.parentAlerts, loaded.journal, sends]).includes("private-"), false);
  bell = doorbell();
  return { state, store, queue, sends, attempts, alert, ticket, bell, enablePeerWake: () => { peerWakeEnabled = true; },
    flush: async (ms = 0) => {
    now += ms;
    await bell.flush(rootId, rootId);
  } };
}

test("cold queue evidence settles the released worker's frozen alert before any retry", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.attempts, [true]);
  assert.equal(f.state().parentAlerts![0].sendAttempted, true);
  f.queue.push({ id: f.alert.messageId });
  await f.flush();
  assert.equal(f.state().parentAlerts?.[0].status, "settled");
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().wakeAttempts?.length, 1);
  assert.equal(stageSwarmParentAlert(f.state(), {}, { ticket: f.ticket, kind: f.alert.kind }, Date.now()), undefined);
});

test("v0.21.1 restores a read-covered frozen count together with later additions exactly once", async t => {
  const f = await fixture(t);
  const frozen = f.state().parentAlerts![0];
  const parentAlerts = [{ ...frozen, status: "settled" as const, frozenOverflowCount: 3, overflowCount: 2,
    peerWakeRequired: true, frozenText: frozen.frozenText + " PARENT_ALERT_OVERFLOW +3" }];
  assert.ok((await f.store.saveState(f.state(), { parentAlerts })).ok);
  assert.deepEqual(await f.bell.recoverParentOverflows("root"), new Set(["root"]));
  const next = f.state().parentAlerts![0];
  assert.notEqual(next.messageId, frozen.messageId);
  assert.equal(next.frozenOverflowCount, undefined);
  assert.equal(next.overflowCount, 5);
  await f.flush(limits.minRecipientIntervalMs);
  assert.equal(f.sends.length, 1);
  f.enablePeerWake();
  await f.flush();
  assert.equal(f.sends[1].id, next.messageId);
  assert.match(f.sends[1].text, /PARENT_ALERT_OVERFLOW \+5/);
  assert.equal(f.state().parentAlerts![0].frozenOverflowCount, undefined);
  assert.deepEqual(await f.bell.recoverParentOverflows("root"), new Set());
  assert.equal(f.sends.length, 2);
});

test("an unrelated receipt cannot settle an alert and a cold retry preserves both identities, ID and body", async t => {
  const f = await fixture(t);
  f.queue.push({ id: "other" });
  await f.flush();
  assert.equal(f.state().parentAlerts?.[0].status, "outcome_unknown");
  f.queue.length = 0;
  await f.flush(limits.minRecipientIntervalMs);
  assert.equal(f.state().parentAlerts?.[0].status, "settled");
  assert.equal(f.sends.length, 2);
  assert.deepEqual(f.sends[1], f.sends[0]);
  assert.deepEqual([f.sends[0].source, f.sends[0].target], ["worker", "root"]);
});

test("a superseding binding fences an unconfirmed alert after restart", async t => {
  const f = await fixture(t);
  const next = { ...f.ticket, dispatchId: "next", boundAgentId: "other" };
  assert.ok((await f.store.saveState(f.state(), { reservations: [...f.state().reservations, next] })).ok);
  await f.flush(limits.minRecipientIntervalMs);
  assert.equal(f.state().parentAlerts?.[0].status, "suppressed");
  assert.equal(f.sends.length, 1);
});

async function pluginFixture(t: TestContext) {
  type Open = PluginHookRequests["agent.open.before"];
  type Hook = (payload: object, context: { paseo: HostPaseoApi; signal: AbortSignal }) => unknown;
  const cwd = await mkdtemp(join(tmpdir(), "swarm-entry-"));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = parseTeamSettings({
    ...DEFAULT_TEAM_SETTINGS, autoArchiveStaleSubagents: false,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", additionalModels: [], features: {},
    })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { durationHours: null, peerWake: true }),
  });
  const hooks = new Map<string, Hook>();
  const plugin = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values: settings }),
      subscribe: () => () => {},
    }),
    addHook(name: string, hook: Hook) { hooks.set(name, hook); return () => hooks.delete(name); },
    handle() {},
  } as unknown as PluginServerContext;
  const previous = process.env.PASEO_HOME;
  let dispose: ReturnType<typeof contribute>;
  process.env.PASEO_HOME = cwd;
  try {
    dispose = contribute(plugin);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
  t.after(async () => {
    await dispose();
    await rm(cwd, { force: true, recursive: true });
  });
  const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
  const agent = (id: string, parentAgentId: string | null, labels: Record<string, string> = {}) => ({
    ...commanderSnapshot(id, cwd, "main"), parentAgentId, status: "idle" as const, title: id,
    model: "main", availableModes: modes, currentModeId: "plan", options: { auto_accept: false },
    labels: parentAgentId ? { ...labels, [PARENT_AGENT_ID_LABEL]: parentAgentId } : labels,
    metadata: {} as Open["metadata"],
  });
  const outer = agent("outer", null);
  const root = agent("fa49d658", outer.id, { [LABEL_KEYS.kind]: "commander" });
  const rows = new Map([[root.id, root], [outer.id, outer]]);
  const sends: { id: string; text: string; options: { sourceAgentId: string; sourceAgentServerId: string } }[] = [];
  const turnId = "proxy-timeout";
  const raw = "⚠ request failed (code 503): " + JSON.stringify({
    error: "acp-proxy failure: connect-timeout upstream.invalid (circuit open, next probe +27s)",
    detail: "Error: upstream circuit open: upstream.invalid: 3 consecutive pre-response failures " +
      "(kind=connect-timeout code=UND_ERR_CONNECT_TIMEOUT message=fetch failed) PRIVATE_DIAGNOSTIC",
  });
  const catalog = { generatedAt: new Date().toISOString(), cwd, entries: [{
    provider: "codex", status: "ready", label: "Codex", enabled: true, modes, defaultModeId: "plan",
    models: [{ id: "main", provider: "codex", label: "Main", isDefault: true }],
  }] };
  function ref(id: string) {
    return {
      address: { serverId: "local", agentId: id },
      refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
      queue: { list: async () => ({ held: false, items: [] }) },
      setMetadata: async (patch: object) => Object.assign(rows.get(id)!.metadata, patch),
      timeline: { refetch: async () => ({ agentId: id, projection: "projected", entries: [
        { turnId, timestamp: new Date().toISOString(), item: { type: "assistant_message", text: raw } },
        { turnId, item: { type: "turn_completed" } },
      ] }) },
      send: async (text: string, options: typeof sends[number]["options"]) => { sends.push({ id, text, options }); },
    };
  }
  const paseo = {
    agents: { ref, list: async () => ({ entries: Array.from(rows.values(), agent => ({ agent })), pageInfo: { nextCursor: null } }) },
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    workspaces: { ref: (id: string) => ({
      refresh: async () => ({ id, workspaceDirectory: cwd, projectId: "project", workspaceKind: "directory", branch: "main" }),
    }) },
    providers: { snapshot: async () => catalog, waitForReady: async () => catalog,
      listControls: async () => ({ provider: "codex", controls: [], options: root.options }) },
  } as unknown as HostPaseoApi;
  const context = { paseo, signal: new AbortController().signal };
  const hook = async (name: string, payload: object) => hooks.get(name)!(payload, context);
  async function open(row: typeof root) {
    const { id, workspaceId, provider, title, background, labels, metadata } = row;
    const request: Open = { agentId: id, workspaceId, provider, cwd, reason: "create", purpose: "interactive",
      title, background, labels, metadata, tools: [], env: {}, mcpServers: {}, capabilities };
    const opened = await hook("agent.open.before", { request }) as Open;
    return async (name: string, input: object) => {
      const tool = opened.tools.find(item => item.name === name);
      assert.ok(tool, name);
      const result = await tool.execute(input, { ...context, agent: row, notifications });
      assert.equal(result.isError, undefined, result.text ?? "");
      return result.structuredContent;
    };
  }
  const commander = await open(root);
  const { dispatches } = await commander("team_swarm_plan", {
    operationId: "plan", autoDispatch: false,
    tasks: [{ taskId: "api", roleId: "backend", title: "API", goal: "Review API" }],
  }) as { dispatches: SwarmDispatch[] };
  const worker = agent("4c028d5e", root.id, dispatches[0].createAgentParams.labels);
  const call = await open(worker);
  rows.set(worker.id, worker);
  await hook("agent.create.after", { agent: worker });
  const read = await call("team_swarm_board", { action: "read", taskId: "api" }) as { revision: number };
  await call("team_swarm_board", { action: "claim", taskId: "api", expectedVersion: read.revision, operationId: "claim" });
  return { hook, commander, worker, root, sends, turnId };
}

test("index.server replays the 4c028d5e completed proxy failure to nested Commander fa49d658", async t => {
  const { hook, commander, worker, root, sends, turnId } = await pluginFixture(t);
  await hook("agent.turn.before", { agent: worker, turnId });
  await hook("agent.turn.after", { agent: worker, turnId, outcome: { kind: "completed" } });
  const deadline = performance.now() + 5000;
  while (!sends.length && performance.now() < deadline) await delay(15);
  assert.deepEqual(sends.map(send => send.id), [root.id]);
  assert.partialDeepStrictEqual(sends[0].options, {
    sourceAgentId: worker.id, sourceAgentServerId: "local", activeTurnBehavior: "queue",
  });
  assert.match(sends[0].text, /TURN_ERROR_OUTPUT UPSTREAM_TIMEOUT/);
  const events = await commander("team_swarm_board", { action: "events", afterSeq: 0 });
  assert.doesNotMatch(JSON.stringify([sends, events]), /PRIVATE_DIAGNOSTIC|upstream\.invalid|request failed/i);
});

for (const result of ["completed", "failed"]) {
  test("index.server keeps the anonymous settlement window open across two evictions and " + result, async t => {
    const before = t.mock.method(SwarmRuntimeService.prototype, "onAgentTurnBefore");
    const after = t.mock.method(SwarmRuntimeService.prototype, "onAgentTurnAfter");
    const { hook, worker, root } = await pluginFixture(t);
    const payload = { agent: worker, turnId: null };
    const start = async () => {
      await hook("agent.turn.before", payload);
      await before.mock.calls.at(-1)!.result;
    };
    await start();
    const runtime = before.mock.calls[0].this as SwarmRuntimeService;
    const bell = runtime["bells"].get("local")!;
    for (let i = 0; i < 2; i++) {
      await bell.recheckBusy(root.id, bell.busyDeadline(root.id)!);
      await start();
    }
    assert.equal(runtime["evictedAnonymousTurns"].get(worker.id), 2);
    for (const kind of ["canceled", "canceled", result]) {
      await hook("agent.turn.after", { ...payload, outcome: { kind } });
    }
    await Promise.all(after.mock.calls.map(call => call.result));
    await runtime.flush();
    const state = runtime.getRootRunSnapshot("local", root.id)!;
    assert.ok(Object.values(state.deliveryState!).some(cursor => cursor.pausedReason === "turn_failed"));
    assert.deepEqual(state.parentAlerts?.map(alert => alert.kind),
      ["turn_canceled", result === "completed" ? "turn_error_output" : "turn_failed"]);
    assert.equal(runtime["turns"].has(worker.id), false);
    assert.equal(runtime["evictedAnonymousTurns"].has(worker.id), false);
  });
}

test("v0.21.1 store refuses completion until a released worker's parent receipt settles", async t => {
  const f = await fixture(t);
  const { serverId, rootCommanderId } = f.state();
  assert.ok((await f.store.markDraining(serverId, rootCommanderId)).ok);
  assert.deepEqual(await f.store.completeRun(serverId, rootCommanderId), { ok: false, code: "INVALID_TRANSITION" });
  const parentAlerts = f.state().parentAlerts!.map(alert => ({ ...alert, status: "settled" as const }));
  assert.ok((await f.store.saveState(f.state(), { parentAlerts })).ok);
  assert.ok((await f.store.completeRun(serverId, rootCommanderId)).ok);
});

for (const frozen of [true, false]) {
  test("v0.21.1 capacity never assigns a different Lead's overflow to a full outbox, frozen=" + frozen, async t => {
    const f = await fixture(t);
    const now = f.state().updatedAtMs;
    const records = Array.from({ length: MAX_SWARM_PARENT_ALERTS }, (_, index) => ({
      ...f.alert, digest: index.toString(16).padStart(64, "0"), messageId: "existing-" + index,
      recipientId: "other-lead", ...(frozen || index > 1 ? {
        status: "frozen" as const, frozenRecipientId: "other-lead", frozenSourceAgentId: f.alert.sourceAgentId,
      } : {}),
    }));
    const patch: SwarmRuntimePrivateState = { parentAlerts: records };
    const stage = (progressEpoch: number) => stageSwarmParentAlert(f.state(), patch, {
      ticket: { ...f.ticket, parentAgentId: "new-lead" }, kind: "turn_failed", progressEpoch,
    }, now + progressEpoch);
    stage(1);
    assert.equal(stage(1), undefined);
    assert.equal(patch.parentAlerts!.length, MAX_SWARM_PARENT_ALERTS);
    if (frozen) {
      stage(2);
      assert.deepEqual(patch.parentAlertOverflows, [{ recipientId: "new-lead", peerWakeRequired: false, count: 2, updatedAtMs: now + 2 }]);
      assert.deepEqual(patch.parentAlerts, records);
    } else {
      assert.equal(patch.parentAlerts!.find(alert => alert.recipientId === "new-lead")?.kind, "turn_failed");
      assert.equal(patch.parentAlerts!.find(alert => alert.recipientId === "other-lead")?.overflowCount, 1);
      assert.ok(patch.parentAlertDedupKeys!.includes(records[1].digest));
    }
    assert.ok((await f.store.saveState(f.state(), patch)).ok);
    const events = f.state().journal!.events.filter(event => event.summary === "PARENT_ALERT_OVERFLOW");
    assert.deepEqual(events.map(event => [event.targetAgentId, event.count]), [["root", frozen ? 2 : 1]]);
    if (frozen) {
      const { serverId, rootCommanderId } = f.state();
      assert.ok((await f.store.saveState(f.state(), { parentAlerts: [] })).ok);
      assert.ok((await f.store.markDraining(serverId, rootCommanderId)).ok);
      assert.deepEqual(await f.store.completeRun(serverId, rootCommanderId), { ok: false, code: "INVALID_TRANSITION" });
    }
  });
}

async function fullOverflowTable(t: TestContext, firstCount = 5) {
  const f = await fixture(t);
  const now = f.state().updatedAtMs;
  const parentAlerts = Array.from({ length: MAX_SWARM_PARENT_ALERTS }, (_, index) => ({
    ...f.alert, digest: index.toString(16).padStart(64, "0"), messageId: "old-" + index,
    recipientId: "other", status: "frozen" as const, frozenRecipientId: "other", frozenSourceAgentId: "worker",
  }));
  const rows = Array.from({ length: MAX_SWARM_PARENT_ALERTS }, (_, index) => ({
    recipientId: "lead-" + index, peerWakeRequired: false, count: index === 0 ? firstCount : 1, updatedAtMs: now + index,
  }));
  assert.ok((await f.store.saveState(f.state(), { parentAlerts, parentAlertOverflows: rows })).ok);
  const add = async (recipientId: string, progressEpoch: number, patch: SwarmRuntimePrivateState) => {
    stageSwarmParentAlert(f.state(), patch, { ticket: f.ticket, kind: "turn_failed", recipientId, progressEpoch }, now);
    assert.ok((await f.store.saveState(f.state(), patch)).ok);
    assert.ok(!Object.hasOwn(f.state(), "parentAlertOverflowAdded"));
    assert.equal(f.state().parentAlertOverflows!.length, MAX_SWARM_PARENT_ALERTS);
  };
  return { ...f, rows, add };
}

test("v0.21.1 restoreState after a 256-bucket fold never counts the old Lead twice", async t => {
  const f = await fullOverflowTable(t, 2);
  const before = f.state();
  await f.add("new-lead", 1, {});
  assert.equal(f.state().parentAlertOverflows!.find(row => row.recipientId === "root")?.count, 3);
  const events = () => f.state().journal!.events.filter(event => event.summary === "PARENT_ALERT_OVERFLOW")
    .map(event => event.count);
  const counts = events();
  assert.deepEqual(counts, [MAX_SWARM_PARENT_ALERTS + 1, 1]);
  const restored = await f.store.restoreState(f.state(), before);
  assert.ok(restored.ok);
  assert.deepEqual(restored.state.parentAlertOverflows, before.parentAlertOverflows);
  assert.deepEqual(events(), counts);
  assert.equal(restored.state.journal!.events.at(-1)?.kind, "binding_reverted");
});

test("v0.21.1 full table transfers and same-bucket consumption record only fresh ingress", async t => {
  const f = await fullOverflowTable(t);
  const { add, rows } = f;
  await add("new-lead", 1, {});
  const rootCount = () => f.state().parentAlertOverflows!.find(row => row.recipientId === "root")?.count;
  assert.equal(rootCount(), 6);
  await add("root", 2, { parentAlertOverflows: rows.slice(1) });
  assert.equal(rootCount(), 1);
  assert.deepEqual(f.state().journal!.events.filter(event => event.summary === "PARENT_ALERT_OVERFLOW")
    .map(event => event.count), [MAX_SWARM_PARENT_ALERTS + 4, 1, 1]);
});

test("v0.21.1 saturated Lead and Root outboxes never merge gated and exempt alerts", async t => {
  const f = await fixture(t);
  const now = f.state().updatedAtMs;
  const records = Array.from({ length: MAX_SWARM_PARENT_ALERTS }, (_, index) => ({
    ...f.alert, digest: index.toString(16).padStart(64, "0"), messageId: "existing-" + index,
    recipientId: index ? "lead" : "root", peerWakeRequired: index % 2 === 0,
    ...(index > 2 && { status: "frozen" as const, frozenRecipientId: "lead", frozenSourceAgentId: "worker" }),
  }));
  const patch: SwarmRuntimePrivateState = { parentAlerts: records };
  const stage = (recipientId: string, peerWakeRequired: boolean, progressEpoch: number) =>
    stageSwarmParentAlert(f.state(), patch, {
      ticket: { ...f.ticket, parentAgentId: recipientId }, kind: "turn_failed", progressEpoch, peerWakeRequired,
    }, now);
  stage("lead", true, 1);
  stage("lead", false, 2);
  stage("another", true, 3);
  stage("another", false, 4);
  assert.deepEqual(patch.parentAlerts!.slice(0, 3).map(a => [a.peerWakeRequired, a.overflowCount]),
    [[true, 1], [false, 1], [true, 1]]);
  assert.deepEqual(patch.parentAlertOverflows, [{ recipientId: "another", peerWakeRequired: false, count: 1, updatedAtMs: now }]);
  assert.ok((await f.store.saveState(f.state(), patch)).ok);
});

test("v0.21.1 a cold legacy overflow and an exempt sibling refill to Root under distinct wake policies", async t => {
  const f = await fixture(t);
  const now = f.state().updatedAtMs;
  const patch: SwarmRuntimePrivateState = {
    parentAlerts: Array.from({ length: MAX_SWARM_PARENT_ALERTS }, (_, index) => ({
      ...f.alert, digest: index.toString(16).padStart(64, "0"), messageId: "other-" + index,
      recipientId: "other", status: "frozen", frozenRecipientId: "other", frozenSourceAgentId: "worker",
    })),
    parentAlertOverflows: [{ recipientId: "retired", count: 1, updatedAtMs: now }],
  };
  for (const peerWakeRequired of [true, false]) {
    stageSwarmParentAlert(f.state(), patch, { ticket: { ...f.ticket, parentAgentId: "retired" },
      kind: "turn_failed", progressEpoch: peerWakeRequired ? 1 : 2, peerWakeRequired }, now);
  }
  assert.deepEqual(patch.parentAlertOverflows?.map(row => [row.peerWakeRequired, row.count]), [[true, 2], [false, 1]]);
  delete patch.parentAlertOverflows![0].peerWakeRequired;
  assert.ok((await f.store.saveState(f.state(), { ...patch, parentAlerts: [] })).ok);
  await f.bell.recoverParentOverflows("root");
  const alerts = f.state().parentAlerts!;
  assert.deepEqual(alerts.map(a => [a.recipientId, a.peerWakeRequired, a.overflowCount]), [["root", true, 2], ["root", false, 1]]);
  await f.flush(limits.minRecipientIntervalMs);
  await f.flush(limits.minRecipientIntervalMs);
  assert.deepEqual(f.sends.slice(1).map(s => s.id), [alerts[1].messageId]);
  f.enablePeerWake();
  await f.flush();
  assert.deepEqual(f.sends.slice(1).map(s => s.id), [alerts[1].messageId, alerts[0].messageId]);
  assert.ok(f.state().parentAlerts!.every(a => a.status === "settled" && !a.frozenOverflowCount));
});

for (const allFrozen of [false, true]) {
  test("v0.21.1 a full parent outbox accounts for each overflow once, all frozen=" + allFrozen, async t => {
    const f = await fixture(t);
    const now = f.state().updatedAtMs;
    const first = f.state().parentAlerts![0];
    const patch: SwarmRuntimePrivateState = {};
    const stage = (progressEpoch: number) => stageSwarmParentAlert(f.state(), patch, {
      ticket: f.ticket, kind: first.kind, progressEpoch,
    }, now);
    for (let epoch = 1; epoch < MAX_SWARM_PARENT_ALERTS; epoch++) assert.ok(stage(epoch));
    patch.parentAlerts = patch.parentAlerts!.map((alert, index) => {
      if (!index || (!allFrozen && index <= 2)) return alert;
      return { ...alert, status: "frozen", frozenRecipientId: alert.recipientId, frozenSourceAgentId: alert.sourceAgentId };
    });
    if (!allFrozen) patch.parentAlerts[1].recipientId = "another-lead";
    const position = allFrozen ? 0 : 2;
    const original = patch.parentAlerts[position];
    assert.equal(stage(901)?.overflowCount, 1);
    assert.equal(stage(901), undefined);
    assert.equal(stage(902)?.overflowCount, 2);
    assert.equal(patch.parentAlerts.length, MAX_SWARM_PARENT_ALERTS);
    assert.deepEqual(patch.parentAlerts[position], { ...original, overflowCount: 2, updatedAtMs: now });
    assert.equal(patch.parentAlertDedupKeys?.length, 2);
    assert.ok((await f.store.saveState(f.state(), patch)).ok);
    const events = () => f.state().journal!.events.filter(event => event.summary === "PARENT_ALERT_OVERFLOW");
    assert.deepEqual(events().map(event => [event.targetAgentId, event.count]), [["root", 2]]);
    f.queue.push({ id: first.messageId });
    await f.flush();
    const next = f.state().parentAlerts![position];
    assert.equal(next.status, "pending");
    assert.equal(next.overflowCount, 2);
    assert.equal(next.messageId === original.messageId, !allFrozen);
    assert.deepEqual(events().map(event => event.count), [2]);
    f.queue.length = 0;
    await f.flush(limits.minRecipientIntervalMs);
    assert.equal(f.sends[1]?.id, next.messageId);
    assert.match(f.sends[1].text, /PARENT_ALERT_OVERFLOW \+2/);
    assert.equal(f.state().parentAlerts?.[position].status, "settled");
    assert.equal(stageSwarmParentAlert(f.state(), {}, { ticket: f.ticket, kind: first.kind, progressEpoch: 901 }, now), undefined);
  });
}
