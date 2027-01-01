import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { buildPendingSwarmTask, createSwarmBoard, SwarmTaskInputSchema } from "../../shared/swarm-board.ts";
import { collectWorkerSlots } from "../../shared/swarm-capacity.ts";
import { buildSwarmModeTogglePatch, computeSwarmGeneration, resolveSwarmModeState } from "../../shared/swarm-mode.ts";
import { parseSwarmWorkerMarkers, SWARM_LABEL_KEYS, SWARM_METADATA_KEYS } from "../../shared/swarm-scope.ts";
import { SwarmWorkerPoolSchema, type WorkerLease } from "../../shared/swarm-worker-pool.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import {
  consumeSwarmCreate, swarmDispatchGenerations, swarmOpenReceipt, SwarmDispatchCoordinator, SWARM_LAUNCH_DIGEST_KEY,
  type SwarmDispatchContext,
} from "../swarm-dispatch.ts";
import { digest, probeSwarmDispatch, SWARM_WORKSPACE_RECEIPT_KEY, workspaceRequestDigest } from "../swarm-dispatch-recovery.ts";
import { agentMessageItem } from "./test-helpers.ts";
import { modeCapabilityProfile, type SwarmCrossProviderOptions } from "../swarm-mode-ceiling.ts";
import { SwarmStore, type SwarmRootRuntimeState } from "../swarm-store.ts";
import {
  stageSwarmWorkerDispatch, swarmWorkerDispatchIdentity, SwarmWorkerDispatchJobSchema,
  type SwarmWorkerDispatchPort, type SwarmWorkerDispatchStage, type SwarmWorkerDispatchState,
} from "../swarm-worker-dispatch.ts";
import { WorkspaceClaimCoordinator } from "../workspace-claim-coordinator.ts";

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
const modes = [{ id: "plan", label: "Plan", isUnattended: false }, { id: "admin", label: "Admin", isUnattended: true }];
const security = {
  sandbox_mode: "read-only", approval_policy: "on-request", auto_accept: false, plan_mode: true, network_access: false,
};
const scope = { serverId: "worker-host", rootCommanderId: "root", runId: "run", generation: 1 };
const { serverId, rootCommanderId } = scope;
const model = "test";
const roleId = "backend";
const presetId = "team";

function fixture(t: TestContext, directory = process.cwd()) {
  const clock = { now: 1000 };
  const initial = createSwarmBoard({ ...scope, nowMs: clock.now });
  assert.ok(initial.ok);
  const root: SwarmRootRuntimeState = {
    serverId, rootCommanderId, version: 1, runGeneration: 1, configGeneration: "cfg",
    board: { ...initial.board, poolProtocol: 1 }, reservations: [], reconciled: true, corrupted: false, updatedAtMs: clock.now,
  };
  let state: SwarmWorkerDispatchState = {
    workerPool: { ...scope, poolVersion: 0, desiredByRole: { backend: 16 }, workers: [], leases: [] },
    workerDispatchJobs: [],
  };
  const current = (index = 0) => state.workerDispatchJobs[index];
  const tools = { tools: true, disabledTools: [] as string[], workspaceManage: true, appendSystemPrompt: true, mcpServers: true };
  const member = { provider: "codex", model, modeId: "plan", thinkingOptionId: "", features: {} };
  const context: SwarmDispatchContext & SwarmCrossProviderOptions = {
    member, configured: member, configGeneration: "cfg", projectId: "project", presetId, callerCwd: directory,
    getAgentCapabilities: () => tools, getDesktopProtectedAgentIds: () => new Set(),
  };
  const port: SwarmWorkerDispatchPort = {
    getState: () => state,
    async mutateRoot(server, commander, update) {
      assert.deepEqual([server, commander], [serverId, rootCommanderId]);
      const next = update(state);
      if (!next) return false;
      faults.beforeSave(next);
      state = JSON.parse(JSON.stringify(next));
      return true;
    },
    resolveContext: async () => context,
  };
  const principal = {
    provider: "codex", model, workspaceId: "main", cwd: directory, status: "idle", currentModeId: "plan",
    availableModes: modes, options: security,
  };
  const agents = new Map<string, Record<string, unknown>>([
    ["root", { ...principal, id: "root" }], ["lead", { ...principal, id: "lead", parentAgentId: "root" }],
  ]);
  const workspaces = new Map([["main", {
    id: "main", workspaceKind: "directory", workspaceDirectory: directory, projectId: "project", parentWorkspaceId: "", branch: "main",
    baseBranch: "", metadata: {} as Record<string, unknown>,
  }]]);
  const requests: Create[] = [];
  const sends: string[] = [];
  const queues = new Set<string>();
  const confirmed = new Set<string>();
  const probes: string[] = [];
  const hooks: boolean[] = [];
  const controls: string[] = [];
  const workspaceRequests: string[] = [];
  const faults = {
    beforeSave: (_next: SwarmWorkerDispatchState) => {},
    refresh: async (id: string): Promise<unknown> => agents.has(id) ? { agent: agents.get(id) } : null,
    beforeCreate: async () => {},
    afterCreate: async (_agent: Record<string, unknown>) => {},
    onSend: async (_messageId: string) => {},
    onControls: async () => {},
    skipOpen: false, queueUnavailable: false, loseWorkspaceReceipt: false,
  };
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      refresh: () => faults.refresh(id),
      queue: { async list() {
        probes.push(id);
        if (faults.queueUnavailable) throw new Error("offline");
        return { items: [...queues].map(id => ({ id })) };
      } },
      timeline: { refetch: async () => ({
        projection: "projected", agentId: id, entries: [...confirmed].map(messageId => ({
          item: agentMessageItem(messageId, rootCommanderId),
        })),
      }) },
      async send(_text: string, { messageId }: { messageId: string }) {
        const job = state.workerDispatchJobs.find(item => item.preallocatedAgentId === id)!;
        assert.equal(job.inFlightMessageId, messageId);
        sends.push(messageId);
        await faults.onSend(messageId);
      },
    };
  }
  function workspace(workspaceId: string) {
    return {
      id: workspaceId, refresh: async () => workspaces.get(workspaceId),
      agents: { async create(input: Create) {
        requests.push(input);
        await faults.beforeCreate();
        const job = state.workerDispatchJobs.find(item => item.preallocatedAgentId === input.agentId)!;
        const nonce = String(input.metadata?.[SWARM_METADATA_KEYS.createNonce]);
        const cwd = workspaces.get(workspaceId)!.workspaceDirectory;
        const request = { workspaceId, metadata: input.metadata, config: {
          cwd, provider: member.provider, model, modeId: input.config?.modeId, providerOptions: input.config?.options,
        } };
        const open = { workspaceId, agentId: input.agentId!, provider: member.provider, cwd, labels: input.labels!,
          metadata: input.metadata!, purpose: "interactive" as const, reason: "create" as const, background: false, capabilities: tools };
        hooks.push(!swarmOpenReceipt(nonce, job, open));
        hooks.push(!consumeSwarmCreate(nonce, job, { ...request, config: { ...request.config, modeId: "wrong" } }));
        hooks.push(!consumeSwarmCreate(nonce, job, { ...request, metadata: {
          ...request.metadata, [SWARM_LAUNCH_DIGEST_KEY]: "wrong",
        } }));
        hooks.push(consumeSwarmCreate(nonce, job, request));
        hooks.push(!consumeSwarmCreate(nonce, job, request));
        hooks.push(!swarmOpenReceipt(nonce, job, { ...open, agentId: "other" }));
        if (!faults.skipOpen) {
          const receipt = swarmOpenReceipt(nonce, job, open);
          hooks.push(await receipt?.() === true);
          hooks.push(await receipt?.() === false);
          hooks.push(!swarmOpenReceipt(nonce, job, open));
        }
        const agent = { ...principal, id: input.agentId, provider: member.provider, workspaceId, cwd,
          parentAgentId: input.parent, labels: input.labels, metadata: input.metadata };
        agents.set(input.agentId!, agent);
        await faults.afterCreate(agent);
        return ref(input.agentId!);
      } },
    };
  }
  const paseo = {
    agents: { ref, list: async () => ({ entries: [], pageInfo: { nextCursor: null } }) },
    providers: {
      waitForReady: async () => ({ entries: ["codex", "other"].map(provider => ({
        provider, status: "ready", modes, defaultModeId: "plan", models: [{ id: model }],
      })) }),
      async listControls({ provider, providerOptions }: { provider: string; providerOptions?: unknown }) {
        controls.push(providerOptions ? "target" : "principal");
        await faults.onControls();
        return { provider: provider.split("/")[0], controls: [], options: security };
      },
    },
    workspaces: {
      ref: workspace, list: async () => ({ entries: [...workspaces.values()], pageInfo: { nextCursor: null } }),
      async create(request: { idempotencyKey: string; metadata: Record<string, unknown> }) {
        workspaceRequests.push(request.idempotencyKey);
        workspaces.get("tree")!.metadata = request.metadata;
        if (faults.loseWorkspaceReceipt) throw new Error("response lost");
        return workspace("tree");
      },
    },
  } as unknown as HostPaseoApi;
  const mockStore = {
    ensureLoaded: async () => root, getState: () => ({ ...root, workerPool: state.workerPool }), isRootLockHeld: () => false,
    readClaimRoots: async () => ({ complete: true, roots: [root] }),
    getMigratedDeviceAliases: () => null,
  } as unknown as SwarmStore;
  const claims = new WorkspaceClaimCoordinator({
    resolveWorkspace: async (_server, id) => workspaces.get(id) ?? null,
    loadRoots: async () => ({ complete: true, roots: [] }),
  });
  function coordinator(creating = 5000, queueing = 5000, store = mockStore, probe = 5000) {
    const service = new SwarmDispatchCoordinator({
      store, claims, paseo, workers: port, now: () => clock.now, leases: { creating, queueing, probe }, resolveContext: async () => null,
    });
    t.after(() => service.dispose());
    return service;
  }
  function stage(workerId = "worker", parentAgentId = "root",
    workspace: Pick<SwarmWorkerDispatchStage, "branchName" | "baseBranch" | "targetWorkspaceId"> = {}, workerEpoch = 1) {
    const lease: WorkerLease = {
      ...scope, workerId, parentAgentId, roleId, agentId: null, leaseId: "lease-" + workerId + "-" + workerEpoch,
      status: "active", createdAtMs: 1000, expiresAtMs: 91_000,
    };
    const result = stageSwarmWorkerDispatch({
      board: root.board, state, expectedPoolVersion: state.workerPool.poolVersion, lease, nowMs: clock.now,
      workerEpoch, presetId, provider: member.provider, model, callerWorkspaceId: "main", ...workspace,
    });
    state = result.state;
    return result.job;
  }
  return { stage, state: () => state, current, coordinator, agents, workspaces, tools, context, port, faults, root, clock,
    requests, sends, queues, confirmed, probes, hooks, controls, workspaceRequests };
}

test("resident titles preview matching pending tasks in seat order even when creation is reversed", async t => {
  const f = fixture(t);
  const { board } = f.root;
  const pending = (taskId: string, title: string) => buildPendingSwarmTask(board,
    SwarmTaskInputSchema.parse({ taskId, title, roleId, goal: "Check" }), f.clock.now);
  board.tasks = [
    { ...pending("other", "Other role"), roleId: "qa" },
    { ...pending("closed", "Closed"), status: "done" },
    { ...pending("dropped", "Dropped"), dropped: true },
    pending("first", "核对工艺单写回约定"), pending("second", "复核旧选单窗口"),
  ];
  const first = f.stage("1138f749-5447-4b2b-b9b9-73c10f7648bc");
  const second = f.stage("0c3a1f8d-e34e-44ec-85a4-8b2fa03633d7");
  const third = f.stage("third");
  const service = f.coordinator();
  for (const job of [second, first, third]) assert.equal((await service.dispatchWorker(job)).state, "queued");
  assert.deepEqual(f.requests.map(request => request.title), [
    "[backend] #2 复核旧选单窗口", "[backend] 核对工艺单写回约定", "[backend] #3 核对工艺单写回约定",
  ]);
});

test("a prewarmed pool uses numbered worker titles and excludes retired seats", async t => {
  const f = fixture(t);
  const service = f.coordinator();
  f.tools.disabledTools.push("send_agent_prompt");
  assert.equal((await service.dispatchWorker(f.stage("old"))).state, "failed");
  assert.equal(f.state().workerPool.workers[0].state, "retired");
  f.tools.disabledTools.length = 0;
  const jobs = [f.stage("one"), f.stage("two")];
  for (const job of jobs) assert.equal((await service.dispatchWorker(job)).state, "queued");
  assert.deepEqual(f.requests.map(request => request.title), ["[backend] 蜂群工人", "[backend] #2 蜂群工人"]);
});

test("resident session titles reject credentials and host paths before publishing the preview", async t => {
  const f = fixture(t);
  const { board } = f.root;
  const input = SwarmTaskInputSchema.parse({ taskId: "review", roleId, title: "Review", goal: "Check" });
  // Exercise the display boundary independently of validation of new plans.
  const pending = buildPendingSwarmTask(board, input, f.clock.now);
  board.tasks = [
    { ...pending, taskId: "long", title: "核对".repeat(40) },
    { ...pending, taskId: "path", title: "检查 /Users/example/private/report.txt" },
    { ...pending, title: "Review Authorization: Bearer private-example" },
    { ...pending, taskId: "home", title: "核对 ~/private/report.txt" },
    { ...pending, taskId: "prefix", title: "[backend]/Users/example/private/report.txt" },
  ];
  const jobs = [f.stage("one"), f.stage("two"), f.stage("three"), f.stage("four"), f.stage("five")];
  const service = f.coordinator();
  for (const job of jobs) assert.equal((await service.dispatchWorker(job)).state, "queued");
  assert.deepEqual(f.requests.map(request => request.title), [
    "[backend] " + "核对".repeat(24), "[backend] #2 蜂群工人", "[backend] #3 蜂群工人",
    "[backend] #4 蜂群工人", "[backend] #5 蜂群工人",
  ]);
});

test("resident identity covers all six fields and survives replay without task labels or a second welcome", async t => {
  const f = fixture(t);
  const job = f.stage();
  for (const patch of [{ serverId: "other" }, { rootCommanderId: "other" }, { runId: "new" },
    { generation: 2 }, { workerId: "other" }, { workerEpoch: 2 }]) {
    const other = swarmWorkerDispatchIdentity({ ...job, ...patch });
    assert.notEqual(other.preallocatedAgentId, job.preallocatedAgentId);
    assert.notEqual(other.initialMessageId, job.initialMessageId);
    assert.equal(SwarmWorkerDispatchJobSchema.safeParse({ ...job, ...patch }).success, false);
  }
  const service = f.coordinator();
  const [first, second] = await service.dispatchWorkers([job, f.stage()]);
  assert.deepEqual(first, second);
  assert.equal(first.state, "queued", JSON.stringify(first));
  assert.deepEqual(f.hooks, Array(9).fill(true));
  const [request] = f.requests;
  assert.equal(request.agentId, job.preallocatedAgentId);
  assert.equal(request.idempotencyKey, job.agentIdempotencyKey);
  assert.equal(request.metadata?.[SWARM_LAUNCH_DIGEST_KEY], f.current().configDigest);
  assert.equal(request.labels?.[SWARM_LABEL_KEYS.taskId], undefined);
  assert.equal(request.labels?.[SWARM_LABEL_KEYS.dispatchId], undefined);
  assert.equal(parseSwarmWorkerMarkers(request.labels, request.metadata)?.workerId, job.workerId);
  assert.doesNotMatch(JSON.stringify([request, first]), /ptm_swarm|dispatches/);
  assert.doesNotMatch(JSON.stringify(first), /createNonce|configDigest|IdempotencyKey/);
  const pool = SwarmWorkerPoolSchema.parse(f.state().workerPool);
  assert.equal(pool.workers[0].state, "idle");
  assert.equal(pool.leases[0].status, "released");
  assert.equal(collectWorkerSlots(pool.workers, pool.leases, f.clock.now).size, 1);
  assert.equal((await service.dispatchWorker(f.stage())).state, "reused");
  assert.equal((await service.dispatchWorker(job)).errorCode, "VERSION_CONFLICT");
  assert.deepEqual(await service.recoverWorkers(f.root), []);
  assert.deepEqual(f.sends, [job.initialMessageId]);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.root.reservations, []);
  assert.equal(f.root.dispatchJobs, undefined);
  assert.throws(() => f.stage("worker", "root", undefined, 2), /VERSION_CONFLICT/);
});

const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
  nowMs: 1000, durationHours: null, autoDispatch: true, peerWake: true,
});
const generationInput = {
  ...resolveSwarmModeState(swarmMode, 1000), presetId, teamSyncFingerprint: "team-v1", catalogVersion: null,
};

test("worker authorization accepts a stable Root across a catalog refresh between create and send", async t => {
  const f = fixture(t);
  const initial = swarmDispatchGenerations(generationInput, swarmMode);
  assert.equal(initial.stableGeneration, initial.configGeneration);
  f.root.configGeneration = initial.configGeneration;
  const before = swarmDispatchGenerations({ ...generationInput, catalogVersion: "0:1" }, swarmMode);
  const after = swarmDispatchGenerations({ ...generationInput, catalogVersion: "0:2" }, swarmMode);
  assert.notEqual(before.configGeneration, after.configGeneration);
  assert.equal(before.stableGeneration, f.root.configGeneration);
  assert.equal(after.stableGeneration, f.root.configGeneration);
  f.port.resolveContext = async () => ({ ...f.context, ...(f.requests.length ? after : before) });
  const job = f.stage();
  const result = await f.coordinator().dispatchWorker(job);
  assert.equal(result.state, "queued", JSON.stringify(result));
  assert.deepEqual(f.sends, [job.initialMessageId]);
});

for (const change of [{ peerWake: false }, { presetId: "other" }, { teamSyncFingerprint: "team-v2" }]) {
  test("a stable Root still rejects worker authorization after changing " + Object.keys(change)[0], async t => {
    const f = fixture(t);
    f.root.configGeneration = computeSwarmGeneration(generationInput);
    const input = { ...generationInput, catalogVersion: "0:2", ...change };
    Object.assign(f.context, swarmDispatchGenerations(input, input), { presetId: input.presetId });
    const result = await f.coordinator().dispatchWorker(f.stage());
    assert.equal(result.state, "awaiting_authorization");
    assert.equal(result.errorCode, "SETTINGS_CHANGED");
    assert.equal(f.state().workerDispatchJobs[0].errorCode, "SETTINGS_CHANGED");
    assert.equal(f.state().workerPool.leases[0].status, "active");
    assert.equal(f.workspaceRequests.length + f.requests.length + f.sends.length, 0);
  });
}

test("same-draft batch shares in-flight probes and preserves scale intent across an authorization outage", async t => {
  const f = fixture(t);
  f.faults.onControls = async () => {
    await delay(60);
    throw new Error("unavailable");
  };
  const jobs = [f.stage("w1"), f.stage("w2"), f.stage("w3")];
  const service = f.coordinator();
  const results = await service.dispatchWorkers(jobs);
  // The target draft pins plan_mode and auto_accept. The live caller reads the unmodified draft.
  assert.deepEqual(f.controls.sort(), ["principal", "target"]);
  for (const result of results) {
    assert.equal(result.state, "awaiting_authorization");
    assert.equal(result.errorCode, "MODE_CEILING_UNVERIFIED");
    assert.doesNotMatch(JSON.stringify(result), /ptm_swarm|manual|dispatches/);
  }
  assert.equal(f.state().workerPool.desiredByRole.backend, 16);
  assert.equal(f.state().workerPool.leases.every(row => row.status === "active"), true);
  assert.equal(f.requests.length, 0);
  f.faults.onControls = async () => {};
  const waiting = f.state();
  await service.recover(f.root);
  assert.deepEqual(await service.dispatchWorkers(waiting.workerDispatchJobs), results);
  assert.equal(f.state(), waiting);
  assert.equal(f.controls.length, 2);
  assert.equal(f.requests.length + f.sends.length, 0);
});

for (const reason of ["MODE_CEILING_EXCEEDED", "LEAD_CEILING_EXCEEDED", "TOOL_DISABLED", "WORKSPACE_CREATE_UNAUTHORIZED"]) {
  test("worker authorization refuses " + reason + " before host mutation", async t => {
    const f = fixture(t);
    const lead = reason === "LEAD_CEILING_EXCEEDED";
    if (reason.includes("CEILING")) {
      f.context.crossProviderPolicy = "same-provider";
      f.agents.get(lead ? "lead" : "root")!.provider = "other";
    }
    if (reason === "TOOL_DISABLED") f.tools.disabledTools.push("send_agent_prompt");
    f.tools.workspaceManage = false;
    const workspace = reason === "WORKSPACE_CREATE_UNAUTHORIZED" ? { branchName: "topic" } : {};
    const job = f.stage("worker", lead ? "lead" : "root", workspace);
    const result = await f.coordinator().dispatchWorker(job);
    assert.equal(result.state, "failed");
    assert.equal(result.errorCode, reason);
    assert.equal(f.state().workerPool.workers[0].state, "retired");
    assert.equal(f.state().workerPool.leases[0].status, "released");
    assert.equal(f.workspaceRequests.length + f.requests.length + f.sends.length, 0);
  });
}

for (const crossProviderPolicy of ["verified", "approved-profiles"] as const) {
  test(crossProviderPolicy + " checks the resolved cross-provider target on both Root and Lead", async t => {
    const f = fixture(t);
    f.context.member.provider = "other";
    f.context.crossProviderPolicy = crossProviderPolicy;
    const job = f.stage("worker", "lead");
    const service = f.coordinator();
    if (crossProviderPolicy === "approved-profiles") {
      assert.equal((await service.dispatchWorker(job)).state, "awaiting_authorization");
      f.context.approvedProfiles = [modeCapabilityProfile({
        provider: "other", model, modeId: "plan", isUnattended: false, security,
      })!];
      assert.deepEqual(await service.recoverWorkers(f.root), []);
      assert.equal(f.current().phase, "awaiting_authorization");
      f.stage("new-worker", "lead");
    }
    const [result] = await service.recoverWorkers(f.root);
    assert.equal(result.state, "queued", JSON.stringify(result));
    assert.equal(parseSwarmWorkerMarkers(f.requests[0].labels)?.depth, 2);
  });
}

test("host-mode drift and missing open receipts cannot bind a worker", async t => {
  const f = fixture(t);
  f.faults.afterCreate = async agent => { agent.currentModeId = "admin"; };
  const service = f.coordinator();
  assert.equal((await service.dispatchWorker(f.stage())).errorCode, "LAUNCH_POLICY_DRIFT");
  f.faults.skipOpen = true;
  const result = await service.dispatchWorker(f.stage("unopened"));
  assert.equal(result.state, "outcome_unknown");
  assert.equal(f.sends.length, 0);
  assert.equal(f.state().workerPool.workers.every(worker => worker.state === "unknown"), true);
});

async function failedWorker(t: TestContext) {
  const f = fixture(t);
  f.faults.afterCreate = async agent => { agent.currentModeId = "admin"; };
  const service = f.coordinator();
  const job = f.stage();
  const result = await service.dispatchWorker(job);
  assert.equal(result.errorCode, "LAUNCH_POLICY_DRIFT");
  assert.equal(f.current().phase, "failed");
  assert.ok(f.current().createNonce);
  assert.equal(f.state().workerPool.workers[0].state, "unknown");
  assert.equal(f.state().workerPool.leases[0].status, "active");
  f.clock.now = 100_000;
  return { ...f, service, id: job.preallocatedAgentId };
}

for (const end of ["closed", "archived", "deleted", "exact message", "scoped error"]) {
  test("failed worker releases its slot once after " + end, async t => {
    const f = await failedWorker(t);
    const failed = f.current();
    const pool = f.state().workerPool;
    assert.equal(collectWorkerSlots(pool.workers, pool.leases, f.clock.now).size, 1);
    if (end === "archived") f.root.board = { ...f.root.board, status: "draining" };
    const refresh = t.mock.fn(async (id: string) => {
      if (end === "deleted") return null;
      if (end === "exact message") throw new Error("Agent not found: " + id);
      if (end === "scoped error") throw { code: "AGENT_NOT_FOUND", resourceType: "agent", resourceId: id };
      return { agent: { id, status: end === "closed" ? "closed" : "idle", archivedAt: end === "archived" ? "then" : null } };
    });
    f.faults.refresh = refresh;
    const cold = f.coordinator();
    const [result] = await cold.recoverWorkers(f.root);
    assert.equal(result?.errorCode, "LAUNCH_POLICY_DRIFT");
    const next = f.state().workerPool;
    assert.equal(next.poolVersion, pool.poolVersion + 1);
    assert.equal(next.workers[0].state, "retired");
    assert.equal(next.leases[0].status, "released");
    assert.equal(collectWorkerSlots(next.workers, next.leases, f.clock.now).size, 0);
    assert.deepEqual(f.current(), { ...failed, phaseUpdatedAtMs: f.clock.now, workerVersion: next.workers[0].workerVersion });
    assert.deepEqual(await cold.recoverWorkers(f.root), []);
    await cold.dispatchWorker(f.current());
    assert.deepEqual(refresh.mock.calls.map(call => call.arguments), [[f.id]]);
    assert.equal(f.requests.length, 1);
    assert.equal(f.sends.length + f.probes.length, 0);
  });
}

test("failed worker keeps its lease on live, ambiguous, transient and timed-out reads", async t => {
  const f = await failedWorker(t);
  const before = f.state();
  const missing = "Agent not found: " + f.id;
  const service = f.coordinator(undefined, undefined, undefined, 25);
  const refresh = f.faults.refresh;
  const reads = [
    refresh, async () => undefined, async () => ({}), async () => ({ agent: { id: "other", status: "closed" } }),
    async () => { throw new Error("Agent not found: other"); },
    async () => { throw new Error(missing + " (host read timeout)"); },
    async () => { throw Object.assign(new Error(missing), { code: "ETIMEDOUT" }); },
    async () => { throw Object.assign(new Error(missing), { transient: true }); },
    async () => { throw { code: "AGENT_NOT_FOUND" }; },
    async () => { throw { code: "NOT_FOUND", resourceType: "agent", resourceId: "other" }; },
    async () => { throw new Error("network unavailable"); },
    async () => { await delay(80); return null; },
  ];
  for (const read of reads) {
    const probe = t.mock.fn(read);
    f.faults.refresh = probe;
    await service.recoverWorkers(f.root);
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(f.state(), before);
  }
  await delay(90);
  assert.equal(f.state(), before);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sends.length, 0);
});

test("failed worker recovery fences an assignment acquired during the probe", async t => {
  const f = await failedWorker(t);
  let reads = 0;
  f.faults.refresh = async () => {
    reads++;
    await f.port.mutateRoot(serverId, rootCommanderId, state => ({
      ...state, workerPool: { ...state.workerPool, workers: state.workerPool.workers.map(worker => ({
        ...worker, assignment: { taskId: "review", attempt: 1 },
      })) },
    }));
    return null;
  };
  await f.service.recoverWorkers(f.root);
  assert.deepEqual(await f.service.recoverWorkers(f.root), []);
  assert.equal(reads, 1);
  assert.equal(f.state().workerPool.workers[0].state, "unknown");
  assert.equal(f.state().workerPool.leases[0].status, "active");
});

test("background recovery throttles a live failed worker without delaying an explicit check", async t => {
  const f = await failedWorker(t);
  const probe = t.mock.fn(f.faults.refresh);
  f.faults.refresh = probe;
  await f.service.recover(f.root);
  await f.service.recover(f.root);
  assert.equal(probe.mock.callCount(), 1);
  f.clock.now += 5_000;
  await f.service.recover(f.root);
  assert.equal(probe.mock.callCount(), 2);
  f.agents.delete(f.id);
  await f.service.recoverWorkers(f.root);
  assert.equal(probe.mock.callCount(), 3);
  assert.equal(f.state().workerPool.workers[0].state, "retired");
});

test("a stale failed worker probe cannot retire a newer version of the same slot", async t => {
  const f = await failedWorker(t);
  f.faults.refresh = async () => {
    await f.port.mutateRoot(serverId, rootCommanderId, state => ({
      workerPool: { ...state.workerPool, workers: state.workerPool.workers.map(worker =>
        ({ ...worker, workerVersion: worker.workerVersion + 1 })) },
      workerDispatchJobs: [{ ...f.current(), workerVersion: f.current().workerVersion + 1 }],
    }));
    return null;
  };
  const [result] = await f.service.recoverWorkers(f.root);
  assert.equal(result.errorCode, "VERSION_CONFLICT");
  assert.equal(f.state().workerPool.workers[0].state, "unknown");
  assert.equal(f.state().workerPool.leases[0].status, "active");
});

test("failed worker retirement retries a failed write with the same receipt", async t => {
  const f = await failedWorker(t);
  const before = f.state();
  f.agents.delete(f.id);
  f.faults.beforeSave = () => { throw new Error("disk unavailable"); };
  await assert.rejects(f.service.recoverWorkers(f.root), /WRITE_FAILED/);
  assert.equal(f.state(), before);
  f.faults.beforeSave = () => {};
  await f.service.recoverWorkers(f.root);
  assert.equal(f.state().workerPool.workers[0].state, "retired");
  assert.equal(f.current().errorCode, "LAUNCH_POLICY_DRIFT");
});

test("creation timeout keeps a cold slot beyond lease expiry and probes the original ID without recreating", async t => {
  const f = fixture(t);
  const job = f.stage();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.faults.beforeCreate = () => pending;
  const service = f.coordinator(25);
  assert.equal((await service.dispatchWorker(job)).state, "outcome_unknown");
  await service.dispose();
  f.clock.now = 100_000;
  const pool = f.state().workerPool;
  assert.equal(pool.workers[0].state, "unknown");
  assert.equal(collectWorkerSlots(pool.workers, pool.leases, f.clock.now).size, 1);
  const cold = f.coordinator();
  await cold.recoverWorkers(f.root);
  assert.equal(f.current().agentIdempotencyKey, job.agentIdempotencyKey);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sends.length, 0);
  assert.throws(() => f.stage("worker", "root", undefined, 2), /VERSION_CONFLICT/);
});

test("cold creation with a durable open receipt binds after refresh and sends once", async t => {
  const f = fixture(t);
  const controller = new AbortController();
  f.faults.afterCreate = async () => controller.abort();
  const job = f.stage();
  await f.coordinator().dispatchWorker(job, controller.signal);
  assert.equal(f.current().phase, "creating");
  assert.ok(f.current().openedWithSwarmTools);
  assert.equal(f.sends.length, 0);
  const [result] = await f.coordinator().recoverWorkers(f.root);
  assert.equal(result.state, "queued", JSON.stringify(result));
  assert.deepEqual(f.sends, [job.initialMessageId]);
  assert.equal(f.requests.length, 1);
});

test("welcome receipts require a completed delivery from the expected sender on the same timeline", async () => {
  const job = { serverId, preallocatedAgentId: "worker", parentAgentId: rootCommanderId, initialMessageId: "welcome" };
  const agentId = job.preallocatedAgentId;
  const delivery = agentMessageItem(job.initialMessageId, rootCommanderId);
  const tail = { agentId, projection: "projected", epoch: "one", hasOlder: true, window: { minSeq: 1 }, entries: [] };
  const check = async (item: unknown, overrides = {}) => {
    const requests: unknown[] = [];
    const paseo = { agents: { ref: () => ({
      address: { serverId }, refresh: async () => ({ agent: { id: agentId } }), queue: { list: async () => ({ items: [] }) },
      timeline: { refetch: async (request: { direction: string }) => {
        requests.push(request);
        return request.direction === "tail" ? tail : { ...tail, entries: [{ item }], ...overrides };
      } },
    }) } } as unknown as HostPaseoApi;
    const result = await probeSwarmDispatch(paseo, job);
    assert.equal(result.status, "found");
    assert.equal(requests.length, 2);
    assert.partialDeepStrictEqual(requests[1], { direction: "after", cursor: { epoch: tail.epoch, seq: 0 }, projection: "projected" });
    return result.queued;
  };
  assert.ok(await check(delivery));
  assert.ok(await check({ ...delivery, callId: "legacy", messageId: job.initialMessageId }));
  assert.ok(await check({ ...delivery, callId: job.initialMessageId }));
  assert.ok(await check({ type: "user_message", clientMessageId: "local", messageId: job.initialMessageId }));
  for (const invalid of [
    { status: "running" }, { callId: "paseo-change-request:welcome" }, { name: "other" },
    { agentMessage: { event: "message", sender: { id: "other" } } },
    { agentMessage: { event: "message", sender: { id: rootCommanderId, serverId: "other" } } },
  ]) assert.equal(await check({ ...delivery, ...invalid }), false);
  for (const invalid of [
    { epoch: "two" }, { projection: "canonical" }, { agentId: "other" }, { staleCursor: true }, { gap: true },
    { reset: true }, { error: "unavailable" },
  ]) assert.equal(await check(delivery, invalid), false);
});

for (const receipt of ["queue", "timeline", "missing"]) {
  test("lost send receipt reconciles original message against " + receipt + " evidence", async t => {
    const f = fixture(t);
    const controller = new AbortController();
    f.faults.onSend = async () => controller.abort();
    const job = f.stage();
    await f.coordinator().dispatchWorker(job, controller.signal);
    assert.equal(f.current().phase, "bound");
    assert.equal(f.current().inFlightMessageId, job.initialMessageId);
    f.queues.add("different");
    f.confirmed.add("other");
    if (receipt === "queue") f.queues.add(job.initialMessageId);
    if (receipt === "timeline") {
      f.faults.queueUnavailable = true;
      f.confirmed.add(job.initialMessageId);
    }
    const cold = f.coordinator();
    const [result] = await cold.recoverWorkers(f.root);
    assert.equal(result.state, receipt === "missing" ? "outcome_unknown" : "queued");
    if (receipt === "missing") {
      assert.equal(f.state().workerPool.workers[0].state, "unknown");
      await cold.recoverWorkers(f.root);
      f.confirmed.add(job.initialMessageId);
      await cold.recoverWorkers(f.root);
    }
    assert.equal(f.current().phase, "queued");
    assert.equal(f.current().inFlightMessageId, null);
    assert.ok(f.probes.length && f.probes.every(id => id === job.preallocatedAgentId));
    assert.deepEqual(f.sends, [job.initialMessageId]);
    assert.equal(f.requests.length, 1);
  });
}

test("only an affirmative send refusal clears the intent for a retry using the original messageId", async t => {
  const f = fixture(t);
  f.faults.onSend = async () => { throw { accepted: false }; };
  const job = f.stage();
  assert.equal((await f.coordinator().dispatchWorker(job)).errorCode, "SEND_REJECTED");
  assert.equal(f.current().inFlightMessageId, null);
  f.faults.onSend = async () => {};
  assert.equal((await f.coordinator().recoverWorkers(f.root))[0].state, "queued");
  assert.deepEqual(f.sends, [job.initialMessageId, job.initialMessageId]);
  assert.equal(f.requests.length, 1);
});

async function worktreeFixture(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "worker-checkout-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const main = join(path, "main");
  const tree = join(path, "tree");
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  execFileSync("git", ["worktree", "add", "--orphan", "-b", "topic", tree], { cwd: main, stdio: "pipe" });
  const f = fixture(t, main);
  f.workspaces.set("tree", { id: "tree", workspaceKind: "worktree", workspaceDirectory: tree, projectId: "project",
    parentWorkspaceId: "main", branch: "topic", baseBranch: "main", metadata: {} });
  return f;
}

for (const workspaceId of ["main", "tree"]) {
  test("resident reuse on " + workspaceId + " accepts a migrated checkout digest but rejects a new inode", async t => {
    const f = await worktreeFixture(t);
    const checkout = f.workspaces.get(workspaceId)!.workspaceDirectory;
    const job = f.stage("resident", "root", workspaceId === "tree" ? { targetWorkspaceId: "tree", branchName: "topic" } : {});
    const service = f.coordinator();
    assert.equal((await service.dispatchWorker(job)).state, "queued");
    const { dev, ino } = await stat(checkout, { bigint: true });
    const oldDev = String(dev + 1n);
    const receipt = (device: string) => {
      const key = JSON.stringify([serverId, device, String(ino)]);
      return digest(workspaceId === "tree" ? device + ":" + ino : JSON.stringify([{ checkoutKey: key, directoryKey: key }]));
    };
    assert.equal(f.current().checkoutDigest, receipt(String(dev)));
    await f.port.mutateRoot(serverId, rootCommanderId, state => ({
      ...state, workerDispatchJobs: [{ ...f.current(), checkoutDigest: receipt(oldDev) }],
    }));
    assert.equal((await service.dispatchWorker(f.current())).errorCode, "CHECKOUT_UNVERIFIED");

    const directory = join(dirname(checkout), "state");
    const store = new SwarmStore({ directory, now: () => f.clock.now });
    const initial = { board: f.root.board, reservations: [], workerPool: f.state().workerPool, workerDispatchJobs: [f.current()] };
    const saved = await store.getOrCreateRun(serverId, rootCommanderId, "cfg", { initial });
    assert.ok(saved.ok, JSON.stringify(saved));
    await store.dispose();
    const ledger = await stat(directory, { bigint: true });
    const fence = directory + ".claims-v1";
    await rename(join(fence, "v1-" + ledger.dev + "-" + ledger.ino), join(fence, "v1-" + oldDev + "-" + ledger.ino));
    const cold = new SwarmStore({ directory, now: () => f.clock.now });
    t.after(() => cold.dispose());
    assert.ok((await cold.markReconciled(serverId, rootCommanderId)).ok);
    const restored = f.coordinator(undefined, undefined, cold);
    assert.equal((await restored.dispatchWorker(f.current())).state, "reused");
    await rename(checkout, checkout + "-old");
    await mkdir(checkout);
    await rename(join(checkout + "-old", ".git"), join(checkout, ".git"));
    assert.equal((await restored.dispatchWorker(f.current())).errorCode, "CHECKOUT_UNVERIFIED");
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.sends, [job.initialMessageId]);
  });
}

test("an existing worktree needs no create permission and rechecks its declared base on reuse", async t => {
  const f = await worktreeFixture(t);
  f.tools.workspaceManage = false;
  const job = f.stage("resident", "root", { targetWorkspaceId: "tree", branchName: "topic", baseBranch: "main" });
  const service = f.coordinator();
  const first = await service.dispatchWorker(job);
  assert.equal(first.state, "queued", JSON.stringify(first));
  assert.equal(f.state().workerPool.workers[0].workspaceId, "tree");
  assert.equal(f.state().workerPool.workers[0].agentId, job.preallocatedAgentId);
  f.workspaces.get("tree")!.baseBranch = "other";
  assert.equal((await service.dispatchWorker(f.current())).errorCode, "BRANCH_MISMATCH");
  assert.deepEqual(f.workspaceRequests, []);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.sends, [job.initialMessageId]);
});

test("an interrupted worktree is reconciled by keyed host metadata before agent creation", async t => {
  const f = await worktreeFixture(t);
  f.faults.loseWorkspaceReceipt = true;
  const job = f.stage("resident", "root", { branchName: "topic", baseBranch: "HEAD" });
  const first = await f.coordinator().dispatchWorker(job);
  assert.equal(first.state, "outcome_unknown", JSON.stringify(first));
  assert.equal(f.workspaces.get("tree")!.metadata[SWARM_WORKSPACE_RECEIPT_KEY], workspaceRequestDigest(job));
  const [result] = await f.coordinator().recoverWorkers(f.root);
  assert.equal(result.state, "queued", JSON.stringify(result));
  assert.deepEqual(f.workspaceRequests, [job.workspaceIdempotencyKey]);
  assert.equal(f.state().workerPool.workers[0].workspaceId, "tree");
  assert.deepEqual(f.sends, [job.initialMessageId]);
});

test("two coordinators racing the same staged lease can commit only one creation", async t => {
  const f = fixture(t);
  const job = f.stage();
  const results = await Promise.all([f.coordinator().dispatchWorker(job), f.coordinator().dispatchWorker(job)]);
  assert.equal(results.filter(item => item.state === "queued").length, 1);
  assert.ok(results.some(item => item.errorCode === "VERSION_CONFLICT"));
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.sends, [job.initialMessageId]);
});

test("nine workers share eight Root creation slots and interrupted calls hold their slots", async t => {
  const f = fixture(t);
  const jobs = Array.from({ length: 9 }, (_, i) => f.stage("worker-" + i));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let full!: () => void;
  const saturated = new Promise<void>(resolve => { full = resolve; });
  f.faults.beforeCreate = async () => {
    if (f.requests.length === 8) full();
    await pending;
  };
  const service = f.coordinator();
  const launched = service.dispatchWorkers(jobs);
  try {
    await Promise.race([launched, saturated]);
    await setImmediate();
    assert.equal(f.requests.length, 8);
    await service.dispose();
    await launched;
    const next = f.coordinator();
    assert.equal((await next.dispatchWorker(f.current(8))).errorCode, "DISPATCH_BUSY");
    assert.equal(f.requests.length, 8);
  } finally {
    release();
    await setImmediate();
  }
});

test("a late fulfilled SDK send settles the original intent even after its queue item has disappeared", async t => {
  const f = fixture(t);
  const job = f.stage();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.faults.onSend = () => pending;
  const service = f.coordinator(5000, 20);
  assert.equal((await service.dispatchWorker(job)).state, "outcome_unknown");
  assert.equal(f.current().inFlightMessageId, job.initialMessageId);
  release();
  await setImmediate();
  assert.equal(f.current().phase, "queued");
  assert.equal(f.current().inFlightMessageId, null);
  assert.deepEqual(await service.recoverWorkers(f.root), []);
  assert.deepEqual(f.sends, [job.initialMessageId]);
});

test("a failed receipt write leaves the exact intent for crash recovery", async t => {
  const f = fixture(t);
  const job = f.stage();
  f.faults.onSend = async id => { f.queues.add(id); };
  f.faults.beforeSave = next => {
    if (next.workerDispatchJobs[0].phase === "queued") throw new Error("disk unavailable");
  };
  assert.equal((await f.coordinator().dispatchWorker(job)).errorCode, "WRITE_FAILED");
  assert.equal(f.current().phase, "bound");
  assert.equal(f.current().inFlightMessageId, job.initialMessageId);
  f.faults.beforeSave = () => {};
  const [result] = await f.coordinator().recoverWorkers(f.root);
  assert.equal(result.state, "queued");
  assert.deepEqual(f.sends, [job.initialMessageId]);
});

test("a changed tool policy during intent persistence prevents the first send", async t => {
  const f = fixture(t);
  f.faults.beforeSave = next => {
    if (next.workerDispatchJobs[0].inFlightMessageId) f.tools.disabledTools.push("send_agent_prompt");
  };
  const result = await f.coordinator().dispatchWorker(f.stage());
  assert.equal(result.errorCode, "TOOL_DISABLED");
  assert.equal(f.current().inFlightMessageId, null);
  assert.equal(f.sends.length, 0);
});

test("idle worker reuse rechecks the original physical checkout even at the same path", async t => {
  const path = await mkdtemp(join(tmpdir(), "worker-reuse-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const directory = join(path, "main");
  await mkdir(directory);
  const f = fixture(t, directory);
  const service = f.coordinator();
  const job = f.stage();
  assert.equal((await service.dispatchWorker(job)).state, "queued");
  await rename(directory, join(path, "old"));
  await mkdir(directory);
  const result = await service.dispatchWorker(f.current());
  assert.equal(result.errorCode, "CHECKOUT_UNVERIFIED");
  assert.equal(result.agentId, undefined);
  assert.deepEqual(f.sends, [job.initialMessageId]);
  assert.equal(f.requests.length, 1);
});
