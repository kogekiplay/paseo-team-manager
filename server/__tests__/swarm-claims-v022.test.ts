import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claimSwarmPoolTask, updateSwarmClaim } from "../../shared/swarm-assignment.ts";
import {
  claimSwarmFiles, createSwarmBoard, SwarmBoardSnapshotSchema, type SwarmBoard, type SwarmBoardError,
} from "../../shared/swarm-board.ts";
import { findSwarmFileConflicts, SwarmFileClaimSchema, validSwarmFileClaims } from "../../shared/swarm-claims.ts";
import type { SwarmPlanTaskSpec } from "../../shared/swarm-plan.ts";
import { enqueueSwarmTasks } from "../../shared/swarm-task-pool.ts";
import { verifySwarmCheckoutIdentity } from "../swarm-workspace.ts";
import { projectWorkspaceClaimRoot, workspaceClaimIds } from "../workspace-claim-coordinator.ts";

const scope = { serverId: "host", rootCommanderId: "root", runId: "run", generation: 1 };
const commander = { ...scope, bound: true, agentId: "root", roleId: "commander" };
const spec = { roleId: "dev", title: "Implement", goal: "Update API" };

function success<T extends { ok: true }>(result: T | SwarmBoardError): T {
  if (!result.ok) assert.fail(result.code);
  return result;
}

function enqueue(tasks: SwarmPlanTaskSpec[]) {
  const { board } = success(createSwarmBoard({ ...scope, nowMs: 1 }));
  return success(enqueueSwarmTasks(board, { actor: commander, operationId: "enqueue", nowMs: 2, tasks })).board;
}

function member(workspaceId: string, roleId = "dev") {
  const actor = { ...scope, agentId: "agent-" + workspaceId, roleId, bound: true };
  const worker = {
    ...scope, agentId: actor.agentId, roleId, parentAgentId: "root", workerId: "worker-" + workspaceId, workerVersion: 1,
    state: "idle" as const, assignment: null, workspaceId, provider: "codex", model: "model",
    createdAtMs: 1, updatedAtMs: 1, idleSinceMs: 1,
  };
  return { actor, worker, workerEpoch: 1, verifiedWorktree: true };
}

function take(board: SwarmBoard, who: ReturnType<typeof member>) {
  return success(claimSwarmPoolTask(board, {
    actor: who.actor, operationId: "take-" + board.revision, nowMs: 3,
  }, who)).board;
}

function reserve(board: SwarmBoard, who: ReturnType<typeof member>) {
  const task = board.tasks[0];
  return success(claimSwarmFiles(board, {
    actor: who.actor, operationId: "reserve-" + board.revision, taskId: task.taskId, attempt: task.attempt,
    nowMs: 4, expectedVersion: task.version, paths: ["src/api.ts"],
  }, { workspaceId: who.worker.workspaceId })).board;
}

test("overlapping pending paths queue without blocking a pool file claim, while legacy plans reserve them", () => {
  const queued = enqueue([
    { ...spec, taskId: "first", writePaths: ["src/**"], claimScopes: ["src"] },
    { ...spec, taskId: "second", writePaths: ["src/api.ts"] },
  ]);
  const context = { workspaceId: "main" };
  const check = (board: Parameters<typeof findSwarmFileConflicts>[0]) =>
    findSwarmFileConflicts(board, "other", ["src/api.ts"], context);
  const plain = { serverId: scope.serverId, revision: 1, tasks: queued.tasks };
  assert.equal(check(plain).length, 1);
  assert.deepEqual(check({ ...plain, claims: [] }), []);
  assert.deepEqual(check({ ...plain, poolProtocol: 1 }), []);
  assert.deepEqual(workspaceClaimIds({ ...scope, board: queued }), []);
  const dev = member("main");
  const running = take(queued, dev);
  const first = running.claims![0];
  for (const status of ["claimed", "in_progress", "blocked"] as const) {
    assert.partialDeepStrictEqual(check({ ...running, claims: [{ ...first, status }] }),
      [{ source: "static", taskId: "first", ownerAgentId: dev.actor.agentId }]);
  }
  const writing = reserve(running, dev);
  assert.equal(validSwarmFileClaims(writing), true);
  assert.partialDeepStrictEqual(check(writing), [{ source: "dynamic", taskId: "first" }]);
  for (const status of ["revoked", "failed", "submitted"] as const) {
    const closed = { ...writing, claims: [{ ...first, status }] };
    assert.deepEqual(check(closed), []);
    assert.equal(validSwarmFileClaims(closed), false);
    assert.deepEqual(workspaceClaimIds({ ...scope, board: closed }), []);
  }
  const other = member("other");
  const contested = claimSwarmPoolTask(writing, {
    actor: other.actor, operationId: "blocked", taskId: "second", taskVersion: 1, nowMs: 5,
  }, { ...other, workspaceIdentity: () => "same-directory" });
  assert.deepEqual(contested, { ok: false, code: "FILE_CLAIM_CONFLICT" });
});

test("two seats hold the same relative file independently and only their own claim can release it", () => {
  const queued = enqueue([{
    ...spec, taskId: "joint", isolation: "worktree", claimMode: "collaborative", claimScopes: ["src"],
    slots: [{ writePaths: ["one/**"] }, { roleId: "qa", writePaths: ["two/**"] }],
  }]);
  const a = member("a");
  const b = member("b", "qa");
  const active = reserve(reserve(take(take(queued, a), b), a), b);
  const [first, second] = active.claims!;
  const fileClaims = active.fileClaims!.map(file => {
    const holder = active.claims!.find(c => c.agentId === file.ownerAgentId)!;
    return { ...file, claimId: holder.claimId, slotAttempt: holder.slotAttempt };
  });
  const board = { ...active, fileClaims };
  assert.ok(SwarmBoardSnapshotSchema.safeParse(board).success);
  assert.ok(validSwarmFileClaims(board));
  const legacy = fileClaims.map(({ claimId, slotAttempt, ...file }) => file);
  assert.ok(validSwarmFileClaims({ ...board, fileClaims: legacy }));
  const projection = projectWorkspaceClaimRoot({ ...scope, board: { ...board, fileClaims: legacy } });
  assert.deepEqual(projection.board.fileClaims?.map(file => file.claimId), [first.claimId, second.claimId]);
  assert.deepEqual(workspaceClaimIds(projection), ["a", "b"]);
  const context = { workspaceId: "a", claimId: first.claimId };
  const paths = ["src/api.ts", "two/index", "different"];
  assert.deepEqual(findSwarmFileConflicts(board, "joint", paths, context), []);
  const same = findSwarmFileConflicts(board, "joint", paths, { ...context, workspaceIdentity: () => "a" });
  assert.deepEqual(same.map(c => "ownerAgentId" in c && c.ownerAgentId), Array(3).fill(b.actor.agentId));
  const colliding = { ...board, claims: [first, { ...second, workspaceId: "a" }], fileClaims: [] };
  assert.equal(validSwarmFileClaims(colliding), false);
  assert.equal(validSwarmFileClaims({ ...board, claims: [first, { ...second, claimId: first.claimId }] }), false);
  for (const patch of [
    { claimId: second.claimId }, { slotAttempt: first.slotAttempt + 1 }, { attempt: 2 }, { workspaceId: "b" },
    { ownerAgentId: b.actor.agentId }, { roleId: "qa" }, { path: "other" },
  ]) {
    const stale = { ...board, fileClaims: [{ ...fileClaims[0], ...patch }] };
    assert.equal(validSwarmFileClaims(stale), false);
    assert.equal(SwarmBoardSnapshotSchema.safeParse(stale).success, false);
    if (!("path" in patch)) assert.throws(() => projectWorkspaceClaimRoot({ ...scope, board: stale }), /INVALID_CLAIM/);
  }
  for (const patch of [
    { claimId: "" }, { claimId: " bad " }, { claimId: "/private/path" }, { slotAttempt: 0 },
    { slotAttempt: 1.5 }, { slotAttempt: "1" }, { slotAttempt: Number.MAX_SAFE_INTEGER + 1 }, { extra: true },
  ]) assert.equal(SwarmFileClaimSchema.safeParse({ ...fileClaims[0], ...patch }).success, false);
  const submitted = success(updateSwarmClaim(board, {
    actor: a.actor, operationId: "finish", claimId: first.claimId, claimVersion: first.version,
    nowMs: 5, status: "done", evidence: "complete",
  }, a)).board;
  assert.deepEqual(submitted.fileClaims, [fileClaims[1]]);
  assert.deepEqual(workspaceClaimIds({ ...scope, board: submitted }), ["b"]);
});

test("physical checkout identities coalesce aliases and reject broken pointers, nested Git roots and escaping cwd", async t => {
  const temp = await mkdtemp(join(tmpdir(), "swarm-identity-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const main = join(temp, "main");
  const tree = join(temp, "tree");
  const alias = join(temp, "alias");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: temp, stdio: "pipe" });
  git("init", "-q", "-b", "main", main);
  git("-C", main, "worktree", "add", "--orphan", "-b", "feature", tree);
  await symlink(tree, alias);
  await mkdir(join(tree, "src"));
  const verify = (directory: string, agentCwd?: string) =>
    verifySwarmCheckoutIdentity({ workspaceId: "worker", directory, agentCwd });
  const info = await stat(tree, { bigint: true });
  const expected = { ok: true, workspaceId: "worker", realpath: await realpath(tree),
    deviceInode: String(info.dev) + ":" + String(info.ino) };
  assert.deepEqual(await verify(alias, join(tree, "src")), expected);
  assert.deepEqual(await verify(tree, alias), expected);
  const parent = await verifySwarmCheckoutIdentity({ workspaceId: "parent", directory: main });
  assert.ok(parent.ok && parent.deviceInode !== expected.deviceInode);
  await mkdir(join(tree, "src", ".git"));
  assert.equal((await verifySwarmCheckoutIdentity({ workspaceId: " ", directory: tree })).ok, false);
  for (const result of [await verify("relative"), await verify(join(tree, ".git")), await verify(main, tree),
    await verify(tree, join(alias, "src")), await verify(tree, join(tree, "missing"))]) {
    assert.partialDeepStrictEqual(result, { ok: false, code: "CHECKOUT_UNVERIFIED" });
  }
  await writeFile(join(tree, ".git"), "gitdir: ../missing\n");
  assert.equal((await verify(alias)).ok, false);
  await rm(tree, { recursive: true });
  assert.equal((await verify(alias)).ok, false);
});
