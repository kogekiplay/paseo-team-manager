import assert from "node:assert/strict";
import { test } from "node:test";
import { claimSwarmPoolTask } from "../../shared/swarm-assignment.ts";
import { createSwarmBoard, registerSwarmTasks, type SwarmTask } from "../../shared/swarm-board.ts";
import { buildSwarmBrief } from "../../shared/swarm-brief.ts";
import { SwarmReservationSchema } from "../../shared/swarm-capacity.ts";
import { SWARM_DOORBELL_LIMITS as limits } from "../../shared/swarm-routing.ts";
import { initialSwarmDeliveryState, type SwarmDispatchJob } from "../../shared/swarm-runtime-state.ts";
import { enqueueSwarmTasks } from "../../shared/swarm-task-pool.ts";
import { swarmMemberDeliveryKey } from "../swarm-doorbell.ts";
import { evaluateSwarmStall, isAllSwarmTasksTerminal, nextStallDeadlineMs, type SwarmStallInput } from "../swarm-stall.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const commander = { ...scope, agentId: "root", roleId: "commander", bound: true };
const due = 2 + limits.stallAfterMs;

function fixture(pool = false): SwarmStallInput {
  const create = createSwarmBoard({ ...scope, nowMs: 1 });
  assert.ok(create.ok);
  const register = pool ? enqueueSwarmTasks : registerSwarmTasks;
  const plan = register(create.board, {
    actor: commander, nowMs: 2, operationId: "plan",
    tasks: [{ taskId: "T", roleId: "backend", title: "Review", goal: "Review work" }],
  });
  assert.ok(plan.ok);
  return {
    board: structuredClone(plan.board), swarmActive: true, reservations: [], nowMs: due,
    members: [{ ...commander, roleKind: "commander", parentAgentId: null, status: "idle",
      queue: { held: false, items: [] } }],
    pendingWakeupAgentIds: new Set(), activeTurnAgentIds: new Set(),
  };
}

function bind(input: SwarmStallInput, lead = false) {
  const task = input.board.tasks[0];
  task.status = "in_progress";
  task.allowLeadSpawn = lead;
  task.ownerAgentId = "worker";
  const binding = { ...scope, taskId: "T", roleId: "backend", dispatchId: "d", workspaceId: "ws", parentAgentId: "root" };
  input.members = [...input.members, {
    ...binding, provider: "codex", agentId: "worker", roleKind: lead ? "lead" : "worker",
    status: "idle", bound: true, attempt: 1, queue: { held: false, items: [] },
  }];
  input.reservations = [SwarmReservationSchema.parse({
    ...binding, depth: 1, status: "bound", boundAgentId: "worker", targetProvider: "codex", createdAtMs: 1,
    updatedAtMs: 2, expiresAtMs: 1000, isReuse: false,
  })];
  return input.members[1];
}

function job(phase: SwarmDispatchJob["phase"]): SwarmDispatchJob {
  return {
    ...scope, phase, taskId: "T", attempt: 1, dispatchId: "d", parentAgentId: "root", roleId: "backend",
    provider: "codex", operationId: "plan", model: "model", targetWorkspaceId: null, branchName: null,
    preallocatedAgentId: "worker", workspaceIdempotencyKey: "work", agentIdempotencyKey: "agent",
    initialMessageId: "message", configDigest: "0".repeat(64), policyVersion: 1, deliveryOwner: "doorbell",
    errorCode: null, phaseUpdatedAtMs: 1, recoveryCount: 0,
  };
}

function quiet(input: SwarmStallInput) {
  const result = evaluateSwarmStall(input);
  assert.equal(result.actor, null);
  assert.equal(result.stallState.reminderCount, 0);
}

test("1–3: requires enabled active run and work or pending Root approval", () => {
  const input = fixture();
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "root");
  quiet({ ...input, swarmActive: false });
  for (const status of ["completed", "draining"] as const) quiet({ ...input, board: { ...input.board, status } });
  quiet({ ...input, board: { ...input.board, tasks: [] } });
  for (const status of ["done", "failed"] as const) {
    const terminal = { ...input, board: { ...input.board, tasks: [{ ...input.board.tasks[0], status }] } };
    assert.partialDeepStrictEqual(evaluateSwarmStall(terminal).actor, { agentId: "root", reason: "review" });
  }
  quiet({ ...input, board: { ...input.board, briefMode: "required" } });
  const brief = buildSwarmBrief({ brief: "Goal", briefApproval: "required" }, "root", 1);
  assert.deepEqual(evaluateSwarmStall({ ...input, board: { ...input.board, brief } }).actor,
    { agentId: "root", reason: "review" });
});

test("background commands prevent a worker stall, a command on the commander allows reminders", () => {
  const input = fixture();
  const worker = bind(input);
  const root = input.members[0];
  for (const backgroundWork of [{ count: 1 }, { count: 2, runningCount: 1, heartbeatCount: 1 }]) {
    quiet({ ...input, members: [root, { ...worker, backgroundWork }] });
    const members = [{ ...root, backgroundWork }, worker];
    assert.equal(evaluateSwarmStall({ ...input, members }).actor?.agentId, worker.agentId);
  }
  worker.backgroundWork = { count: 1, runningCount: 0, heartbeatCount: 1 };
  assert.equal(evaluateSwarmStall(input).actor?.agentId, worker.agentId);
});

test("4–5: active turns, queues and permissions on any member veto the reminder", () => {
  const input = fixture();
  bind(input);
  assert.equal(evaluateSwarmStall(input).actor?.reason, "continue_work");
  quiet({ ...input, activeTurnAgentIds: new Set(["worker"]) });
  for (const activity of [
    { status: "running" }, { status: "initializing" }, { isBusy: true }, { pendingPermissions: [{}] },
    { nextTurnPending: true }, { activeTurn: {} }, { waitingOn: 1 }, { localWaitingOn: 1 },
    { queue: { held: true, items: [] } }, { queue: { held: false, items: [{ id: "queued" }] } },
  ]) {
    for (const index of [0, 1]) {
      const members = [...input.members];
      members[index] = { ...members[index], ...activity };
      quiet({ ...input, members });
    }
  }
  quiet({ ...input, refreshFailed: true });
  assert.ok(nextStallDeadlineMs({ ...input, refreshFailed: true })! > input.nowMs);
  quiet({ ...input, members: [input.members[1]] });
  const foreign = { ...input.members[1], agentId: "foreign", generation: 2, status: "running" };
  assert.ok(evaluateSwarmStall({ ...input, members: [...input.members, foreign] }).actor);
});

test("only an unassigned resident's wait can be skipped when another actor needs a reminder", () => {
  const input = fixture(true);
  const actor = { ...scope, agentId: "resident", roleId: "backend", bound: true };
  const binding = { ...scope, agentId: actor.agentId, roleId: actor.roleId, parentAgentId: "root",
    provider: "codex", workspaceId: "main", workerId: "worker" };
  const resident = { ...binding, workerEpoch: 1, roleKind: "worker" as const, status: "idle", bound: true,
    queue: { held: false, items: [] } };
  const worker = { ...binding, state: "idle" as const, assignment: null, model: "main", workerVersion: 1,
    createdAtMs: 1, updatedAtMs: 1, idleSinceMs: 1 };
  input.workerPool = { ...scope, poolVersion: 1, desiredByRole: { backend: 1 }, workers: [worker], leases: [] };
  const root = input.members[0];
  input.members = [root, resident];
  assert.equal(evaluateSwarmStall(input).triggerScheduler, true);
  for (const wait of [{ waitingOn: 1 }, { localWaitingOn: 1 }, { waitingOn: 1, localWaitingOn: 2 }]) {
    const waiting = { ...resident, ...wait };
    const result = evaluateSwarmStall({ ...input, members: [root, waiting] });
    assert.equal(result.triggerScheduler, undefined);
    assert.deepEqual(result.actor, { agentId: "root", reason: "dispatch_ready", taskId: "T" });
    for (const activity of [
      { status: "running" }, { isBusy: true }, { activeTurn: {} }, { nextTurnPending: true },
      { queue: { held: true, items: [] } }, { queue: { held: false, items: [{ id: "queued" }] } },
      { pendingPermissionsCount: 1 }, { backgroundWork: { count: 1 } },
    ]) quiet({ ...input, members: [root, { ...waiting, ...activity }] });
  }
  const assigned = claimSwarmPoolTask(input.board, { actor, operationId: "take", nowMs: 3 }, { worker, workerEpoch: 1 });
  assert.ok(assigned.ok && assigned.claim);
  input.board = assigned.board;
  input.nowMs++;
  const assignment = { taskId: "T", attempt: 1 };
  input.workerPool.workers[0] = { ...worker, state: "assigned", assignment, idleSinceMs: null };
  const owner = { ...resident, ...assignment, claimId: assigned.claim.claimId };
  input.members = [root, owner];
  assert.equal(evaluateSwarmStall(input).actor?.agentId, owner.agentId);
  quiet({ ...input, members: [root, { ...owner, waitingOn: 1 }] });
  quiet({ ...input, members: [root, { ...owner, localWaitingOn: 1 }] });
});

test("6: merge windows, pending deliveries and frozen sends block even before host start", () => {
  const input = fixture();
  quiet({ ...input, pendingWakeupAgentIds: new Set(["root"]) });
  const deliveryKey = swarmMemberDeliveryKey(input.members[0]);
  quiet({ ...input, pendingNotifications: [{ deliveryKey, fromSeq: 1, throughSeq: 2, wakeReason: "mention" }] });
  quiet({ ...input, deliveryState: { [deliveryKey]: { ...initialSwarmDeliveryState(0),
    inFlightThroughSeq: 2, inFlightMessageId: "in-flight", inFlightPayloadHash: "0".repeat(64) } } });
  const acknowledged = { ...input, deliveryState: { [deliveryKey]: initialSwarmDeliveryState(2) } };
  assert.ok(evaluateSwarmStall({ ...acknowledged,
    pendingNotifications: [{ deliveryKey, fromSeq: 1, throughSeq: 2, wakeReason: "mention" }] }).actor);
});

test("7: only current, in-flight dispatch jobs and live reservation leases veto", () => {
  const input = fixture();
  for (const phase of ["staged", "provisioning", "workspace_ready", "creating", "bound", "queued", "outcome_unknown"] as const) {
    quiet({ ...input, dispatchJobs: [job(phase)] });
  }
  for (const phase of ["started", "manual", "failed", "cancelled", "waiting_dependency"] as const) {
    assert.ok(evaluateSwarmStall({ ...input, dispatchJobs: [job(phase)] }).actor);
  }
  assert.ok(evaluateSwarmStall({ ...input, dispatchJobs: [{ ...job("creating"), attempt: 2 }] }).actor);
  assert.ok(evaluateSwarmStall({ ...input, dispatchJobs: [{ ...job("creating"), generation: 2 }] }).actor);
  const reservation = SwarmReservationSchema.parse({ ...scope, taskId: "T", roleId: "backend", dispatchId: "d",
    workspaceId: "ws", parentAgentId: "root", depth: 1, status: "reserved", targetProvider: "codex",
    createdAtMs: 1, updatedAtMs: 2, expiresAtMs: due + 100, isReuse: false });
  input.reservations = [reservation];
  quiet(input);
  assert.equal(nextStallDeadlineMs(input), reservation.expiresAtMs);
  assert.ok(evaluateSwarmStall({ ...input, nowMs: reservation.expiresAtMs }).actor);
});

test("8: Desktop QA lock holders and waiters are exempt only in this Swarm", () => {
  const input = fixture();
  bind(input);
  for (const field of ["desktopLockAgentIds", "desktopQueueAgentIds"] as const) {
    quiet({ ...input, [field]: new Set(["root"]) });
    quiet({ ...input, [field]: new Set(["worker"]) });
    assert.ok(evaluateSwarmStall({ ...input, [field]: new Set(["other"]) }).actor);
  }
});

test("9–10: one future watchdog deadline, three reminders per progress epoch, no mutation or reset on journal activity", () => {
  const input = fixture();
  input.nowMs--;
  const before = structuredClone(input);
  quiet(input);
  assert.equal(nextStallDeadlineMs(input), due);
  assert.deepEqual(input, before);
  input.nowMs++;
  for (let count = 1; count <= 3; count++) {
    const result = evaluateSwarmStall(input);
    assert.equal(result.actor?.reason, "dispatch_ready");
    assert.equal(result.stallState.reminderCount, count);
    assert.equal(result.stallState.paused, count === 3);
    assert.equal(result.nextDeadlineMs, count === 3 ? null : input.nowMs + limits.stallAfterMs);
    input.stallState = result.stallState;
    assert.equal(evaluateSwarmStall(input).actor, null);
    input.nowMs += limits.stallAfterMs;
    input.board.updatedAtMs = input.nowMs;
    input.board.revision++;
  }
  assert.equal(evaluateSwarmStall(input).actor, null);
  const reset = evaluateSwarmStall({ ...input, lastProgressAtMs: input.nowMs, lastProgressEventSeq: 5 });
  assert.equal(reset.stallState.paused, false);
  assert.equal(reset.stallState.reminderCount, 0);
  assert.equal(reset.nextDeadlineMs, input.nowMs + limits.stallAfterMs);
  assert.equal(reset.actor, null);
  input.board.tasks[0].lastProgressAtMs = input.nowMs;
  quiet(input);
  assert.equal(evaluateSwarmStall({ ...input, nowMs: input.nowMs + limits.stallAfterMs }).stallState.reminderCount, 1);
});

test("Lead aggregation precedes Root review, while unassigned or blocked children need Root coordination", () => {
  const input = fixture();
  const lead = bind(input, true);
  const task = input.board.tasks[0];
  const child = { ...task, taskId: "child", parentTaskId: "T", ownerAgentId: null, allowLeadSpawn: false,
    status: "pending" as const };
  input.board.tasks.push(child);
  input.board.contracts.push({ contractKey: "api", version: 1, title: "API", body: "proposal", breaking: false,
    proposedByAgentId: "worker", acceptedByAgentId: null, status: "proposed", revision: 1, createdAtMs: 1, updatedAtMs: 2 });
  const approval = { agentId: "root", reason: "review", contractKey: "api" };
  assert.deepEqual(evaluateSwarmStall(input).actor, approval);
  const proposal = input.board.contracts.pop()!;
  assert.deepEqual(evaluateSwarmStall(input).actor, { agentId: "root", reason: "dispatch_ready", taskId: "child" });
  input.board.tasks[1] = { ...child, status: "blocked", ownerAgentId: "helper", blocker: "review" };
  input.board.contracts.push(proposal);
  assert.deepEqual(evaluateSwarmStall(input).actor, approval);
  input.board.contracts.pop();
  assert.deepEqual(evaluateSwarmStall(input).actor, { agentId: "root", reason: "unblock_task", taskId: "child" });
  input.board.contracts.push(proposal);
  input.board.tasks.pop();
  assert.deepEqual(evaluateSwarmStall(input).actor, { agentId: "root", reason: "review", contractKey: "api" });
  input.board.contracts = [];
  input.board.tasks.push({ ...child, awaitingRedispatch: true, returnedBy: "helper" });
  assert.deepEqual(evaluateSwarmStall(input).actor, { agentId: "root", reason: "review", taskId: "child" });
  input.pausedAgentIds = new Set(["root"]);
  assert.ok(evaluateSwarmStall(input).uiOnly);
  input.pausedAgentIds = undefined;
  input.board.tasks[1] = { ...child, status: "done", ownerAgentId: "helper" };
  input.board.contracts.push(proposal);
  assert.deepEqual(evaluateSwarmStall(input).actor, { agentId: "worker", reason: "stalled_lead", taskId: "T" });
  input.board.tasks.pop();
  input.board.contracts.pop();
  assert.deepEqual(evaluateSwarmStall({ ...input, members: [input.members[0]] }).actor,
    { agentId: "root", reason: "orphan_task", taskId: "T" });
  task.allowLeadSpawn = false;
  lead.roleKind = "worker";
  assert.equal(evaluateSwarmStall(input).actor?.reason, "continue_work");
});

test("a paused or failed worker is never selected, and a stopped Commander cannot receive an orphan", () => {
  const input = fixture();
  const member = bind(input, true);
  const key = swarmMemberDeliveryKey(member);
  for (const pausedReason of ["user_canceled", "turn_failed", "closed", "circuit_breaker"] as const) {
    const deliveryState = { [key]: { ...initialSwarmDeliveryState(0), pausedReason } };
    assert.equal(evaluateSwarmStall({ ...input, deliveryState }).actor?.agentId, "root");
    quiet({ ...input, deliveryState, pausedAgentIds: new Set(["root"]) });
  }
  member.status = "error";
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "root");
  member.status = "idle";
  input.board.tasks[0].status = "pending";
  input.board.tasks[0].ownerAgentId = null;
  assert.equal(evaluateSwarmStall(input).uiOnly, true);
  member.roleKind = "worker";
  input.board.tasks[0].allowLeadSpawn = false;
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "worker");
  assert.equal(evaluateSwarmStall({ ...input, pausedAgentIds: new Set(["worker"]) }).uiOnly, true);
});

test("a newer progress event restarts silence even without a timestamp, while an unresolved wait falls back to the Root", () => {
  const input = fixture();
  input.stallState = { lastProgressAtMs: 2, lastProgressEventSeq: 10, reminderCount: 3,
    lastReminderAtMs: due, paused: true };
  input.lastProgressEventSeq = 11;
  const result = evaluateSwarmStall(input);
  assert.equal(result.actor, null);
  assert.equal(result.stallState.reminderCount, 0);
  assert.equal(result.nextDeadlineMs, due + limits.stallAfterMs);
  const blocked = fixture();
  const member = bind(blocked);
  blocked.board.tasks[0].status = "blocked";
  blocked.board.tasks[0].waitingOn = ["external-review"];
  assert.deepEqual(evaluateSwarmStall(blocked).actor, { agentId: "root", reason: "review" });
  blocked.board.tasks.push({ ...blocked.board.tasks[0], taskId: "failed-sibling", ownerAgentId: "other", status: "failed" });
  assert.deepEqual(evaluateSwarmStall(blocked).actor, { agentId: "root", reason: "review", taskId: "failed-sibling" });
  member.status = "error";
  member.pendingPermissions = [{}];
  quiet(blocked);
});

test("historical requests cannot wake the Commander for directed work after every task is terminal", () => {
  for (const status of ["done", "failed"] as const) {
    for (const unread of [{ firstUnreadRequestSeq: 2 }, { firstUnreadRequestSeq: 2, unreadRequestSeqs: [2, 3] }]) {
      const input = fixture();
      input.board.tasks[0].status = status;
      input.deliveryState = { [swarmMemberDeliveryKey(input.members[0])]: {
        ...initialSwarmDeliveryState(0), lastNudgedSeq: 3, ...unread,
      } };
      const result = evaluateSwarmStall(input);
      assert.partialDeepStrictEqual(result.actor, { agentId: "root", reason: "review" });
      assert.equal(result.stallState.paused, true);
    }
  }
});

test("terminal review names only a current failure, contract or worktree and pauses after one reminder", () => {
  const input = fixture();
  const [old] = input.board.tasks;
  old.status = "failed";
  const latest: SwarmTask = { ...old, taskId: "latest", updatedAtMs: 5, status: "done" };
  input.board.tasks.push({ ...old, taskId: "tree", status: "done", integrationStatus: "pending_review", updatedAtMs: 3 }, latest);
  input.board.contracts.push({ contractKey: "old", version: 1, title: "API", body: "proposal", breaking: false,
    proposedByAgentId: "worker", acceptedByAgentId: null, status: "proposed", revision: 1, createdAtMs: 1, updatedAtMs: 4 });
  input.nowMs = 5 + limits.stallAfterMs;
  assert.ok(isAllSwarmTasksTerminal(input.board));
  function check(target: { taskId?: string; contractKey?: string }) {
    const result = evaluateSwarmStall(input);
    assert.deepEqual(result.actor, { agentId: "root", reason: "review", ...target });
    assert.equal(result.stallState.reminderCount, 1);
    assert.equal(result.stallState.paused, true);
    assert.equal(result.nextDeadlineMs, null);
    const later = evaluateSwarmStall({ ...input, stallState: result.stallState, nowMs: input.nowMs + limits.stallAfterMs });
    assert.equal(later.actor, null);
    assert.equal(later.nextDeadlineMs, null);
  }
  check({});
  latest.status = "failed";
  check({ taskId: "latest" });
  latest.status = "done";
  latest.integrationStatus = "pending_review";
  check({ taskId: "latest" });
  input.board.contracts.push({ ...input.board.contracts[0], contractKey: "latest-api", updatedAtMs: 5 });
  check({ contractKey: "latest-api" });
});

test("a restored terminal board that already sent a review has spent its reminder", () => {
  const input = fixture();
  input.board.tasks[0].status = "failed";
  input.stallState = { lastProgressAtMs: 2, lastProgressEventSeq: 4, reminderCount: 1,
    lastReminderAtMs: due, paused: false };
  input.nowMs += limits.stallAfterMs;
  const result = evaluateSwarmStall(input);
  assert.equal(result.actor, null);
  assert.equal(result.nextDeadlineMs, null);
  assert.deepEqual(result.stallState, { ...input.stallState, paused: true });
});

test("live work and outstanding decisions retain the original review priority and three reminders", () => {
  for (const reason of ["live", "brief", "approval", "redispatch", "contract"] as const) {
    const input = fixture();
    const [task] = input.board.tasks;
    input.board.tasks.unshift({ ...task, taskId: "old-failure", status: "failed" });
    task.updatedAtMs = 3;
    input.nowMs = 3 + limits.stallAfterMs;
    if (reason !== "live") task.status = "done";
    if (reason === "brief") input.board.brief = buildSwarmBrief({ brief: "Goal", briefApproval: "required" }, "root", 2);
    if (reason === "approval") task.approvalState = "proposed";
    if (reason === "redispatch") task.awaitingRedispatch = true;
    if (reason === "contract") task.needsContractReview = true;
    assert.equal(isAllSwarmTasksTerminal(input.board), false, reason);
    for (let count = 1; count <= 3; count++) {
      const result = evaluateSwarmStall(input);
      assert.deepEqual(result.actor, { agentId: "root", reason: "review",
        ...(reason !== "brief" && { taskId: "old-failure" }) }, reason);
      assert.equal(result.stallState.reminderCount, count);
      assert.equal(result.stallState.paused, count === 3);
      input.stallState = result.stallState;
      input.nowMs += limits.stallAfterMs;
    }
    assert.equal(evaluateSwarmStall(input).actor, null);
  }
});

test("delivered requests take priority over a bound pending worker, an idle owner and UI-only fallback", () => {
  const input = fixture();
  const worker = bind(input);
  const task = input.board.tasks[0];
  const rootKey = swarmMemberDeliveryKey(input.members[0]);
  const workerKey = swarmMemberDeliveryKey(worker);
  const rootCursor = { ...initialSwarmDeliveryState(0), firstUnreadRequestSeq: 2, lastNudgedSeq: 2 };
  input.deliveryState = {
    [rootKey]: rootCursor,
    [workerKey]: { ...initialSwarmDeliveryState(0), firstUnreadRequestSeq: 3, lastNudgedSeq: 3 },
  };
  assert.deepEqual(evaluateSwarmStall(input).actor, { agentId: "root", reason: "directed_request" });
  rootCursor.lastReadSeq = 2;
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "worker");
  input.deliveryState = {};
  for (const status of ["claimed", "in_progress"] as const) {
    task.status = status;
    assert.equal(evaluateSwarmStall(input).actor?.reason, "continue_work");
  }
  task.ownerAgentId = null;
  task.status = "pending";
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "worker");
  input.pausedAgentIds = new Set(["worker", "root"]);
  const result = evaluateSwarmStall(input);
  assert.equal(result.actor, null);
  assert.ok(result.uiOnly && result.nextDeadlineMs! > input.nowMs);
});

test("only verified members veto Stall and a directed request precedes approval and dispatch", () => {
  const input = fixture();
  const member = bind(input);
  input.activeTurnAgentIds = new Set(["foreign"]);
  input.pendingWakeupAgentIds = new Set(["another-root"]);
  assert.equal(evaluateSwarmStall(input).actor?.reason, "continue_work");
  input.board.tasks.push({ ...input.board.tasks[0], taskId: "other", ownerAgentId: null, status: "pending" });
  assert.equal(evaluateSwarmStall(input).actor?.reason, "continue_work");
  input.board.brief = buildSwarmBrief({ brief: "Goal", briefApproval: "required" }, "root", 1);
  assert.equal(evaluateSwarmStall(input).actor?.reason, "continue_work");
  input.deliveryState = { [swarmMemberDeliveryKey(member)]: {
    ...initialSwarmDeliveryState(1), lastNudgedSeq: 4, unreadRequestSeqs: [1, 3, 4],
  } };
  assert.equal(evaluateSwarmStall(input).actor?.reason, "directed_request");
  input.activeTurnAgentIds = new Set(["worker"]);
  quiet(input);
});

test("§10.2 priority matrix: request > bound > working > aggregating Lead > review > UI", () => {
  const input = fixture();
  const worker = bind(input);
  const base = input.board.tasks[0];
  for (const id of ["ready", "lead"]) {
    const lead = id === "lead";
    input.board.tasks.push({ ...base, taskId: id, ownerAgentId: lead ? id : null,
      status: lead ? "claimed" : "pending", allowLeadSpawn: lead });
    input.members = [...input.members, { ...worker, agentId: id, dispatchId: id, taskId: id,
      roleKind: lead ? "lead" : "worker" }];
    input.reservations = [...input.reservations, { ...input.reservations[0], dispatchId: id, taskId: id, boundAgentId: id }];
  }
  input.board.tasks.push({ ...base, taskId: "child", parentTaskId: "lead", ownerAgentId: "helper", status: "done" });
  input.board.contracts.push({ contractKey: "api", version: 1, title: "API", body: "proposal", breaking: false,
    proposedByAgentId: "worker", acceptedByAgentId: null, status: "proposed", revision: 1, createdAtMs: 1, updatedAtMs: 2 });
  const choose = () => evaluateSwarmStall(input).actor;
  input.deliveryState = { [swarmMemberDeliveryKey(worker)]: {
    ...initialSwarmDeliveryState(0), lastNudgedSeq: 5, unreadRequestSeqs: [1, 5],
  } };
  assert.deepEqual(choose(), { agentId: "worker", reason: "directed_request", taskId: "T" });
  input.deliveryState = {};
  assert.deepEqual(choose(), { agentId: "ready", reason: "dispatch_ready", taskId: "ready" });
  input.pausedAgentIds = new Set(["ready"]);
  for (const status of ["claimed", "in_progress"] as const) {
    base.status = status;
    assert.deepEqual(choose(), { agentId: "worker", reason: "continue_work", taskId: "T" });
  }
  base.blocker = "external";
  assert.deepEqual(choose(), { agentId: "lead", reason: "stalled_lead", taskId: "lead" });
  input.pausedAgentIds = new Set(["ready", "lead"]);
  assert.deepEqual(choose(), { agentId: "root", reason: "review", contractKey: "api" });
  input.pausedAgentIds = new Set(["ready", "lead", "root"]);
  assert.equal(evaluateSwarmStall(input).uiOnly, true);
});

test("§10.2 restricts dispatch_ready and continue_work to Workers even with a verified Helper", () => {
  const input = fixture();
  const worker = bind(input);
  const base = input.board.tasks[0];
  const child = { ...base, taskId: "child", parentTaskId: "lead", ownerAgentId: null, status: "pending" as const };
  input.board.tasks.unshift({ ...base, taskId: "lead", ownerAgentId: "lead", allowLeadSpawn: true }, child);
  input.members = [...input.members,
    { ...worker, roleKind: "lead", taskId: "lead", dispatchId: "lead", agentId: "lead" },
    { ...worker, roleKind: "helper", taskId: "child", dispatchId: "child", agentId: "helper", parentAgentId: "lead" }];
  const ticket = input.reservations[0];
  input.reservations = [ticket, { ...ticket, taskId: "lead", dispatchId: "lead", boundAgentId: "lead" },
    { ...ticket, taskId: "child", dispatchId: "child", boundAgentId: "helper", parentAgentId: "lead", depth: 2 }];
  const choose = () => evaluateSwarmStall(input).actor;
  const expected = { agentId: "worker", taskId: "T", reason: "continue_work" };
  assert.deepEqual(choose(), expected);
  for (const status of ["claimed", "in_progress"] as const) {
    input.board.tasks[1] = { ...child, status, ownerAgentId: "helper" };
    assert.deepEqual(choose(), expected);
  }
  input.deliveryState = { [swarmMemberDeliveryKey(input.members[3])]: {
    ...initialSwarmDeliveryState(0), lastNudgedSeq: 3, unreadRequestSeqs: [3],
  } };
  assert.deepEqual(choose(), { agentId: "helper", taskId: "child", reason: "directed_request" });
});

test("capacity-only deferral skips one lane while host queues and frozen sends still veto Stall", () => {
  const input = fixture();
  const member = bind(input);
  const deliveryKey = swarmMemberDeliveryKey(member);
  input.board.tasks[0].status = "blocked";
  input.pendingNotifications = [{ deliveryKey, actorAgentId: "root", wakeReason: "mention", fromSeq: 1, throughSeq: 1 }];
  quiet(input);
  input.capacityDeferrals = [{ deliveryKey, firstDeferredAtMs: 2, lastCheckedAtMs: due,
    reason: "role_cap", nextRetryAtMs: due + 8000 }];
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "root");
  member.queue.held = true;
  quiet(input);
  member.queue.held = false;
  input.deliveryState = { [deliveryKey]: { ...initialSwarmDeliveryState(0), inFlightMessageId: "sent",
    inFlightPayloadHash: "0".repeat(64), inFlightThroughSeq: 1 } };
  quiet(input);
});

test("an outstanding overflow summary vetoes another Stall wake until the outbox refills", () => {
  const input = fixture();
  const pending = { ...input, parentAlertOverflows: [{ recipientId: "root", count: 3, updatedAtMs: due }] };
  quiet(pending);
  assert.equal(nextStallDeadlineMs(pending), due + limits.retryBackoffMs.at(-1)!);
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "root");
});

test("a settled task with a frozen overflow still vetoes Stall before refill", () => {
  const input = fixture();
  input.parentAlerts = [{
    taskId: "T", sourceAgentId: "worker", recipientId: "root", digest: "a".repeat(64),
    deliveryOwner: "doorbell", kind: "task_stalled", status: "settled", progressEpoch: 2,
    messageId: "frozen", retryCount: 0, createdAtMs: 2, updatedAtMs: 3,
    frozenText: "PARENT_ALERT_OVERFLOW +2", frozenRecipientId: "root", frozenSourceAgentId: "worker",
    frozenOverflowCount: 2,
  }];
  quiet(input);
  delete input.parentAlerts[0].frozenOverflowCount;
  assert.equal(evaluateSwarmStall(input).actor?.agentId, "root");
});
