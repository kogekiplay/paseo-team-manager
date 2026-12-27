import {
  claimSwarmFiles, claimSwarmFilesWithReplay, claimSwarmTask, registerSwarmTasks,
  releaseSwarmFiles, SwarmBoardSnapshotSchema, updateSwarmTask,
} from "../swarm-board.ts";
import { normalizeSwarmClaimPath, SwarmFileConflictSchema, withinSwarmClaimScope } from "../swarm-claims.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testSwarmClaims(kit: SwarmTestKit) {
  const { test, register, claim, worker, other, success, expectCode, spec, restore, commander, resolve } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;
  const files = { ...claim, operationId: "claim-file", attempt: 1, expectedVersion: 2, nowMs: 8, paths: ["src/a.ts"] };
  const authorized = { workspaceId: "ws", caseInsensitive: true };
  const scoped = (id: string) => spec(id, { claimScopes: ["src"], workspaceId: "ws" });
  const assigned = () => success(claimSwarmTask(register([scoped("T1")]), claim)).board;

  test("literal scopes normalize NFC and separators and reject device names, traversals and private paths", () => {
    assert.equal(normalizeSwarmClaimPath("./src//a\\./E\u0301.ts", false), "src/a/É.ts");
    assert.equal(normalizeSwarmClaimPath("SRC/É.ts", true), "src/é.ts");
    assert.equal(withinSwarmClaimScope("src/abc", ["src/a"]), false);
    for (const path of ["", "   ", "foo/../bar", "..\\etc", "/root", "\\root", "\\\\host\\dir", "c:/a",
      "file:uri", "a:ads", "con.txt", "lpt¹", "x.\\y", "x /y", ".Git/config", "paseo-team-manager.data/file",
      "plugin-data/paseo-team-manager/file", "\0", "src/\u0085", "src/\ud800", "src/\u202e", "src/**", "src/[xy]", "?"]) {
      assert.throws(() => normalizeSwarmClaimPath(path), TypeError, JSON.stringify(path));
    }
  });

  test("100 serialized claims have one winner and multi-file contention never accepts a partial batch", async () => {
    const tasks = Array.from({ length: 100 }, (_, index) => scoped("job-" + index));
    let board = register(tasks);
    const actors = tasks.map((_, index) => ({ ...worker, agentId: "w-" + index }));
    for (const [i, task] of tasks.entries()) {
      board = success(claimSwarmTask(board, { ...claim, actor: actors[i], taskId: task.taskId })).board;
    }
    const results = await Promise.all(tasks.map(async (task, i) => {
      const paths = ["src/new-" + i, i % 2 ? "SRC/a.ts" : "src/a.ts"];
      const result = claimSwarmFiles(board, { ...files, actor: actors[i], taskId: task.taskId, paths }, authorized);
      if (result.ok) board = result.board;
      return result;
    }));
    assert.equal(results.filter(item => item.ok).length, 1);
    assert.equal(results.filter(item => !item.ok && item.code === "FILE_CLAIM_CONFLICT").length, 99);
    assert.deepEqual(restore(board).fileClaims?.map(item => item.path), ["src/new-0", "src/a.ts"]);
  });

  test("claim and release bind actor, version, attempt and actual workspace while preserving the progress clock", () => {
    const board = assigned();
    for (const actor of [other, { ...worker, bound: false }, { ...worker, generation: 2 }, { ...worker, roleId: "frontend" }]) {
      expectCode(claimSwarmFiles(board, { ...files, actor }, authorized), "UNAUTHORIZED");
    }
    expectCode(claimSwarmFiles(board, files, { workspaceId: "elsewhere" }), "UNAUTHORIZED");
    expectCode(claimSwarmFiles(board, files, { ...authorized, indexAvailable: false }), "CLAIM_INDEX_UNAVAILABLE");
    expectCode(claimSwarmFiles(board, { ...files, attempt: 2 }, authorized), "VERSION_CONFLICT");
    expectCode(claimSwarmFiles(board, { ...files, paths: ["src-new/a"] }, authorized), "CLAIM_SCOPE_VIOLATION");
    const claimed = restore(success(claimSwarmFiles(board, files, authorized)).board);
    assert.equal(board.fileClaims, undefined);
    assert.equal(claimed.tasks[0].claimedAtMs, claim.nowMs);
    assert.equal(claimed.tasks[0].lastProgressAtMs, null);
    assert.equal(success(claimSwarmFiles(claimed, { ...files, paths: ["./src//a.ts"] }, authorized)).replayed, true);
    expectCode(claimSwarmFiles(claimed, { ...files, paths: ["src/b"] }, authorized), "OPERATION_ID_CONFLICT");
    const next = { ...files, operationId: "again", expectedVersion: 3 };
    const held = success(claimSwarmFiles(claimed, next, authorized));
    assert.equal(held.board.revision, claimed.revision);
    assert.deepEqual(held.receipt.alreadyHeldPaths, ["src/a.ts"]);
    const draining = success(resolve(held.board, { kind: "transition_run", status: "draining" })).board;
    expectCode(claimSwarmFiles(draining, { ...next, operationId: "new" }, authorized), "RUN_DRAINING");
    const released = success(releaseSwarmFiles(draining, { ...next, operationId: "release" }, authorized));
    assert.deepEqual(released.receipt.releasedPaths, files.paths);
    assert.deepEqual(restore(released.board).fileClaims, []);
    assert.equal(released.board.tasks[0].version, 4);
  });

  test("real workspace aliases conflict across Roots with only three public references, independent trees and hosts do not", () => {
    const board = assigned();
    const external = {
      serverId: "local", workspaceId: "alias", path: "src", rootRef: "r2", roleId: "review",
      taskId: "other", source: "dynamic" as const, secretBody: "secret", ownerAgentId: "external",
    };
    const context = { ...authorized, externalHolders: [external], workspaceIdentity: (id: string) => id === "alias" ? "ws" : id };
    const denied = claimSwarmFilesWithReplay(board, files, context);
    const conflict = expectCode(denied.result, "FILE_CLAIM_CONFLICT");
    assert.deepEqual(conflict.conflicts, [{ rootRef: "r2", taskId: "other", roleId: "review" }]);
    assert.equal(SwarmFileConflictSchema.safeParse(external).success, false);
    const retry = claimSwarmFilesWithReplay(board, files, authorized, denied.cache);
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.result, denied.result);
    expectCode(claimSwarmFilesWithReplay(board, { ...files, paths: ["src/b"] }, authorized, denied.cache).result, "OPERATION_ID_CONFLICT");
    const malicious = { ...external, rootRef: "/Users/private", roleId: "password=secret", taskId: "nonce=secret" };
    const rejected = expectCode(claimSwarmFiles(board, files, { ...context, externalHolders: [malicious] }), "FILE_CLAIM_CONFLICT");
    assert.deepEqual(rejected.conflicts, [{ rootRef: "[REDACTED]", taskId: "[REDACTED]", roleId: "[REDACTED]" }]);
    for (const change of [{ serverId: "remote" }, { workspaceId: "isolated" }]) {
      success(claimSwarmFiles(board, files, { ...context, externalHolders: [{ ...external, ...change }] }));
    }
  });

  test("static boundaries exclude claims in both directions and invalid persisted claim identity fails closed", () => {
    const task = spec("static", { writePaths: ["src/**"] });
    const busy = success(claimSwarmTask(register([scoped("T1"), task]), claim)).board;
    expectCode(claimSwarmFiles(busy, files, authorized), "FILE_CLAIM_CONFLICT");
    const claimed = success(claimSwarmFiles(assigned(), files, authorized)).board;
    expectCode(registerSwarmTasks(claimed, { actor: commander, tasks: [task], operationId: "more", nowMs: 10 }), "FILE_CLAIM_CONFLICT");
    const valid = claimed.fileClaims![0];
    for (const patch of [{ path: "../etc" }, { path: "elsewhere" }, { ownerAgentId: "bad" }, { attempt: 3 }, { revision: 999 }]) {
      assert.equal(SwarmBoardSnapshotSchema.safeParse({ ...claimed, fileClaims: [{ ...valid, ...patch }] }).success, false);
    }
    assert.equal(SwarmBoardSnapshotSchema.safeParse({ ...claimed, fileClaims: [valid, valid] }).success, false);
    const running = success(updateSwarmTask(claimed, { ...kit.start, expectedVersion: 3 })).board;
    const done = success(updateSwarmTask(running, { ...kit.done, expectedVersion: 4 })).board;
    assert.deepEqual(restore(done).fileClaims, []);
    for (const kind of ["reassign_task", "drop_task"] as const) {
      const settled = success(resolve(claimed, { kind, taskId: "T1", ownerExited: true, expectedVersion: 3 })).board;
      assert.deepEqual(restore(settled).fileClaims, []);
    }
  });
}
