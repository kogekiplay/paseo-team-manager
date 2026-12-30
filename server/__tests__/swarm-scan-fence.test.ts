import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_TEAM_SETTINGS, PLUGIN_ID } from "../../shared/settings.ts";
import type { SwarmClaim } from "../../shared/swarm-board.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SWARM_LAUNCH_DIGEST_KEY } from "../swarm-dispatch.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmDispatch } from "../swarm-runtime.ts";
import { fileName, SwarmStore } from "../swarm-store.ts";

const roleId = "backend";
const task = (taskId: string) => ({ roleId, taskId, title: "Review " + taskId, goal: "Inspect the changes" });
type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];

function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

async function fixture(t: TestContext, count: number, poolEnabled = true) {
  const cwd = await mkdtemp(join(tmpdir(), "swarm-scan-"));
  const directory = join(cwd, "state");
  const serverId = "local";
  const workspaceId = "main";
  const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
  const root = {
    id: "root", workspaceId, cwd, status: "idle", provider: "codex", model: "main",
    availableModes: modes, currentModeId: "plan", options: { auto_accept: false },
  };
  const rows = new Map<string, typeof root & SwarmCaller>([[root.id, root]]);
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: count,
    }), poolEnabled },
  };
  let offset = 0;
  const now = () => Date.now() + offset;
  const store = new SwarmStore({ directory, now });
  const runtime = new SwarmRuntimeService({
    store, directory, now, homeDir: cwd, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: "0:1", providers: [{ provider: "codex", status: "ready" as const, label: "Codex",
        enabled: true, defaultModeId: "plan", modes, controls: [],
        models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }] }],
    }) },
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(cwd, { recursive: true, force: true });
  });
  const ref = (id: string) => ({
    address: { serverId, agentId: id },
    refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
    queue: { list: async () => ({ held: false, items: [] }) },
    send: async () => {},
  });
  const workspace = { id: workspaceId, workspaceDirectory: cwd, workspaceKind: "directory", projectId: "project",
    parentWorkspaceId: "", branch: "main", metadata: {} };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId } }) },
    agents: { ref, list: async () => ({ entries: [...rows.values()].map(agent => ({ agent })), pageInfo: { nextCursor: null } }) },
    providers: {
      waitForReady: async () => ({ entries: [{ provider: "codex", status: "ready", modes, models: [{ id: root.model }] }] }),
      listControls: async () => ({ provider: "codex", options: root.options, controls: [] }),
    },
    workspaces: {
      list: async () => ({ entries: [workspace], pageInfo: { nextCursor: null } }),
      ref: () => ({ refresh: async () => workspace, agents: { async create(input: Create) {
        await runtime.authorizeCreateBefore(paseo, { workspaceId, metadata: input.metadata, parentAgentId: root.id, config: {
          cwd, provider: root.provider, model: root.model, modeId: input.config?.modeId, providerOptions: input.config?.options,
        } });
        const id = input.agentId!;
        const auth = await runtime.authorizeOpenBefore(paseo, {
          workspaceId, agentId: id, provider: root.provider, cwd, labels: input.labels!, metadata: input.metadata!,
          purpose: "interactive", reason: "create", background: false, parentAgentId: root.id,
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
        }, { root, parent: root, maxDepth: 2 });
        assert.ok(auth.authorized && await auth.recordTools?.());
        rows.set(id, { ...root, id, parentAgentId: root.id, status: "running", labels: input.labels, metadata: input.metadata });
        return ref(id);
      } } }),
    },
  } as unknown as HostPaseoApi;
  const state = () => store.getState(serverId, root.id)!;
  const board = (input: unknown, caller: SwarmCaller = root) => runtime.executeBoardAction(paseo, caller, input);
  const plan = async (operationId: string) => success(await runtime.planSwarm(paseo, root,
    { operationId, tasks: [task(operationId)], autoDispatch: false }));
  if (poolEnabled) {
    success(await runtime.planSwarm(paseo, root, { operationId: "start", pool: [{ roleId, count }],
      tasks: Array.from({ length: count }, (_, i) => task("task-" + i)) }));
    assert.equal(rows.size, count + 1);
  }
  const pull = (index: number) => {
    const worker = state().workerPool!.workers[index];
    return board({ action: "claim_next", operationId: "claim-" + index, expectedVersion: worker.workerVersion },
      rows.get(worker.agentId!)!);
  };
  async function claimTasks(size: number) {
    const claims: SwarmClaim[] = [];
    for (let i = 0; i < size; i++) {
      const result = success(await pull(i));
      assert.ok("claim" in result && result.claim);
      claims.push(result.claim);
    }
    return claims;
  }
  return { runtime, store, state, board, plan, pull, claimTasks, rows, root, paseo, serverId, directory,
    advancePast(deadline: number) { offset = deadline - Date.now() + 1; } };
}

function progress({ taskId, claimId, version }: SwarmClaim) {
  return { action: "update", status: "in_progress", taskId, claimId, expectedVersion: version, operationId: "work-" + taskId };
}

for (const count of [4, 8, 16, 32]) {
  test(count + " workers can report progress together with one directory scan per worker", async t => {
    const f = await fixture(t, count);
    const claims = await f.claimTasks(count);
    const list = t.mock.method(f.paseo.agents, "list");
    const results = await Promise.all(claims.map(claim => f.board(progress(claim), f.rows.get(claim.agentId))));
    t.diagnostic(results.filter(result => result.ok).length + "/" + count + " succeeded, " + list.mock.callCount() + " scans");
    assert.deepEqual(results.filter(result => !result.ok), []);
    assert.ok(list.mock.callCount() <= count + 1);
    assert.equal(f.state().board.tasks.filter(row => row.status === "in_progress").length, count);
  });
}

test("a progress report still wakes a newly idle worker with ready work", async t => {
  const f = await fixture(t, 2);
  const [claim] = await f.claimTasks(1);
  const idle = f.state().workerPool!.workers[1];
  f.rows.get(idle.agentId!)!.status = "idle";
  success(await f.board(progress(claim), f.rows.get(claim.agentId)));
  await f.runtime["scheduler"](f.paseo, f.serverId).flush();
  assert.equal(f.state().board.claims?.filter(row => row.workerId === idle.workerId).length, 1);
});

test("independent posts also share the current directory in a one-ticket-per-task run", async t => {
  const f = await fixture(t, 8, false);
  const tasks = Array.from({ length: 8 }, (_, i) => task("task-" + i));
  const plan = success(await f.runtime.planSwarm(f.paseo, f.root, { operationId: "start", tasks, autoDispatch: false }));
  assert.equal(plan.dispatches.length, tasks.length);
  const list = t.mock.method(f.paseo.agents, "list");
  const results = await Promise.all(tasks.map(({ taskId }) => f.board({
    action: "post", taskId, expectedVersion: 1, operationId: "post-" + taskId, messageKind: "finding", body: taskId,
  })));
  assert.deepEqual(results.filter(result => !result.ok), []);
  assert.equal(list.mock.callCount(), tasks.length);
  assert.equal(f.state().board.messages.length, tasks.length);
});

test("concurrent progress, reports, completions and pulls commit against independent versions", async t => {
  const f = await fixture(t, 8);
  const claims = await f.claimTasks(6);
  const writes = claims.map((claim, index) => {
    const task = f.state().board.tasks.find(row => row.taskId === claim.taskId)!;
    const caller = f.rows.get(claim.agentId)!;
    if (index < 2) return f.board(progress(claim), caller);
    if (index < 4) return f.board({ action: "post", taskId: task.taskId, expectedVersion: task.version,
      operationId: "report-" + index, messageKind: "finding", body: "Reviewed " + task.taskId }, caller);
    return f.board({ ...progress(claim), status: "done", evidence: "Checked " + task.taskId }, caller);
  });
  const results = await Promise.all([...writes, f.pull(6), f.pull(7)]);
  assert.deepEqual(results.filter(result => !result.ok), []);
  const { tasks, messages, claims: active } = f.state().board;
  assert.equal(messages.length, 2);
  assert.equal(tasks.filter(row => row.status === "in_progress").length, 2);
  assert.equal(tasks.filter(row => row.status === "done").length, 2);
  assert.equal(new Set(active!.map(row => row.taskId)).size, 6);
});

test("a competing update still checks the claim version and a retry replays exactly once", async t => {
  const f = await fixture(t, 1);
  const [claim] = await f.claimTasks(1);
  const caller = f.rows.get(claim.agentId)!;
  const input = progress(claim);
  const results = await Promise.all([f.board(input, caller), f.board(input, caller)]);
  assert.deepEqual(results.map(result => {
    assert.ok(result.ok && "replayed" in result);
    return result.replayed;
  }).sort(), [false, true]);
  assert.partialDeepStrictEqual(await f.board({ ...input, operationId: "stale" }, caller),
    { ok: false, code: "VERSION_CONFLICT" });
  assert.partialDeepStrictEqual(await f.board({ ...input, summary: "changed" }, caller),
    { ok: false, code: "OPERATION_ID_CONFLICT" });
  assert.equal(f.state().board.claims![0].version, claim.version + 1);
});

// Interleave a specific transition after directory discovery, before the first Root lock.
function beforeBoardLock(runtime: SwarmRuntimeService, transition: () => Promise<void>) {
  const run = runtime["boardFromScan"].bind(runtime);
  let attempts = 0;
  runtime["boardFromScan"] = async (...args) => {
    if (++attempts === 1) await transition();
    return run(...args);
  };
  return () => attempts;
}

test("a dispatch timestamp alone does not invalidate a board scan", async t => {
  const f = await fixture(t, 1);
  const attempts = beforeBoardLock(f.runtime, async () => {
    const state = f.state();
    success(await f.store.saveState(state, {
      workerDispatchJobs: state.workerDispatchJobs!.map(job => ({ ...job, phaseUpdatedAtMs: job.phaseUpdatedAtMs + 1 })),
    }));
  });
  success(await f.board({ action: "read" }));
  assert.equal(attempts(), 1);
});

async function bindTicket(f: Awaited<ReturnType<typeof fixture>>, ticket: SwarmDispatch) {
  const { labels } = ticket.createAgentParams;
  const worker = { ...f.root, id: "worker", parentAgentId: f.root.id, status: "running", labels };
  const result = await f.runtime.authorizeOpenBefore(f.paseo, {
    ...worker, agentId: worker.id, metadata: {}, purpose: "interactive", reason: "create",
  }, { root: f.root, parent: f.root, maxDepth: 2 });
  assert.ok(result.authorized);
  f.rows.set(worker.id, worker);
  return worker;
}

test("a pre-binding scan cannot release a newly opened ticket after registration grace", async t => {
  const f = await fixture(t, 1, false);
  const [ticket] = (await f.plan("first")).dispatches;
  const attempts = beforeBoardLock(f.runtime, async () => {
    await bindTicket(f, ticket);
    f.advancePast(ticket.expiresAtMs);
  });
  success(await f.board({ action: "post", operationId: "note", expectedVersion: 1, messageKind: "finding", body: "Ready" }));
  assert.equal(attempts(), 2);
  assert.partialDeepStrictEqual(f.state().reservations, [{ status: "bound", boundAgentId: "worker" }]);
  assert.partialDeepStrictEqual(await f.runtime.planSwarm(f.paseo, f.root,
    { operationId: "extra", tasks: [task("extra")], autoDispatch: false }), { ok: false, code: "CAPACITY_EXCEEDED" });
  assert.equal(f.state().reservations.length, 1);
});

test("a delayed read reconciles and recovers a bound worker seen by a newer post after expiry", async t => {
  const f = await fixture(t, 1, false);
  const [ticket] = (await f.plan("first")).dispatches;
  const worker = await bindTicket(f, ticket);
  success(await f.board({ action: "read" }, worker));
  const recover = t.mock.fn(f.runtime["recoverWork"].bind(f.runtime));
  f.runtime["recoverWork"] = recover;
  f.rows.delete(worker.id);
  beforeBoardLock(f.runtime, async () => {
    f.advancePast(ticket.expiresAtMs);
    f.rows.set(worker.id, worker);
    success(await f.board({ action: "post", operationId: "present", expectedVersion: f.state().board.revision,
      messageKind: "finding", body: "Worker present" }));
  });
  success(await f.board({ action: "read" }));
  assert.equal(f.state().reservations[0].status, "bound");
  assert.ok(recover.mock.calls.at(-1)!.arguments[0].context.agentsById.has(worker.id));
  success(await f.board({ action: "read" }, worker));
});

for (const resolution of ["reassign_task", "drop_task", "cancel_task"]) {
  test(resolution + " cannot revoke a pool worker seen by a newer directory", async t => {
    const f = await fixture(t, 1);
    const [claim] = await f.claimTasks(1);
    const worker = f.rows.get(claim.agentId)!;
    const expectedVersion = f.state().board.tasks[0].version;
    f.rows.delete(worker.id);
    beforeBoardLock(f.runtime, async () => {
      f.rows.set(worker.id, worker);
      if (resolution === "drop_task") success(await f.board({ action: "read" }, worker));
      else success(await f.board({ action: "post", operationId: "present", taskId: claim.taskId,
        expectedVersion, messageKind: "finding", body: "Still running" }, worker));
    });
    const result = await f.board({ action: "resolve", resolution, taskId: claim.taskId,
      operationId: "manage", expectedVersion, ...(resolution === "drop_task" && { attempt: 1 }) });
    if (resolution === "cancel_task") {
      success(result);
      assert.ok(f.state().board.tasks[0].cancelRequested);
    } else {
      assert.partialDeepStrictEqual(result, { ok: false, code: "INVALID_TRANSITION" });
    }
    assert.equal(f.state().board.claims?.[0]?.claimId, claim.claimId);
    assert.equal(f.state().workerPool!.workers[0].assignment?.taskId, claim.taskId);
  });
}

test("a newer directory missing the caller requires fresh authorization", async t => {
  const f = await fixture(t, 1);
  const [claim] = await f.claimTasks(1);
  const worker = f.rows.get(claim.agentId)!;
  beforeBoardLock(f.runtime, async () => {
    f.rows.delete(worker.id);
    success(await f.board({ action: "read" }));
  });
  assert.partialDeepStrictEqual(await f.board({ action: "read" }, worker), { ok: false, code: "FORBIDDEN_ROLE" });
});

// Include claim_next, which goes directly from discovery to pullForWorker.
function publishCallerChange(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, id: string, change: () => void) {
  const discover = t.mock.fn(f.runtime["discover"].bind(f.runtime));
  f.runtime["discover"] = discover;
  const verify = f.runtime.verifyWorkspaceCommander.bind(f.runtime);
  t.mock.method(f.runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    const current = await verify(...args);
    change();
    success(await f.board({ action: "post", operationId: "publish", messageKind: "finding",
      body: "Updated directory", expectedVersion: f.state().board.revision }));
    return current;
  }, { times: 1 });
  return () => discover.mock.calls.filter(call => call.arguments[1].id === id).length;
}

for (const [action, field] of [
  ["read", "provider"], ["read", "model"], ["events", PLUGIN_ID + ".swarm-worker-epoch"],
  ["update", "model"], ["claim_next", SWARM_LAUNCH_DIGEST_KEY],
] as const) {
  test(action + " rechecks a pool caller after a newer post observes a changed " + field, async t => {
    // Isolate the post's directory change from the scheduler's debounced scan after the post.
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t, 1);
    const [claim] = await f.claimTasks(action === "claim_next" ? 0 : 1);
    const worker = f.rows.get(f.state().workerPool!.workers[0].agentId!)!;
    const scans = publishCallerChange(t, f, worker.id, () => {
      if (field === "provider" || field === "model") f.rows.set(worker.id, { ...worker, [field]: "changed" });
      else f.rows.set(worker.id, { ...worker, metadata: { ...worker.metadata, [field]: "changed" } });
    });
    const result = action === "claim_next" ? await f.pull(0)
      : await f.board(action === "update" ? progress(claim) : { action }, worker);
    assert.deepEqual(result, { ok: false, code: "FORBIDDEN_ROLE" });
    assert.equal(scans(), 2);
    assert.equal(f.state().board.tasks[0].status, claim ? "claimed" : "pending");
    assert.equal(f.state().board.claims?.[0]?.version, claim?.version);
  });
}

test("a ticket holder rechecks its binding after a newer post observes a changed provider", async t => {
  const f = await fixture(t, 1, false);
  const [ticket] = (await f.plan("first")).dispatches;
  const worker = await bindTicket(f, ticket);
  success(await f.board({ action: "read" }, worker));
  const scans = publishCallerChange(t, f, worker.id, () => f.rows.set(worker.id, { ...worker, provider: "changed" }));
  assert.deepEqual(await f.board({ action: "read" }, worker), { ok: false, code: "FORBIDDEN_ROLE" });
  assert.equal(scans(), 2);
});

test("a newer valid binding cannot authorize the original invalid scan without rediscovery", async t => {
  const f = await fixture(t, 1);
  const [claim] = await f.claimTasks(1);
  const worker = f.rows.get(claim.agentId)!;
  f.rows.set(worker.id, { ...worker, model: "changed" });
  const scans = publishCallerChange(t, f, worker.id, () => f.rows.set(worker.id, worker));
  const read = success(await f.board({ action: "read" }, worker));
  assert.equal(scans(), 2);
  assert.ok("claimId" in read && read.claimId === claim.claimId);
});

test("a workspace read cannot expire a ticket visible to a newer board read", async t => {
  const f = await fixture(t, 1, false);
  const [ticket] = (await f.plan("first")).dispatches;
  const worker = await bindTicket(f, ticket);
  success(await f.board({ action: "read" }, worker));
  f.rows.delete(worker.id);
  const verify = f.runtime.verifyWorkspaceCommander.bind(f.runtime);
  t.mock.method(f.runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    f.advancePast(ticket.expiresAtMs);
    f.rows.set(worker.id, worker);
    success(await f.board({ action: "read" }));
    return verify(...args);
  }, { times: 1 });
  const snapshot = await f.runtime.getWorkspaceBoardSnapshot(f.paseo, f.root.id);
  assert.equal(snapshot?.state.reservations[0].status, "bound");
  assert.ok(snapshot.agentsById.has(worker.id));
  assert.equal(snapshot.titleDirectory.get(worker.id)?.status, "running");
  assert.equal(snapshot.summary.authoritativeCapacity.totalRunning, 1);
  assert.equal(f.state().reservations[0].status, "bound");
});

test("a pool retirement invalidates a pending scan even without a native ticket", async t => {
  const f = await fixture(t, 1);
  const attempts = beforeBoardLock(f.runtime, async () => {
    success(await f.runtime.planSwarm(f.paseo, f.root, { operationId: "shrink", pool: [{ roleId, count: 0 }],
      expectedVersion: f.state().workerPool!.poolVersion }));
  });
  success(await f.board({ action: "read" }));
  assert.equal(attempts(), 2);
  assert.equal(f.state().workerPool!.workers[0].state, "retired");
});

for (const archived of [false, true]) {
  test("a scan preceding a worker " + (archived ? "archive" : "close") + " must refresh", async t => {
    const f = await fixture(t, 1);
    const worker = f.rows.get(f.state().workerPool!.workers[0].agentId!)!;
    const attempts = beforeBoardLock(f.runtime, async () => {
      f.rows.delete(worker.id);
      await f.runtime.onAgentEnded(f.paseo, worker, archived);
    });
    success(await f.board({ action: "read" }));
    assert.equal(attempts(), 2);
    const view = f.runtime["views"].get(JSON.stringify([f.serverId, f.root.id]))!;
    assert.equal(view.context.agentsById.has(worker.id), false);
  });
}

for (const corrupted of [false, true]) {
  test("a scan preceding a run " + (corrupted ? "reset" : "replacement") + " must refresh", async t => {
    const f = await fixture(t, 1, false);
    if (corrupted) {
      await mkdir(f.directory, { recursive: true });
      await writeFile(join(f.directory, fileName(f.serverId, f.root.id)), "{broken");
      assert.ok((await f.store.ensureLoaded(f.serverId, f.root.id))?.corrupted);
    } else {
      success(await f.store.getOrCreateRun(f.serverId, f.root.id, "initial"));
    }
    const original = f.state().board.runId;
    const attempts = beforeBoardLock(f.runtime, async () => {
      success(corrupted ? await f.store.resetCorruptedRoot(f.serverId, f.root.id, "next")
        : await f.store.getOrCreateRun(f.serverId, f.root.id, "next", { newRun: true }));
    });
    const result = success(await f.board({ action: "read" }));
    assert.equal(attempts(), 2);
    assert.notEqual(result.runId, original);
    assert.equal(result.runId, f.state().board.runId);
  });
}

test("concurrent additive plans issue one ticket per task and retries only replay", async t => {
  const f = await fixture(t, 5, false);
  await f.plan("start");
  const append = () => Promise.all(["one", "two", "three", "four"].map(f.plan));
  const issued = await append();
  assert.equal(new Set(issued.map(row => row.dispatches[0].dispatchId)).size, 4);
  for (const result of await append()) assert.partialDeepStrictEqual(result, { replayed: true, dispatches: [] });
  assert.equal(f.state().reservations.length, 5);
});
