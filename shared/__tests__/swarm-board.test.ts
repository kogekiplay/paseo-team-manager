import assert from "node:assert/strict";
import { test } from "node:test";
import { testSwarmEvents } from "./swarm-events.test.ts";
import { testSwarmClaims } from "./swarm-claims.test.ts";
import { testSwarmReview } from "./swarm-review.test.ts";
import { testSwarmBrief } from "./swarm-brief.test.ts";
import { testV018Acceptance } from "./swarm-v018-acceptance.test.ts";
import { testV019Acceptance } from "./swarm-v019-acceptance.test.ts";
import { testProjectTeam } from "./project-team.test.ts";
import { testTeamPlanning } from "./team-planning.test.ts";
import { expandSwarmPlanInput } from "../swarm-plan.ts";
import { claimSwarmPoolTask, updateSwarmClaim, type SwarmAssignmentContext } from "../swarm-assignment.ts";
import { cancelSwarmTask, enqueueSwarmTasks } from "../swarm-task-pool.ts";
import type { SwarmReservation } from "../swarm-capacity.ts";
import {
  computeSwarmEndedAlerts, computeSwarmWakeRoutes, isSwarmWakeEnabled, type SwarmWakeInput,
} from "../swarm-routing.ts";
import type { SwarmRunMember } from "../swarm-scope.ts";
import {
  claimSwarmFiles, claimSwarmTask, createSwarmBoard, detectSensitiveSwarmSecret, parseSwarmBoardSnapshot, postSwarmMessage,
  readSwarmBoardView, registerSwarmTasks, resolveSwarmItem, sanitizeSwarmText, serializeSwarmBoardSnapshot,
  SwarmBoardSnapshotSchema, updateSwarmTask, DEFAULT_SWARM_INCREMENTAL_LIMIT, MAX_SWARM_CONTRACT_CHARS,
  MAX_SWARM_MESSAGE_CHARS, MAX_SWARM_MESSAGES, MAX_SWARM_OPERATION_RECEIPTS, MAX_SWARM_SNAPSHOT_BYTES,
  MAX_SWARM_PLAN_OPERATION_DIGESTS, MAX_SWARM_POST_DIGESTS, MAX_SWARM_TASKS, SWARM_BOARD_VERSION, SWARM_SNAPSHOT_RETENTION_MS,
  type SwarmActor, type SwarmBoard, type SwarmBoardError, type SwarmBoardErrorCode, type SwarmResolution,
  type SwarmMessage, type SwarmTaskInput,
} from "../swarm-board.ts";

const scope = { serverId: "local", rootCommanderId: "commander", runId: "run", generation: 1 };
const commander: SwarmActor = { ...scope, agentId: scope.rootCommanderId, roleId: "commander", bound: true };
const worker: SwarmActor = { ...scope, agentId: "w1", roleId: "backend", bound: true };
const other = { ...worker, agentId: "w2" };
const frontend = { ...worker, agentId: "w3", roleId: "frontend" };
const target = { taskId: "T1", expectedVersion: 1 };
const claim = { ...target, actor: worker, operationId: "claim", nowMs: 3 };
const start = { ...claim, status: "in_progress" as const, expectedVersion: 2, operationId: "start", nowMs: 4 };
const done = {
  ...start, status: "done" as const, expectedVersion: 3, operationId: "done", nowMs: 5, evidence: "unit tests passed",
};
const finding = { actor: worker, kind: "finding" as const, operationId: "post", summary: "found", body: "facts", nowMs: 5 };
const proposal = { ...finding, kind: "contract" as const, contractKey: "api", summary: "API proposal" };

function success<T extends { ok: true }>(result: T | SwarmBoardError): T {
  if (!result.ok) assert.fail("Unexpected board error " + result.code);
  return result;
}

function expectCode(result: { ok: true } | SwarmBoardError, code: SwarmBoardErrorCode) {
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  return result;
}

function empty(rootCommanderId = scope.rootCommanderId) {
  return success(createSwarmBoard({ ...scope, rootCommanderId, nowMs: 1 })).board;
}

function spec(taskId = "T1", overrides: Partial<SwarmTaskInput> = {}): SwarmTaskInput {
  return { taskId, roleId: "backend", title: "Implement", goal: "Add endpoint", ...overrides };
}

function register(tasks = [spec()], board = empty(), actor = commander) {
  return success(registerSwarmTasks(board, { actor, tasks, operationId: "register", nowMs: 2 })).board;
}

function running(board = register()) {
  const claimed = success(claimSwarmTask(board, claim)).board;
  return success(updateSwarmTask(claimed, start)).board;
}

function boundContext(board: SwarmBoard, deliveryOwner: SwarmReservation["deliveryOwner"] = "doorbell") {
  const reservations: SwarmReservation[] = [];
  const members: SwarmRunMember[] = [{ ...commander, roleKind: "commander", parentAgentId: null, status: "idle" }];
  for (const [index, task] of board.tasks.entries()) {
    const { taskId, roleId, attempt } = task;
    const agentId = task.ownerAgentId ?? "w" + (index + 1);
    const parentAgentId = board.tasks.find(item => item.taskId === task.parentTaskId)?.ownerAgentId ?? commander.agentId;
    const binding = { ...scope, taskId, roleId, parentAgentId, dispatchId: "dispatch-" + taskId, workspaceId: "ws" };
    reservations.push({ ...binding, taskAttempt: attempt, status: "bound", boundAgentId: agentId, deliveryOwner,
      depth: task.parentTaskId ? 2 : 1, targetProvider: "codex", isReuse: false, createdAtMs: 1, updatedAtMs: 2, expiresAtMs: 10 });
    members.push({ ...binding, agentId, attempt, bound: true, status: "idle", provider: "codex",
      roleKind: task.parentTaskId ? "helper" : task.allowLeadSpawn ? "lead" : "worker" });
  }
  return { board, reservations, members, actorAgentId: worker.agentId, swarmActive: true, peerWakeEnabled: false };
}

function wakeResult(input: SwarmWakeInput) {
  const result = computeSwarmWakeRoutes(input);
  assert.ok(result.ok);
  return result;
}

test("turn outcomes pause and alert exactly once while clean completions flush and stale outcomes do nothing", () => {
  const board = running();
  const turn = { ...boundContext(board), action: "turn.after", turnId: "turn", currentTurnId: "turn" } as const;
  const keys = new Set<string>();
  for (const [outcome, summary, reason] of [
    ["failed", "TASK_FAILED", "turn_failed"], ["canceled", "TURN_CANCELED", "user_canceled"],
    ["completed", "TURN_ERROR_OUTPUT", "turn_failed"],
  ] as const) {
    const input = { ...turn, outcome, errorOutputDetected: true };
    const result = wakeResult(input);
    assert.deepEqual(result.pause, { agentId: worker.agentId, reason });
    assert.equal(result.flushAgentId, undefined);
    assert.equal(result.routes.length, 1);
    const [route] = result.routes;
    assert.partialDeepStrictEqual(route, {
      targetAgentId: commander.agentId, taskId: "T1", attempt: 1, peerWakeRequired: false, wakeReason: "blocker", summary,
    });
    assert.ok(route.deduplicationKey);
    keys.add(route.deduplicationKey);
    assert.deepEqual(wakeResult(input), result);
    for (const patch of [{ replayed: true }, { deduplicated: true }, { currentTurnId: "later" }]) {
      assert.deepEqual(wakeResult({ ...input, ...patch }), { ok: true, routes: [], toAgentIds: [] });
    }
    for (const patch of [
      { swarmActive: false }, { pausedAgentIds: new Set([commander.agentId]) }, boundContext(board, "native"),
      boundContext(success(updateSwarmTask(board, done)).board),
    ]) assert.deepEqual(wakeResult({ ...input, ...patch }).routes, []);
  }
  assert.equal(keys.size, 3);
  const clean = wakeResult({ ...turn, outcome: "completed", errorOutputDetected: false });
  assert.deepEqual(clean, { ok: true, routes: [], toAgentIds: [], flushAgentId: worker.agentId });
  const native = wakeResult({ ...turn, ...boundContext(board, "native"), outcome: "canceled", peerWakeEnabled: true });
  assert.equal(native.routes[0].peerWakeRequired, true);
});

test("peerWake gates ordinary completion, dependency, contract and mention routes", () => {
  const previousBoard = running();
  const finished = { action: "update", previousBoard, taskId: "T1",
    ...boundContext(success(updateSwarmTask(previousBoard, done)).board) } as const;
  const before = running(register([spec(), spec("T2", { dependsOn: ["T1"] })]));
  const dependency = { ...finished, previousBoard: before, ...boundContext(success(updateSwarmTask(before, done)).board) };
  const mention = { ...boundContext(before), action: "post", messageKind: "mention", toTaskId: "T2" } as const;
  const contract = { ...boundContext(before), action: "post", messageKind: "contract", contractKey: "api",
    contractVersion: 1, breaking: true } as const;
  for (const [input, reason] of [
    [finished, "completion"], [dependency, "dependency"], [mention, "mention"], [contract, "contract"],
  ] as const) {
    assert.deepEqual(wakeResult(input).routes, []);
    const enabled = wakeResult({ ...input, peerWakeEnabled: true });
    assert.deepEqual(enabled.routes.map(route => [route.wakeReason, route.peerWakeRequired]), [[reason, true]]);
  }
  const failed = success(updateSwarmTask(previousBoard, { ...done, status: "failed" })).board;
  assert.partialDeepStrictEqual(wakeResult({ ...finished, ...boundContext(failed) }).routes[0], {
    wakeReason: "blocker", peerWakeRequired: false, summary: "TASK_FAILED",
  });
});

test("only an explicitly exempt parent blocker survives disabling peerWake", () => {
  const lead = running(register([spec("T1", { allowLeadSpawn: true }), spec("T2", { parentTaskId: "T1" })]));
  const board = success(claimSwarmTask(lead, { ...claim, actor: other, taskId: "T2", nowMs: 5 })).board;
  const post = {
    ...boundContext(board), actorAgentId: other.agentId, action: "post", messageKind: "blocker",
    toAgentId: commander.agentId, body: "needs review",
  } as const;
  const [parent, addressed] = wakeResult({ ...post, peerWakeEnabled: true }).routes;
  assert.partialDeepStrictEqual(parent, { targetAgentId: worker.agentId, wakeReason: "blocker", peerWakeRequired: false });
  assert.partialDeepStrictEqual(addressed, { targetAgentId: commander.agentId, wakeReason: "blocker", peerWakeRequired: true });
  assert.deepEqual(wakeResult(post).routes, [parent]);
  assert.equal(isSwarmWakeEnabled(false, parent.wakeReason, parent.peerWakeRequired), true);
  assert.equal(isSwarmWakeEnabled(false, addressed.wakeReason, addressed.peerWakeRequired), false);
  assert.equal(isSwarmWakeEnabled(false, "blocker"), false);
  assert.equal(isSwarmWakeEnabled(true, "blocker"), true);
  assert.equal(isSwarmWakeEnabled(false, "mention", false), false);
});

test("ended workers use the pre-release binding even before claim or after the host row disappears", () => {
  const pending = register();
  const claimed = success(claimSwarmTask(pending, claim)).board;
  const active = success(updateSwarmTask(claimed, start)).board;
  const blocked = success(updateSwarmTask(active, { ...done, status: "blocked", blocker: "help" })).board;
  for (const board of [pending, claimed, active, blocked]) {
    const context = boundContext(board);
    const [root] = context.members;
    const ended = { ...context, members: [root] };
    const before = structuredClone(ended);
    const alerts = computeSwarmEndedAlerts(ended);
    assert.deepEqual(ended, before);
    assert.deepEqual(computeSwarmEndedAlerts(context), alerts);
    assert.equal(alerts.length, 1);
    assert.partialDeepStrictEqual(alerts[0], {
      kind: "agent_exited_unsubmitted", taskId: "T1", attempt: 1, dispatchId: "dispatch-T1",
      sourceAgentId: worker.agentId, targetAgentId: root.agentId, peerWakeRequired: false, settledSiblings: true,
    });
    for (const action of ["close", "archive", "agent.ended"] as const) {
      const result = wakeResult({ ...ended, action });
      assert.equal(result.cancelAgentId, worker.agentId);
      assert.deepEqual(result.routes, alerts);
    }
  }
  const context = boundContext(active);
  for (const patch of [
    { status: "released" as const }, { runId: "previous" }, { generation: 2 }, { taskAttempt: 2 },
    { boundAgentId: "other" }, { parentAgentId: "unrelated" }, { roleId: "qa" },
  ]) assert.deepEqual(computeSwarmEndedAlerts({ ...context, reservations: [{ ...context.reservations[0], ...patch }] }), []);
  for (const status of ["done", "failed"] as const) {
    const submitted = success(updateSwarmTask(active, { ...done, status })).board;
    assert.deepEqual(computeSwarmEndedAlerts(boundContext(submitted)), []);
  }
  assert.deepEqual(computeSwarmEndedAlerts({ ...context, board: { ...active, status: "draining" }, swarmActive: false }),
    computeSwarmEndedAlerts(context));
  assert.deepEqual(computeSwarmEndedAlerts({ ...context, board: { ...active, status: "completed" } }), []);
});

test("the last exiting sibling wakes its direct Lead or falls back to Root, and a Lead reports unfinished children", () => {
  const board = running(register([spec("T1", { allowLeadSpawn: true }),
    spec("T2", { parentTaskId: "T1" }), spec("T3", { parentTaskId: "T1" })]));
  const actorAgentId = "w3";
  const live = { ...boundContext(board), actorAgentId };
  assert.equal(computeSwarmEndedAlerts(live)[0].settledSiblings, false);
  const claimed = success(claimSwarmTask(board, { ...claim, taskId: "T2", actor: other, nowMs: 5 })).board;
  const active = success(updateSwarmTask(claimed, { ...start, taskId: "T2", actor: other, nowMs: 6 })).board;
  const finished = success(updateSwarmTask(active, { ...done, taskId: "T2", actor: other, nowMs: 7 })).board;
  const context = boundContext(finished);
  const ended = { ...context, actorAgentId };
  assert.partialDeepStrictEqual(computeSwarmEndedAlerts(ended)[0], {
    targetAgentId: worker.agentId, settledSiblings: true, taskId: "T3", peerWakeRequired: false,
  });
  for (const patch of [
    { pausedAgentIds: new Set([worker.agentId]) },
    { members: ended.members.filter(member => member.agentId !== worker.agentId) },
  ]) assert.partialDeepStrictEqual(computeSwarmEndedAlerts({ ...ended, ...patch })[0], {
    targetAgentId: commander.agentId, escalatedToRoot: true,
  });
  assert.deepEqual(computeSwarmEndedAlerts({ ...ended, pausedAgentIds: new Set([worker.agentId, commander.agentId]) }), []);
  const lead = computeSwarmEndedAlerts(context);
  assert.equal(lead.length, 1);
  assert.partialDeepStrictEqual(lead[0], {
    kind: "lead_exited_with_children", coalescedKinds: ["agent_exited_unsubmitted"],
    taskId: "T1", activeChildTaskIds: ["T3"], targetAgentId: commander.agentId,
  });
});

function resolve(board: SwarmBoard, resolution: SwarmResolution, actor = commander) {
  return resolveSwarmItem(board, {
    resolution, actor, operationId: "resolve-" + board.revision, nowMs: board.updatedAtMs + 1,
  });
}

function restore(board: SwarmBoard) {
  const { json } = success(serializeSwarmBoardSnapshot(board));
  const restored = success(parseSwarmBoardSnapshot(json)).board;
  assert.deepEqual(restored, board);
  return restored;
}

function publicMessage({ operationId, fingerprint, ...message }: SwarmMessage) {
  return message;
}

// Register the portable suites with this existing test runner and its live CAS fixtures.
const kit = {
  test, assert, empty, register, running, success, expectCode, spec, restore, resolve, commander, worker, other,
  claim, start, done, proposal, scope,
};
export type SwarmTestKit = typeof kit;
testSwarmEvents(kit);
testSwarmClaims(kit);
testSwarmReview(kit);
testSwarmBrief(kit);
testV018Acceptance(kit);
testV019Acceptance(kit);
testProjectTeam(kit);
testTeamPlanning(kit);

test("drop_task rejects secrets and preserves the reason when settling one unclaimed task", () => {
  const before = register([spec(), spec("still-ready")]);
  const drop = { kind: "drop_task" as const, ...target, attempt: 1, blocker: "TypeError: see /tmp/details" };
  expectCode(resolve(before, { ...drop, blocker: "password=private" }), "SENSITIVE_CONTENT_REJECTED");
  expectCode(resolve(before, drop, worker), "UNAUTHORIZED");
  expectCode(resolve(before, { ...drop, expectedVersion: 2 }), "VERSION_CONFLICT");
  const result = success(resolve(before, drop));
  const board = restore(result.board);
  assert.equal(result.receipt.dropped, true);
  assert.equal(board.status, "active");
  assert.partialDeepStrictEqual(board.tasks[0], { status: "failed", ownerAgentId: null, blocker: drop.blocker, version: 2 });
  assert.equal(board.tasks[1].status, "pending");
  assert.ok(!JSON.stringify(board).includes("private"));
  expectCode(resolve(board, { ...drop, expectedVersion: 2 }), "INVALID_TRANSITION");
  expectCode(resolve(board, { taskId: "T1", expectedVersion: 2, kind: "reassign_task", ownerExited: true }), "INVALID_TRANSITION");
});

test("drop_task requires verified exit for owned tasks and confines delegated Lead authority to direct children", () => {
  const before = running(register([spec("T1", { allowLeadSpawn: true }), spec("child", { parentTaskId: "T1" }), spec("other")]));
  const lead = { ...worker, leadTaskId: "T1" };
  const drop = { kind: "drop_task" as const, taskId: "child", expectedVersion: 1 };
  expectCode(resolve(before, { ...drop, taskId: "other" }, lead), "UNAUTHORIZED");
  const settled = success(resolve(before, drop, lead)).board;
  const owned = { ...drop, taskId: "T1", expectedVersion: 3 };
  expectCode(resolve(settled, owned), "INVALID_TRANSITION");
  const board = restore(success(resolve(settled, { ...owned, ownerExited: true })).board);
  assert.equal(board.tasks[0].status, "failed");
  assert.equal(board.tasks[1].status, "failed");
});

test("B01 one of 100 simultaneous claims wins when the root queue applies each CAS to the current board", async () => {
  const initial = register();
  let current = initial;
  const attempts = await Promise.all(Array.from({ length: 100 }, async (_, index) => {
    const actor = { ...worker, agentId: "agent-" + index };
    await Promise.resolve();
    const result = claimSwarmTask(current, { ...claim, actor });
    if (result.ok) current = result.board;
    return result;
  }));
  assert.equal(attempts.filter(item => item.ok).length, 1);
  assert.equal(current.revision, 2);
  assert.equal(current.tasks[0].version, 2);
  for (const result of attempts) {
    if (result.ok) continue;
    assert.deepEqual(expectCode(result, "VERSION_CONFLICT").latestTask, {
      taskId: "T1", version: 2, attempt: 1, ownerAgentId: current.tasks[0].ownerAgentId, status: "claimed",
    });
  }
  assert.equal(initial.tasks[0].ownerAgentId, null);
  assert.equal(initial.revision, 1);
  assert.ok(Object.isFrozen(current.tasks[0]));
  assert.ok(Object.isFrozen(current.tasks[0].dependsOn));
  expectCode(claimSwarmTask(initial, { ...claim, actor: frontend }), "ROLE_MISMATCH");
  expectCode(claimSwarmTask(initial, { ...claim, taskId: "missing" }), "TASK_NOT_FOUND");
  expectCode(claimSwarmTask(current, { ...claim, actor: other, expectedVersion: 2 }), "INVALID_TRANSITION");
});

test("B02 replay returns the original receipt after later writes and restore, scoped by caller and payload", () => {
  const first = success(claimSwarmTask(register(), claim));
  const later = restore(success(updateSwarmTask(first.board, start)).board);
  const retry = success(claimSwarmTask(later, {
    nowMs: 200, expectedVersion: 1, actor: worker, taskId: "T1", operationId: "claim",
  }));
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.receipt, first.receipt);
  assert.equal(retry.board, later);
  assert.equal(retry.board.revision, 3);
  assert.equal(retry.board.tasks[0].version, 3);
  expectCode(claimSwarmTask(later, { ...claim, taskId: "different" }), "OPERATION_ID_CONFLICT");
  expectCode(postSwarmMessage(later, { ...finding, operationId: claim.operationId }), "OPERATION_ID_CONFLICT");
  const independent = success(postSwarmMessage(later, { ...finding, actor: other, operationId: claim.operationId }));
  assert.equal(independent.board.revision, 4);
  const op = { ...finding, operationId: "nested", toRoleIds: ["backend"] };
  const posted = success(postSwarmMessage(later, op)).board;
  op.toRoleIds.push("frontend");
  assert.deepEqual(posted.messages[0].toRoleIds, ["backend"]);
  expectCode(postSwarmMessage(posted, op), "OPERATION_ID_CONFLICT");
});

test("B03 reassign requires confirmed exit and CAS, stale evidence is an independent proposal", () => {
  const first = running();
  const reassign = { kind: "reassign_task" as const, taskId: "T1", expectedVersion: 3, ownerExited: true };
  expectCode(resolve(first, { ...reassign, ownerExited: false }), "INVALID_TRANSITION");
  expectCode(resolve(first, { ...reassign, expectedVersion: 2 }), "VERSION_CONFLICT");
  const pending = success(resolve(first, reassign)).board;
  assert.equal(pending.tasks[0].attempt, 2);
  assert.equal(pending.tasks[0].ownerAgentId, null);
  assert.equal(pending.tasks[0].status, "pending");
  const second = success(claimSwarmTask(pending, { ...claim, actor: other, expectedVersion: 4 })).board;
  const active = success(updateSwarmTask(second, { ...start, actor: other, expectedVersion: 5, attempt: 2 })).board;
  const finished = success(updateSwarmTask(active, { ...done, actor: other, expectedVersion: 6, attempt: 2 })).board;
  const late = { ...done, attempt: 1, evidence: "late evidence", nowMs: 50 };
  const recorded = success(updateSwarmTask(restore(finished), late));
  assert.equal(recorded.receipt.lateProposal, true);
  assert.equal(success(updateSwarmTask(finished, { ...late, attempt: undefined })).receipt.lateProposal, true);
  assert.equal(recorded.board.revision, finished.revision + 1);
  const { lateProposals, ...unchanged } = recorded.board.tasks[0];
  assert.deepEqual({ ...unchanged, lateProposals: [] }, finished.tasks[0]);
  assert.deepEqual(lateProposals, [{
    authorAgentId: worker.agentId, attempt: 1, evidence: late.evidence, status: "done",
    blocker: null, createdAtMs: 50, revision: 8,
  }]);
  const replay = success(updateSwarmTask(restore(recorded.board), late));
  assert.equal(replay.board.tasks[0].lateProposals.length, 1);
  expectCode(updateSwarmTask(finished, { ...late, actor: { ...worker, agentId: "outsider" } }), "UNAUTHORIZED");
  expectCode(updateSwarmTask(finished, { ...late, attempt: 2 }), "UNAUTHORIZED");
  expectCode(updateSwarmTask(active, { ...done, actor: other, expectedVersion: 6, attempt: 3 }), "VERSION_CONFLICT");
});

const poolSpec = { taskId: "T1", roleId: "backend", title: "Review", goal: "Review API" };
const enqueue = { actor: commander, operationId: "enqueue", nowMs: 2 };

function pull(board: SwarmBoard, actor = worker) {
  const context: SwarmAssignmentContext = {
    workerEpoch: 1,
    worker: {
      ...scope, workerId: "worker-" + actor.agentId, agentId: actor.agentId, roleId: actor.roleId, parentAgentId: commander.agentId,
      provider: "codex", model: "model", workspaceId: "main", state: "idle", assignment: null,
      workerVersion: 1, createdAtMs: 1, updatedAtMs: 1, idleSinceMs: 1,
    },
  };
  const result = success(claimSwarmPoolTask(board, {
    actor, operationId: "pull-" + board.revision, nowMs: board.updatedAtMs + 1,
  }, context));
  assert.ok(result.claim);
  return { board: result.board, claim: result.claim, context };
}

test("pool reassignment after exit releases locks, clears cancellation and allows another worker to claim the next attempt", () => {
  const queued = success(enqueueSwarmTasks(empty(), { ...enqueue, tasks: [{ ...poolSpec, claimScopes: ["src"] }] })).board;
  const first = pull(queued);
  const locked = success(claimSwarmFiles(first.board, {
    ...claim, operationId: "lock", attempt: 1, expectedVersion: 2, paths: ["src/file"],
  }, first.context.worker)).board;
  const blocked = success(updateSwarmClaim(locked, {
    actor: worker, operationId: "wait", nowMs: 4, claimId: first.claim.claimId, claimVersion: 1,
    status: "blocked", waitingOn: ["review"], progressNote: "checking",
  }, first.context)).board;
  const before = success(cancelSwarmTask(blocked, {
    actor: commander, operationId: "cancel", nowMs: 5, taskId: "T1", taskVersion: 4,
  })).board;
  const resolution = { kind: "reassign_task", taskId: "T1", expectedVersion: 5, ownerExited: true } as const;
  expectCode(resolve(before, { ...resolution, ownerExited: false }), "INVALID_TRANSITION");
  expectCode(resolve(before, { ...resolution, expectedVersion: 4 }), "VERSION_CONFLICT");
  expectCode(resolve(before, resolution, worker), "UNAUTHORIZED");
  const input = { actor: commander, operationId: "reassign", nowMs: 6, resolution };
  const result = success(resolveSwarmItem(before, input));
  const board = restore(result.board);
  assert.deepEqual(result.revokedClaimIds, [first.claim.claimId]);
  assert.deepEqual(result.receipt.revokedClaimIds, result.revokedClaimIds);
  assert.equal(board.revision, before.revision + 1);
  assert.deepEqual(board.claims, []);
  assert.deepEqual(board.fileClaims, []);
  assert.partialDeepStrictEqual(board.tasks[0], {
    version: 6, attempt: 2, status: "pending", ownerAgentId: null, previousOwnerAgentIds: [worker.agentId],
    cancelRequested: false, blocker: null, progressNote: null, lastProgressAtMs: null, evidence: null,
  });
  assert.deepEqual(board.tasks[0].waitingOn, []);
  assert.equal(board.tasks[0].claimedAtMs, undefined);
  assert.partialDeepStrictEqual(board.tasks[0].participations?.[0], {
    claimId: first.claim.claimId, status: "revoked", summary: "REASSIGNED", version: 3, taskAttempt: 1, updatedAtMs: 6,
  });
  const second = pull(board, other);
  assert.equal(second.claim.taskAttempt, 2);
  assert.equal(second.board.tasks[0].ownerAgentId, other.agentId);
  const replay = success(resolveSwarmItem(restore(second.board), input));
  assert.ok(replay.replayed);
  assert.deepEqual(replay.revokedClaimIds, result.revokedClaimIds);
  assert.deepEqual(replay.board.claims, [second.claim]);
});

test("pool reassignment reopens all collaborative slots and archives only active claims", () => {
  const queued = success(enqueueSwarmTasks(empty(), {
    ...enqueue, tasks: [{ ...poolSpec, claimMode: "collaborative", maxParticipants: 3 }],
  })).board;
  const first = pull(queued);
  const second = pull(first.board, other);
  const third = pull(second.board, { ...worker, agentId: "third" });
  const before = success(updateSwarmClaim(third.board, {
    actor: worker, operationId: "submit", nowMs: 6, claimId: first.claim.claimId, claimVersion: 1,
    status: "done", evidence: "verified",
  }, first.context)).board;
  const resolution = { kind: "reassign_task", taskId: "T1", expectedVersion: before.tasks[0].version, ownerExited: true } as const;
  expectCode(resolve(before, { ...resolution, ownerExited: false }), "INVALID_TRANSITION");
  const result = success(resolve(before, resolution));
  const board = restore(result.board);
  assert.deepEqual(result.revokedClaimIds, [second.claim.claimId, third.claim.claimId]);
  assert.deepEqual(board.claims, []);
  assert.deepEqual(board.tasks[0].previousOwnerAgentIds, [null]);
  assert.deepEqual(board.tasks[0].slots?.map(s => s.claimId), [null, null, null]);
  assert.deepEqual(board.tasks[0].participations?.map(p => [p.status, p.summary]),
    [["submitted", "verified"], ["revoked", "REASSIGNED"], ["revoked", "REASSIGNED"]]);
  assert.equal(pull(board, other).claim.taskAttempt, 2);
});

test("pool reassignment rejects settled tasks and leads with unsettled helpers even after exit", () => {
  const queued = success(enqueueSwarmTasks(empty(), { ...enqueue, tasks: [{ ...poolSpec, allowLeadSpawn: true }] })).board;
  const first = pull(queued);
  const resolution = { kind: "reassign_task", taskId: "T1", ownerExited: true, expectedVersion: 2 } as const;
  const family = success(enqueueSwarmTasks(first.board, {
    ...enqueue, operationId: "add", tasks: [{ ...poolSpec, taskId: "helper", parentTaskId: "T1" }],
  })).board;
  expectCode(resolve(family, resolution), "ACTIVE_HELPERS");
  const dropped = success(resolve(first.board, { ...resolution, kind: "drop_task" }));
  assert.deepEqual(dropped.receipt.revokedClaimIds, [first.claim.claimId]);
  assert.equal(restore(dropped.board).tasks[0].participations?.[0].summary, "DROPPED");
  const complete = success(updateSwarmClaim(first.board, {
    actor: worker, operationId: "submit", nowMs: 4, claimId: first.claim.claimId, claimVersion: 1,
    status: "done", evidence: "verified",
  }, first.context)).board;
  for (const board of [dropped.board, complete]) {
    expectCode(resolve(board, { ...resolution, expectedVersion: 3 }), "INVALID_TRANSITION");
  }
});

test("re-registration requires an explicit pending retry, preserves history and rechecks both graphs", () => {
  const initial = register([
    spec("T1", { isolation: "worktree", branchName: "old", allowLeadSpawn: true }),
    spec("T2", { parentTaskId: "T1", dependsOn: ["T1"] }),
  ]);
  const active = running(initial);
  const retry = success(resolve(active, {
    kind: "reassign_task", taskId: "T1", expectedVersion: 3, ownerExited: true,
  })).board;
  const pending = success(updateSwarmTask(retry, { ...done, attempt: 1 })).board;
  const replacement = spec("T1", { roleId: "frontend", title: "New scope", writePaths: ["./UI/Card.tsx"] });
  const request = {
    actor: commander, operationId: "retry", nowMs: 9, tasks: [replacement], reassignTaskIds: new Set(["T1"]),
  };
  expectCode(updateSwarmTask(active, done), "ACTIVE_HELPERS");
  const settled = success(resolve(active, { kind: "drop_task", taskId: "T2", expectedVersion: 1 })).board;
  for (const board of [initial, active, success(updateSwarmTask(settled, done)).board]) {
    expectCode(registerSwarmTasks(board, request), "UNMET_DEPENDENCY");
  }
  expectCode(registerSwarmTasks(pending, { ...request, reassignTaskIds: undefined }), "UNMET_DEPENDENCY");
  for (const tasks of [
    [replacement, replacement], [spec("T1", { dependsOn: ["missing"] })],
    [spec("T1", { dependsOn: ["T2"] })], [spec("T1", { parentTaskId: "T2" })],
  ]) {
    expectCode(registerSwarmTasks(pending, { ...request, tasks }), "UNMET_DEPENDENCY");
  }
  const batch = { ...request, tasks: [spec("T3"), replacement] };
  const updated = restore(success(registerSwarmTasks(pending, batch)).board);
  assert.deepEqual(updated.tasks.map(task => task.taskId), ["T1", "T2", "T3"]);
  assert.partialDeepStrictEqual(updated.tasks[0], {
    attempt: 2, status: "pending", ownerAgentId: null, version: 5, createdAtMs: 2, updatedAtMs: 9,
    previousOwnerAgentIds: [worker.agentId], lateProposals: pending.tasks[0].lateProposals,
    roleId: "frontend", title: "New scope", writePaths: ["UI/Card.tsx"], isolation: "inherit", allowLeadSpawn: false,
  });
  assert.equal(updated.tasks[0].branchName, undefined);
  assert.equal(updated.tasks[0].lateProposals.length, 1);
  assert.equal(success(registerSwarmTasks(updated, { ...batch, reassignTaskIds: undefined })).replayed, true);
  expectCode(claimSwarmTask(updated, { ...claim, actor: frontend, expectedVersion: 4 }), "VERSION_CONFLICT");
  const claimed = success(claimSwarmTask(updated, { ...claim, actor: frontend, expectedVersion: 5 })).board;
  assert.equal(claimed.tasks[0].attempt, 2);
  expectCode(registerSwarmTasks(claimed, { ...request, operationId: "another" }), "UNMET_DEPENDENCY");
});

test("a Lead cannot take a reassignable task from outside its subtree by changing its parent", () => {
  const board = running(register([spec("T1", { allowLeadSpawn: true }), spec("outside")]));
  const claimed = success(claimSwarmTask(board, { ...claim, actor: other, taskId: "outside" })).board;
  const pending = success(resolve(claimed, {
    kind: "reassign_task", taskId: "outside", expectedVersion: 2, ownerExited: true,
  })).board;
  expectCode(registerSwarmTasks(pending, {
    actor: { ...worker, leadTaskId: "T1" }, operationId: "steal", nowMs: 7,
    tasks: [spec("outside", { parentTaskId: "T1" })], reassignTaskIds: new Set(["outside"]),
  }), "UNAUTHORIZED");
});

test("B04 reject invalid DAGs and parent links atomically, then release only the satisfied frontier", () => {
  const board = empty();
  for (const tasks of [
    [spec("T1", { dependsOn: ["T2"] }), spec("T2", { dependsOn: ["T1"] })],
    [spec("T1", { dependsOn: ["missing"] })], [spec(), spec()],
    [spec("T1", { parentTaskId: "T2" }), spec("T2", { parentTaskId: "T1" })],
  ]) {
    expectCode(registerSwarmTasks(board, { actor: commander, tasks, operationId: "register", nowMs: 2 }), "UNMET_DEPENDENCY");
    assert.equal(board.tasks.length, 0);
    assert.equal(board.revision, 0);
  }
  const planned = register([spec(), spec("T2", { dependsOn: ["T1"], roleId: "frontend" })], board);
  const frontendClaim = { ...claim, taskId: "T2", actor: frontend };
  expectCode(claimSwarmTask(planned, frontendClaim), "UNMET_DEPENDENCY");
  assert.deepEqual(success(readSwarmBoardView(planned, { actor: commander })).readyTaskIds, ["T1"]);
  const unblocked = success(updateSwarmTask(running(planned), done)).board;
  const view = success(readSwarmBoardView(unblocked, { actor: frontend }));
  assert.deepEqual(view.readyTaskIds, ["T2"]);
  assert.equal(view.counts.done, 1);
  assert.equal(view.counts.total, 2);
  assert.equal(success(readSwarmBoardView(unblocked, { actor: worker })).tasks.length, 0);
  assert.equal(success(readSwarmBoardView(unblocked, { actor: worker, includeCompleted: true })).tasks.length, 1);
  assert.equal(success(claimSwarmTask(unblocked, frontendClaim)).board.tasks[1].status, "claimed");
});

test("B05 active and blocked workers hold overlapping write paths and resource locks until completion", () => {
  const active = running(register([
    spec("T1", { writePaths: ["src/**"], resources: ["build"], workspaceId: "w" }),
    spec("T2", { writePaths: ["./src/lib/a.ts"] }), spec("T3", { resources: ["BUILD"] }),
    spec("T4", { writePaths: ["src/lib/a.ts"], isolation: "worktree", workspaceId: "other" }),
  ]));
  const blocked = success(updateSwarmTask(active, {
    ...done, status: "blocked", operationId: "block", blocker: "waiting for review", waitingOn: ["review"],
  })).board;
  for (const board of [active, blocked]) {
    assert.deepEqual(success(readSwarmBoardView(board, { actor: worker })).readyTaskIds, ["T4"]);
    for (const taskId of ["T2", "T3"]) {
      expectCode(claimSwarmTask(board, { ...claim, taskId, operationId: "claim-other" }), "UNMET_DEPENDENCY");
      expectCode(claimSwarmTask(board, { ...claim, taskId, actor: other }), "UNMET_DEPENDENCY");
    }
  }
  const resumed = success(resolve(blocked, { kind: "unblock_task", taskId: "T1", expectedVersion: 4 })).board;
  assert.deepEqual(resumed.tasks[0].waitingOn, []);
  assert.equal(resumed.tasks[0].blocker, null);
  const finished = success(updateSwarmTask(resumed, { ...done, expectedVersion: 5 })).board;
  assert.deepEqual(success(readSwarmBoardView(finished, { actor: worker })).readyTaskIds, ["T2", "T3", "T4"]);
});

test("expanded plans register directly, preserving branch isolation and excluding handoff-only notes", () => {
  const tasks = expandSwarmPlanInput({
    tasks: [{
      taskId: "T1", roleId: "backend", title: "API", goal: "Add endpoint", writePaths: ["./src/a.ts"],
      isolation: "worktree", branchName: "feature/api", acceptance: ["private handoff details"],
    }, {
      taskId: "T2", roleId: "backend", title: "tests", goal: "Check response",
      dependsOn: ["T1"], contractRefs: ["api@1"],
    }],
  });
  const request = { actor: commander, operationId: "expanded", tasks, nowMs: 2 };
  const board = restore(success(registerSwarmTasks(empty(), request)).board);
  assert.deepEqual(board.tasks[0].writePaths, ["src/a.ts"]);
  assert.equal(board.tasks[0].branchName, "feature/api");
  assert.deepEqual(board.tasks[1].contractRefs, [{ contractKey: "api", version: 1 }]);
  assert.equal(JSON.stringify(board).includes("private handoff details"), false);
  expectCode(registerSwarmTasks(empty(), {
    ...request, tasks: [{ ...tasks[0], decisions: ["SECRET=example"] }],
  }), "SENSITIVE_CONTENT_REJECTED");
});

test("B06 ownership, lead authorization and task ancestry gate registration, resolution and root contracts", () => {
  const lead = { ...worker, leadTaskId: "T1" };
  const board = running(register([spec("T1", { allowLeadSpawn: true }), spec("outside")]));
  const child = spec("child", { parentTaskId: "T1" });
  const add = { actor: lead, operationId: "children", tasks: [child], nowMs: 6 };
  expectCode(registerSwarmTasks(board, { ...add, actor: worker }), "UNAUTHORIZED");
  expectCode(registerSwarmTasks(board, { ...add, actor: { ...other, leadTaskId: "T1" } }), "UNAUTHORIZED");
  expectCode(registerSwarmTasks(board, { ...add, tasks: [spec("extra")] }), "UNAUTHORIZED");
  expectCode(registerSwarmTasks(running(), add), "UNAUTHORIZED");
  expectCode(updateSwarmTask(board, { ...done, actor: other }), "UNAUTHORIZED");
  const family = success(registerSwarmTasks(board, add)).board;
  const childClaimed = success(claimSwarmTask(family, { ...claim, actor: other, taskId: "child" })).board;
  const retry = { kind: "reassign_task" as const, taskId: "child", expectedVersion: 2, ownerExited: true };
  expectCode(resolve(childClaimed, retry, worker), "UNAUTHORIZED");
  expectCode(resolve(childClaimed, { ...retry, taskId: "outside" }, lead), "UNAUTHORIZED");
  expectCode(resolve(childClaimed, { kind: "transition_run", status: "draining" }, lead), "UNAUTHORIZED");
  assert.equal(success(resolve(childClaimed, retry, lead)).board.tasks[2].status, "pending");
  const rootContract = success(postSwarmMessage(family, proposal)).board;
  const accept = { kind: "accept_contract" as const, contractKey: "api", version: 1 };
  expectCode(resolve(rootContract, accept, worker), "UNAUTHORIZED");
  expectCode(resolve(rootContract, accept, lead), "UNAUTHORIZED");
  const childContract = success(postSwarmMessage(family, { ...proposal, taskId: "child" })).board;
  assert.equal(success(resolve(childContract, accept, lead)).board.contracts[0].status, "accepted");
});

test("B07 restore keeps the assignment for reconciliation but requires a fresh live binding, even for retries", () => {
  const restored = restore(running());
  for (const actor of [
    { ...worker, bound: false }, { ...worker, generation: 2 }, { ...worker, runId: "next" }, { ...worker, serverId: "remote" },
  ]) {
    expectCode(updateSwarmTask(restored, { ...start, actor }), "UNAUTHORIZED");
    expectCode(updateSwarmTask(restored, { ...done, actor }), "UNAUTHORIZED");
    expectCode(postSwarmMessage(restored, { ...finding, actor }), "UNAUTHORIZED");
    expectCode(readSwarmBoardView(restored, { actor }), "UNAUTHORIZED");
  }
  assert.equal(restored.tasks[0].ownerAgentId, worker.agentId);
  assert.equal(restored.tasks[0].status, "in_progress");
  assert.equal(success(updateSwarmTask(restored, done)).board.tasks[0].status, "done");
});

test("B08 malformed JSON, unknown fields, corrupt graphs, ownership and receipt history fail closed", () => {
  const board = running();
  assert.equal(board.version, SWARM_BOARD_VERSION);
  assert.equal(SWARM_SNAPSHOT_RETENTION_MS, 86_400_000);
  assert.equal(SwarmBoardSnapshotSchema.safeParse(board).success, true);
  for (const raw of [null, "null", "{", "{}", "[]", "stale"]) expectCode(parseSwarmBoardSnapshot(raw), "INVALID_SNAPSHOT");
  expectCode(parseSwarmBoardSnapshot(JSON.stringify({ ...board, version: 2 })), "INVALID_SNAPSHOT");
  const task = board.tasks[0];
  for (const broken of [
    { ...board, obsolete: true }, { ...board, revision: 1 },
    { ...board, tasks: [{ ...task, ownerAgentId: null }] },
    { ...board, tasks: [{ ...task, dependsOn: ["T1"] }] },
    { ...board, tasks: [{ ...task, attempt: 2 }] },
    { ...board, tasks: [{ ...task, extra: 0 }] },
    { ...board, operationReceipts: [...board.operationReceipts, board.operationReceipts[0]] },
  ]) {
    expectCode(parseSwarmBoardSnapshot(JSON.stringify(broken)), "INVALID_SNAPSHOT");
    expectCode(serializeSwarmBoardSnapshot(broken), "INVALID_SNAPSHOT");
  }
});

test("B08 the 2 MiB bound counts UTF-8 bytes on load, serialization and before committing a mutation", () => {
  assert.equal(MAX_SWARM_SNAPSHOT_BYTES, 2 * 1024 * 1024);
  const json = success(serializeSwarmBoardSnapshot(empty())).json;
  success(parseSwarmBoardSnapshot(json.padEnd(MAX_SWARM_SNAPSHOT_BYTES)));
  expectCode(parseSwarmBoardSnapshot(json.padEnd(MAX_SWARM_SNAPSHOT_BYTES + 1)), "SNAPSHOT_TOO_LARGE");
  const tasks = Array.from({ length: 180 }, (_, index) => spec("t-" + index));
  const goal = "测".repeat(4096);
  const board = register(tasks);
  const large = { ...board, tasks: board.tasks.map(task => ({ ...task, goal })) };
  const raw = JSON.stringify(large);
  assert.ok(raw.length < MAX_SWARM_SNAPSHOT_BYTES);
  assert.ok(Buffer.byteLength(raw) > MAX_SWARM_SNAPSHOT_BYTES);
  expectCode(parseSwarmBoardSnapshot(raw), "SNAPSHOT_TOO_LARGE");
  expectCode(serializeSwarmBoardSnapshot(large), "SNAPSHOT_TOO_LARGE");
  const before = empty();
  expectCode(registerSwarmTasks(before, {
    actor: commander, operationId: "large", nowMs: 1, tasks: tasks.map(task => ({ ...task, goal })),
  }), "SNAPSHOT_TOO_LARGE");
  assert.equal(before.revision, 0);
});

test("B09 the ring rolls over independently of receipts, with gap detection and a lossless incremental cursor", () => {
  assert.equal(MAX_SWARM_MESSAGES, 256);
  assert.equal(MAX_SWARM_OPERATION_RECEIPTS, 1024);
  assert.equal(DEFAULT_SWARM_INCREMENTAL_LIMIT, 40);
  let board = empty();
  for (let i = 1; i <= MAX_SWARM_OPERATION_RECEIPTS + 1; i++) {
    board = success(postSwarmMessage(board, { ...finding, operationId: "m-" + i, body: String(i), nowMs: i })).board;
  }
  board = restore(board);
  assert.equal(board.messages.length, MAX_SWARM_MESSAGES);
  assert.equal(board.operationReceipts.length, MAX_SWARM_OPERATION_RECEIPTS);
  assert.equal(board.operationReceipts[0].operationId, "m-2");
  assert.equal(board.messages[0].revision, board.revision - MAX_SWARM_MESSAGES + 1);
  assert.equal(board.oldestAvailableRevision, board.messages[0].revision - 1);
  const stale = success(readSwarmBoardView(board, { actor: other, sinceRevision: 0 }));
  assert.equal(stale.needsResync, true);
  const recent = success(readSwarmBoardView(board, { actor: worker }));
  assert.equal(recent.messages.length, DEFAULT_SWARM_INCREMENTAL_LIMIT);
  assert.equal(recent.messages.at(-1)?.revision, board.revision);
  assert.equal(recent.totalMessages, 256);
  assert.equal(recent.omittedOlderMessages, 216);
  assert.equal(recent.hasOlderMessages, true);
  assert.equal(recent.firstReturnedRevision, recent.messages[0].revision);
  const prior = success(readSwarmBoardView(board, {
    actor: worker, beforeRevision: recent.firstReturnedRevision!, limit: 256,
  }));
  assert.deepEqual([...prior.messages, ...recent.messages], board.messages.map(publicMessage));
  assert.equal(prior.hasOlderMessages, false);
  assert.equal(prior.omittedOlderMessages, 0);
  const expired = success(readSwarmBoardView(board, { actor: worker, beforeRevision: board.oldestAvailableRevision }));
  assert.equal(expired.needsResync, true);
  assert.equal(expired.firstReturnedRevision, null);
  assert.deepEqual(expired.messages, []);
  expectCode(readSwarmBoardView(board, { actor: worker, beforeRevision: 3, sinceRevision: 0 }), "INVALID_TRANSITION");
  expectCode(readSwarmBoardView(board, { actor: worker, beforeRevision: 0 }), "INVALID_TRANSITION");
  let cursor = board.oldestAvailableRevision;
  const received = [];
  while (cursor < board.revision) {
    const page = success(readSwarmBoardView(board, { actor: worker, sinceRevision: cursor, limit: 13 }));
    assert.equal(page.needsResync, false);
    assert.ok(page.nextRevision > cursor);
    assert.ok(page.messages.length <= 13);
    received.push(...page.messages);
    cursor = page.nextRevision;
  }
  assert.deepEqual(received, board.messages.map(publicMessage));
  assert.deepEqual(success(readSwarmBoardView(board, { actor: worker, sinceRevision: cursor })).messages, []);
  const replay = success(postSwarmMessage(board, { ...finding, operationId: "m-2", body: "2" }));
  assert.equal(replay.receipt.revision, 2);
  assert.equal(replay.board, board);
});

test("task post replays from the message ring after 1,024 other writes evict its receipt", () => {
  const claimed = success(claimSwarmTask(register([spec(), spec("T2")]), claim)).board;
  const second = success(claimSwarmTask(claimed, { ...claim, actor: other, taskId: "T2" })).board;
  const post = { ...finding, taskId: "T1" };
  const first = success(postSwarmMessage(second, post));
  let board = first.board;
  for (let i = 0; i < MAX_SWARM_OPERATION_RECEIPTS; i++) {
    board = success(updateSwarmTask(board, {
      ...start, actor: other, taskId: "T2", expectedVersion: board.tasks[1].version,
      operationId: "progress-" + i, progressNote: "step " + i, nowMs: i + 6,
    })).board;
  }
  board = restore(board);
  assert.equal(board.operationReceipts.length, 1024);
  assert.ok(board.operationReceipts.every(receipt => receipt.operationId !== post.operationId));
  assert.equal(board.tasks[0].version, 2);
  assert.equal(board.messages.length, 1);
  assert.equal(board.messages[0].operationId, post.operationId);
  const replay = success(postSwarmMessage(board, { ...post, nowMs: 2000 }));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, first.receipt);
  assert.equal(replay.board, board);
  assert.equal(success(postSwarmMessage(board, { ...post, actor: other })).replayed, false);
  expectCode(postSwarmMessage(board, { ...post, taskId: "T2" }), "OPERATION_ID_CONFLICT");
  const ringOnly = { ...board, postOperationDigests: undefined };
  assert.equal(success(postSwarmMessage(ringOnly, post)).replayed, true);
  expectCode(postSwarmMessage(ringOnly, { ...post, body: "changed" }), "OPERATION_ID_CONFLICT");
  expectCode(postSwarmMessage(ringOnly, { ...post, toAgentIds: ["other"] }), "OPERATION_ID_CONFLICT");
  expectCode(postSwarmMessage(board, { ...post, actor: { ...worker, bound: false } }), "UNAUTHORIZED");
  const legacy = publicMessage(board.messages[0]);
  for (const message of [legacy, { ...legacy, operationId: null }]) {
    const restored = restore({ ...board, messages: [message] });
    assert.deepEqual(success(readSwarmBoardView(restored, { actor: commander })).messages, [legacy]);
  }
});

test("B09 mentions deduplicate per author, recipient and summary, and only reach addressed agents, roles or owners", () => {
  const board = running();
  const mention = {
    ...finding, actor: commander, kind: "mention" as const, summary: "check", toAgentIds: [other.agentId, other.agentId],
  };
  const first = success(postSwarmMessage(board, mention)).board;
  assert.deepEqual(first.messages[0].toAgentIds, [other.agentId]);
  const duplicate = success(postSwarmMessage(first, { ...mention, operationId: "dupe", body: "changed" }));
  assert.equal(duplicate.receipt.deduplicated, true);
  assert.equal(duplicate.board.revision, first.revision);
  assert.equal(duplicate.board.messages.length, 1);
  const second = success(postSwarmMessage(duplicate.board, {
    ...mention, operationId: "additional", toRoleIds: ["frontend"], toTaskIds: ["T1"],
  })).board;
  assert.deepEqual(second.messages[1].toAgentIds, []);
  const read = (actor: SwarmActor) => success(readSwarmBoardView(second, { actor })).messages;
  assert.deepEqual(read(worker), [publicMessage(second.messages[1])]);
  assert.deepEqual(read(other), [publicMessage(second.messages[0])]);
  assert.deepEqual(read(frontend), [publicMessage(second.messages[1])]);
  assert.deepEqual(read({ ...worker, agentId: "unrelated" }), []);
  const third = success(postSwarmMessage(second, { ...mention, actor: frontend })).board;
  assert.equal(third.messages.length, 3);
  expectCode(postSwarmMessage(third, { ...mention, operationId: "no-target", toAgentIds: [] }), "INVALID_TRANSITION");
});

test("B10 credential families are detected before truncation, never echoed or retained in any writable text", () => {
  const board = running();
  const secrets = [
    "Authorization: Basic sampleValue", "authorization = Bearer demo", "BEARER abc.def.xyz",
    "sk-proj-sample", "AIzaSampleKey", "ghp_example", "gho_example", "xoxb-demo", "AKIAEXAMPLE",
    "-----BEGIN RSA PRIVATE KEY-----\nexample\n-----END RSA PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY-----\ndata",
    "API_KEY=example", "TOKEN='sample'", "export SERVICE_SECRET=demo", "db_password = sample",
    "--api-key example-value", "--api_key=example", "tool --token sample", '--auth-token="example"',
    "--access_token sample", "--secret 'sample value'", "--password sample", '-H "Authorization: Bearer example"',
    'npm --auth-token sample', 'curl --API_KEY "example"', '{"access_token":"example"}', "auth_token: sample",
    "postgresql://user:sample@localhost/db", "mongodb+srv://user:sample@host/db", "redis://:sample@localhost",
  ];
  for (const value of secrets) {
    assert.equal(detectSensitiveSwarmSecret(value), true);
    assert.equal(sanitizeSwarmText("safe prefix " + value, 16), "[REDACTED]");
    assert.equal(sanitizeSwarmText(value, 3), "[RE");
    for (const result of [
      postSwarmMessage(board, { ...finding, body: value }),
      postSwarmMessage(board, { ...proposal, summary: value }),
      postSwarmMessage(board, { ...finding, toAgentIds: [value] }),
      postSwarmMessage(board, { ...finding, operationId: value }),
      updateSwarmTask(board, { ...done, evidence: value }),
      updateSwarmTask(board, { ...done, progressNote: value }),
      updateSwarmTask(board, { ...done, blocker: value }),
      registerSwarmTasks(board, { actor: commander, operationId: "x", nowMs: 5, tasks: [spec("x", { goal: value })] }),
    ]) {
      expectCode(result, "SENSITIVE_CONTENT_REJECTED");
      assert.equal(JSON.stringify(result).includes(value), false);
    }
    const corrupted = { ...board, tasks: [{ ...board.tasks[0], evidence: value }] };
    expectCode(parseSwarmBoardSnapshot(JSON.stringify(corrupted)), "SENSITIVE_CONTENT_REJECTED");
    expectCode(serializeSwarmBoardSnapshot(corrupted), "SENSITIVE_CONTENT_REJECTED");
    assert.equal(success(serializeSwarmBoardSnapshot(board)).json.includes(value), false);
  }
  assert.equal(sanitizeSwarmText("abcdef", 3), "abc");
  assert.equal(sanitizeSwarmText("a🚀", 2), "a");
  assert.equal(sanitizeSwarmText("abcdef", -1), "");
  assert.equal(detectSensitiveSwarmSecret("task-api: review token handling"), false);
  assert.equal(board.revision, 3);
});

test("design tokens and CLI documentation remain usable while adjacent credentials are rejected", () => {
  const board = running();
  for (const prefix of ["design", "color", "style", "theme", "spacing", "font", "layout", "css", "ui", "motion"]) {
    const value = prefix + "-token: " + (prefix === "color" ? "#fff" : "primary");
    assert.equal(detectSensitiveSwarmSecret(value), false, value);
    assert.equal(sanitizeSwarmText(value, 100), value);
    const posted = success(postSwarmMessage(board, { ...finding, body: value })).board;
    assert.equal(restore(posted).messages[0].body, value);
    assert.equal(detectSensitiveSwarmSecret(value + " --api-key example-value"), true);
    assert.equal(detectSensitiveSwarmSecret(value + " access_token=example"), true);
  }
  for (const value of ["--api-key", "tool --token --help", "style-token", "CSS-TOKEN = #eee", '"ui-token": "btn"']) {
    assert.equal(detectSensitiveSwarmSecret(value), false, value);
  }
});

test("B10 message, contract and evidence limits are inclusive with no oversized log retention", () => {
  const board = running();
  assert.equal(MAX_SWARM_MESSAGE_CHARS, 1500);
  assert.equal(MAX_SWARM_CONTRACT_CHARS, 4096);
  const body = "a".repeat(MAX_SWARM_MESSAGE_CHARS);
  const contract = "c".repeat(MAX_SWARM_CONTRACT_CHARS);
  success(postSwarmMessage(board, { ...finding, body }));
  const posted = restore(success(postSwarmMessage(board, { ...proposal, body: contract })).board);
  assert.equal(posted.messages[0].body.length, MAX_SWARM_MESSAGE_CHARS);
  assert.equal(posted.contracts[0].body, contract);
  expectCode(postSwarmMessage(board, { ...finding, body: body + "!" }), "PAYLOAD_TOO_LARGE");
  expectCode(postSwarmMessage(board, { ...proposal, body: contract + "!" }), "PAYLOAD_TOO_LARGE");
  const overflow = expectCode(updateSwarmTask(board, { ...done, evidence: body + "!" }), "PAYLOAD_TOO_LARGE");
  assert.ok(overflow.issues);
  assert.equal(overflow.issues[0].field, "evidence");
  assert.match(overflow.issues[0].reason, /1500.*1501/);
  assert.equal(board.messages.length, 0);
  assert.equal(board.contracts.length, 0);
});

test("B11 identical run, task and operation IDs under different commanders remain isolated", () => {
  const another = { ...commander, agentId: "second", rootCommanderId: "second" };
  const first = register();
  const second = register([spec()], empty("second"), another);
  const claimed = success(claimSwarmTask(first, claim)).board;
  expectCode(claimSwarmTask(second, claim), "UNAUTHORIZED");
  expectCode(readSwarmBoardView(claimed, { actor: another }), "UNAUTHORIZED");
  expectCode(resolve(second, { kind: "transition_run", status: "draining" }), "UNAUTHORIZED");
  const secondClaim = success(claimSwarmTask(second, { ...claim, actor: { ...other, rootCommanderId: "second" } }));
  assert.equal(secondClaim.board.tasks[0].ownerAgentId, other.agentId);
  assert.equal(claimed.tasks[0].ownerAgentId, worker.agentId);
  assert.equal(first.tasks[0].ownerAgentId, null);
});

test("draining freezes dispatch and progress, admits bound terminal evidence, and completion freezes all new writes", () => {
  const board = running(register([spec(), spec("T2")]));
  const draining = success(resolve(board, { kind: "transition_run", status: "draining" })).board;
  const complete = { kind: "transition_run" as const, status: "completed" as const };
  const add = { actor: commander, operationId: "add", tasks: [spec("T3")], nowMs: 8 };
  const newClaim = { ...claim, actor: other, taskId: "T2" };
  assert.deepEqual(success(readSwarmBoardView(draining, { actor: commander })).readyTaskIds, []);
  expectCode(registerSwarmTasks(draining, add), "RUN_DRAINING");
  expectCode(claimSwarmTask(draining, newClaim), "RUN_DRAINING");
  expectCode(postSwarmMessage(draining, finding), "RUN_DRAINING");
  expectCode(updateSwarmTask(draining, { ...done, status: "in_progress" }), "RUN_DRAINING");
  expectCode(updateSwarmTask(draining, { ...done, evidence: undefined }), "RUN_DRAINING");
  expectCode(updateSwarmTask(draining, { ...done, actor: other }), "UNAUTHORIZED");
  expectCode(resolve(draining, complete), "INVALID_TRANSITION");
  const terminal = success(updateSwarmTask(draining, done)).board;
  const completed = success(resolve(terminal, complete)).board;
  assert.equal(restore(completed).status, "completed");
  expectCode(registerSwarmTasks(completed, add), "RUN_DRAINING");
  expectCode(claimSwarmTask(completed, newClaim), "RUN_DRAINING");
  expectCode(updateSwarmTask(completed, { ...done, operationId: "extra" }), "RUN_DRAINING");
  assert.equal(success(updateSwarmTask(completed, done)).replayed, true);
});

test("a draining run admits one blocked report, and only its commander can make it active again", () => {
  const board = running(register([spec(), spec("T2")]));
  const resume = { kind: "transition_run" as const, status: "active" as const };
  expectCode(resolve(board, resume), "INVALID_TRANSITION");
  const draining = success(resolve(board, { kind: "transition_run", status: "draining" })).board;
  const report = { ...done, status: "blocked" as const, evidence: undefined };
  expectCode(updateSwarmTask(draining, report), "INVALID_TRANSITION");
  const blocked = success(updateSwarmTask(draining, { ...report, blocker: "needs access" })).board;
  assert.partialDeepStrictEqual(blocked.tasks[0], { status: "blocked", ownerAgentId: worker.agentId, blocker: "needs access" });
  const again = { ...report, operationId: "again", expectedVersion: blocked.tasks[0].version, blocker: "still waiting" };
  expectCode(updateSwarmTask(blocked, again), "RUN_DRAINING");
  expectCode(resolve(blocked, resume, worker), "UNAUTHORIZED");
  const resumed = restore(success(resolve(blocked, resume)).board);
  assert.equal(resumed.status, "active");
  assert.equal(resumed.revision, blocked.revision + 1);
  assert.deepEqual(resumed.tasks, blocked.tasks);
  assert.deepEqual(success(readSwarmBoardView(resumed, { actor: commander })).readyTaskIds, ["T2"]);
  success(claimSwarmTask(resumed, { ...claim, actor: other, taskId: "T2" }));
  const terminal = success(updateSwarmTask(draining, done)).board;
  const completed = success(resolve(terminal, { kind: "transition_run", status: "completed" })).board;
  expectCode(resolve(completed, resume), "RUN_DRAINING");
});

test("only Root with confirmed exit can fail a live draining task, preserving CAS and completion", () => {
  const claimed = success(claimSwarmTask(register(), claim)).board;
  const active = success(updateSwarmTask(claimed, start)).board;
  const blocked = success(updateSwarmTask(active, { ...done, status: "blocked", waitingOn: ["review"] })).board;
  for (const board of [claimed, active, blocked]) {
    const finish = {
      actor: commander, taskId: "T1", expectedVersion: board.tasks[0].version, status: "failed" as const,
      confirmedOwnerExited: true, operationId: "owner-exit", blocker: "owner exited", nowMs: 10,
    };
    expectCode(updateSwarmTask(board, finish), "INVALID_TRANSITION");
    const draining = success(resolve(board, { kind: "transition_run", status: "draining" })).board;
    expectCode(updateSwarmTask(draining, { ...finish, confirmedOwnerExited: undefined }), "UNAUTHORIZED");
    expectCode(updateSwarmTask(draining, { ...finish, confirmedOwnerExited: false }), "UNAUTHORIZED");
    expectCode(updateSwarmTask(draining, { ...finish, actor: worker }), "UNAUTHORIZED");
    expectCode(updateSwarmTask(draining, { ...finish, status: "done", evidence: "claimed" }), "INVALID_TRANSITION");
    expectCode(updateSwarmTask(draining, { ...finish, expectedVersion: 1 }), "VERSION_CONFLICT");
    expectCode(updateSwarmTask(draining, { ...finish, attempt: 2 }), "VERSION_CONFLICT");
    const terminal = restore(success(updateSwarmTask(draining, finish)).board);
    assert.partialDeepStrictEqual(terminal.tasks[0], {
      status: "failed", ownerAgentId: worker.agentId, waitingOn: [], blocker: "owner exited", version: finish.expectedVersion + 1,
    });
    expectCode(updateSwarmTask(terminal, { ...finish, operationId: "again" }), "INVALID_TRANSITION");
    const completed = restore(success(resolve(terminal, { kind: "transition_run", status: "completed" })).board);
    assert.equal(success(updateSwarmTask(completed, finish)).replayed, true);
    assert.equal(success(readSwarmBoardView(completed, { actor: commander })).counts.failed, 1);
  }
});

test("contract proposals version monotonically, acceptance binds consumers, breaking changes require targeted review", () => {
  const board = register([
    spec("T1", { contractRefs: ["api@1"] }), spec("T2", { contractRefs: ["api"] }),
    spec("T3", { contractRefs: [{ contractKey: "api", version: 2 }] }), spec("T4"),
  ]);
  const accept = { kind: "accept_contract" as const, contractKey: "api", version: 1 };
  expectCode(resolve(board, accept), "CONTRACT_NOT_FOUND");
  expectCode(claimSwarmTask(board, claim), "UNMET_DEPENDENCY");
  const proposed = success(postSwarmMessage(board, proposal)).board;
  assert.equal(proposed.contracts[0].status, "proposed");
  assert.equal(proposed.messages[0].contractVersion, 1);
  expectCode(claimSwarmTask(proposed, claim), "UNMET_DEPENDENCY");
  const first = success(resolve(proposed, accept)).board;
  const view = success(readSwarmBoardView(first, { actor: worker, sinceRevision: proposed.revision }));
  assert.deepEqual(view.readyTaskIds, ["T1", "T2", "T4"]);
  assert.deepEqual(view.messages, []);
  assert.equal(view.contracts[0].status, "accepted");
  assert.equal(first.tasks[1].contractRefs[0].version, 1);
  const claimed = success(claimSwarmTask(first, claim)).board;
  const second = success(postSwarmMessage(claimed, { ...proposal, operationId: "v2", breaking: true })).board;
  assert.equal(second.tasks[0].needsContractReview, false);
  assert.equal(second.messages[1].contractVersion, 2);
  const changed = restore(success(resolve(second, { ...accept, version: 2 })).board);
  assert.deepEqual(changed.contracts.map(item => item.status), ["superseded", "accepted"]);
  assert.deepEqual(changed.tasks.map(task => task.needsContractReview), [true, true, false, false]);
  assert.deepEqual(success(readSwarmBoardView(changed, { actor: worker })).readyTaskIds, ["T3", "T4"]);
  expectCode(updateSwarmTask(changed, start), "VERSION_CONFLICT");
  expectCode(resolve(changed, accept), "INVALID_TRANSITION");
  const reviewed = success(resolve(changed, { kind: "unblock_task", taskId: "T2", expectedVersion: 3 })).board;
  assert.equal(reviewed.tasks[1].contractRefs[0].version, 2);
  assert.equal(reviewed.tasks[1].needsContractReview, false);
  assert.deepEqual(success(readSwarmBoardView(reviewed, { actor: worker })).readyTaskIds, ["T2", "T3", "T4"]);
});

test("worktree delivery has a distinct pending review, acceptance and merge sequence", () => {
  const board = running(register([spec("T1", { isolation: "worktree", workspaceId: "workspace" })]));
  const deliver = { kind: "set_integration_status" as const, taskId: "T1", expectedVersion: 4, integrationStatus: "accepted" as const };
  expectCode(updateSwarmTask(board, { ...done, evidence: undefined }), "INVALID_TRANSITION");
  const finished = success(updateSwarmTask(board, done)).board;
  assert.equal(finished.tasks[0].integrationStatus, "pending_review");
  expectCode(resolve(finished, { ...deliver, integrationStatus: "merged" }), "INVALID_TRANSITION");
  expectCode(resolve(finished, deliver, worker), "UNAUTHORIZED");
  const accepted = success(resolve(finished, deliver)).board;
  const merged = success(resolve(accepted, { ...deliver, expectedVersion: 5, integrationStatus: "merged" })).board;
  assert.equal(merged.tasks[0].integrationStatus, "merged");
  assert.equal(merged.tasks[0].status, "done");
  expectCode(resolve(merged, { kind: "reassign_task", taskId: "T1", expectedVersion: 6, ownerExited: true }), "INVALID_TRANSITION");
  const draining = success(resolve(finished, { kind: "transition_run", status: "draining" })).board;
  const reviewed = success(resolve(draining, deliver)).board;
  const integrated = success(resolve(reviewed, { ...deliver, expectedVersion: 5, integrationStatus: "merged" })).board;
  assert.equal(restore(integrated).tasks[0].integrationStatus, "merged");
});

test("compatible contract acceptance clears explicit waits and failed attempts require authorized retry", () => {
  const planned = register([spec("T1", { contractRefs: ["api@1"] })]);
  const proposed = success(postSwarmMessage(planned, proposal)).board;
  const accept = { kind: "accept_contract" as const, contractKey: "api", version: 1 };
  const board = running(success(resolve(proposed, accept)).board);
  const progress = success(updateSwarmTask(board, {
    ...start, expectedVersion: 3, operationId: "progress", progressNote: "first pass", nowMs: 10,
  })).board;
  assert.equal(progress.tasks[0].lastProgressAtMs, 10);
  const blocked = success(updateSwarmTask(progress, {
    ...start, operationId: "wait", expectedVersion: 4, status: "blocked", waitingOn: ["api@2"],
  })).board;
  const next = success(postSwarmMessage(blocked, { ...proposal, operationId: "second" })).board;
  const released = success(resolve(next, { ...accept, version: 2 })).board;
  assert.equal(released.tasks[0].status, "in_progress");
  assert.deepEqual(released.tasks[0].waitingOn, []);
  assert.deepEqual(released.tasks[0].contractRefs, [{ contractKey: "api", version: 2 }]);
  assert.equal(released.tasks[0].needsContractReview, false);
  const failed = success(updateSwarmTask(released, {
    ...done, expectedVersion: 6, status: "failed", evidence: "tests failed", blocker: "invalid schema",
  })).board;
  const retry = { kind: "reassign_task" as const, taskId: "T1", expectedVersion: 7, ownerExited: true };
  expectCode(resolve(failed, retry, worker), "UNAUTHORIZED");
  const pending = restore(success(resolve(failed, retry)).board);
  assert.equal(pending.tasks[0].attempt, 2);
  assert.equal(pending.tasks[0].status, "pending");
  assert.equal(pending.tasks[0].blocker, null);
  assert.equal(pending.tasks[0].evidence, null);
});

test("the 512 task cap includes historical tasks and rejects additional batches without partial registration", () => {
  assert.equal(MAX_SWARM_TASKS, 512);
  const board = register(Array.from({ length: MAX_SWARM_TASKS }, (_, i) => spec("task-" + i)));
  const add = { actor: commander, operationId: "new", nowMs: 3, tasks: [spec()] };
  expectCode(registerSwarmTasks(board, add), "TASK_LIMIT_EXCEEDED");
  assert.equal(board.tasks.length, MAX_SWARM_TASKS);
  assert.equal(board.revision, 1);
  const claimed = success(claimSwarmTask(board, { ...claim, taskId: "task-0" })).board;
  const retry = success(resolve(claimed, {
    kind: "reassign_task", taskId: "task-0", expectedVersion: 2, ownerExited: true,
  })).board;
  const replace = { ...add, tasks: [spec("task-0")], reassignTaskIds: new Set(["task-0"]) };
  assert.equal(success(registerSwarmTasks(retry, replace)).board.tasks.length, MAX_SWARM_TASKS);
  expectCode(registerSwarmTasks(retry, { ...replace, tasks: [...replace.tasks, spec()] }), "TASK_LIMIT_EXCEEDED");
});

test("pending reassignments record unowned attempts, and direct replans revalidate conflicts and Lead scope", () => {
  const board = register([spec(), spec("T2", { writePaths: ["src/api.ts"] })]);
  const pending = success(resolve(board, { kind: "reassign_task", ...target, ownerExited: false })).board;
  assert.partialDeepStrictEqual(restore(pending).tasks[0], {
    status: "pending", attempt: 2, ownerAgentId: null, previousOwnerAgentIds: [null],
  });
  const retry = { actor: commander, operationId: "retry", nowMs: 8, tasks: [spec()], replanTaskIds: new Set(["T1"]) };
  const replanned = success(registerSwarmTasks(board, retry)).board;
  expectCode(registerSwarmTasks(board, {
    ...retry, reassignTaskIds: retry.replanTaskIds, tasks: [spec(), spec()],
  }), "UNMET_DEPENDENCY");
  assert.partialDeepStrictEqual(restore(replanned).tasks[0], { attempt: 2, version: 2, previousOwnerAgentIds: [null] });
  assert.ok(success(registerSwarmTasks(replanned, { ...retry, replanTaskIds: undefined })).replayed);
  for (const patch of [{ dependsOn: ["T1"] }, { writePaths: ["src/api.ts"] }]) {
    expectCode(registerSwarmTasks(board, { ...retry, tasks: [spec("T1", patch)] }), "UNMET_DEPENDENCY");
  }
  const family = running(register([spec("T1", { allowLeadSpawn: true }), spec("T2")]));
  expectCode(registerSwarmTasks(family, {
    ...retry, actor: { ...worker, leadTaskId: "T1" }, tasks: [spec("T2", { parentTaskId: "T1" })],
    replanTaskIds: new Set(["T2"]),
  }), "UNAUTHORIZED");
});

test("post digests outlive both rings, reject conflicting payloads and fail explicitly when full", () => {
  const first = success(postSwarmMessage(empty(), finding));
  let board = first.board;
  for (let index = 0; index <= MAX_SWARM_OPERATION_RECEIPTS; index++) {
    board = success(postSwarmMessage(board, { ...finding, operationId: "post-" + index })).board;
  }
  board = restore(board);
  assert.ok(!board.messages.some(item => item.operationId === finding.operationId));
  assert.ok(!board.operationReceipts.some(item => item.operationId === finding.operationId));
  const replay = success(postSwarmMessage(board, finding));
  assert.ok(replay.replayed);
  assert.equal(replay.board, board);
  assert.deepEqual(replay.receipt, first.receipt);
  for (const change of [{ body: "changed" }, { summary: "changed" }, { kind: "evidence" as const }, { toRoleIds: ["qa"] }]) {
    expectCode(postSwarmMessage(board, { ...finding, ...change }), "OPERATION_ID_CONFLICT");
  }
  const digests = [...board.postOperationDigests!];
  while (digests.length < MAX_SWARM_POST_DIGESTS) {
    const revision = digests.length + 1;
    digests.push({ ...first.receipt, revision, operationId: "other-" + revision, messageId: "message-" + revision });
  }
  const full = restore({ ...board, revision: digests.length, postOperationDigests: digests });
  expectCode(postSwarmMessage(full, { ...finding, operationId: "one-more" }), "POST_DIGEST_LIMIT_EXCEEDED");
  assert.ok(success(postSwarmMessage(full, finding)).replayed);
});

test("curl user and proxy credentials are blocked at input and snapshot boundaries", () => {
  const board = success(postSwarmMessage(empty(), finding)).board;
  for (const flag of ["--user", "--proxy-user", "-u", "-U"]) {
    for (const value of [" user:pass", "=user:pass", ' "user:pass"', "='user:pass'", " 'user:two words'"]) {
      const body = "curl " + flag + value;
      assert.ok(detectSensitiveSwarmSecret(body), body);
      assert.ok(detectSensitiveSwarmSecret(flag + value), body);
      expectCode(postSwarmMessage(empty(), { ...finding, body }), "SENSITIVE_CONTENT_REJECTED");
      const unsafe = { ...board, messages: [{ ...board.messages[0], body }] };
      expectCode(serializeSwarmBoardSnapshot(unsafe), "SENSITIVE_CONTENT_REJECTED");
      expectCode(parseSwarmBoardSnapshot(JSON.stringify(unsafe)), "SENSITIVE_CONTENT_REJECTED");
    }
  }
  for (const body of ["design-token: theme", "build-u user:pass", "curl -u username", "design-U=abc:123"]) {
    assert.equal(detectSensitiveSwarmSecret(body), false);
  }
});

test("separately quoted curl options reject all 16 credential combinations on write and recovery", () => {
  const board = success(postSwarmMessage(empty(), finding)).board;
  for (const flag of ["--user", "--proxy-user", "-u", "-U"]) {
    for (const quote of ['"', "'"]) {
      for (const credentials of ["demo:example", quote + "demo:example" + quote]) {
        const body = "curl " + quote + flag + quote + " " + credentials;
        assert.ok(detectSensitiveSwarmSecret(body), body);
        assert.equal(sanitizeSwarmText(body, 200), "[REDACTED]");
        expectCode(postSwarmMessage(empty(), { ...finding, body }), "SENSITIVE_CONTENT_REJECTED");
        const unsafe = { ...board, messages: [{ ...board.messages[0], body }] };
        expectCode(serializeSwarmBoardSnapshot(unsafe), "SENSITIVE_CONTENT_REJECTED");
        expectCode(parseSwarmBoardSnapshot(JSON.stringify(unsafe)), "SENSITIVE_CONTENT_REJECTED");
      }
    }
  }
  for (const body of ["design-token: theme", "auth-token-ui", 'curl "--user" demo', "curl '-u' 'demo'"]) {
    assert.equal(detectSensitiveSwarmSecret(body), false);
    assert.equal(restore(success(postSwarmMessage(empty(), { ...finding, body })).board).messages[0].body, body);
  }
});

test("whole-argument quotes and attached curl credentials are rejected on write and recovery", () => {
  const board = success(postSwarmMessage(empty(), finding)).board;
  for (const flag of ["--user=", "--proxy-user=", "-u=", "-u", "-U=", "-U"]) {
    for (const quote of ['"', "'", ""]) {
      const arg = quote + flag + "demo:example" + quote;
      for (const body of [arg, "curl " + arg]) {
        assert.ok(detectSensitiveSwarmSecret(body), body);
        expectCode(postSwarmMessage(empty(), { ...finding, body }), "SENSITIVE_CONTENT_REJECTED");
        const unsafe = { ...board, messages: [{ ...board.messages[0], body }] };
        expectCode(serializeSwarmBoardSnapshot(unsafe), "SENSITIVE_CONTENT_REJECTED");
        expectCode(parseSwarmBoardSnapshot(JSON.stringify(unsafe)), "SENSITIVE_CONTENT_REJECTED");
      }
    }
  }
  for (const body of ["design-token: theme", "style-token: primary", 'curl "--user=demo"', "build-u demo:example"]) {
    assert.equal(detectSensitiveSwarmSecret(body), false);
    assert.equal(restore(success(postSwarmMessage(empty(), { ...finding, body })).board).messages[0].body, body);
  }
});

test("plan digests are scoped by actor, survive a snapshot without the receipt ring and enforce an explicit limit", () => {
  const original = empty();
  assert.equal(restore(original).planOperationDigests, undefined);
  const plan = { fingerprint: "plan:" + "a".repeat(64), ticketIds: ["issued"] };
  const input = {
    actor: commander, operationId: "plan", nowMs: 2, tasks: [spec("T1", { isolation: "worktree", branchName: "old" })], plan,
  };
  const first = success(registerSwarmTasks(original, input));
  const board = restore({ ...first.board, operationReceipts: [] });
  const key = JSON.stringify([commander.agentId, input.operationId]);
  const digest = board.planOperationDigests![key];
  assert.partialDeepStrictEqual(digest, {
    taskIds: ["T1"], branchNames: ["old"], ticketIds: ["issued"], recordedAtMs: 2, fingerprint: plan.fingerprint,
  });
  const replay = success(registerSwarmTasks(board, input));
  assert.ok(replay.replayed);
  assert.deepEqual(replay.receipt, first.receipt);
  expectCode(registerSwarmTasks(board, { ...input, plan: { ...plan, fingerprint: "plan:" + "b".repeat(64) } }),
    "OPERATION_ID_CONFLICT");
  expectCode(postSwarmMessage(board, { ...finding, actor: commander, operationId: input.operationId }), "OPERATION_ID_CONFLICT");
  assert.ok(success(postSwarmMessage(board, { ...finding, operationId: input.operationId })).board);
  for (const change of [{ taskIds: ["nonexistent"] }, { ticketIds: [] }, { agentId: "other" }, { fingerprint: "invalid" }]) {
    expectCode(parseSwarmBoardSnapshot(JSON.stringify({
      ...board, planOperationDigests: { [key]: { ...digest, ...change } },
    })), "INVALID_SNAPSHOT");
  }
  const plans = { ...board.planOperationDigests };
  for (let index = 1; index < MAX_SWARM_PLAN_OPERATION_DIGESTS; index++) {
    const operationId = "other-" + index;
    plans[JSON.stringify([commander.agentId, operationId])] = { ...digest, operationId, ticketIds: ["ticket-" + index] };
  }
  const full = restore({ ...board, planOperationDigests: plans });
  expectCode(registerSwarmTasks(full, { ...input, operationId: "extra", tasks: [spec("T2")] }), "PLAN_IDEMPOTENCY_LIMIT_REACHED");
  assert.ok(success(registerSwarmTasks(full, input)).replayed);
  const extra = { ...digest, operationId: "extra" };
  plans[JSON.stringify([extra.agentId, extra.operationId])] = extra;
  expectCode(serializeSwarmBoardSnapshot({ ...board, planOperationDigests: plans }), "INVALID_SNAPSHOT");
});

function boardWithEvictedProposals() {
  const first = success(postSwarmMessage(empty(), proposal)).board;
  let board = success(postSwarmMessage(first, { ...proposal, operationId: "next" })).board;
  for (let i = 0; i < MAX_SWARM_MESSAGES; i++) {
    board = success(postSwarmMessage(board, { ...finding, operationId: "m-" + i })).board;
  }
  return restore(board);
}

test("backward paging reaches retained contracts even after the message ring evicts both proposals", () => {
  const board = boardWithEvictedProposals();
  assert.equal(board.oldestAvailableRevision, 2);
  const query = { actor: commander, limit: 1 };
  const page = success(readSwarmBoardView(board, { ...query, beforeRevision: board.messages[0].revision }));
  assert.deepEqual(page.messages, []);
  assert.deepEqual(page.contracts.map(item => item.revision), [2]);
  assert.partialDeepStrictEqual(page, { omittedOlderMessages: 0, omittedOlderContracts: 1, hasOlderMessages: true });
  assert.equal(page.nextRevision, 2);
  const older = success(readSwarmBoardView(board, { ...query, beforeRevision: page.firstReturnedRevision! }));
  assert.deepEqual(older.contracts.map(item => item.revision), [1]);
  assert.ok(!("omittedOlderContracts" in older));
  assert.equal(older.hasOlderMessages, false);
  assert.equal(older.nextRevision, 1);
});

test("forward reads across a message gap page retained contracts before newer messages", () => {
  const board = boardWithEvictedProposals();
  const actor = commander;
  const start = success(readSwarmBoardView(board, { actor, sinceRevision: 0, limit: 256 }));
  assert.equal(start.needsResync, true);
  assert.deepEqual(start.contracts.map(item => item.revision), [1, 2]);
  assert.equal(start.nextRevision, 256);
  const tail = success(readSwarmBoardView(board, { actor, sinceRevision: start.nextRevision }));
  assert.deepEqual([...start.messages, ...tail.messages], board.messages.map(publicMessage));
  const previous = success(readSwarmBoardView(board, { actor, beforeRevision: 2, limit: 1 }));
  assert.equal(previous.nextRevision, 1);
  const forward = success(readSwarmBoardView(board, { actor, sinceRevision: previous.nextRevision, limit: 1 }));
  assert.equal(forward.needsResync, true);
  assert.deepEqual(forward.contracts.map(item => item.revision), [2]);
  assert.deepEqual(forward.messages, []);
  assert.equal(forward.nextRevision, 2);
  const next = success(readSwarmBoardView(board, { actor, sinceRevision: forward.nextRevision, limit: 1 }));
  assert.equal(next.needsResync, false);
  assert.deepEqual(next.messages.map(item => item.revision), [3]);
  assert.partialDeepStrictEqual(next, { omittedOlderMessages: 0, omittedOlderContracts: 2, hasOlderMessages: true });
});

test("switching from a reverse page to forward reads resumes at the last returned revision, including empty pages", () => {
  let board = empty();
  for (const operationId of ["one", "two", "three", "four"]) {
    board = success(postSwarmMessage(board, { ...finding, operationId })).board;
  }
  const actor = commander;
  const previous = success(readSwarmBoardView(board, { actor, beforeRevision: 3 }));
  assert.equal(previous.nextRevision, 2);
  const forward = success(readSwarmBoardView(board, { actor, sinceRevision: previous.nextRevision }));
  assert.deepEqual(forward.messages.map(item => item.revision), [3, 4]);
  const emptyPage = success(readSwarmBoardView(board, { actor, beforeRevision: 1 }));
  assert.equal(emptyPage.firstReturnedRevision, null);
  assert.equal(emptyPage.nextRevision, 0);
});

test("task history filters before pagination and returns atomic proposal revisions and completed assignments", () => {
  const active = running(register([spec(), spec("T2", { roleId: "frontend" })]));
  const completed = success(updateSwarmTask(active, done)).board;
  const posted = success(postSwarmMessage(completed, { ...proposal, taskId: "T1" })).board;
  const directed = success(postSwarmMessage(posted, {
    ...finding, kind: "mention", operationId: "direct", toTaskIds: ["T1"],
  })).board;
  const board = success(postSwarmMessage(directed, { ...finding, operationId: "other", taskId: "T2" })).board;
  const query = { actor: worker, taskId: "T1", limit: 1 };
  const page = success(readSwarmBoardView(board, query));
  assert.equal(page.tasks[0].status, "done");
  assert.deepEqual(page.messages.map(message => message.kind), ["mention"]);
  assert.equal(page.omittedOlderMessages, 1);
  assert.partialDeepStrictEqual(page, { omittedOlderContracts: 1, hasOlderMessages: true });
  assert.equal(page.totalMessages, 2);
  const first = success(readSwarmBoardView(board, { ...query, beforeRevision: page.firstReturnedRevision! }));
  assert.equal(first.messages[0].revision, first.contracts[0].revision);
  assert.equal(first.firstReturnedRevision, posted.revision);
  assert.equal(first.hasOlderMessages, false);
  const hidden = success(readSwarmBoardView(board, { ...query, actor: frontend }));
  assert.ok(!("omittedOlderContracts" in hidden));
  assert.partialDeepStrictEqual(hidden, {
    tasks: [], fileClaims: [], contracts: [], messages: [], totalMessages: 0, firstReturnedRevision: null,
    revision: 0, oldestAvailableRevision: 0, nextRevision: 0, counts: { total: 0, done: 0, pending: 0 },
  });
  assert.deepEqual(hidden, success(readSwarmBoardView(posted, { ...query, actor: frontend, sinceRevision: 100 })));
  assert.deepEqual(hidden, success(readSwarmBoardView(board, { ...query, actor: frontend, taskId: "unknown" })));
});
