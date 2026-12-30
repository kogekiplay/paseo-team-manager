import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostAgent, HostPaseoApi } from "../paseo-types.ts";
import { SWARM_DISPATCH_LIMITS, SWARM_WORKTREE_LIMITS } from "../swarm-dispatch.ts";
import { SwarmRuntimeService, type SwarmDispatch } from "../swarm-runtime.ts";
import { preflightSwarmRootV021ToV020 } from "../swarm-snapshot-compat.ts";
import { fileName, SwarmStore } from "../swarm-store.ts";
import { WorkspaceClaimCoordinator } from "../workspace-claim-coordinator.ts";
import { createSwarmBoardTool, swarmBoardInputSchema } from "../swarm-tools.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

const task = (taskId: string) => ({ taskId, roleId: "backend", title: taskId, goal: "Check " + taskId });
const item = (id: string) => ({ operationId: id, tasks: [{ ...task(id), writePaths: [id + ".ts"] }] });
function success<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

async function fixture(t: TestContext, now = Date.now) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-v021-"));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, concurrencyMode: "target", targetConcurrency: 32, dispatchStyle: "aggressive",
  });
  // Use native tickets so the host fixture can attach selected workers in any order.
  delete swarmMode.autoDispatch;
  delete swarmMode.peerWake;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS, swarmMode,
    presets: [{ ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "main" })) }],
  };
  const [a, b] = ["blender", "paseo-team-manager"].map(workspaceId => ({
    id: "root-" + workspaceId, status: "idle" as const, cwd: join(directory, workspaceId), workspaceId, provider: "codex",
  }));
  await Promise.all([mkdir(a.cwd), mkdir(b.cwd)]);
  type Agent = Partial<HostAgent> & { id: string };
  const rows: Agent[] = [a, b];
  const sent: string[] = [];
  const queue = { list: async () => ({ held: false, items: [] as { id: string }[] }) };
  const paseo = {
    workspaces: { ref: (id: string) => ({ refresh: async () => ({ id, workspaceDirectory: join(directory, id) }) }) },
    agents: {
      list: async () => ({ entries: rows.map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({
        address: { serverId: "local" }, refresh: async () => ({ agent: rows.find(row => row.id === id) }),
        queue, send: async (_text: string, options: { messageId: string }) => { sent.push(options.messageId); },
      }),
    },
  } as unknown as HostPaseoApi;
  const createRuntime = () => new SwarmRuntimeService({
    directory, homeDir: directory, now, isReady: () => true, getSettings: () => settings,
    getAgentCapabilities: () => ({
      tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true,
    }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: "catalog", providers: [{
        provider: "codex", label: "Codex", enabled: true, status: "ready", defaultModeId: null, modes: [],
        models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }], controls: [],
      }],
    }) },
  });
  let runtime = createRuntime();
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { force: true, recursive: true });
  });
  async function attach(spec: SwarmDispatch) {
    const id = "member-" + spec.taskId;
    const { labels } = spec.createAgentParams;
    const authorized = await runtime.authorizeCreateBefore(paseo, {
      config: { provider: "codex", cwd: a.cwd }, metadata: { ...labels }, parentAgentId: a.id, workspaceId: a.workspaceId,
    });
    const agent: Agent = { ...a, id, status: "running", labels, parentAgentId: a.id, metadata: authorized.metadata };
    rows.push(agent);
    return agent;
  }
  function board(input: unknown, caller: Agent = a) {
    return runtime.executeBoardAction(paseo, caller, input);
  }
  async function read(input: object = {}, caller: Agent = a) {
    const view = success(await board({ action: "read", ...input }, caller));
    assert.ok("messages" in view);
    return view;
  }
  return {
    a, b, get runtime() { return runtime; }, paseo, attach, board, read, queue, sent, settings,
    async restart() {
      await runtime.dispose();
      runtime = createRuntime();
    },
    path: join(directory, fileName("local", a.id)),
    plan: (input: unknown, root = a) => runtime.planDispatch(paseo, root, input),
  };
}

test("v0.21 admits 32 independent tasks, merges shared goals once and rejects over-budget plans atomically", async t => {
  const { plan, path, read } = await fixture(t);
  assert.deepEqual(SWARM_DISPATCH_LIMITS, { perRoot: 8, perHost: 16 });
  assert.deepEqual(SWARM_WORKTREE_LIMITS, { perRoot: 4, perHost: 8 });
  const tasks = Array.from({ length: 32 }, (_, index) => task("part-" + index));
  const input = { operationId: "batch", goal: "Shared", tasks };
  assert.partialDeepStrictEqual(await plan({ ...input, goal: "a".repeat(4096) }), { ok: false, code: "PAYLOAD_TOO_LARGE" });
  assert.partialDeepStrictEqual(await plan({
    ...input, tasks: tasks.slice(0, 2).map(task => ({ ...task, writePaths: ["same.ts"] })),
  }), { ok: false, code: "BATCH_CONFLICT" });
  assert.partialDeepStrictEqual(await plan({
    ...input, autoDispatch: false, tasks: tasks.map(task => ({
      ...task, decisions: Array.from({ length: 10 }, (_, i) => "x".repeat(1300) + i),
    })),
  }), { ok: false, code: "SNAPSHOT_TOO_LARGE" });
  const result = success(await plan(input));
  assert.equal(result.dispatches.length, 32);
  assert.equal(result.revision, 1);
  assert.equal(result.authoritativeCapacity.totalAvailableSlots, 0);
  for (const { taskId, goal } of tasks) {
    assert.partialDeepStrictEqual(await read({ taskId }), { tasks: [{ goal: "Shared\n" + goal }] });
  }
  assert.deepEqual(success(await plan(input)).dispatches, []);
  const snapshot = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(preflightSwarmRootV021ToV020(snapshot, snapshot.updatedAtMs),
    { ok: false, issues: ["UNSETTLED_RESERVATION", "PLAN_BATCH_TOO_LARGE"] });
});

test("v0.21 disjoint Root plans share an index and fail closed on a valid external path change or missing snapshot", async t => {
  const { plan, a, b, path } = await fixture(t);
  const results = await Promise.all([plan(item("common"), a), plan(item("common"), b)]);
  for (const result of results) success(result);
  const original = await readFile(path, "utf8");
  const disk = JSON.parse(original);
  disk.board.tasks[0].writePaths = ["external.ts"];
  await writeFile(path, JSON.stringify(disk));
  const blocked = { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" };
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await plan(item("second"), b), blocked);
  }
  await writeFile(path, original);
  success(await plan(item("second"), b));
  await rm(path);
  assert.deepEqual(await plan(item("third"), b), blocked);
});

test("a revoked plan whose rollback rename fails preserves both claims and leaves other Roots usable", async t => {
  const { a, b, plan, runtime, paseo, path } = await fixture(t);
  b.workspaceId = a.workspaceId;
  b.cwd = a.cwd;
  success(await plan(item("first")));
  const controller = new AbortController();
  const rename = fs.rename;
  let renames = 0;
  const fault = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to !== path) return rename(from, to);
    if (++renames === 2) throw Object.assign(new Error("rollback failed"), { code: "EIO" });
    await rename(from, to);
    controller.abort();
  });
  syncBuiltinESMExports();
  try {
    const failed = await runtime.planDispatch(paseo, a, item("second"), controller.signal);
    assert.equal(renames, 2);
    assert.deepEqual(failed, { ok: false, code: "WRITE_FAILED", committedOnDisk: true });
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  const saved = runtime.getRootRunSnapshot("local", a.id)!;
  assert.deepEqual(saved.board.tasks.map(task => task.taskId), ["first", "second"]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).board, saved.board);
  success(await plan(item("free"), b));
  for (const id of ["first", "second"]) {
    assert.partialDeepStrictEqual(await plan(item(id), b), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  }
});

test("a rebuild cannot grant a file still held by a cached Root after an external snapshot rewrite", async t => {
  const { plan, a, b, path } = await fixture(t);
  b.workspaceId = a.workspaceId;
  b.cwd = a.cwd;
  const request = { operationId: "readme", tasks: [{ ...task("docs"), writePaths: ["README.md"] }] };
  success(await plan(request, a));
  const original = await readFile(path, "utf8");
  const disk = JSON.parse(original);
  disk.board.tasks[0].writePaths = ["DESIGN.md"];
  await writeFile(path, JSON.stringify(disk));
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await plan(request, b), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  }
  await writeFile(path, original);
  assert.partialDeepStrictEqual(await plan(request, b), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  success(await plan(item("unrelated"), b));
});

test("a cold Root's claim survives repeated index rebuilds after an external snapshot rewrite", async t => {
  const { plan, a, b, path } = await fixture(t);
  success(await plan({ operationId: "readme", tasks: [{ ...task("docs"), writePaths: ["README.md"] }] }, a));
  const original = await readFile(path, "utf8");
  const store = new SwarmStore({ directory: dirname(path) });
  t.after(() => store.dispose());
  const service = new WorkspaceClaimCoordinator({
    async loadRoots(serverId) {
      const snapshot = await store.readClaimRoots(serverId);
      return { ...snapshot, roots: snapshot.claimRoots };
    },
    async resolveWorkspace(_, id) { return { id, workspaceDirectory: a.cwd }; },
  });
  const scope = { serverId: "local", rootCommanderId: b.id, workspaceIds: [a.workspaceId] };
  const claim = () => service.withWorkspaceLocks(scope, lease => lease.commit({
    serverId: "local", rootCommanderId: b.id, board: { status: "active", tasks: [{
      taskId: "docs", roleId: "backend", status: "pending", ownerAgentId: null, attempt: 1,
      workspaceId: a.workspaceId, writePaths: ["README.md"],
    }] },
  }, async () => ({ ok: true })));
  assert.partialDeepStrictEqual(await claim(), { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.equal(store.getState("local", a.id), null);
  const changed = JSON.parse(original);
  changed.board.tasks[0].writePaths = ["DESIGN.md"];
  await writeFile(path, JSON.stringify(changed));
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await claim(), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  }
  assert.equal(store.getState("local", a.id), null);
  await writeFile(path, original);
  assert.partialDeepStrictEqual(await claim(), { ok: false, code: "FILE_CLAIM_CONFLICT" });
});

for (const accepted of [false, true]) {
  test("frozen wake honors a live limit cut during the second inspection, late receipt=" + accepted, async t => {
    let now = Date.now();
    const f = await fixture(t, () => now);
    const { a, paseo, queue, settings, sent } = f;
    const { dispatches } = success(await f.plan({ operationId: "plan", tasks: [task("busy"), task("idle")] }));
    await f.attach(dispatches[0]);
    const target = await f.attach(dispatches[1]);
    const snapshot = () => f.runtime.getRootRunSnapshot("local", a.id)!;
    success(await f.board({ action: "claim", operationId: "claim", taskId: "idle", expectedVersion: 1 }, target));
    target.status = "idle";
    const beforeWake = { ...settings };
    settings.swarmMode = { ...settings.swarmMode, peerWake: true };
    await f.runtime.onSettingsChanged(settings, beforeWake);
    success(await f.board({
      action: "post", operationId: "mention", messageKind: "mention", toAgentId: target.id,
      expectedVersion: snapshot().board.revision, summary: "Check progress",
    }));
    const [intent] = snapshot().pendingNotifications ?? [];
    assert.ok(intent && !intent.needsResync);
    const cursor = () => snapshot().deliveryState![intent.deliveryKey];
    // Stop after the freeze is durable, before the first SDK call.
    const bell = f.runtime["doorbell"](paseo, "local");
    queue.list = async () => {
      if (snapshot().deliveryState?.[intent.deliveryKey]?.inFlightMessageId) bell.dispose();
      return { held: false, items: [] };
    };
    await bell.flush(a.id, target.id);
    const frozen = cursor().inFlightMessageId;
    assert.ok(frozen);
    assert.deepEqual(sent, []);
    await f.restart();
    now += 10_000;
    let inspections = 0;
    queue.list = async () => {
      if (++inspections !== 2) return { held: false, items: [] };
      const previous = { ...settings };
      settings.swarmMode = { ...previous.swarmMode, targetConcurrency: 1 };
      await f.runtime.onSettingsChanged(settings, previous);
      return { held: false, items: accepted ? [{ id: frozen }] : [] };
    };
    await f.read();
    assert.equal(inspections, 2);
    assert.deepEqual(sent, []);
    assert.equal(snapshot().wakeAttempts?.length, 1);
    if (!accepted) {
      assert.equal(cursor().inFlightMessageId, frozen);
      const { deliveryKey, throughSeq, fromSeq } = intent;
      assert.partialDeepStrictEqual(snapshot().pendingNotifications, [{ deliveryKey, throughSeq, fromSeq }]);
      const previous = { ...settings };
      settings.swarmMode = { ...previous.swarmMode, targetConcurrency: 32 };
      await f.runtime.onSettingsChanged(settings, previous);
      await f.runtime["doorbell"](paseo, "local").flush(a.id, target.id);
      assert.deepEqual(sent, [frozen]);
    }
    assert.equal(cursor().inFlightMessageId, null);
    assert.equal(cursor().lastNudgedSeq, intent.throughSeq);
    assert.equal(snapshot().pendingNotifications?.length, 0);
  });
}

test("a ticket holder sees its upstream finding and evidence without inheriting unrelated messages", async t => {
  const { plan, attach, board, read } = await fixture(t);
  const source = success(await plan({ operationId: "start", tasks: [task("api"), task("other")] }));
  for (const spec of source.dispatches) {
    const worker = await attach(spec);
    const { taskId } = spec;
    success(await board({ action: "claim", operationId: "take-" + taskId, taskId, expectedVersion: 1 }, worker));
    success(await board({ action: "update", operationId: "start-" + taskId, status: "in_progress",
      taskId, expectedVersion: 2 }, worker));
    success(await board({ action: "post", operationId: "post-" + taskId, messageKind: "finding",
      taskId, expectedVersion: 3, body: "finding-" + taskId }, worker));
    success(await board({ action: "update", operationId: "done-" + taskId, status: "done",
      taskId, expectedVersion: 3, evidence: "checked-" + taskId }, worker));
  }
  const next = success(await plan({ operationId: "next", tasks: [{ ...task("ship"), dependsOn: ["api"] }] }));
  const worker = await attach(next.dispatches[0]);
  const result = await read({ taskId: "ship" }, worker);
  assert.partialDeepStrictEqual(result, {
    dependencies: [{ taskId: "api", evidence: "checked-api", messages: [{ kind: "finding", body: "finding-api" }] }],
  });
  assert.doesNotMatch(JSON.stringify(result), /finding-other|checked-other/);
});

test("v0.21 board limits apply after task visibility, retain completed history and support backward and forward reads", async t => {
  const { a, plan, runtime, paseo, attach, board, read } = await fixture(t);
  const { dispatches } = success(await plan({ operationId: "plan", tasks: [task("first"), task("second")] }));
  const first = await attach(dispatches[0]);
  const second = await attach(dispatches[1]);
  for (const [taskId, worker] of [["first", first], ["second", second]] as const) {
    success(await board({ action: "claim", operationId: "claim-" + taskId, taskId, expectedVersion: 1 }, worker));
    success(await board({
      action: "update", operationId: "start-" + taskId, taskId, status: "in_progress", expectedVersion: 2,
    }, worker));
  }
  for (const [i, taskId] of ["first", "first", "second", "second"].entries()) {
    success(await board({
      action: "post", operationId: "post-" + i, taskId, expectedVersion: 3,
      messageKind: "finding", summary: "update-" + i, body: "body-" + i,
    }, taskId === "first" ? first : second));
  }
  success(await board({
    action: "update", operationId: "finish", taskId: "first", status: "done", expectedVersion: 3, evidence: "pass",
  }, first));
  const query = { taskId: "first", limit: 1 };
  const recent = await read(query);
  assert.equal(recent.tasks[0].status, "done");
  assert.equal(recent.totalMessages, 2);
  assert.equal(recent.messages[0].body, "body-1");
  assert.equal(recent.omittedOlderMessages, 1);
  assert.equal(recent.hasOlderMessages, true);
  const previous = await read({ ...query, beforeRevision: recent.firstReturnedRevision });
  assert.equal(previous.messages[0].body, "body-0");
  assert.equal(previous.omittedOlderMessages, 0);
  assert.equal(previous.hasOlderMessages, false);
  assert.equal(previous.nextRevision, previous.firstReturnedRevision);
  const forward = await read({ ...query, sinceRevision: previous.nextRevision });
  assert.deepEqual(forward.messages, recent.messages);
  const hidden = await read(query, second);
  assert.partialDeepStrictEqual(hidden, {
    tasks: [], contracts: [], messages: [], fileClaims: [], totalMessages: 0, omittedOlderMessages: 0, firstReturnedRevision: null,
    revision: 0, oldestAvailableRevision: 0, nextRevision: 0, eventSeq: 0, evictedThroughSeq: 0,
    counts: { total: 0, done: 0, in_progress: 0 },
  });
  assert.deepEqual(hidden, await read({ ...query, taskId: "missing" }, second));
  success(await plan({ operationId: "more", tasks: [task("another")] }));
  assert.deepEqual(hidden, await read(query, second));
  // The shared ready-task check alone would expose a same-role pending task.
  assert.deepEqual(hidden, await read({ ...query, taskId: "another" }, second));
  for (const invalid of [{ action: "read", sinceRevision: 0 }, { action: "events" }, { action: "read", beforeRevision: 0 }]) {
    assert.equal(swarmBoardInputSchema.safeParse({ beforeRevision: 1, ...invalid }).success, false);
  }
  const output = await createSwarmBoardTool(runtime).execute({ action: "read", ...query }, {
    agent: commanderSnapshot(a.id, a.cwd, a.workspaceId), paseo, notifications, signal: new AbortController().signal,
  });
  assert.ok(output.text?.split("\n")[0].includes("消息 1/2（较早 1 条未展示，可用 beforeRevision:" + recent.firstReturnedRevision));
});
