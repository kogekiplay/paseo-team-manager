import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_TEAM_SETTINGS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch, MAX_SWARM_SLOT_AUTO_RETRIES } from "../../shared/swarm-mode.ts";
import { computeSwarmWakeRoutes, SWARM_DOORBELL_LIMITS as limits } from "../../shared/swarm-routing.ts";
import { MAX_SWARM_PARENT_ALERTS, swarmDeliveryKey, type SwarmDeliveryState } from "../../shared/swarm-runtime-state.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { stageSwarmParentAlert, type SwarmDoorbellPatch } from "../swarm-doorbell.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmRuntimeServiceOptions } from "../swarm-runtime.ts";
import { SwarmStore } from "../swarm-store.ts";
import { agentMessageItem, capabilities } from "./test-helpers.ts";

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
const serverId = "local";
const workspaceId = "main";
const roleId = "backend";
const taskId = "api";
const rootId = "root";
const rootKey = JSON.stringify([serverId, rootId]);

function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

async function fixture(t: TestContext, mode: "legacy" | "lead" | "pool" | "collaborative" | "dispatch-failure" = "legacy") {
  const poolEnabled = mode !== "legacy" && mode !== "lead";
  const cwd = await mkdtemp(join(tmpdir(), "swarm-paused-"));
  const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
  const root = { id: rootId, cwd, status: "idle", workspaceId, provider: "codex", model: "main",
    availableModes: modes, currentModeId: "plan", options: { auto_accept: false } };
  const rows = new Map<string, typeof root & SwarmCaller>([[rootId, root]]);
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, { durationHours: null, peerWake: true }), poolEnabled },
  };
  let now = Date.now();
  const options: SwarmRuntimeServiceOptions = {
    directory: join(cwd, "state"), homeDir: cwd, now: () => now, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: "catalog", providers: [{ provider: "codex", status: "ready" as const, label: "Codex",
        enabled: true, defaultModeId: "plan", modes, controls: [],
        models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }] }],
    }) },
  };
  let store = new SwarmStore(options);
  let runtime = new SwarmRuntimeService({ ...options, store });
  t.after(async () => {
    await runtime.dispose();
    await rm(cwd, { recursive: true, force: true });
  });
  const state = () => store.getState(serverId, rootId)!;
  const queue = new Map<string, string>();
  const sends: string[] = [];
  const workerWakes: string[] = [];
  const leadAlerts: string[] = [];
  const timeline = new Map<string, { turnId: string; timestamp: string; item: { type: string; name?: string; text?: string } }[]>();
  let projection = "projected";
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
      timeline: { refetch: async () => ({ agentId: id, projection, entries: timeline.get(id) ?? [] }) },
      queue: {
        list: async () => ({ held: false, items: id === rootId ? [...queue.keys()].map(id => ({ id })) : [] }),
        withdraw: async (messageId: string) => ({ withdrawn: queue.delete(messageId) }),
      },
      async send(text: string, { messageId }: { messageId: string }) {
        if (id !== rootId && text.includes("在问你「Which endpoint should I use?」")) workerWakes.push(messageId);
        if (mode === "lead" && id !== rootId && messageId.startsWith("swarm-parent-")) leadAlerts.push(text);
        if (id !== rootId) return;
        if (mode === "dispatch-failure") {
          // The host call runs outside the Root lock. Another event can precede its receipt.
          success(await store.mutateRoot(serverId, rootId, () => ({
            context: { explicitEvents: [{ kind: "pool_changed" }] },
          })));
        }
        sends.push(text);
        queue.set(messageId, text);
      },
    };
  }
  const paseo = {
    hosts: { list: async () => ({ self: { serverId } }) },
    agents: { ref, list: async () => ({ entries: [...rows.values()].map(agent => ({ agent })), pageInfo: { nextCursor: null } }) },
    providers: {
      waitForReady: async () => ({ entries: [{ provider: "codex", status: "ready", modes, models: [{ id: root.model }] }] }),
      listControls: async () => ({ provider: "codex", options: root.options, controls: [] }),
    },
    workspaces: { ref: () => ({
      refresh: async () => ({ id: workspaceId, projectId: "project", workspaceDirectory: cwd, workspaceKind: "directory" }),
      agents: { async create(input: Create) {
        const parent = rows.get(String(input.parent)) ?? root;
        await runtime.authorizeCreateBefore(paseo, {
          workspaceId, metadata: input.metadata, parentAgentId: parent.id, config: {
            cwd, provider: root.provider, model: root.model, modeId: input.config?.modeId, providerOptions: input.config?.options,
          },
        });
        const labels = { ...input.labels, [PARENT_AGENT_ID_LABEL]: parent.id };
        const auth = await runtime.authorizeOpenBefore(paseo, {
          agentId: input.agentId!, workspaceId, provider: root.provider, cwd, labels, metadata: input.metadata!,
          purpose: "interactive", reason: "create", background: false, parentAgentId: parent.id, capabilities,
        }, { root, parent, maxDepth: 2 });
        assert.ok(auth.authorized && await auth.recordTools?.());
        const worker = { ...root, id: input.agentId!, parentAgentId: parent.id, status: "running", labels, metadata: input.metadata };
        rows.set(worker.id, worker);
        if (!poolEnabled) await runtime.onAgentCreated(paseo, worker);
        return ref(worker.id);
      } },
    }) },
  } as unknown as HostPaseoApi;
  const board = async (input: unknown, caller: SwarmCaller = root) =>
    success(await runtime.executeBoardAction(paseo, caller, input));
  success(await runtime.planDispatch(paseo, root, {
    operationId: "plan", tasks: [{ taskId, roleId, title: "Work", goal: "Implement",
      ...(mode === "lead" && { allowLeadSpawn: true }),
      ...(mode === "collaborative" && { claimMode: "collaborative", settlement: "all", maxParticipants: 2 }),
      ...(mode === "dispatch-failure" && { isolation: "worktree" }) }],
    ...(poolEnabled && { pool: [{ roleId, count: 1 }] }),
  }));
  const worker = [...rows.values()][1];
  if (mode !== "dispatch-failure") assert.ok(worker);
  if (!poolEnabled) await board({ action: "claim", taskId, operationId: "take", expectedVersion: 1 }, worker);
  const bell = () => runtime["doorbell"](paseo, serverId);
  const pause = async (agent: SwarmCaller, outcome: "failed" | "canceled", turnId: string) => {
    await bell().markTurnEnded(agent.id, outcome, { rootId, turnId });
  };
  async function setPause(agent: SwarmCaller, pausedReason: SwarmDeliveryState["pausedReason"]) {
    const key = agent === root ? swarmDeliveryKey(state().board) :
      Object.keys(state().deliveryState!).find(key => JSON.parse(key)[2] === agent.id)!;
    success(await store.mutateRoot(serverId, rootId, state => ({
      deliveryState: { ...state.deliveryState, [key]: { ...state.deliveryState![key], pausedReason } },
    })));
  }
  return {
    root, worker, state, board, bell, queue, sends, pause, setPause, leadAlerts, workerWakes,
    setProjection(value: string) { projection = value; },
    async archiveWorker() {
      worker.status = "archived";
      worker.archivedAt = new Date(now).toISOString();
      await runtime.onAgentEnded(paseo, worker, true);
      await board({ action: "read" });
      if (poolEnabled) await runtime["scheduler"](paseo, serverId).flush();
    },
    reassign(operationId: string) {
      return runtime.executeBoardAction(paseo, root, { action: "resolve", resolution: "reassign_task",
        taskId, operationId, expectedVersion: state().board.tasks[0].version });
    },
    async addTask(id: string, parent = root) {
      success(await runtime.planDispatch(paseo, parent, { operationId: "add-" + id,
        tasks: [{ taskId: id, roleId, title: "Follow-up", goal: "Check result" }], ...(poolEnabled && { pool: [] }) }));
      return [...rows.values()].at(-1)!;
    },
    async turn(agent: SwarmCaller, turnId: string, outcome: "failed" | "canceled" | "completed", user = false) {
      const timestamp = new Date(now).toISOString();
      const source = user ? { type: "user_message" } : agentMessageItem(turnId, agent === root ? worker.id : rootId);
      timeline.set(agent.id, [{ turnId, timestamp, item: source }]);
      await runtime.onAgentTurnBefore(paseo, agent, turnId);
      if (outcome === "completed") timeline.get(agent.id)!.push({ turnId, timestamp, item: { type: "assistant_message", text: "Done" } });
      await runtime.onAgentTurnAfter(paseo, agent, turnId, outcome);
    },
    async anonymousFailure(agent: SwarmCaller, started: boolean) {
      if (started) await runtime.onAgentTurnBefore(paseo, agent, null);
      await runtime.onAgentTurnAfter(paseo, agent, null, "failed");
    },
    async fillOutbox() {
      success(await store.mutateRoot(serverId, rootId, state => {
        const patch: SwarmDoorbellPatch = {};
        for (let i = 1; i <= MAX_SWARM_PARENT_ALERTS; i++) {
          stageSwarmParentAlert(state, patch, {
            ticket: state.reservations[0], kind: "turn_lost", progressEpoch: i, peerWakeRequired: false,
          }, now);
        }
        return patch;
      }));
    },
    resume: (agent: SwarmCaller) => setPause(agent, null),
    async take(operationId = "take") {
      const taken = await board({ action: "claim_next", operationId,
        expectedVersion: state().workerPool!.workers[0].workerVersion }, worker);
      assert.ok("claim" in taken && taken.claim);
      return taken.claim;
    },
    async flush(elapsed = 0, recipient = rootId) {
      now += elapsed;
      await bell().flush(rootId, recipient);
    },
    async restart() {
      await runtime.dispose();
      store = new SwarmStore(options);
      runtime = new SwarmRuntimeService({ ...options, store });
      await board({ action: "read" }, worker);
    },
    async stall() {
      now += limits.stallAfterMs;
      await runtime["evaluateStall"](state(), runtime["views"].get(rootKey)!, now);
    },
    async closeWorker() {
      worker.status = "closed";
      await runtime.onAgentEnded(paseo, worker);
    },
  };
}

for (const mode of ["legacy", "pool", "collaborative"] as const) {
  for (const outcome of ["failed", "canceled"] as const) {
    test(mode + " " + outcome + " requires archive then explicit reassignment to requeue", async t => {
      const f = await fixture(t, mode);
      if (mode !== "legacy") await f.take();
      f.worker.status = "idle";
      await f.turn(f.worker, "stop", outcome, true);
      await f.flush();
      assert.match(f.sends[0], outcome === "canceled" ? /请用户亲自.*发消息.*成功.*恢复/ : /请先发消息让它继续/);
      assert.match(f.sends[0], /先归档.*再用 resolve 的 reassign_task/);
      if (mode === "collaborative") assert.match(f.sends[0], /其他认领人/);
      assert.partialDeepStrictEqual(await f.reassign("live"), { ok: false, code: "INVALID_TRANSITION" });
      await f.archiveWorker();
      assert.partialDeepStrictEqual(f.state().board.tasks[0], { status: "claimed", attempt: 1 });
      success(await f.reassign("after-archive"));
      assert.partialDeepStrictEqual(f.state().board.tasks[0], { status: "pending", attempt: 2 });
    });
  }
}

test("a failed automatic turn still gives user-only recovery instructions after cancellation", async t => {
  const f = await fixture(t, "pool");
  await f.take();
  f.worker.status = "idle";
  await f.turn(f.worker, "cancel", "canceled", true);
  await f.flush();
  f.queue.clear();
  await f.turn(f.worker, "automatic", "failed");
  await f.flush(limits.minRecipientIntervalMs);
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1], /这一轮失败了.*请用户亲自.*发消息.*成功.*恢复/);
});

for (const outcome of ["failed", "canceled"] as const) {
  test("a " + outcome + " Root keeps worker failures across restart without replaying callbacks", async t => {
    const f = await fixture(t);
    await f.pause(f.root, outcome, "root-stop");
    f.root.status = outcome === "failed" ? "error" : "idle";
    await f.pause(f.worker, "failed", "first");
    const seq = f.state().journal!.seq;
    await f.pause(f.worker, "failed", "first");
    await f.flush();
    assert.equal(f.state().parentAlerts?.[0].status, "pending");
    assert.equal(f.state().journal!.seq, seq);
    assert.deepEqual(f.sends, []);
    f.root.status = "idle";
    await f.restart();
    assert.equal(f.state().parentAlerts?.[0].status, "pending");
    await f.resume(f.root);
    await f.flush();
    assert.equal(f.sends.length, 1);
    assert.match(f.sends[0], /这一轮失败了/);
  });
}

test("a second failure after resume gets a fresh alert without task progress", async t => {
  const f = await fixture(t);
  await f.pause(f.worker, "failed", "one");
  await f.flush();
  f.queue.clear();
  await f.resume(f.worker);
  await f.pause(f.worker, "failed", "two");
  await f.pause(f.worker, "failed", "two");
  await f.pause(f.worker, "failed", "one");
  assert.equal(f.state().parentAlerts?.length, 2);
  await f.flush(limits.minRecipientIntervalMs - 1);
  assert.equal(f.sends.length, 1);
  await f.flush(1);
  assert.equal(f.sends.length, 2);
  assert.equal(new Set(f.state().parentAlerts!.map(a => a.messageId)).size, 2);
});

test("a filtered event receipt settles only the returned failure across a previous gap", async t => {
  const f = await fixture(t);
  await f.pause(f.root, "failed", "stop");
  await f.pause(f.worker, "failed", "one");
  await f.resume(f.worker);
  await f.pause(f.worker, "failed", "two");
  const [first, second] = f.state().parentAlerts!;
  assert.notEqual(first.throughSeq, second.throughSeq);
  await f.board({ action: "events", kind: "peer_wake", afterSeq: first.throughSeq });
  await f.resume(f.root);
  await f.flush();
  assert.deepEqual([...f.queue.keys()], [first.messageId]);
  assert.equal(f.state().parentAlerts![1].status, "settled");
});

test("only Root sees paused ticket holders and a busy board read preserves the pending turn alert", async t => {
  const f = await fixture(t);
  const turn = { rootId, turnId: "busy" };
  f.bell().markTurnStarted(rootId, turn);
  await f.pause(f.worker, "canceled", "stop");
  assert.ok(!("pausedMembers" in await f.board({ action: "read" }, f.worker)));
  assert.ok(!("pausedMembers" in await f.board({ action: "read", taskId: "other" })));
  assert.partialDeepStrictEqual(await f.board({ action: "read", taskId }), {
    pausedMembers: [{ agentId: f.worker.id, roleId, taskId, attempt: 1, reason: "user_canceled" }],
  });
  await f.board({ action: "read" });
  await f.bell().markTurnEnded(rootId, "completed", turn);
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /这一轮已取消/);
});

test("Root read preserves dispatch failures until the matching event is returned", async t => {
  const f = await fixture(t, "dispatch-failure");
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /派发失败/);
  const seq = f.state().journal!.events.find(event => event.summary === "DISPATCH_FAILED")!.seq;
  await f.board({ action: "read" });
  const previous = await f.board({ action: "events", beforeSeq: seq });
  assert.ok("events" in previous && previous.events.at(-1)?.kind === "pool_changed");
  await f.board({ action: "events", afterSeq: seq });
  assert.equal(f.queue.size, 1);
  await f.board({ action: "events", afterSeq: seq - 1 });
  assert.equal(f.queue.size, 0);
});

test("an idle paused resident has no task and is omitted from task-scoped reads", async t => {
  const f = await fixture(t, "pool");
  await f.pause(f.worker, "failed", "idle-stop");
  assert.partialDeepStrictEqual(await f.board({ action: "read" }), {
    pausedMembers: [{ agentId: f.worker.id, roleId, taskId: null, attempt: null, reason: "turn_failed" }],
  });
  assert.ok(!("pausedMembers" in await f.board({ action: "read", taskId })));
  await f.setPause(f.worker, "closed");
  assert.partialDeepStrictEqual(await f.board({ action: "read" }), {
    pausedMembers: [{ agentId: f.worker.id, roleId, taskId: null, attempt: null, reason: "closed" }],
  });
  await f.setPause(f.worker, "circuit_breaker");
  assert.ok(!("pausedMembers" in await f.board({ action: "read" })));
  await f.resume(f.worker);
  assert.ok(!("pausedMembers" in await f.board({ action: "read" })));
});

test("a paused Root receives the final pool completion after the seat is released", async t => {
  const f = await fixture(t, "pool");
  const claim = await f.take();
  await f.pause(f.root, "failed", "stop");
  await f.board({ action: "update", taskId, claimId: claim.claimId, status: "done",
    evidence: "verified", operationId: "finish", expectedVersion: claim.version }, f.worker);
  assert.equal(f.state().pendingNotifications?.length, 1);
  assert.deepEqual(f.sends, []);
  await f.resume(f.root);
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /已完成/);
});

for (const status of ["idle", "busy", "failed", "canceled"] as const) {
  test("pool TASK_FAILED reaches Root exactly once across replay with Root " + status, async t => {
    const f = await fixture(t, "pool");
    const claim = await f.take();
    const turn = { rootId, turnId: "busy" };
    if (status === "busy") f.bell().markTurnStarted(rootId, turn);
    if (status === "failed" || status === "canceled") await f.pause(f.root, status, "stop");
    const fail = { action: "update", operationId: "fail", taskId, status: "failed",
      claimId: claim.claimId, expectedVersion: claim.version, blocker: "blocked" };
    await f.board(fail, f.worker);
    const replay = await f.board(fail, f.worker);
    assert.ok("replayed" in replay && replay.replayed);
    assert.equal(f.state().criticalAlerts?.filter(alert => alert.kind === "TASK_FAILED").length, 1);
    if (status !== "idle") {
      await f.flush();
      assert.deepEqual(f.sends, []);
      if (status === "busy") await f.bell().markTurnEnded(rootId, "completed", turn);
      else {
        await f.restart();
        await f.resume(f.root);
      }
    }
    await f.flush();
    assert.equal(f.sends.length, 1);
    assert.match(f.sends[0], /任务失败了/);
    f.queue.clear();
    await f.board(fail, f.worker);
    await f.flush(limits.minRecipientIntervalMs);
    assert.equal(f.sends.length, 1);
  });
}

test("the failed pool seat still identifies the sender after it closes during the Root pause", async t => {
  const f = await fixture(t, "pool");
  const claim = await f.take();
  await f.pause(f.root, "failed", "stop");
  await f.board({ action: "update", operationId: "fail", taskId, status: "failed", claimId: claim.claimId,
    expectedVersion: claim.version, blocker: "blocked" }, f.worker);
  await f.closeWorker();
  await f.board({ action: "read" });
  await f.resume(f.root);
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /任务失败了/);
  assert.equal(f.queue.size, 1);
  assert.equal(f.state().criticalAlerts?.length, 0);
});

test("a pool task failure after TURN_FAILED is a separate escalation for the same attempt", async t => {
  const f = await fixture(t, "pool");
  const claim = await f.take();
  await f.pause(f.worker, "failed", "one");
  await f.flush();
  assert.match(f.sends[0], /这一轮失败了/);
  f.queue.clear();
  await f.resume(f.worker);
  await f.board({ action: "update", operationId: "fail", taskId, status: "failed", claimId: claim.claimId,
    expectedVersion: claim.version, blocker: "failed after retry" }, f.worker);
  await f.flush(limits.minRecipientIntervalMs);
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1], /任务失败了/);
});

test("only the final failed collaborative seat can report failure of the whole task", async t => {
  const f = await fixture(t, "collaborative");
  for (let i = 0; i <= MAX_SWARM_SLOT_AUTO_RETRIES; i++) {
    const claim = await f.take("take-" + i);
    const previousBoard = f.state().board;
    await f.board({ action: "update", operationId: "fail-" + i, taskId, status: "failed", claimId: claim.claimId,
      expectedVersion: claim.version, blocker: "blocked" }, f.worker);
    await f.flush();
    if (i < MAX_SWARM_SLOT_AUTO_RETRIES) {
      assert.notEqual(f.state().board.tasks[0].status, "failed");
      assert.deepEqual(f.sends, []);
      continue;
    }
    assert.equal(f.state().board.tasks[0].status, "failed");
    assert.equal(f.sends.length, 1);
    assert.match(f.sends[0], /任务失败了/);
    const current = f.bell()["deps"].currentRootState!(rootId)!;
    const update = { ...current, action: "update" as const, actorAgentId: f.worker.id, taskId };
    for (const stale of [{ taskAttempt: 2 }, { claimId: "other" }, { workerEpoch: claim.workerEpoch + 1 }]) {
      const result = computeSwarmWakeRoutes({ ...update, previousBoard: { ...previousBoard, claims: [{ ...claim, ...stale }] } });
      assert.ok(!result.ok || !result.routes.length);
    }
  }
});

test("a task failure waits for the paused Root", async t => {
  const f = await fixture(t);
  await f.board({ action: "update", taskId, operationId: "start", expectedVersion: 2, status: "in_progress" }, f.worker);
  await f.pause(f.root, "failed", "stop");
  await f.board({ action: "update", taskId, status: "failed", blocker: "blocked",
    operationId: "fail", expectedVersion: 3 }, f.worker);
  assert.equal(f.state().parentAlerts?.[0].status, "pending");
  assert.deepEqual(f.sends, []);
  await f.resume(f.root);
  await f.flush();
  assert.match(f.sends[0], /任务失败了/);
});

test("the last completion waits for Root to resume and retires the superseded failure", async t => {
  const f = await fixture(t);
  await f.board({ action: "update", taskId, operationId: "start", expectedVersion: 2, status: "in_progress" }, f.worker);
  await f.pause(f.root, "canceled", "stop");
  await f.pause(f.worker, "failed", "first");
  await f.resume(f.worker);
  await f.board({ action: "update", taskId, status: "done", evidence: "verified",
    operationId: "finish", expectedVersion: 3 }, f.worker);
  assert.ok(f.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === "completion"));
  await f.restart();
  assert.deepEqual(f.sends, []);
  await f.resume(f.root);
  await f.flush();
  await f.flush(limits.mergeWindowMs);
  assert.equal(f.sends.length, 1);
  assert.doesNotMatch(f.sends[0], /这一轮失败了/);
  assert.match(f.sends[0], /已完成/);
});

test("an unsubmitted exit stays pending for a paused Root", async t => {
  const f = await fixture(t);
  await f.pause(f.root, "failed", "stop");
  await f.closeWorker();
  assert.equal(f.state().parentAlerts?.[0].status, "pending");
  await f.resume(f.root);
  await f.flush();
  assert.match(f.sends[0], /工人已退出，尚未提交结果/);
});

test("dropping the paused worker and completing the run retires the pending alert", async t => {
  const f = await fixture(t);
  await f.pause(f.root, "canceled", "stop");
  await f.pause(f.worker, "failed", "first");
  assert.equal(f.state().parentAlerts?.[0].status, "pending");
  f.worker.status = "closed";
  await f.board({ action: "resolve", resolution: "drop_task", taskId, attempt: 1,
    operationId: "drop", expectedVersion: f.state().board.tasks[0].version });
  await f.board({ action: "complete_run", operationId: "finish", expectedVersion: f.state().board.revision });
  assert.equal(f.state().board.status, "completed");
  assert.deepEqual(f.sends, []);
});

test("NO_SAFE_ACTOR is recorded once until work progresses or an actor recovers", async t => {
  const f = await fixture(t);
  f.worker.status = "idle";
  await f.pause(f.root, "failed", "stop");
  await f.pause(f.worker, "canceled", "cancel");
  const count = () => f.state().journal!.events.filter(event => event.summary === "NO_SAFE_ACTOR").length;
  await f.stall();
  await f.restart();
  await f.stall();
  assert.equal(count(), 1);
  await f.board({ action: "update", taskId, operationId: "start", expectedVersion: 2, status: "in_progress" }, f.worker);
  await f.stall();
  assert.equal(count(), 2);
  await f.resume(f.worker);
  await f.stall();
  assert.equal(f.state().stallState?.reminderCount, 1);
});

for (const receipt of ["filtered event", "contiguous cursor"]) {
  test("a " + receipt + " cannot withdraw overflow bundled with one failure", async t => {
    const f = await fixture(t);
    await f.pause(f.root, "failed", "stop");
    await f.pause(f.worker, "failed", "first");
    await f.fillOutbox();
    const first = f.state().parentAlerts![0];
    assert.equal(first.overflowCount, 1);
    await f.resume(f.root);
    await f.flush();
    assert.match(f.queue.get(first.messageId)!, /另有 1 条告警待处理/);
    if (receipt === "filtered event") {
      const page = await f.board({ action: "events", afterSeq: first.throughSeq! - 1, kind: "peer_wake", limit: 1 });
      assert.ok("events" in page && page.events.length === 1 && page.events[0].summary === "TURN_FAILED");
    } else {
      await f.bell().markAgentRead(rootId, rootId, first.throughSeq!);
    }
    assert.equal(f.state().parentAlerts![0].queuedReceiptPending, true);
    assert.equal(f.queue.has(first.messageId), true);
    await f.bell().withdrawStaleQueuedMessages(rootId);
    assert.equal(f.queue.has(first.messageId), true);
  });
}

test("a Lead receives a fresh alert for each failing Helper turn on the same task attempt", async t => {
  const f = await fixture(t, "lead");
  await f.board({ action: "update", status: "in_progress", operationId: "start", taskId, expectedVersion: 2 }, f.worker);
  const helper = await f.addTask("helper", f.worker);
  await f.board({ action: "claim", taskId: "helper", operationId: "delegate", expectedVersion: 1 }, helper);
  f.worker.status = "idle";
  for (const turn of ["first", "second"]) {
    await f.turn(helper, turn, "failed");
    await f.turn(helper, "resume-" + turn, "completed");
    await f.bell().flush(rootId, f.worker.id);
    await f.flush(limits.minRecipientIntervalMs);
  }
  await f.pause(helper, "failed", "first");
  assert.equal(f.state().parentAlerts?.length, 2);
  assert.equal(f.leadAlerts.length, 2);
  assert.ok(f.leadAlerts.every(text => text.includes("这一轮失败了")));
  assert.equal(f.sends.length, 0);
});

for (const mode of ["lead", "pool"] as const) {
  test(mode + " ignores a replayed anonymous failure after restart but reports a new turn", async t => {
    const f = await fixture(t, mode);
    let sender = f.worker;
    if (mode === "lead") {
      await f.board({ action: "update", status: "in_progress", operationId: "start", taskId, expectedVersion: 2 }, f.worker);
      sender = await f.addTask("helper", f.worker);
      await f.board({ action: "claim", taskId: "helper", operationId: "delegate", expectedVersion: 1 }, sender);
      f.worker.status = "idle";
    } else {
      await f.take();
    }
    sender.status = "idle";
    const failures = () => (mode === "lead" ? f.leadAlerts : f.sends).filter(text => text.includes("这一轮失败了"));
    async function consume() {
      await f.flush(limits.minRecipientIntervalMs);
      if (mode === "lead") await f.bell().flush(rootId, f.worker.id);
      f.queue.clear();
    }
    await f.turn(sender, "stop", "canceled", true);
    await consume();
    const key = Object.keys(f.state().deliveryState!).find(key => JSON.parse(key)[2] === sender.id)!;
    const pause = () => f.state().deliveryState![key].pausedReason;
    await f.anonymousFailure(sender, true);
    await consume();
    assert.equal(failures().length, 1);
    assert.equal(pause(), "user_canceled");

    await f.restart();
    const seq = f.state().journal!.seq;
    await f.anonymousFailure(sender, false);
    assert.equal(f.state().journal!.seq, seq);
    // The Doorbell also receives unscoped stops during queue recovery.
    await f.bell().markTurnEnded(sender.id, "failed", { rootId, turnId: null });
    await consume();
    assert.equal(failures().length, 1);
    assert.equal(pause(), "user_canceled");

    await f.anonymousFailure(sender, true);
    await consume();
    assert.equal(failures().length, 2);
    assert.equal(pause(), "user_canceled");
  });
}

test("a new anonymous turn may fail again while a prior failure pause is active", async t => {
  const f = await fixture(t, "pool");
  await f.take();
  f.worker.status = "idle";
  await f.anonymousFailure(f.worker, true);
  await f.restart();
  await f.anonymousFailure(f.worker, true);
  assert.deepEqual(f.state().parentAlerts?.map(alert => alert.kind), ["turn_failed", "turn_failed"]);
});

function question(id = taskId) {
  return { action: "post", taskId: id, operationId: "ask", messageKind: "mention",
    expectedVersion: 2, toAgentId: rootId, body: "Which endpoint should I use?" };
}

const breaking = { action: "post", operationId: "change", messageKind: "contract", taskId, expectedVersion: 2,
  contractKey: "endpoint", contractValue: "Use v2", breaking: true };

for (const status of ["error", "idle"]) {
  test("a paused " + status + " Root receives questions and breaking contracts after restart", async t => {
    const f = await fixture(t);
    await f.pause(f.root, "failed", "stop");
    f.root.status = status;
    await f.board(question(), f.worker);
    await f.board(breaking, f.worker);
    assert.deepEqual(f.state().pendingNotifications?.map(item => !item.needsResync && item.wakeReason), ["mention", "contract"]);
    await f.restart();
    assert.deepEqual(f.sends, []);
    f.root.status = "idle";
    await f.turn(f.root, "recovered", "completed");
    assert.match(f.sends.join(" "), /在问你/);
    assert.match(f.sends.join(" "), /契约 .*已更新/);
    assert.equal(f.state().pendingNotifications?.length, 0);
  });
}

test("Root read covers the question and contract across an unread turn failure", async t => {
  const f = await fixture(t);
  await f.pause(f.root, "failed", "stop");
  await f.pause(f.worker, "failed", "child");
  await f.board(question(), f.worker);
  await f.board(breaking, f.worker);
  assert.equal(f.state().pendingNotifications?.length, 2);
  const read = await f.board({ action: "read" });
  assert.ok("messages" in read && read.messages.length === 2);
  assert.equal(f.state().pendingNotifications?.length, 0);
  await f.turn(f.root, "recovered", "completed");
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /这一轮失败了/);
});

test("resolved tasks retire questions and breaking contracts addressed to a paused Root", async t => {
  const f = await fixture(t);
  await f.pause(f.root, "failed", "stop");
  await f.board(question(), f.worker);
  await f.board(breaking, f.worker);
  assert.equal(f.state().pendingNotifications?.length, 2);
  await f.board({ action: "update", status: "in_progress", operationId: "start", taskId, expectedVersion: 2 }, f.worker);
  await f.board({ action: "update", status: "done", operationId: "finish", taskId, expectedVersion: 3, evidence: "done" }, f.worker);
  assert.deepEqual(f.state().pendingNotifications?.map(item => !item.needsResync && item.wakeReason), ["completion"]);
});

test("a clean Root turn releases a completion, a new worker question and a failed turn once", async t => {
  const f = await fixture(t, "pool");
  const claim = await f.take();
  await f.turn(f.root, "root-stop", "failed");
  await f.board({ action: "update", status: "done", operationId: "finish", taskId, claimId: claim.claimId,
    expectedVersion: claim.version, evidence: "verified" }, f.worker);
  await f.addTask("next");
  const next = await f.take("take-next");
  await f.board(question(next.taskId), f.worker);
  await f.turn(f.worker, "worker-stop", "failed");
  assert.deepEqual(f.sends, []);
  assert.equal(f.state().deliveryState?.[swarmDeliveryKey(f.state().board)].pausedReason, "turn_failed");
  await f.turn(f.root, "recover", "completed");
  assert.equal(f.state().deliveryState?.[swarmDeliveryKey(f.state().board)].pausedReason, null);
  for (let i = 0; i < 3; i++) {
    f.queue.clear();
    await f.flush(limits.minRecipientIntervalMs);
  }
  const text = f.sends.join(" ");
  assert.equal(text.match(/这一轮失败了/g)?.length, 1, text);
  assert.equal(text.match(/在问你/g)?.length, 1, text);
  assert.equal(text.match(/已完成/g)?.length, 1, text);
});

for (const projection of ["projected", "canonical"]) {
  test(projection + " resumes a canceled commander once on user input after an automatic turn", async t => {
    const f = await fixture(t, "pool");
    f.setProjection(projection);
    await f.take();
    const key = swarmDeliveryKey(f.state().board);
    await f.turn(f.root, "stop", "canceled", true);
    await f.turn(f.worker, "failure", "failed");
    await f.turn(f.root, "auto", "completed");
    assert.equal(f.state().deliveryState?.[key].pausedReason, "user_canceled");
    assert.deepEqual(f.sends, []);
    await f.turn(f.root, "user", "completed", true);
    assert.equal(f.state().deliveryState?.[key].pausedReason, null);
    await f.flush();
    f.queue.clear();
    await f.flush(limits.minRecipientIntervalMs);
    assert.equal(f.sends.length, 1);
    assert.match(f.sends[0], /这一轮失败了/);
  });

  test(projection + " resumes a canceled resident once on user input after an automatic turn", async t => {
    const f = await fixture(t, "pool");
    f.setProjection(projection);
    const claim = await f.take();
    const key = swarmDeliveryKey({ ...f.state().board, agentId: claim.agentId,
      dispatchId: claim.claimId, attempt: claim.workerEpoch });
    // Stage the wake while the worker is busy. Paused workers are excluded from new routes.
    await f.board({ ...question(), toAgentId: claim.agentId });
    assert.equal(f.state().pendingNotifications?.length, 1);
    await f.turn(f.worker, "stop", "canceled", true);
    f.worker.status = "idle";
    await f.turn(f.worker, "auto", "completed");
    assert.equal(f.state().deliveryState?.[key].pausedReason, "user_canceled");
    assert.deepEqual(f.workerWakes, []);
    await f.turn(f.worker, "user", "completed", true);
    assert.equal(f.state().deliveryState?.[key].pausedReason, null);
    await f.flush(limits.minRecipientIntervalMs, claim.agentId);
    await f.flush(limits.minRecipientIntervalMs, claim.agentId);
    assert.equal(f.workerWakes.length, 1);
  });
}

test("after user cancellation a clean automatic turn keeps notifications paused until a user turn", async t => {
  const f = await fixture(t);
  await f.turn(f.root, "cancel", "canceled", true);
  await f.board(question(), f.worker);
  await f.turn(f.root, "auto", "completed");
  assert.equal(f.state().deliveryState?.[swarmDeliveryKey(f.state().board)].pausedReason, "user_canceled");
  assert.deepEqual(f.sends, []);
  await f.turn(f.root, "user", "completed", true);
  assert.equal(f.state().deliveryState?.[swarmDeliveryKey(f.state().board)].pausedReason, null);
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /在问你/);
});
