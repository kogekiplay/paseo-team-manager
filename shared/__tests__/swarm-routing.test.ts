import assert from "node:assert/strict";
import { test } from "node:test";
import { claimSwarmPoolTask } from "../swarm-assignment.ts";
import { createSwarmBoard } from "../swarm-board.ts";
import { appendSwarmEvents, deriveSwarmEvents, readSwarmJournal } from "../swarm-events.ts";
import {
  computeSwarmEndedAlerts, computeSwarmWakeRoutes, projectVisibleSwarmEvents, renderDoorbellWakeMessage,
  swarmMemberDeliveryKey, swarmRoutingDirectory, type SwarmRoutingMember,
} from "../swarm-routing.ts";
import { cancelSwarmTask, enqueueSwarmTasks } from "../swarm-task-pool.ts";
import type { PoolWorker } from "../swarm-worker-pool.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const commander = { ...scope, agentId: "root", roleId: "commander", bound: true };
const taskId = "review";

function success<T extends { ok: boolean }>(result: T) {
  assert.ok(result.ok, JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

function cancellation(count = 1) {
  const empty = success(createSwarmBoard({ ...scope, nowMs: 1 })).board;
  let { board } = success(enqueueSwarmTasks(empty, {
    actor: commander, operationId: "enqueue", nowMs: 2,
    tasks: [{ taskId, roleId: "reviewer", title: "Review", goal: "Verify output",
      ...(count > 1 && { claimMode: "collaborative" as const, maxParticipants: count }) }],
  }));
  const members: SwarmRoutingMember[] = [{ ...commander, roleKind: "commander", status: "idle", parentAgentId: null }];
  const workers: PoolWorker[] = [];
  for (let i = 0; i < count; i++) {
    const actor = { ...scope, agentId: "agent-" + i, roleId: "reviewer", bound: true };
    const worker: PoolWorker = {
      ...scope, agentId: actor.agentId, roleId: actor.roleId, workerId: "worker-" + i, parentAgentId: "root",
      workspaceId: "ws", provider: "codex", model: "model", workerVersion: 1,
      state: "idle", assignment: null, idleSinceMs: 1, createdAtMs: 1, updatedAtMs: 1,
    };
    const result = success(claimSwarmPoolTask(board, { actor, operationId: "take-" + i, nowMs: 3 },
      { worker, workerEpoch: 2 }));
    assert.ok(result.claim);
    board = result.board;
    const { claimId, slotAttempt, workerId, workerEpoch, taskAttempt: attempt } = result.claim;
    workers.push({ ...worker, state: "assigned", assignment: { taskId, attempt }, idleSinceMs: null });
    members.push({ ...actor, taskId, attempt, claimId, slotAttempt, workerId, workerEpoch, roleKind: "worker",
      parentAgentId: "root", status: i ? "running" : "idle", workspaceId: worker.workspaceId, provider: worker.provider });
  }
  const previousBoard = board;
  const canceled = success(cancelSwarmTask(board, {
    actor: commander, operationId: "cancel", taskId, taskVersion: board.tasks[0].version, nowMs: 4,
  }));
  return {
    board: structuredClone(canceled.board), previousBoard, members, reservations: [],
    workerPool: { ...scope, workers, desiredByRole: { reviewer: count }, leases: [], poolVersion: 1 },
    actorAgentId: "root", swarmActive: true, peerWakeEnabled: false,
  };
}

const cancel = { action: "resolve", resolution: "cancel_task", taskId } as const;

test("the first cooperative cancellation is a visible task update with a distinct single and batch notice", () => {
  const f = cancellation();
  const before = { ...f, board: f.previousBoard };
  const context = { actorAgentId: "root", atMs: 4 };
  const drafts = deriveSwarmEvents(before, f, context);
  const { events } = appendSwarmEvents(readSwarmJournal(null), drafts, { revision: f.board.revision, atMs: 4 });
  assert.equal(events.length, 1);
  assert.partialDeepStrictEqual(events[0], { kind: "task_updated", taskId, attempt: 1, summary: "TASK_CANCELLED",
    ownerAgentId: "agent-0", taskVersion: f.board.tasks[0].version });
  assert.deepEqual(projectVisibleSwarmEvents(f, "agent-0", events), events);
  assert.deepEqual(projectVisibleSwarmEvents(f, "outsider", events), []);
  const single = renderDoorbellWakeMessage({ events, afterSeq: 0, wakeReason: "dependency" });
  assert.equal(single.text, '🔔 review 已取消。请停止当前任务，用 team_swarm_board(action:"update", status:"failed", blocker:"CANCELLED") 交回认领以释放工位。');
  const batch = renderDoorbellWakeMessage({ events: [...events, { ...events[0], seq: 2, summary: undefined }], afterSeq: 0 });
  assert.match(batch.text, /review 已取消，请停止并交回认领。/);
  const updated = structuredClone(f);
  updated.board.tasks[0].version++;
  assert.equal(deriveSwarmEvents(f, updated, context)[0].summary, undefined);
  updated.board.tasks[0].dropped = true;
  assert.ok(deriveSwarmEvents(before, updated, context).every(event => event.summary !== "TASK_CANCELLED"));
});

test("cancel_task addresses each live seat exactly once regardless of peer wake settings", () => {
  const f = cancellation(2);
  const input = { ...f, ...cancel };
  const routes = success(computeSwarmWakeRoutes(input)).routes;
  assert.deepEqual(routes, f.members.slice(1).map(member => ({
    targetAgentId: member.agentId, targetRoleId: member.roleId, deliveryKey: swarmMemberDeliveryKey(member),
    channel: "assignment", wakeReason: "dependency", peerWakeRequired: false, summary: "TASK_CANCELLED",
    taskId, attempt: 1, claimId: member.claimId, slotAttempt: member.slotAttempt, workerEpoch: member.workerEpoch,
  })));
  assert.deepEqual(success(computeSwarmWakeRoutes({ ...input, pausedAgentIds: new Set(["agent-0"]) })).routes, [routes[1]]);
  assert.deepEqual(success(computeSwarmWakeRoutes({ ...input, previousBoard: f.board })).routes, []);
  assert.deepEqual(computeSwarmWakeRoutes({ ...input, actorAgentId: "agent-0" }), { ok: false, code: "UNAUTHORIZED" });
  f.members[1].claimId = "obsolete";
  f.members[2].workerEpoch = 3;
  assert.deepEqual(success(computeSwarmWakeRoutes(input)).routes, []);
});

test("canceled seats reject ordinary wakes, stale attempts and exit or turn alerts", () => {
  const f = cancellation();
  const member = f.members[1];
  const common = { ...f, peerWakeEnabled: true };
  const actor = { ...common, actorAgentId: member.agentId };
  assert.ok(swarmRoutingDirectory(f).has(member.agentId));
  for (const target of [{ toTaskId: taskId }, { toAgentId: member.agentId }, { toRoleId: member.roleId }]) {
    assert.deepEqual(computeSwarmWakeRoutes({ ...common, action: "post", messageKind: "mention", ...target }),
      { ok: false, code: "INVALID_TARGET" });
  }
  assert.deepEqual(success(computeSwarmWakeRoutes({ ...actor, action: "turn.after", outcome: "failed" })).routes, []);
  assert.deepEqual(success(computeSwarmWakeRoutes({ ...actor, action: "update", taskId })).routes, []);
  assert.deepEqual(computeSwarmEndedAlerts(actor), []);
  const stale = structuredClone(f.previousBoard);
  stale.tasks[0].attempt++;
  assert.deepEqual(success(computeSwarmWakeRoutes({ ...common, ...cancel, previousBoard: stale })).routes, []);
  for (const state of [{ dropped: true }, { awaitingRedispatch: true }, { status: "done" }, { status: "failed" }]) {
    const changed = structuredClone(f);
    Object.assign(changed.board.tasks[0], state);
    assert.equal(swarmRoutingDirectory(changed).has(member.agentId), false);
  }
});
