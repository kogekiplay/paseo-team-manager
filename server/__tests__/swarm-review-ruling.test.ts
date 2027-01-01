import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  decideSwarmPoolRpc, getSwarmBoardDetailRpc, getSwarmChangesRpc, getSwarmEventsRpc, getWorkspaceTeamStateRpc, swarmChangesOutputSchema,
  swarmPoolDecideOutputSchema, type SwarmUpdatesEvent,
} from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import {
  claimSwarmTask, createSwarmBoard, postSwarmMessage, registerSwarmTasks, ruleSwarmFinding, type SwarmBoard,
} from "../../shared/swarm-board.ts";
import { appendSwarmEvents, readSwarmJournal, type SwarmEventDraft } from "../../shared/swarm-events.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { swarmDeliveryKey, SwarmRuntimePrivateStateSchema } from "../../shared/swarm-runtime-state.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { registerTeamRpcs } from "../rpc.ts";
import { retireSwarmTaskWakes, SwarmDoorbell, type SwarmDoorbellDependencies, type SwarmDoorbellRoot } from "../swarm-doorbell.ts";
import { SwarmRuntimeService } from "../swarm-runtime.ts";
import { SwarmRootSnapshotSchema, SwarmRootV021Schema } from "../swarm-snapshot-compat.ts";
import { SwarmStore } from "../swarm-store.ts";
import { createSwarmBoardTool } from "../swarm-tools.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

const scope = { serverId: "local", rootCommanderId: "root", workspaceId: "main" };
const task = { taskId: "review", roleId: "backend", title: "Review", goal: "Check rollback" };
const identity = { serverId: scope.serverId, rootCommanderId: scope.rootCommanderId };
const run = { ...identity, runId: "run", generation: 1 };
const commander = { ...run, agentId: "root", roleId: "commander", bound: true };

function post(board: SwarmBoard, operationId: string) {
  const { runId, generation } = board;
  const result = postSwarmMessage(board, {
    actor: { ...identity, runId, generation, agentId: "reviewer", roleId: task.roleId, bound: true },
    kind: "blocker", summary: "Rollback", body: "Retry duplicates a write", taskId: task.taskId,
    operationId, nowMs: board.updatedAtMs,
  });
  assert.ok(result.ok);
  return result.board;
}

async function fixture(t: TestContext, poolEnabled: boolean) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-ruling-"));
  const root = { ...commanderSnapshot("root", directory, scope.workspaceId), model: "main", currentModeId: null,
    updatedAt: new Date().toISOString() };
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "main" })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 8,
    }), poolEnabled },
  };
  delete settings.swarmMode.autoDispatch;
  delete settings.swarmMode.peerWake;
  const store = new SwarmStore({ directory });
  const runtime = new SwarmRuntimeService({
    homeDir: directory, store, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const sent: string[] = [];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: scope.serverId } }) },
    agents: {
      list: async () => ({ entries: [{ agent: root }], pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({
        address: { serverId: scope.serverId }, refresh: async () => id === root.id ? { agent: root } : null,
        queue: { list: async () => ({ held: false, items: [] }) }, send: async () => { sent.push(id); },
      }),
    },
    providers: { snapshot: async () => ({ generatedAt: new Date().toISOString(), entries: [] }) },
    workspaces: { ref: (id: string) => ({ refresh: async () => ({ id, workspaceDirectory: directory }) }) },
  } as unknown as HostPaseoApi;
  const plan = { operationId: "plan", tasks: [task] };
  const started = poolEnabled
    ? await runtime.mutateSwarmPool(paseo, root, { ...scope, ...plan, action: "enqueue", expectedVersion: 0, pool: [] })
    : await runtime.planDispatch(paseo, root, plan);
  assert.ok(started.ok, JSON.stringify(started));
  // Replay an archived reviewer's report through the store, with only the Commander still in the host directory.
  const state = () => store.getState(scope.serverId, root.id)!;
  const saved = await store.withRootLock(scope.serverId, root.id, () => {
    const current = state();
    return store.saveState(current, { board: post(current.board, "report") });
  });
  assert.ok(saved.ok);
  assert.equal(!!saved.state.workerPool, poolEnabled);
  return { runtime, paseo, root, state, sent, settings, directory };
}

for (const pooled of [false, true]) {
  test("pool RPC and MCP share the same ruling, journal, CAS and read projection, pooled=" + pooled, async t => {
    const { runtime, paseo, root, state, sent } = await fixture(t, pooled);
    const before = state();
    const { runId, generation } = before.board;
    const { messageId, revision } = before.board.messages[0];
    const query = { workspaceId: root.workspaceId, rootCommanderId: root.id, runId, generation,
      dashboardVersion: 1 as const, poolProjectionVersion: 1 as const, includeReviewRulings: true };
    const initial = swarmChangesOutputSchema.parse(await runtime.changes(paseo, { ...query, afterSeq: 0 }));
    assert.partialDeepStrictEqual(initial.recentMessages, [{ messageId, revision }]);
    assert.ok(!Object.hasOwn(initial.recentMessages![0], "ruling"));
    const updates: SwarmUpdatesEvent[] = [];
    t.after(runtime.subscribeUpdates(scope, event => { updates.push(event); }));
    const input = { ...scope, runId, generation, messageId, operationId: "accept", expectedVersion: revision,
      reason: "Reproduced on /api/retry", decision: "accept_finding" as const };
    assert.deepEqual(await runtime.decideSwarmPool(paseo, root, { ...input, reason: " " }),
      { ok: false, code: "INVALID_INPUT", mode: "rejected" });
    assert.deepEqual(await runtime.decideSwarmPool(paseo, { ...root, id: "other" }, input),
      { ok: false, code: "UNAUTHORIZED", mode: "rejected" });
    const accepted = swarmPoolDecideOutputSchema.parse(await runtime.decideSwarmPool(paseo, root, input));
    assert.partialDeepStrictEqual(accepted, { ok: true, mode: "applied", revision: revision + 1, replayed: false });
    const delta = swarmChangesOutputSchema.parse(await runtime.changes(paseo, { ...query, afterSeq: initial.eventSeq }));
    assert.partialDeepStrictEqual(delta.events.filter(event => event.kind === "finding_ruled"),
      [{ messageId, summary: "ACCEPTED", actorAgentId: root.id }]);
    assert.ok(delta.changedSections?.includes("messages") && delta.changedSections.includes("events"));
    assert.ok(updates.some(event => event.revision === accepted.revision &&
      event.changedSections?.includes("messages") && event.changedSections.includes("events")));
    assert.partialDeepStrictEqual(delta.recentMessages, [{ messageId, revision, ruling: {
      decision: "accepted", reason: input.reason, revision: accepted.revision, decidedByAgentId: root.id,
    } }]);
    const legacy = await runtime.changes(paseo, { ...query, includeReviewRulings: false, afterSeq: initial.eventSeq });
    assert.ok(legacy && legacy.nextAfterSeq === delta.eventSeq && !legacy.events.some(event => event.kind === "finding_ruled"));
    const tool = createSwarmBoardTool(runtime);
    const context = { agent: root, paseo, notifications, signal: runtime.signal };
    const readback = await tool.execute({ action: "read", sinceRevision: revision }, context);
    assert.partialDeepStrictEqual(readback.structuredContent, { messages: [{ messageId, ruling: { reason: input.reason } }] });
    const conflict = await tool.execute({ action: "resolve", resolution: "rule_finding", messageId,
      decision: "rejected", expectedVersion: revision, operationId: "stale", reason: "Updated" }, context);
    assert.partialDeepStrictEqual(conflict.structuredContent, { code: "VERSION_CONFLICT", currentStatus: "accepted",
      expected: { name: "messageRevision", current: accepted.revision } });
    const appeal = { ...input, decision: "reject_finding" as const, operationId: "reject", reason: "Retry now idempotent" };
    assert.deepEqual(await runtime.decideSwarmPool(paseo, root, appeal),
      { ok: false, code: "VERSION_CONFLICT", mode: "rejected" });
    const rejected = await runtime.decideSwarmPool(paseo, root, { ...appeal, expectedVersion: accepted.revision! });
    assert.partialDeepStrictEqual(rejected, { ok: true, mode: "applied", revision: revision + 2 });
    const retry = await runtime.decideSwarmPool(paseo, root, input);
    assert.deepEqual(retry, { ...accepted, replayed: true });
    const read = await runtime.executeBoardAction(paseo, root, { action: "read", sinceRevision: accepted.revision });
    assert.partialDeepStrictEqual(read, { ok: true, messages: [{ messageId, revision, ruling: {
      decision: "rejected", reason: appeal.reason, revision: rejected.revision,
    } }] });
    assert.deepEqual(state().journal?.events.filter(event => event.kind === "finding_ruled").map(event => event.summary),
      ["ACCEPTED", "REJECTED"]);
    assert.ok(!state().pendingNotifications?.length);
    assert.deepEqual(sent, []);
  });
}

test("detail, changes and events negotiate review rulings independently of the v0.23.1 pool projection", async t => {
  const { runtime, paseo, root, state, settings, directory } = await fixture(t, true);
  const context = { paseo, account: { id: "owner", service: false, permissions: ["daemon.manage"] } };
  type Handler = (input: unknown, ctx: typeof context) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const server = {
    paseo, handle(contract: { name: string; input: { parse(value: unknown): unknown } }, handler: Handler) {
      handlers.set(contract.name, (input, context) => handler(contract.input.parse(input), context));
    },
  } as unknown as Parameters<typeof registerTeamRpcs>[0];
  const services = registerTeamRpcs(server, {
    getSettings: () => settings, waitReady: async () => {}, isReady: () => true,
  }, directory, undefined, undefined, undefined, undefined, undefined, undefined, runtime);
  t.after(() => services.dispose());
  const { runId, generation, messages: [message] } = state().board;
  for (const messageKind of ["blocker", "finding"]) {
    const posted = await runtime.executeBoardAction(paseo, root, {
      action: "post", messageKind, operationId: "ordinary-" + messageKind, body: "Still open",
    });
    assert.ok(posted.ok);
  }
  const input = decideSwarmPoolRpc.input.parse({
    ...scope, runId, generation, operationId: "decision", messageId: message.messageId, expectedVersion: message.revision,
    decision: "reject_finding", reason: "Rollback verified",
  });
  const result = decideSwarmPoolRpc.output.parse(await handlers.get(decideSwarmPoolRpc.name)!(input, context));
  assert.ok(result.ok, JSON.stringify(result));
  const workspace = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: scope.workspaceId, agentId: root.id,
  }, context));
  assert.equal(workspace.reviewRulingsSupported, true);
  assert.ok(workspace.swarmBoard);
  assert.equal(workspace.swarmBoard.recentMessages.length, 3);
  assert.ok(workspace.swarmBoard.recentMessages.every(row => !Object.hasOwn(row, "revision") && !Object.hasOwn(row, "ruling")));
  const base = { workspaceId: scope.workspaceId, rootCommanderId: scope.rootCommanderId };
  for (const options of [
    { poolProjectionVersion: 1 }, { poolProjectionVersion: 1, includeReviewRulings: false },
    { poolProjectionVersion: 1, includeReviewRulings: true }, { includeReviewRulings: true },
  ]) {
    const panel = { ...base, dashboardVersion: 1, ...options };
    const detail = getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!(panel, context));
    const delta = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!({
      ...panel, runId, generation, afterSeq: 0,
    }, context));
    const history = getSwarmEventsRpc.output.parse(await handlers.get(getSwarmEventsRpc.name)!({
      ...base, ...options, runId, generation, afterSeq: 0,
    }, context));
    assert.ok(detail.board && delta.ok);
    assert.ok(history.ok && detail.dashboard);
    assert.equal(detail.board.poolProjectionVersion, options.poolProjectionVersion);
    assert.equal(delta.poolProjectionVersion, options.poolProjectionVersion);
    assert.deepEqual(history.events, delta.events);
    assert.equal(history.events.some(event => event.kind === "pool_changed"), !!options.poolProjectionVersion);
    assert.deepEqual(detail.board.recentMessages, delta.recentMessages);
    const rows = detail.board.recentMessages;
    assert.deepEqual(rows.map(row => row.kind), ["blocker", "blocker", "finding"]);
    if (options.includeReviewRulings) {
      assert.deepEqual(rows.map(row => row.revision), state().board.messages.map(row => row.revision));
      assert.partialDeepStrictEqual(rows[0].ruling, { decision: "rejected", reason: input.reason });
      assert.ok(rows.slice(1).every(row => !Object.hasOwn(row, "ruling")));
      assert.ok(delta.events.some(event => event.kind === "finding_ruled" && event.summary === "REJECTED"));
    } else {
      assert.ok(rows.every(row => !Object.hasOwn(row, "revision") && !Object.hasOwn(row, "ruling")));
      assert.ok(!delta.events.some(event => event.kind === "finding_ruled"));
      assert.equal(history.nextAfterSeq, history.eventSeq);
      const tail = getSwarmEventsRpc.output.parse(await handlers.get(getSwarmEventsRpc.name)!({
        ...base, ...options, runId, generation, afterSeq: history.events.at(-1)!.seq - 1, limit: 1,
      }, context));
      assert.deepEqual(tail.events, history.events.slice(-1));
      assert.equal(tail.hasMore, false);
      assert.equal(tail.nextAfterSeq, history.eventSeq);
    }
  }
});

test("ruling a blocker retires only its parent alert, including after journal eviction", () => {
  const created = createSwarmBoard({ ...run, nowMs: 1 });
  assert.ok(created.ok);
  const planned = registerSwarmTasks(created.board, { actor: commander, tasks: [task], operationId: "plan", nowMs: 2 });
  assert.ok(planned.ok);
  const board = post(post(planned.board, "first"), "second");
  const [first, second] = board.messages;
  const result = ruleSwarmFinding(board, {
    actor: commander, messageId: first.messageId, operationId: "accept", nowMs: 3,
    decision: "accepted", reason: "Verified", expectedVersion: first.revision,
  });
  assert.ok(result.ok);
  const deliveryKey = swarmDeliveryKey(board);
  const target = { deliveryKey, taskId: task.taskId, attempt: 1 };
  const criticalAlerts = [first, second].map(({ revision }, index) => ({
    ...target, revision, eventSeq: index + 1, kind: "TASK_BLOCKED", senderAgentId: "reviewer", recipientAgentId: commander.agentId,
  }));
  const privateState = SwarmRuntimePrivateStateSchema.parse({
    criticalAlerts,
    pendingNotifications: criticalAlerts.map(({ eventSeq }) => ({
      ...target, fromSeq: eventSeq, throughSeq: eventSeq, actorAgentId: "reviewer", escalation: "TASK_BLOCKED", wakeReason: "blocker",
    })),
    parentAlerts: criticalAlerts.map(({ eventSeq }) => ({
      digest: String(eventSeq).repeat(64), messageId: "alert-" + eventSeq, taskId: task.taskId, attempt: 1,
      kind: "task_stalled", status: "pending", progressEpoch: eventSeq, sourceAgentId: "reviewer", recipientId: commander.agentId,
      deliveryOwner: "doorbell", lastErrorCode: "TASK_BLOCKED", retryCount: 0, createdAtMs: 2, updatedAtMs: 2,
    })),
  });
  let journal = readSwarmJournal(null);
  for (const { revision } of criticalAlerts) {
    journal = appendSwarmEvents(journal, [{ kind: "peer_wake", taskId: task.taskId, wakeReason: "blocker",
      targetAgentId: commander.agentId, summary: "TASK_BLOCKED", deliveryStatus: "deferred" }], { revision, atMs: 2 });
  }
  for (const retained of [journal, { seq: 2, evictedThroughSeq: 2, events: [] }]) {
    const events: SwarmEventDraft[] = [];
    const patch = retireSwarmTaskWakes({ ...privateState, board, journal: retained }, result.board, events);
    assert.deepEqual(patch.pendingNotifications, privateState.pendingNotifications?.slice(1));
    assert.deepEqual(patch.criticalAlerts, privateState.criticalAlerts?.slice(1));
    assert.deepEqual(patch.parentAlerts?.map(row => row.status), ["suppressed", "pending"]);
    assert.partialDeepStrictEqual(events, [{ kind: "peer_wake", deliveryStatus: "suppressed", throughSeq: 1 }]);
  }
});

async function queuedBatch(
  t: TestContext, kinds: ("blocker" | "mention" | "finding")[] = ["blocker", "blocker"], ruleBeforeFlush?: number,
) {
  const created = createSwarmBoard({ ...run, nowMs: 1 });
  assert.ok(created.ok);
  const workers = kinds.map((_, index) => {
    const agentId = "worker-" + index;
    return {
      ...run, agentId, bound: true, roleId: task.roleId, taskId: "review-" + agentId, attempt: 1,
      dispatchId: "dispatch-" + agentId, provider: "codex", workspaceId: "main", status: "idle",
      roleKind: "worker" as const, parentAgentId: commander.agentId,
    };
  });
  const planned = registerSwarmTasks(created.board, {
    actor: commander, operationId: "plan", nowMs: 2, tasks: workers.map(({ taskId }) => ({ ...task, taskId })),
  });
  assert.ok(planned.ok);
  const root: SwarmDoorbellRoot = {
    board: planned.board, swarmActive: true, peerWakeEnabled: true, pendingNotifications: [],
    members: [{ ...commander, roleKind: "commander", parentAgentId: null, status: "idle" }, ...workers],
    reservations: workers.map(({ agentId, dispatchId, taskId, workspaceId, roleId, parentAgentId }) => ({
      ...run, dispatchId, taskId, workspaceId, roleId, parentAgentId, status: "bound", boundAgentId: agentId,
      targetProvider: "codex", depth: 1, isReuse: false, deliveryOwner: "doorbell", createdAtMs: 2, updatedAtMs: 3, expiresAtMs: 100,
    })),
  };
  const deliveryKey = swarmDeliveryKey(root.board);
  for (const [index, { agentId, taskId, roleId, attempt }] of workers.entries()) {
    const actor = { ...run, agentId, roleId, bound: true };
    const claim = claimSwarmTask(root.board, { actor, taskId, operationId: "claim", expectedVersion: 1, nowMs: 4 });
    assert.ok(claim.ok);
    const kind = kinds[index];
    const report = postSwarmMessage(claim.board, {
      actor, kind, taskId, operationId: "report", summary: taskId, body: "Review " + taskId,
      toAgentIds: [commander.agentId], nowMs: 5,
    });
    assert.ok(report.ok);
    root.board = report.board;
    const events: SwarmEventDraft[] = [
      { kind: "message_posted", taskId, actorAgentId: agentId, messageId: report.receipt.messageId },
    ];
    if (kind === "blocker") events.push({
      kind: "peer_wake", taskId, attempt, actorAgentId: agentId, targetAgentId: commander.agentId,
      wakeReason: "blocker", deliveryStatus: "deferred", summary: "TASK_BLOCKED",
    });
    root.journal = appendSwarmEvents(readSwarmJournal(root), events, { revision: root.board.revision, atMs: 5 });
    root.pendingNotifications!.push({
      deliveryKey, taskId, attempt, actorAgentId: agentId, wakeReason: kind === "blocker" ? "blocker" : "mention",
      fromSeq: root.journal.seq, throughSeq: root.journal.seq, ...(kind === "blocker" && { escalation: "TASK_BLOCKED" }),
    });
  }
  const queue = new Set<string>();
  const withdrawals: string[] = [];
  const deps: SwarmDoorbellDependencies = {
    now: () => 10,
    withRootLock: (_, fn) => fn(),
    readRootState: () => root,
    commitRootPatch(_, { context, shouldCommit, parentAlertOverflowAdded, ...patch }) {
      SwarmRuntimePrivateStateSchema.parse(patch);
      if (context) root.journal = appendSwarmEvents(readSwarmJournal(root), context.explicitEvents,
        { revision: root.board.revision, atMs: 10 });
      Object.assign(root, patch);
    },
    inspectAgentState: async () => ({ status: "idle", queue: { held: false, items: [...queue].map(id => ({ id })) } }),
    async sendAgentMessage(recipient, _text, options) {
      assert.equal(recipient, commander.agentId);
      queue.add(options.messageId);
    },
    async withdrawAgentMessage(_, id) {
      withdrawals.push(id);
      return queue.delete(id);
    },
  };
  const bell = new SwarmDoorbell(deps);
  t.after(() => bell.dispose());
  function decide(index: number) {
    const { messageId, revision } = root.board.messages[index];
    const result = ruleSwarmFinding(root.board, {
      actor: commander, messageId, operationId: "decide-" + index, decision: "accepted",
      expectedVersion: revision, reason: "Verified", nowMs: 10,
    });
    assert.ok(result.ok);
    const events: SwarmEventDraft[] = [];
    Object.assign(root, retireSwarmTaskWakes(root, result.board, events));
    root.board = result.board;
    root.journal = appendSwarmEvents(readSwarmJournal(root), [
      { kind: "finding_ruled", messageId, summary: "ACCEPTED" }, ...events,
    ], { revision: root.board.revision, atMs: 10 });
  }
  if (ruleBeforeFlush !== undefined) decide(ruleBeforeFlush);
  await bell.flush("root", "root");
  assert.equal(queue.size, 1);
  const expected = workers.filter((_, index) => index !== ruleBeforeFlush);
  assert.partialDeepStrictEqual(root.journal!.events.at(-1), { kind: "peer_wake", deliveryStatus: "queued", count: expected.length });
  const receipt = root.deliveryState![deliveryKey].queuedWithdrawals![0];
  assert.deepEqual(receipt.tasks.map(row => row.taskId), expected.map(row => row.taskId));
  return { queue, withdrawals, bell, deps, decide };
}

for (const first of [0, 1]) {
  test("a queued pair of blockers survives ruling only item " + first + " and retires after both rulings", async t => {
    const { queue, withdrawals, bell, decide } = await queuedBatch(t);
    const [id] = queue;
    decide(first);
    await bell.withdrawStaleQueuedMessages("root");
    assert.deepEqual(withdrawals, []);
    assert.deepEqual([...queue], [id]);
    decide(1 - first);
    await bell.withdrawStaleQueuedMessages("root");
    assert.deepEqual(withdrawals, [id]);
    assert.equal(queue.size, 0);
  });
}

for (const firstKind of ["mention", "blocker"] as const) {
  test("a restored batch retains its open " + firstKind + " when the last blocker is ruled", async t => {
    const { queue, withdrawals, deps, decide } = await queuedBatch(t, [firstKind, "blocker"]);
    const restored = new SwarmDoorbell(deps);
    t.after(() => restored.dispose());
    const [id] = queue;
    decide(1);
    await restored.withdrawStaleQueuedMessages("root");
    assert.deepEqual(withdrawals, []);
    assert.deepEqual([...queue], [id]);
    if (firstKind === "blocker") {
      decide(0);
      await restored.withdrawStaleQueuedMessages("root");
      assert.deepEqual(withdrawals, []);
      assert.deepEqual([...queue], [id]);
    }
  });
}

test("a restored single blocker is withdrawn once its ruling is recorded", async t => {
  const { queue, withdrawals, deps, decide } = await queuedBatch(t, ["blocker"]);
  const restored = new SwarmDoorbell(deps);
  t.after(() => restored.dispose());
  const [id] = queue;
  decide(0);
  await restored.withdrawStaleQueuedMessages("root");
  assert.deepEqual(withdrawals, [id]);
  assert.equal(queue.size, 0);
});

test("a restored directed finding survives when a middle blocker was ruled before enqueue and the last after", async t => {
  const { queue, withdrawals, deps, decide } = await queuedBatch(t, ["finding", "blocker", "blocker"], 1);
  const restored = new SwarmDoorbell(deps);
  t.after(() => restored.dispose());
  const [id] = queue;
  decide(2);
  await restored.withdrawStaleQueuedMessages("root");
  assert.deepEqual(withdrawals, []);
  assert.deepEqual([...queue], [id]);
});

test("v0.21 decodes legacy messages and rejects ruling fields even after receipts roll off", () => {
  const empty = createSwarmBoard({ ...run, nowMs: 1 });
  assert.ok(empty.ok);
  const posted = postSwarmMessage(empty.board, {
    actor: { ...commander, agentId: "reviewer", roleId: "review" }, operationId: "post", nowMs: 2,
    kind: "finding", summary: "Rollback", body: "Check rollback",
  });
  assert.ok(posted.ok);
  const snapshot = { ...identity, version: 1, runGeneration: 1, configGeneration: "cfg", updatedAtMs: 3,
    board: posted.board, reservations: [] };
  assert.ok(SwarmRootV021Schema.safeParse(snapshot).success);
  const result = ruleSwarmFinding(posted.board, { actor: commander, messageId: "message-1", operationId: "rule",
    expectedVersion: 1, decision: "rejected", reason: "Already handled", nowMs: 3 });
  assert.ok(result.ok);
  const current = { ...snapshot, board: { ...result.board, operationReceipts: [] } };
  assert.ok(SwarmRootSnapshotSchema.safeParse(current).success);
  assert.equal(SwarmRootV021Schema.safeParse(current).success, false);
});
