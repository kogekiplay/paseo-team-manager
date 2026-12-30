import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { swarmDeliveryKey } from "../../shared/swarm-runtime-state.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SwarmRuntimeService, type SwarmCaller } from "../swarm-runtime.ts";
import { agentMessageItem, capabilities } from "./test-helpers.ts";

type Entry = { turnId?: string; timestamp?: string; item: { type: string; name?: string; text?: string } };
const plugin = { item: { type: "plugin" } };
const user: Entry["item"] = { type: "user_message" };
const peer = agentMessageItem("peer-message", "peer");
const schedule = { type: "tool_call", name: "scheduled_task" };
const done = { type: "assistant_message", text: "Done" };
const error = { type: "assistant_message", text: "API Error: 503 Service Unavailable" };

async function fixture(t: TestContext, target: "root" | "worker" | "resident", getOpenSeq?: () => number) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-turn-recovery-"));
  const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
  const root = { id: "root", status: "idle", workspaceId: "ws", cwd: directory, provider: "codex",
    model: "main", availableModes: modes, currentModeId: "plan", options: { auto_accept: false } };
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "main",
      modeId: "", thinkingOptionId: "", features: {}, additionalModels: [] })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { durationHours: null, concurrencyMode: "target", targetConcurrency: 2 }),
  };
  if (target === "resident") settings.swarmMode.poolEnabled = true;
  else {
    delete settings.swarmMode.autoDispatch;
    delete settings.swarmMode.peerWake;
  }
  const createRuntime = () => new SwarmRuntimeService({
    directory, homeDir: directory, getSettings: () => settings, isReady: () => true, getOpenSeq,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: "catalog", providers: [{ provider: "codex", label: "Codex", enabled: true,
        status: "ready", defaultModeId: "plan", modes, controls: [],
        models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }] }],
    }) },
  });
  let runtime = createRuntime();
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
  const rows: (typeof root & SwarmCaller)[] = [root];
  const session: { lastUserMessageAt?: string | null; lastSettledTurnId?: string | null;
    activeTurn?: { turnId: string; startedAt: string } | null; status?: string } = {};
  const snapshot = (row: typeof rows[number]) => {
    const monitored = target === "root" ? root : rows[1];
    return row === monitored ? { ...row, ...session } : row;
  };
  const workspace = { id: root.workspaceId, workspaceDirectory: directory, workspaceKind: "directory",
    projectId: "project", parentWorkspaceId: "", branch: "main", metadata: {} };
  const timeline = { entries: [] as Entry[], unavailable: false, reads: 0, afterReads: 0, epoch: "one",
    onRefresh: undefined as (() => void | Promise<void>) | undefined,
    firstRead: undefined as Promise<void> | undefined, onRead: undefined as (() => void) | undefined };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    ...(target === "resident" && {
      providers: {
        waitForReady: async () => ({ entries: [{ provider: "codex", status: "ready", modes, models: [{ id: root.model }] }] }),
        listControls: async () => ({ provider: "codex", options: root.options, controls: [] }),
      },
      workspaces: {
        list: async () => ({ entries: [workspace], pageInfo: { nextCursor: null } }),
        ref: () => ({ refresh: async () => workspace, agents: { async create(input: Create) {
          const { workspaceId, provider, model, cwd } = root;
          const parentAgentId = root.id;
          const { metadata, labels } = input;
          await runtime.authorizeCreateBefore(paseo, { workspaceId, metadata, parentAgentId, config: {
            provider, model, cwd, modeId: input.config?.modeId, providerOptions: input.config?.options,
          } });
          const agentId = input.agentId!;
          const auth = await runtime.authorizeOpenBefore(paseo, {
            agentId, parentAgentId, workspaceId, provider, cwd, labels, metadata, capabilities,
            purpose: "interactive", reason: "create", background: false,
          }, { root, parent: root, maxDepth: 2 });
          assert.ok(auth.authorized && await auth.recordTools?.());
          rows.push({ ...root, id: agentId, labels, metadata, parentAgentId, status: "running" });
          return paseo.agents.ref(agentId);
        } } }),
      },
    }),
    agents: {
      list: async () => ({ entries: rows.map(agent => ({ agent: snapshot(agent) })), pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({
        address: { serverId: "local", agentId: id }, refresh: async () => {
          if (timeline.onRefresh) await timeline.onRefresh();
          const row = rows.find(agent => agent.id === id);
          return row ? { agent: snapshot(row) } : null;
        },
        queue: { list: async () => ({ held: false, items: [] }) }, send: async () => {},
        timeline: { async refetch({ limit, cursor, direction }: { limit: number; cursor?: { seq: number }; direction: string }) {
          timeline.reads++;
          timeline.onRead?.();
          if (timeline.reads === 1 && timeline.firstRead) await timeline.firstRead;
          if (timeline.unavailable) throw new Error("offline");
          const { entries, epoch } = timeline;
          const count = Math.min(200, limit);
          const after = direction === "after";
          if (after) timeline.afterReads++;
          const end = after ? Math.min(entries.length, cursor!.seq + count) : cursor ? cursor.seq - 1 : entries.length;
          const start = after ? cursor!.seq : Math.max(0, end - count);
          return { agentId: id, projection: "projected", epoch, startCursor: { epoch, seq: start + 1 }, endCursor: { epoch, seq: end },
            entries: entries.slice(start, end).map((entry, i) => ({ ...entry, seqStart: start + i + 1, seqEnd: start + i + 1 })),
            hasOlder: start > 0, hasNewer: end < entries.length };
        } },
      }),
    },
  } as unknown as HostPaseoApi;
  const state = () => runtime.getRootRunSnapshot("local", root.id)!;
  const task = { taskId: "api", roleId: "backend", title: "API", goal: "Check API" };
  if (target === "resident") {
    const plan = await runtime.planDispatch(paseo, root, {
      operationId: "plan", tasks: [task, { ...task, taskId: "next" }], pool: [{ roleId: "backend", count: 1 }],
    });
    assert.ok(plan.ok && rows[1], JSON.stringify(plan));
    const claim = await runtime.executeBoardAction(paseo, rows[1], { action: "claim_next", operationId: "pull",
      expectedVersion: state().workerPool!.workers[0].workerVersion });
    assert.ok(claim.ok && state().board.claims?.[0], JSON.stringify(claim));
  } else {
    const plan = await runtime.planDispatch(paseo, root, { operationId: "plan", tasks: [task] });
    assert.ok(plan.ok, JSON.stringify(plan));
    const { labels } = plan.dispatches[0].createAgentParams;
    const { metadata } = await runtime.authorizeCreateBefore(paseo, {
      config: { provider: root.provider, cwd: directory }, metadata: { ...labels }, parentAgentId: root.id,
      workspaceId: root.workspaceId,
    });
    rows.push({ ...root, id: "worker", labels, metadata, parentAgentId: root.id });
    const claim = await runtime.executeBoardAction(paseo, rows[1], {
      action: "claim", taskId: "api", expectedVersion: 1, operationId: "claim",
    });
    assert.ok(claim.ok, JSON.stringify(claim));
  }
  const worker = rows[1];
  const agent = target === "root" ? root : worker;
  const { runId, generation } = state().board;
  const seat = state().board.claims?.[0];
  const key = target === "root" ? swarmDeliveryKey({ runId, generation, rootCommanderId: root.id })
    : swarmDeliveryKey({ runId, generation, agentId: worker.id, dispatchId: seat?.claimId ?? state().reservations[0].dispatchId,
      attempt: seat?.workerEpoch ?? 1 });
  const cursor = () => state().deliveryState?.[key];
  const reason = () => cursor()?.pausedReason;
  const begin = (id: string | null) => runtime.onAgentTurnBefore(paseo, agent, id);
  const end = (id: string | null, outcome: "completed" | "canceled" | "failed" = "completed") =>
    runtime.onAgentTurnAfter(paseo, agent, id, outcome);
  async function pause(outcome: "failed" | "canceled") {
    await begin(outcome);
    await end(outcome, outcome);
    assert.equal(reason(), outcome === "failed" ? "turn_failed" : "user_canceled");
  }
  async function complete(id: string, source: Entry["item"], reply = done, plugins = 2) {
    const timestamp = new Date().toISOString();
    timeline.entries = [{ turnId: id, item: source, timestamp }];
    await begin(id);
    timeline.entries.push({ turnId: id, item: reply, timestamp }, ...Array(plugins).fill(plugin));
    await end(id);
  }
  async function restart() {
    await runtime.dispose();
    runtime = createRuntime();
  }
  async function nextClaim() {
    assert.ok(seat);
    const result = await runtime.executeBoardAction(paseo, agent, { operationId: "finish", action: "update",
      taskId: seat.taskId, claimId: seat.claimId, expectedVersion: seat.version, status: "done", evidence: "done", next: true });
    assert.ok(result.ok && "next" in result && result.next, JSON.stringify(result));
    return result.next;
  }
  async function enableAlerts() {
    const result = await runtime["store"].mutateRoot("local", root.id, state => ({
      reservations: state.reservations.map(ticket => ({ ...ticket, deliveryOwner: "native" as const })),
    }));
    assert.ok(result.ok);
  }
  async function recheckBusy() {
    const bell = runtime["bells"].get("local")!;
    await bell.recheckBusy(root.id, bell.busyDeadline(root.id)!);
  }
  function holdRead() {
    let release!: () => void;
    let started!: () => void;
    timeline.firstRead = new Promise(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    timeline.onRead = started;
    t.after(release);
    return { reading, release };
  }
  return { pause, begin, end, complete, timeline, session, reason, cursor, restart, state, enableAlerts, recheckBusy, nextClaim, holdRead };
}

for (const target of ["root", "resident"] as const) {
  for (const failure of ["error", "timeout", "missing field"]) {
    test(target + " rejects an unconfirmed stop baseline after refresh " + failure, async t => {
      const f = await fixture(t, target);
      const { session, timeline } = f;
      const startedAt = new Date().toISOString();
      session.lastUserMessageAt = new Date(Date.now() - 1000).toISOString();
      session.status = "running";
      session.activeTurn = { turnId: "stop", startedAt };
      await f.begin("stop");
      // The host records the prompt after turn.before populated the directory.
      const promptTime = new Date().toISOString();
      session.lastUserMessageAt = promptTime;
      timeline.entries = [{ turnId: "stop", item: user, timestamp: promptTime }];
      session.activeTurn = null;
      session.lastSettledTurnId = "stop";
      session.status = "idle";
      timeline.onRefresh = () => {
        timeline.onRefresh = undefined;
        if (failure === "error") throw new Error("offline");
        if (failure === "timeout") return new Promise<void>(() => {});
        delete session.lastUserMessageAt;
      };
      await f.end("stop", "canceled");
      assert.equal(timeline.onRefresh, undefined);
      assert.equal(f.reason(), "user_canceled");
      session.lastUserMessageAt = promptTime;
      for (const [turnId, source] of [["automated", peer], ["continue", user]] as const) {
        session.status = "running";
        session.activeTurn = { turnId, startedAt: new Date().toISOString() };
        await f.begin(turnId);
        const timestamp = new Date().toISOString();
        if (source === user) session.lastUserMessageAt = timestamp;
        timeline.entries.push({ turnId, item: source, timestamp }, { turnId, item: done, timestamp });
        session.activeTurn = null;
        session.lastSettledTurnId = turnId;
        session.status = "idle";
        await f.end(turnId);
        assert.equal(f.reason(), source === user ? null : "user_canceled");
      }
    });
  }

  test(target + " uses lastUserMessageAt for a user steer outside both ends of a long peer turn", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = await fixture(t, target);
    const { session, timeline } = f;
    const startedAt = new Date().toISOString();
    session.lastUserMessageAt = target === "resident" ? null : startedAt;
    session.status = "running";
    session.activeTurn = { turnId: "stop", startedAt };
    await f.begin("stop");
    session.lastSettledTurnId = "stop";
    session.activeTurn = null;
    session.status = "idle";
    await f.end("stop", "canceled");
    assert.equal(f.reason(), "user_canceled");
    const reads = timeline.reads;
    for (const turnId of ["peer", "takeover"]) {
      session.status = "running";
      session.activeTurn = { turnId, startedAt };
      timeline.entries = [{ turnId, item: peer }];
      await f.begin(turnId);
      const log = { turnId, item: { type: "reasoning", text: "working" } };
      timeline.entries.push(...Array(300).fill(log));
      if (turnId === "takeover") {
        timeline.entries.push({ turnId, item: user });
        t.mock.timers.tick(1000);
        session.lastUserMessageAt = new Date().toISOString();
      }
      timeline.entries.push(...Array(900).fill(log), { turnId, item: done });
      session.activeTurn = null;
      session.status = "idle";
      session.lastSettledTurnId = turnId;
      await f.end(turnId);
      assert.equal(f.reason(), turnId === "peer" ? "user_canceled" : null);
    }
    assert.equal(timeline.reads - reads, 2, "only the final output of each turn needs a read");
  });
}

test("a stop uses the snapshot before the canceled hook, then falls back to the timeline after reload", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t, "root");
  const { session, timeline } = f;
  session.lastUserMessageAt = new Date().toISOString();
  await f.begin("stop");
  session.lastSettledTurnId = "stop";
  // The cancellation refresh can already see a newer user prompt.
  timeline.onRefresh = () => {
    timeline.onRefresh = undefined;
    t.mock.timers.tick(1000);
    session.lastUserMessageAt = new Date().toISOString();
  };
  await f.end("stop", "canceled");
  timeline.unavailable = true;
  await f.complete("quick", user);
  assert.equal(f.reason(), null);
  timeline.unavailable = false;
  session.lastSettledTurnId = "canceled";
  await f.pause("canceled");
  await f.restart();
  await f.complete("agent", peer);
  assert.equal(f.reason(), "user_canceled");
  t.mock.timers.tick(1000);
  session.lastUserMessageAt = new Date().toISOString();
  await f.complete("human", user);
  assert.equal(f.reason(), null);
});

test("a commander can recover a failed turn even when the plugin reloads mid-reply", async t => {
  const f = await fixture(t, "root");
  await f.pause("failed");
  const turnId = "continue";
  await f.begin(turnId);
  f.timeline.entries = [{ turnId, item: user, timestamp: new Date().toISOString() }];
  await f.restart();
  f.timeline.entries.push({ turnId, item: done, timestamp: new Date().toISOString() }, plugin);
  await f.end(turnId);
  assert.equal(f.reason(), null);
});

for (const target of ["root", "worker", "resident"] as const) {
  for (const outcome of ["failed", "completed"] as const) {
    test(target + " recognizes a user's failed retry across a mid-turn reload, host " + outcome, async t => {
      const f = await fixture(t, target);
      await f.pause("canceled");
      const turnId = "retry";
      f.timeline.entries = [{ turnId, item: user, timestamp: new Date().toISOString() }];
      await f.begin(turnId);
      await f.restart();
      f.timeline.entries.push({ turnId, item: error, timestamp: new Date().toISOString() }, plugin);
      await f.end(turnId, outcome);
      assert.equal(f.reason(), "turn_failed");
      assert.equal(f.cursor()?.lastOutcomeTurnId, turnId);
    });
  }
}

test("a resident's confirmed failure after a mid-turn reload alerts the commander on that claim", async t => {
  const f = await fixture(t, "resident");
  const claim = f.state().board.claims![0];
  const turnId = "interrupted";
  await f.begin(turnId);
  f.timeline.entries = [{ turnId, item: peer, timestamp: new Date().toISOString() }, plugin];
  await f.restart();
  await f.end(turnId, "failed");
  assert.deepEqual(f.state().parentAlerts?.map(a => [a.kind, a.claimId, a.recipientId]),
    [["turn_failed", claim.claimId, "root"]]);
  assert.equal(f.reason(), "turn_failed");
});

test("a cold resident can verify the claim and the user prompt on a 665 KiB turn", async t => {
  const f = await fixture(t, "resident");
  await f.pause("canceled");
  const turnId = "long-retry";
  const timestamp = new Date().toISOString();
  const log = { turnId, timestamp, item: { type: "reasoning", text: "x".repeat(1024) } };
  f.timeline.entries = [{ turnId, timestamp, item: user }, ...Array(15).fill(log)];
  await f.begin(turnId);
  await f.restart();
  f.timeline.entries.push(...Array(650).fill(log), { turnId, item: done, timestamp }, plugin);
  const before = f.timeline.reads;
  await f.end(turnId);
  assert.equal(f.reason(), null);
  assert.ok(f.timeline.reads - before <= 4);
});

test("a late callback cannot transfer a resident's old failure to a newer claim across a reload", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t, "resident");
  const turnId = "old";
  await f.begin(turnId);
  f.timeline.entries = [{ turnId, item: peer, timestamp: new Date().toISOString() }];
  t.mock.timers.tick(100);
  const next = await f.nextClaim();
  await f.restart();
  f.timeline.entries.push({ turnId, item: error, timestamp: new Date().toISOString() });
  await f.end(turnId, "failed");
  assert.equal(f.state().board.claims![0].claimId, next.claimId);
  assert.ok(!f.state().parentAlerts?.length);
  assert.ok(Object.values(f.state().deliveryState ?? {}).every(cursor => !cursor.pausedReason));
});

test("a resident reassigned during a cold timeline read cannot receive the old failure", async t => {
  const f = await fixture(t, "resident");
  const turnId = "old";
  await f.begin(turnId);
  f.timeline.entries = [{ turnId, item: peer, timestamp: new Date().toISOString() }];
  await f.restart();
  const { reading, release } = f.holdRead();
  const finishing = f.end(turnId, "failed");
  await Promise.race([reading, finishing]);
  assert.equal(f.timeline.reads, 1);
  const next = await f.nextClaim();
  release();
  await finishing;
  assert.equal(f.state().board.claims![0].claimId, next.claimId);
  assert.ok(!f.state().parentAlerts?.length);
  assert.ok(Object.values(f.state().deliveryState ?? {}).every(cursor => !cursor.pausedReason));
});

for (const change of ["reopen", "replace", "newer", "unavailable"]) {
  test("cold turn recovery requires fresh evidence, change=" + change, async t => {
    let session = 1;
    const f = await fixture(t, "root", () => session);
    await f.pause("failed");
    const turnId = "old";
    await f.begin(turnId);
    await f.restart();
    f.timeline.entries = [{ turnId, item: user, timestamp: new Date().toISOString() }];
    if (change === "newer") f.timeline.entries.push({ turnId: "new", item: peer }, plugin);
    if (change === "unavailable") f.timeline.unavailable = true;
    if (change === "reopen" || change === "replace") {
      const { reading, release } = f.holdRead();
      const finishing = f.end(turnId);
      await Promise.race([reading, finishing]);
      assert.equal(f.timeline.reads, 1);
      if (change === "reopen") session++;
      else await f.begin("successor");
      release();
      await finishing;
    } else await f.end(turnId);
    assert.equal(f.reason(), "turn_failed");
  });
}

for (const target of ["root", "worker"] as const) {
  test(target + " recovers a long user turn already 16 entries deep at turn start", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    const turnId = "already-started";
    const log = { turnId, item: { type: "reasoning", text: "x".repeat(1024) } };
    f.timeline.entries = [{ turnId, item: user }, ...Array(15).fill(log)];
    await f.begin(turnId);
    f.timeline.entries.push(...Array(650).fill(log), { turnId, item: done }, plugin);
    await f.end(turnId);
    assert.equal(f.reason(), null);
    assert.ok(f.timeline.reads <= 8);
  });

  test(target + " treats a failed turn taken over by the user as a new failure", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    const turnId = "takeover";
    f.timeline.entries = [{ turnId, item: peer }];
    await f.begin(turnId);
    f.timeline.entries.push({ turnId, item: user });
    await f.end(turnId, "failed");
    assert.equal(f.reason(), "turn_failed");
    await f.complete("scheduled", schedule);
    assert.equal(f.reason(), null);
  });

  for (const source of [user, peer, schedule]) {
    test(target + " resumes after a failed turn on clean " + (source.name ?? source.type) + " output", async t => {
      const f = await fixture(t, target);
      await f.pause("failed");
      await f.complete("new", source, done, 12);
      assert.equal(f.reason(), null);
    });
  }

  test(target + " rejects error output even behind an entire page of plugin rows", async t => {
    const f = await fixture(t, target);
    await f.pause("failed");
    await f.complete("bad", user, error, 12);
    assert.equal(f.reason(), "turn_failed");
    if (target === "worker") assert.equal(f.cursor()?.lastOutcomeTurnId, "bad");
    await f.complete("good", peer);
    assert.equal(f.reason(), null);
  });

  test(target + " keeps the pause when a user turn ends with a provider error", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    await f.complete("bad", user, error, 0);
    assert.equal(f.reason(), "turn_failed");
    await f.complete("good", schedule);
    assert.equal(f.reason(), null);
  });

  for (const outcome of ["failed", "completed"] as const) {
    test(target + " preserves cancellation across automatic failure reported as " + outcome, async t => {
      const f = await fixture(t, target);
      if (target === "worker") await f.enableAlerts();
      await f.pause("canceled");
      const turnId = "auto";
      f.timeline.entries = [{ turnId, item: peer }];
      await f.begin(turnId);
      f.timeline.entries.push({ turnId, timestamp: new Date().toISOString(), item: error }, plugin);
      await f.end(turnId, outcome);
      if (target === "worker") {
        const kind = outcome === "failed" ? "turn_failed" : "turn_error_output";
        assert.ok(f.state().parentAlerts?.some(alert => alert.kind === kind));
      }
      assert.equal(f.reason(), "user_canceled");
      await f.complete("scheduled", schedule);
      assert.equal(f.reason(), "user_canceled");
      await f.complete("user", user);
      assert.equal(f.reason(), null);
    });
  }

  test(target + " preserves a persisted cancellation on a failure of unknown origin", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    await f.restart();
    f.timeline.unavailable = true;
    await f.begin("unknown");
    await f.end("unknown", "failed");
    assert.equal(f.reason(), "user_canceled");
    f.timeline.unavailable = false;
    await f.complete("scheduled", schedule);
    assert.equal(f.reason(), "user_canceled");
  });

  test(target + " updates a pause when the user sends a message and fails or cancels", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    await f.begin("user");
    f.timeline.entries = [{ turnId: "user", item: user }];
    await f.end("user", "failed");
    assert.equal(f.reason(), "turn_failed");
    await f.begin("cancel-again");
    await f.end("cancel-again", "canceled");
    assert.equal(f.reason(), "user_canceled");
  });

  test(target + " sees both a late user prompt and the terminal error in the same probe", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    const turnId = "error";
    await f.begin(turnId);
    f.timeline.entries = [{ turnId, item: user }, { turnId, item: error, timestamp: new Date().toISOString() }, plugin];
    await f.end(turnId);
    assert.equal(f.reason(), "turn_failed");
  });

  test(target + " accepts a user taking over an agent-initiated turn", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    const turnId = "takeover";
    f.timeline.entries = [{ turnId, item: peer }];
    await f.begin(turnId);
    f.timeline.entries.push({ turnId, item: user }, { turnId, item: done }, plugin);
    await f.end(turnId);
    assert.equal(f.reason(), null);
  });

  test(target + " recovers a long turn when the prompt appears after turn start", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    const turnId = "late-prompt";
    f.timeline.entries = [{ turnId: "prior", item: done }, plugin];
    await f.begin(turnId);
    const log = { turnId, item: { type: "reasoning", text: "x".repeat(1024) } };
    f.timeline.entries.push({ turnId, item: user }, ...Array(650).fill(log), { turnId, item: done }, plugin);
    await f.end(turnId);
    assert.equal(f.reason(), null);
    assert.equal(f.timeline.afterReads, 1);
    assert.ok(f.timeline.reads <= 8);
  });

  test(target + " can recover a failure on a new anonymous completed turn", async t => {
    const f = await fixture(t, target);
    await f.pause("failed");
    await f.begin(null);
    await f.end(null);
    assert.equal(f.reason(), null);
  });

  test(target + " requires a successful user turn after cancellation", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    await f.complete("agent", peer);
    await f.complete("scheduled", schedule);
    assert.equal(f.reason(), "user_canceled");
    f.timeline.entries = [{ turnId: "interrupted", item: user }];
    await f.begin("interrupted");
    f.timeline.unavailable = true;
    await f.end("interrupted");
    assert.equal(f.reason(), "user_canceled");
    f.timeline.unavailable = false;
    await f.complete("new", user);
    assert.equal(f.reason(), null);
  });

  test(target + " uses host completion only for failed turns when the timeline is unavailable", async t => {
    const f = await fixture(t, target);
    f.timeline.unavailable = true;
    await f.pause("failed");
    await f.end("failed");
    await f.complete("failed", user);
    assert.equal(f.reason(), "turn_failed");
    await f.complete("next", schedule);
    assert.equal(f.reason(), null);
  });

  test(target + " never resumes across a newer turn", async t => {
    for (const outcome of ["failed", "canceled"] as const) {
      const f = await fixture(t, target);
      await f.pause(outcome);
      f.timeline.entries = [{ turnId: "old", item: user }];
      await f.begin("old");
      f.timeline.entries.push({ turnId: "next", item: peer }, plugin);
      await f.end("old");
      assert.equal(f.reason(), outcome === "failed" ? "turn_failed" : "user_canceled");
    }
  });

  test(target + " finds the user prompt before the last page with bounded reads", async t => {
    const f = await fixture(t, target);
    await f.pause("canceled");
    const turnId = "long";
    await f.begin(turnId);
    f.timeline.entries = [{ turnId, item: user }, ...Array(420).fill({ turnId, item: peer }), { turnId, item: done }, plugin];
    await f.end(turnId);
    assert.equal(f.reason(), null);
    assert.ok(f.timeline.reads <= 8);
  });
}

test("an anonymous failure still alerts the parent while a cancellation stays in force", async t => {
  const f = await fixture(t, "worker");
  await f.enableAlerts();
  await f.pause("canceled");
  await f.begin(null);
  await f.end(null, "failed");
  assert.ok(f.state().parentAlerts?.some(alert => alert.kind === "turn_failed"));
  assert.equal(f.reason(), "user_canceled");
  f.timeline.entries = [{ item: user }];
  await f.begin(null);
  await f.end(null);
  assert.equal(f.reason(), "user_canceled");
});

test("upgrading a later anonymous outcome cannot override an earlier user cancellation", async t => {
  const f = await fixture(t, "worker");
  await f.enableAlerts();
  await f.pause("canceled");
  await f.begin(null);
  await f.recheckBusy();
  await f.begin(null);
  await f.end(null, "canceled");
  await f.end(null, "failed");
  assert.ok(f.state().parentAlerts?.some(alert => alert.kind === "turn_failed"));
  assert.equal(f.reason(), "user_canceled");
});

test("the turn start hook returns while its timeline read is pending and retries a failed read once", async t => {
  const f = await fixture(t, "root");
  await f.pause("canceled");
  let fail!: () => void;
  f.timeline.firstRead = new Promise((_, reject) => { fail = () => reject(new Error("offline")); });
  await f.begin("retry");
  assert.equal(f.timeline.reads, 1);
  f.timeline.entries = [{ turnId: "retry", item: user }];
  fail();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.timeline.reads, 2);
  f.timeline.entries.push(...Array(800).fill({ turnId: "retry", item: peer }));
  await f.end("retry");
  assert.equal(f.reason(), null);
});

test("a changed timeline cannot supply a delayed user prompt through the old cursor", async t => {
  const f = await fixture(t, "root");
  await f.pause("canceled");
  const turnId = "changed";
  await f.begin(turnId);
  f.timeline.epoch = "two";
  f.timeline.entries = [{ turnId, item: user }, ...Array(800).fill({ turnId, item: peer })];
  await f.end(turnId);
  assert.equal(f.timeline.afterReads, 0);
  assert.equal(f.reason(), "user_canceled");
});

test("a user cancellation outlasts an unbounded sequence of tool calls with no matching prompt", async t => {
  const f = await fixture(t, "root");
  await f.pause("canceled");
  await f.begin("long");
  f.timeline.entries = Array(10_000).fill({ turnId: "long", item: peer });
  await f.end("long");
  assert.equal(f.reason(), "user_canceled");
  assert.ok(f.timeline.reads <= 8);
});

test("a prompt seen at turn start survives a turn longer than the paging budget", async t => {
  const f = await fixture(t, "root");
  await f.pause("canceled");
  const turnId = "very-long";
  f.timeline.entries = [{ turnId, item: user }];
  await f.begin(turnId);
  f.timeline.entries.push(...Array(2_000).fill({ turnId, item: peer }), { turnId, item: done }, plugin);
  await f.end(turnId);
  assert.equal(f.reason(), null);
  assert.ok(f.timeline.reads <= 8);
});
