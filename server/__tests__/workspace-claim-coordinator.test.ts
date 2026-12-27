import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  WorkspaceClaimCoordinator, type WorkspaceClaimPorts, type WorkspaceClaimRoot,
} from "../workspace-claim-coordinator.ts";

function root(rootCommanderId: string, paths = ["src/a"], workspaceId = "main", serverId = "server"): WorkspaceClaimRoot {
  const holder = { taskId: "job", ownerAgentId: "private-agent", roleId: "dev", attempt: 1, workspaceId };
  return {
    serverId, rootCommanderId,
    board: {
      status: "active", tasks: [{ ...holder, status: "in_progress", writePaths: [] }],
      fileClaims: paths.map(path => ({ ...holder, path, claimedAtMs: 123, revision: 2 })),
    },
  };
}
async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "claims-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "worktree"));
  await symlink(directory, join(directory, "alias"));
  const disk = new Map<string, WorkspaceClaimRoot>();
  let scans = 0;
  const ports: WorkspaceClaimPorts = {
    caseInsensitive: true,
    async loadRoots(serverId) {
      scans++;
      await setImmediate();
      return { complete: true, roots: [...disk.values()].filter(item => item.serverId === serverId) };
    },
    async resolveWorkspace(_serverId, id) {
      return id === "missing" ? null : { id, workspaceDirectory: id === "main" ? directory : join(directory, id) };
    },
  };
  const coordinator = new WorkspaceClaimCoordinator(ports);
  function publish(candidate: WorkspaceClaimRoot, service = coordinator, fail?: "fail" | "ambiguous") {
    const { serverId, rootCommanderId } = candidate;
    const workspaceIds = candidate.board.tasks.map(task => task.workspaceId ?? "main");
    return service.withWorkspaceLocks({ serverId, rootCommanderId, workspaceIds }, lease => lease.commit(candidate, async () => {
      await setImmediate();
      if (fail !== "fail") disk.set(serverId + rootCommanderId, candidate);
      if (fail) return { ok: false, code: "WRITE_FAILED", committedOnDisk: fail === "ambiguous" } as const;
      return { ok: true } as const;
    }));
  }
  return { directory, disk, scans: () => scans, ports, publish, coordinator };
}

test("100 Roots share a cold load and a physical workspace gate, with minimal external conflict references", async t => {
  const { publish, disk, scans } = await setup(t);
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    publish(root("root" + i, i % 2 ? ["SRC/./a"] : ["src/a"], i % 2 ? "alias" : "main"))));
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(scans(), 1);
  assert.equal(disk.size, 1);
  const denied = await publish(root("other", ["free", "src/a/b"]));
  assert.ok(!denied.ok && denied.code === "FILE_CLAIM_CONFLICT");
  const holder = denied.conflicts[0];
  assert.ok("rootRef" in holder);
  assert.match(holder.rootRef, /^[0-9a-f]{24}$/);
  assert.deepEqual(denied.conflicts, [{ rootRef: holder.rootRef, roleId: "dev", taskId: "job" }]);
  assert.ok((await publish(root("third", ["free", "src/abc"]))).ok);
  assert.ok((await publish(root("new", ["src/a"], "worktree"))).ok);
  assert.ok((await publish(root("new", ["src/a"], "main", "other-host"))).ok);
});

test("restore before granting, fail closed on missing/corrupt snapshots and recheck after uncertain disk rollback", async t => {
  const { ports, publish, coordinator, scans } = await setup(t);
  assert.ok((await publish(root("one"))).ok);
  const recovered = new WorkspaceClaimCoordinator(ports);
  assert.equal((await publish(root("two"), recovered)).ok, false);
  assert.deepEqual(await publish(root("one", []), coordinator, "fail"),
    { ok: false, code: "WRITE_FAILED", committedOnDisk: false });
  assert.equal((await publish(root("two"))).ok, false);
  assert.ok((await publish(root("one", []))).ok);
  assert.equal((await publish(root("one"), coordinator, "fail")).ok, false);
  assert.equal((await publish(root("two"), coordinator, "ambiguous")).ok, false);
  assert.equal((await publish(root("three"))).ok, false);
  assert.equal(scans(), 3);
  for (const result of [{ complete: false, roots: [] }, { complete: true, roots: [{ ...root("old"), corrupted: true }] },
    { complete: true, roots: [root("old", ["a"], "missing")] }, { complete: true, roots: [root("other"), root("same")] }]) {
    const service = new WorkspaceClaimCoordinator({ ...ports, loadRoots: async () => result });
    assert.deepEqual(await publish(root("new"), service), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  }
});

test("static globs and new dynamic claims exclude each other and failed batches never publish", async t => {
  const { publish, disk } = await setup(t);
  const plan = root("plan", []);
  plan.board.tasks[0].writePaths = ["src/**/*.ts"];
  assert.ok((await publish(plan)).ok);
  const denied = await publish(root("worker", ["docs/a", "src/index.ts"]));
  assert.ok(!denied.ok && denied.code === "FILE_CLAIM_CONFLICT");
  assert.ok("rootRef" in denied.conflicts[0]);
  assert.equal(disk.size, 1);
  assert.ok((await publish(root("plan", []))).ok);
  assert.ok((await publish(root("worker", ["src/index.ts"]))).ok);
  assert.equal((await publish(plan)).ok, false);
});

test("legacy cross-Root static overlaps remain occupied until every holder settles", async t => {
  const { disk, publish } = await setup(t);
  const legacy = (id: string, paths: string[]) => {
    const item = root(id, []);
    item.board.tasks[0].writePaths = paths;
    return item;
  };
  disk.set("servera", legacy("a", ["shared", "extra"]));
  disk.set("serverb", legacy("b", ["shared"]));
  const conflict = async () => {
    const other = await publish(root("other", ["shared/child"]));
    assert.ok(!other.ok && other.code === "FILE_CLAIM_CONFLICT");
  };
  await conflict();
  assert.ok((await publish(legacy("a", ["shared"]))).ok);
  assert.equal((await publish(legacy("a", ["shared", "shared/new"]))).ok, false);
  assert.ok((await publish(legacy("a", []))).ok);
  await conflict();
  assert.ok((await publish(legacy("b", []))).ok);
  assert.ok((await publish(root("other", ["shared/child"]))).ok);
});

test("directory types, not dots, determine recursive glob coverage in either acquisition order", async t => {
  const { directory, publish } = await setup(t);
  await mkdir(join(directory, "src/feature.v2"), { recursive: true });
  await writeFile(join(directory, "src/file.v2"), "");
  const plan = root("plan", []);
  plan.board.tasks[0].writePaths = ["src/**/index.ts"];
  assert.ok((await publish(plan)).ok);
  for (const path of ["src/feature.v2", "src/missing.v2"]) {
    const denied = await publish(root("member", [path]));
    assert.ok(!denied.ok && denied.code === "FILE_CLAIM_CONFLICT");
  }
  assert.ok((await publish(root("member", ["src/file.v2"]))).ok);
  assert.ok((await publish(root("plan", []))).ok);
  assert.ok((await publish(root("member", ["src/feature.v2"]))).ok);
  const denied = await publish(plan);
  assert.ok(!denied.ok && denied.code === "FILE_CLAIM_CONFLICT");
});

test("hot external claims recheck a dotted file changed to a directory or missing path under the workspace lock", async t => {
  const { directory, publish, scans } = await setup(t);
  const path = "src/feature.v2";
  await mkdir(join(directory, "src"));
  await writeFile(join(directory, path), "");
  assert.ok((await publish(root("worker", [path]))).ok);
  const plan = root("other", [], "alias");
  plan.board.tasks[0].writePaths = ["src/**/index.ts"];
  await rm(join(directory, path));
  assert.partialDeepStrictEqual(await publish(plan), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  await mkdir(join(directory, path));
  assert.partialDeepStrictEqual(await publish(plan), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  await rm(join(directory, path), { recursive: true });
  await writeFile(join(directory, path), "");
  assert.ok((await publish(plan)).ok);
  assert.equal(scans(), 1);
});

test("reject unsafe literal paths, unverified workspace, stale ownership and parent or target symlinks", async t => {
  const { publish, disk, directory } = await setup(t);
  await symlink(tmpdir(), join(directory, "escape"));
  for (const path of ["", " ", "src/../x", "/tmp", "C:/tmp", "a:b", "a\\b", "//host/share", "a\0b", "a\tb",
    ".git/config", "src/**", "src/file?", "a[1]", "con.txt", "x.", "a\ud800", "escape/x", "escape",
    "plugin-data/paseo-team-manager/data"]) {
    assert.deepEqual(await publish(root("one", [path])), { ok: false, code: "INVALID_CLAIM_PATH" }, path);
  }
  const stale = root("one");
  stale.board.tasks[0].attempt++;
  assert.equal((await publish(stale)).ok, false);
  assert.equal((await publish(root("one", ["a"], "missing"))).ok, false);
  assert.equal(disk.size, 0);
  assert.ok((await publish(root("one", ["café"]))).ok);
  assert.equal((await publish(root("two", ["cafe\u0301"]))).ok, false);
});

test("board context exposes alias-aware private checks and public conflicts redact unsafe references", async t => {
  const { coordinator, publish } = await setup(t);
  const original = root("/private/root");
  original.board.tasks[0].taskId = "/private/task";
  original.board.tasks[0].roleId = "password=private";
  const claim = original.board.fileClaims![0];
  claim.taskId = original.board.tasks[0].taskId;
  claim.roleId = original.board.tasks[0].roleId;
  assert.ok((await publish(original)).ok);
  const scope = { serverId: "server", rootCommanderId: "other", workspaceIds: ["alias", "main", "worktree"] };
  const inspected = await coordinator.withWorkspaceLocks(scope, async lease => {
    const context = lease.claimContext("alias");
    assert.ok(context.indexAvailable);
    assert.equal(context.workspaceIdentity("alias"), context.workspaceIdentity("main"));
    assert.equal(context.externalHolders[0].path, "src/a");
    assert.equal(lease.claimContext("worktree").externalHolders.length, 0);
    assert.equal(lease.claimContext("unverified").indexAvailable, false);
    const result = await lease.commit(root("other", ["src/a"], "alias"), async () => ({ ok: true as const }));
    assert.ok(!result.ok && result.code === "FILE_CLAIM_CONFLICT");
    assert.deepEqual(result.conflicts, [{
      rootRef: context.externalHolders[0].rootRef, taskId: "[REDACTED]", roleId: "[REDACTED]",
    }]);
    return true;
  });
  assert.equal(inspected, true);
});

test("empty writePaths still acquire exclusive worktrees before consume across aliases, descendants and ancestors", async t => {
  const { directory, publish, ports } = await setup(t);
  await mkdir(join(directory, "worktree", "nested"));
  await symlink(join(directory, "worktree"), join(directory, "tree-alias"));
  function exclusive(id: string, workspaceId: string) {
    const candidate = root(id, [], workspaceId);
    Object.assign(candidate.board.tasks[0], { isolation: "worktree", status: "pending", ownerAgentId: null });
    return candidate;
  }
  const winners = await Promise.all(["worktree", "tree-alias", "worktree/nested"].map((workspaceId, index) =>
    publish(exclusive("candidate" + index, workspaceId))));
  assert.equal(winners.filter(item => item.ok).length, 1);
  assert.ok(winners.filter(item => !item.ok).every(item => item.code === "FILE_CLAIM_CONFLICT"));
  const cold = new WorkspaceClaimCoordinator(ports);
  assert.partialDeepStrictEqual(await publish(exclusive("other", "main"), cold), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.partialDeepStrictEqual(await publish(root("worker", ["worktree/nested/a"]), cold), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.ok((await publish(root("worker", ["elsewhere/a"]), cold)).ok);
  assert.partialDeepStrictEqual(await publish(exclusive("alias", "tree-alias"), cold), { ok: false, code: "FILE_CLAIM_CONFLICT" });
});

test("cold returned worktrees block a fresh attempt, stale or absent physical evidence fails closed", async t => {
  const { disk, publish, ports } = await setup(t);
  const previous = root("one", [], "worktree");
  previous.board.tasks[0].attempt = 2;
  previous.board.returnedWorktrees = [{ taskId: "job", attempt: 1, ownerAgentId: "old", workspaceId: "worktree" }];
  disk.set("serverone", previous);
  const cold = new WorkspaceClaimCoordinator(ports);
  assert.partialDeepStrictEqual(await publish(root("two", ["new"], "worktree"), cold), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  const next = root("one", [], "worktree");
  Object.assign(next.board.tasks[0], { isolation: "worktree", attempt: 2 });
  next.board.returnedWorktrees = previous.board.returnedWorktrees;
  assert.partialDeepStrictEqual(await publish(next, cold), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  delete previous.board.returnedWorktrees[0].workspaceId;
  assert.deepEqual(await publish(root("other"), new WorkspaceClaimCoordinator(ports)),
    { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
});

test("physical identity is rechecked with no SDK invocation under the workspace gate", async t => {
  const { ports, directory } = await setup(t);
  const calls: boolean[] = [];
  const coordinator = new WorkspaceClaimCoordinator({
    ...ports, async resolveWorkspace(server, id) {
      calls.push(coordinator.isWorkspaceLockHeld());
      return ports.resolveWorkspace(server, id);
    },
  });
  const result = await coordinator.withWorkspaceLocks({ serverId: "server", rootCommanderId: "one", workspaceIds: ["alias"] },
    async lease => {
      await rm(join(directory, "alias"));
      await symlink(join(directory, "worktree"), join(directory, "alias"));
      return lease.commit(root("one", ["src"], "alias"), async () => assert.fail("unexpected persistence"));
    });
  assert.deepEqual(result, { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(calls, [false]);
});

test("a versioned hot index fences missing roots and a late change before publication", async t => {
  const { ports, publish } = await setup(t);
  let version = "v1";
  let complete = true;
  const service = new WorkspaceClaimCoordinator({
    ...ports, async loadRoots() { return { roots: [], complete, version }; },
  });
  const scope = { serverId: "server", rootCommanderId: "test", workspaceIds: ["main"] };
  await service.withWorkspaceLocks(scope, async () => true);
  complete = false;
  const unavailable = { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" };
  assert.deepEqual(await publish(root("other"), service), unavailable);
  complete = true;
  const result = await service.withWorkspaceLocks(scope, async lease => {
    version = "v2";
    return lease.commit(root("test"), async () => assert.fail("changed snapshot was published"));
  });
  assert.deepEqual(result, unavailable);
});

test("nested nonexclusive files, directories and globs intersect relative to their physical ancestor", async t => {
  for (const reverse of [false, true]) {
    for (const path of ["worktree/src/a.ts", "worktree/src", "worktree/**/*.ts"]) {
      const { directory, publish } = await setup(t);
      await mkdir(join(directory, "worktree", "src"));
      const parent = root("parent", []);
      parent.board.tasks[0].writePaths = [path];
      const child = root("child", ["src/a.ts"], "worktree");
      assert.ok((await publish(reverse ? child : parent)).ok);
      const result = await publish(reverse ? parent : child);
      assert.ok(!result.ok && result.code === "FILE_CLAIM_CONFLICT");
      assert.ok((await publish(root("independent", ["src/a.ts"]))).ok);
    }
  }
});
