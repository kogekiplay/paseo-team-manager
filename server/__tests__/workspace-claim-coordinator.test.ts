import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SwarmStore } from "../swarm-store.ts";
import {
  committedWriteFailure, MAX_WORKSPACE_CLAIM_ACQUIRE_ATTEMPTS, projectWorkspaceClaimRoot,
  workspaceClaimDigest, workspaceClaimIds, WorkspaceClaimCoordinator,
  type WorkspaceClaimPorts, type WorkspaceClaimRoot,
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
    const workspaceIds = candidate.board.poolProtocol ? workspaceClaimIds(candidate)
      : candidate.board.tasks.map(task => task.workspaceId ?? "main");
    return service.withWorkspaceLocks({ serverId, rootCommanderId, workspaceIds }, lease => lease.commit(candidate, async () => {
      await setImmediate();
      if (fail !== "fail") disk.set(serverId + rootCommanderId, candidate);
      if (fail) return { ok: false, code: "WRITE_FAILED", committedOnDisk: fail === "ambiguous" } as const;
      return { ok: true } as const;
    }));
  }
  return { directory, disk, scans: () => scans, ports, publish, coordinator };
}

function poolRoot(id: string, workspaces: string[], isolation: "inherit" | "worktree" = "inherit"): WorkspaceClaimRoot {
  const item = root(id, []);
  item.board.poolProtocol = 1;
  const task = item.board.tasks[0];
  task.claimMode = isolation === "worktree" ? "collaborative" : "exclusive";
  task.isolation = isolation;
  task.workspaceId = null;
  task.writePaths = ["queued/**"];
  task.status = workspaces.length ? "in_progress" : "pending";
  task.ownerAgentId = workspaces.length && isolation === "inherit" ? "agent-0" : null;
  item.board.claims = workspaces.map((workspaceId, i) => ({
    claimId: "claim-" + i, slotAttempt: 1, taskId: task.taskId, taskAttempt: 1, agentId: "agent-" + i, roleId: "dev",
    workspaceId, writePaths: ["src/" + i], claimScopes: ["docs"], status: i ? "blocked" : "in_progress",
  }));
  return item;
}

test("pool projection excludes the queue, keeps slot identity across repeated projections and retains returned trees", () => {
  const pending = poolRoot("A", [], "worktree");
  const digest = workspaceClaimDigest(pending);
  pending.board.tasks[0].workspaceId = "missing";
  pending.board.tasks[0].writePaths = ["changed"];
  assert.equal(workspaceClaimDigest(pending), digest);
  assert.deepEqual(workspaceClaimIds(pending), []);
  pending.board.returnedWorktrees = [{ taskId: "job", attempt: 1, ownerAgentId: "old", workspaceId: "prior" }];
  assert.deepEqual(workspaceClaimIds(pending), ["prior"]);
  assert.equal(workspaceClaimDigest(projectWorkspaceClaimRoot(pending)), workspaceClaimDigest(pending));

  const current = poolRoot("A", ["left", "right"], "worktree");
  const claims = current.board.claims!;
  current.board.claims = [...claims, { ...claims[0], claimId: "old", workspaceId: "gone", status: "revoked" }];
  current.board.fileClaims = claims.map(c => ({
    claimId: c.claimId, slotAttempt: c.slotAttempt, taskId: c.taskId, ownerAgentId: c.agentId,
    attempt: c.taskAttempt, workspaceId: c.workspaceId, roleId: c.roleId, path: "docs/api",
  }));
  const projection = projectWorkspaceClaimRoot(current);
  assert.deepEqual(workspaceClaimIds(projection), ["left", "right"]);
  assert.deepEqual(projectWorkspaceClaimRoot(projection), projection);
  assert.deepEqual(projection.board.tasks.map(t => [t.claimId, t.writePaths]), [["claim-0", ["src/0"]], ["claim-1", ["src/1"]]]);
  const prior = workspaceClaimDigest(projection);
  Object.assign(claims[0], { progressNote: "update", version: 3 });
  assert.equal(workspaceClaimDigest(current), prior);
  current.board.fileClaims = [];
  const before = workspaceClaimDigest(current);
  claims[0].slotAttempt++;
  assert.notEqual(workspaceClaimDigest(current), before);
  claims[0].slotAttempt--;
  claims[0].claimId = "replacement";
  assert.notEqual(workspaceClaimDigest(current), before);
});

test("pool admission permits overlapping queue entries and serializes actual claims across Roots and aliases", async t => {
  const { publish, ports, disk } = await setup(t);
  const queued = poolRoot("queue", []);
  queued.board.tasks[0].workspaceId = "missing";
  queued.board.tasks[0].writePaths = ["src/**"];
  assert.ok((await publish(queued)).ok);
  const results = await Promise.all([publish(poolRoot("A", ["main"])), publish(poolRoot("B", ["alias"]))]);
  assert.equal(results.filter(r => r.ok).length, 1);
  const denied = results.find(r => !r.ok);
  assert.ok(denied && denied.code === "FILE_CLAIM_CONFLICT");
  assert.deepEqual(Object.keys(denied.conflicts[0]).sort(), ["roleId", "rootRef", "taskId"]);
  const cold = new WorkspaceClaimCoordinator(ports);
  assert.ok((await publish(root("worker", ["queued/other"]), cold)).ok);
  assert.partialDeepStrictEqual(await publish(root("worker", ["src/0"]), cold), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  disk.set("serverbad", poolRoot("bad", ["main"]));
  assert.deepEqual(await publish(root("check", ["free"]), new WorkspaceClaimCoordinator(ports)),
    { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
});

test("a whole-Root commit retains sibling seats, rejects aliased worktrees and releases only settled entries", async t => {
  const { directory, coordinator, disk, ports, publish } = await setup(t);
  await mkdir(join(directory, "other"));
  await symlink(join(directory, "worktree"), join(directory, "tree-alias"));
  const colliding = poolRoot("joint", ["worktree", "tree-alias"], "worktree");
  assert.partialDeepStrictEqual(await publish(colliding), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.equal(disk.size, 0);
  const one = poolRoot("joint", ["worktree"], "worktree");
  assert.ok((await publish(one)).ok);
  const both = poolRoot("joint", ["worktree", "other"], "worktree");
  both.board.fileClaims = both.board.claims!.map(c => ({
    taskId: c.taskId, attempt: 1, ownerAgentId: c.agentId, roleId: c.roleId, workspaceId: c.workspaceId, path: "docs/api",
  }));
  const result = await coordinator.withWorkspaceLocks({
    serverId: "server", rootCommanderId: "joint", workspaceIds: ["other"],
  }, async lease => {
    assert.equal(lease.claimContext("worktree").indexAvailable, true);
    return lease.commit(projectWorkspaceClaimRoot(both), async () => {
      disk.set("serverjoint", both);
      return committedWriteFailure(both);
    });
  });
  assert.deepEqual(result, { ok: false, code: "WRITE_FAILED", committedOnDisk: true });
  for (const workspace of ["tree-alias", "other"]) {
    assert.partialDeepStrictEqual(await publish(root("external", ["free"], workspace)),
      { ok: false, code: "FILE_CLAIM_CONFLICT" });
  }
  assert.ok((await publish(one)).ok);
  assert.ok((await publish(root("external", ["free"], "other"))).ok);
  const returned = poolRoot("joint", [], "worktree");
  returned.board.returnedWorktrees = [{ taskId: "job", attempt: 1, ownerAgentId: "old", workspaceId: "worktree" }];
  assert.ok((await publish(returned)).ok);
  const cold = new WorkspaceClaimCoordinator(ports);
  assert.partialDeepStrictEqual(await publish(root("next", ["free"], "tree-alias"), cold),
    { ok: false, code: "FILE_CLAIM_CONFLICT" });
});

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

test("cold recovery reloads persistent retirement once per Root and keeps its other claims", async t => {
  const { ports, disk, publish } = await setup(t);
  const previous = root("old", ["dynamic"], "missing");
  const holder = previous.board.tasks[0];
  holder.writePaths = ["one", "two", "three"];
  previous.board.returnedWorktrees = [{ ...holder, ownerAgentId: "returned", workspaceId: "missing" }];
  previous.board.tasks = [holder, { ...holder, taskId: "live", workspaceId: "main", writePaths: ["occupied"] }];
  disk.set("serverold", previous);
  const checks: string[] = [];
  const resolve = t.mock.method(ports, "resolveWorkspace");
  ports.retireArchivedMissingWorkspaceRoot = async (server, candidate, workspace) => {
    checks.push([server, candidate.rootCommanderId, workspace].join("/"));
    if (candidate.rootCommanderId !== "old") return false;
    disk.set("serverold", { ...previous, board: {
      ...previous.board, tasks: previous.board.tasks.slice(1), fileClaims: [], returnedWorktrees: [],
    } });
    return true;
  };
  assert.ok((await publish(root("new", ["free"]))).ok);
  assert.deepEqual(checks, ["server/old/missing"]);
  assert.equal(resolve.mock.calls.filter(call => call.arguments[1] === "missing").length, 1);
  assert.partialDeepStrictEqual(await publish(root("other", ["occupied"])), { code: "FILE_CLAIM_CONFLICT" });
  assert.deepEqual(await publish(root("other", ["target"], "missing")), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(checks, ["server/old/missing"]);
  checks.length = 0;
  disk.set("serversecond", root("second", ["path"], "missing"));
  assert.deepEqual(await publish(root("third"), new WorkspaceClaimCoordinator(ports)),
    { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(checks, ["server/second/missing"]);
});

test("cold recovery rescans when a local write releases the claim during a workspace miss", async t => {
  const { coordinator, ports, disk, publish, scans } = await setup(t);
  const previous = root("old", ["held"], "missing");
  const released = root("old", [], "missing");
  disk.set("serverold", previous);
  const resolve = ports.resolveWorkspace;
  ports.resolveWorkspace = async (server, id) => {
    if (id === "missing") {
      const finish = coordinator.trackLocalWrite(previous, released);
      disk.set("serverold", released);
      finish!(true);
    }
    return resolve(server, id);
  };
  const retire = t.mock.fn(async () => false);
  ports.retireArchivedMissingWorkspaceRoot = retire;
  assert.deepEqual(await publish(root("new")), { ok: true });
  assert.equal(scans(), 2);
  assert.equal(retire.mock.callCount(), 0);
});

test("cold recovery retires more missing worktrees than the acquisition retry budget in one request", async t => {
  const { ports, disk, publish } = await setup(t);
  const missing = Array.from({ length: MAX_WORKSPACE_CLAIM_ACQUIRE_ATTEMPTS + 2 }, (_, i) => "gone-" + i);
  disk.set("serverold", poolRoot("old", missing, "worktree"));
  const resolve = ports.resolveWorkspace;
  ports.resolveWorkspace = (server, id) => id.startsWith("gone-") ? Promise.resolve(null) : resolve(server, id);
  const retired: string[] = [];
  ports.retireArchivedMissingWorkspaceRoot = async (server, candidate, id) => {
    retired.push(id);
    const claims = candidate.board.claims!.filter(claim => claim.workspaceId !== id);
    disk.set(server + candidate.rootCommanderId, { ...candidate, board: { ...candidate.board, claims } });
    return true;
  };
  assert.deepEqual(await publish(root("new")), { ok: true });
  assert.deepEqual(retired, missing);
  assert.deepEqual(workspaceClaimIds(disk.get("serverold")!), []);
});

test("cold recovery bounds retirements even if every reload reveals a different missing worktree", async t => {
  const { ports, disk, publish } = await setup(t);
  disk.set("serverold", poolRoot("old", ["gone-0"], "worktree"));
  ports.resolveWorkspace = async () => null;
  let retired = 0;
  ports.retireArchivedMissingWorkspaceRoot = async () => {
    if (++retired > 256) return false;
    disk.set("serverold", poolRoot("old", ["gone-" + retired], "worktree"));
    return true;
  };
  assert.deepEqual(await publish(root("new")), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.equal(retired, 256);
});

test("a checkout restored after retirement cannot resurrect a claim during commit or a cold reload", async t => {
  const { ports, disk, directory, publish, coordinator, scans } = await setup(t);
  disk.set("serverold", root("old", ["held", "second"], "missing"));
  const resolve = ports.resolveWorkspace;
  let restored = false;
  let active = coordinator;
  ports.resolveWorkspace = async (server, id) => {
    assert.equal(active.isWorkspaceLockHeld(), false);
    return id === "missing" && restored ? { id, workspaceDirectory: directory } : resolve(server, id);
  };
  const retire = t.mock.fn(async () => {
    assert.equal(active.isWorkspaceLockHeld(), false);
    disk.delete("serverold");
    return true;
  });
  ports.retireArchivedMissingWorkspaceRoot = retire;
  const scope = { serverId: "server", rootCommanderId: "first", workspaceIds: ["main"] };
  const result = await coordinator.withWorkspaceLocks(scope, async lease => {
    assert.equal(scans(), 2);
    assert.equal(disk.has("serverold"), false);
    restored = true;
    const first = root("first", ["held"]);
    return lease.commit(first, async () => {
      disk.set("serverfirst", first);
      return { ok: true };
    });
  });
  assert.ok(result.ok);
  assert.partialDeepStrictEqual(await publish(root("second", ["held"])), { code: "FILE_CLAIM_CONFLICT" });
  active = new WorkspaceClaimCoordinator(ports);
  assert.partialDeepStrictEqual(await publish(root("second", ["held"]), active), { code: "FILE_CLAIM_CONFLICT" });
  assert.ok((await publish(root("second", ["second"]), active)).ok);
  assert.equal(retire.mock.callCount(), 1);
});

test("recovery cannot retire the caller or trust a success that leaves the claim on disk", async t => {
  const { ports, disk, publish, scans } = await setup(t);
  disk.set("serverold", root("old", ["held"], "missing"));
  const retire = t.mock.fn(async () => true);
  ports.retireArchivedMissingWorkspaceRoot = retire;
  const expected = { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" };
  assert.deepEqual(await publish(root("old")), expected);
  assert.equal(retire.mock.callCount(), 0);
  assert.deepEqual(await publish(root("other")), expected);
  assert.equal(retire.mock.callCount(), 1);
  assert.equal(scans(), 3);
});

test("missing archive proof, host failures and filesystem errors fence cold recovery", async t => {
  const { ports, directory, publish } = await setup(t);
  const expected = { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" };
  const loadRoots = async () => ({ complete: true, roots: [root("old", ["a"], "missing")] });
  for (const retireArchivedMissingWorkspaceRoot of [undefined, async () => false, async () => { throw new Error("offline"); }]) {
    const service = new WorkspaceClaimCoordinator({ ...ports, loadRoots, retireArchivedMissingWorkspaceRoot });
    assert.deepEqual(await publish(root("current"), service), expected);
  }
  await writeFile(join(directory, "file"), "");
  const verify = t.mock.fn(async () => true);
  for (const resolveWorkspace of [
    async () => { throw new Error("offline"); },
    async () => ({ id: "wrong", workspaceDirectory: directory }),
    async () => ({ id: "missing", workspaceDirectory: join(directory, "absent") }),
    async () => ({ id: "missing", workspaceDirectory: join(directory, "file") }),
  ]) {
    const service = new WorkspaceClaimCoordinator({ ...ports, loadRoots, resolveWorkspace, retireArchivedMissingWorkspaceRoot: verify });
    assert.deepEqual(await publish(root("current"), service), expected);
  }
  const target = new WorkspaceClaimCoordinator({ ...ports, retireArchivedMissingWorkspaceRoot: verify });
  assert.deepEqual(await publish(root("current", ["a"], "missing"), target), expected);
  assert.equal(verify.mock.callCount(), 0);
});

test("a bare committedOnDisk flag cannot replace a trusted Root digest on retry", async t => {
  const { publish, coordinator, disk } = await setup(t);
  const original = root("one");
  assert.ok((await publish(original)).ok);
  assert.deepEqual(await publish(root("one", ["changed"]), coordinator, "ambiguous"),
    { ok: false, code: "WRITE_FAILED", committedOnDisk: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await publish(root("two")), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  }
  disk.set("serverone", original);
  assert.partialDeepStrictEqual(await publish(root("two")), { ok: false, code: "FILE_CLAIM_CONFLICT" });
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

test("a missing external checkout in a hot index requires proof before running even a disjoint operation", async t => {
  const { coordinator, ports, directory, publish, scans } = await setup(t);
  await mkdir(join(directory, "other"));
  const current = root("current", ["a"], "other");
  assert.ok((await publish(poolRoot("old", ["worktree"], "worktree"))).ok);
  assert.ok((await publish(current)).ok);
  await rm(join(directory, "worktree"), { recursive: true });
  const resolve = ports.resolveWorkspace;
  ports.resolveWorkspace = (server, id) => id === "worktree" ? Promise.resolve(null) : resolve(server, id);
  const retire = t.mock.fn(async () => false);
  ports.retireArchivedMissingWorkspaceRoot = retire;
  const result = await coordinator.withWorkspaceLocks({
    serverId: "server", rootCommanderId: "current", workspaceIds: ["other"],
  }, async () => assert.fail("ran without verifying the missing checkout"));
  assert.deepEqual(result, { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.equal(retire.mock.callCount(), 1);
  assert.equal(scans(), 2);
});

test("losing an external checkout during an operation aborts commit and starts the next call with recovery", async t => {
  const { coordinator, ports, directory, disk, publish, scans } = await setup(t);
  const old = poolRoot("old", ["worktree"], "worktree");
  const current = root("current", ["other"]);
  assert.ok((await publish(old)).ok);
  assert.ok((await publish(current)).ok);
  const lookups: string[] = [];
  const resolve = ports.resolveWorkspace;
  ports.resolveWorkspace = (server, id) => {
    assert.equal(coordinator.isWorkspaceLockHeld(), false);
    lookups.push(id);
    return id === "worktree" ? Promise.resolve(null) : resolve(server, id);
  };
  const retire = t.mock.fn(async () => {
    assert.equal(coordinator.isWorkspaceLockHeld(), false);
    const finish = coordinator.trackLocalWrite(old, { ...old, board: { status: "completed", tasks: [] } });
    disk.delete("serverold");
    finish!(true);
    return true;
  });
  ports.retireArchivedMissingWorkspaceRoot = retire;
  const result = await coordinator.withWorkspaceLocks({
    serverId: "server", rootCommanderId: "current", workspaceIds: ["main"],
  }, async lease => {
    await rm(join(directory, "worktree"), { recursive: true });
    return lease.commit(current, async () => assert.fail("persisted despite checkout loss"));
  });
  assert.deepEqual(result, { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(lookups, ["main"]);
  assert.equal(retire.mock.callCount(), 0);
  lookups.length = 0;
  assert.deepEqual(await publish(current), { ok: true });
  assert.equal(lookups[0], "worktree");
  assert.equal(retire.mock.callCount(), 1);
  assert.equal(scans(), 3);
});

test("a retargeted related external directory is reindexed before checking a hot claim", async t => {
  const { directory, publish, scans } = await setup(t);
  assert.ok((await publish(root("old", ["held"], "alias"))).ok);
  await rm(join(directory, "alias"));
  await symlink(join(directory, "worktree"), join(directory, "alias"));
  assert.partialDeepStrictEqual(await publish(root("current", ["held"], "worktree")),
    { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.equal(scans(), 2);
});

test("a caller checkout identity mismatch fails the acquisition and discards the hot index", async t => {
  const { directory, publish, scans } = await setup(t);
  const current = root("current", ["held"], "alias");
  assert.ok((await publish(current)).ok);
  await rm(join(directory, "alias"));
  await symlink(join(directory, "worktree"), join(directory, "alias"));
  assert.deepEqual(await publish(current), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(await publish(current), { ok: true });
  assert.equal(scans(), 2);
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

test("claim digests ignore progress, evidence, notes and versions but bind ownership and paths", () => {
  const holder = root("A");
  const task = holder.board.tasks[0];
  const digest = workspaceClaimDigest(holder);
  Object.assign(task, {
    updatedAtMs: 42, notes: ["note"], summary: "update", evidence: "pass", progressNote: "running", version: 3,
  });
  Object.assign(holder.board.fileClaims![0], { claimedAtMs: 999, revision: 77 });
  assert.deepEqual(projectWorkspaceClaimRoot(holder).board.fileClaims, [{
    workspaceId: "main", path: "src/a", taskId: "job", attempt: 1, ownerAgentId: "private-agent", roleId: "dev",
  }]);
  assert.equal(workspaceClaimDigest(holder), digest);
  assert.equal(Object.hasOwn(projectWorkspaceClaimRoot(holder).board.tasks[0], "version"), false);
  task.ownerAgentId = "other";
  assert.notEqual(workspaceClaimDigest(holder), digest);
  assert.notEqual(workspaceClaimDigest(root("A", ["new"])), digest);
});

test("versioned Roots publish in place and reject external changes before a disjoint commit", async t => {
  const { directory, ports, disk, publish } = await setup(t);
  await mkdir(join(directory, "blender"));
  await mkdir(join(directory, "paseo-team-manager"));
  const service = new WorkspaceClaimCoordinator({
    ...ports,
    async loadRoots(serverId) {
      const snapshot = await ports.loadRoots(serverId);
      const rootDigests = new Map(snapshot.roots.map(item => [item.rootCommanderId, workspaceClaimDigest(item)]));
      return { ...snapshot, version: JSON.stringify([...rootDigests]), rootDigests };
    },
  });
  const a = root("A", ["src/a"], "blender");
  const b = root("B", ["src/a"], "paseo-team-manager");
  assert.deepEqual(await Promise.all([publish(a, service), publish(b, service)]), [{ ok: true }, { ok: true }]);
  Object.assign(a.board.tasks[0], { version: 2, progressNote: "ok" });
  assert.ok((await publish(b, service)).ok);
  const scope = { serverId: "server", rootCommanderId: "B", workspaceIds: ["paseo-team-manager"] };
  const rejected = await service.withWorkspaceLocks(scope, async lease => {
    disk.set("serverA", root("A", ["src/b"], "blender"));
    return lease.commit(b, async () => assert.fail("published despite external claim drift"));
  });
  assert.deepEqual(rejected, { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(await publish(b, service), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  disk.set("serverA", a);
  assert.ok((await publish(b, service)).ok);
  disk.delete("serverA");
  assert.deepEqual(await publish(b, service), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(await publish(b, service), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
});

test("cold recovery retries the marker-only scan during another Root's first local publication", async t => {
  const { directory, ports } = await setup(t);
  const store = new SwarmStore({ directory: join(directory, "snapshots") });
  t.after(() => store.dispose());
  let scans = 0;
  let markerOnly = false;
  const service = new WorkspaceClaimCoordinator({
    ...ports,
    async loadRoots(serverId) {
      if (++scans === 1) {
        let duringRename: Awaited<ReturnType<typeof store.readClaimRoots>> | undefined;
        const created = await store.getOrCreateRun(serverId, "A", "config", {
          async shouldCommit(phase) {
            if (phase === "beforeRename") duringRename = await store.readClaimRoots(serverId);
            return true;
          },
        });
        assert.ok(created.ok && duringRename);
        markerOnly = !duringRename.complete;
        return duringRename;
      }
      return store.readClaimRoots(serverId);
    },
  });
  store.setClaimCoordinator("server", service);
  const scope = { serverId: "server", rootCommanderId: "B", workspaceIds: ["worktree"] };
  const result = await service.withWorkspaceLocks(scope, async lease => lease.claimContext("worktree").indexAvailable);
  assert.equal(markerOnly, true);
  assert.equal(result, true);
  assert.equal(scans, 3);
});

test("verification retries an incomplete scan only if a disjoint first publication crossed it", async t => {
  const { ports, disk, publish } = await setup(t);
  const first = root("A", []);
  let scans = 0;
  let incomplete = false;
  const service = new WorkspaceClaimCoordinator({
    ...ports,
    async loadRoots(serverId) {
      const snapshot = await ports.loadRoots(serverId);
      if (++scans === 2) {
        // A's fence marker is visible before its first rename.
        const finish = service.trackLocalWrite(undefined, first);
        await Promise.resolve();
        disk.set("serverA", first);
        finish!(true);
        return { complete: false, roots: [] };
      }
      if (incomplete) return { complete: false, roots: [] };
      return { ...snapshot, version: "disk" };
    },
  });
  assert.deepEqual(await publish(root("B", ["other"], "worktree"), service), { ok: true });
  assert.equal(scans, 4);
  incomplete = true;
  assert.deepEqual(await publish(root("C"), service), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
});

test("digest-only scans retain consecutive store publications and fence a later external write", async t => {
  const { ports, disk, publish } = await setup(t);
  const service = new WorkspaceClaimCoordinator({
    ...ports,
    async loadRoots(serverId) {
      const snapshot = await ports.loadRoots(serverId);
      return { ...snapshot, rootDigests: new Map(snapshot.roots.map(item => [item.rootCommanderId, workspaceClaimDigest(item)])) };
    },
  });
  const a = root("A", ["src/a", "src/b", "src/c"]);
  const b = root("B", ["other"], "worktree");
  assert.ok((await publish(a, service)).ok);
  const reduced = root("A", ["src/a", "src/b"]);
  const last = root("A", ["src/a"]);
  for (const [previous, next] of [[a, reduced], [reduced, last]]) {
    const finish = service.trackLocalWrite(previous, next);
    disk.set("serverA", next);
    finish!(true);
    await Promise.resolve();
  }
  assert.ok((await publish(b, service)).ok);
  disk.set("serverA", reduced);
  assert.deepEqual(await publish(b, service), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
});
