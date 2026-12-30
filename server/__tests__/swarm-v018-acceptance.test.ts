import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import * as contracts from "../../shared/contracts.ts";
import { SWARM_METADATA_KEYS } from "../../shared/swarm-scope.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS } from "../../shared/settings.ts";
import { MAX_SWARM_SNAPSHOT_BYTES } from "../../shared/swarm-board.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostAgent, HostPaseoApi } from "../paseo-types.ts";
import { registerTeamRpcs } from "../rpc.ts";
import { SwarmRuntimeService, type SwarmDispatch, type SwarmPlanResult } from "../swarm-runtime.ts";
import { fileName, SwarmStore } from "../swarm-store.ts";
import { createSwarmBoardTool, createSwarmPlanTool } from "../swarm-tools.ts";
import { notifications } from "./test-helpers.ts";

type Tool = ReturnType<typeof createSwarmBoardTool> | ReturnType<typeof createSwarmPlanTool>;
type Context = Parameters<Tool["execute"]>[1];
type Agent = Context["agent"] & Pick<HostAgent, "status" | "labels">;
type Handler = (input: unknown, context: {
  paseo: HostPaseoApi;
  signal: AbortSignal;
  push: (event: unknown) => Promise<void>;
}) => unknown;
type Contract = { name: string; input: z.ZodType; output?: z.ZodType };

const task = (taskId: string) => ({
  taskId, title: "Implement " + taskId, goal: "Cover edge cases", roleId: "backend", claimScopes: ["src"],
});
const worktree = (id: string) => ({
  ...task(id), isolation: "worktree", branchName: "swarm/" + id, baseBranch: "main",
});
const claim = (taskId: string, expectedVersion = 1) => ({
  action: "claim", operationId: "claim-" + taskId, taskId, expectedVersion,
});
const files = (taskId: string, operationId = "files", expectedVersion = 2) => ({
  action: "claim_files", operationId, taskId, attempt: 1, expectedVersion, paths: ["src/file.ts"],
});
const review = (taskId: string, expectedVersion = 4) => ({
  action: "send_back", operationId: "review", taskId, attempt: 1, expectedVersion, feedback: "Check edge cases",
});
const drop = (taskId: string, expectedVersion = 1) => ({
  action: "resolve", resolution: "drop_task", taskId, expectedVersion, operationId: "drop-" + taskId,
});

async function setup(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "v018-")));
  const snapshots = join(directory, "snapshots");
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(item => ({ ...item, provider: "codex", model: "main" })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, maxDepth: 2, concurrencyMode: "target", targetConcurrency: 12,
    }),
  };
  // This fixture exercises the v0.18 six-label protocol on an existing active window.
  delete settings.swarmMode.autoDispatch;
  delete settings.swarmMode.peerWake;
  const rows: Agent[] = [];
  function commander(id: string, workspaceId = "main") {
    const agent: Agent = {
      id, workspaceId, cwd: directory, status: "idle", provider: "codex", title: null, background: false,
      parentAgentId: null, metadata: {}, labels: {},
    };
    rows.push(agent);
    return agent;
  }
  const root = commander("root");
  const trees = new Map<string, string>();
  const host = { upstream: 0, released: 0, fresh: true, now: Date.now() };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    workspaces: { ref: (id: string) => ({ refresh: async () => ({
      id, workspaceDirectory: trees.has(id) ? join(directory, id) : directory,
      workspaceKind: trees.has(id) ? "worktree" : "directory", branch: trees.get(id),
      parentWorkspaceId: "main", projectId: "project", projectRootPath: directory,
    }) }) },
    agents: {
      ref: (id: string) => ({
        address: { serverId: "local" }, refresh: async () => ({ agent: rows.find(row => row.id === id) }),
      }),
      list: async (options?: { subscribe?: object }) => ({
        entries: rows.map(agent => ({
          agent: { model: "main", currentModeId: "default", updatedAt: new Date(host.now).toISOString(), ...agent },
        })), pageInfo: { nextCursor: null },
        ...(options?.subscribe && {
          subscriptionId: "owned-" + ++host.upstream,
          subscription: { subscribe: () => () => {}, release: async () => { host.released++; } },
        }),
      }),
    },
  } as unknown as HostPaseoApi;
  const store = new SwarmStore({ directory: snapshots, now: () => host.now });
  const getSettings = () => settings;
  const providers = [{
    provider: "codex", label: "Codex", enabled: true, status: "ready" as const, defaultModeId: null, modes: [],
    models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }], controls: [],
  }];
  const cache = {
    ensureFreshDetailed: async (_paseo: HostPaseoApi, _options?: { cwd?: string; timeoutMs?: number }) => ({ fresh: host.fresh, version: "catalog-1", providers }),
    getCachedProviders: () => providers,
  };
  const runtime = new SwarmRuntimeService({
    store, getSettings, homeDir: directory, isReady: () => true, now: () => host.now, catalogCache: cache,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], appendSystemPrompt: true, limited: false, reasons: [] }),
  });
  const boardTool = createSwarmBoardTool(runtime);
  const planTool = createSwarmPlanTool(runtime);
  const handlers = new Map<string, Handler>();
  const server = {
    handle(contract: Contract, handler: Handler) {
      handlers.set(contract.name, async (input, context) => {
        const result = await handler(contract.input.parse(input), context);
        return contract.output ? contract.output.parse(result) : result;
      });
    },
  } as unknown as Pick<PluginServerContext, "handle">;
  const services = registerTeamRpcs(server, { getSettings, waitReady: async () => {}, isReady: () => true },
    directory, cache as unknown as Parameters<typeof registerTeamRpcs>[3], undefined, undefined, undefined, undefined, undefined, runtime);
  const signal = new AbortController().signal;
  t.after(async () => {
    await services.dispose();
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  async function rpc(name: string, input: unknown, push: (event: unknown) => Promise<void> = async () => {}) {
    const handler = handlers.get("team." + name);
    assert.ok(handler, name);
    return handler(input, { paseo, signal, push });
  }
  function state(agent = root) {
    const current = store.getState("local", agent.id);
    assert.ok(current);
    return current;
  }
  function scope(agent = root) {
    const { runId, generation } = state(agent).board;
    return { workspaceId: agent.workspaceId!, rootCommanderId: agent.id, runId, generation };
  }
  async function call(tool: Tool, agent: Agent, input: unknown) {
    const response = await tool.execute(input, { agent, paseo, notifications, signal });
    assert.ok(response.text);
    const [summary, payload, ...rest] = response.text.split("\n\n");
    assert.deepEqual(rest, []);
    assert.doesNotMatch(summary, /[\r\n]/);
    assert.doesNotMatch(response.text, /createNonce|swarm-create-nonce|operationReceipts|planOperationDigests|consumedWorkspaceId/);
    assert.ok(!response.text.includes(directory));
    const json: Record<string, unknown> = JSON.parse(payload);
    assert.deepEqual(json, response.structuredContent);
    assert.equal(!response.isError, json.ok);
    return json;
  }
  async function board(agent: Agent, input: unknown, error?: string) {
    const result = await call(boardTool, agent, input);
    assert.equal(result.ok, !error, JSON.stringify(result));
    if (error) assert.equal(result.code, error);
    return result;
  }
  async function plan(agent: Agent, input: unknown) {
    const result = await call(planTool, agent, input);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result as Extract<SwarmPlanResult, { ok: true }>;
  }
  async function open(agent: Agent, spec: SwarmDispatch, id = "worker", parent = agent) {
    const workspaceId = spec.kind === "worktree" ? "tree-" + id : parent.workspaceId!;
    if (spec.kind === "worktree") {
      trees.set(workspaceId, spec.createWorkspaceParams.branchName);
      await mkdir(join(directory, workspaceId));
    }
    const member: Agent = {
      ...agent, id, parentAgentId: parent.id, workspaceId, status: "running", labels: spec.createAgentParams.labels,
      cwd: spec.kind === "worktree" ? join(directory, workspaceId) : parent.cwd,
    };
    const result = await runtime.authorizeOpenBefore(paseo, {
      ...member, agentId: id, purpose: "interactive", reason: "create", workspaceId, provider: "codex",
    }, { root: agent, parent, maxDepth: 2 });
    assert.equal(result.authorized, true, id);
    rows.push(member);
    return member;
  }
  async function worker(agent: Agent, id: string, spec = task(id)) {
    const { dispatches } = await plan(agent, { operationId: "plan-" + id, tasks: [spec] });
    const member = await open(agent, dispatches[0], "owner-" + id);
    await board(member, claim(id));
    return member;
  }
  async function finish(member: Agent, taskId: string, expectedVersion = 2) {
    const common = { action: "update", taskId };
    await board(member, { ...common, status: "in_progress", expectedVersion, operationId: "start-" + taskId });
    await board(member, { ...common, status: "done", evidence: "Passed", expectedVersion: expectedVersion + 1, operationId: "finish-" + taskId });
  }
  return { root, commander, runtime, store, planTool, boardTool, call, board, plan, worker, finish, state, scope,
    open, paseo, rpc, services, host, snapshots, settings, rows, trees, directory, cache };
}

test("A01–A03 cold legacy reads, same-revision paging and published binding compensation", async t => {
  const { root, snapshots, plan, store, state, open, rpc, scope, board } = await setup(t);
  const first = await plan(root, { operationId: "plan", tasks: [task("a")] });
  const before = state();
  const query = { ...scope(), afterSeq: 0, limit: 1 };
  const page = contracts.swarmEventsOutputSchema.parse(await rpc("swarm_events", query));
  assert.equal(page.events.length, 1);
  assert.equal(page.hasMore, true);
  const tail = contracts.swarmEventsOutputSchema.parse(await rpc("swarm_events", { ...query, afterSeq: page.nextAfterSeq }));
  assert.equal(tail.events[0].revision, page.events[0].revision);
  assert.equal(tail.events[0].seq, page.events[0].seq + 1);
  assert.deepEqual([page.events[0].kind, tail.events[0].kind], ["task_created", "reserved"]);
  await open(root, first.dispatches[0]);
  const bound = state();
  assert.equal(bound.journal?.events.at(-1)?.kind, "bound");
  assert.ok((await store.restoreState(bound, before)).ok);
  assert.equal(state().journal?.events.at(-1)?.kind, "binding_reverted");
  assert.equal(state().journal?.seq, bound.journal!.seq + 1);
  assert.deepEqual(state().reservations, before.reservations);
  const observed = await board(root, { action: "events", afterSeq: 0 });
  assert.equal(observed.eventSeq, state().journal?.seq);
  assert.partialDeepStrictEqual(await rpc("swarm_events", { ...query, generation: query.generation + 1 }),
    { ok: false, events: [], needsResync: true });
  const file = join(snapshots, (await readdir(snapshots))[0]);
  const { journal, ...legacy } = JSON.parse(await readFile(file, "utf8"));
  const bytes = JSON.stringify(legacy, null, 2);
  await writeFile(file, bytes);
  const cold = new SwarmStore({ directory: snapshots });
  const loaded = await cold.ensureLoaded("local", root.id);
  assert.ok(loaded && !loaded.corrupted && !loaded.journal);
  assert.equal(await readFile(file, "utf8"), bytes);
  await cold.dispose();
});

test("nonce-cleanup survives planning, claiming, persistence and filtered event pages", async t => {
  const { root, worker, board, state } = await setup(t);
  const taskId = "nonce-cleanup";
  const member = await worker(root, taskId);
  await board(member, files(taskId));
  const result = await board(root, { action: "events", taskId });
  assert.ok(Array.isArray(result.events) && result.events.some(event => event.kind === "task_created"));
  assert.equal(state().board.tasks[0].taskId, taskId);
});

test("A04–A05 failed claim persistence leaves the index intact and a near-full Root evicts journal entries first", async t => {
  const { root, state, store, snapshots, worker, board, commander } = await setup(t);
  const a = await worker(root, "a");
  const second = commander("second");
  const b = await worker(second, "b");
  const before = state();
  const fault = t.mock.method(store, "saveState", async () => ({ ok: false, code: "WRITE_FAILED" }));
  await board(a, files("a"), "WRITE_FAILED");
  assert.equal(state(), before);
  fault.mock.restore();
  await board(b, files("b"));
  const failedLog = t.mock.method(store, "saveState", async () => ({ ok: false, code: "WRITE_FAILED" }));
  const denied = await board(a, files("a"), "FILE_CLAIM_CONFLICT");
  assert.match(String(denied.hint), /日志/);
  assert.equal(state(), before);
  failedLog.mock.restore();
  assert.deepEqual(await board(a, files("a"), "FILE_CLAIM_CONFLICT"), denied);
  assert.equal(state(), before);
  await board(a, files("a", "fresh"), "FILE_CLAIM_CONFLICT");
  const { reconciled, corrupted, journal, ...data } = state();
  assert.ok(journal?.events.length);
  const budget = MAX_SWARM_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify({ ...data, journal: { ...journal, events: [] } }));
  const filler = data.configGeneration + "x".repeat(budget - 24);
  const full = await store.getOrCreateRun("local", "near-full", filler);
  assert.ok(full.ok);
  const ticket = { ...data.reservations[0], rootCommanderId: "near-full", runId: full.state.board.runId };
  const { reconciled: ready, corrupted: invalid, ...candidate } = full.state;
  const spare = MAX_SWARM_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify({ ...candidate, reservations: [ticket] }));
  assert.ok(spare > 0);
  ticket.workspaceId += "a".repeat(spare);
  const saved = await store.saveState(full.state, { reservations: [ticket] });
  assert.ok(saved.ok);
  assert.deepEqual(saved.state.journal, { events: [], seq: 1, evictedThroughSeq: 1 });
  assert.ok((await readdir(snapshots)).length >= 3);
});

test("pruning a draining snapshot retires its hot static claims before the next plan", async t => {
  const { runtime, root, commander, plan, call, planTool, state, store, host } = await setup(t);
  const peer = commander("peer", "alias");
  const input = { operationId: "write", tasks: [{ ...task("hold"), writePaths: ["src/active"] }] };
  await plan(root, input);
  assert.ok((await store.saveState(state(), { reservations: [] })).ok);
  assert.ok((await store.markDraining("local", root.id)).ok);
  assert.equal((await call(planTool, peer, input)).code, "FILE_CLAIM_CONFLICT");
  assert.equal(await runtime.pruneExpired(host.now + 86_400_001), 1);
  assert.equal(store.getState("local", root.id), null);
  await plan(peer, input);
});

test("cold v0.17 overlapping static claims allow authorized cleanup while each remaining holder fences new writes", async t => {
  const { root, commander, plan, worker, board, runtime, snapshots, settings, cache, directory, paseo, host } = await setup(t);
  const other = commander("other", "alias");
  const peer = commander("peer");
  const input = (taskId: string, path: string) => ({
    operationId: "write-" + taskId, tasks: [{ ...task(taskId), writePaths: [path] }],
  });
  await plan(root, input("a", "src/first"));
  await plan(other, input("b", "src/second"));
  const completed = commander("done-root");
  const failed = commander("failed-root");
  const doneMember = await worker(completed, "done", input("done", "src/third").tasks[0]);
  const failedMember = await worker(failed, "failed", input("failed", "src/fourth").tasks[0]);
  for (const [member, taskId] of [[doneMember, "done"], [failedMember, "failed"]] as const) {
    await board(member, { action: "update", taskId, status: "in_progress", operationId: "start", expectedVersion: 2 });
  }
  await runtime.dispose();
  for (const name of await readdir(snapshots)) {
    const file = join(snapshots, name);
    const snapshot = JSON.parse(await readFile(file, "utf8"));
    delete snapshot.journal;
    delete snapshot.board.briefMode;
    delete snapshot.board.tasks[0].claimScopes;
    delete snapshot.board.tasks[0].claimedAtMs;
    snapshot.board.tasks[0].writePaths = ["src/shared"];
    await writeFile(file, JSON.stringify(snapshot));
  }
  const cold = new SwarmRuntimeService({
    directory: snapshots, getSettings: () => settings, isReady: () => true,
    homeDir: directory, catalogCache: cache, now: () => host.now,
  });
  try {
    const attempt = () => cold.planDispatch(paseo, peer, input("c", "src/shared"));
    const fenced = async () => assert.partialDeepStrictEqual(await attempt(), { ok: false, code: "FILE_CLAIM_CONFLICT" });
    await fenced();
    assert.partialDeepStrictEqual(await cold.executeBoardAction(paseo, root, drop("a")), { ok: true, dropped: true });
    await fenced();
    for (const [member, status] of [[doneMember, "done"], [failedMember, "failed"]] as const) {
      assert.partialDeepStrictEqual(await cold.executeBoardAction(paseo, member, {
        action: "update", taskId: status, status, expectedVersion: 3, operationId: "settle",
        evidence: "Tested", ...(status === "failed" && { blocker: "Blocked" }),
      }), { ok: true });
      await fenced();
    }
    assert.partialDeepStrictEqual(await cold.executeBoardAction(paseo, other, {
      action: "complete_run", expectedVersion: 1, operationId: "end",
    }), { ok: true });
    assert.equal((await attempt()).ok, true);
  } finally {
    await cold.dispose();
  }
});

test("A06–A09 one winner for 100 concurrent claims, alias-safe replay, atomic batches, idle protection and worktree isolation", async t => {
  const { root, commander, worker, state, call, boardTool, board, runtime, planTool, open, plan } = await setup(t);
  const alias = commander("private-commander", "alias");
  const members = [await worker(root, "a"), await worker(alias, "b")];
  const roots = [root, alias];
  const requests = Array.from({ length: 100 }, (_, i) => call(boardTool, members[i % 2], files(i % 2 ? "b" : "a", "op-" + i)));
  const receipts = await Promise.all(requests);
  assert.equal(receipts.filter(item => item.ok).length, 1);
  const winner = state().board.fileClaims?.length ? 0 : 1;
  const loser = 1 - winner;
  const [a, b] = [winner ? "b" : "a", loser ? "b" : "a"];
  const owner = members[winner];
  const waiting = members[loser];
  assert.equal(state(roots[winner]).board.fileClaims?.length, 1);
  owner.status = "idle";
  await board(owner, { action: "read" });
  assert.ok(runtime.getProtectedAgentIdsForRoot("local", roots[winner].id).has(owner.id));
  const batch = { ...files(b, "retry-batch"), paths: ["src/free.ts", "src/file.ts"] };
  const failed = contracts.ClaimFilesConflictOutputSchema.parse(await board(waiting, batch, "FILE_CLAIM_CONFLICT"));
  assert.deepEqual(Object.keys(failed.conflicts[0]).sort(), ["roleId", "rootRef", "taskId"]);
  assert.ok(!JSON.stringify(failed).includes(roots[winner].id + '"'));
  assert.ok(!state(roots[loser]).board.fileClaims?.length);
  const snapshot = state(roots[loser]);
  assert.equal(snapshot.journal?.events.at(-1)?.path, "src/file.ts");
  assert.deepEqual(await board(waiting, batch, "FILE_CLAIM_CONFLICT"), failed);
  assert.equal(state(roots[loser]), snapshot);
  await board(waiting, { ...batch, paths: ["src/different.ts"] }, "OPERATION_ID_CONFLICT");
  const treeRoot = commander("tree-root");
  const tree = await worker(treeRoot, "c", worktree("c"));
  contracts.ClaimFilesOutputSchema.parse(await board(tree, files("c")));
  const other = commander("other");
  const staged = await plan(other, { operationId: "worktree", tasks: [{ ...worktree("static"), writePaths: ["src/static.ts"] }] });
  const isolated = await open(other, staged.dispatches[0], "static-owner");
  const peer = commander("peer", isolated.workspaceId!);
  const conflict = await call(planTool, peer, { operationId: "static", tasks: [{ ...task("p"), writePaths: ["src/static.ts"] }] });
  assert.equal(conflict.code, "FILE_CLAIM_CONFLICT");
  const released = { ...files(a, "release", 3), action: "release_files" };
  contracts.ReleaseFilesOutputSchema.parse(await board(owner, released));
  assert.equal((await board(owner, released)).replayed, true);
  await board(waiting, batch, "FILE_CLAIM_CONFLICT");
  contracts.ClaimFilesOutputSchema.parse(await board(waiting, { ...batch, operationId: "retry-new" }));
});

test("send_back fences the old worktree and realpath aliases at SDK consume, native open and cold recovery", async t => {
  const { root, plan, worker, finish, state, board, runtime, paseo, trees, directory, snapshots, settings, rows, cache } = await setup(t);
  const prior = await worker(root, "a", worktree("a"));
  await finish(prior, "a");
  await board(root, review("a", 4));
  const [spec] = (await plan(root, { operationId: "retry", tasks: [worktree("a")] })).dispatches;
  const old = prior.workspaceId!;
  const alias = "alias-tree";
  const path = join(directory, alias);
  trees.set(alias, trees.get(old)!);
  await symlink(join(directory, old), path);
  const labels = spec.createAgentParams.labels;
  const sdk = (workspaceId: string) => runtime.authorizeCreateBefore(paseo, {
    config: { provider: "codex", cwd: join(directory, workspaceId) }, parentAgentId: root.id, workspaceId, metadata: labels,
  });
  for (const workspaceId of [old, alias]) {
    assert.equal((await sdk(workspaceId)).metadata?.[SWARM_METADATA_KEYS.createNonce], undefined);
    const opened = await runtime.authorizeOpenBefore(paseo, {
      agentId: "next", provider: "codex", parentAgentId: root.id, labels, metadata: {}, workspaceId, cwd: join(directory, workspaceId),
      purpose: "interactive", reason: "create",
    }, { root, parent: root, maxDepth: 2 });
    assert.equal(opened.authorized, false);
    assert.equal(state().reservations.at(-1)?.consumedAtMs, undefined);
  }
  await rm(path);
  await mkdir(path);
  const authorized = await sdk(alias);
  assert.ok(authorized.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  rows.push({ ...prior, id: "next", workspaceId: alias, cwd: path, labels, metadata: authorized.metadata! });
  await runtime.dispose();
  await rm(path, { recursive: true });
  await symlink(join(directory, old), path);
  const cold = new SwarmRuntimeService({
    directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
  });
  t.after(() => cold.dispose());
  await cold.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal((await cold.loadRun("local", root.id))?.reservations.at(-1)?.status, "reserved");
});

test("send_back rejects a fresh workspace with an old, nested, symlinked or foreign cwd at consume, open and cold recovery", async t => {
  const { root, plan, worker, finish, board, runtime, paseo, trees, directory, snapshots, settings, rows, cache } = await setup(t);
  const prior = await worker(root, "a", worktree("a"));
  await finish(prior, "a");
  await board(root, review("a"));
  const [spec] = (await plan(root, { operationId: "retry", tasks: [worktree("a")] })).dispatches;
  assert.equal(spec.kind, "worktree");
  const workspaceId = "replacement";
  const target = join(directory, workspaceId);
  const child = join(target, "src");
  const nested = join(prior.cwd!, "src");
  const alias = join(target, "alias");
  trees.set(workspaceId, spec.createWorkspaceParams.branchName);
  await mkdir(child, { recursive: true });
  await mkdir(nested);
  await symlink(nested, alias);
  const labels = spec.createAgentParams.labels;
  const create = (cwd: string) => runtime.authorizeCreateBefore(paseo, {
    config: { provider: "codex", cwd }, workspaceId, metadata: labels,
  });
  const invalid = [prior.cwd!, nested, alias, directory];
  for (const cwd of invalid) {
    const opened = await runtime.authorizeOpenBefore(paseo, {
      agentId: "next", provider: "codex", parentAgentId: root.id, labels, metadata: {}, workspaceId, cwd,
      purpose: "interactive", reason: "create",
    }, { root, parent: root, maxDepth: 2 });
    assert.equal(opened.authorized, false, cwd);
    assert.equal((await create(cwd)).metadata?.[SWARM_METADATA_KEYS.createNonce], undefined, cwd);
  }
  const authorized = await create(child);
  assert.ok(authorized.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  const row = { ...prior, id: "next", workspaceId, labels, metadata: authorized.metadata!, cwd: child };
  rows.push(row);
  await runtime.dispose();
  const cold = new SwarmRuntimeService({
    directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
  });
  t.after(() => cold.dispose());
  for (const cwd of invalid) {
    row.cwd = cwd;
    await cold.getWorkspaceBoardSummary(paseo, root.id);
    assert.equal((await cold.loadRun("local", root.id))?.reservations.at(-1)?.status, "reserved", cwd);
  }
  row.cwd = child;
  await cold.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal((await cold.loadRun("local", root.id))?.reservations.at(-1)?.boundAgentId, "next");
});

test("a previously bound native agent cannot claim from a worktree retargeted to a protected checkout on restart", async t => {
  const { root, plan, worker, open, finish, board, runtime, paseo, directory, snapshots, settings, cache, host } = await setup(t);
  const first = await worker(root, "a", worktree("a"));
  await finish(first, "a");
  await board(root, review("a"));
  const [spec] = (await plan(root, { operationId: "retry", tasks: [worktree("a")] })).dispatches;
  const next = await open(root, spec, "next");
  await runtime.dispose();
  const checkout = join(directory, next.workspaceId!);
  await rm(checkout, { recursive: true });
  await symlink(join(directory, first.workspaceId!), checkout);
  const cold = new SwarmRuntimeService({
    now: () => host.now,
    directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
  });
  t.after(() => cold.dispose());
  assert.partialDeepStrictEqual(await cold.executeBoardAction(paseo, next, claim("a", 6)),
    { ok: false, code: "FORBIDDEN_ROLE" });
  assert.equal((await cold.loadRun("local", root.id))?.board.tasks[0].ownerAgentId, null);
  // Failed workspace verification denies authority but the directory still proves liveness.
  host.now = spec.expiresAtMs;
  await cold.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal((await cold.loadRun("local", root.id))?.reservations.at(-1)?.status, "bound");
});

test("A10–A13 terminal release, send-back replay, stale attempt exclusion and protected worktree redispatch", async t => {
  const { root, plan, open, finish, state, board, runtime, scope, rpc, paseo } = await setup(t);
  const input = { operationId: "plan", brief: "Ship safely", tasks: [worktree("a")] };
  const first = await plan(root, input);
  assert.equal((await plan(root, input)).replayed, true);
  const owner = await open(root, first.dispatches[0]);
  await board(owner, claim("a"));
  const hold = await board(owner, files("a"));
  assert.equal((await board(owner, files("a"))).replayed, true);
  assert.equal(state().journal?.seq, hold.eventSeq);
  await finish(owner, "a", 3);
  assert.equal(state().board.fileClaims?.length, 0);
  const returned = contracts.SendBackOutputSchema.parse(await board(root, review("a", 5)));
  assert.equal(returned.attempt, 2);
  assert.equal(returned.returnedBy, owner.id);
  assert.equal(state().reservations[0].status, "released");
  assert.equal((await board(root, review("a", 5))).replayed, true);
  assert.equal(state().journal?.seq, returned.eventSeq);
  assert.ok(runtime.getProtectedAgentIdsForRoot("local", root.id).has(owner.id));
  await board(root, { action: "complete_run", expectedVersion: returned.revision, operationId: "end" }, "INVALID_TRANSITION");
  const replan = { operationId: "next", tasks: [task("a")] };
  const replacement = (await plan(root, replan)).dispatches[0];
  assert.match(replacement.createAgentParams.initialPrompt, /Check edge cases/);
  assert.match(replacement.createAgentParams.initialPrompt, /Ship safely/);
  assert.equal(state().board.tasks[0].attempt, 2);
  assert.equal(state().reservations.at(-1)?.taskAttempt, 2);
  const forged = await runtime.authorizeOpenBefore(paseo, {
    agentId: owner.id, parentAgentId: root.id, provider: "codex", workspaceId: "main",
    labels: replacement.createAgentParams.labels, metadata: {}, purpose: "interactive", reason: "create",
  }, { root, parent: root, maxDepth: 2 });
  assert.equal(forged.authorized, false);
  await board(owner, { ...files("a"), operationId: "late" }, "FORBIDDEN_ROLE");
  const next = await open(root, replacement, "next");
  await board(next, claim("a", 7));
  const stale = await board(next, files("a", "old", 8), "VERSION_CONFLICT");
  assert.match(String(stale.hint), /expectedVersion/);
  const changes = contracts.swarmChangesOutputSchema.parse(await rpc("swarm_changes", { ...scope(), afterSeq: 0 }));
  assert.equal(changes.tasks[0].reviewSummary?.feedback, review("a").feedback);
  assert.equal(changes.tasks[0].attempt, 2);
  await board(root, { action: "resolve", resolution: "settle_returned_worktree", operationId: "settle",
    expectedVersion: state().board.revision, taskId: "a", attempt: 1 });
  assert.equal(state().board.returnedWorktrees?.length, 0);
  next.status = "error";
  await board(root, drop("a", 8));
  assert.equal(state().reservations.at(-1)?.status, "released");
});

test("drop_task rejects absence evidence collected before a concurrent native binding", async t => {
  const { root, board, plan, open, paseo, state } = await setup(t);
  const [dispatch] = (await plan(root, { operationId: "plan", tasks: [task("native")] })).dispatches;
  const list = paseo.agents.list.bind(paseo.agents);
  const scan = t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
    const stale = await list(...args);
    scan.mock.restore();
    await open(root, dispatch);
    return stale;
  });
  await board(root, drop("native"), "VERSION_CONFLICT");
  assert.equal(state().reservations[0].status, "bound");
  await board(root, drop("native"), "INVALID_TRANSITION");
});

test("drop_task and batch expiry protect a pending open through registration and a fresh exit scan", async t => {
  const { root, board, plan, open, runtime, paseo, rows, state, host, snapshots } = await setup(t);
  const [native] = (await plan(root, { operationId: "plan", tasks: [task("native"), task("sibling")] })).dispatches;
  host.now = native.expiresAtMs - 1;
  const member = await open(root, native);
  rows.pop(); // agent.open.before completed, registerSession has not run.
  await board(root, drop("native"), "INVALID_TRANSITION");
  host.now += 2;
  const summary = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(summary?.authoritativeCapacity.totalReserved, 1);
  assert.equal(state().board.tasks[0].status, "pending");
  assert.deepEqual(state().reservations.map(item => item.status), ["bound", "expired"]);
  assert.equal(state().reservations[0].expiresAtMs, native.expiresAtMs);
  const disk = new SwarmStore({ directory: snapshots, now: () => host.now });
  assert.deepEqual((await disk.ensureLoaded("local", root.id))?.reservations, state().reservations);
  await disk.dispose();
  await board(root, drop("native"), "INVALID_TRANSITION");
  rows.push(member);
  await runtime.onAgentCreated(paseo, member);
  await board(root, drop("native"), "INVALID_TRANSITION");
  rows.pop();
  await board(root, drop("native"));
  assert.equal(state().reservations[0].status, "released");
});

test("a scan begun before create.after cannot certify exit even when it finishes after registration", async t => {
  const { root, board, plan, open, runtime, paseo, rows, state } = await setup(t);
  const [spec] = (await plan(root, { operationId: "plan", tasks: [task("native")] })).dispatches;
  const member = await open(root, spec);
  rows.pop();
  const list = paseo.agents.list.bind(paseo.agents);
  const scan = t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
    const stale = await list(...args);
    scan.mock.restore();
    await runtime.onAgentCreated(paseo, member);
    return stale;
  });
  await board(root, drop("native"), "INVALID_TRANSITION");
  assert.equal(state().reservations[0].status, "bound");
  await board(root, drop("native"));
});

test("an unregistered binding can be settled after the startup grace or explicit termination", async t => {
  const { root, board, plan, open, runtime, paseo, rows, state, host } = await setup(t);
  const { dispatches } = await plan(root, { operationId: "plan", tasks: [task("timeout"), task("terminated")] });
  await open(root, dispatches[0], "timeout");
  rows.pop();
  const ended = await open(root, dispatches[1], "ended");
  rows.pop();
  await runtime.onAgentEnded(paseo, ended, true);
  assert.equal(state().reservations[1].releaseReason, "ended");
  await board(root, drop("terminated"));
  host.now += 29_999;
  await board(root, drop("timeout"), "INVALID_TRANSITION");
  host.now++;
  await board(root, drop("timeout"));
});

test("drop_task preserves online unclaimed and consumed attempts until host exit or recovery expiry", async t => {
  const { root, board, plan, open, runtime, paseo, rows, state, host } = await setup(t);
  const [native, sdk] = (await plan(root, { operationId: "plan", tasks: [task("native"), task("sdk")] })).dispatches;
  const member = await open(root, native);
  await board(root, drop("native"), "INVALID_TRANSITION");
  assert.equal(state().reservations[0].status, "bound");
  rows.splice(rows.indexOf(member), 1);
  await board(root, drop("native"));
  assert.ok((await board(root, drop("native"))).replayed);
  host.now = sdk.expiresAtMs - 1;
  const request = await runtime.authorizeCreateBefore(paseo, {
    config: { provider: "codex", cwd: root.cwd! }, parentAgentId: root.id, workspaceId: root.workspaceId,
    metadata: sdk.createAgentParams.labels,
  });
  assert.ok(state().reservations[1].consumedAtMs);
  host.now += 2;
  await board(root, drop("sdk"), "INVALID_TRANSITION");
  const agent = { ...member, id: "sdk", metadata: request.metadata!, labels: sdk.createAgentParams.labels };
  rows.push(agent);
  host.now += 15_000;
  await board(root, drop("sdk"), "INVALID_TRANSITION");
  agent.status = "closed";
  await board(root, drop("sdk"));
  assert.equal(state().reservations[1].status, "released");
});

test("A14 started dependents prevent send-back, and drop_task retires orphaned and pending work", async t => {
  const { root, plan, open, finish, state, board } = await setup(t);
  const { dispatches } = await plan(root, {
    operationId: "plan", tasks: [task("a"), { ...task("b"), dependsOn: ["a"] }, task("c")],
  });
  const owner = await open(root, dispatches[0]);
  await board(owner, claim("a"));
  await finish(owner, "a");
  const next = await open(root, dispatches[1], "dependent");
  await board(next, claim("b"));
  await board(next, files("b"));
  await board(root, review("a"), "DEPENDENT_ALREADY_STARTED");
  await board(root, drop("b", 3), "INVALID_TRANSITION");
  next.status = "error";
  await board(root, drop("b", 3));
  await board(root, drop("c"));
  assert.equal(state().board.fileClaims?.length, 0);
  assert.ok(state().board.tasks.slice(1).every(task => task.dropped));
  assert.ok(state().reservations.slice(1).every(ticket => ticket.status === "released"));
});

function childOpen(parentId: string) {
  return {
    agentId: "grandchild", purpose: "interactive", reason: "create", provider: "codex",
    workspaceId: "main", labels: { "paseo.parent-agent-id": parentId }, metadata: {},
  } as const;
}

function failParentRefresh(t: TestContext, paseo: HostPaseoApi, missingAddress?: string) {
  const refresh = t.mock.fn(async () => { throw new Error("refresh offline"); });
  const ref = paseo.agents.ref;
  t.mock.method(paseo.agents, "ref", (id: string) => id === missingAddress ? { address: {} } : { ...ref(id), refresh });
  return refresh;
}

test("Brief ancestry follows unmarked intermediates and stops at an independent nested commander", async t => {
  const { root, commander, board, runtime, paseo } = await setup(t);
  await board(root, { action: "set_brief", brief: "Verify", briefApproval: "required", expectedVersion: 0, operationId: "b" });
  const intermediate = commander("unmarked");
  Object.assign(intermediate, { labels: { "paseo.parent-agent-id": root.id } });
  const nested = commander("nested");
  Object.assign(nested, { labels: { "paseo.parent-agent-id": root.id, [LABEL_KEYS.kind]: "commander" } });
  const unrelated = commander("other");
  const check = () => runtime.checkOpenBrief(paseo, childOpen(intermediate.id));
  await assert.rejects(check(), { message: "BRIEF_CONFIRMATION_REQUIRED" });
  await runtime.checkOpenBrief(paseo, childOpen(nested.id));
  await runtime.checkOpenBrief(paseo, childOpen(unrelated.id));
  failParentRefresh(t, paseo);
  await assert.rejects(check(), { message: "BRIEF_CONFIRMATION_REQUIRED" });
  await runtime.checkOpenBrief(paseo, childOpen(nested.id));
  await runtime.checkOpenBrief(paseo, childOpen(unrelated.id));
});

for (const quarantined of [false, true]) {
  test("Brief cold recovery fences only the affected ancestry for " + (quarantined ? "a quarantine" : "a corrupt snapshot"), async t => {
    const { root, board, commander, snapshots, settings, directory, cache, paseo } = await setup(t);
    await board(root, { action: "set_brief", brief: "Review", briefApproval: "required", expectedVersion: 0, operationId: "b" });
    const [name] = await readdir(snapshots);
    const path = join(snapshots, name);
    await writeFile(path, "{");
    if (quarantined) await rename(path, path + ".corrupt");

    const cold = new SwarmRuntimeService({
      directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
    });
    t.after(() => cold.dispose());
    const check = (id: string) => cold.checkOpenBrief(paseo, childOpen(id));
    const intermediate = commander("unmarked");
    intermediate.labels = { "paseo.parent-agent-id": root.id };
    const nested = commander("nested");
    nested.labels = { "paseo.parent-agent-id": root.id, [LABEL_KEYS.kind]: "commander" };
    const other = commander("unrelated");
    const unavailable = { message: "BRIEF_VERIFICATION_UNAVAILABLE" };
    await assert.rejects(check(root.id), unavailable);
    await assert.rejects(check(intermediate.id), unavailable);
    await check(nested.id);
    await check(other.id);
    await cold.checkOpenBrief(paseo, { ...childOpen(root.id), background: true });
    await cold.checkOpenBrief(paseo, { ...childOpen(root.id), reason: "resume" });
    failParentRefresh(t, paseo);
    await assert.rejects(check(intermediate.id), unavailable);
    await check(other.id);
    t.mock.method(paseo.agents, "list", async () => { throw new Error("list offline"); });
    await assert.rejects(check(other.id), unavailable);
    assert.deepEqual(await readdir(snapshots), [quarantined ? name + ".corrupt" : name]);
  });
}

for (const denied of [true, false]) {
  test("Brief subscription preload and stale first scan after reset with " + (denied ? "EACCES" : "successful cleanup"), async t => {
    const { root, commander, runtime, store, board, snapshots, settings, directory, cache, paseo } = await setup(t);
    const key = fileName("local", root.id);
    await mkdir(snapshots);
    await writeFile(join(snapshots, key), "{");
    assert.equal((await store.ensureLoaded("local", root.id))?.corrupted, true);
    let captured!: (names: string[]) => void;
    let resume!: () => void;
    const listing = new Promise<string[]>(resolve => { captured = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const readNames = fs.readdir;
    const scan = t.mock.method(fs, "readdir", async () => {
      const names = await readNames(snapshots);
      captured(names);
      await paused;
      return names;
    }, { times: 1 });
    const unlink = fs.unlink;
    const remove = t.mock.method(fs, "unlink", async (path: Parameters<typeof unlink>[0]) => {
      if (denied && path === join(snapshots, key + ".corrupt")) {
        throw Object.assign(new Error("quarantine cleanup denied"), { code: "EACCES" });
      }
      await unlink(path);
    });
    const probe = t.mock.method(fs, "lstat");
    syncBuiltinESMExports();
    const pending = store.readPendingBriefGateState();
    try {
      assert.deepEqual(await listing, [key + ".corrupt"]);
      await board(root, { action: "reset_corrupted", operationId: "restore", expectedVersion: 0 });
      assert.equal(store.hasCorruptBriefKey("local", root.id), denied);
      const probes = probe.mock.callCount();
      resume();
      await pending;
      // A successful reset invalidates the listing even before the quarantine probe.
      assert.equal(probe.mock.callCount() - probes, denied ? 1 : 0);
    } finally {
      resume();
      scan.mock.restore();
      remove.mock.restore();
      probe.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual((await readdir(snapshots)).sort(), denied ? [key, key + ".corrupt"] : [key]);
    for (let i = 0; i < 2; i++) {
      const open = runtime.checkOpenBrief(paseo, childOpen(root.id));
      if (denied) await assert.rejects(open, { message: "BRIEF_VERIFICATION_UNAVAILABLE" });
      else await open;
    }
    await runtime.dispose();

    const cold = new SwarmRuntimeService({
      directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
    });
    t.after(() => cold.dispose());
    const sync = await cold.subscriptionSync(paseo, "local", root.workspaceId!, root.id, cold.signal);
    assert.equal(sync.kind, "event");
    assert.equal(cold.getRootRunSnapshot("local", root.id)?.corrupted, false);
    const check = () => cold.checkOpenBrief(paseo, childOpen(root.id));
    const verify = () => denied ? assert.rejects(check(), { message: "BRIEF_VERIFICATION_UNAVAILABLE" }) : check();
    await verify();
    await cold.checkOpenBrief(paseo, childOpen(commander("unrelated").id));
    const refresh = failParentRefresh(t, paseo);
    const list = t.mock.method(paseo.agents, "list", async () => { throw new Error("list offline"); });
    await verify();
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(list.mock.callCount(), 0);
  });
}

test("Brief gate rechecks quarantine under the Root lock after the ancestry index was built", async t => {
  const { root, board, snapshots, settings, directory, cache, paseo } = await setup(t);
  await board(root, { action: "set_brief", brief: "Verify", briefApproval: "required", expectedVersion: 0, operationId: "b" });
  const store = new SwarmStore({ directory: snapshots });
  const cold = new SwarmRuntimeService({
    store, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
  });
  t.after(() => cold.dispose());
  const gate = await store.readPendingBriefGateState();
  assert.equal(gate.roots.length, 1);
  assert.equal(gate.corruptKeys.size, 0);
  await writeFile(join(snapshots, fileName("local", root.id) + ".corrupt"), "{");
  await assert.rejects(cold.checkOpenBrief(paseo, childOpen(root.id)), { message: "BRIEF_VERIFICATION_UNAVAILABLE" });
  assert.equal(cold.getRootRunSnapshot("local", root.id)?.corrupted, false);
});

test("Brief verification blocks hot and persisted bound members without host reads during an outage", async t => {
  const { root, worker, state, store, runtime, snapshots, settings, directory, cache, paseo } = await setup(t);
  const member = await worker(root, "existing");
  const current = state();
  assert.equal(current.reservations[0].boundAgentId, member.id);
  assert.ok((await store.saveState(current, { board: { ...current.board, briefMode: "required" } })).ok);
  const cold = new SwarmRuntimeService({
    directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
  });
  t.after(() => cold.dispose());
  const refresh = failParentRefresh(t, paseo);
  const list = t.mock.method(paseo.agents, "list", async () => { throw new Error("list offline"); });
  for (const service of [runtime, cold]) {
    for (const id of [root.id, member.id]) {
      await assert.rejects(service.checkOpenBrief(paseo, childOpen(id)), { message: "BRIEF_CONFIRMATION_REQUIRED" });
    }
  }
  assert.equal(refresh.mock.callCount(), 0);
  assert.equal(list.mock.callCount(), 0);
});

test("Brief verification retries unknown ancestry only while a pending Root exists", async t => {
  const { root, board, runtime, paseo, scope, rpc, commander } = await setup(t);
  const open = childOpen("unverified");
  const refresh = failParentRefresh(t, paseo);
  const list = t.mock.method(paseo.agents, "list", async () => { throw new Error("list offline"); });
  await runtime.checkOpenBrief(paseo, open);
  await runtime.checkOpenBrief(paseo, open);
  assert.equal(refresh.mock.callCount(), 0);
  assert.equal(list.mock.callCount(), 0);
  t.mock.restoreAll();
  const known = commander("known");
  Object.assign(known, { parentAgentId: root.id, metadata: { [METADATA_KEYS.roleId]: "backend" } });
  const pending = await board(root, { action: "set_brief", brief: "Review", briefApproval: "required",
    expectedVersion: 0, operationId: "pending" });
  failParentRefresh(t, paseo, "missing-address");
  t.mock.method(paseo.agents, "list", async () => { throw new Error("list offline"); });
  await assert.rejects(runtime.checkOpenBrief(paseo, childOpen(known.id)), { message: "BRIEF_CONFIRMATION_REQUIRED" });
  await assert.rejects(runtime.checkOpenBrief(paseo, open), /BRIEF_VERIFICATION_UNAVAILABLE/);
  await assert.rejects(runtime.checkOpenBrief(paseo, childOpen("missing-address")), /BRIEF_VERIFICATION_UNAVAILABLE/);
  await runtime.checkOpenBrief(paseo, { ...open, background: true });
  await runtime.checkOpenBrief(paseo, { ...open, reason: "resume" });
  await runtime.checkOpenBrief(paseo, { ...open, labels: { ...open.labels, [LABEL_KEYS.kind]: "commander" } });
  t.mock.restoreAll();
  assert.partialDeepStrictEqual(await rpc("swarm_brief_decide", {
    ...scope(), operationId: "confirm", decision: "confirm", expectedVersion: pending.revision, briefVersion: 1,
  }), { ok: true });
  const after = failParentRefresh(t, paseo);
  const afterList = t.mock.method(paseo.agents, "list", async () => { throw new Error("list offline"); });
  await runtime.checkOpenBrief(paseo, open);
  assert.equal(after.mock.callCount(), 0);
  assert.equal(afterList.mock.callCount(), 0);
});

test("SDK 0.22.3 unmarked interactive creation checks the trusted parent on open, cold restart and cancellation", async t => {
  const { root, planTool, call, board, runtime, paseo, scope, rpc, settings, snapshots, directory, cache, commander } = await setup(t);
  const child = { workspaceId: root.workspaceId, config: { provider: "codex", cwd: directory }, env: {}, metadata: {} };
  const open = { agentId: "new", purpose: "interactive", reason: "create", provider: "codex", cwd: directory,
    workspaceId: root.workspaceId, labels: { "paseo.parent-agent-id": root.id }, metadata: {} } as const;
  assert.equal(await runtime.authorizeCreateBefore(paseo, child), child);
  const input = { operationId: "require", tasks: [task("a")], briefApproval: "required" };
  assert.equal((await call(planTool, root, input)).code, "BRIEF_CONFIRMATION_REQUIRED");
  assert.equal(await runtime.authorizeCreateBefore(paseo, child), child);
  const blocked = (service: SwarmRuntimeService) => assert.rejects(service.checkOpenBrief(paseo, open),
    { message: "BRIEF_CONFIRMATION_REQUIRED" });
  await blocked(runtime);
  await assert.rejects(runtime.authorizeCreateBefore(paseo, { ...child, metadata: open.labels }),
    { message: "BRIEF_CONFIRMATION_REQUIRED" });
  const unrelated = { ...open, labels: { "paseo.parent-agent-id": commander("ordinary").id } };
  await runtime.checkOpenBrief(paseo, unrelated);
  const cold = new SwarmRuntimeService({
    directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
  });
  await blocked(cold);
  const lead = commander("delegating-member");
  Object.assign(lead, { parentAgentId: root.id, metadata: { [METADATA_KEYS.roleId]: "backend" } });
  const list = t.mock.method(paseo.agents, "list", async () => { throw new Error("directory unavailable"); });
  await assert.rejects(cold.checkOpenBrief(paseo, { ...open, labels: { "paseo.parent-agent-id": lead.id } }),
    { message: "BRIEF_CONFIRMATION_REQUIRED" });
  assert.equal(list.mock.callCount(), 0);
  list.mock.restore();
  await cold.dispose();
  const pending = await board(root, { action: "set_brief", brief: "Review", expectedVersion: 0, operationId: "brief" });
  assert.partialDeepStrictEqual(pending.brief, { status: "pending" });
  await blocked(runtime);
  assert.partialDeepStrictEqual(await rpc("swarm_brief_decide", {
    ...scope(), operationId: "cancel", decision: "cancel", expectedVersion: pending.revision, briefVersion: 1,
  }), { ok: true });
  await blocked(runtime);
  const invalid = join(snapshots, "0".repeat(32) + ".json");
  await writeFile(invalid, "corrupt");
  const restart = new SwarmRuntimeService({
    directory: snapshots, getSettings: () => settings, homeDir: directory, isReady: () => true, catalogCache: cache,
  });
  t.after(() => restart.dispose());
  await blocked(restart);
  await assert.rejects(restart.checkOpenBrief(paseo, childOpen("unknown")), /BRIEF_VERIFICATION_UNAVAILABLE/);
  assert.equal(await readFile(invalid, "utf8"), "corrupt");
  assert.equal((await call(planTool, root, { operationId: "new", newRun: true, tasks: input.tasks })).code,
    "BRIEF_CONFIRMATION_REQUIRED");
});

test("A15 required Brief cannot be bypassed by newRun, approval is scoped and plan replay remains atomic", async t => {
  const { root, plan, call, board, state, scope, planTool, store, rpc, settings, runtime } = await setup(t);
  const input = { operationId: "plan", tasks: [task("a")], briefApproval: "required" };
  const gate = await call(planTool, root, { ...input, brief: "Ship safely", newRun: true });
  assert.equal(gate.code, "BRIEF_CONFIRMATION_REQUIRED");
  assert.match(String(gate.hint), /set_brief/);
  assert.equal(store.getState("local", root.id)?.board.briefMode, "required");
  assert.equal((await call(planTool, root, { operationId: "skip", tasks: input.tasks })).code, "BRIEF_CONFIRMATION_REQUIRED");
  const brief = { action: "set_brief", operationId: "brief", brief: "Ship safely",
    expectedVersion: 0, briefApproval: "required", briefWritePaths: ["src"] };
  const pending = await board(root, brief);
  assert.equal((await board(root, brief)).replayed, true);
  assert.partialDeepStrictEqual(pending, { brief: { status: "pending", version: 1 } });
  for (const extra of [{}, { newRun: true }, { briefApproval: "auto", newRun: true }]) {
    assert.equal((await call(planTool, root, { ...input, ...extra })).code, "BRIEF_CONFIRMATION_REQUIRED");
  }
  await board(root, { ...brief, operationId: "override", expectedVersion: 1, briefApproval: "auto" }, "BRIEF_CONFIRMATION_REQUIRED");
  const waiting = state();
  settings.swarmMode.enabled = false;
  assert.equal(await runtime.loadRun("local", root.id), waiting);
  await board(root, { action: "read" }, "SWARM_INACTIVE");
  settings.swarmMode.enabled = true;
  assert.equal((await call(planTool, root, { ...input, newRun: true })).code, "BRIEF_CONFIRMATION_REQUIRED");
  assert.equal(state(), waiting);
  const decision = { ...scope(), operationId: "approve", decision: "confirm", expectedVersion: pending.revision, briefVersion: 1 };
  assert.partialDeepStrictEqual(await rpc("swarm_brief_decide", { ...decision, workspaceId: "wrong" }), { ok: false });
  assert.equal(state().reservations.length, 0);
  assert.partialDeepStrictEqual(await rpc("swarm_brief_decide", decision), { ok: true, boardStatus: "active", brief: { status: "confirmed" } });
  assert.deepEqual(await rpc("swarm_brief_decide", decision), await rpc("swarm_brief_decide", decision));
  assert.equal((await call(planTool, root, { ...input, tasks: [{ ...task("a"), writePaths: ["out/file.ts"] }] })).code,
    "BRIEF_SCOPE_VIOLATION");
  const first = await plan(root, input);
  assert.equal(first.runId, pending.runId);
  assert.equal((await plan(root, input)).replayed, true);
  assert.equal(state().reservations.length, 1);
  await board(root, drop("a"));
  await board(root, { action: "complete_run", operationId: "end", expectedVersion: state().board.revision });
  const ended = state();
  const retry = await call(planTool, root, { ...input, operationId: "next" });
  assert.equal(retry.code, "BRIEF_CONFIRMATION_REQUIRED");
  assert.equal(state(), ended);
  const another = await board(root, { ...brief, operationId: "another" });
  const cancel = { ...scope(), operationId: "cancel", decision: "cancel", expectedVersion: another.revision, briefVersion: 1 };
  const cancelled = await rpc("swarm_brief_decide", cancel);
  assert.partialDeepStrictEqual(cancelled, { ok: true, boardStatus: "completed", brief: null });
  assert.deepEqual(await rpc("swarm_brief_decide", cancel), cancelled);
  assert.equal(state().board.status, "completed");
  assert.equal(state().reservations.length, 0);
});

test("MCP role matrix, filtered events and scoped RPC projections agree with strict contracts", async t => {
  const { root, plan, open, board, call, planTool, scope, rpc, runtime, state } = await setup(t);
  const updates: contracts.SwarmUpdatesEvent[] = [];
  t.after(runtime.subscribeUpdates({ workspaceId: "main" }, event => { updates.push(event); }));
  const initial = await plan(root, { operationId: "start", tasks: [{ ...task("one"), allowLeadSpawn: true }, task("two")] });
  const lead = await open(root, initial.dispatches[0], "lead");
  const worker = await open(root, initial.dispatches[1], "worker");
  await board(lead, claim("one"));
  await board(worker, claim("two"));
  const delegated = await plan(lead, { operationId: "delegate", tasks: [task("three"), task("four")] });
  const helper = await open(root, delegated.dispatches[0], "helper", lead);
  await board(helper, claim("three"));
  await board(helper, files("three"));
  for (const actor of [root, worker, lead]) await board(actor, files("three"), "FORBIDDEN_ROLE");
  for (const actor of [worker, lead, helper]) {
    await board(actor, drop("two", 2), "FORBIDDEN_ROLE");
    await board(actor, review("two", 2), "FORBIDDEN_ROLE");
    await board(actor, { action: "set_brief", brief: "Bad", expectedVersion: 1, operationId: "bad" }, "FORBIDDEN_ROLE");
  }
  assert.equal((await call(planTool, helper, { operationId: "overflow", tasks: [task("five")] })).code, "DEPTH_EXCEEDED");
  await board(lead, drop("four"));
  const denied = await board(root, { action: "update", taskId: "two", expectedVersion: 2, operationId: "force", status: "done", evidence: "forced" }, "FORBIDDEN_ROLE");
  assert.match(String(denied.hint), /resolve.*drop_task.*send_back.*complete_run/);
  const message = { action: "post", taskId: "two", messageKind: "contract", operationId: "api",
    contractKey: "api", contractValue: "Request shape", expectedVersion: 2 };
  await board(worker, message);
  await board(worker, { action: "update", taskId: "two", status: "in_progress", expectedVersion: 2, operationId: "start" });
  await board(worker, { action: "update", taskId: "two", status: "blocked", blocker: "Needs API",
    waitingOn: ["one", "api@1"], expectedVersion: 3, operationId: "wait" });
  const before = state();
  for (const [actor, expected] of [[lead, ["one", "three", "four"]], [helper, ["three"]], [worker, ["two"]]] as const) {
    const page = await board(actor, { action: "events", afterSeq: 0, kind: "task_created" });
    assert.deepEqual(z.array(z.object({ taskId: z.string() })).parse(page.events).map(event => event.taskId), expected);
  }
  assert.equal(state(), before);
  const query = { ...scope(), afterSeq: 0 };
  const changes = contracts.swarmChangesOutputSchema.parse(await rpc("swarm_changes", query));
  const detail = await rpc("swarm_board_detail", { workspaceId: "main", rootCommanderId: root.id });
  const workspace = await rpc("workspace_state", { workspaceId: "main", rootCommanderId: root.id });
  assert.ok(changes.ok);
  const common = { eventSeq: changes.eventSeq, evictedThroughSeq: 0, fileClaims: [{ taskId: "three", path: "src/file.ts" }],
    contracts: [{ contractKey: "api" }], brief: null };
  assert.partialDeepStrictEqual(changes, common);
  assert.partialDeepStrictEqual(detail, { ok: true, board: common });
  assert.partialDeepStrictEqual(workspace, { swarmBoard: common });
  assert.partialDeepStrictEqual(changes.tasks.find(item => item.taskId === "two"), {
    waitingRefs: [{ kind: "task", taskId: "one" }, { kind: "contract", contractKey: "api", version: 1 }],
    blockerSummary: "Needs API", attempt: 1, ownerWorkspaceId: "main", ownerNavigable: true, needsContractReview: false,
  });
  assert.equal(changes.tasks.find(item => item.taskId === "three")?.claimCount, 1);
  assert.ok(updates.some(event => event.changedTaskIds?.includes("three") && event.changedSections?.includes("claims")));
  assert.ok(updates.every(event => typeof event.eventSeq === "number" && typeof event.requiresFullRefresh === "boolean"));
});

test("event RPC rejects an outdated directory entry when the Root moved to a different workspace", async t => {
  const { root, plan, rpc, scope, paseo } = await setup(t);
  await plan(root, { operationId: "plan", tasks: [task("one")] });
  const ref = paseo.agents.ref.bind(paseo.agents);
  t.mock.method(paseo.agents, "ref", (id: string) => ({
    ...ref(id), refresh: async () => ({ agent: { ...root, workspaceId: "moved" } }),
  }));
  assert.partialDeepStrictEqual(await rpc("swarm_events", { ...scope(), afterSeq: 0 }), {
    ok: false, runId: null, events: [], needsResync: true,
  });
});

test("watchdog edges advance only the event cursor and re-arm after a verified recovery", async t => {
  const { root, worker, runtime, store, board, state, host } = await setup(t);
  const owner = await worker(root, "watch");
  const notices: string[] = [];
  t.after(store.subscribe(event => {
    notices.push(event.journalOnly ? event.reason : "business");
  }));
  const previous = state();
  const startingSeq = previous.journal!.seq;
  Object.assign(owner, { pendingPermissionsCount: 1 });
  await board(root, { action: "read" });
  const first = state();
  assert.equal(first.journal!.seq, startingSeq + 1);
  assert.partialDeepStrictEqual(first.journal!.events.at(-1), { kind: "watchdog_flagged", warningKind: "awaiting_permission" });
  host.now += 5000;
  await board(root, { action: "read" });
  assert.equal(state(), first);
  Object.assign(owner, { pendingPermissionsCount: 0 });
  await board(root, { action: "read" });
  assert.equal(state().journal?.watchdogSignature, undefined);
  assert.equal(state().journal?.seq, startingSeq + 1);
  Object.assign(owner, { pendingPermissionsCount: 2 });
  await board(root, { action: "read" });
  await runtime.flush();
  assert.equal(state().journal?.seq, startingSeq + 2);
  assert.deepEqual(state().board, previous.board);
  assert.deepEqual(state().reservations, previous.reservations);
  assert.deepEqual(notices, ["watchdog", "watchdog", "watchdog"]);
});

for (const scope of ["workspace", "root"]) {
  test("swarm_updates recovers the initial " + scope + " address before sync and live updates", async t => {
    const { root, plan, board, state, paseo, runtime, rpc } = await setup(t);
    await plan(root, { operationId: "plan", tasks: [task("one")] });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const subscribe = t.mock.method(runtime, "subscribeUpdates");
    if (scope === "root") {
      t.mock.method(paseo.agents, "ref", () => ({ address: { serverId: null } }), { times: 1 });
    } else {
      t.mock.method(paseo.hosts, "list", async () => { throw new Error("host offline"); }, { times: 1 });
    }
    const input = { workspaceId: "main", ...(scope === "root" && { rootCommanderId: root.id }) };
    const events: contracts.SwarmUpdatesEvent[] = [];
    const cleanup = await rpc("swarm_updates", input, async raw => {
      events.push(contracts.swarmUpdatesEventSchema.parse(raw));
    });
    assert.ok(typeof cleanup === "function");
    const flush = () => new Promise(resolve => setImmediate(resolve));
    await flush();
    t.mock.timers.tick(249);
    await flush();
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(events.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(subscribe.mock.callCount(), 1);
    assert.equal(events.length, 1);
    assert.partialDeepStrictEqual(events[0], {
      rootCommanderId: root.id, runId: state().board.runId, eventSeq: state().journal?.seq, reason: "sync", totalReserved: 1,
    });
    await board(root, drop("one"));
    await flush();
    assert.deepEqual(events.map(event => event.reason), ["sync", "board"]);
    assert.equal(events[1].eventSeq, state().journal?.seq);
    cleanup();
  });
}

for (const phase of ["workspace scan", "workspace discovery", "root discovery"]) {
  test("swarm_updates stops after an agents.list AbortError during " + phase, async t => {
    const { root, plan, paseo, rpc } = await setup(t);
    await plan(root, { operationId: "plan", tasks: [task("one")] });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const list = paseo.agents.list.bind(paseo.agents);
    let attempts = 0;
    t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
      // The workspace and child lists also request background agents at the top level.
      const discovery = args[0]?.filter?.includeBackground === true;
      if ((phase === "workspace scan" || discovery) && ++attempts === 1) {
        throw new DOMException("host cancelled", "AbortError");
      }
      return list(...args);
    });
    const input = { workspaceId: "main", ...(phase === "root discovery" && { rootCommanderId: root.id }) };
    const push = t.mock.fn(async () => {});
    const cleanup = await rpc("swarm_updates", input, push);
    assert.ok(typeof cleanup === "function");
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(10_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    assert.equal(push.mock.callCount(), 0);
    cleanup();
  });
}

test("swarm_updates retries a failed workspace list before syncing the active Root", async t => {
  const { root, plan, state, paseo, rpc } = await setup(t);
  await plan(root, { operationId: "plan", tasks: [task("one")] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const list = t.mock.method(paseo.agents, "list");
  list.mock.mockImplementationOnce(async () => { throw new Error("list offline"); });
  const events: contracts.SwarmUpdatesEvent[] = [];
  const cleanup = await rpc("swarm_updates", { workspaceId: "main" }, async raw => {
    events.push(contracts.swarmUpdatesEventSchema.parse(raw));
  });
  assert.ok(typeof cleanup === "function");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  t.mock.timers.tick(249);
  assert.equal(list.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);
  assert.partialDeepStrictEqual(events[0], {
    rootCommanderId: root.id, reason: "sync", runId: state().board.runId, eventSeq: state().journal?.seq, totalReserved: 1,
  });
  cleanup();
});

for (const scope of ["workspace", "root"]) {
  for (const failure of ["list", "refresh"]) {
    test("swarm_updates retries authoritative Root " + failure + " for a " + scope + " subscription", async t => {
      const { root, plan, state, paseo, rpc } = await setup(t);
      await plan(root, { operationId: "plan", tasks: [task("one")] });
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const list = paseo.agents.list.bind(paseo.agents);
      let discoveries = 0;
      let refreshes = 0;
      const ref = paseo.agents.ref.bind(paseo.agents);
      t.mock.method(paseo.agents, "ref", (id: string) => {
        const agent = ref(id);
        if (id !== root.id || failure !== "refresh" || discoveries !== 1) return agent;
        return { ...agent, refresh: async () => {
          refreshes++;
          throw new Error("Root lookup temporarily unavailable");
        } };
      });
      t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
        const options = args[0];
        if (options?.filter?.includeBackground === true && ++discoveries === 1) {
          if (failure === "list") throw new Error("directory offline");
          return { entries: [], pageInfo: { nextCursor: null } };
        }
        return list(...args);
      });
      const events: contracts.SwarmUpdatesEvent[] = [];
      const input = { workspaceId: "main", ...(scope === "root" && { rootCommanderId: root.id }) };
      const cleanup = await rpc("swarm_updates", input, async raw => {
        events.push(contracts.swarmUpdatesEventSchema.parse(raw));
      });
      assert.ok(typeof cleanup === "function");
      const flush = () => new Promise(resolve => setImmediate(resolve));
      await flush();
      assert.equal(discoveries, 1);
      assert.equal(refreshes, failure === "refresh" ? 1 : 0);
      t.mock.timers.tick(249);
      await flush();
      assert.equal(discoveries, 1);
      assert.deepEqual(events, []);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(discoveries, 2);
      t.mock.timers.tick(10_000);
      await flush();
      assert.equal(events.length, 1);
      assert.partialDeepStrictEqual(events[0], {
        reason: "sync", rootCommanderId: root.id, runId: state().board.runId, eventSeq: state().journal?.seq, totalReserved: 1,
      });
      cleanup();
    });
  }
}

for (const phase of ["chain", "commander", "lock"]) {
  for (const address of [null, "remote"]) {
    test("swarm_updates rechecks a " + (address ?? "missing") + " server ID at " + phase, async t => {
      const { root, plan, state, store, paseo, rpc } = await setup(t);
      await plan(root, { operationId: "plan", tasks: [task("one")] });
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const list = paseo.agents.list.bind(paseo.agents);
      const ref = paseo.agents.ref.bind(paseo.agents);
      const load = store.ensureLoaded.bind(store);
      let scans = 0;
      let changed = false;
      let hits = 0;
      t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
        if (args[0]?.filter?.includeBackground === true && ++scans === 1 && phase === "chain") {
          return { entries: [], pageInfo: { nextCursor: null } };
        }
        return list(...args);
      });
      t.mock.method(store, "ensureLoaded", async (...args: Parameters<typeof load>) => {
        const state = await load(...args);
        if (phase === "lock" && args[2]?.readOnly) changed = true;
        return state;
      });
      t.mock.method(paseo.agents, "ref", (id: string) => {
        const agent = ref(id);
        if (changed && !hits && id === root.id) {
          hits++;
          return { ...agent, address: { serverId: address } };
        }
        return { ...agent, refresh: async () => {
          const snapshot = await agent.refresh();
          if (phase !== "lock" && id === root.id) changed = true;
          return snapshot;
        } };
      });
      const events: contracts.SwarmUpdatesEvent[] = [];
      const cleanup = await rpc("swarm_updates", { workspaceId: "main", rootCommanderId: root.id }, async raw => {
        events.push(contracts.swarmUpdatesEventSchema.parse(raw));
      });
      assert.ok(typeof cleanup === "function");
      const flush = () => new Promise(resolve => setImmediate(resolve));
      await flush();
      assert.equal(hits, 1);
      assert.deepEqual(events, []);
      t.mock.timers.tick(249);
      await flush();
      assert.equal(scans, 1);
      t.mock.timers.tick(1);
      await flush();
      t.mock.timers.tick(10_000);
      await flush();
      assert.equal(scans, address ? 1 : 2);
      assert.equal(events.length, address ? 0 : 1);
      if (!address) assert.partialDeepStrictEqual(events[0], {
        reason: "sync", rootCommanderId: root.id, runId: state().board.runId, eventSeq: state().journal?.seq, totalReserved: 1,
      });
      cleanup();
    });
  }
}

test("subscriptionSync distinguishes failed chain refreshes from confirmed absence and cancellation", async t => {
  const { runtime, paseo } = await setup(t);
  const ref = paseo.agents.ref.bind(paseo.agents);
  let result: unknown = null;
  t.mock.method(paseo.agents, "ref", (id: string) => ({
    ...ref(id), refresh: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  }));
  const sync = () => runtime.subscriptionSync(paseo, "local", "main", "missing", runtime.signal);
  for (result of [null, { agent: null }, new DOMException("cancelled", "AbortError")]) {
    assert.deepEqual(await sync(), { kind: "none" });
  }
  for (result of [undefined, { agent: null, error: "unavailable" }, { agent: null, ok: false }]) {
    assert.deepEqual(await sync(), { kind: "retryable" });
  }
});

test("subscriptionSync distinguishes transient preparation and load failures from denied or aborted scopes", async t => {
  const { root, plan, store, runtime, paseo, commander, snapshots, settings } = await setup(t);
  await plan(root, { operationId: "plan", tasks: [task("one")] });
  const sync = (id = root.id, signal = runtime.signal) => runtime.subscriptionSync(paseo, "local", "main", id, signal);
  assert.deepEqual(await sync("missing"), { kind: "none" });
  const other = commander("mismatched");
  await writeFile(join(snapshots, fileName("local", other.id)), await readFile(join(snapshots, fileName("local", root.id))));
  assert.deepEqual(await sync(other.id), { kind: "none" });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await sync(root.id, controller.signal), { kind: "none" });
  assert.deepEqual(await runtime.subscriptionSync(paseo, "local", "other", root.id, runtime.signal), { kind: "none" });
  failParentRefresh(t, paseo);
  assert.deepEqual(await sync(), { kind: "retryable" });
  t.mock.restoreAll();
  const load = t.mock.method(store, "ensureLoaded");
  load.mock.mockImplementationOnce(async () => { throw new Error("read temporarily unavailable"); });
  assert.deepEqual(await sync(), { kind: "retryable" });
  load.mock.mockImplementationOnce(async () => { throw new DOMException("cancelled", "AbortError"); });
  assert.deepEqual(await sync(), { kind: "none" });
  const lock = t.mock.method(store, "withRootLock");
  lock.mock.mockImplementationOnce(async () => { throw new Error("queue unavailable"); });
  assert.deepEqual(await sync(), { kind: "retryable" });
  lock.mock.mockImplementationOnce(async () => { throw new DOMException("cancelled", "AbortError"); });
  assert.deepEqual(await sync(), { kind: "none" });
  const enabled = settings.enabled;
  Object.defineProperty(settings, "enabled", { configurable: true, get() {
    throw new Error("discovery settings unavailable");
  } });
  try {
    assert.deepEqual(await sync(), { kind: "retryable" });
  } finally {
    Object.defineProperty(settings, "enabled", { value: enabled, writable: true });
  }
  assert.equal((await sync()).kind, "event");
});

test("swarm_updates sends a full null-root sync for an empty workspace and suppresses it after cleanup", async t => {
  const { rows, rpc } = await setup(t);
  rows.length = 0;
  const events: contracts.SwarmUpdatesEvent[] = [];
  async function connect() {
    const cleanup = await rpc("swarm_updates", { workspaceId: "main" }, async raw => {
      events.push(contracts.swarmUpdatesEventSchema.parse(raw));
    });
    assert.ok(typeof cleanup === "function");
    return cleanup;
  }
  const cleanup = await connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);
  const [event] = events;
  assert.ok(event.updatedAtMs > 0);
  assert.deepEqual(event, {
    rootCommanderId: null, runId: null, generation: 0, revision: 0, status: null, reason: "sync",
    warningCount: 0, errorCount: 0, totalAvailableSlots: 0, totalReserved: 0,
    updatedAtMs: event.updatedAtMs, eventSeq: 0, evictedThroughSeq: 0,
  });
  for (const patch of [{ runId: "run" }, { status: "active" }, { reason: "reset" }, { revision: 1 }, { generation: 1 }]) {
    assert.equal(contracts.swarmUpdatesEventSchema.safeParse({ ...event, ...patch }).success, false);
  }
  cleanup();
  (await connect())();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);
});

test("swarm_updates sends a scoped sync on each registration and suppresses it after unsubscribe", async t => {
  const { root, plan, scope, rpc, state, board } = await setup(t);
  await plan(root, { operationId: "plan", tasks: [task("one")] });
  const { workspaceId, rootCommanderId } = scope();
  const events: contracts.SwarmUpdatesEvent[] = [];
  const input = { workspaceId, rootCommanderId };
  async function connect() {
    const cleanup = await rpc("swarm_updates", input, async raw => {
      events.push(contracts.swarmUpdatesEventSchema.parse(raw));
    });
    assert.ok(typeof cleanup === "function");
    return cleanup;
  }
  for (let count = 1; count <= 2; count++) {
    const cleanup = await connect();
    await t.waitFor(() => assert.equal(events.length, count));
    const { board: current, journal } = state();
    assert.partialDeepStrictEqual(events.at(-1), {
      rootCommanderId, reason: "sync", runId: current.runId, status: current.status, generation: current.generation,
      revision: current.revision, eventSeq: journal?.seq, evictedThroughSeq: journal?.evictedThroughSeq ?? 0,
      totalReserved: count === 1 ? 1 : 0,
    });
    cleanup();
    if (count === 1) await board(root, drop("one"));
  }
  (await connect())();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 2);
});

test("cold subscription sync projects live capacity without advancing the persisted cursor", async t => {
  const { root, plan, runtime, state, snapshots, settings, cache, directory, host, paseo } = await setup(t);
  await plan(root, { operationId: "plan", tasks: [task("first")] });
  const saved = state();
  await runtime.dispose();
  const cold = new SwarmRuntimeService({
    directory: snapshots, getSettings: () => settings, homeDir: directory, now: () => host.now,
    isReady: () => true, catalogCache: cache,
  });
  t.after(() => cold.dispose());
  const sync = await cold.subscriptionSync(paseo, "local", root.workspaceId!, root.id, cold.signal);
  assert.equal(sync.kind, "event");
  assert.partialDeepStrictEqual(sync.event, {
    reason: "sync", totalReserved: 1, totalAvailableSlots: 11, eventSeq: saved.journal?.seq,
  });
  assert.deepEqual(cold.getRootRunSnapshot("local", root.id), { ...saved, reconciled: false });
});

test("badge subscription shares one owned host stream and returns an async-handler cleanup", async t => {
  const { rpc, host, worker, root, services } = await setup(t);
  await worker(root, "a");
  const events: contracts.WorkspaceBadgesEvent[] = [];
  const push = async (value: unknown) => { events.push(contracts.WorkspaceBadgesEventSchema.parse(value)); };
  const first = await rpc("workspace_badges", {}, push);
  const second = await rpc("workspace_badges", {}, push);
  assert.ok(typeof first === "function" && typeof second === "function");
  const snapshot = contracts.WorkspaceBadgesSnapshotSchema.parse(await rpc("workspace_badges_snapshot", {}));
  assert.equal(host.upstream, 1);
  assert.equal(events.length, 2);
  assert.partialDeepStrictEqual(snapshot, { type: "snapshot", rows: [{ workspaceId: "main", activeRuns: 1, running: 1 }] });
  first();
  assert.equal(host.released, 0);
  second();
  assert.equal(host.released, 1);
  await rpc("workspace_badges", {}, push);
  await services.dispose();
  assert.equal(host.released, 2);
});

test("project file RPC discovery, digest checks and planning sessions stay scoped to the host workspace", async t => {
  const { root, settings, host, rpc, services } = await setup(t);
  const workspaceId = "main";
  const input = { workspaceId, presetId: settings.presets[0].id, slug: "my-team" };
  const exported = contracts.exportProjectTeamRpc.output.parse(await rpc("project_team_export", input));
  assert.ok(exported.ok, JSON.stringify(exported));
  const list = contracts.listProjectTeamsRpc.output.parse(await rpc("project_teams_list", { workspaceId }));
  assert.equal(list.files[0].digest, exported.digest);
  const preview = { workspaceId, fileId: list.files[0].fileId, expectedDigest: exported.digest };
  const result = contracts.previewProjectTeamRpc.output.parse(await rpc("project_team_preview", preview));
  assert.ok(result.ok, JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /rolePrompt|systemPrompt|disabledTools/);
  assert.partialDeepStrictEqual(await rpc("project_team_preview", { ...preview, workspaceId: "other" }), { ok: false });
  assert.partialDeepStrictEqual(await rpc("project_team_export", input), { ok: false });
  const session = { agentId: root.id, requestId: "plan-1", workspaceId };
  const request = { ...session, goal: "Design a team", allowHighCost: false, maxMembers: 3, catalogVersion: "catalog-1" };
  assert.partialDeepStrictEqual(await rpc("planning_prepare", request), { ok: true, choices: [{ key: "m01", model: "main" }] });
  const proposal = { format: "paseo-team-proposal", version: 1, requestId: session.requestId, name: "Testing",
    members: [{ roleId: "engineer", name: "Engineer", purpose: "Implement", modelKey: "m01", suggestedConcurrency: 2 }] };
  const validate = { ...session, json: JSON.stringify(proposal) };
  assert.partialDeepStrictEqual(await rpc("planning_validate", validate), { ok: true, team: proposal });
  assert.partialDeepStrictEqual(await rpc("planning_validate", { ...validate, workspaceId: "wrong" }), { ok: false });
  host.fresh = false;
  assert.partialDeepStrictEqual(await rpc("planning_validate", validate), { ok: false, error: "CATALOG_STALE" });
  host.fresh = true;
  services.invalidate("settings");
  assert.partialDeepStrictEqual(await rpc("planning_validate", validate), { ok: false, error: "REQUEST_MISMATCH" });
});

test("preview and export read the verified project catalog independently even with a cold or stale cache", async t => {
  const { rpc, settings, host, cache, directory } = await setup(t);
  const read = cache.ensureFreshDetailed;
  let reads = 0;
  cache.getCachedProviders = () => [];
  cache.ensureFreshDetailed = async (paseo, options) => {
    assert.equal(options?.cwd, directory);
    assert.equal(options?.timeoutMs, 2000);
    reads++;
    return read(paseo, options);
  };
  const workspaceId = "main";
  const input = { workspaceId, presetId: settings.presets[0].id, slug: "fresh", includeModelHints: true };
  const exported = contracts.exportProjectTeamRpc.output.parse(await rpc("project_team_export", input));
  assert.ok(exported.ok);
  const list = contracts.listProjectTeamsRpc.output.parse(await rpc("project_teams_list", { workspaceId }));
  const preview = { workspaceId, fileId: list.files[0].fileId, expectedDigest: exported.digest };
  const show = async () => contracts.previewProjectTeamRpc.output.parse(await rpc("project_team_preview", preview));
  assert.deepEqual((await show()).team?.members[0].modelHint, { provider: "codex", model: "main" });
  host.fresh = false;
  assert.deepEqual(list.availableModels, [{ provider: "codex", model: "main" }]);
  assert.equal(list.availableModelsLoaded, true);
  const filtered = await show();
  assert.equal(filtered.team?.members[0].modelHint, undefined);
  assert.deepEqual(filtered.rawTeam?.members[0].modelHint, { provider: "codex", model: "main" });
  assert.ok(filtered.warnings.includes("MODEL_UNAVAILABLE"));
  const unavailable = await rpc("project_teams_list", { workspaceId, probeModels: list.availableModels });
  assert.partialDeepStrictEqual(unavailable, { ok: true, availableModels: [], availableModelsLoaded: false });
  assert.partialDeepStrictEqual(await rpc("project_team_export", { ...input, slug: "changed",
    expectedContentDigest: exported.digest }), { ok: false, error: "CONTENT_CHANGED" });
  assert.equal(reads, 6);
});

test("planning prepare and validate recheck identity, workspace, cwd and liveness after catalog reads", async t => {
  const { rpc, root, rows, cache } = await setup(t);
  const session = { agentId: root.id, workspaceId: "main", requestId: "scope" };
  const request = { ...session, goal: "Test", allowHighCost: false, maxMembers: 3, catalogVersion: "catalog-1" };
  assert.partialDeepStrictEqual(await rpc("planning_prepare", request), { ok: true });
  const read = cache.ensureFreshDetailed;
  for (const change of [
    { workspaceId: "moved" }, { cwd: "/elsewhere" }, { status: "closed" }, { id: "other" },
    { archived: true }, { archivedAt: "2026-12-27T01:00:00Z" }, { status: "missing" }, { background: true },
  ]) {
    cache.ensureFreshDetailed = async (paseo, options) => {
      rows[0] = { ...root, ...change } as Agent;
      return read(paseo, options);
    };
    for (const name of ["planning_prepare", "planning_validate"]) {
      rows[0] = root;
      const input = name === "planning_prepare" ? request : { ...session, json: "{}" };
      assert.deepEqual(await rpc(name, input), { ok: false, error: "UNAUTHORIZED" });
    }
  }
});

test("the MCP root schemas stay strict, flat and below 4096 bytes on both projections", async t => {
  const { planTool, boardTool } = await setup(t);
  for (const tool of [planTool, boardTool]) {
    for (const io of ["input", "output"] as const) {
      const schema = z.toJSONSchema(tool.input, { io });
      assert.equal(schema.type, "object");
      assert.equal(schema.additionalProperties, false);
      const wire = JSON.stringify(schema);
      assert.doesNotMatch(wire, /\$ref|\$defs|\\[pP]\{/);
      assert.ok(Buffer.byteLength(wire) < 4096);
    }
  }
});
