import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HostPaseoApi } from "../paseo-types.ts";
import {
  equivalentDeviceInode, provisionSwarmWorktree, substituteRebootDevice, verifyExistingSwarmWorkspace, type ExistingSwarmWorkspaceInput,
  type ProvisionSwarmWorktreeInput, type SwarmWorkspaceResult,
} from "../swarm-workspace.ts";
import { WorkspaceClaimCoordinator } from "../workspace-claim-coordinator.ts";

function failure(result: SwarmWorkspaceResult, code: string) {
  if (result.ok) assert.fail("Workspace unexpectedly accepted");
  assert.equal(result.code, code, result.reason);
  assert.ok(result.reason);
  return result;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

interface DirectoryFilter {
  includeBackground?: boolean;
  includeArchived?: boolean;
  statuses?: readonly string[];
  workspaceId?: string;
  cwd?: string;
}

type DirectoryPage = DirectoryFilter & { page?: { cursor?: string; limit: number }; filter: DirectoryFilter };

async function fixture(t: TestContext, branch = "feature/worker") {
  const temp = await mkdtemp(join(tmpdir(), "swarm-workspace-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const main = join(temp, "main");
  const directory = join(temp, "worker");
  git(temp, "init", "-q", "-b", "main", main);
  git(main, "worktree", "add", "--orphan", "-b", branch, directory);
  const parent = { id: "source", projectId: "project", workspaceKind: "checkout", workspaceDirectory: main, status: "done" };
  const target = {
    id: "target", projectId: "project", workspaceKind: "worktree", workspaceDirectory: directory,
    branch, baseBranch: "main", parentWorkspaceId: "source", setupStatus: "completed", status: "done",
  };
  const workspaces = new Map<string, Record<string, unknown>>([["source", parent], ["target", target]]);
  const sessions: Record<string, unknown>[] = [];
  const protectedIds = new Set<string>();
  const createCalls: unknown[] = [];
  const refreshes: string[] = [];
  const queues = new Map<string, unknown[]>();
  const queueReads: string[] = [];
  const pages: DirectoryPage[] = [];
  const caller = { id: "lead", workspaceId: "source", cwd: main, status: "idle" };
  const ref = (id: string) => ({
    id, refresh: async () => {
      refreshes.push(id);
      return workspaces.get(id) ?? null;
    },
  });
  const paseo = {
    workspaces: {
      ref, create: async (request: unknown) => { createCalls.push(request); return ref("target"); },
    },
    agents: {
      ref: (id: string) => ({
        address: { serverId: "local" }, refresh: async () => ({ agent: caller }),
        queue: { list: async () => {
          queueReads.push(id);
          return { held: false, items: queues.get(id) ?? [] };
        } },
      }),
      list: async (options: typeof pages[number]) => {
        pages.push(options);
        const { includeArchived, statuses, workspaceId, cwd } = options.filter;
        const rows = sessions.filter(row =>
          (includeArchived || !(row.archived || row.archivedAt)) &&
          (!statuses || statuses.includes(String(row.status))) &&
          (!cwd || cwd === row.cwd) &&
          (!workspaceId || workspaceId === row.workspaceId));
        const cursor = Number(options.page?.cursor ?? 0);
        const end = cursor + (options.page?.limit ?? 100);
        const entries = rows.slice(cursor, end).map(agent => ({ agent }));
        return { entries, pageInfo: { nextCursor: end < rows.length ? String(end) : null } };
      },
    },
  } as unknown as HostPaseoApi;
  const scope = {
    serverId: "local", rootServerId: "local", projectId: "project", parentWorkspaceId: parent.id,
    returnedWorktrees: [], getDesktopProtectedAgentIds: () => protectedIds,
  };
  const existing = { ...scope, existingWorkspaceId: "target", expectedBranchName: branch };
  const verify = (patch: Partial<ExistingSwarmWorkspaceInput> = {}) =>
    verifyExistingSwarmWorkspace(paseo, { ...existing, ...patch });
  const provision = (patch: Partial<ProvisionSwarmWorktreeInput> = {}) => provisionSwarmWorktree(paseo, {
    ...scope, callerAgentId: "lead", canCreateWorktree: true, idempotencyKey: "job:1",
    cwd: main, branchName: "feature/worker", ...patch,
  });
  const idle = { id: "worker", status: "idle", workspaceId: "target", cwd: directory, pendingPermissions: [] };
  return { temp, main, directory, target, parent, workspaces, createCalls, refreshes, sessions, idle, caller,
    protectedIds, pages, queues, queueReads, verify, provision, paseo };
}

test("branch-off maps only baseBranch to refName and records the actual host suffix and physical identity", async t => {
  const { provision, createCalls, main, directory, refreshes } = await fixture(t, "feature/worker-2");
  const info = await stat(directory, { bigint: true });
  for (const [baseBranch, expected] of [
    ["main", "refs/heads/main"], ["feature/dev", "refs/heads/feature/dev"], ["refs/heads/main", "refs/heads/main"],
    ["refs/remotes/upstream/main", "refs/remotes/upstream/main"], ["origin/main", "origin/main"], ["HEAD", "HEAD"],
    ["0123456789abcdef", "0123456789abcdef"], [undefined, undefined],
  ]) {
    const key = "job:" + createCalls.length;
    const result = await provision({ baseBranch, idempotencyKey: key });
    // A known base assertion is only meaningful for reuse. New SDK-created
    // worktrees may report a resolved tracking branch instead of the requested ref.
    assert.deepEqual(createCalls.at(-1), {
      callerAgentId: "lead", idempotencyKey: key,
      source: { kind: "worktree", cwd: main, projectId: "project", action: "branch-off",
        branchName: "feature/worker", ...(expected && { refName: expected }) },
    });
    assert.deepEqual(result, {
      ok: true, workspaceId: "target", branch: "feature/worker-2", projectId: "project", parentWorkspaceId: "source",
      directory, realpath: await realpath(directory), deviceInode: String(info.dev) + ":" + String(info.ino),
    });
  }
  assert.ok(refreshes.includes("target"));
});

test("worktree creation checks authorization and caller placement before a host side effect", async t => {
  const { provision, createCalls, caller, directory, parent } = await fixture(t);
  failure(await provision({ canCreateWorktree: false }), "WORKSPACE_CREATE_UNAUTHORIZED");
  failure(await provision({ rootServerId: "foreign" }), "SERVER_MISMATCH");
  failure(await provision({ cwd: directory }), "CHECKOUT_UNVERIFIED");
  failure(await provision({ callerAgentId: "wrong" }), "PARENT_MISMATCH");
  failure(await provision({ branchName: " " }), "INVALID_WORKTREE_REQUEST");
  failure(await provision({ idempotencyKey: "" }), "INVALID_WORKTREE_REQUEST");
  parent.projectId = "other";
  failure(await provision(), "PARENT_MISMATCH");
  parent.projectId = "project";
  caller.workspaceId = "wrong";
  failure(await provision(), "PARENT_MISMATCH");
  assert.equal(createCalls.length, 0);
});

test("created but unverifiable trees retain the returned ID and unknown outcomes use the original key", async t => {
  const { provision, target, paseo, createCalls } = await fixture(t);
  assert.equal(failure(await provision({ branchName: "another" }), "BRANCH_MISMATCH").workspaceId, "target");
  target.parentWorkspaceId = "foreign";
  assert.equal(failure(await provision(), "PARENT_MISMATCH").workspaceId, "target");
  target.parentWorkspaceId = "source";
  target.setupStatus = "blocked";
  const blocked = failure(await provision(), "WORKSPACE_SETUP_BLOCKED");
  assert.equal(blocked.workspaceId, "target");
  assert.match(blocked.reason, /untrusted.*approval/i);
  Object.assign(paseo.workspaces, { create: async () => { throw new Error("lost response"); } });
  failure(await provision(), "WORKSPACE_CREATE_UNKNOWN");
  assert.equal(createCalls.length, 3);
});

test("workspace session buckets and asynchronous setup allow provisioning and reuse", async t => {
  const { parent, target, provision, verify } = await fixture(t);
  parent.status = "failed";
  for (const status of ["needs_input", "failed", "running", "waiting", "attention", "done"]) {
    target.status = status;
    assert.ok((await verify()).ok, status);
  }
  for (const setupStatus of ["completed", "failed"]) {
    target.setupStatus = "running";
    assert.ok((await provision()).ok);
    assert.ok((await verify()).ok);
    target.setupStatus = setupStatus;
    assert.ok((await verify()).ok, setupStatus);
  }
  Object.assign(target, { setupStatus: null });
  assert.ok((await verify()).ok);
});

test("untrusted setup requires user approval on both the source and destination", async t => {
  const { parent, target, provision, verify, createCalls } = await fixture(t);
  target.setupStatus = "blocked";
  failure(await verify(), "WORKSPACE_SETUP_BLOCKED");
  target.setupStatus = "running";
  Object.assign(parent, { setupStatus: "blocked" });
  failure(await verify(), "WORKSPACE_SETUP_BLOCKED");
  failure(await provision(), "WORKSPACE_SETUP_BLOCKED");
  assert.equal(createCalls.length, 0);
});

test("existing worktree checks exact ID, host, visibility, kind, project, parent, branch and known base", async t => {
  const { verify, target, refreshes, workspaces } = await fixture(t);
  failure(await verify({ serverId: "elsewhere" }), "SERVER_MISMATCH");
  assert.equal(refreshes.length, 0);
  failure(await verify({ existingWorkspaceId: "tar" }), "WORKSPACE_UNAVAILABLE");
  for (const patch of [
    { id: "prefix-target" }, { background: true }, { archived: true }, { archivedAt: "now" }, { archivingAt: "now" },
    { archiving: true }, { available: false },
  ]) {
    workspaces.set("target", { ...target, ...patch });
    failure(await verify(), "WORKSPACE_UNAVAILABLE");
  }
  for (const workspaceKind of ["directory", "checkout", "local_checkout", undefined]) {
    workspaces.set("target", { ...target, workspaceKind });
    failure(await verify(), "NOT_WORKTREE");
  }
  workspaces.set("target", { ...target, parentWorkspaceId: undefined });
  failure(await verify(), "PARENT_MISMATCH");
  workspaces.set("target", target);
  failure(await verify({ projectId: "other" }), "PROJECT_MISMATCH");
  failure(await verify({ parentWorkspaceId: "root" }), "PARENT_MISMATCH");
  failure(await verify({ expectedBranchName: "feature" }), "BRANCH_MISMATCH");
  failure(await verify({ baseBranch: "other" }), "BRANCH_MISMATCH");
  assert.ok((await verify({ baseBranch: "refs/heads/main" })).ok);
});

test("verification preserves HEAD, staged changes, untracked files and checks the physical Git branch", async t => {
  const { verify, directory, target, main } = await fixture(t);
  await writeFile(join(directory, "staged.txt"), "original");
  git(directory, "add", "staged.txt");
  await writeFile(join(directory, "staged.txt"), "changed");
  await writeFile(join(directory, "untracked.txt"), "untracked");
  const head = git(directory, "symbolic-ref", "HEAD");
  const index = git(directory, "ls-files", "--stage");
  await mkdir(join(directory, "src"));
  assert.ok((await verify({ agentCwd: join(directory, "src") })).ok);
  failure(await verify({ agentCwd: main }), "CHECKOUT_UNVERIFIED");
  target.branch = "stale";
  failure(await verify({ expectedBranchName: "stale" }), "CHECKOUT_UNVERIFIED");
  assert.equal(git(directory, "symbolic-ref", "HEAD"), head);
  assert.equal(git(directory, "ls-files", "--stage"), index);
  assert.equal(await readFile(join(directory, "staged.txt"), "utf8"), "changed");
  assert.equal(await readFile(join(directory, "untracked.txt"), "utf8"), "untracked");
});

test("physical identity rejects non-Git folders, foreign worktrees, directories missing on disk and symlinks", async t => {
  const { verify, target, temp, main, directory } = await fixture(t);
  const alias = join(temp, "link");
  await symlink(directory, alias);
  const foreign = join(temp, "foreign");
  git(temp, "init", "-q", "-b", "main", "other");
  git(join(temp, "other"), "worktree", "add", "--orphan", "-b", target.branch, foreign);
  for (const path of [alias, join(temp, "missing"), temp, main, "relative", foreign]) {
    target.workspaceDirectory = path;
    failure(await verify(), "CHECKOUT_UNVERIFIED");
  }
});

test("a nested repository cannot supply the caller cwd or the spawned agent's checkout", async t => {
  const { caller, verify, provision, main, directory, createCalls } = await fixture(t);
  git(main, "init", "-q", "inside");
  git(directory, "init", "-q", "inside");
  caller.cwd = join(main, "inside");
  failure(await provision({ cwd: caller.cwd }), "CHECKOUT_UNVERIFIED");
  assert.equal(createCalls.length, 0);
  failure(await verify({ agentCwd: join(directory, "inside") }), "CHECKOUT_UNVERIFIED");
});

test("device aliases are directional and only apply to matching decimal inodes", () => {
  const aliases = { currentDev: "34", priorDevs: ["29", "31", "29"] };
  assert.ok(equivalentDeviceInode("unchanged", "unchanged"));
  assert.ok(equivalentDeviceInode("29:233131435", "34:233131435", aliases));
  assert.equal(equivalentDeviceInode("29:7", "34:7"), false);
  for (const [stored, live] of [["29:7", "34:8"], ["30:7", "34:7"], ["29:7", "31:7"], ["34:7", "29:7"],
    ["29:a", "34:a"], ["29:7:8", "34:7:8"], ["29:07", "34:7"]]) {
    assert.equal(equivalentDeviceInode(stored, live, aliases), false);
  }
  assert.deepEqual(substituteRebootDevice("34:7", aliases), ["34:7", "29:7", "31:7"]);
  assert.deepEqual(substituteRebootDevice("29:7", aliases), ["29:7"]);
  assert.deepEqual(substituteRebootDevice("34:7", null), ["34:7"]);
});

test("shared checkout aliases replace only matching devices in complete serialized keys and location pairs", () => {
  const aliases = { currentDev: "34", priorDevs: ["29", "31", "29"] };
  const key = (dev: string) => JSON.stringify(["34", dev, "34"]);
  const other = JSON.stringify(["server", "75", "34"]);
  const keys = (dev: string) => JSON.stringify([key(dev), other, key(dev)]);
  const pairs = (dev: string) => JSON.stringify([
    { checkoutKey: key(dev), directoryKey: other }, { checkoutKey: key(dev), directoryKey: key(dev) },
  ]);
  for (const identity of [keys, pairs]) {
    assert.deepEqual(substituteRebootDevice(identity("34"), aliases), [identity("34"), identity("29"), identity("31")]);
  }
  for (const invalid of ["[", "[]", JSON.stringify([other]), JSON.stringify([key("34"), "bad"]),
    JSON.stringify([key("34"), 1]), JSON.stringify([key("34"), '["server","34"]']),
    JSON.stringify([{ checkoutKey: key("34"), directoryKey: other, extra: "field" }])]) {
    assert.deepEqual(substituteRebootDevice(invalid, aliases), [invalid]);
  }
});

test("returned checkout isolation survives a device change but rejects a replaced directory", async t => {
  const { verify, provision, temp, directory } = await fixture(t);
  const sibling = join(temp, "returned");
  await mkdir(sibling);
  const { dev, ino } = await stat(sibling, { bigint: true });
  const old = String(dev + 1n);
  const deviceAliases = { currentDev: String(dev), priorDevs: [old] };
  const returnedWorktrees = [{ directory: sibling, deviceInode: old + ":" + ino }];
  failure(await verify({ returnedWorktrees }), "CLAIM_INDEX_UNAVAILABLE");
  assert.ok((await verify({ returnedWorktrees, deviceAliases })).ok);
  assert.ok((await provision({ returnedWorktrees, deviceAliases })).ok);
  failure(await verify({ returnedWorktrees: [{ directory, deviceInode: old + ":" + ino }], deviceAliases }), "RETURNED_WORKTREE");
  await rename(sibling, sibling + "-old");
  await mkdir(sibling);
  failure(await verify({ returnedWorktrees, deviceAliases }), "CLAIM_INDEX_UNAVAILABLE");
});

test("returned worktrees block aliases and both physical ancestor directions, including other Roots", async t => {
  const { verify, workspaces, temp, directory } = await fixture(t);
  const nested = join(directory, "nested");
  const alias = join(temp, "alias");
  const sibling = join(temp, "worker-extra");
  await mkdir(nested);
  await mkdir(sibling);
  await symlink(directory, alias);
  workspaces.set("other-root", { id: "other-root", workspaceDirectory: alias });
  for (const returned of [
    { workspaceId: "target" }, { workspaceId: "other-root" }, { realpath: directory },
    { directory: nested }, { directory: temp }, { directory: alias },
  ]) {
    failure(await verify({ returnedWorktrees: [returned] }), "RETURNED_WORKTREE");
  }
  failure(await verify({ returnedWorktrees: [{ workspaceId: "unknown" }] }), "CLAIM_INDEX_UNAVAILABLE");
  failure(await verify({ returnedWorktrees: [{}] }), "CLAIM_INDEX_UNAVAILABLE");
  assert.ok((await verify({ returnedWorktrees: [{ directory: sibling }] })).ok);
});

test("full host scan blocks active writers, pending requests, queued messages, background work and Desktop QA", async t => {
  const { verify, sessions, idle, pages, queues, protectedIds, main, directory, temp } = await fixture(t);
  sessions.push({ id: "outside", status: "running", workspaceId: "other", cwd: main });
  for (const patch of [
    { status: "running" }, { status: "initializing" }, { activeTurn: { turnId: "a" } }, { nextTurnPending: true },
    { pendingPermissions: [{}] }, { pendingPermissionsCount: 1 }, { attentionReason: "permission" },
    { backgroundWork: { count: 1 } }, { backgroundWork: { count: 0, runningCount: 1 } },
    { backgroundWork: { count: 0, heartbeatCount: 1 } }, { waitingOn: 1 },
  ]) {
    sessions[1] = { ...idle, background: true, ...patch };
    failure(await verify(), "WORKSPACE_BUSY");
  }
  assert.ok(pages.every(page => page.includeBackground));
  sessions[1] = idle;
  queues.set("worker", [{ id: "queued" }]);
  failure(await verify(), "WORKSPACE_BUSY");
  queues.clear();
  protectedIds.add("worker");
  failure(await verify(), "WORKSPACE_BUSY");
  protectedIds.clear();
  assert.ok((await verify()).ok);
  const alias = join(temp, "alias");
  await symlink(directory, alias);
  sessions[1] = { ...idle, workspaceId: "alias", status: "running", cwd: alias };
  failure(await verify(), "WORKSPACE_BUSY");
});

test("archive transitions still block writers and pending work on the linked worktree", async t => {
  const { verify, sessions, idle } = await fixture(t);
  for (const patch of [
    { status: "running" }, { status: "initializing" }, { activeTurn: { turnId: "active" } },
    { status: "error", nextTurnPending: true }, { pendingPermission: true }, { waitingOn: 1 },
    { status: "closed", backgroundWork: { runningCount: 1 } },
  ]) {
    sessions[0] = { ...idle, archivedAt: "2026-12-01", ...patch };
    failure(await verify(), "WORKSPACE_BUSY");
  }
});

test("queued messages on idle or closed archived sessions and closed unarchived sessions block reuse", async t => {
  const { verify, sessions, idle, queues, queueReads } = await fixture(t);
  queues.set(idle.id, [{ id: "pending" }]);
  for (const patch of [{ archivedAt: "2026-12-01" }, { archivedAt: "2026-12-01", status: "closed" }, { status: "closed" }]) {
    sessions[0] = { ...idle, ...patch };
    failure(await verify(), "WORKSPACE_BUSY");
  }
  assert.deepEqual(queueReads, [idle.id, idle.id, idle.id]);
});

test("an archived writer can reach the checkout through another workspace's symlink or subdirectory", async t => {
  const { verify, sessions, idle, directory, temp } = await fixture(t);
  const alias = join(temp, "alias");
  const subdirectory = join(directory, "src");
  await symlink(directory, alias);
  await mkdir(subdirectory);
  for (const cwd of [alias, subdirectory]) {
    sessions[0] = { ...idle, archivedAt: "2026-12-01", workspaceId: "other", status: "running", cwd };
    failure(await verify(), "WORKSPACE_BUSY");
  }
});

test("a closed archive under another workspace ID blocks reuse by checkout path or realpath", async t => {
  const { verify, sessions, idle, directory, target, temp, queues, queueReads } = await fixture(t);
  const link = join(temp, "alias");
  await symlink(temp, link);
  target.workspaceDirectory = join(link, "worker");
  queues.set(idle.id, [{ id: "pending" }]);
  for (const cwd of [target.workspaceDirectory, await realpath(directory)]) {
    sessions[0] = { ...idle, workspaceId: "other", archivedAt: "2026-12-01", status: "closed", cwd };
    failure(await verify(), "WORKSPACE_BUSY");
  }
  assert.deepEqual(queueReads, [idle.id, idle.id]);
});

test("a hidden archived workspace can have a closed queued session in a symlinked subdirectory", async t => {
  const { verify, sessions, idle, directory, temp, target, parent, queues, queueReads, pages, paseo } = await fixture(t);
  const alias = join(temp, "alias");
  await symlink(directory, alias);
  await mkdir(join(directory, "packages", "sub"), { recursive: true });
  const cwd = join(alias, "packages");
  sessions.push({ ...idle, workspaceId: "hidden", status: "closed", archivedAt: "2026-12-01", cwd });
  queues.set(idle.id, [{ id: "pending" }]);
  Object.assign(paseo.workspaces, { list: async () => ({ entries: [target, parent] }) });
  failure(await verify(), "WORKSPACE_BUSY");
  assert.deepEqual(queueReads, [idle.id]);
  assert.deepEqual(pages.map(page => page.filter), [
    { includeBackground: true },
    { includeBackground: true, includeArchived: true },
  ]);

  await rm(cwd, { recursive: true });
  for (const deleted of [cwd, join(cwd, "sub")]) {
    sessions[0].cwd = deleted;
    queues.set(idle.id, [{ id: "pending" }]);
    queueReads.length = 0;
    failure(await verify(), "WORKSPACE_BUSY");
    assert.deepEqual(queueReads, [idle.id]);
    queues.clear();
    queueReads.length = 0;
    assert.ok((await verify()).ok);
    assert.deepEqual(queueReads, [idle.id]);
  }
});

test("a closed archive with a missing cwd must agree with its own checkout ID", async t => {
  const { verify, sessions, idle, directory, main, queues, queueReads } = await fixture(t);
  const cwd = join(directory, "src", "deleted", "sub");
  await mkdir(join(directory, "src"));
  sessions.push({ ...idle, status: "closed", archived: true, cwd });
  queues.set(idle.id, [{ id: "pending" }]);
  failure(await verify(), "WORKSPACE_BUSY");
  assert.deepEqual(queueReads, [idle.id]);
  queues.clear();
  queueReads.length = 0;
  assert.ok((await verify()).ok);
  assert.deepEqual(queueReads, [idle.id]);

  queueReads.length = 0;
  sessions[0].cwd = join(main, "deleted", "sub");
  failure(await verify(), "SCAN_UNAVAILABLE");
  assert.deepEqual(queueReads, []);
});

test("a missing cwd under the checkout needs an inactive closed archive to inspect the queue", async t => {
  const { verify, sessions, idle, directory, queueReads } = await fixture(t);
  const cwd = join(directory, "deleted", "child");
  for (const workspaceId of ["other", idle.workspaceId]) {
    const closed = { ...idle, workspaceId, status: "closed", archived: true, cwd };
    for (const patch of [{ status: "idle" }, { archived: false }, { nextTurnPending: true }]) {
      sessions[0] = { ...closed, ...patch };
      failure(await verify(), "SCAN_UNAVAILABLE");
    }
    assert.deepEqual(queueReads, []);
    sessions[0] = closed;
    assert.ok((await verify()).ok);
    assert.deepEqual(queueReads, [idle.id]);
    queueReads.length = 0;
  }
});

test("ENOTDIR inside the checkout rejects a closed archive with a matching ID and an empty queue", async t => {
  const { verify, sessions, idle, directory, queueReads } = await fixture(t);
  const file = join(directory, "replaced");
  await writeFile(file, "not a directory");
  sessions.push({ ...idle, status: "closed", archived: true, cwd: join(file, "child") });
  failure(await verify(), "SCAN_UNAVAILABLE");
  assert.deepEqual(queueReads, []);
});

test("ENOTDIR outside the checkout rejects a closed archive with another workspace ID", async t => {
  const { verify, sessions, idle, temp, queueReads } = await fixture(t);
  const file = join(temp, "replaced");
  await writeFile(file, "not a directory");
  sessions.push({ ...idle, workspaceId: "other", status: "closed", archived: true, cwd: join(file, "child") });
  failure(await verify(), "SCAN_UNAVAILABLE");
  assert.deepEqual(queueReads, []);
});

test("an unresolved symlink cannot establish the isolation of an archived cwd", async t => {
  const { verify, sessions, idle, temp, queueReads } = await fixture(t);
  const loop = join(temp, "loop");
  const broken = join(temp, "broken");
  await symlink(loop, loop);
  await symlink(join(temp, "deleted"), broken);
  for (const link of [loop, broken]) {
    sessions[0] = { ...idle, status: "closed", archived: true, workspaceId: "other", cwd: join(link, "sub") };
    failure(await verify(), "SCAN_UNAVAILABLE");
  }
  assert.deepEqual(queueReads, []);
});

test("2,601 unrelated closed archives share physical directory checks and need no queue reads", async t => {
  const { verify, sessions, temp, pages, queueReads } = await fixture(t);
  const other = join(temp, "other");
  const deleted = join(temp, "deleted");
  const ancestor = await realpath(temp);
  await mkdir(other);
  for (let i = 0; i < 2_601; i++) {
    sessions.push({ id: "archived-" + i, status: "closed", archivedAt: "2026-12-01", workspaceId: "other",
      cwd: i % 2 ? other : deleted });
  }
  const paths = t.mock.method(fs, "realpath");
  syncBuiltinESMExports();
  try {
    assert.ok((await verify()).ok);
    for (const path of [other, deleted, ancestor]) {
      assert.equal(paths.mock.calls.filter(call => call.arguments[0] === path).length, 1, path);
    }
    assert.equal(pages.filter(page => page.includeArchived).length, 27);
    assert.equal(pages.at(-1)?.page?.cursor, "2600");

    await rm(other, { recursive: true });
    paths.mock.resetCalls();
    assert.ok((await verify()).ok);
    for (const path of [other, deleted, temp]) {
      assert.equal(paths.mock.calls.filter(call => call.arguments[0] === path).length, 1, path);
    }
  } finally {
    paths.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(queueReads, []);
});

test("an unrelated deleted workspace in the host list does not block a valid checkout", async t => {
  const { verify, target, temp, pages, paseo } = await fixture(t);
  const list = t.mock.fn(async () => ({ entries: [target, { id: "old", workspaceDirectory: join(temp, "deleted") }] }));
  Object.assign(paseo.workspaces, { list });
  assert.ok((await verify()).ok);
  assert.equal(list.mock.callCount(), 0);
  assert.equal(pages.length, 2);
});

test("reusing a checkout fails closed when 5,001 archived sessions exceed the scan budget", async t => {
  const { verify, provision, sessions, main, pages, queueReads } = await fixture(t);
  for (let i = 0; i < 5_001; i++) {
    sessions.push({ id: "archived-" + i, status: "closed", archived: true, workspaceId: "other", cwd: main });
  }
  failure(await verify(), "SCAN_UNAVAILABLE");
  assert.equal(pages.filter(page => page.includeArchived).length, 50);
  assert.equal(pages.at(-1)?.page?.cursor, "4900");
  assert.ok((await provision()).ok);
  assert.deepEqual(queueReads, []);
});

test("overlapping scans check each checkout queue only once", async t => {
  const { verify, sessions, idle, queueReads, queues } = await fixture(t);
  sessions.push(idle, { ...idle, id: "old-target", archivedAt: "2026-12-01" },
    { ...idle, id: "old-alias", archivedAt: "2026-12-01", workspaceId: "alias", status: "closed" });
  assert.ok((await verify()).ok);
  assert.deepEqual(queueReads.sort(), [idle.id, "old-target", "old-alias"].sort());
  queues.set("old-alias", [{ id: "pending" }]);
  failure(await verify(), "WORKSPACE_BUSY");
});

test("an unsupported archive filter cannot downgrade verification to another active scan", async t => {
  const { verify, paseo } = await fixture(t);
  t.mock.method(paseo.agents, "list", async ({ filter }: DirectoryPage) => {
    if (filter.includeArchived) throw new TypeError("unsupported includeArchived");
    return { entries: [] };
  });
  failure(await verify(), "SCAN_UNAVAILABLE");
});

test("an adapter returning deleted, closed archive paths cannot conceal pending activity", async t => {
  const { verify, idle, temp, paseo, queueReads } = await fixture(t);
  const agent = { ...idle, status: "closed", archived: true, workspaceId: "other", cwd: join(temp, "deleted"), nextTurnPending: false };
  t.mock.method(paseo.agents, "list", async () => ({ entries: [{ agent }] }));
  assert.ok((await verify()).ok);
  agent.nextTurnPending = true;
  failure(await verify(), "SCAN_UNAVAILABLE");
  agent.nextTurnPending = false;
  agent.archived = false;
  failure(await verify(), "SCAN_UNAVAILABLE");
  assert.deepEqual(queueReads, []);
});

test("only inactive closed archives may skip unrelated missing directory components", async t => {
  const { verify, sessions, temp, queueReads } = await fixture(t);
  for (const cwd of [join(temp, "missing"), join(temp, "missing", "child")]) {
    const closed = { id: "old", status: "closed", archived: true, workspaceId: "other", cwd };
    sessions.splice(0, sessions.length, closed);
    assert.ok((await verify()).ok);
    for (const patch of [{ status: "idle" }, { archived: false }, { pendingPermission: true }]) {
      sessions[1] = { ...closed, ...patch, id: "new" };
      failure(await verify(), "SCAN_UNAVAILABLE");
    }
  }
  assert.deepEqual(queueReads, []);
});

test("permission and I/O errors on inactive closed archives prevent reuse", async t => {
  const { verify, sessions, temp } = await fixture(t);
  const cwd = join(temp, "unreadable");
  sessions.push({ id: "old", status: "closed", archived: true, workspaceId: "other", cwd });
  const resolvePath = fs.realpath;
  let code = "EACCES";
  const fault = t.mock.method(fs, "realpath", async (path: string) => {
    if (path === cwd) throw Object.assign(new Error("unreadable"), { code });
    return resolvePath(path);
  });
  syncBuiltinESMExports();
  try {
    failure(await verify(), "SCAN_UNAVAILABLE");
    code = "EIO";
    failure(await verify(), "SCAN_UNAVAILABLE");
    sessions[0].cwd = join(cwd, "deleted", "sub");
    code = "EACCES";
    failure(await verify(), "SCAN_UNAVAILABLE");
    code = "ELOOP";
    failure(await verify(), "SCAN_UNAVAILABLE");
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
});

test("overlapping scans retain a writer even when another scan has a closed snapshot", async t => {
  const { verify, idle, paseo } = await fixture(t);
  t.mock.method(paseo.agents, "list", async ({ includeArchived }: DirectoryPage) => ({
    entries: [{ agent: { ...idle, status: includeArchived ? "closed" : "running" } }],
  }));
  failure(await verify(), "WORKSPACE_BUSY");
});

test("failure or truncation of the archive scan prevents verification", async t => {
  const { verify, paseo } = await fixture(t);
  let offline = false;
  t.mock.method(paseo.agents, "list", async ({ includeArchived }: DirectoryPage) => {
    if (!includeArchived) return { entries: [] };
    if (offline) throw new Error("archive scan failed");
    return { entries: [], pageInfo: { hasMore: true } };
  });
  failure(await verify(), "SCAN_UNAVAILABLE");
  offline = true;
  failure(await verify(), "SCAN_UNAVAILABLE");
});

test("a missing Desktop QA holder or waiter is refreshed once and blocks its physical checkout even after archive", async t => {
  const { verify, sessions, idle, protectedIds, paseo, main, queueReads } = await fixture(t);
  protectedIds.add(idle.id);
  let agent: Record<string, unknown> = { ...idle, status: "running" };
  const refresh = t.mock.fn(async () => ({ agent }));
  t.mock.method(paseo.agents, "ref", (id: string) => {
    assert.equal(id, idle.id);
    return { address: { serverId: "local" }, refresh };
  });
  failure(await verify(), "WORKSPACE_BUSY");
  assert.equal(refresh.mock.callCount(), 1);
  agent = { ...idle, workspaceId: "alias", archived: true };
  failure(await verify(), "WORKSPACE_BUSY");
  assert.equal(refresh.mock.callCount(), 2);
  agent = { ...agent, cwd: main };
  assert.ok((await verify()).ok);
  assert.equal(refresh.mock.callCount(), 3);
  sessions.push({ ...idle, archivedAt: "2026-12-01" });
  failure(await verify(), "WORKSPACE_BUSY");
  assert.equal(refresh.mock.callCount(), 3);
  assert.deepEqual(queueReads, []);
});

test("failed, absent or mismatched Desktop QA refreshes fail closed without a second read", async t => {
  const { verify, idle, protectedIds, paseo, main } = await fixture(t);
  protectedIds.add(idle.id);
  let result: unknown;
  const refresh = t.mock.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  t.mock.method(paseo.agents, "ref", () => ({ address: { serverId: "local" }, refresh }));
  for (result of [new Error("offline"), null, { agent: null }, { agent: { ...idle, id: "other" } },
    { agent: idle, ok: false }, { agent: idle, error: "offline" },
    { agent: { ...idle, workspaceId: "other", cwd: undefined } }, { agent: { ...idle, workspaceId: "other", cwd: "relative" } },
    { agent: { ...idle, workspaceId: "other", cwd: undefined, metadata: { cwd: main } } }]) {
    refresh.mock.resetCalls();
    failure(await verify(), "SCAN_UNAVAILABLE");
    assert.equal(refresh.mock.callCount(), 1);
  }
});

test("a Desktop QA fallback can clear protection only with a local, stable handle and matching snapshot", async t => {
  const { verify, idle, protectedIds, paseo, main } = await fixture(t);
  protectedIds.add(idle.id);
  const address: { serverId?: unknown } = {};
  let afterRefresh: unknown = "local";
  let agent = { ...idle, workspaceId: "other", cwd: main };
  const refresh = t.mock.fn(async () => {
    address.serverId = afterRefresh;
    return { agent };
  });
  t.mock.method(paseo.agents, "ref", () => ({ address, refresh }));
  for (address.serverId of ["remote", undefined, 42]) {
    failure(await verify(), "SCAN_UNAVAILABLE");
  }
  assert.equal(refresh.mock.callCount(), 0);
  for (afterRefresh of ["remote", undefined]) {
    address.serverId = "local";
    failure(await verify(), "SCAN_UNAVAILABLE");
  }
  address.serverId = "local";
  afterRefresh = "local";
  assert.ok((await verify()).ok);
  agent = idle;
  failure(await verify(), "WORKSPACE_BUSY");
});

test("queue reads require a local handle before and after the request", async t => {
  const { verify, sessions, idle, paseo } = await fixture(t);
  sessions.push(idle);
  const address: { serverId?: unknown } = {};
  let afterList: unknown = "local";
  const list = t.mock.fn(async () => {
    address.serverId = afterList;
    return { items: [] };
  });
  t.mock.method(paseo.agents, "ref", () => ({ address, queue: { list } }));
  for (address.serverId of ["remote", undefined, 42]) {
    failure(await verify(), "SCAN_UNAVAILABLE");
  }
  assert.equal(list.mock.callCount(), 0);
  for (afterList of ["remote", undefined]) {
    address.serverId = "local";
    failure(await verify(), "SCAN_UNAVAILABLE");
  }
  assert.equal(list.mock.callCount(), 2);
});

test("unknown scan, queue and Desktop QA evidence fail closed", async t => {
  const { verify, sessions, idle, paseo, protectedIds } = await fixture(t);
  failure(await verify({ scanAgents: async () => { throw new Error("scan failed"); } }), "SCAN_UNAVAILABLE");
  failure(await verify({ scanAgents: async () => ({
    ok: false, truncated: true, errorCode: "scan-truncated", agentsById: new Map(), liveAgentsById: new Map(),
  }) }), "SCAN_UNAVAILABLE");
  protectedIds.add("missing");
  failure(await verify(), "SCAN_UNAVAILABLE");
  protectedIds.clear();
  sessions.push(idle);
  Object.assign(paseo.agents, { ref: () => ({ queue: { list: async () => { throw new Error("unavailable"); } } }) });
  failure(await verify(), "SCAN_UNAVAILABLE");
});

test("reservation revalidates under the coordinator lock and publishes only once across competing Roots", async t => {
  const { verify, directory, paseo } = await fixture(t);
  const coordinator = new WorkspaceClaimCoordinator({
    loadRoots: async () => ({ complete: true, roots: [] }),
    resolveWorkspace: async (_server, id) => ({ id, workspaceDirectory: directory }),
  });
  const ref = paseo.workspaces.ref.bind(paseo.workspaces);
  const held: boolean[] = [];
  Object.assign(paseo.workspaces, { ref(id: string) {
    held.push(coordinator.isWorkspaceLockHeld());
    return ref(id);
  } });
  const published: string[] = [];
  const results = await Promise.all(["one", "two"].map(rootCommanderId => verify({
    reservation: {
      coordinator, rootCommanderId,
      async commit({ workspaceId }, lease) {
        const holder = { workspaceId, taskId: "task", roleId: "dev", ownerAgentId: null, attempt: 1 };
        const saved = await lease.commit({
          serverId: "local", rootCommanderId,
          board: { status: "active", tasks: [{ ...holder, status: "in_progress", writePaths: ["src/file"] }] },
        }, async () => {
          published.push(rootCommanderId);
          return { ok: true };
        });
        return saved.ok;
      },
    },
  })));
  assert.ok(held.length && held.every(value => !value));
  assert.equal(published.length, 1);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.ok(results.some(result => !result.ok && result.code === "WORKSPACE_BUSY"));
});

test("identity swaps, late quarantine and missing claim indexes prevent reservation commits", async t => {
  const { verify, directory, temp } = await fixture(t);
  let complete = false;
  let quarantine = false;
  const coordinator = new WorkspaceClaimCoordinator({
    loadRoots: async () => ({ complete, roots: [] }),
    resolveWorkspace: async (_server, id) => {
      quarantine = true;
      return { id, workspaceDirectory: directory };
    },
  });
  const reservation = { coordinator, rootCommanderId: "root", commit: async () => assert.fail("committed") };
  failure(await verify({ reservation }), "CLAIM_INDEX_UNAVAILABLE");
  complete = true;
  failure(await verify({ reservation, returnedWorktrees: () => quarantine ? [{ directory }] : [] }), "RETURNED_WORKTREE");
  failure(await verify({
    reservation, scanAgents: async (_paseo, options) => {
      if (!options?.includeArchived) {
        await rename(directory, join(temp, "old"));
        await mkdir(directory);
      }
      return { ok: true, truncated: false, scanSeq: 12, agentsById: new Map(), liveAgentsById: new Map() };
    },
  }), "CLAIM_INDEX_UNAVAILABLE");
});
