import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PLUGIN_ID } from "../../shared/settings.ts";
import { buildSwarmWorkerMarkers } from "../../shared/swarm-scope.ts";
import { claimSwarmPoolTask, updateSwarmClaim } from "../../shared/swarm-assignment.ts";
import {
  MAX_SWARM_RECENT_POOL_RECEIPTS, SWARM_SNAPSHOT_RETENTION_MS, claimSwarmTask, createSwarmBoard, parseSwarmBoardSnapshot,
  postSwarmMessage, registerSwarmTasks,
  resolveSwarmItem, serializeSwarmBoardSnapshot, type SwarmBoardError,
} from "../../shared/swarm-board.ts";
import { appendSwarmEvents, readSwarmJournal } from "../../shared/swarm-events.ts";
import {
  computeSwarmEndedAlerts, computeSwarmWakeRoutes, memberFor, projectVisibleSwarmMessages, swarmClaimTicket,
  swarmMemberDeliveryKey, SWARM_DOORBELL_LIMITS, type SwarmRoutingMember,
} from "../../shared/swarm-routing.ts";
import { initialSwarmDeliveryState, SwarmRuntimePrivateStateSchema } from "../../shared/swarm-runtime-state.ts";
import { enqueueSwarmTasks } from "../../shared/swarm-task-pool.ts";
import { transitionPoolWorker, type PoolWorker } from "../../shared/swarm-worker-pool.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import {
  stageSwarmParentAlert, SwarmDoorbell, type SwarmDoorbellDependencies, type SwarmDoorbellRoot,
} from "../swarm-doorbell.ts";
import { SwarmPermissionAlerts, type SwarmPermissionRequest } from "../swarm-permission.ts";
import type { SwarmRootPatch, SwarmRootRuntimeState, SwarmStore } from "../swarm-store.ts";
import { detectSwarmTurnErrorOutput } from "../swarm-turn-error.ts";
import { stageSwarmWorkerDispatch } from "../swarm-worker-dispatch.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const commander = { ...scope, agentId: "root", roleId: "commander", bound: true };
const parent: SwarmRoutingMember = { ...commander, roleKind: "commander", parentAgentId: null, status: "idle" };
const spec = { taskId: "review", roleId: "backend", title: "Review", goal: "Verify result" };

function ok<T extends { ok: true }>(value: T | SwarmBoardError) {
  if (!value.ok) assert.fail(value.code);
  return value;
}

function legacy(): SwarmDoorbellRoot {
  const empty = ok(createSwarmBoard({ ...scope, nowMs: 1 })).board;
  const registered = ok(registerSwarmTasks(empty, { actor: commander, tasks: [spec], operationId: "register", nowMs: 2 }));
  const actor = { ...scope, agentId: "a", roleId: "backend", bound: true };
  const { board } = ok(claimSwarmTask(registered.board, {
    actor, taskId: spec.taskId, expectedVersion: 1, operationId: "claim", nowMs: 3,
  }));
  const member: SwarmRoutingMember = {
    ...actor, status: "idle", taskId: spec.taskId, dispatchId: "dispatch", attempt: 1, workspaceId: "ws",
    provider: "codex", roleKind: "worker", parentAgentId: "root",
  };
  return {
    board, members: [parent, member], swarmActive: true, peerWakeEnabled: false,
    reservations: [{
      ...scope, dispatchId: "dispatch", taskId: spec.taskId, roleId: "backend", status: "bound", boundAgentId: "a",
      workspaceId: "ws", targetProvider: "codex", depth: 1, parentAgentId: "root", isReuse: false,
      deliveryOwner: "doorbell", createdAtMs: 1, updatedAtMs: 2, expiresAtMs: 100,
    }],
  };
}

function pool(): SwarmDoorbellRoot {
  const empty = ok(createSwarmBoard({ ...scope, nowMs: 1 })).board;
  let { board } = ok(enqueueSwarmTasks(empty, {
    actor: commander, operationId: "enqueue", nowMs: 2,
    tasks: [{ ...spec, claimMode: "collaborative", maxParticipants: 2, settlement: "quorum", quorum: 2 }],
  }));
  const members = [parent];
  const workers: PoolWorker[] = [];
  for (const agentId of ["a", "b", "idle"]) {
    const actor = { ...scope, agentId, roleId: "backend", bound: true };
    const worker: PoolWorker = {
      ...scope, roleId: actor.roleId, agentId, workerId: "worker-" + agentId, parentAgentId: "root", workerVersion: 1, state: "idle",
      workspaceId: "ws", provider: "codex", model: "model", assignment: null, idleSinceMs: 1, createdAtMs: 1, updatedAtMs: 1,
    };
    const member: SwarmRoutingMember = {
      ...actor, parentAgentId: "root", roleKind: "worker", workspaceId: "ws", provider: "codex", status: "idle",
      workerId: worker.workerId, workerEpoch: 7,
    };
    if (agentId !== "idle") {
      const result = ok(claimSwarmPoolTask(board, { actor, operationId: agentId, nowMs: 4 }, { worker, workerEpoch: 7 }));
      assert.ok(result.claim);
      board = result.board;
      member.taskId = spec.taskId;
      member.attempt = result.claim.taskAttempt;
      member.claimId = result.claim.claimId;
      member.slotAttempt = result.claim.slotAttempt;
      worker.assignment = { taskId: spec.taskId, attempt: 1 };
      worker.state = "assigned";
      worker.idleSinceMs = null;
    }
    members.push(member);
    workers.push(worker);
  }
  return {
    board: structuredClone(board), members, reservations: [], swarmActive: true, peerWakeEnabled: false,
    workerPool: { ...scope, workers, desiredByRole: { backend: 3 }, leases: [], poolVersion: 1 },
  };
}

function host(t: TestContext, root: SwarmDoorbellRoot) {
  let locked = false;
  const queue = new Map<string, { recipient: string; text: string }>();
  const withdrawals: string[] = [];
  const deps: SwarmDoorbellDependencies = {
    now: () => 10,
    async withRootLock(_, fn) {
      assert.equal(locked, false);
      locked = true;
      try { return await fn(); } finally { locked = false; }
    },
    readRootState() {
      assert.equal(locked, true);
      return root;
    },
    commitRootPatch(_, { context, shouldCommit, parentAlertOverflowAdded, ...patch }) {
      assert.equal(locked, true);
      SwarmRuntimePrivateStateSchema.parse(patch);
      if (context) root.journal = appendSwarmEvents(readSwarmJournal(root), context.explicitEvents,
        { atMs: 10, revision: root.board.revision });
      Object.assign(root, patch);
    },
    async inspectAgentState(id) {
      const items = [...queue].filter(([, value]) => value.recipient === id).map(([id]) => ({ id }));
      return { status: "idle", queue: { held: false, items } };
    },
    async sendAgentMessage(recipient, text, options) {
      assert.equal(locked, false);
      assert.equal(options.activeTurnBehavior, "queue");
      queue.set(options.messageId, { recipient, text });
    },
    async withdrawAgentMessage(recipient, id) {
      assert.equal(locked, false);
      assert.equal(queue.get(id)?.recipient, recipient);
      withdrawals.push(id);
      return { withdrawn: queue.delete(id) };
    },
  };
  const bell = new SwarmDoorbell(deps);
  t.after(() => bell.dispose());
  async function restart() {
    const withdraw = deps.withdrawAgentMessage;
    deps.withdrawAgentMessage = async () => { throw new Error("host unavailable during shutdown"); };
    await bell.dispose();
    deps.withdrawAgentMessage = withdraw;
    Object.assign(root, structuredClone({ deliveryState: root.deliveryState, parentAlerts: root.parentAlerts }));
    const restored = new SwarmDoorbell(deps);
    t.after(() => restored.dispose());
    return restored;
  }
  return { bell, deps, queue, withdrawals, restart };
}

function failedPoolDispatch(withTask: boolean) {
  const empty = ok(createSwarmBoard({ ...scope, nowMs: 1, poolProtocol: 1 })).board;
  const board = withTask ? ok(enqueueSwarmTasks(empty, {
    actor: commander, operationId: "enqueue", nowMs: 2, tasks: [spec],
  })).board : empty;
  const { job, state } = stageSwarmWorkerDispatch({
    board, expectedPoolVersion: 0, workerEpoch: 1, nowMs: 3,
    state: {
      workerPool: { ...scope, poolVersion: 0, desiredByRole: { backend: 1 }, workers: [], leases: [] },
      workerDispatchJobs: [],
    },
    provider: "codex", model: "model", presetId: "team", callerWorkspaceId: "ws",
    lease: { ...scope, leaseId: "lease", workerId: "worker", agentId: null, parentAgentId: "root",
      roleId: spec.roleId, status: "active", createdAtMs: 3, expiresAtMs: 100 },
  });
  const errorCode = "WORKSPACE_CREATE_UNAUTHORIZED";
  state.workerPool.workers[0].state = "retired";
  state.workerPool.leases[0].status = "released";
  const root: SwarmDoorbellRoot = {
    board: structuredClone(board), members: [parent], reservations: [], swarmActive: true, peerWakeEnabled: false,
    workerPool: state.workerPool,
    workerDispatchJobs: [{ ...job, phase: "failed", errorCode, phaseUpdatedAtMs: 4 }],
  };
  const task = board.tasks[0];
  const stage = () => stageSwarmParentAlert(root, root, {
    ticket: { ...scope, dispatchId: job.workerId, roleId: job.roleId, parentAgentId: job.parentAgentId,
      taskId: task?.taskId ?? job.workerId, taskAttempt: task?.attempt ?? 1, deliveryOwner: "doorbell" },
    kind: "dispatch_failed", recipientId: "root", peerWakeRequired: false,
    progressEpoch: board.revision, lastErrorCode: errorCode,
  }, 4);
  return { root, stage };
}

test("a worker dispatch failure reaches Root without a reservation or claim and retires on board read", async t => {
  const { root, stage } = failedPoolDispatch(true);
  const { bell, queue, withdrawals, restart } = host(t, root);
  const alert = stage();
  assert.ok(alert);
  assert.partialDeepStrictEqual(alert, {
    taskId: spec.taskId, dispatchId: "worker", sourceAgentId: "root", selfSourceAllowed: true,
  });
  assert.equal(stage(), undefined);
  await bell.ring("root", "root", { turnEnded: true });
  assert.equal(queue.get(alert.messageId)?.recipient, "root");
  assert.match(queue.get(alert.messageId)!.text, /派发失败.*缺少创建工作区的权限/);
  assert.partialDeepStrictEqual(root.journal!.events.at(-1), { deliveryStatus: "queued", summary: "DISPATCH_FAILED" });
  const restored = await restart();
  await restored.withdrawStaleQueuedMessages("root");
  assert.ok(queue.has(alert.messageId));
  await restored.markAgentRead("root", "root", readSwarmJournal(root).seq);
  assert.deepEqual(withdrawals, [alert.messageId]);
  assert.equal(stage(), undefined);
  await restored.flush("root", "root");
  assert.equal(queue.size, 0);
});

for (const end of ["scale to zero", "run completion"]) {
  test("a scale-only dispatch failure remains queued until " + end, async t => {
    const { root, stage } = failedPoolDispatch(false);
    const { bell, queue, withdrawals } = host(t, root);
    const alert = stage();
    assert.ok(alert);
    assert.equal(alert.taskId, alert.dispatchId);
    assert.equal(alert.attempt, 1);
    await bell.ring("root", "root", { turnEnded: true });
    assert.equal(queue.get(alert.messageId)?.recipient, "root");
    assert.match(queue.get(alert.messageId)!.text, /缺少创建工作区的权限/);
    if (end === "scale to zero") root.workerPool!.desiredByRole.backend = 0;
    else root.board.status = "completed";
    await bell.withdrawStaleQueuedMessages("root");
    assert.deepEqual(withdrawals, [alert.messageId]);
    assert.equal(root.parentAlerts![0].queuedReceiptPending, false);
    await bell.flush("root", "root");
    assert.equal(queue.size, 0);
  });
}

test("a covered dispatch receipt retires across an unread pool event without advancing the cursor", async t => {
  const { root, stage } = failedPoolDispatch(false);
  const key = swarmMemberDeliveryKey(parent);
  root.deliveryState = { [key]: initialSwarmDeliveryState(0) };
  root.journal = appendSwarmEvents(readSwarmJournal(root), [{ kind: "pool_changed" }], {
    atMs: 4, revision: root.board.revision,
  });
  const { bell, queue, withdrawals } = host(t, root);
  const alert = stage();
  assert.ok(alert);
  await bell.ring("root", "root");
  await bell.flush("root", "root");
  assert.ok(queue.has(alert.messageId));
  await bell.markAgentRead("root", "root", root.journal.seq, key, event => event.kind === "peer_wake");
  assert.deepEqual(withdrawals, [alert.messageId]);
  assert.equal(root.deliveryState[key].lastReadSeq, 0);
});

test("scaling to zero after freeze revokes a pending worker failure before send", async t => {
  const { root, stage } = failedPoolDispatch(false);
  const { bell, deps, queue } = host(t, root);
  assert.ok(stage());
  const inspect = deps.inspectAgentState;
  deps.inspectAgentState = async id => {
    if (root.parentAlerts![0].status === "frozen") root.workerPool!.desiredByRole.backend = 0;
    return inspect(id);
  };
  await bell.ring("root", "root", { turnEnded: true });
  assert.equal(root.workerPool!.desiredByRole.backend, 0);
  assert.equal(root.parentAlerts![0].status, "suppressed");
  await bell.flush("root", "root");
  assert.equal(queue.size, 0);
});

test("worker dispatch alerts recheck the failed job, route, anchor and digest at delivery", async t => {
  const invalidate: Record<string, (root: SwarmDoorbellRoot) => void> = {
    run: root => { root.workerDispatchJobs![0].runId = "other"; },
    generation: root => { root.workerDispatchJobs![0].generation++; },
    commander: root => { root.workerDispatchJobs![0].rootCommanderId = "other"; },
    phase: root => { root.workerDispatchJobs![0].phase = "staged"; },
    source: root => { root.parentAlerts![0].sourceAgentId = "other"; },
    frozenSource: root => { root.parentAlerts![0].frozenSourceAgentId = "other"; },
    frozenTarget: root => { root.parentAlerts![0].frozenRecipientId = "other"; },
    owner: root => { root.parentAlerts![0].deliveryOwner = "native"; },
    role: root => { root.board.tasks[0].roleId = "other"; },
    attempt: root => { root.board.tasks[0].attempt++; },
    digest: root => { root.parentAlerts![0].progressEpoch++; },
  };
  for (const [reason, change] of Object.entries(invalidate)) {
    const { root, stage } = failedPoolDispatch(true);
    const { bell, queue } = host(t, root);
    assert.ok(stage());
    change(root);
    await bell.ring("root", "root", { turnEnded: true });
    assert.equal(queue.size, 0, reason);
    assert.equal(root.parentAlerts![0].lastErrorCode, "STALE_INTENT", reason);
  }
});

function archiveAndDrop(root: SwarmDoorbellRoot) {
  root.members = [parent];
  root.reservations = root.reservations.map(ticket => ({ ...ticket, status: "released", releaseReason: "ended" }));
  root.board = ok(resolveSwarmItem(root.board, {
    actor: commander, nowMs: 12, operationId: "drop",
    resolution: { kind: "drop_task", taskId: spec.taskId, attempt: 1, ownerExited: true, expectedVersion: 2 },
  })).board;
}

function deferBlocker(root: SwarmDoorbellRoot) {
  const deliveryKey = swarmMemberDeliveryKey(parent);
  const scope = { taskId: spec.taskId, attempt: 1 };
  root.journal = appendSwarmEvents(readSwarmJournal(root), [{
    ...scope, kind: "peer_wake", actorAgentId: "a", targetAgentId: parent.agentId,
    wakeReason: "blocker", summary: "TASK_BLOCKED", deliveryStatus: "deferred",
  }], { atMs: 7, revision: root.board.revision });
  const eventSeq = root.journal.seq;
  root.criticalAlerts = [{
    ...scope, deliveryKey, eventSeq, revision: root.board.revision, kind: "TASK_BLOCKED",
    senderAgentId: "a", recipientAgentId: parent.agentId, peerWakeRequired: false,
  }];
  root.pendingNotifications = [{
    ...scope, deliveryKey, actorAgentId: "a", fromSeq: eventSeq, throughSeq: eventSeq,
    wakeReason: "blocker", escalation: "TASK_BLOCKED", peerWakeRequired: false,
  }];
  return { deliveryKey, eventSeq };
}

function deferMention(root: SwarmDoorbellRoot, recipient = parent) {
  root.peerWakeEnabled = true;
  const sender = recipient.agentId === "root" ? root.members[1] : parent;
  const messageId = "mention-" + readSwarmJournal(root).seq;
  const message = { messageId, authorAgentId: sender.agentId, authorRoleId: sender.roleId, kind: "mention" as const,
    summary: messageId, body: messageId, revision: root.board.revision, createdAtMs: 7,
    toAgentIds: [recipient.agentId], toTaskIds: [], toRoleIds: [] };
  root.board = { ...root.board, messages: [...root.board.messages, message] };
  root.journal = appendSwarmEvents(readSwarmJournal(root), [{
    kind: "message_posted", actorAgentId: sender.agentId, messageId,
  }], { atMs: 7, revision: root.board.revision });
  const throughSeq = root.journal.seq;
  const deliveryKey = swarmMemberDeliveryKey(recipient);
  root.pendingNotifications = [...root.pendingNotifications ?? [], {
    deliveryKey, actorAgentId: sender.agentId, wakeReason: "mention", fromSeq: throughSeq, throughSeq,
  }];
  return throughSeq;
}

for (const pausedReason of ["turn_failed", "user_canceled"] as const) {
  test("a " + pausedReason + " wake is recorded once per batch across restarts and delivered on resume", async t => {
    const root = legacy();
    const key = swarmMemberDeliveryKey(parent);
    root.deliveryState = { [key]: { ...initialSwarmDeliveryState(0), pausedReason } };
    const first = deferMention(root);
    const { bell, deps, queue, restart } = host(t, root);
    const commits = t.mock.method(deps, "commitRootPatch");
    await bell.ring("root", "root");
    await bell.flush("root", "root");
    const restored = await restart();
    await restored.ring("root", "root");
    await restored.flush("root", "root");
    assert.equal(commits.mock.callCount(), 1);
    assert.partialDeepStrictEqual(root.journal!.events.at(-1), {
      deliveryStatus: "suppressed", summary: pausedReason, throughSeq: first,
    });
    const second = deferMention(root);
    await restored.flush("root", "root");
    await restored.ring("root", "root");
    assert.equal(commits.mock.callCount(), 2);
    assert.deepEqual(root.journal!.events.filter(event => event.deliveryStatus === "suppressed")
      .map(event => event.throughSeq), [first, second]);
    assert.equal(root.pendingNotifications?.length, 2);
    assert.equal(queue.size, 0);

    root.deliveryState[key].pausedReason = null;
    await restored.markTurnEnded("root", "completed", { rootId: "root", deliveryKey: key });
    assert.equal(queue.size, 1);
    assert.equal(root.deliveryState[key].lastNudgedSeq, second);
    assert.deepEqual(root.pendingNotifications, []);
    assert.equal(root.journal!.events.at(-1)?.deliveryStatus, "queued");
  });
}

test("suppression survives journal eviction, clears deferrals and tracks a changed pause reason", async t => {
  const root = legacy();
  const deliveryKey = swarmMemberDeliveryKey(parent);
  root.deliveryState = { [deliveryKey]: { ...initialSwarmDeliveryState(0), pausedReason: "turn_failed" } };
  deferMention(root);
  const { bell, deps } = host(t, root);
  const commits = t.mock.method(deps, "commitRootPatch");
  await bell.flush("root", "root");
  const seq = root.journal!.seq;
  root.journal = { seq, evictedThroughSeq: seq, events: [] };
  await bell.ring("root", "root");
  assert.equal(commits.mock.callCount(), 1);
  root.capacityDeferrals = [{ deliveryKey, firstDeferredAtMs: 1, lastCheckedAtMs: 2, nextRetryAtMs: 20, reason: "total_cap" }];
  await bell.flush("root", "root");
  assert.deepEqual(root.capacityDeferrals, []);
  assert.equal(root.journal.seq, seq);
  root.deliveryState[deliveryKey].pausedReason = "user_canceled";
  await bell.ring("root", "root");
  await bell.flush("root", "root");
  assert.equal(commits.mock.callCount(), 3);
  assert.equal(root.journal.seq, seq + 1);
  assert.equal(root.journal.events.at(-1)?.summary, "user_canceled");
});

test("a delivery outcome ends suppression only for its recipient", async t => {
  const root = legacy();
  const key = swarmMemberDeliveryKey(parent);
  root.deliveryState = { [key]: { ...initialSwarmDeliveryState(0), pausedReason: "turn_failed" } };
  deferMention(root);
  const { bell, deps } = host(t, root);
  const commits = t.mock.method(deps, "commitRootPatch");
  await bell.ring("root", "root");
  for (const [targetAgentId, deliveryStatus, expected] of [
    ["a", "queued", 1], ["root", "failed", 2], ["root", "queued", 3],
  ] as const) {
    root.journal = appendSwarmEvents(readSwarmJournal(root), [{ kind: "peer_wake", targetAgentId, deliveryStatus }],
      { atMs: 10, revision: root.board.revision });
    await bell.flush("root", "root");
    await bell.flush("root", "root");
    assert.equal(commits.mock.callCount(), expected);
  }
});

test("a closed recipient retires its critical alert and only its slice of a shared range", async t => {
  const root = legacy();
  root.board = structuredClone(root.board);
  root.board.tasks[0].status = "blocked";
  const { deliveryKey } = deferBlocker(root);
  const fromSeq = deferMention(root);
  const throughSeq = deferMention(root, root.members[1]);
  root.pendingNotifications = [root.pendingNotifications![0], { needsResync: true, fromSeq, throughSeq }];
  root.deliveryState = { [deliveryKey]: { ...initialSwarmDeliveryState(0), pausedReason: "closed" } };
  const { bell, deps, queue } = host(t, root);
  const commits = t.mock.method(deps, "commitRootPatch");
  await bell.ring("root", "root");
  await bell.flush("root", "root");
  assert.equal(commits.mock.callCount(), 1);
  assert.deepEqual(root.criticalAlerts, []);
  assert.equal(root.deliveryState[deliveryKey].retiredThroughSeq, fromSeq);
  assert.partialDeepStrictEqual(root.journal!.events.at(-1), { deliveryStatus: "suppressed", summary: "closed" });
  assert.deepEqual(root.pendingNotifications, [{ needsResync: true, fromSeq, throughSeq }]);
  await bell.flush("root", "a");
  assert.deepEqual([...queue.values()].map(item => item.recipient), ["a"]);
  assert.deepEqual(root.pendingNotifications, []);
});

test("a terminal task retires a frozen wake once while still accepting a late queue receipt", async t => {
  const root = legacy();
  root.board = structuredClone(root.board);
  const key = swarmMemberDeliveryKey(root.members[1]);
  const throughSeq = deferMention(root, root.members[1]);
  const { bell, deps, queue } = host(t, root);
  deps.sendAgentMessage = async () => { throw new Error("timeout"); };
  await bell.flush("root", "a");
  const messageId = root.deliveryState?.[key].inFlightMessageId;
  assert.ok(messageId);
  root.board.tasks[0].status = "done";
  const commits = t.mock.method(deps, "commitRootPatch");
  await bell.flush("root", "a");
  await bell.flush("root", "a");
  assert.equal(commits.mock.callCount(), 1);
  assert.deepEqual(root.pendingNotifications, []);
  assert.equal(root.deliveryState![key].inFlightMessageId, messageId);
  queue.set(messageId, { recipient: "a", text: "accepted" });
  await bell.flush("root", "a");
  assert.equal(root.deliveryState![key].inFlightMessageId, null);
  assert.equal(root.deliveryState![key].lastNudgedSeq, throughSeq);
});

for (const status of ["done", "failed"] as const) {
  test("a " + status + " task retires the recipient's pending wake in one commit", async t => {
    const root = legacy();
    root.board = structuredClone(root.board);
    deferMention(root, root.members[1]);
    root.board.tasks[0].status = status;
    const { bell, deps, queue } = host(t, root);
    const commits = t.mock.method(deps, "commitRootPatch");
    await bell.flush("root", "a");
    await bell.ring("root", "a");
    assert.equal(commits.mock.callCount(), 1);
    assert.equal(queue.size, 0);
    assert.deepEqual(root.pendingNotifications, []);
    assert.partialDeepStrictEqual(root.journal!.events.at(-1), { deliveryStatus: "suppressed", summary: "INACTIVE" });
  });
}

test("repeated rate-limited flushes keep the retry scheduled without writing duplicate events", async t => {
  const root = legacy();
  const key = swarmMemberDeliveryKey(parent);
  root.deliveryState = { [key]: { ...initialSwarmDeliveryState(0), lastWakeAtMs: 10 } };
  deferMention(root);
  const { bell, deps, queue, restart } = host(t, root);
  const commits = t.mock.method(deps, "commitRootPatch");
  const timers = new Set<number>();
  deps.setTimeoutFn = (_, delay) => {
    timers.add(delay);
    return delay;
  };
  deps.clearTimeoutFn = handle => { timers.delete(Number(handle)); };
  await bell.flush("root", "root");
  await bell.ring("root", "root");
  await bell.flush("root", "root");
  assert.equal(commits.mock.callCount(), 1);
  assert.partialDeepStrictEqual(root.journal!.events.at(-1), { deliveryStatus: "suppressed", summary: "RATE_LIMIT" });
  assert.deepEqual([...timers], [SWARM_DOORBELL_LIMITS.minRecipientIntervalMs]);
  let now = 10;
  deps.now = () => now;
  const restored = await restart();
  await restored.flush("root", "root");
  assert.equal(commits.mock.callCount(), 1);
  assert.equal(queue.size, 0);
  now += SWARM_DOORBELL_LIMITS.minRecipientIntervalMs;
  await restored.flush("root", "root");
  assert.equal(queue.size, 1);
  assert.deepEqual(root.pendingNotifications, []);
});

test("an old TASK_BLOCKED is suppressed at flush even when its task attempt did not change", async t => {
  for (const status of ["in_progress", "done", "failed", "dropped"] as const) {
    const root = pool();
    const { bell, queue } = host(t, root);
    const { deliveryKey, eventSeq } = deferBlocker(root);
    const task = root.board.tasks[0];
    task.status = status === "dropped" ? "failed" : status;
    if (status === "dropped") task.dropped = true;
    root.deliveryState = { [deliveryKey]: { ...initialSwarmDeliveryState(0),
      firstUnreadRequestSeq: eventSeq, unreadRequestSeqs: [eventSeq] } };
    await bell.flush("root", "root");
    assert.equal(queue.size, 0, status);
    assert.deepEqual(root.pendingNotifications, []);
    assert.deepEqual(root.criticalAlerts, []);
    assert.equal(root.deliveryState[deliveryKey].firstUnreadRequestSeq, undefined);
    assert.equal(root.deliveryState[deliveryKey].unreadRequestSeqs, undefined);
    assert.partialDeepStrictEqual(root.journal!.events.at(-1), { deliveryStatus: "suppressed", summary: "STALE_INTENT" });
  }
});

test("one active blocked seat keeps the parent wake valid, with a second state check after freeze", async t => {
  for (const resumed of [false, true]) {
    const root = pool();
    const { bell, queue, deps } = host(t, root);
    deferBlocker(root);
    root.board.tasks[0].status = "in_progress";
    const seat = root.board.claims![0];
    seat.status = "blocked";
    const inspect = deps.inspectAgentState;
    let checks = 0;
    deps.inspectAgentState = async id => {
      if (++checks === 2 && resumed) seat.status = "in_progress";
      return inspect(id);
    };
    await bell.flush("root", "root");
    assert.equal(queue.size, resumed ? 0 : 1);
    if (resumed) {
      assert.deepEqual(root.pendingNotifications, []);
      assert.deepEqual(root.criticalAlerts, []);
      assert.equal(root.journal!.events.at(-1)?.summary, "STALE_INTENT");
    } else assert.match([...queue.values()][0].text, /任务受阻/);
  }
});

test("a compacted blocker and a detached parent fallback cannot revive after unblocking", async t => {
  const root = legacy();
  root.peerWakeEnabled = true;
  root.board = structuredClone(root.board);
  const { bell, queue } = host(t, root);
  const { eventSeq } = deferBlocker(root);
  const alert = stageSwarmParentAlert(root, root, {
    ticket: root.reservations[0], kind: "task_stalled", progressEpoch: eventSeq, lastErrorCode: "TASK_BLOCKED",
  }, 8)!;
  root.criticalAlerts = [];
  root.pendingNotifications = [{ fromSeq: eventSeq, throughSeq: eventSeq, needsResync: true }];
  root.board.tasks[0].status = "in_progress";
  await bell.flush("root", "root");
  await bell.flush("root", "root");
  assert.equal(queue.size, 0);
  assert.deepEqual(root.pendingNotifications, []);
  assert.partialDeepStrictEqual(root.parentAlerts![0], {
    digest: alert.digest, status: "suppressed", lastErrorCode: "STALE_INTENT",
  });
});

test("a queued blocker is withdrawn if the task resumes before the Commander consumes it", async t => {
  const root = pool();
  const { bell, queue, withdrawals } = host(t, root);
  deferBlocker(root);
  const task = root.board.tasks[0];
  task.status = "blocked";
  await bell.flush("root", "root");
  assert.equal(queue.size, 1);
  const [id] = queue.keys();
  task.status = "in_progress";
  await bell.withdrawStaleQueuedMessages("root");
  assert.deepEqual(withdrawals, [id]);
  assert.equal(queue.size, 0);
});

test("a restored frozen blocker cannot retry after unblocking and journal eviction", async t => {
  const root = pool();
  const { bell, deps, queue, restart } = host(t, root);
  const { deliveryKey, eventSeq } = deferBlocker(root);
  root.board.tasks[0].status = "blocked";
  const send = deps.sendAgentMessage;
  deps.sendAgentMessage = async () => { throw new Error("TIMEOUT"); };
  await bell.flush("root", "root");
  assert.ok(root.deliveryState![deliveryKey].inFlightMessageId);
  deps.sendAgentMessage = send;
  const restored = await restart();
  root.board.tasks[0].status = "in_progress";
  root.journal = { seq: eventSeq, evictedThroughSeq: eventSeq, events: [] };
  root.criticalAlerts = [];
  root.pendingNotifications = [];
  await restored.flush("root", "root");
  assert.equal(queue.size, 0);
  assert.equal(root.deliveryState![deliveryKey].inFlightMessageId, null);
  assert.partialDeepStrictEqual(root.journal.events.at(-1), { deliveryStatus: "suppressed", summary: "STALE_INTENT" });
});

for (const end of ["drop_task", "read", "drop_during_send", "read_during_send", "close_during_send"] as const) {
  test("TURN_FAILED cannot surface after the commander's turn ends: " + end, async t => {
    const root = legacy();
    const { bell, deps, queue, withdrawals } = host(t, root);
    await bell.markTurnEnded("a", "failed", { rootId: "root", turnId: "failed-turn" });
    const id = root.parentAlerts![0].messageId;
    const deferredSeq = readSwarmJournal(root).seq;
    const settle = async () => {
      assert.match(queue.get(id)!.text, /这一轮失败了/);
      if (end === "close_during_send") {
        await bell.onAgentEnded("root", "a");
      } else if (end.startsWith("drop")) {
        archiveAndDrop(root);
        await bell.withdrawStaleQueuedMessages("root");
      } else await bell.markAgentRead("root", "root", deferredSeq);
    };
    if (end.endsWith("during_send")) {
      const send = deps.sendAgentMessage;
      deps.sendAgentMessage = async (...args) => {
        await send(...args);
        await settle();
      };
    }
    await bell.flush("root", "root");
    if (!end.endsWith("during_send")) await settle();
    assert.deepEqual(withdrawals, [id]);
    assert.equal(queue.size, 0);
    await bell.markTurnEnded("root", "completed", { rootId: "root" });
    await bell.flush("root", "root");
    assert.equal(queue.size, 0);
    assert.deepEqual(withdrawals, [id]);
  });
}

async function acceptedBeforeCrash(t: TestContext, status: "frozen" | "outcome_unknown") {
  const root = legacy();
  const fixture = host(t, root);
  await fixture.bell.markTurnEnded("a", "failed", { rootId: "root", turnId: "failed" });
  const alert = root.parentAlerts![0];
  Object.assign(alert, {
    status, frozenRecipientId: alert.recipientId, frozenSourceAgentId: alert.sourceAgentId,
    sendAttempted: status === "frozen" ? true : undefined, throughSeq: readSwarmJournal(root).seq,
  });
  fixture.queue.set(alert.messageId, { recipient: "root", text: alert.frozenText! });
  const restored = await fixture.restart();
  return { ...fixture, root, restored, id: alert.messageId };
}

for (const status of ["frozen", "outcome_unknown"] as const) {
  for (const trigger of ["probe", "archive", "closed source", "archived root", "read", "drop"] as const) {
    test("draining parent alert " + status + " after restart: " + trigger, async t => {
      const { root, restored, id, deps, queue, withdrawals } = await acceptedBeforeCrash(t, status);
      root.board = { ...root.board, status: "draining" };
      deps.readRootState = () => root;
      const probes: string[] = [];
      deps.listReceiptIds = async recipient => {
        probes.push(recipient);
        return new Set(queue.keys());
      };
      if (trigger === "archive") await restored.onAgentEnded("root", "a");
      if (trigger === "closed source") root.members[1].status = "closed";
      if (trigger === "archived root") root.members = [{ ...parent, archived: true }, root.members[1]];
      if (trigger === "read") await restored.markAgentRead("root", "root", readSwarmJournal(root).seq);
      if (trigger === "drop") archiveAndDrop(root);
      await restored.settleDraining("root");
      const valid = trigger === "probe";
      assert.deepEqual(probes, valid ? ["root"] : []);
      assert.deepEqual(withdrawals, valid ? [] : [id]);
      assert.equal(queue.has(id), valid);
      assert.equal(root.parentAlerts![0].status, valid ? "settled" : "suppressed");
    });
  }

  test("cold attempted alert persists withdrawal across a second restart on Root close: " + status, async t => {
    const { root, restored, id, deps, queue, withdrawals, restart } = await acceptedBeforeCrash(t, status);
    const withdraw = deps.withdrawAgentMessage;
    const attempts: string[] = [];
    deps.withdrawAgentMessage = async (_, messageId) => {
      if (root.parentAlerts![0].queuedReceiptPending) attempts.push(messageId);
      throw new Error("temporarily unavailable");
    };
    await restored.onAgentEnded("root", "root");
    assert.deepEqual(attempts, [id]);
    assert.equal(root.parentAlerts![0].status, "suppressed");
    assert.equal(queue.has(id), true);
    await restored.dispose();
    deps.withdrawAgentMessage = withdraw;
    const next = await restart();
    await next.withdrawStaleQueuedMessages("root");
    await next.flush("root", "root");
    assert.deepEqual(withdrawals, [id]);
    assert.equal(queue.size, 0);
    assert.equal(root.parentAlerts![0].queuedReceiptPending, false);
  });
}

for (const reason of ["source gone", "root archived", "task dropped", "task settled", "current"] as const) {
  test("cold receipt rechecks the original TURN_FAILED before accepting: " + reason, async t => {
    const { root, restored, id, deps, queue, withdrawals } = await acceptedBeforeCrash(t, "frozen");
    if (reason === "source gone") root.members = [parent];
    if (reason === "root archived") {
      deps.inspectAgentState = async () => ({ status: "archived", queue: { held: false, items: [{ id }] } });
    }
    if (reason === "task dropped") archiveAndDrop(root);
    if (reason === "task settled") await restored.onTaskSettled("root", spec.taskId, 1);
    await restored.flush("root", "root");
    await restored.withdrawStaleQueuedMessages("root");
    const valid = reason === "current";
    assert.deepEqual(withdrawals, valid ? [] : [id]);
    assert.equal(queue.has(id), valid);
    assert.equal(root.parentAlerts![0].status, valid ? "settled" : "suppressed");
    assert.equal(root.parentAlerts![0].queuedReceiptPending, valid);
    assert.equal(readSwarmJournal(root).events.some(event => event.deliveryStatus === "queued"), valid);
  });
}

test("cold onTaskSettled withdraws only the original seat and retries a failed receipt patch without resending", async t => {
  const root = pool();
  const { bell, deps, queue, withdrawals, restart } = host(t, root);
  const [first, sibling] = root.board.claims!;
  await bell.markTurnEnded(first.agentId, "failed", { rootId: "root", turnId: "failed", claimId: first.claimId });
  await bell.flush("root", "root");
  const alert = root.parentAlerts![0];
  assert.equal(alert.queuedReceiptPending, true);
  const restored = await restart();
  await restored.onTaskSettled("root", spec.taskId, 1, sibling.claimId);
  assert.ok(queue.has(alert.messageId));
  const commit = deps.commitRootPatch;
  deps.commitRootPatch = () => ({ ok: false });
  await restored.onTaskSettled("root", spec.taskId, 1, first.claimId);
  assert.equal(queue.size, 0);
  assert.equal(root.parentAlerts![0].queuedReceiptPending, true);
  deps.commitRootPatch = commit;
  await restored.withdrawStaleQueuedMessages("root");
  assert.equal(root.parentAlerts![0].queuedReceiptPending, false);
  assert.deepEqual(withdrawals, [alert.messageId]);
});

for (const outcome of ["not_found", "expired"]) {
  test("a cold parent alert receipt retires after " + outcome, async t => {
    const root = legacy();
    const { bell, deps, queue, restart } = host(t, root);
    await bell.markTurnEnded("a", "failed", { rootId: "root", turnId: "failed" });
    await bell.flush("root", "root");
    const { messageId, throughSeq } = root.parentAlerts![0];
    if (outcome === "expired") deps.now = () => 10 + SWARM_SNAPSHOT_RETENTION_MS;
    const restored = await restart();
    queue.delete(messageId);
    const ids: string[] = [];
    deps.withdrawAgentMessage = async (_, id) => {
      ids.push(id);
      return { withdrawn: false, reason: "not_found" };
    };
    await restored.onBoardRead("root", "root", throughSeq!);
    await restored.withdrawStaleQueuedMessages("root");
    assert.equal(root.parentAlerts![0].queuedReceiptPending, false);
    assert.deepEqual(ids, outcome === "expired" ? [] : [messageId]);
  });
}

function submitSeat(root: SwarmDoorbellRoot, agentId: string) {
  const previousBoard = root.board;
  const worker = root.workerPool!.workers.find(worker => worker.agentId === agentId)!;
  const claim = previousBoard.claims!.find(claim => claim.agentId === agentId)!;
  const actor = { ...scope, agentId, roleId: worker.roleId, bound: true };
  root.board = ok(updateSwarmClaim(previousBoard, {
    actor, operationId: "done-" + agentId, nowMs: 6, status: "done", evidence: "Verified",
    claimId: claim.claimId, claimVersion: claim.version,
  }, { worker, workerEpoch: claim.workerEpoch })).board;
  const released = transitionPoolWorker(worker, { expectedWorkerVersion: worker.workerVersion, state: "idle", nowMs: 6 });
  assert.ok(released.ok);
  Object.assign(worker, released.worker);
  root.members = root.members.map(member => member.agentId === agentId ? {
    ...member, taskId: undefined, attempt: undefined, claimId: undefined, slotAttempt: undefined,
  } : member);
  return previousBoard;
}

test("resident completion routes survive release of the last seat and reject stale or unrelated workers", async t => {
  const root = pool();
  submitSeat(root, "a");
  const previousBoard = submitSeat(root, "b");
  const update = { ...root, previousBoard, actorAgentId: "b", action: "update" as const, taskId: spec.taskId };
  assert.equal(root.board.tasks[0].status, "done");
  assert.equal(memberFor(root, "b")?.claimId, undefined);
  const result = computeSwarmWakeRoutes(update);
  assert.ok(result.ok);
  assert.equal(result.routes.length, 1);
  assert.partialDeepStrictEqual(result.routes[0], {
    targetAgentId: parent.agentId, taskId: spec.taskId, attempt: 1, wakeReason: "completion", peerWakeRequired: false,
  });
  for (const actorAgentId of ["idle", "a"]) {
    assert.equal(computeSwarmWakeRoutes({ ...update, actorAgentId }).ok, false);
  }
  const { bell, queue, restart } = host(t, root);
  root.journal = appendSwarmEvents(readSwarmJournal(root), [{
    kind: "status_changed", taskId: spec.taskId, attempt: 1, toStatus: "done", actorAgentId: "b",
  }], { atMs: 6, revision: root.board.revision });
  const { deliveryKey, taskId, attempt, wakeReason, peerWakeRequired } = result.routes[0];
  const intent = { deliveryKey, taskId, attempt, wakeReason, peerWakeRequired, actorAgentId: "b", fromSeq: 1, throughSeq: 1 };
  for (const actorAgentId of ["idle", "a"]) {
    root.pendingNotifications = [{ ...intent, actorAgentId }];
    await bell.flush("root", "root");
    assert.equal(queue.size, 0);
  }
  root.pendingNotifications = [intent];
  const restored = await restart();
  await restored.flush("root", "root");
  assert.deepEqual([...queue.values()].map(item => item.recipient), ["root"]);
  assert.deepEqual(root.pendingNotifications, []);
});

for (const state of ["sleeping", "retired", "retired after freeze"]) {
  test("a settled completion survives restart with the sender " + state, async t => {
    const root = pool();
    submitSeat(root, "a");
    submitSeat(root, "b");
    const { bell, deps, queue, restart } = host(t, root);
    const deliveryKey = swarmMemberDeliveryKey(parent);
    const source = { taskId: spec.taskId, attempt: 1, actorAgentId: "b" };
    root.journal = appendSwarmEvents(readSwarmJournal(root), [{ ...source, kind: "status_changed", toStatus: "done" }],
      { atMs: 6, revision: root.board.revision });
    root.pendingNotifications = [{ ...source, deliveryKey, fromSeq: 1, throughSeq: 1,
      wakeReason: "completion", peerWakeRequired: false }];
    let messageId: string | undefined;
    if (state === "retired after freeze") {
      const send = deps.sendAgentMessage;
      deps.sendAgentMessage = async () => { throw new Error("TIMEOUT"); };
      await bell.flush("root", "root");
      messageId = root.deliveryState![deliveryKey].inFlightMessageId!;
      assert.ok(messageId);
      deps.sendAgentMessage = send;
      deps.now = () => 60_010;
    }
    root.members = [parent];
    if (state !== "sleeping") root.workerPool!.workers = [];
    await bell.onAgentEnded("root", "b");
    const restored = await restart();
    await restored.flush("root", "root");
    assert.deepEqual([...queue.values()].map(row => row.recipient), ["root"]);
    if (messageId) assert.ok(queue.has(messageId));
    assert.deepEqual(root.pendingNotifications, []);
    await restored.onAgentEnded("root", "b");
    assert.equal(queue.size, 1);
  });
}

test("peerWake off admits authenticated assignments for resident and idle workers with background commands", async t => {
  const root = pool();
  const { bell, deps, queue, restart, withdrawals } = host(t, root);
  const inspect = deps.inspectAgentState;
  deps.inspectAgentState = async id => Object.assign((await inspect(id))!, { backgroundWork: { count: 1, runningCount: 1 } });
  const post = computeSwarmWakeRoutes({
    ...root, actorAgentId: "root", action: "post", messageKind: "mention", toTaskId: spec.taskId,
  });
  assert.ok(post.ok);
  assert.deepEqual(post.routes, []);
  root.journal = appendSwarmEvents(readSwarmJournal(root), [{ kind: "pool_changed" }], { revision: 1, atMs: 5 });
  for (const id of ["a", "idle"]) {
    const target = memberFor(root, id)!;
    const request = { ...root, action: "assignment" as const, actorAgentId: "root",
      workerId: target.workerId!, workerEpoch: target.workerEpoch!, claimId: target.claimId };
    assert.equal(computeSwarmWakeRoutes({ ...request, workerEpoch: 6 }).ok, false);
    assert.equal(computeSwarmWakeRoutes({ ...request, actorAgentId: "b" }).ok, false);
    const result = computeSwarmWakeRoutes(request);
    assert.ok(result.ok);
    const [{ channel, deliveryKey, wakeReason, peerWakeRequired, taskId, attempt }] = result.routes;
    assert.equal(channel, "assignment");
    root.pendingNotifications = [{ deliveryKey, wakeReason, peerWakeRequired, taskId, attempt,
      actorAgentId: "root", fromSeq: 1, throughSeq: 1 }];
    await bell.flush("root", id, { deliveryKey });
  }
  assert.deepEqual([...queue.values()].map(item => item.recipient), ["a", "idle"]);
  const key = swarmMemberDeliveryKey(memberFor(root, "a")!);
  const [queued] = root.deliveryState![key].queuedWithdrawals!;
  const restored = await restart();
  await restored.onBoardRead("root", "a", 1, key);
  assert.deepEqual(withdrawals, [queued.messageId]);
  assert.equal(root.deliveryState![key].queuedWithdrawals, undefined);
  assert.deepEqual([...queue.values()].map(item => item.recipient), ["idle"]);
});

test("toTaskId freezes all seats and rejects a successor with the same host agent", () => {
  const root = pool();
  const post = { ...root, peerWakeEnabled: true, actorAgentId: "root", action: "post" as const,
    messageKind: "mention" as const, toTaskId: spec.taskId };
  const result = computeSwarmWakeRoutes(post);
  assert.ok(result.ok);
  assert.deepEqual(result.toAgentIds, ["a", "b"]);
  assert.equal(new Set(result.routes.map(item => item.deliveryKey)).size, 2);
  assert.deepEqual(result.recipientBindings?.map(item => item.claimId), root.board.claims?.map(item => item.claimId));
  const message = { messageId: "msg", authorAgentId: "root", authorRoleId: "commander", kind: "mention" as const,
    revision: 5, createdAtMs: 6, summary: "private", body: "private", toAgentIds: result.toAgentIds, toTaskId: spec.taskId,
    toTaskIds: [], toRoleIds: [], recipientBindings: result.recipientBindings };
  root.board.messages.push(message);
  assert.equal(projectVisibleSwarmMessages(root, "a").length, 1);
  assert.equal(projectVisibleSwarmMessages(root, "idle").length, 0);
  assert.equal(memberFor(root, "a", root.board.claims![1].claimId), undefined);
  const original = root.board.claims![0];
  const next = { ...original, claimId: "replacement", slotAttempt: 2 };
  root.board.claims![0] = next;
  Object.assign(root.board.tasks[0].slots![0], { claimId: next.claimId, slotAttempt: 2 });
  Object.assign(root.members[1], { claimId: next.claimId, slotAttempt: 2 });
  assert.ok(memberFor(root, "a", next.claimId));
  assert.equal(projectVisibleSwarmMessages(root, "a").length, 0);
  const later = computeSwarmWakeRoutes({ ...post, messageId: message.messageId });
  assert.ok(later.ok);
  assert.deepEqual(later.routes.map(item => item.targetAgentId), ["b"]);
});

test("legacy recipients keep their assignment proof through pool receipt eviction and restart", () => {
  const root = pool();
  root.board = ok(postSwarmMessage(root.board, {
    actor: commander, operationId: "post", kind: "mention", nowMs: 5, summary: "instructions", body: "private",
    toRoleIds: ["backend"],
  }, ["a", "b"])).board;
  const actor = { ...commander, agentId: "a", roleId: "backend" };
  const worker = root.workerPool!.workers[0];
  const claimId = root.board.claims![0].claimId;
  const progress = (version: number) => ({
    actor, operationId: "progress-" + version, claimId, claimVersion: version,
    nowMs: 10 + version, status: "in_progress" as const,
  });
  const context = { worker, workerEpoch: 7 };
  for (let version = 1; version <= MAX_SWARM_RECENT_POOL_RECEIPTS + 5; version++) {
    root.board = ok(updateSwarmClaim(root.board, progress(version), context)).board;
  }
  root.board = ok(parseSwarmBoardSnapshot(ok(serializeSwarmBoardSnapshot(root.board)).json)).board;
  assert.equal(Object.keys(root.board.poolOperationDigests!).length, MAX_SWARM_RECENT_POOL_RECEIPTS + 3);
  assert.equal(projectVisibleSwarmMessages(root, "a").length, 1);
  assert.equal(projectVisibleSwarmMessages(root, "b").length, 1);
  assert.deepEqual(updateSwarmClaim(root.board, progress(1), context), {
    ok: false, code: "VERSION_CONFLICT", retry: "read", currentStatus: "in_progress",
    expected: { name: "claimVersion", current: MAX_SWARM_RECENT_POOL_RECEIPTS + 6 },
  });
  const replay = ok(enqueueSwarmTasks(root.board, {
    actor: commander, operationId: "enqueue", nowMs: 300,
    tasks: [{ ...spec, claimMode: "collaborative", maxParticipants: 2, settlement: "quorum", quorum: 2 }],
  }));
  assert.equal(replay.replayed, true);
  assert.equal(replay.board.tasks.length, 1);
});

test("snapshots with only agent IDs need a matching claim receipt predating the private message", () => {
  const root = pool();
  const posted = ok(postSwarmMessage(root.board, {
    actor: commander, operationId: "post", kind: "mention", nowMs: 5, summary: "instructions", body: "private",
    toRoleIds: ["backend"],
  }, ["a", "b"]));
  const saved = ok(serializeSwarmBoardSnapshot(posted.board));
  root.board = ok(parseSwarmBoardSnapshot(saved.json)).board;
  assert.equal(projectVisibleSwarmMessages(root, "a").length, 1);
  const earlier = { ...root.board.messages[0], revision: 1 };
  root.board = { ...root.board, messages: [earlier] };
  assert.equal(projectVisibleSwarmMessages(root, "a").length, 0);
});

test("a replaceable exit is quiet, exhausted quorum and write holders alert despite live siblings", async t => {
  const root = pool();
  const { bell, queue } = host(t, root);
  const claim = root.board.claims![0];
  const ticket = swarmClaimTicket(root, claim)!;
  const input = { kind: "agent_exited_unsubmitted" as const, ticket };
  assert.deepEqual(computeSwarmEndedAlerts({ ...root, actorAgentId: "a" }), []);
  assert.equal(stageSwarmParentAlert(root, root, input, 5), undefined);
  const slot = root.board.tasks[0].slots![0];
  slot.retries = 2;
  assert.equal(computeSwarmEndedAlerts({ ...root, actorAgentId: "a" }).length, 1);
  const alert = stageSwarmParentAlert(root, root, input, 6);
  assert.ok(alert);
  assert.equal(stageSwarmParentAlert(root, root, input, 7), undefined);
  slot.retries = 0;
  claim.writePaths = ["src/index.ts"];
  assert.equal(computeSwarmEndedAlerts({ ...root, actorAgentId: "a" }).length, 1);
  root.reservations = [{ ...legacy().reservations[0], boundAgentId: "b", dispatchId: "other" }];
  await bell.flush("root", "root");
  assert.ok(queue.has(alert.messageId));
  root.board.claims!.shift();
  await bell.withdrawStaleQueuedMessages("root");
  assert.equal(queue.size, 0);
});

test("reusing a resident and permission ID withdraws only the previous claim's approval", async t => {
  const root = pool();
  const state = { ...root, ...scope, runGeneration: scope.generation, reconciled: true, corrupted: false };
  const store = {
    getState: () => state,
    listLoadedRoots: () => [state],
    async mutateRoot(_server: string, _root: string, apply: (snapshot: SwarmRootRuntimeState) => SwarmRootPatch | null) {
      const patch = apply(state as unknown as SwarmRootRuntimeState);
      if (patch) Object.assign(state, patch);
      return { ok: true, state };
    },
  } as unknown as SwarmStore;
  const request: SwarmPermissionRequest = {
    id: "same", kind: "tool", name: "read", input: {}, provider: "codex", actions: [],
  };
  const markers = buildSwarmWorkerMarkers({ ...scope, workerId: "worker-a", depth: 1, createNonce: "live" });
  const child = {
    id: "a", parentAgentId: "root", pendingPermissions: [request], labels: markers.labels,
    metadata: { ...markers.metadata, [PLUGIN_ID + ".swarm-worker-epoch"]: "7" },
  };
  const queue = new Set<string>();
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    agents: { ref: (id: string) => ({
      address: { serverId: "local" },
      refresh: async () => ({ agent: id === "a" ? child : { id, status: "idle" } }),
      send: async (_text: string, options: { messageId: string }) => { queue.add(options.messageId); },
      queue: { withdraw: async (key: string) => ({ withdrawn: queue.delete(key) }) },
    }) },
  } as unknown as HostPaseoApi;
  const alerts = new SwarmPermissionAlerts(store, new AbortController().signal, () => {});
  t.after(() => alerts.dispose());
  const first = { ...root.board.claims![0] };
  await alerts.handle(paseo, child, request, first);
  const [id] = queue;
  assert.ok(id);
  const next = { ...first, claimId: "another" };
  state.board.claims![0] = next;
  state.board.tasks[0].slots![0].claimId = next.claimId;
  await alerts.handle(paseo, child, request, next);
  await alerts.flush();
  assert.equal(queue.has(id), false);
  assert.equal(queue.size, 1);
  await alerts.handle(paseo, child, request.id, first);
  await alerts.handle(paseo, child, request.id, { ...next, workerEpoch: 6 });
  assert.equal(queue.size, 1);
  await alerts.handle(paseo, child, request.id, next);
  assert.equal(queue.size, 0);
});

test("a stale turn probe and failed after cannot pause the next resident assignment", async t => {
  const root = pool();
  const { bell } = host(t, root);
  const claim = root.board.claims![0];
  const current = { claimId: claim.claimId, workerEpoch: claim.workerEpoch };
  let same = true;
  const paseo = { agents: { ref: () => ({ address: { serverId: "local" }, timeline: {
    async refetch() {
      same = false;
      return { agentId: "a", projection: "projected", entries: [
        { turnId: "turn", item: { type: "assistant_message", text: "API Error: 503" } },
      ] };
    },
  } }) } } as unknown as HostPaseoApi;
  const probe = { paseo, agentId: "a", serverId: "local", turnId: "turn", ...current };
  assert.deepEqual(await detectSwarmTurnErrorOutput({ ...probe, isCurrent: () => same }), { detected: false });
  assert.deepEqual(await detectSwarmTurnErrorOutput(probe), { detected: true, code: "upstream_5xx", ...current });
  await bell.markTurnEnded("a", "failed", { rootId: "root", ...current, workerEpoch: 6 });
  const key = swarmMemberDeliveryKey(root.members[1]);
  assert.deepEqual(root.deliveryState?.[key] ?? initialSwarmDeliveryState(0), initialSwarmDeliveryState(0));
  await bell.markTurnEnded("a", "failed", { rootId: "root", ...current });
  assert.equal(root.deliveryState?.[key]?.pausedReason, "turn_failed");
  assert.equal(root.parentAlerts?.length, 1);
});
