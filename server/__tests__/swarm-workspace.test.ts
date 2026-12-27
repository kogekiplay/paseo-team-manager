import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HostPaseoApi } from "../paseo-types.ts";
import {
  provisionSwarmWorktree, verifyExistingSwarmWorkspace, type ExistingSwarmWorkspaceInput,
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

async function fixture(t: TestContext, branch = "feature/worker") {
  const temp = await mkdtemp(join(tmpdir(), "swarm-workspace-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const main = join(temp, "main");
  const directory = join(temp, "worker");
  git(temp, "init", "-q", "-b", "main", main);
  git(main, "worktree", "add", "--orphan", "-b", branch, directory);
  const parent = { id: "source", projectId: "project", workspaceKind: "checkout", workspaceDirectory: main };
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
  const pages: { includeBackground?: boolean; page?: { cursor?: string } }[] = [];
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
        queue: { list: async () => ({ held: false, items: queues.get(id) ?? [] }) },
      }),
      list: async (options: typeof pages[number]) => {
        pages.push(options);
        const cursor = Number(options.page?.cursor ?? 0);
        const entries = sessions.slice(cursor, cursor + 1).map(agent => ({ agent }));
        return { entries, pageInfo: { nextCursor: cursor + 1 < sessions.length ? String(cursor + 1) : null } };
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
    protectedIds, pages, queues, verify, provision, paseo };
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
  target.setupStatus = "failed";
  assert.equal(failure(await provision(), "WORKSPACE_UNAVAILABLE").workspaceId, "target");
  Object.assign(paseo.workspaces, { create: async () => { throw new Error("lost response"); } });
  failure(await provision(), "WORKSPACE_CREATE_UNKNOWN");
  assert.equal(createCalls.length, 3);
});

test("existing worktree checks exact ID, host, visibility, setup, kind, project, parent, branch and known base", async t => {
  const { verify, target, refreshes, workspaces } = await fixture(t);
  failure(await verify({ serverId: "elsewhere" }), "SERVER_MISMATCH");
  assert.equal(refreshes.length, 0);
  failure(await verify({ existingWorkspaceId: "tar" }), "WORKSPACE_UNAVAILABLE");
  for (const patch of [
    { id: "prefix-target" }, { background: true }, { archived: true }, { archivedAt: "now" }, { archivingAt: "now" },
    { archiving: true }, { available: false }, { setupStatus: "blocked" }, { setupStatus: "running" }, { status: "failed" },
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
  assert.ok(pages.some(page => page.page?.cursor === "1"));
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
    reservation, scanAgents: async () => {
      await rename(directory, join(temp, "old"));
      await mkdir(directory);
      return { ok: true, truncated: false, scanSeq: 12, agentsById: new Map(), liveAgentsById: new Map() };
    },
  }), "CLAIM_INDEX_UNAVAILABLE");
});
