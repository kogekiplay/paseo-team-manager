import assert from "node:assert/strict";
import { test } from "node:test";
import {
  claimSwarmFiles, compactSwarmBoard, createSwarmBoard, MAX_SWARM_SNAPSHOT_BYTES, parseSwarmBoardSnapshot, readSwarmBoardView,
  SWARM_SNAPSHOT_PRESSURE_BYTES, SWARM_SNAPSHOT_SOFT_BYTES,
  releaseSwarmFiles, resolveSwarmItem, serializeSwarmBoardSnapshot, SwarmBoardSnapshotSchema, SwarmTaskSchema,
  type SwarmActor, type SwarmBoard, type SwarmBoardError,
} from "../swarm-board.ts";
import { MAX_SWARM_PARTICIPATION_SUMMARY_CHARS, resolveSwarmPoolPolicy } from "../swarm-mode.ts";
import { deriveSwarmEvents } from "../swarm-events.ts";
import type { PoolWorker } from "../swarm-worker-pool.ts";
import { enqueueSwarmTasks, reprioritizeSwarmTask } from "../swarm-task-pool.ts";
import {
  claimSwarmPoolTask, sendBackSwarmPoolTask, settleSwarmTask, updateSwarmClaim, type SwarmAssignmentContext,
} from "../swarm-assignment.ts";
import type { SwarmPlanTaskSpec } from "../swarm-plan.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const commander: SwarmActor = { ...scope, agentId: "root", roleId: "commander", bound: true };
const policy = resolveSwarmPoolPolicy();

function success<T extends { ok: true }>(result: T | SwarmBoardError): T {
  if (!result.ok) assert.fail("Unexpected error " + result.code);
  return result;
}

function start() {
  return success(createSwarmBoard({ ...scope, nowMs: 1 })).board;
}

function restart(board: SwarmBoard) {
  const { json } = success(serializeSwarmBoardSnapshot(board));
  return success(parseSwarmBoardSnapshot(json)).board;
}

function command(operationId: string, actor = commander, nowMs = 5) {
  return { actor, operationId, nowMs };
}

function worker(id: string, workspaceId = "main", roleId = "backend") {
  const actor = { ...scope, agentId: "agent-" + id, roleId, bound: true };
  const worker: PoolWorker = {
    ...scope, agentId: actor.agentId, roleId, parentAgentId: "root", workerId: id, workerVersion: 1,
    state: "idle", assignment: null, workspaceId, provider: "codex", model: "model",
    createdAtMs: 1, updatedAtMs: 1, idleSinceMs: 1,
  };
  return { actor, worker, workerEpoch: 1 };
}

function task(taskId: string) {
  return { taskId, roleId: "backend", title: "Review", goal: "Review API" };
}

function queue(tasks: readonly SwarmPlanTaskSpec[], board = start(), operationId = "enqueue") {
  return success(enqueueSwarmTasks(board, { ...command(operationId), tasks })).board;
}

function take(board: SwarmBoard, who: ReturnType<typeof worker>, extra: Partial<SwarmAssignmentContext> = {}) {
  const result = success(claimSwarmPoolTask(board, command("claim-" + board.revision, who.actor), { ...who, ...extra }));
  assert.ok(result.claim);
  return { board: result.board, claim: result.claim };
}

function submit(board: SwarmBoard, who: ReturnType<typeof worker>, evidence = "verified") {
  const c = board.claims!.find(c => c.workerId === who.worker.workerId)!;
  return success(updateSwarmClaim(board, {
    ...command("submit-" + c.claimId, who.actor), claimId: c.claimId, claimVersion: c.version, status: "done", evidence,
  }, who)).board;
}

const a = worker("a");
const b = worker("b");

const c = worker("c");
const collaboration = { ...task("joint"), claimMode: "collaborative", maxParticipants: 2 } as const;

test("claim CAS survives unrelated edits, rejects stale, unbound and cross-run workers and enforces one active claim", () => {
  const initial = queue([task("one"), task("two")]);
  const target = { ...command("claim", a.actor), taskId: "one", taskVersion: 1 };
  const result = success(claimSwarmPoolTask(initial, target, a));
  const { board, claim } = result;
  assert.ok(claim);
  assert.deepEqual([claim.taskId, claim.taskAttempt, claim.workerEpoch, claim.status], ["one", 1, 1, "claimed"]);
  assert.equal(success(claimSwarmPoolTask(restart(board), target, a)).replayed, true);
  assert.deepEqual(claimSwarmPoolTask(board, command("another", a.actor), a), { ok: false, code: "WORKER_BUSY" });
  assert.deepEqual(claimSwarmPoolTask(board, { ...target, actor: b.actor }, b), { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(claimSwarmPoolTask(board, { ...target, actor: b.actor, taskVersion: 2 }, b).ok, false);
  for (const actor of [{ ...b.actor, bound: false }, { ...b.actor, generation: 2 }, a.actor]) {
    assert.equal(claimSwarmPoolTask(initial, command("bad", actor), b).ok, false);
  }
  const other = take(board, b);
  const update = { ...command("progress", a.actor), claimId: claim.claimId, claimVersion: 1, status: "in_progress" } as const;
  const changed = success(updateSwarmClaim(other.board, update, a)).board;
  assert.partialDeepStrictEqual(updateSwarmClaim(changed, { ...update, operationId: "stale" }, a), {
    ok: false, code: "VERSION_CONFLICT", expected: { name: "claimVersion", current: 2 }, currentStatus: "in_progress",
  });
  assert.deepEqual(updateSwarmClaim(changed, { ...update, actor: b.actor }, b), { ok: false, code: "UNAUTHORIZED" });
  assert.equal(updateSwarmClaim(board, update, { ...a, workerEpoch: 2 }).ok, false);
  assert.equal(updateSwarmClaim(changed, { ...update, status: "done", claimVersion: 2, operationId: "empty" }, a).ok, false);
  const duplicate = { ...claim, claimId: "forged", taskId: "two" };
  assert.equal(SwarmBoardSnapshotSchema.safeParse({ ...other.board, claims: [claim, duplicate] }).success, false);
});

test("unblocking clears claim waits atomically and allows the reverse wait to settle", () => {
  const first = take(queue([task("one"), task("two")]), a);
  const second = take(first.board, b);
  const blocked = success(updateSwarmClaim(second.board, {
    ...command("wait", a.actor), claimId: first.claim.claimId, claimVersion: 1, status: "blocked", waitingOn: ["two"],
  }, a)).board;
  const reverse = {
    ...command("reverse", b.actor), claimId: second.claim.claimId, claimVersion: 1, status: "blocked" as const, waitingOn: ["one"],
  };
  const unblocked = restart(success(resolveSwarmItem(blocked, {
    ...command("unblock"), resolution: { kind: "unblock_task", taskId: "one", expectedVersion: blocked.tasks[0].version },
  })).board);
  assert.equal(unblocked.revision, blocked.revision + 1);
  assert.equal(unblocked.tasks[0].status, "in_progress");
  assert.deepEqual(unblocked.tasks[0].waitingOn, []);
  assert.deepEqual(unblocked.claims, [{ ...blocked.claims![0], version: 3, status: "in_progress", waitingOn: [] }, second.claim]);
  assert.partialDeepStrictEqual(updateSwarmClaim(unblocked, {
    ...command("stale", a.actor), claimId: first.claim.claimId, claimVersion: 2, status: "done", evidence: "old",
  }, a), { ok: false, code: "VERSION_CONFLICT", expected: { name: "claimVersion", current: 3 }, currentStatus: "in_progress" });
  const waiting = success(updateSwarmClaim(unblocked, reverse, b)).board;
  assert.deepEqual(submit(submit(waiting, a), b).tasks.map(t => t.status), ["done", "done"]);
});

test("a draining pool admits a blocked report, and reactivation keeps the claim while pending work opens again", () => {
  const { board, claim } = take(queue([task("one"), task("two")]), a);
  const transition = (current: SwarmBoard, status: "draining" | "active") => success(resolveSwarmItem(current, {
    ...command("run-" + status), resolution: { kind: "transition_run", status },
  })).board;
  const draining = transition(board, "draining");
  const report = { ...command("report", a.actor), claimId: claim.claimId, claimVersion: claim.version };
  const refused = { ok: false, code: "RUN_DRAINING" };
  assert.deepEqual(updateSwarmClaim(draining, { ...report, status: "in_progress" }, a), refused);
  const blocked = success(updateSwarmClaim(draining, { ...report, status: "blocked", blocker: "needs access" }, a)).board;
  assert.partialDeepStrictEqual(blocked.tasks[0], { status: "blocked", blocker: "needs access" });
  assert.deepEqual(claimSwarmPoolTask(blocked, command("next", b.actor), b), refused);
  const resumed = transition(blocked, "active");
  assert.deepEqual(resumed.claims, blocked.claims);
  assert.deepEqual(resumed.tasks, blocked.tasks);
  assert.equal(take(resumed, b).claim.taskId, "two");
});

test("claim waits missing from a legacy task projection still constrain writes and snapshot recovery", () => {
  const first = take(queue([task("one"), task("two")]), a);
  const second = take(first.board, b);
  const stale = restart({
    ...second.board, tasks: [{ ...second.board.tasks[0], status: "in_progress" }, second.board.tasks[1]],
    claims: [{ ...first.claim, status: "blocked", waitingOn: ["two"] }, second.claim],
  });
  assert.deepEqual(updateSwarmClaim(stale, {
    ...command("reverse", b.actor), claimId: second.claim.claimId, claimVersion: 1, status: "blocked", waitingOn: ["one"],
  }, b), { ok: false, code: "UNMET_DEPENDENCY" });
  assert.equal(SwarmBoardSnapshotSchema.safeParse({ ...stale, claims: [
    stale.claims![0], { ...second.claim, status: "in_progress", waitingOn: ["one"] },
  ] }).success, false);
  const repaired = success(resolveSwarmItem(stale, {
    ...command("repair"), resolution: { kind: "unblock_task", taskId: "one", expectedVersion: stale.tasks[0].version },
  })).board;
  assert.equal(submit(repaired, a).tasks[0].status, "done");
});

test("unblock resumes every blocked collaborator and recomputes the task from its seats", () => {
  const first = take(queue([collaboration, task("other")]), a);
  const second = take(first.board, b);
  const blocked = success(updateSwarmClaim(second.board, {
    ...command("wait", a.actor), claimId: first.claim.claimId, claimVersion: 1, status: "blocked", waitingOn: ["other"],
  }, a)).board;
  const allBlocked = success(updateSwarmClaim(blocked, {
    ...command("stop", b.actor), claimId: second.claim.claimId, claimVersion: 1, status: "blocked", blocker: "check",
  }, b)).board;
  const resumed = restart(success(resolveSwarmItem(allBlocked, {
    ...command("unblock"), resolution: { kind: "unblock_task", taskId: "joint", expectedVersion: allBlocked.tasks[0].version },
  })).board);
  assert.ok(resumed.claims?.every(claim => claim.version === 3 && claim.status === "in_progress" &&
    claim.blocker === null && claim.waitingOn?.length === 0));
  assert.equal(resumed.tasks[0].blocker, null);
  assert.equal(resumed.tasks[0].status, "in_progress");
  assert.equal(submit(submit(resumed, a), b).tasks[0].status, "done");
});

test("physical workspace aliases, directory/glob locks, external holders, local and global resources", () => {
  const alias = worker("alias", "alias");
  const remote = worker("remote", "other");
  const scoped = (resources: string[]) => take(queue([
    { ...task("first"), writePaths: ["src/**"], resources },
    { ...task("second"), writePaths: ["SRC/a"], resources },
  ]), a).board;
  const board = scoped(["build"]);
  const request = { ...command("alias", alias.actor), taskId: "second", taskVersion: 1 };
  const same = { ...alias, caseInsensitive: true, workspaceIdentity: () => "physical" };
  assert.deepEqual(claimSwarmPoolTask(board, request, same), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.deepEqual(claimSwarmPoolTask(scoped([]), request, same), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.equal(take(board, remote).claim.taskId, "second");
  assert.equal(claimSwarmPoolTask(scoped(["desktop-gui"]), { ...request, actor: remote.actor }, remote).ok, false);
  const external = { serverId: "local", rootRef: "other", roleId: "qa", taskId: "held", workspaceId: "alias",
    path: "SRC", source: "dynamic" as const };
  assert.deepEqual(claimSwarmPoolTask(board, request, { ...alias, externalHolders: [external] }), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.equal(claimSwarmPoolTask(board, request, { ...alias, indexAvailable: false }).ok, false);
});

test("done plus next replaces locks, releases dependencies and replays the same handoff in one revision", () => {
  const first = take(queue([{ ...task("one"), writePaths: ["src"] },
    { ...task("two"), dependsOn: ["one"], writePaths: ["src/file"] }]), a);
  const input = { ...command("finish", a.actor), claimId: first.claim.claimId, claimVersion: 1,
    status: "done", evidence: "ready", next: true } as const;
  const result = success(updateSwarmClaim(first.board, input, a));
  assert.equal(result.board.revision, first.board.revision + 1);
  assert.deepEqual(result.board.tasks.map(t => t.status), ["done", "claimed"]);
  assert.equal(result.next?.taskId, "two");
  assert.deepEqual(result.board.claims, [result.next]);
  const events = deriveSwarmEvents({ board: first.board, reservations: [] }, { board: result.board, reservations: [] }, { atMs: 5 });
  assert.deepEqual(events.filter(row => row.kind === "participant_changed").map(row => [row.taskId, row.summary]),
    [["one", "submitted"], ["two", "claimed"]]);
  assert.equal(events.find(row => row.kind === "claimed")?.claimId, result.next?.claimId);
  const replay = success(updateSwarmClaim(restart(result.board), input, a));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.next, result.next);
  for (const context of [
    { ...a, policy: { ...policy, maxConsecutiveClaims: 1 } }, { ...a, requiresVerification: () => true },
    { ...a, requiresVerification: () => { throw new Error("check unavailable"); } },
  ]) {
    const only = success(updateSwarmClaim(first.board, input, context));
    assert.equal(only.next, null);
    assert.deepEqual(only.board.tasks.map(t => t.status), ["done", "pending"]);
  }
  const elsewhere = take(queue([task("one"), { ...task("two"), isolation: "worktree", existingWorkspaceId: "other" }]), a);
  const only = success(updateSwarmClaim(elsewhere.board, input, a));
  assert.equal(only.next, null);
  assert.equal(only.board.tasks[0].evidence, "ready");
});

test("the claim cap survives a second pull and resets on context rotation", () => {
  const context = { ...a, policy: { ...policy, maxConsecutiveClaims: 1 } };
  const first = take(queue([task("one"), task("two")]), a);
  const completed = restart(submit(first.board, a));
  const request = command("pull", a.actor);
  assert.deepEqual(claimSwarmPoolTask(completed, request, context), {
    ok: false, code: "CLAIM_LIMIT_EXCEEDED", hint: "当前工人已达连续认领上限，请等待调度器轮换工人。",
  });
  const fresh = success(claimSwarmPoolTask(completed, request, { ...context, workerEpoch: 2 }));
  assert.equal(fresh.claim?.taskId, "two");
});

test("exclusive return preserves review history and excludes the previous agent on the new attempt", () => {
  const done = submit(take(queue([task("one")]), a).board, a, "original");
  const returned = restart(success(sendBackSwarmPoolTask(done, {
    ...command("return"), taskId: "one", taskVersion: done.tasks[0].version, attempt: 1, feedback: "verify",
  })).board);
  assert.equal(returned.tasks[0].reviewHistory?.[0].previousEvidence, "original");
  const target = { ...command("former", a.actor), taskId: "one", taskVersion: returned.tasks[0].version };
  assert.deepEqual(claimSwarmPoolTask(returned, target, a), { ok: false, code: "RETURNED_OWNER_EXCLUDED" });
  const next = take(returned, b);
  assert.equal(next.claim.taskAttempt, 2);
  assert.equal(restart(submit(next.board, b, "rechecked")).tasks[0].evidence, "rechecked");
});

test("2A gates shared writes and requires verified, independent worktrees including slot-specific paths", () => {
  for (const overrides of [
    { writePaths: ["src"] }, { claimScopes: ["src"] }, { slots: [{}, { writePaths: ["file"] }] },
    { maxParticipants: 9 }, { maxParticipants: 1 },
  ]) assert.equal(enqueueSwarmTasks(start(), { ...command("bad"), tasks: [{ ...collaboration, ...overrides }] }).ok, false);
  const board = queue([{ ...collaboration, isolation: "worktree", slots: [
    { writePaths: ["src"] }, { writePaths: ["src/a"] },
  ] }]);
  assert.equal(claimSwarmPoolTask(board, command("unverified", a.actor), a).ok, false);
  const first = take(board, a, { verifiedWorktree: true });
  assert.deepEqual(first.claim.writePaths, ["src"]);
  assert.equal(claimSwarmPoolTask(first.board, command("same", b.actor), { ...b, verifiedWorktree: true }).ok, false);
  const other = worker("other", "other");
  const verified = { ...other, verifiedWorktree: true };
  assert.equal(claimSwarmPoolTask(first.board, command("alias", other.actor),
    { ...verified, workspaceIdentity: () => "same" }).ok, false);
  const second = take(first.board, other, verified);
  assert.deepEqual(second.claim.writePaths, ["src/a"]);
  const done = submit(submit(second.board, a), other);
  assert.equal(done.tasks[0].integrationStatus, "pending_review");
  assert.equal(done.tasks[0].ownerAgentId, null);
});

test("worktree file claims follow each active seat and release only that checkout's locks", () => {
  const qa = worker("qa", "qa-tree", "qa");
  const first = take(queue([{ ...collaboration, isolation: "worktree", claimScopes: ["src"],
    slots: [{ roleId: "backend" }, { roleId: "qa" }] }]), a, { verifiedWorktree: true });
  const view = success(readSwarmBoardView(first.board, { actor: qa.actor }));
  assert.deepEqual(view.readyTaskIds, ["joint"]);
  const second = take(first.board, qa, { verifiedWorktree: true });
  const input = { taskId: "joint", attempt: 1, paths: ["src/file"] };
  const one = success(claimSwarmFiles(second.board, {
    ...command("one", a.actor), ...input, expectedVersion: 3,
  }, a.worker)).board;
  const two = success(claimSwarmFiles(one, { ...command("two", qa.actor), ...input, expectedVersion: 4 }, qa.worker)).board;
  assert.equal(restart(two).fileClaims?.length, 2);
  const release = success(releaseSwarmFiles(two, { ...command("release", a.actor), ...input, expectedVersion: 5 }, a.worker)).board;
  assert.deepEqual(release.fileClaims?.map(c => c.ownerAgentId), [qa.actor.agentId]);
  assert.equal(submit(release, qa).fileClaims?.length, 0);
});

test("all seats aggregate independently with immutable occupied priorities, bounded summaries and one contribution per worker", () => {
  const first = take(queue([{ ...collaboration, claimScopes: [], writePaths: [] }]), a);
  assert.deepEqual(first.claim.claimScopes, []);
  const target = { ...command("priority"), taskId: "joint", taskVersion: 2, priority: 9 };
  assert.equal(reprioritizeSwarmTask(first.board, { ...target, slotId: first.claim.slotId }).ok, false);
  const adjusted = success(reprioritizeSwarmTask(first.board, target)).board;
  assert.deepEqual(adjusted.tasks[0].slots?.map(s => s.priority), [5, 9]);
  const second = take(adjusted, b);
  const blocked = success(updateSwarmClaim(second.board, {
    ...command("wait", a.actor), claimId: first.claim.claimId, claimVersion: 1, status: "blocked", blocker: "checking",
  }, a)).board;
  assert.notEqual(blocked.tasks[0].status, "blocked");
  const partial = submit(blocked, b, "证".repeat(1000));
  assert.equal(partial.tasks[0].status, "blocked");
  const done = restart(submit(partial, a, "verified"));
  const result = done.tasks[0];
  assert.equal(result.status, "done");
  assert.equal(result.ownerAgentId, null);
  assert.equal(result.participations![0].summary.length, MAX_SWARM_PARTICIPATION_SUMMARY_CHARS);
  assert.deepEqual(result.settledClaimIds, [second.claim.claimId, first.claim.claimId]);
  assert.equal(SwarmTaskSchema.safeParse({ ...result, ownerAgentId: a.actor.agentId }).success, false);
  assert.equal(SwarmTaskSchema.safeParse({ ...result, writePaths: ["unsafe"] }).success, false);
  assert.equal(SwarmTaskSchema.safeParse({ ...queue([task("x")]).tasks[0], status: "claimed" }).success, false);
  const one = submit(first.board, a);
  assert.equal(claimSwarmPoolTask(one, command("again", a.actor), { ...a, workerEpoch: 2 }).ok, false);
  const forged = { ...result, participations: result.participations!.map(p => ({ ...p, workerId: "a" })) };
  assert.equal(SwarmBoardSnapshotSchema.safeParse({ ...done, tasks: [forged] }).success, false);
});

test("quorum revokes open seats and archives their late evidence without changing task CAS or settlement", () => {
  const first = take(queue([{ ...collaboration, settlement: "quorum", quorum: 1 }]), a);
  const second = take(first.board, b);
  const done = submit(second.board, a, "accepted");
  assert.equal(done.tasks[0].status, "done");
  assert.deepEqual(done.claims, []);
  const late = { ...command("late", b.actor), claimVersion: 1, claimId: second.claim.claimId, status: "done", evidence: "late" } as const;
  const after = restart(success(updateSwarmClaim(done, late, b)).board);
  assert.equal(after.tasks[0].evidence, "accepted");
  assert.equal(after.tasks[0].lateProposals[0].evidence, "late");
  assert.partialDeepStrictEqual(updateSwarmClaim(after, { ...late, operationId: "duplicate" }, b), {
    code: "VERSION_CONFLICT", retry: "no", hint: "这次提交已经处理过，不用重发，请 read 核对任务状态",
  });
  assert.equal(after.tasks[0].version, done.tasks[0].version);
  assert.equal(updateSwarmClaim(done, { ...late, actor: a.actor }, a).ok, false);
});

test("review needs explicit unique valid results and local task CAS", () => {
  const first = take(queue([{ ...collaboration, settlement: "review", quorum: 2 }]), a);
  const second = take(first.board, b);
  const pending = submit(submit(second.board, b), a);
  assert.equal(pending.tasks[0].status, "blocked");
  const input = {
    ...command("settle"), taskId: "joint", taskVersion: pending.tasks[0].version,
    settledClaimIds: [first.claim.claimId, second.claim.claimId], settlementSummary: "both verified",
  };
  assert.equal(settleSwarmTask(pending, { ...input, actor: a.actor }).ok, false);
  assert.partialDeepStrictEqual(settleSwarmTask(pending, { ...input, taskVersion: 1 }), {
    ok: false, code: "VERSION_CONFLICT", expected: { name: "taskVersion", current: input.taskVersion }, currentStatus: "blocked",
  });
  for (const ids of [[first.claim.claimId], [first.claim.claimId, first.claim.claimId], [first.claim.claimId, "missing"]]) {
    assert.equal(settleSwarmTask(pending, { ...input, settledClaimIds: ids }).ok, false);
  }
  const done = success(settleSwarmTask(pending, input)).board;
  assert.equal(done.tasks[0].status, "done");
  assert.equal(done.tasks[0].evidence, "both verified");
});

test("slot send_back keeps peers, whole send_back advances the task attempt, both archive old submissions", () => {
  const first = take(queue([collaboration]), a);
  const second = take(first.board, b);
  const done = submit(submit(second.board, a), b);
  const input = { ...command("return"), taskId: "joint", taskVersion: done.tasks[0].version, attempt: 1, feedback: "check again" };
  const single = success(sendBackSwarmPoolTask(done, { ...input, slotId: first.claim.slotId })).board;
  assert.equal(single.tasks[0].attempt, 1);
  assert.deepEqual(single.tasks[0].slots?.map(s => s.slotAttempt), [2, 1]);
  assert.equal(single.tasks[0].slots?.[1].claimId, second.claim.claimId);
  const retried = take(single, c);
  const newer = submit(retried.board, c, "new");
  assert.deepEqual(newer.tasks[0].settledClaimIds, [second.claim.claimId, retried.claim.claimId]);
  const whole = success(sendBackSwarmPoolTask(done, input)).board;
  const expired = restart({ ...whole, poolOperationDigests: {} });
  assert.partialDeepStrictEqual(updateSwarmClaim(expired, {
    ...command("expired", a.actor), claimId: first.claim.claimId, claimVersion: 1, status: "done", evidence: "old",
  }, a), { code: "VERSION_CONFLICT", retry: "no", hint: "这次提交已经处理过，不用重发，请 read 核对任务状态" });
  assert.equal(whole.tasks[0].attempt, 2);
  assert.ok(whole.tasks[0].slots?.every(s => s.claimId === null));
  for (const board of [newer, whole]) {
    const late = success(updateSwarmClaim(board, {
      ...command("late", a.actor), claimId: first.claim.claimId, claimVersion: 1, status: "done", evidence: "old",
    }, a));
    assert.equal(late.receipt.lateProposal, true);
    assert.equal(restart(late.board).tasks[0].evidence, board.tasks[0].evidence);
  }
});

test("failed seats retain attempt history, retry twice then fail an unreachable all settlement", () => {
  let board = queue([collaboration]);
  for (const [i, who] of [a, b, c].entries()) {
    const claim = take(board, who);
    assert.equal(claim.claim.slotAttempt, i + 1);
    board = success(updateSwarmClaim(claim.board, {
      ...command("fail-" + i, who.actor), claimId: claim.claim.claimId, claimVersion: 1, status: "failed", blocker: "unable",
    }, who)).board;
  }
  assert.equal(board.tasks[0].status, "failed");
  assert.equal(board.tasks[0].participations?.length, 3);
});

test("compaction starts with integrated tasks, defers pending review, preserves retries and blocks incomplete redispatch", () => {
  const goal = "复核目标".repeat(250);
  const evidence = "验证结果".repeat(225);
  const specs = ["pending-review", "old", "new", "accepted", "failed", "live", "waiting"]
    .map(id => ({ ...task(id), goal }));
  let board = queue(specs);
  for (let index = 0; index < 4; index++) board = submit(take(board, a).board, a, evidence);
  const failed = take(board, a);
  board = success(updateSwarmClaim(failed.board, {
    ...command("failed", a.actor), claimId: failed.claim.claimId, claimVersion: 1, status: "failed", blocker: "retry",
  }, a)).board;
  board = take(board, a).board;
  const original = structuredClone(restart(board));
  original.tasks[0].integrationStatus = "pending_review";
  original.tasks[3].integrationStatus = "accepted";
  assert.equal(compactSwarmBoard(original, SWARM_SNAPSHOT_SOFT_BYTES), original);
  const first = compactSwarmBoard(original, SWARM_SNAPSHOT_SOFT_BYTES + 1);
  assert.deepEqual(first.tasks.filter(row => row.goal !== goal).map(row => row.taskId), ["accepted"]);
  const second = restart(compactSwarmBoard(first, SWARM_SNAPSHOT_SOFT_BYTES + 1));
  const old = second.tasks[1];
  assert.equal(old.goal, goal.slice(0, 600) + "\n…[Swarm 已精简]");
  assert.equal(old.evidence, evidence.slice(0, 600) + "\n…[Swarm 已精简]");
  assert.equal(second.tasks[0].goal, goal);
  assert.equal(second.tasks[2].goal, goal);
  assert.equal(original.tasks[1].goal, goal);
  assert.deepEqual(old.settledClaimIds, original.tasks[1].settledClaimIds);
  const denied = sendBackSwarmPoolTask(second, {
    ...command("return"), taskId: old.taskId, taskVersion: old.version, attempt: 1, feedback: "check",
  });
  assert.ok(!denied.ok && denied.code === "REVIEW_NOT_ALLOWED" && denied.hint?.includes("新建任务"));
  const integrated = success(resolveSwarmItem(second, {
    ...command("verify"), resolution: { kind: "set_integration_status", taskId: old.taskId,
      expectedVersion: old.version, integrationStatus: "pending_review" },
  }));
  const medium = restart(compactSwarmBoard(integrated.board, SWARM_SNAPSHOT_PRESSURE_BYTES));
  assert.equal(medium.tasks[1].goal, old.goal);
  assert.equal(compactSwarmBoard(medium, SWARM_SNAPSHOT_PRESSURE_BYTES), medium);
  const finalFirst = compactSwarmBoard(medium, SWARM_SNAPSHOT_PRESSURE_BYTES + 1);
  assert.equal(finalFirst.tasks[3].goal, goal.slice(0, 96) + "\n…[Swarm 已精简]");
  assert.equal(finalFirst.tasks[2].goal, goal.slice(0, 600) + "\n…[Swarm 已精简]");
  const shortened = compactSwarmBoard(finalFirst, SWARM_SNAPSHOT_PRESSURE_BYTES + 1);
  assert.equal(shortened.tasks[2].goal, goal.slice(0, 96) + "\n…[Swarm 已精简]");
  assert.deepEqual(shortened.tasks[0], original.tasks[0]);
  const oldestReview = compactSwarmBoard(shortened, SWARM_SNAPSHOT_PRESSURE_BYTES + 1);
  assert.equal(oldestReview.tasks[0].goal, goal.slice(0, 96) + "\n…[Swarm 已精简]");
  assert.equal(oldestReview.tasks[1].goal, old.goal);
  const nextReview = compactSwarmBoard(oldestReview, SWARM_SNAPSHOT_PRESSURE_BYTES + 1);
  assert.equal(nextReview.tasks[1].goal, goal.slice(0, 96) + "\n…[Swarm 已精简]");
  const full = restart(compactSwarmBoard(integrated.board, MAX_SWARM_SNAPSHOT_BYTES));
  assert.deepEqual(full.tasks.slice(4), original.tasks.slice(4));
  assert.deepEqual(full.claims, original.claims);
  const retry = success(resolveSwarmItem(full, {
    ...command("retry"), resolution: { kind: "reassign_task", taskId: "failed", expectedVersion: full.tasks[4].version,
      ownerExited: true },
  }));
  assert.equal(retry.board.tasks[4].goal, goal);
});

test("135 pending tasks leave a worktree review intact until the deep compaction threshold", () => {
  const goal = "保留原始任务说明".repeat(300);
  const evidence = "已验证原始结果".repeat(180);
  const first = take(queue([{ ...task("review"), isolation: "worktree", goal }]), a, { verifiedWorktree: true });
  const completed = submit(first.board, a, evidence);
  const review = completed.tasks[0];
  assert.equal(review.integrationStatus, "pending_review");
  const sendBack = { ...command("return-review"), taskId: review.taskId, taskVersion: review.version,
    attempt: review.attempt, feedback: "请复核" };
  function addPending(board: SwarmBoard, count: number) {
    const batch = Array.from({ length: count }, (_, i) => ({
      ...task("pending-" + (board.tasks.length + i)), goal: "验".repeat(4000),
    }));
    return queue(batch, board, "enqueue-" + board.tasks.length);
  }
  let board = completed;
  for (const count of [32, 32, 32, 32, 7]) board = addPending(board, count);
  const size = Buffer.byteLength(JSON.stringify(board));
  assert.ok(size > SWARM_SNAPSHOT_SOFT_BYTES && size < SWARM_SNAPSHOT_PRESSURE_BYTES);
  const saved = restart(board);
  assert.deepEqual(saved.tasks[0], review);
  assert.equal(success(sendBackSwarmPoolTask(saved, sendBack)).board.tasks[0].goal, goal);
  const over = restart(addPending(saved, 16));
  assert.ok(Buffer.byteLength(JSON.stringify(over)) > SWARM_SNAPSHOT_PRESSURE_BYTES);
  assert.match(over.tasks[0].goal, /已精简/);
  assert.match(over.tasks[0].evidence!, /已精简/);
  assert.deepEqual(sendBackSwarmPoolTask(over, sendBack), {
    ok: false, code: "REVIEW_NOT_ALLOWED", retry: "no", hint: "这个任务的说明已精简，请新建任务并写全目标。",
  });
});

test("UTF-8 budget is checked before publication, leaving the input board intact", () => {
  let board = start();
  for (let i = 0; i < 10; i++) {
    const tasks = Array.from({ length: 32 }, (_, j) => ({ ...task("big" + i + "-" + j), goal: "验".repeat(4000) }));
    const change = enqueueSwarmTasks(board, { ...command("big-" + i), tasks });
    if (!change.ok) {
      assert.equal(change.code, "SNAPSHOT_TOO_LARGE");
      assert.ok(Buffer.byteLength(JSON.stringify(board)) <= MAX_SWARM_SNAPSHOT_BYTES);
      assert.equal(board.revision, i);
      return;
    }
    board = change.board;
  }
  assert.fail("Snapshot should exceed budget");
});
