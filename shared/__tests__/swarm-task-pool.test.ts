import assert from "node:assert/strict";
import { test } from "node:test";
import {
  claimSwarmFiles, claimSwarmTask, createSwarmBoard, registerSwarmTasks, parseSwarmBoardSnapshot, serializeSwarmBoardSnapshot,
  type SwarmActor, type SwarmBoard, type SwarmBoardError,
} from "../swarm-board.ts";
import { resolveSwarmPoolPolicy } from "../swarm-mode.ts";
import type { PoolWorker } from "../swarm-worker-pool.ts";
import {
  approveSwarmTask, cancelSwarmTask, enqueueSwarmTasks, postSwarmTasks, proposeSwarmTasks, rankSwarmPoolTasks,
  rejectSwarmTask, reprioritizeSwarmTask, splitSwarmTask, SWARM_AGING_INTERVAL_MS,
} from "../swarm-task-pool.ts";
import { claimSwarmPoolTask, revokeSwarmClaim, updateSwarmClaim, type SwarmAssignmentContext } from "../swarm-assignment.ts";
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

test("pool ordering ages low priorities, keeps ties FIFO and persists local CAS and operation results", () => {
  const first = queue([{ ...task("low"), priority: 0 }, task("normal")]);
  const nowMs = first.updatedAtMs + 10 * SWARM_AGING_INTERVAL_MS;
  const input = { ...command("add", commander, nowMs), tasks: [{ ...task("urgent"), priority: 9 }] };
  const board = restart(success(enqueueSwarmTasks(first, input)).board);
  assert.deepEqual(board.tasks.map(t => [t.priority, t.enqueueSeq]), [[0, 1], [5, 2], [9, 3]]);
  assert.deepEqual(rankSwarmPoolTasks(first, 5).map(c => c.task.taskId), ["normal", "low"]);
  assert.deepEqual(rankSwarmPoolTasks(board, nowMs).map(c => c.task.taskId), ["low", "normal", "urgent"]);
  assert.equal(success(enqueueSwarmTasks(board, input)).replayed, true);
  assert.deepEqual(enqueueSwarmTasks(board, { ...input, tasks: [task("other")] }), { ok: false, code: "OPERATION_ID_CONFLICT" });
  const edit = { ...command("edit"), taskId: "low", taskVersion: 1, priority: 8 };
  const changed = success(reprioritizeSwarmTask(board, edit)).board;
  assert.equal(changed.tasks[0].enqueueSeq, 1);
  assert.deepEqual(reprioritizeSwarmTask(changed, { ...edit, operationId: "stale" }), { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(reprioritizeSwarmTask(board, { ...edit, priority: 10 }).ok, false);
  assert.equal(enqueueSwarmTasks(board, { ...command("bad"), tasks: [{ ...task("bad"), priority: -1 }] }).ok, false);
  assert.equal(reprioritizeSwarmTask(take(board, a).board, edit).ok, false);
});

test("active dynamic file locks and overlapping batches defer exclusion to assignment", () => {
  const legacy = success(registerSwarmTasks(start(), {
    ...command("legacy"), tasks: [{ ...task("old"), claimScopes: ["src"], workspaceId: "main" }],
  })).board;
  const claim = { ...command("old-claim", a.actor), taskId: "old", expectedVersion: 1 };
  const held = success(claimSwarmFiles(success(claimSwarmTask(legacy, claim)).board, {
    ...claim, expectedVersion: 2, operationId: "lock", paths: ["src/foo"], attempt: 1,
  }, { workspaceId: "main" })).board;
  const board = queue([{ ...task("one"), writePaths: ["src"] }, { ...task("two"), writePaths: ["src/**"] }, task("safe")], held);
  const target = { ...command("claim-one", b.actor), taskId: "one", taskVersion: 1 };
  assert.deepEqual(claimSwarmPoolTask(board, target, b), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.equal(take(board, b).claim.taskId, "safe");
  assert.equal(board.fileClaims?.length, 1);
  assert.equal(claimSwarmTask(board, { ...claim, operationId: "bypass", taskId: "one" }).ok, false);
});

test("split is atomic, inherits prerequisites, and keeps the original task as join", () => {
  const board = queue([task("pre"), { ...task("join"), dependsOn: ["pre"] }, { ...task("after"), dependsOn: ["join"] }]);
  const split = { ...command("split"), taskId: "join", taskVersion: 1, tasks: [task("left"), task("right")] };
  const bad = { ...split, tasks: [task("left"), { ...task("right"), dependsOn: ["after"] }] };
  assert.deepEqual(splitSwarmTask(board, bad), { ok: false, code: "UNMET_DEPENDENCY" });
  const result = success(splitSwarmTask(board, split)).board;
  assert.deepEqual(result.tasks.map(t => t.dependsOn), [[], ["left", "right"], ["join"], ["pre"], ["pre"]]);
  const first = take(result, a);
  assert.equal(splitSwarmTask(first.board, { ...split, operationId: "again", taskId: "pre", taskVersion: 2 }).ok, false);
  const ready = submit(first.board, a);
  assert.deepEqual(rankSwarmPoolTasks(ready, 5).map(c => c.task.taskId), ["left", "right"]);
});

test("cancel retains active authority until revocation and fails only explicit dependents transitively", () => {
  const board = queue([task("x"), { ...task("y"), dependsOn: ["x"] }, { ...task("z"), dependsOn: ["y"] }, task("other")]);
  const cancel = { ...command("cancel"), taskId: "x", taskVersion: 1 };
  const pending = success(cancelSwarmTask(board, cancel)).board;
  assert.deepEqual(pending.tasks.map(t => t.status), ["failed", "failed", "failed", "pending"]);
  const running = take(board, a);
  const requested = restart(success(cancelSwarmTask(running.board, { ...cancel, taskVersion: 2 })).board);
  assert.equal(requested.tasks[0].cancelRequested, true);
  assert.equal(requested.tasks[1].blocker, "DEPENDENCY_FAILED");
  assert.equal(requested.claims?.length, 1);
  const revoke = { ...command("revoke"), claimId: running.claim.claimId, claimVersion: 1, reason: "stopped" };
  const final = success(revokeSwarmClaim(requested, revoke)).board;
  assert.equal(final.tasks[0].status, "failed");
  assert.equal(final.claims?.length, 0);
  assert.equal(final.tasks[3].status, "pending");
});

function posting(claimId: string, operationId: string, tasks: SwarmPlanTaskSpec[], who = a) {
  return { ...command(operationId, who.actor), claimId, claimVersion: 1, tasks };
}

test("scoped posting derives its authority from the live claim and records independent business provenance", () => {
  const { board, claim } = take(queue([{ ...task("origin"), writePaths: ["src/**"] }]), a);
  const input = posting(claim.claimId, "post", [
    task("read"), { ...task("ok"), writePaths: ["src/a"] },
    { ...task("no"), claimScopes: ["src2"] }, { ...task("glob"), writePaths: ["**/*.ts"] },
  ]);
  const first = restart(success(postSwarmTasks(board, input)).board);
  assert.deepEqual(first.tasks.slice(1).map(t => t.approvalState), ["approved", "approved", "proposed", "proposed"]);
  for (const t of first.tasks.slice(1)) {
    assert.deepEqual([t.parentTaskId, t.originTaskId, t.originClaimId, t.postedByAgentId, t.postingDepth],
      [null, "origin", claim.claimId, a.actor.agentId, 1]);
  }
  assert.equal(success(postSwarmTasks(first, input)).replayed, true);
  assert.equal(postSwarmTasks(board, { ...input, actor: b.actor }).ok, false);
  assert.equal(postSwarmTasks(board, input, { ...policy, workerPosting: "off" }).ok, false);
  const risks = posting(claim.claimId, "risk", [
    { ...task("worktree"), isolation: "worktree" }, { ...task("lead"), allowLeadSpawn: true },
    { ...task("desktop"), resources: ["Desktop_GUI"] }, { ...task("high"), resources: ["git-commit"] },
  ]);
  const second = success(postSwarmTasks(first, risks)).board;
  assert.ok(second.tasks.slice(-4).every(t => t.approvalState === "proposed"));
  assert.deepEqual(rankSwarmPoolTasks(second, 5).map(c => c.task.taskId), ["read", "ok"]);
  const approve = { ...command("approve"), taskId: "no", taskVersion: 1 };
  assert.equal(approveSwarmTask(second, { ...approve, actor: a.actor }).ok, false);
  const approved = success(approveSwarmTask(second, approve)).board;
  assert.equal(approved.tasks[3].approvalState, "approved");
  const rejected = success(rejectSwarmTask(approved, { ...command("reject"), taskId: "glob", taskVersion: 1 })).board;
  assert.equal(rejected.tasks[4].approvalState, "rejected");
  assert.deepEqual(postSwarmTasks(restart(rejected), posting(claim.claimId, "extra", [task("extra")])),
    { ok: false, code: "POSTING_LIMIT_EXCEEDED" });
});

test("post and wait validates the complete dependency, helper and business graph in one transaction", () => {
  const { board, claim } = take(queue([{ ...task("origin"), allowLeadSpawn: true }]), a);
  const bad = posting(claim.claimId, "post", [task("ok"), { ...task("bad"), dependsOn: ["origin"] }]);
  assert.deepEqual(postSwarmTasks(board, { ...bad, waitForTasks: true }), { ok: false, code: "UNMET_DEPENDENCY" });
  const helper = { ...task("helper"), parentTaskId: "origin" };
  const helperCycle = { ...bad, tasks: [{ ...helper, dependsOn: ["origin"] }] };
  assert.deepEqual(postSwarmTasks(board, helperCycle), { ok: false, code: "UNMET_DEPENDENCY" });
  const proposal = success(postSwarmTasks(board, { ...bad, tasks: [helper] })).board;
  assert.equal(proposal.tasks[1].approvalState, "proposed");
  const waiting = success(postSwarmTasks(board, { ...bad, tasks: [task("ok")], waitForTasks: true })).board;
  assert.deepEqual(waiting.tasks[0].waitingOn, ["ok"]);
  const other = take(waiting, b);
  assert.deepEqual(updateSwarmClaim(other.board, {
    ...command("cycle", b.actor), claimId: other.claim.claimId, claimVersion: 1, status: "blocked", waitingOn: ["origin"],
  }, b), { ok: false, code: "UNMET_DEPENDENCY" });
  assert.equal(other.board.tasks[0].status, "blocked");
});

test("persistent quotas cap batch, origin, worker and posting depth across cold reloads", () => {
  const { board, claim } = take(queue([task("top")]), a);
  const input = posting(claim.claimId, "batch", Array.from({ length: 5 }, (_, i) => task("t" + i)));
  assert.equal(postSwarmTasks(board, input).ok, false);
  const one = { ...input, tasks: [task("one")] };
  assert.equal(success(proposeSwarmTasks(board, one)).board.tasks[1].approvalState, "proposed");
  assert.equal(success(postSwarmTasks(board, one, { ...policy, workerPosting: "propose" })).board.tasks[1].approvalState, "proposed");
  const second = take(restart(success(postSwarmTasks(board, one)).board), b);
  const two = posting(second.claim.claimId, "more", [task("two")], b);
  const next = restart(success(postSwarmTasks(second.board, two)).board);
  const third = take(submit(next, a), a);
  const three = posting(third.claim.claimId, "end", [task("three")]);
  assert.deepEqual(postSwarmTasks(third.board, three, { ...policy, maxPostingDepth: 4 }), { ok: false, code: "POSTING_LIMIT_EXCEEDED" });
  const limited = { ...policy, maxWorkerPosts: 1 };
  assert.deepEqual(postSwarmTasks(next, { ...one, operationId: "more", tasks: [task("extra")] }, limited),
    { ok: false, code: "POSTING_LIMIT_EXCEEDED" });
});

test("pending proposals cap at 32 and run posts at 128 even when rejected, using stable worker identities", () => {
  const roots = Array.from({ length: 17 }, (_, i) => task("origin" + i));
  let board = queue(roots);
  let last = "";
  for (let i = 0; i < 17; i++) {
    const who = worker("w" + Math.floor(i / 2));
    const current = take(board, who);
    board = current.board;
    for (let j = 0; j < 2; j++) {
      const batch = Array.from({ length: 4 }, (_, k) => task("child-" + i + "-" + j + "-" + k));
      const input = posting(current.claim.claimId, "batch-" + i + "-" + j, batch, who);
      if (i === 4 && j === 0) {
        assert.deepEqual(proposeSwarmTasks(board, input), { ok: false, code: "POSTING_LIMIT_EXCEEDED" });
        const reject = { ...command("reject"), taskId: last, taskVersion: 1 };
        board = success(rejectSwarmTask(board, reject)).board;
      }
      if (i === 16) {
        assert.deepEqual(postSwarmTasks(restart(board), input), { ok: false, code: "POSTING_LIMIT_EXCEEDED" });
        return;
      }
      board = success(i < 4 ? proposeSwarmTasks(board, input) : postSwarmTasks(board, input)).board;
      last = batch[3].taskId;
    }
    board = submit(board, who);
    if (i === 1) {
      const next = take(restart(board), who);
      assert.deepEqual(postSwarmTasks(next.board, posting(next.claim.claimId, "over", [task("over")], who)),
        { ok: false, code: "POSTING_LIMIT_EXCEEDED" });
    }
  }
});
