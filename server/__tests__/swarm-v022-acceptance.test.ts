import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { URL, fileURLToPath } from "node:url";
import { z } from "zod";
import * as mini from "zod/v4-mini";
import { swarmBoardInputSchema, swarmPlanInputSchema } from "../swarm-tools.ts";
import { compareModeCeilings, type SwarmModeCapabilityProfile } from "../swarm-mode-ceiling.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { swarmDeliveryKey } from "../../shared/swarm-runtime-state.ts";
import type { SwarmClaim } from "../../shared/swarm-board.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmRuntimeServiceOptions } from "../swarm-runtime.ts";
import { SwarmPersistedRootStateSchema, SwarmStore } from "../swarm-store.ts";

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
const roleId = "backend";
const task = (taskId: string) => ({ roleId, taskId, title: "Review " + taskId, goal: "Inspect the changes" });
const postSpec = (title: string) => ({ roleId, title, goal: "Check " + title });
const pool = (count: number) => [{ roleId, count }];
const scope = { serverId: "local", rootCommanderId: "root", workspaceId: "main" };

function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-acceptance-"));
  const { serverId, workspaceId } = scope;
  const root = {
    id: "root", workspaceId, cwd: directory, status: "idle", provider: "codex", model: "main",
    availableModes: modes, currentModeId: "plan", options: { auto_accept: false },
  };
  type Row = typeof root & SwarmCaller;
  const rows = new Map<string, Row>([[root.id, root]]);
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 8,
    }), poolEnabled: true },
  };
  const options: SwarmRuntimeServiceOptions = {
    directory: join(directory, "state"), homeDir: directory, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: "catalog", providers: [{ provider: "codex", status: "ready" as const, label: "Codex",
        enabled: true, defaultModeId: "plan", modes, controls: [],
        models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }] }],
    }) },
  };
  let store = new SwarmStore(options);
  let runtime = new SwarmRuntimeService({ ...options, store });
  const state = () => store.getState(serverId, root.id)!;
  const queue = new Map<string, { id: string; recipient: string; text: string }>();
  const sent: string[] = [];
  const withdrawals: string[] = [];
  const failures: unknown[] = [];
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
      queue: {
        list: async () => ({ held: false, items: [...queue.values()].filter(item => item.recipient === id) }),
        async withdraw(messageId: string, { timeout }: { timeout: number }) {
          assert.equal(store.isRootLockHeld(), false);
          assert.equal(timeout, 2_000);
          assert.equal(queue.get(messageId)?.recipient, id);
          withdrawals.push(messageId);
          return { withdrawn: queue.delete(messageId) };
        },
      },
      async send(text: string, { messageId }: { messageId: string }) {
        assert.equal(store.isRootLockHeld(), false);
        sent.push(text);
        if (id === root.id) queue.set(messageId, { id: messageId, recipient: id, text });
      },
    };
  }
  const workspace = { id: workspaceId, workspaceDirectory: directory, workspaceKind: "directory",
    projectId: "project", parentWorkspaceId: "", branch: "main", metadata: {} };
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
        try {
          assert.equal(store.isRootLockHeld(), false);
          const request = { workspaceId, metadata: input.metadata, parentAgentId: root.id, config: {
            cwd: directory, provider: root.provider, model: root.model,
            modeId: input.config?.modeId, providerOptions: input.config?.options,
          } };
          await runtime.authorizeCreateBefore(paseo, request);
          const opening = { workspaceId, agentId: input.agentId!, provider: root.provider, cwd: directory,
            labels: input.labels!, metadata: input.metadata!, purpose: "interactive" as const, reason: "create" as const,
            background: false, parentAgentId: root.id,
            capabilities: { tools: true, disabledTools: [], workspaceManage: true, appendSystemPrompt: true, mcpServers: true } };
          const auth = await runtime.authorizeOpenBefore(paseo, opening, { root, parent: root, maxDepth: 2 });
          assert.ok(auth.authorized);
          assert.ok(await auth.recordTools?.());
          rows.set(opening.agentId, { ...root, id: opening.agentId, status: "running", parentAgentId: root.id,
            labels: input.labels, metadata: input.metadata });
          return ref(opening.agentId);
        } catch (error) {
          failures.push(error);
          throw error;
        }
      } } }),
    },
  } as unknown as HostPaseoApi;
  const plan = async (input: unknown) => success(await runtime.planDispatch(paseo, root, input));
  const board = (input: unknown, caller: SwarmCaller = root) => runtime.executeBoardAction(paseo, caller, input);
  const worker = (index = 0) => state().workerPool!.workers[index];
  const agent = (index = 0) => rows.get(worker(index).agentId!)!;
  let seq = 0;
  const pull = async (index = 0) => {
    const result = success(await board({ action: "claim_next", operationId: "pull-" + ++seq,
      expectedVersion: worker(index).workerVersion }, agent(index)));
    assert.ok("claim" in result && result.claim, JSON.stringify(result));
    return result.claim;
  };
  const done = async (claim: SwarmClaim, next = false) => success(await board({
    action: "update", operationId: "done-" + claim.claimId, taskId: claim.taskId, status: "done", claimId: claim.claimId,
    expectedVersion: claim.version, evidence: "verified " + claim.taskId, next,
  }, rows.get(claim.agentId)!));
  return {
    state, plan, board, worker, agent, pull, done, rows, queue, sent, withdrawals, root, settings, paseo,
    get runtime() { return runtime; },
    async restart() {
      await runtime.dispose();
      store = new SwarmStore(options);
      runtime = new SwarmRuntimeService({ ...options, store });
      success(await board({ action: "read" }));
    },
  };
}

// Run existing host, clock and disk fixtures in isolated processes. Require a
// positive TAP result for every selected case, including after a test rename.
const execute = promisify(execFile);
function regression(name: string, file: string, cases: string[]) {
  test(name, async () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const args = ["--test", "--test-reporter=tap"];
    for (const title of cases) args.push("--test-name-pattern=^" + title.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"));
    args.push(fileURLToPath(new URL(file + ".test.ts", import.meta.url)));
    const { stdout } = await execute(process.execPath, args, { env }).catch(error => {
      assert.fail(error.stdout || error.message);
    });
    const passed = stdout.split("\n").filter(line => /^ok \d+ - /.test(line) && !/ # (SKIP|TODO)/i.test(line));
    for (const title of cases) {
      assert.equal(passed.filter(line => line.replace(/^ok \d+ - /, "").startsWith(title)).length, 1, title + "\n" + stdout);
    }
  });
}

test("A01 A02 A10 A24 seven residents keep all available seats busy across 32 + 12 tasks with peerWake off", async t => {
  const f = await fixture(t);
  const batch = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => task(prefix + i));
  const initial = await f.plan({ operationId: "start", tasks: batch(32, "initial"), pool: pool(7) });
  assert.deepEqual(initial.dispatches, []);
  const residents = f.state().workerPool!.workers.map(worker => worker.agentId);
  assert.equal(new Set(residents).size, 7);
  const active = await Promise.all(residents.map((_, i) => f.pull(i)));
  const completed = new Set<string>();
  while (active.length) {
    if (completed.size === 14) {
      const add = { operationId: "append", tasks: batch(12, "extra"), pool: [] };
      assert.deepEqual((await f.plan(add)).dispatches, []);
      assert.equal((await f.plan(add)).replayed, true);
    }
    assert.equal(active.length, Math.min(7, f.state().board.tasks.length - completed.size));
    assert.equal(new Set(active.map(claim => claim.agentId)).size, active.length);
    const claim = active.shift()!;
    assert.equal(completed.has(claim.taskId), false);
    completed.add(claim.taskId);
    const receipt = await f.done(claim, true);
    if ("next" in receipt && receipt.next) {
      assert.equal(receipt.next.agentId, claim.agentId);
      active.push(receipt.next);
    }
  }
  assert.equal(completed.size, 44);
  assert.deepEqual(f.state().workerPool!.workers.map(worker => worker.agentId), residents);
  assert.ok(f.state().board.tasks.every(row => row.status === "done" && row.evidence === "verified " + row.taskId));
  assert.equal(f.state().reservations.length, 0);
  assert.ok(f.sent.length >= 7);
  assert.doesNotMatch(JSON.stringify([initial, f.sent]), /ptm_swarm/);
});

test("A03 A04 A05 overlapping writers wait and replay the original resource denial after release", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "first", pool: pool(2), tasks: [{ ...task("first"), writePaths: ["src/**"] }] });
  const first = await f.pull();
  await f.plan({ operationId: "overlap", pool: [], tasks: [{ ...task("second"), writePaths: ["src/a.ts"] }] });
  const waiting = { action: "claim_next", operationId: "wait", expectedVersion: f.worker(1).workerVersion };
  assert.equal(success(await f.board(waiting, f.agent(1))).status, "WAITING_RESOURCE");
  assert.equal(f.state().board.tasks[1].status, "pending");
  const revision = f.state().board.revision;
  const result = await f.done(first, true);
  assert.ok("next" in result && result.next?.taskId === "second");
  assert.equal(f.state().board.revision, revision + 1);
  await f.done(result.next);
  await f.restart();
  const replay = success(await f.board(waiting, f.agent(1)));
  assert.equal(replay.status, "WAITING_RESOURCE");
  assert.ok("replayed" in replay && replay.replayed);
  assert.equal(success(await f.board({ ...waiting, operationId: "empty",
    expectedVersion: f.worker(1).workerVersion }, f.agent(1))).status, "EMPTY");
});

regression("A02 A03 automatic refill and deferred overlapping paths", "./swarm-scheduler", [
  "seven resident workers continuously consume", "overlapping alias paths queue",
]);
regression("A04 A05 atomic done + next and durable replay of all six negative claim_next outcomes", "./swarm-scheduler", [
  "done and handoff use one receipt", "negative claim_next outcomes",
]);

regression("A06 A07 controls deadline, budget, in-flight scope and one transient retry", "./swarm-host-capabilities", [
  "listControls gets 8000 ms", "subscriber deadlines", "coalescing keys", "identical calls share one transient retry",
]);

test("A08 verified antigravity to codex ceilings compare actual grants", () => {
  const auto: SwarmModeCapabilityProfile = {
    provider: "codex", modeId: "auto", model: "model", networkAccess: false, isUnattended: false,
    autoAccept: true, sandboxMode: "workspace-write", planOnly: false, approvalPolicy: "on-request",
    writableRoots: ["/repo"], disallowedTools: ["Shell"],
  };
  const full: SwarmModeCapabilityProfile = {
    ...auto, modeId: "full-access", networkAccess: true, isUnattended: true,
    approvalPolicy: "never", sandboxMode: "danger-full-access", disallowedTools: [],
  };
  const source = { ...auto, provider: "antigravity" };
  assert.equal(compareModeCeilings(source, full), "exceeded");
  assert.equal(compareModeCeilings({ ...source, modeId: "default", autoAccept: false }, auto), "exceeded");
  assert.equal(compareModeCeilings({ ...source, modeId: "plan", planOnly: true }, auto), "exceeded");
  assert.equal(compareModeCeilings({ ...full, provider: "antigravity" }, auto), "within");
  for (const grant of [{ networkAccess: true }, { writableRoots: ["/other"] }, { disallowedTools: [] },
    { isUnattended: true }, { approvalPolicy: "never" as const }, { sandboxMode: "danger-full-access" as const }]) {
    assert.equal(compareModeCeilings(source, { ...auto, ...grant }), "exceeded", JSON.stringify(grant));
  }
});

regression("A09 A10 workspaceManage gate and no plaintext ticket fallback during authorization failure", "./swarm-worker-dispatch", [
  "worker authorization refuses WORKSPACE_CREATE_UNAUTHORIZED", "same-draft batch shares in-flight probes",
]);

test("scale_pool releases only the surplus uncreated authorization seats and their leases", async t => {
  const f = await fixture(t);
  t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
  await f.plan({ operationId: "start", pool: pool(2), tasks: [task("review")] });
  assert.deepEqual(f.state().workerDispatchJobs?.map(job => job.phase), Array(2).fill("awaiting_authorization"));
  const resize = { ...scope, action: "scale_pool" as const, operationId: "shrink",
    expectedVersion: f.state().workerPool!.poolVersion, pool: pool(1) };
  success(await f.runtime.mutateSwarmPool(f.paseo, f.root, resize));
  const worker = f.worker();
  assert.equal(worker.state, "retired");
  assert.equal(f.worker(1).state, "provisioning");
  assert.deepEqual(f.state().workerPool?.leases.map(lease => lease.status), ["released", "active"]);
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs?.[0], {
    phase: "failed", errorCode: "CANCELLED", workerVersion: worker.workerVersion, preallocatedAgentId: worker.agentId,
  });
  assert.equal(f.state().workerDispatchJobs?.[1].phase, "awaiting_authorization");
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.root, resize)).replayed, true);
  await f.restart();
  assert.equal(f.worker().state, "retired");
  await f.plan({ operationId: "release-rest", pool: pool(0), expectedVersion: f.state().workerPool!.poolVersion });
  assert.ok(f.state().workerPool?.leases.every(lease => lease.status === "released"));
  assert.ok(f.state().workerDispatchJobs?.every(job => job.errorCode === "CANCELLED"));
  assert.equal(f.rows.size, 1);
});

test("scale_pool retires an opening worker after an explicit host refusal before session creation", async t => {
  const f = await fixture(t);
  const ref = f.paseo.workspaces.ref.bind(f.paseo.workspaces);
  const create = t.mock.fn(async () => { throw { code: "MODE_REAPPROVAL_REQUIRED" }; });
  t.mock.method(f.paseo.workspaces, "ref", (id: string) => ({ ...ref(id), agents: { create } }));
  await f.plan({ operationId: "start", pool: pool(1) });
  const worker = f.worker();
  assert.equal(worker.state, "opening");
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs?.[0], {
    phase: "awaiting_authorization", createNonce: null, openedWithSwarmTools: false,
  });
  success(await f.runtime.mutateSwarmPool(f.paseo, f.root, {
    ...scope, action: "scale_pool", operationId: "cancel", expectedVersion: f.state().workerPool!.poolVersion, pool: pool(0),
  }));
  assert.equal(f.worker().state, "retired");
  assert.equal(f.state().workerPool?.leases[0].status, "released");
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs?.[0], {
    phase: "failed", errorCode: "CANCELLED", workerVersion: f.worker().workerVersion, preallocatedAgentId: worker.agentId,
  });
  assert.equal(create.mock.callCount(), 1);
  assert.equal(f.rows.size, 1);
});

for (const action of ["complete_run", "newRun"]) {
  test(action + " settles uncreated authorization placeholders through the store lifecycle", async t => {
    const f = await fixture(t);
    t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
    await f.plan({ operationId: "start", pool: pool(1) });
    const state = f.state();
    assert.equal(state.workerDispatchJobs?.[0].phase, "awaiting_authorization");
    if (action === "complete_run") {
      success(await f.board({ action, operationId: "finish", expectedVersion: state.board.revision }));
      assert.equal(f.state().board.status, "completed");
      assert.equal(f.worker().state, "retired");
      assert.equal(f.state().workerPool?.leases[0].status, "released");
    } else {
      await f.plan({ operationId: "replace", pool: [], tasks: [task("new")], newRun: true });
      assert.notEqual(f.state().board.runId, state.board.runId);
      assert.equal(f.state().workerPool?.workers.length, 0);
    }
    assert.equal(f.rows.size, 1);
  });
}

test("one deterministic worktree refusal stops rescaling and alerts the Root until an explicit retry", async t => {
  const f = await fixture(t);
  const key = JSON.stringify([scope.serverId, scope.rootCommanderId]);
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  const dispatch = t.mock.method(f.runtime["dispatcher"](f.paseo, scope.serverId), "dispatchWorkers");
  const code = "WORKSPACE_CREATE_UNAUTHORIZED";
  const events = () => f.state().journal?.events.filter(event => event.kind === "watchdog_flagged" && event.summary?.includes(code));
  await f.plan({ operationId: "start", pool: pool(1), tasks: [{ ...task("review"), isolation: "worktree" }] });
  assert.equal(f.state().workerDispatchJobs?.[0].errorCode, code);
  for (let i = 0; i < 3; i++) await scheduler.schedule(key);
  assert.equal(dispatch.mock.callCount(), 1);
  assert.equal(f.state().workerPool?.workers.length, 1);
  assert.equal(events()?.length, 1);
  assert.match(events()![0].summary!, /backend/);
  assert.equal(f.state().parentAlerts?.length, 1);
  assert.partialDeepStrictEqual(f.state().parentAlerts![0], {
    kind: "dispatch_failed", lastErrorCode: code, recipientId: f.root.id, taskId: "review",
  });
  await f.runtime["bells"].get(scope.serverId)!.flush(f.root.id, f.root.id);
  assert.equal(f.sent.filter(text => text.includes("缺少创建工作区的权限")).length, 1);
  success(await f.runtime.mutateSwarmPool(f.paseo, f.root, { ...scope, action: "scale_pool", operationId: "retry",
    expectedVersion: f.state().workerPool!.poolVersion, pool: pool(1) }));
  await scheduler.schedule(key);
  assert.equal(dispatch.mock.callCount(), 2);
  assert.equal(events()?.length, 2);
});

test("concurrent scale-only refusals share one role alert and a settings change permits recovery", async t => {
  const f = await fixture(t);
  const key = JSON.stringify([scope.serverId, scope.rootCommanderId]);
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  Object.assign(f.root, { disabledTools: ["create_agent"] });
  await f.plan({ operationId: "start", pool: pool(2) });
  await scheduler.schedule(key);
  const state = f.state();
  assert.deepEqual(state.workerDispatchJobs?.map(job => job.errorCode), ["TOOL_DISABLED", "TOOL_DISABLED"]);
  assert.equal(state.parentAlerts?.length, 1);
  assert.equal(state.parentAlerts?.[0].taskId, state.parentAlerts?.[0].dispatchId);
  assert.equal(state.journal?.events.filter(event => event.summary?.includes("TOOL_DISABLED")).length, 1);
  await f.runtime["bells"].get(scope.serverId)!.flush(f.root.id, f.root.id);
  assert.equal(f.sent.filter(text => text.includes("创建工人的工具已停用")).length, 1);
  Object.assign(f.root, { disabledTools: [] });
  await f.runtime.onSettingsChanged(f.settings, f.settings);
  await scheduler.flush(key);
  assert.equal(f.state().workerPool?.workers.filter(worker => worker.state === "idle").length, 2);
});

for (const resolution of ["cancel_task", "reassign_task", "drop_task"] as const) {
  test(resolution + " atomically revokes an exited worker's claim and clears its assignment", async t => {
    const f = await fixture(t);
    await f.plan({ operationId: "start", pool: pool(1), tasks: [task("review")] });
    const claim = await f.pull();
    const command = (operationId: string) => ({ action: "resolve", resolution, operationId, taskId: claim.taskId,
      expectedVersion: f.state().board.tasks[0].version });
    const live = await f.board(command("live"));
    if (resolution === "cancel_task") {
      success(live);
      assert.ok(f.state().board.tasks[0].cancelRequested);
    } else {
      assert.ok(!live.ok && live.code === "INVALID_TRANSITION");
    }
    assert.equal(f.worker().assignment?.taskId, claim.taskId);
    assert.equal(f.state().board.claims?.length, 1);
    const before = f.worker().workerVersion;
    if (resolution === "drop_task") {
      // A closed row alone can be a sleeping owner. Interrupt an active turn
      // to exercise the host-exit path without archiving the session.
      await f.runtime.onAgentTurnBefore(f.paseo, f.agent(), "interrupted");
      f.agent().status = "closed";
      await f.runtime.onAgentEnded(f.paseo, f.agent());
    } else if (resolution === "cancel_task") f.agent().archivedAt = new Date().toISOString();
    else f.rows.delete(claim.agentId);
    const input = command("revoke");
    const result = success(await f.board(input));
    assert.ok("revokedClaimIds" in result);
    assert.deepEqual(result.revokedClaimIds, [claim.claimId]);
    assert.equal(f.state().board.claims?.length, 0);
    assert.equal(f.worker().assignment, null);
    assert.equal(f.worker().state, resolution === "drop_task" ? "idle" : "retired");
    assert.ok(f.worker().workerVersion > before);
    assert.equal(f.state().workerPool?.leases[0].status, "released");
    assert.equal(f.state().board.tasks[0].status, resolution === "reassign_task" ? "pending" : "failed");
    const { reconciled, corrupted, ...persisted } = f.state();
    SwarmPersistedRootStateSchema.parse(persisted);
    if (resolution === "reassign_task") {
      await f.runtime["scheduler"](f.paseo, scope.serverId).flush();
      assert.equal((await f.pull(1)).taskAttempt, 2);
    }
    const replay = success(await f.board(input));
    assert.ok("replayed" in replay && replay.replayed);
  });
}

test("cancel_task waits for all collaborative claims before revoking the remaining assignments", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(2), tasks: [
    { ...task("review"), claimMode: "collaborative", maxParticipants: 2, settlement: "all" },
  ] });
  await f.pull();
  await f.pull(1);
  f.agent().archivedAt = new Date().toISOString();
  const cancel = (operationId: string) => f.board({ action: "resolve", resolution: "cancel_task", operationId,
    taskId: "review", expectedVersion: f.state().board.tasks[0].version });
  success(await cancel("one"));
  assert.equal(f.state().board.claims?.length, 2);
  assert.ok(f.worker().assignment && f.worker(1).assignment);
  f.rows.delete(f.agent(1).id);
  success(await cancel("both"));
  assert.equal(f.state().board.claims?.length, 0);
  assert.ok(f.state().workerPool?.workers.every(worker => !worker.assignment && worker.state === "retired"));
});

test("A12 reject same-workspace writers even with disjoint slots before launching any worker", async t => {
  const f = await fixture(t);
  for (const [index, writes] of [
    { writePaths: ["src"] }, { claimScopes: ["src"] },
    { slots: [{ writePaths: ["a.ts"] }, { writePaths: ["b.ts"] }] },
  ].entries()) {
    const result = await f.runtime.planSwarm(f.paseo, f.root, {
      operationId: "unsafe-" + index, pool: pool(2),
      tasks: [{ ...task("joint"), claimMode: "collaborative", maxParticipants: 2, settlement: "all", ...writes }],
    });
    assert.equal(result.ok, false);
    assert.equal(f.rows.size, 1);
  }
});

regression("A13 A14 isolated worktree writers and claimId lock ownership", "../../shared/__tests__/swarm-assignment", [
  "2A gates shared writes", "worktree file claims follow",
]);
regression("A14 independent release for identical relative paths", "./swarm-claims-v022", [
  "two seats hold the same relative file",
]);

for (const settlement of ["all", "quorum", "review"] as const) {
  test("A11 A15 A16 " + settlement + " settlement, seat retry and whole-task return", async t => {
    const f = await fixture(t);
    const spec = { ...task("joint"), claimMode: "collaborative", maxParticipants: 2, settlement,
      ...(settlement === "quorum" && { quorum: 1 }) };
    await f.plan({ operationId: "joint", tasks: [spec], pool: pool(2) });
    const first = await f.pull();
    const second = await f.pull(1);
    const current = () => f.state().board.tasks[0];
    await f.done(first);
    if (settlement === "quorum") {
      const { evidence, version } = current();
      assert.equal(current().status, "done");
      success(await f.board({ action: "update", status: "done", taskId: "joint", claimId: second.claimId,
        evidence: "late evidence", operationId: "late", expectedVersion: second.version }, f.agent(1)));
      assert.equal(current().evidence, evidence);
      assert.equal(current().version, version);
      assert.equal(current().lateProposals.length, 1);
      assert.match(JSON.stringify(current().lateProposals), /late evidence/);
    } else {
      assert.notEqual(current().status, "done");
      await f.done(second);
      if (settlement === "review") {
        assert.equal(current().status, "blocked");
        success(await f.board({ action: "resolve", resolution: "settle_task", taskId: "joint",
          operationId: "review", expectedVersion: current().version, evidence: "Reviewed both reports" }));
      }
    }
    assert.equal(current().status, "done");
    const back = { action: "send_back", taskId: "joint", attempt: 1, feedback: "Repeat the checks" };
    success(await f.board({ ...back, operationId: "seat", expectedVersion: current().version, claimId: first.claimId }));
    assert.equal(current().attempt, 1);
    assert.deepEqual(current().slots!.map(slot => slot.slotAttempt), [2, 1]);
    const replacement = await f.pull();
    assert.equal(replacement.slotAttempt, 2);
    await f.done(replacement);
    success(await f.board({ ...back, operationId: "whole", expectedVersion: current().version }));
    assert.equal(current().attempt, 2);
    assert.ok(current().slots!.every(slot => !slot.claimId));
  });
}

test("A17 A18 default scoped posting and explicit proposals survive cold approval and rejection", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", tasks: [{ ...task("origin"), writePaths: ["src/**"] }], pool: pool(1) });
  const claim = await f.pull();
  const base = { claimId: claim.claimId, expectedVersion: claim.version };
  success(await f.board({ ...base, action: "post_tasks", operationId: "paths", tasks: [
    postSpec("read"), { ...postSpec("inside"), writePaths: ["src/file"] }, { ...postSpec("outside"), writePaths: ["lib/file"] },
  ] }, f.agent()));
  success(await f.board({ ...base, action: "propose_tasks", operationId: "manual", tasks: [postSpec("manual")] }, f.agent()));
  await f.restart();
  const children = f.state().board.tasks.slice(1);
  assert.deepEqual(children.map(row => row.approvalState),
    ["approved", "approved", "proposed", "proposed"]);
  for (const row of children) {
    assert.equal(row.originClaimId, claim.claimId);
    if (row.approvalState !== "proposed") continue;
    const allow = row.title === "manual";
    const decision = { ...scope, taskId: row.taskId, operationId: "decide-" + row.taskId,
      expectedVersion: row.version, decision: allow ? "approve_task" as const : "reject_task" as const };
    assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.agent(), decision)).mode, "rejected");
    assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, decision)).mode, "applied");
    assert.equal(f.state().board.tasks.find(item => item.taskId === row.taskId)?.approvalState,
      allow ? "approved" : "rejected");
  }
});

test("A19 A20 disk restart preserves 4 per batch, 8 per origin, 16 per worker and 32 pending", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", tasks: Array.from({ length: 6 }, (_, i) => task("origin-" + i)), pool: pool(3) });
  for (let i = 0; i < 6; i++) {
    const worker = Math.floor(i / 3);
    const claim = await f.pull(worker);
    const post = (id: string, size: number, action = "propose_tasks") => f.board({
      action, claimId: claim.claimId, expectedVersion: claim.version, operationId: id,
      tasks: Array.from({ length: size }, (_, j) => postSpec(id + "-" + j)),
    }, f.agent(worker));
    async function denied(id: string, action?: string) {
      const result = await post(id, 1, action);
      assert.ok(!result.ok && result.code === "POSTING_LIMIT_EXCEEDED", JSON.stringify(result));
    }
    if (i === 0) assert.equal((await post("oversized", 5)).ok, false);
    if (i === 2 || i === 5) {
      await f.restart();
      await denied("worker-" + i, "post_tasks");
    } else {
      success(await post("first-" + i, 4));
      success(await post("second-" + i, 4));
      await f.restart();
      await denied("origin-limit-" + i, "post_tasks");
    }
    await f.done(claim);
  }
  assert.equal(f.state().board.tasks.filter(row => row.approvalState === "proposed").length, 32);
  await f.plan({ operationId: "fresh", tasks: [task("fresh")], pool: [] });
  const fresh = await f.pull(2);
  const extra = { operationId: "overflow", claimId: fresh.claimId, expectedVersion: fresh.version, tasks: [postSpec("extra")] };
  const rejected = await f.board({ action: "propose_tasks", ...extra }, f.agent(2));
  assert.ok(!rejected.ok && rejected.code === "POSTING_LIMIT_EXCEEDED");
  success(await f.board({ ...extra, action: "post_tasks", operationId: "within" }, f.agent(2)));
});

// The full task spec at the policy boundary includes worktree and privilege requests.
regression("A18 worktree and lead requests require approval", "../../shared/__tests__/swarm-task-pool", [
  "scoped posting derives its authority",
]);

test("A20 a third posting generation is denied after restarting with a depth-two assignment", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "generation", tasks: [task("origin")], pool: pool(3) });
  for (let depth = 0; depth <= 2; depth++) {
    const claim = await f.pull(depth);
    assert.equal(f.state().board.tasks[depth].postingDepth, depth);
    await f.restart();
    const result = await f.board({ action: "post_tasks", claimId: claim.claimId, expectedVersion: claim.version,
      operationId: "post-" + depth, tasks: [postSpec("child-" + depth)] }, f.agent(depth));
    if (depth < 2) success(result);
    else assert.ok(!result.ok && result.code === "POSTING_LIMIT_EXCEEDED", JSON.stringify(result));
  }
  assert.equal(f.state().board.tasks.length, 3);
});

regression("A19 A20 A21 posting depth 2, run limit 128, pending quota and unified wait cycles", "../../shared/__tests__/swarm-task-pool", [
  "persistent quotas cap batch", "pending proposals cap at 32", "post and wait validates",
]);

for (const peerWake of [false, true]) {
  for (const next of [false, true]) {
    test("final resident completion wakes the Commander once without Stall, peerWake=" + peerWake + ", next=" + next, async t => {
      const f = await fixture(t);
      f.settings.swarmMode.peerWake = peerWake;
      await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("final")] });
      const claim = await f.pull();
      await f.done(claim, next);
      assert.equal(f.worker().state, "idle");
      assert.equal(f.worker().assignment, null);
      assert.equal(f.state().board.claims?.length, 0);
      assert.equal(f.state().reservations.length, 0);
      const pending = f.state().pendingNotifications?.filter(item => !item.needsResync && item.wakeReason === "completion");
      assert.partialDeepStrictEqual(pending, [{ actorAgentId: claim.agentId, taskId: "final", attempt: 1, peerWakeRequired: false }]);
      const deadline = Date.now() + 3_000;
      while (!f.queue.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(f.queue.size, 1, JSON.stringify(f.state().journal?.events.slice(-5)));
      const [wake] = f.queue.values();
      assert.equal(wake.recipient, f.root.id);
      assert.match(wake.text, /final.*已完成/);
      await f.runtime.flush();
      const replay = await f.done(claim, next);
      assert.ok("replayed" in replay && replay.replayed);
      const events = f.state().journal!.events.filter(event => event.wakeReason === "completion");
      assert.equal(events.length, 1);
      assert.partialDeepStrictEqual(events[0], {
        actorAgentId: claim.agentId, targetAgentId: f.root.id, taskId: "final", deliveryStatus: "queued",
      });
      assert.ok(!f.state().journal!.events.some(event => event.wakeReason === "stall"));
      assert.ok(!f.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === "completion"));
    });
  }
}

test("pool completion immediately assigns an unlocked dependency to another idle resident during handoff", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  await f.plan({ operationId: "fork", pool: pool(2), tasks: [
    task("origin"), { ...task("next"), dependsOn: ["origin"] }, { ...task("parallel"), dependsOn: ["origin"] },
  ] });
  const first = await f.pull();
  f.agent(1).status = "idle";
  const receipt = await f.done(first, true);
  assert.ok("next" in receipt && receipt.next?.taskId === "next");
  const deadline = Date.now() + 3_000;
  const queued = () => f.state().journal!.events.find(event => event.wakeReason === "dependency" &&
    event.taskId === "parallel" && event.deliveryStatus === "queued");
  while (!queued() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.worker(1).assignment?.taskId, "parallel");
  assert.equal(queued()?.targetAgentId, f.agent(1).id);
  assert.equal(f.queue.size, 0);
});

test("an atomic dependency handoff reports the downstream completion to the Commander", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  await f.plan({ operationId: "chain", pool: pool(1), tasks: [task("origin"), { ...task("downstream"), dependsOn: ["origin"] }] });
  const receipt = await f.done(await f.pull(), true);
  assert.ok("next" in receipt && receipt.next?.taskId === "downstream");
  assert.ok(!f.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === "completion"));
  await f.done(receipt.next, true);
  await f.runtime["bells"].get(scope.serverId)!.flush(f.root.id, f.root.id);
  assert.deepEqual(f.state().journal!.events.filter(event => event.wakeReason === "completion")
    .map(event => [event.taskId, event.deliveryStatus]), [["downstream", "queued"]]);
  assert.equal(f.queue.size, 1);
});

function pendingCompletions(f: Awaited<ReturnType<typeof fixture>>) {
  return f.state().pendingNotifications?.filter(item => !item.needsResync && item.wakeReason === "completion") ?? [];
}

for (const read of ["task", "events", "none"]) {
  test("an independent completion follows its own event across done + next, read=" + read, async t => {
    const f = await fixture(t);
    f.settings.swarmMode.peerWake = false;
    await f.plan({ operationId: "fork", pool: pool(1), tasks: [task("finished"), task("unrelated")] });
    const first = await f.pull();
    const receipt = await f.done(first, true);
    assert.ok("next" in receipt && receipt.next?.taskId === "unrelated");
    const event = f.state().journal!.events.find(row => row.kind === "status_changed" && row.toStatus === "done")!;
    assert.ok(event.seq < f.state().journal!.seq);
    assert.partialDeepStrictEqual(pendingCompletions(f), [{
      taskId: "finished", actorAgentId: first.agentId, fromSeq: event.seq, throughSeq: event.seq,
    }]);
    if (read === "task") success(await f.board({ action: "read", taskId: "finished" }));
    if (read === "events") success(await f.board({ action: "events", afterSeq: event.seq - 1, limit: 1 }));
    const bell = f.runtime["bells"].get(scope.serverId)!;
    await bell.flush(f.root.id, f.root.id);
    assert.equal(f.queue.size, Number(read === "none"));
    if (read === "none") {
      const [wake] = f.queue.values();
      assert.match(wake.text, /finished 已完成/);
      assert.doesNotMatch(wake.text, /unrelated/);
    }
    assert.deepEqual(pendingCompletions(f), []);
    assert.ok("replayed" in await f.done(first, true));
    assert.deepEqual(pendingCompletions(f), []);
  });
}

for (const change of ["blocked", "failed", "mention"]) {
  test("a Commander wake includes an earlier completion alongside a " + change, async t => {
    const f = await fixture(t);
    f.settings.swarmMode.peerWake = true;
    await f.plan({ operationId: "launch", pool: pool(2), tasks: [task("ready"), task("other"), task("later")] });
    const first = await f.pull();
    const second = await f.pull(1);
    await f.done(first);
    if (change === "mention") {
      success(await f.board({ action: "post", taskId: second.taskId, messageKind: "mention", toAgentId: f.root.id,
        body: "Need help", operationId: "mention" }, f.agent(1)));
    } else {
      success(await f.board({ action: "update", taskId: second.taskId, claimId: second.claimId, status: change,
        expectedVersion: second.version, blocker: "Need help", operationId: change }, f.agent(1)));
    }
    const bell = f.runtime["bells"].get(scope.serverId)!;
    await bell.flush(f.root.id, f.root.id);
    assert.equal(f.queue.size, 1);
    const [wake] = f.queue.values();
    assert.match(wake.text, /ready 已完成/);
    assert.match(wake.text, /other/);
    assert.deepEqual(pendingCompletions(f), []);
    assert.ok(!f.state().parentAlerts?.some(item => item.status === "pending"));
  });
}

test("a collaborative return invalidates the whole completion even when its task attempt stays the same", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "launch", pool: pool(2), tasks: [
    { ...task("joint"), claimMode: "collaborative", maxParticipants: 2, settlement: "all" }, task("other"),
  ] });
  const first = await f.pull();
  const second = await f.pull(1);
  await f.done(first);
  assert.deepEqual(pendingCompletions(f), []);
  await f.done(second);
  assert.equal(pendingCompletions(f).length, 1);
  success(await f.board({ action: "send_back", taskId: "joint", claimId: first.claimId,
    feedback: "Revise", operationId: "return", attempt: 1, expectedVersion: f.state().board.tasks[0].version }));
  assert.equal(f.state().board.tasks[0].attempt, 1);
  assert.deepEqual(pendingCompletions(f), []);
  await f.done(await f.pull());
  assert.equal(pendingCompletions(f).length, 1);
  await f.runtime["bells"].get(scope.serverId)!.flush(f.root.id, f.root.id);
  const [wake] = f.queue.values();
  assert.equal(wake.text.match(/joint 已完成/g)?.length, 1);
});

async function directedRequests(t: TestContext) {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = true;
  await f.plan({ operationId: "launch", pool: pool(2), tasks: [task("first"), task("second")] });
  const claims = [await f.pull(0), await f.pull(1)];
  const requests: number[] = [];
  for (const [index, claim] of claims.entries()) {
    success(await f.board({
      action: "post", messageKind: "mention", toAgentId: f.root.id, taskId: claim.taskId,
      operationId: "mention-" + index, expectedVersion: f.state().board.tasks.find(row => row.taskId === claim.taskId)!.version,
      body: "Please check " + claim.taskId,
    }, f.agent(index)));
    requests.push(f.state().journal!.events.findLast(event => event.kind === "message_posted")!.seq);
  }
  await f.runtime["bells"].get(scope.serverId)!.flush(f.root.id, f.root.id);
  const { runId, generation } = f.state().board;
  const key = swarmDeliveryKey({ runId, generation, rootCommanderId: f.root.id });
  const cursor = () => f.state().deliveryState![key];
  assert.deepEqual(cursor().unreadRequestSeqs, requests);
  return { f, claims, requests, cursor };
}

test("paged events acknowledge only returned requests across gaps, not a kind filter or the journal head", async t => {
  const { f, requests, cursor } = await directedRequests(t);
  const [first, second] = requests;
  success(await f.board({ action: "events", kind: "message_posted", afterSeq: first - 1 }));
  assert.deepEqual(cursor().unreadRequestSeqs, [first, second]);
  const page = success(await f.board({ action: "events", afterSeq: first - 1, limit: 1 }));
  assert.ok("events" in page);
  assert.deepEqual(page.events.map(event => event.seq), [first]);
  assert.ok(cursor().lastReadSeq <= first);
  assert.deepEqual(cursor().unreadRequestSeqs, [second]);
  assert.equal(cursor().firstUnreadRequestSeq, second);
  success(await f.board({ action: "events", afterSeq: first }));
  assert.equal(cursor().firstUnreadRequestSeq, undefined);
  assert.equal(cursor().unreadRequestSeqs, undefined);
});

for (const next of [false, true]) {
  test("read receipts follow the selected task and completion clears the remaining request, next=" + next, async t => {
    const { f, claims, requests, cursor } = await directedRequests(t);
    success(await f.board({ action: "read", taskId: claims[1].taskId }));
    assert.deepEqual(cursor().unreadRequestSeqs, [requests[0]]);
    assert.equal(cursor().firstUnreadRequestSeq, requests[0]);
    await f.done(claims[0], next);
    assert.equal(cursor().firstUnreadRequestSeq, undefined);
    assert.equal(cursor().unreadRequestSeqs, undefined);
    assert.notEqual(f.state().board.tasks.find(task => task.taskId === claims[1].taskId)?.status, "done");
  });
}

test("resolved blockers retire the busy Commander's indexed alert, fallback and directed request before idle", async t => {
  const { f, claims, requests, cursor } = await directedRequests(t);
  const [claim] = claims;
  f.queue.clear();
  await f.runtime.onAgentTurnBefore(f.paseo, f.root, "busy");
  success(await f.board({
    action: "update", operationId: "block", taskId: claim.taskId, status: "blocked", claimId: claim.claimId,
    expectedVersion: claim.version, blocker: "Waiting for the Commander",
  }, f.agent()));
  const alert = f.state().criticalAlerts?.find(alert => alert.taskId === claim.taskId);
  assert.ok(alert);
  assert.equal(f.state().journal!.events.find(event => event.seq === alert.eventSeq)?.summary, "TASK_BLOCKED");
  const blocked = f.state().board.tasks.find(task => task.taskId === claim.taskId)!;
  success(await f.board({ action: "resolve", operationId: "resume", taskId: claim.taskId,
    resolution: "unblock_task", expectedVersion: blocked.version }));
  assert.equal(f.state().board.tasks.find(task => task.taskId === claim.taskId)?.status, "in_progress");
  assert.deepEqual(cursor().unreadRequestSeqs, [requests[1]]);
  assert.equal(cursor().firstUnreadRequestSeq, requests[1]);
  assert.deepEqual(f.state().criticalAlerts, []);
  assert.ok(!f.state().pendingNotifications?.some(item => !item.needsResync && item.escalation === "TASK_BLOCKED"));
  assert.ok(f.state().journal!.events.some(event => event.taskId === claim.taskId && event.summary === "STALE_INTENT"));
  await f.runtime.onAgentTurnAfter(f.paseo, f.root, "busy", "completed");
  await f.runtime["bells"].get(scope.serverId)!.flush(f.root.id, f.root.id);
  assert.ok(!f.sent.some(text => text.includes("任务受阻")));
});

for (const trigger of ["drop_task", "archive", "root-archive", "read"]) {
  test(trigger === "read" ? "A22 queued TURN_FAILED survives read and is withdrawn on its event"
    : "A22 queued TURN_FAILED is withdrawn on " + trigger, async t => {
    const f = await fixture(t);
    await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("fault")] });
    const agent = f.agent();
    await f.runtime.onAgentTurnBefore(f.paseo, agent, "turn-a");
    const claim = await f.pull();
    await f.runtime.onAgentTurnAfter(f.paseo, agent, "turn-a", "failed");
    const deadline = Date.now() + 3_000;
    while (!f.queue.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const [queued] = f.queue.values();
    assert.ok(queued, JSON.stringify(f.state().parentAlerts));
    assert.match(queued.text, /这一轮失败了/);
    if (trigger === "drop_task") {
      agent.status = "closed";
      success(await f.board({ action: "resolve", resolution: "drop_task", taskId: claim.taskId,
        expectedVersion: f.state().board.tasks[0].version, attempt: 1, operationId: "drop" }));
    } else if (trigger.endsWith("archive")) {
      const archived = trigger === "archive" ? agent : f.root;
      Object.assign(archived, { status: "archived", archivedAt: new Date().toISOString() });
      await f.runtime.onAgentEnded(f.paseo, archived, true);
    } else {
      success(await f.board({ action: "read" }));
      const alert = f.state().parentAlerts?.find(item => item.messageId === queued.id);
      assert.ok(alert?.queuedReceiptPending && alert.throughSeq);
      assert.equal(f.queue.has(queued.id), true);
      assert.deepEqual(f.withdrawals, []);
      const page = success(await f.board({ action: "events", afterSeq: alert.throughSeq - 1 }));
      assert.ok("events" in page && page.events.some(event =>
        event.seq === alert.throughSeq && event.summary === "TURN_FAILED" && event.taskId === claim.taskId));
    }
    const withdrawnBy = Date.now() + 2000;
    while (f.queue.has(queued.id) && Date.now() < withdrawnBy) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(f.withdrawals, [queued.id]);
    assert.equal(f.queue.has(queued.id), false);
  });
}

test("A23 same role and title reopen exactly once while an explicit dropped ID stays reserved", async t => {
  const f = await fixture(t);
  const spec = { roleId, title: "Check parser", goal: "Check parser behavior" };
  const plan = { tasks: [spec], pool: [] };
  await f.plan({ ...plan, operationId: "original" });
  const original = f.state().board.tasks[0];
  success(await f.board({ action: "resolve", resolution: "drop_task", taskId: original.taskId,
    expectedVersion: original.version, attempt: original.attempt, operationId: "drop" }));
  const duplicate = await f.runtime.planSwarm(f.paseo, f.root, { operationId: "explicit", pool: [],
    tasks: [{ ...spec, taskId: original.taskId }] });
  assert.ok(!duplicate.ok && "hint" in duplicate);
  assert.match(String(duplicate.hint), /Duplicate taskId/);
  const reopen = { ...plan, operationId: "reopen" };
  const receipt = await f.plan(reopen);
  const [old, current] = f.state().board.tasks;
  assert.equal(old.dropped, true);
  assert.notEqual(current.taskId, old.taskId);
  assert.equal(current.status, "pending");
  await f.restart();
  const retry = await f.plan(reopen);
  assert.equal(retry.replayed, true);
  assert.equal(retry.revision, receipt.revision);
  assert.deepEqual(f.state().board.tasks.map(row => row.taskId), [original.taskId, current.taskId]);
});

regression("A24 assignment wakes authenticated idle workers with peerWake disabled", "./swarm-doorbell-v022", [
  "peerWake off admits authenticated assignments",
]);
regression("A25 A26 independent claim watchdog and idle worker scheduling", "./swarm-watchdog-v022", [
  "each participant owns its 180s", "a verified idle worker triggers scheduling",
]);
regression("A26 Stall calls triggerScheduler before sending a Commander reminder", "./swarm-v022-integration", [
  "fanout + pool and Stall trigger scheduling",
]);
regression("A27 four inactive prompt digests, two sync fingerprints and SETTINGS_VERSION 10", "../../shared/__tests__/swarm-v022-baseline", [
  "inactive Swarm preserves", "settings v10 keeps",
]);

test("A28 both MCP tools stay inline below 4096 UTF-8 bytes in both zod/v4-mini drafts", t => {
  for (const [name, schema] of Object.entries({ board: swarmBoardInputSchema, plan: swarmPlanInputSchema })) {
    for (const target of ["draft-7", "draft-2020-12"] as const) {
      for (const io of ["input", "output"] as const) {
        const document = mini.toJSONSchema(schema, { target, io });
        assert.deepEqual(document, z.toJSONSchema(schema, { target, io }));
        const wire = JSON.stringify(document);
        const size = Buffer.byteLength(wire);
        t.diagnostic([name, target, io, size].join(" "));
        assert.ok(size < 4096);
        assert.doesNotMatch(wire, /\$ref|\$defs|\\[pP]\{/);
      }
    }
  }
});

regression("A29 inclusive 512 KiB private and 2 MiB total limits, fail closed on writer contention", "./swarm-store-v022", [
  "384 KiB warns", "the directory lease blocks", "loss of ownership before rename",
]);
regression("A30 offline 0.21.2 and 0.21.0 downgrade rejects UNREPRESENTABLE_COLLABORATION", "./swarm-snapshot-compat", [
  "frozen 0.21 readers", "offline projection chooses", "a failed or redacted collaboration",
]);
regression("A30 unnegotiated board_detail and changes retain strict v0.21.2 keys", "./rpc", [
  "an active pool serves strict v0.21 pages",
]);
