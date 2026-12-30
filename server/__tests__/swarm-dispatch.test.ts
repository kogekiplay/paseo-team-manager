import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { claimSwarmTask, registerSwarmTasks, updateSwarmTask, type SwarmTaskInput } from "../../shared/swarm-board.ts";
import { computeSwarmAuthoritativeCapacity, type SwarmReservation } from "../../shared/swarm-capacity.ts";
import { buildSwarmModeTogglePatch, computeSwarmGeneration, resolveSwarmModeState, SwarmModeSettingsSchema } from "../../shared/swarm-mode.ts";
import type { SwarmDispatchJob } from "../../shared/swarm-runtime-state.ts";
import { DEFAULT_TEAM_SETTINGS, PLUGIN_ID } from "../../shared/settings.ts";
import { SWARM_LABEL_KEYS, SWARM_METADATA_KEYS } from "../../shared/swarm-scope.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import {
  consumeSwarmCreate, swarmOpenReceipt, stageSwarmDispatch, swarmDispatchGenerations, SwarmDispatchCoordinator, SWARM_LAUNCH_DIGEST_KEY, type SwarmDispatchContext,
} from "../swarm-dispatch.ts";
import { currentSwarmDispatch, probeSwarmDispatch, swarmDispatchDeadline, SWARM_RECEIPT_PROBES_PER_HOST,
  SWARM_WORKSPACE_RECEIPT_KEY, workspaceRequestDigest } from "../swarm-dispatch-recovery.ts";
import { computeSwarmLaunchConfigDigest, evaluateSwarmLaunchPolicy, verifySpawnedAgentAgainstPolicy } from "../swarm-launch-policy.ts";
import { SwarmStore, type SwarmStoreResult } from "../swarm-store.ts";
import { SwarmRuntimeService } from "../swarm-runtime.ts";
import { WorkspaceClaimCoordinator } from "../workspace-claim-coordinator.ts";

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
const serverId = "host";
const now = () => 1000;
const modes = [{ id: "plan", label: "Plan", isUnattended: false }, { id: "admin", label: "Admin", isUnattended: true }];
const alternateUnattended = { id: "other-unattended", label: "Other unattended", isUnattended: true };
const model = "gpt-test";
const member = { provider: "codex", model, modeId: "", thinkingOptionId: "", features: {} };

function success(result: SwarmStoreResult) {
  if (!result.ok) assert.fail(result.code);
  return result.state;
}

async function fixture(t: TestContext, callerMode: "plan" | "default" | "full-access" = "plan") {
  const crossProvider = callerMode !== "plan";
  const codex = {
    provider: "codex", status: "ready", models: [{ id: model }],
    defaultModeId: crossProvider ? "auto-review" : undefined,
    modes: crossProvider ? [
      { id: "auto-review", label: "Auto-review" }, { id: "auto", label: "Default", isUnattended: false },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ] : modes,
  };
  const caller = crossProvider ? {
    provider: "antigravity", currentModeId: callerMode,
    availableModes: [{ id: callerMode, label: callerMode, isUnattended: callerMode === "full-access" }],
  } : { provider: "codex", currentModeId: "plan", availableModes: modes };
  const path = await mkdtemp(join(tmpdir(), "swarm-auto-"));
  t.after(() => rm(path, { force: true, recursive: true }));
  const directory = join(path, "state");
  const main = join(path, "main");
  await mkdir(main);
  const workspaces = new Map([["main", { id: "main", projectId: "project", workspaceDirectory: main,
    workspaceKind: "directory", branch: "main", parentWorkspaceId: "" }]]);
  let store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  const sdkLocks: string[] = [];
  const claims = new WorkspaceClaimCoordinator({
    async loadRoots(server) {
      const { complete, claimRoots, version } = await store.readClaimRoots(server);
      return { complete, roots: claimRoots, version };
    },
    async resolveWorkspace(_server, id) {
      checkLock("resolveWorkspace");
      return workspaces.get(id) ?? null;
    },
  });
  store.setClaimCoordinator(serverId, claims);
  function checkLock(action: string) {
    if (store.isRootLockHeld() || claims.isWorkspaceLockHeld()) sdkLocks.push(action);
  }
  t.after(() => assert.deepEqual(sdkLocks, []));
  const agents = new Map<string, Record<string, unknown>>();
  const requests: Create[] = [];
  const sends: { text: string; id: string; options: { messageId: string; sourceAgentId: string; activeTurnBehavior: string } }[] = [];
  const queues = new Map<string, string[]>();
  const probes: string[] = [];
  type WorkspaceRequest = Parameters<HostPaseoApi["workspaces"]["create"]>[0];
  const worktreeRequests: (WorkspaceRequest & { source: { branchName: string } })[] = [];
  const titles: { id: string; title: string }[] = [];
  const titleRecords: Record<string, unknown>[] = [];
  const faults = {
    beforeWorkspaceCreate: async () => {},
    beforeSetTitle: async () => {},
    beforeCreate: async (_input: Create) => {},
    afterCreate: async (_input: Create, _agent: Record<string, unknown>) => {},
    send: async (id: string, messageId: string) => { queues.set(id, [messageId]); },
    queueUnavailable: false,
    workspaceError: "",
    returnBranch: "",
  };
  const context: SwarmDispatchContext = {
    member: { ...member }, configured: member, configGeneration: "cfg", presetId: "team", callerCwd: main,
    projectId: "project", getDesktopProtectedAgentIds: () => new Set(),
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], workspaceManage: true }),
  };
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      async refresh() {
        checkLock("agent.refresh");
        const agent = agents.get(id);
        return agent ? { agent } : null;
      },
      queue: { async list() {
        checkLock("queue.list");
        probes.push(id);
        if (faults.queueUnavailable) throw new Error("offline");
        return { items: queues.get(id)?.map(id => ({ id })) ?? [] };
      } },
      async send(text: string, options: typeof sends[number]["options"]) {
        checkLock("send");
        sends.push({ text, options, id });
        await faults.send(id, options.messageId);
      },
    };
  }
  function workspace(id: string) {
    return {
      id, async refresh() { checkLock("workspace.refresh"); return workspaces.get(id); },
      async setMetadata(patch: Record<string, unknown>) {
        checkLock("workspace.setMetadata");
        titleRecords.push(patch);
      },
      async setTitle(title: string) {
        checkLock("workspace.setTitle");
        titles.push({ id, title });
        await faults.beforeSetTitle();
        return { title };
      },
      agents: { async create(input: Create) {
        checkLock("agents.create");
        requests.push(input);
        await faults.beforeCreate(input);
        const job = state(String(input.parent)).dispatchJobs!.find(item => item.preallocatedAgentId === input.agentId)!;
        const nonce = String(input.metadata?.[SWARM_METADATA_KEYS.createNonce]);
        assert.ok(consumeSwarmCreate(nonce, job, { workspaceId: id, config: {
          provider: codex.provider, model, modeId: input.config?.modeId, cwd: workspaces.get(id)!.workspaceDirectory,
        } }));
        if (!await swarmOpenReceipt(nonce, job)?.()) {
          throw Object.assign(new Error("open rejected"), { code: "AGENT_CREATE_REJECTED" });
        }
        const agent = {
          id: input.agentId!, provider: codex.provider, model,
          currentModeId: input.config?.modeId ?? (crossProvider ? "auto" : "plan"), availableModes: codex.modes, options: {},
          workspaceId: id, cwd: workspaces.get(id)?.workspaceDirectory, status: "idle", parentAgentId: input.parent,
          labels: input.labels, metadata: input.metadata,
        };
        agents.set(input.agentId!, agent);
        await faults.afterCreate(input, agent);
        return ref(input.agentId!);
      } },
    };
  }
  function tree(id = "tree", branch = "feature") {
    const target = join(path, id);
    const git = (args: string[]) => execFileSync("git", args, { cwd: main, stdio: "pipe" });
    git(["init", "-q", "-b", "main"]);
    git(["worktree", "add", "--orphan", "-b", branch, target]);
    workspaces.set(id, { id, workspaceKind: "worktree", projectId: "project", parentWorkspaceId: "main",
      workspaceDirectory: target, branch });
  }
  const paseo = {
    providers: {
      waitForReady: async ({ cwd }: { cwd: string }) => ({ cwd,
        entries: crossProvider ? [codex, { provider: caller.provider, status: "ready", modes: caller.availableModes }] : [codex] }),
      listControls: async ({ provider }: { provider: string }) => ({ provider: provider.split("/")[0], options: {}, controls: [] }),
    },
    workspaces: {
      ref: workspace,
      list: async () => ({ entries: [...workspaces.values()], pageInfo: { nextCursor: null } }),
      async create(input: typeof worktreeRequests[number]) {
        checkLock("workspaces.create");
        worktreeRequests.push(input);
        await faults.beforeWorkspaceCreate();
        if (faults.workspaceError) {
          const error = "Unknown branch: missing";
          input.onEvent?.({ kind: "workspace", idempotencyKey: input.idempotencyKey!, revision: 1,
            phase: "failed", workspaceId: "wks_reserved", agentId: null, failedStage: "workspace",
            error, errorCode: faults.workspaceError, outcomeUnknown: true });
          throw new Error(error);
        }
        tree("created", faults.returnBranch || input.source.branchName);
        Object.assign(workspaces.get("created")!, { metadata: input.metadata });
        return workspace("created");
      },
    },
    agents: { ref, list: async () => ({ entries: [], pageInfo: { nextCursor: null } }) },
  } as unknown as HostPaseoApi;
  const deps = { store, paseo, claims, now, resolveContext: async () => context };
  const coordinator = new SwarmDispatchCoordinator(deps);
  t.after(() => coordinator.dispose());
  function state(root = "root") {
    return store.getState(serverId, root)!;
  }
  async function stage(specs: Partial<SwarmTaskInput>[] = [{}], rootCommanderId = "root") {
    agents.set(rootCommanderId, { id: rootCommanderId, ...caller, model, workspaceId: "main", cwd: main,
      status: "idle", options: {} });
    const base = success(await store.getOrCreateRun(serverId, rootCommanderId, "cfg"));
    const actor = { serverId, rootCommanderId, runId: base.board.runId, generation: base.runGeneration,
      agentId: rootCommanderId, roleId: "commander", bound: true };
    const plan = registerSwarmTasks(base.board, { actor, operationId: "op", nowMs: now(), tasks: specs.map((spec, i) => ({
      taskId: "task" + i, roleId: "backend", title: "Implement", goal: "Pass checks", ...spec,
    })) });
    assert.ok(plan.ok);
    const { board } = plan;
    const staged = await Promise.all(board.tasks.map(async task => {
      const targetWorkspaceId = task.isolation === "inherit" ? "main" : task.workspaceId;
      const decision = await evaluateSwarmLaunchPolicy(paseo, {
        ...context, serverId, rootCommanderId, callerAgentId: rootCommanderId, callerWorkspaceId: "main",
        targetWorkspaceId, targetCwd: workspaces.get(targetWorkspaceId ?? "main")!.workspaceDirectory,
      });
      const reservation: SwarmReservation = {
        dispatchId: "dispatch-" + task.taskId, taskId: task.taskId, parentAgentId: rootCommanderId,
        rootCommanderId, roleId: task.roleId, targetProvider: context.member.provider, runId: board.runId,
        generation: board.generation, taskAttempt: 1, isReuse: false, workspaceId: "main", depth: 1,
        status: "reserved", createdAtMs: now(), updatedAtMs: now(), expiresAtMs: now() + (task.branchName ? 300_000 : 90_000),
      };
      const input = { board, reservation, operationId: "op", model, decision, nowMs: now() };
      const result = stageSwarmDispatch(input);
      assert.deepEqual(result, stageSwarmDispatch(input));
      return result;
    }));
    const saved = success(await store.saveState(base, {
      board, reservations: staged.map(item => item.reservation), dispatchJobs: staged.map(item => item.job),
    }));
    return saved.dispatchJobs!;
  }
  async function restart() {
    await coordinator.dispose();
    await store.dispose();
    store = new SwarmStore({ directory, now });
    store.setClaimCoordinator(serverId, claims);
    const service = new SwarmDispatchCoordinator({ ...deps, store });
    t.after(() => service.dispose());
    const load = async (id: string) => {
      await store.ensureLoaded(serverId, id);
      return success(await store.markReconciled(serverId, id));
    };
    return { service, load };
  }
  return { path, main, state, store, directory, agents, faults, tree, context, stage, claims, coordinator, deps, restart, workspaces, codex,
    sends, requests, queues, probes, worktreeRequests, titles, titleRecords };
}

for (const [label, original, prior, flags, expected] of [
  ["missing flags", {}, "a70231b0ca3debbc", {}, "queued"],
  ["missing peer wake", { autoDispatch: true }, "d3deaf2377a0cd33", { autoDispatch: true }, "queued"],
  ["missing dispatch", { peerWake: true }, "35d233b12cfc0d3d", { peerWake: true }, "queued"],
  ["explicit off then on", { autoDispatch: false, peerWake: false }, "a70231b0ca3debbc",
    { autoDispatch: true, peerWake: true }, "manual"],
  ["peer wake opt-out", { autoDispatch: true, peerWake: true }, "ab42c6a49995717c", { peerWake: false }, "manual"],
  ["peer wake opt-in", { autoDispatch: true, peerWake: false }, "d3deaf2377a0cd33",
    { autoDispatch: true, peerWake: true }, "manual"],
  ["depth drift", { autoDispatch: true }, "d3deaf2377a0cd33", { autoDispatch: true, maxDepth: 1 }, "manual"],
] as const) {
  test("cold v0.19.0 dispatch with " + prior + ": " + label, async t => {
    const f = await fixture(t);
    const { autoDispatch, peerWake, ...legacy } = buildSwarmModeTogglePatch(undefined, true, { nowMs: 123, durationHours: null });
    const identity = { presetId: "default-fullstack", teamSyncFingerprint: "fixture", catalogVersion: null };
    assert.equal(computeSwarmGeneration({ ...legacy, ...identity, ...original, active: true }), prior);
    success(await f.store.getOrCreateRun(serverId, "root", prior));
    await f.stage();
    const cold = await f.restart();
    const state = await cold.load("root");
    assert.equal(state.configGeneration, prior);
    const raw = SwarmModeSettingsSchema.parse({ ...legacy, ...flags });
    const mode = resolveSwarmModeState(raw, now());
    Object.assign(f.context, swarmDispatchGenerations({ ...mode, ...identity }, raw));
    const [item] = await cold.service.recover(state);
    assert.equal(item.state, expected);
    if (expected === "manual") assert.equal(item.errorCode, "MODE_REAPPROVAL_REQUIRED");
    assert.equal(f.requests.length, expected === "queued" ? 1 : 0);
    assert.equal(f.sends.length, f.requests.length);
  });
}

test("atomic launch freezes IDs, re-enters Root and workspace locks from create, then queues exactly once", async t => {
  const { stage, state, coordinator, faults, store, claims, requests, sends } = await fixture(t);
  const [job] = await stage();
  const { preallocatedAgentId: id } = job;
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.equal(job.agentIdempotencyKey, "ptm:swarm:v1:root:" + job.runId + ":1:task0:1");
  faults.beforeCreate = async input => {
    assert.equal(state().dispatchJobs![0].phase, "creating");
    assert.equal(input.metadata?.[SWARM_METADATA_KEYS.createNonce], state().reservations[0].createNonce);
    await claims.withWorkspaceLocks({ serverId, rootCommanderId: "root", workspaceIds: ["main"] }, () =>
      store.withRootLock(serverId, "root", async () => {
        assert.equal(state().reservations[0].status, "reserved");
      }));
  };
  const [result, duplicate] = await Promise.all([coordinator.dispatch(job), coordinator.dispatch(job)]);
  assert.deepEqual(result, duplicate);
  assert.equal(result.state, "queued", JSON.stringify(result));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].agentId, id);
  assert.equal(requests[0].config?.modeId, "plan");
  assert.equal(requests[0].parent, "root");
  assert.equal(requests[0].idempotencyKey, job.agentIdempotencyKey);
  assert.ok(!Object.hasOwn(requests[0], "prompt"));
  assert.equal(requests[0].metadata?.[SWARM_LAUNCH_DIGEST_KEY], job.configDigest);
  assert.equal(requests[0].labels?.[SWARM_LABEL_KEYS.dispatchId], job.dispatchId);
  assert.equal(state().reservations[0].deliveryOwner, "doorbell");
  assert.equal(state().reservations[0].status, "bound");
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].options, { messageId: job.initialMessageId, activeTurnBehavior: "queue", sourceAgentId: "root", sourceAgentServerId: job.serverId });
  assert.match(sends[0].text, /team_swarm_board/);
  assert.deepEqual(await coordinator.recover(state()), []);
  assert.equal((await coordinator.dispatch(job)).errorCode, "VERSION_CONFLICT");
  assert.equal(sends.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /configDigest|createNonce|idempotencyKey/);
});

test("task names ending in nonce use stable safe dispatch keys across a cold restart", async t => {
  const f = await fixture(t);
  const [job] = await f.stage([{ taskId: "check-nonce" }]);
  assert.match(job.agentIdempotencyKey, /^ptm:swarm:v1:[a-f0-9]{64}$/);
  assert.equal(job.workspaceIdempotencyKey, job.agentIdempotencyKey + ":workspace");
  const { service, load } = await f.restart();
  const state = await load("root");
  assert.deepEqual(state.dispatchJobs, [job]);
  assert.equal((await service.dispatch(job)).state, "queued");
  assert.equal(f.requests[0].idempotencyKey, job.agentIdempotencyKey);
});

test("the initial open cannot publish a tool receipt for a substituted checkout", async t => {
  const { stage, main, coordinator, faults, state, sends, agents } = await fixture(t);
  const [job] = await stage();
  faults.beforeCreate = async () => {
    await rename(main, main + "-original");
    await mkdir(main);
  };
  const result = await coordinator.dispatch(job);
  assert.equal(result.errorCode, "AGENT_CREATE_REJECTED");
  assert.equal(state().reservations[0].openedWithSwarmTools, undefined);
  assert.ok(!agents.has(job.preallocatedAgentId));
  assert.equal(sends.length, 0);
});

test("a turn stop registered during final verification fences the initial SDK send", async t => {
  const { deps, stage, sends, state } = await fixture(t);
  const [job] = await stage();
  const service = new SwarmDispatchCoordinator({
    ...deps,
    isStopped: agentId => agentId === job.preallocatedAgentId &&
      Object.values(state().deliveryState ?? {}).some(item => item.inFlightMessageId === job.initialMessageId),
  });
  t.after(() => service.dispose());
  assert.equal((await service.dispatch(job)).state, "bound");
  assert.equal(sends.length, 0);
  assert.equal(Object.values(state().deliveryState!)[0].inFlightMessageId, null);
});

test("effective permission ceiling, changed preflight and manual fallback precede any SDK side effect", async t => {
  const { context, stage, coordinator, requests, sends, state } = await fixture(t);
  const [first] = await stage();
  context.member.modeId = "admin";
  const denied = await coordinator.dispatch(first);
  assert.equal(denied.errorCode, "MODE_CEILING_EXCEEDED");
  assert.equal(state().reservations[0].status, "released");
  context.member.modeId = "nonexistent";
  const [second] = await stage([{}], "another");
  const manual = await coordinator.dispatch(second);
  assert.equal(manual.mode, "manual");
  assert.equal(manual.errorCode, "MODE_REAPPROVAL_REQUIRED");
  assert.equal(state("another").reservations[0].autoDispatch, false);
  assert.equal(requests.length + sends.length, 0);
});

test("a constrained Root needs manual approval before a cross-provider launch", async t => {
  const f = await fixture(t, "default");
  const [job] = await f.stage();
  const result = await f.coordinator.dispatch(job);
  assert.equal(result.mode, "manual");
  assert.equal(result.errorCode, "MODE_CEILING_UNVERIFIED");
  assert.equal(f.state().reservations[0].deliveryOwner, "native");
  assert.equal(f.requests.length + f.sends.length, 0);
});

for (const actual of ["full-access", "auto", "unlisted"]) {
  test("cross-provider dispatch pins the only unattended Codex mode, live mode " + actual, async t => {
    const f = await fixture(t, "full-access");
    const [job] = await f.stage();
    if (actual !== "full-access") f.faults.afterCreate = async (_input, agent) => { agent.currentModeId = actual; };
    const result = await f.coordinator.dispatch(job);
    const config = { provider: "codex/" + model, modeId: "full-access" };
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.requests[0].config, config);
    assert.equal(job.configDigest, computeSwarmLaunchConfigDigest(config, "main", job.policyVersion, f.main));
    assert.equal(f.requests[0].metadata?.[SWARM_LAUNCH_DIGEST_KEY], job.configDigest);
    if (actual === "full-access") {
      assert.equal(result.state, "queued");
      assert.equal(f.state().reservations[0].status, "bound");
      assert.equal(f.sends.length, 1);
      assert.equal(f.sends[0].id, job.preallocatedAgentId);
      assert.deepEqual(f.sends[0].options, { messageId: job.initialMessageId, sourceAgentId: "root", sourceAgentServerId: job.serverId, activeTurnBehavior: "queue" });
      return;
    }
    assert.equal(result.errorCode, "LAUNCH_POLICY_DRIFT");
    assert.equal(result.state, "failed");
    assert.equal(f.state().reservations[0].status, "released");
    assert.deepEqual(await f.coordinator.recover(f.state()), []);
    assert.equal(f.sends.length, 0);
  });
}

// A constrained caller cannot reach create. Ambiguous unattended catalogs keep
// the mode omitted while allowing the live session checks below to run.
test("an omitted cross-provider mode admits the Codex auto default without pinning it or changing the digest", async t => {
  const f = await fixture(t, "full-access");
  f.codex.modes.push(alternateUnattended);
  const [job] = await f.stage();
  const approval = await evaluateSwarmLaunchPolicy(f.deps.paseo, {
    ...f.context, serverId, callerAgentId: "root", rootCommanderId: "root", callerWorkspaceId: "main",
    targetWorkspaceId: "main", targetCwd: f.main,
  });
  assert.ok(approval.allowed);
  assert.equal(approval.effectiveModeId, "auto-review");
  assert.equal(approval.effectiveModeUnattended, false);
  assert.deepEqual(approval.launchConfig, { provider: "codex/" + model });
  assert.equal(approval.configDigest, computeSwarmLaunchConfigDigest(
    { provider: "codex/" + model }, "main", approval.policyVersion, f.main,
  ));
  assert.equal((await f.coordinator.dispatch(job)).state, "queued");
  assert.deepEqual(f.requests[0].config, approval.launchConfig);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(approval.allowedDefaultModeIds, ["auto-review", "auto"]);
  assert.ok(Object.isFrozen(approval.allowedDefaultModeIds));
  type Snapshot = NonNullable<Parameters<typeof verifySpawnedAgentAgainstPolicy>[0]>;
  const actual = f.agents.get(job.preallocatedAgentId) as Snapshot;
  assert.deepEqual(verifySpawnedAgentAgainstPolicy(actual, approval), { ok: true });
  for (const patch of [{ currentModeId: null }, { options: { auto_accept: true } }, { availableModes: [] },
    { options: { sandbox_mode: "danger-full-access" } }, { options: { approval_policy: "never" } },
    { availableModes: [{ id: "auto", label: "Auto", isUnattended: true }] }]) {
    assert.equal(verifySpawnedAgentAgainstPolicy({ ...actual, ...patch }, approval).ok, false);
  }
  f.codex.defaultModeId = undefined;
  const noDefault = await evaluateSwarmLaunchPolicy(f.deps.paseo, {
    ...f.context, serverId, callerAgentId: "root", rootCommanderId: "root", callerWorkspaceId: "main",
    targetWorkspaceId: "main", targetCwd: f.main,
  });
  assert.ok(noDefault.allowed);
  assert.equal(verifySpawnedAgentAgainstPolicy(actual, noDefault).ok, false);
  assert.equal(verifySpawnedAgentAgainstPolicy({ ...actual, currentModeId: null }, noDefault).ok, true);
});

for (const [provider, catalog, actual] of [
  ["claude", "default", "acceptEdits"], ["claude", "default", "auto"],
  ["codex", "auto", "auto-review"], ["codex", "auto", "full-access"],
]) {
  test(provider + " refuses an omitted mode resolved from " + catalog + " to " + actual, async t => {
    const f = await fixture(t, "full-access");
    f.context.member = { ...member, provider };
    f.context.configured = f.context.member;
    Object.assign(f.codex, { provider, defaultModeId: catalog,
      modes: [catalog, actual].map(id => ({ id, label: id, isUnattended: id === "full-access" })) });
    if (actual === "full-access") f.codex.modes.push(alternateUnattended);
    const [job] = await f.stage();
    f.faults.afterCreate = async (_input, agent) => { agent.currentModeId = actual; };
    const result = await f.coordinator.dispatch(job);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].config?.modeId, undefined);
    assert.equal(result.errorCode, "LAUNCH_POLICY_DRIFT");
    assert.equal(result.state, "failed");
    assert.equal(f.sends.length, 0);
    assert.equal(f.state().reservations[0].status, "released");
  });
}

test("Codex auto must be listed and attended in both catalog and live session", async t => {
  const f = await fixture(t, "full-access");
  f.codex.modes.push(alternateUnattended);
  await f.stage();
  f.codex.modes[1].isUnattended = true;
  for (const listed of [true, false]) {
    if (!listed) f.codex.modes.splice(1, 1);
    const approval = await evaluateSwarmLaunchPolicy(f.deps.paseo, {
      ...f.context, serverId, callerAgentId: "root", rootCommanderId: "root", callerWorkspaceId: "main",
      targetWorkspaceId: "main", targetCwd: f.main,
    });
    assert.ok(approval.allowed);
    assert.deepEqual(approval.allowedDefaultModeIds, ["auto-review"]);
  }
});

test("missing dynamic flags cannot admit built-in unattended alternatives", async t => {
  const f = await fixture(t, "full-access");
  await f.stage();
  for (const [provider, modeId] of [["claude", "bypassPermissions"], ["copilot", "allow-all"], ["omp", "full"]]) {
    const target = { ...member, provider };
    Object.assign(f.codex, {
      provider, defaultModeId: "default", modes: [{ id: "default", label: "Default" }, { id: modeId, label: "Other" }],
    });
    const approval = await evaluateSwarmLaunchPolicy(f.deps.paseo, {
      ...f.context, member: target, configured: target, serverId, callerAgentId: "root", rootCommanderId: "root",
      callerWorkspaceId: "main", targetWorkspaceId: "main", targetCwd: f.main,
    });
    assert.ok(approval.allowed);
    assert.deepEqual(approval.allowedDefaultModeIds, ["default"]);
  }
});

test("the Root ceiling independently restricts a full-access Lead's default mode candidates", async t => {
  const f = await fixture(t, "full-access");
  await f.stage();
  const caller = f.agents.get("root")!;
  f.agents.set("lead", { ...caller, id: "lead", parentAgentId: "root" });
  f.agents.set("root", { ...caller, provider: "codex", currentModeId: "auto-review", availableModes: f.codex.modes });
  const approval = await evaluateSwarmLaunchPolicy(f.deps.paseo, {
    ...f.context, serverId, callerAgentId: "lead", rootCommanderId: "root", callerWorkspaceId: "main",
    targetWorkspaceId: "main", targetCwd: f.main,
  });
  assert.ok(approval.allowed);
  assert.deepEqual(approval.allowedDefaultModeIds, ["auto-review"]);
});

for (const scenario of ["full-access", "unmarked full-access", "unknown", "explicit auto-review", "live unattended"]) {
  test("Codex mode drift isolates the created session before first send: " + scenario, async t => {
    const f = await fixture(t, "full-access");
    if (scenario === "unmarked full-access") delete f.codex.modes[2].isUnattended;
    else if (scenario === "explicit auto-review") f.context.member.modeId = "auto-review";
    else f.codex.modes.push(alternateUnattended);
    const [job] = await f.stage();
    f.faults.afterCreate = async (_input, agent) => {
      if (scenario.endsWith("full-access")) agent.currentModeId = "full-access";
      if (scenario === "unknown") agent.currentModeId = "unlisted";
      if (scenario === "explicit auto-review") agent.currentModeId = "auto";
      if (scenario === "live unattended") agent.availableModes = [{ id: "auto", label: "Auto", isUnattended: true }];
    };
    const result = await f.coordinator.dispatch(job);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].config?.modeId, scenario === "explicit auto-review" ? "auto-review" : undefined);
    assert.equal(result.errorCode, "LAUNCH_POLICY_DRIFT");
    assert.equal(result.state, "failed");
    assert.equal(result.agentId, undefined);
    assert.match(result.hint ?? "", /权限模式/);
    assert.doesNotMatch(result.hint!, /[\\/]|nonce|digest|Error:|unlisted/i);
    assert.equal(f.state().reservations[0].status, "released");
    assert.equal(f.state().reservations[0].boundAgentId, undefined);
    assert.deepEqual(await f.coordinator.recover(f.state()), []);
    assert.equal(f.sends.length, 0);
  });
}

test("a drifted or forged Agent never receives a handoff and sibling reservations survive", async t => {
  const { stage, coordinator, faults, sends, state } = await fixture(t);
  const jobs = await stage([{}, {}, {}]);
  faults.afterCreate = async ({ agentId }, agent) => {
    if (agentId === jobs[0].preallocatedAgentId) agent.currentModeId = "admin";
    if (agentId === jobs[1].preallocatedAgentId) agent.metadata = {};
  };
  const results = await coordinator.dispatchAll(jobs);
  assert.deepEqual(results.map(item => item.errorCode ?? item.state), ["LAUNCH_POLICY_DRIFT", "AGENT_IDENTITY_MISMATCH", "queued"]);
  assert.deepEqual(state().reservations.map(item => item.status), ["released", "released", "bound"]);
  assert.deepEqual(sends.map(item => item.id), [jobs[2].preallocatedAgentId]);
});

test("drift after persisting the initial send intent blocks the host call", async t => {
  const { deps, stage, agents, sends, state } = await fixture(t);
  const [job] = await stage();
  let checkedIntent = false;
  const service = new SwarmDispatchCoordinator({
    ...deps,
    async resolveContext() {
      if (Object.values(state().deliveryState ?? {}).some(item => item.inFlightMessageId === job.initialMessageId)) {
        checkedIntent = true;
        agents.get(job.preallocatedAgentId)!.currentModeId = "admin";
      }
      return deps.resolveContext();
    },
  });
  t.after(() => service.dispose());
  const result = await service.dispatch(job);
  assert.ok(checkedIntent);
  assert.equal(result.errorCode, "LAUNCH_POLICY_DRIFT");
  assert.equal(sends.length, 0);
  assert.equal(Object.values(state().deliveryState!)[0].inFlightMessageId, null);
});

test("an inherited checkout replaced at the same path during intent publication blocks handoff", async t => {
  const { deps, stage, main, sends, state } = await fixture(t);
  const [job] = await stage();
  const service = new SwarmDispatchCoordinator({
    ...deps,
    async resolveContext() {
      if (Object.values(state().deliveryState ?? {}).some(item => item.inFlightMessageId === job.initialMessageId)) {
        await rename(main, main + "-previous");
        await mkdir(main);
      }
      return deps.resolveContext();
    },
  });
  t.after(() => service.dispose());
  assert.equal((await service.dispatch(job)).errorCode, "CHECKOUT_UNVERIFIED");
  assert.equal(sends.length, 0);
});

test("inherited dispatch ignores unread errors but checks archive timestamps and untrusted setup", async t => {
  const f = await fixture(t);
  const main = f.workspaces.get("main")!;
  Object.assign(main, { status: "failed", setupStatus: "running" });
  const jobs = await f.stage([{}, {}, {}, {}]);
  assert.equal((await f.coordinator.dispatch(jobs[0])).state, "queued");
  Object.assign(main, { setupStatus: "blocked" });
  const blocked = await f.coordinator.dispatch(jobs[1]);
  assert.equal(blocked.errorCode, "WORKSPACE_SETUP_BLOCKED");
  assert.match(blocked.hint!, /用户.*批准/);
  Object.assign(main, { status: "done", setupStatus: "completed", archivingAt: "2026-12-01T00:00:00Z" });
  assert.equal((await f.coordinator.dispatch(jobs[2])).errorCode, "PARENT_MISMATCH");
  Object.assign(main, { archivingAt: null, archivedAt: "2026-12-01T00:01:00Z" });
  assert.equal((await f.coordinator.dispatch(jobs[3])).errorCode, "PARENT_MISMATCH");
  assert.equal(f.requests.length, 1);
});

test("concurrent siblings retain their versioned claims across separate worktree publications", async t => {
  const { stage, coordinator, tree } = await fixture(t);
  const ids = ["first", "second", "third"];
  for (const id of ids) tree(id, id);
  const jobs = await stage(ids.map(id => ({ existingWorkspaceId: id, isolation: "worktree", branchName: id })));
  const results = await coordinator.dispatchAll(jobs);
  assert.deepEqual(results.map(result => result.errorCode ?? result.state), ids.map(() => "queued"));
});

test("ticket dispatch titles the provisioned worktree once without waiting or changing the create request", async t => {
  const f = await fixture(t);
  f.faults.beforeSetTitle = () => new Promise<void>(resolve => { t.after(() => resolve()); });
  execFileSync("git", ["init", "-q", "-b", "main", f.main]);
  const [job] = await f.stage([{ isolation: "worktree", branchName: "topic" }]);
  const result = await f.coordinator.dispatch(job);
  assert.equal(result.state, "queued", JSON.stringify(result));
  assert.equal(Object.hasOwn(f.worktreeRequests[0], "title"), false);
  assert.equal(f.requests[0].title, "[backend] Implement");
  assert.deepEqual(f.titleRecords, [{ [PLUGIN_ID + ".swarm-workspace-title"]: [f.requests[0].title] }]);
  assert.deepEqual(f.titles, [{ id: "created", title: f.requests[0].title }]);
});

test("pre-existing and newly provisioned trees use the exact checkout, retaining created trees on explicit rejection", async t => {
  const { stage, coordinator, tree, requests, faults, worktreeRequests, state } = await fixture(t);
  tree("existing", "topic");
  const [existing] = await stage([{ existingWorkspaceId: "existing", isolation: "worktree", branchName: "topic" }]);
  const result = await coordinator.dispatch(existing);
  assert.equal(result.state, "queued", JSON.stringify(result));
  assert.equal(result.workspaceId, "existing");
  assert.equal(worktreeRequests.length, 0);
  assert.equal(requests.length, 1);
  faults.beforeCreate = async () => { throw Object.assign(new Error("rejected"), { code: "AGENT_CREATE_REJECTED" }); };
  const [next] = await stage([{ isolation: "worktree", branchName: "other" }], "sibling");
  const rejected = await coordinator.dispatch(next);
  assert.equal(rejected.errorCode, "AGENT_CREATE_REJECTED", JSON.stringify(rejected));
  assert.equal(rejected.workspaceId, "created");
  assert.equal(state("sibling").reservations[0].status, "released");
  assert.equal(worktreeRequests[0].idempotencyKey, next.workspaceIdempotencyKey);
});

test("branch assertion and inherited cwd failures do not call agents.create", async t => {
  const { stage, coordinator, tree, requests, context, path } = await fixture(t);
  tree();
  const [existing] = await stage([{ existingWorkspaceId: "tree", isolation: "worktree", branchName: "wrong" }]);
  assert.equal((await coordinator.dispatch(existing)).errorCode, "BRANCH_MISMATCH");
  const [inherit] = await stage([{}], "other");
  context.callerCwd = path;
  assert.equal((await coordinator.dispatch(inherit)).errorCode, "CHECKOUT_UNVERIFIED");
  assert.equal(requests.length, 0);
});

test("a pending downstream agent waits for readiness and claim moves queued to started", async t => {
  const { stage, coordinator, state, sends, store } = await fixture(t);
  const [first, second] = await stage([{}, { dependsOn: ["task0"] }]);
  const results = await coordinator.dispatchAll([first, second]);
  assert.deepEqual(results.map(item => item.state), ["queued", "waiting_dependency"]);
  assert.equal(sends.length, 1);
  assert.equal(state().reservations[1].status, "bound");
  const actor = { ...first, bound: true, agentId: first.preallocatedAgentId };
  const { serverId, rootCommanderId, runId, generation, roleId, agentId, bound } = actor;
  const fields = { actor: { serverId, rootCommanderId, runId, generation, roleId, agentId, bound },
    taskId: first.taskId, nowMs: now() };
  const claimed = claimSwarmTask(state().board, { ...fields, operationId: "claim", expectedVersion: 1 });
  assert.ok(claimed.ok);
  success(await store.saveState(state(), { board: claimed.board }));
  assert.deepEqual((await coordinator.recover(state())).map(item => item.state), ["started"]);
  const progress = updateSwarmTask(state().board, { ...fields, operationId: "start", status: "in_progress", expectedVersion: 2 });
  assert.ok(progress.ok);
  const done = updateSwarmTask(progress.board, { ...fields, operationId: "done", status: "done", evidence: "ok", expectedVersion: 3 });
  assert.ok(done.ok);
  success(await store.saveState(state(), { board: done.board }));
  assert.deepEqual((await coordinator.recover(state())).map(item => item.state), ["queued"]);
  assert.deepEqual(sends.map(item => item.id), [first.preallocatedAgentId, second.preallocatedAgentId]);
});

test("lost create and send responses recover via preallocated ID and queue item, without duplicate effects", async t => {
  const { stage, coordinator, state, requests, sends, probes, queues, faults } = await fixture(t);
  const [job] = await stage();
  faults.afterCreate = async () => { throw new Error("transport unavailable"); };
  faults.send = async (id, messageId) => {
    assert.equal(Object.values(state().deliveryState!)[0].inFlightMessageId, messageId);
    queues.set(id, [messageId]);
    throw new Error("offline");
  };
  const result = await coordinator.dispatch(job);
  assert.equal(result.state, "queued", JSON.stringify(result));
  assert.deepEqual(probes, [job.preallocatedAgentId, job.preallocatedAgentId]);
  assert.equal(Object.values(state().deliveryState!)[0].inFlightMessageId, null);
  assert.equal(state().dispatchJobs![0].recoveryCount, 2);
  await coordinator.recover(state());
  assert.deepEqual([requests.length, sends.length], [1, 1]);
});

test("timeout and unavailable delivery evidence leave durable outcome_unknown fences", async t => {
  const { deps, stage, faults, sends, state, requests, probes } = await fixture(t);
  const coordinator = new SwarmDispatchCoordinator({ ...deps, leases: { creating: 1000, queueing: 1000 } });
  t.after(() => coordinator.dispose());
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  const [job, other] = await stage([{}, {}]);
  faults.beforeCreate = async input => {
    if (input.agentId === job.preallocatedAgentId) await blocked;
  };
  faults.send = async () => { throw new Error("uncertain"); };
  const results = await coordinator.dispatchAll([job, other]);
  assert.deepEqual(results.map(item => item.state), ["outcome_unknown", "outcome_unknown"]);
  assert.deepEqual(results.map(item => item.errorCode), ["AGENT_CREATE_UNKNOWN", "DELIVERY_UNKNOWN"]);
  assert.deepEqual(state().reservations.map(item => item.status), ["reserved", "bound"]);
  const alerts = state().parentAlerts ?? [];
  assert.deepEqual(alerts.map(alert => alert.dispatchId).sort(), [job.dispatchId, other.dispatchId].sort());
  assert.ok(alerts.every(alert => alert.kind === "dispatch_outcome_unknown" && alert.recipientId === job.parentAgentId));
  assert.ok(probes.includes(other.preallocatedAgentId));
  assert.deepEqual(await coordinator.recover(state()), []);
  assert.deepEqual(state().parentAlerts, alerts);
  assert.deepEqual([requests.length, sends.length], [2, 1]);
});

test("cold recovery for interrupted create and send reuses observed bindings, idempotency keys and queue evidence", async t => {
  const { stage, deps, coordinator, requests, state, sends, faults, directory, queues } = await fixture(t);
  const [job, other] = await stage([{}, {}]);
  const abortCreate = new AbortController();
  faults.afterCreate = async () => abortCreate.abort();
  await coordinator.dispatch(job, abortCreate.signal);
  assert.equal(state().dispatchJobs![0].phase, "creating");
  const abortQueue = new AbortController();
  faults.send = async (id, messageId) => {
    queues.set(id, [messageId]);
    abortQueue.abort();
  };
  await coordinator.dispatch(other, abortQueue.signal);
  assert.equal(state().dispatchJobs![1].phase, "bound");
  await coordinator.dispose();
  const cold = new SwarmStore({ directory, now });
  t.after(() => cold.dispose());
  await cold.ensureLoaded(serverId, "root");
  const restored = success(await cold.markReconciled(serverId, "root"));
  const service = new SwarmDispatchCoordinator({ ...deps, store: cold });
  t.after(() => service.dispose());
  const results = await service.recover(restored);
  assert.deepEqual(results.map(item => item.state), ["queued", "queued"]);
  assert.equal(requests.length, 2);
  assert.deepEqual(sends.map(item => item.options.messageId), [other.initialMessageId, job.initialMessageId]);
});

test("v0.21.1 interrupted creates and provisioning are probed with a corrupt unrelated claim file", async t => {
  const f = await fixture(t);
  const [creating, provisioning] = await f.stage([{}, { isolation: "worktree", branchName: "topic" }]);
  success(await f.store.saveState(f.state(), {
    dispatchJobs: [{ ...creating, phase: "creating" }, { ...provisioning, phase: "provisioning" }],
  }));
  const cold = await f.restart();
  await writeFile(join(f.directory, "0".repeat(32) + ".json"), "{");
  await cold.service.recover(await cold.load("root"));
  const state = f.state();
  assert.deepEqual(state.dispatchJobs!.map(job => job.errorCode), ["AGENT_CREATE_UNKNOWN", "WORKSPACE_CREATE_UNKNOWN"]);
  for (const [index, job] of state.dispatchJobs!.entries()) {
    const ticket = state.reservations[index];
    assert.equal(job.phase, "outcome_unknown");
    assert.equal(swarmDispatchDeadline(job, ticket), now() + 10_000);
    assert.equal(swarmDispatchDeadline({ ...job, recoveryCount: 2 }, ticket), now() + 20_000);
    assert.equal(swarmDispatchDeadline({ ...job, recoveryCount: 3 }, ticket), null);
  }
  assert.deepEqual([f.requests.length, f.worktreeRequests.length, f.sends.length], [0, 0, 0]);
});

test("CAS rejects wrong generation, attempt, dispatch, phase, nonce epoch and stale launches", async t => {
  const { stage, state, store, coordinator, requests, claims } = await fixture(t);
  const [job] = await stage();
  for (const override of [{ generation: 2 }, { attempt: 2 }, { dispatchId: "other" },
    { phase: "creating" as const }, { recoveryCount: 1 }]) {
    assert.equal(currentSwarmDispatch(state(), { ...job, ...override }), undefined);
  }
  await store.withRootLock(serverId, "root", () => assert.rejects(coordinator.dispatch(job), /DISPATCH_LOCK_HELD/));
  await claims.withWorkspaceLocks({ serverId, rootCommanderId: "root", workspaceIds: ["main"] }, async () => {
    await assert.rejects(coordinator.dispatch(job), /DISPATCH_LOCK_HELD/);
  });
  assert.equal(swarmDispatchDeadline(job, state().reservations[0]), now() + 90_000);
  const expired = { ...job, phase: "creating" as const, phaseUpdatedAtMs: now() + 479_000 };
  assert.equal(swarmDispatchDeadline(expired, state().reservations[0]), now() + 480_000);
  success(await store.saveState(state(), { dispatchJobs: [{ ...job, phase: "cancelled" }] }));
  assert.equal((await coordinator.dispatch(job)).errorCode, "VERSION_CONFLICT");
  assert.equal(requests.length, 0);
});

test("staged worktrees inherit the initial ticket deadline while old snapshots keep their 90s lease", async t => {
  const { stage, state } = await fixture(t);
  const [job] = await stage([{ isolation: "worktree", branchName: "long-queue" }]);
  const [ticket] = state().reservations;
  assert.equal(job.stagedDeadlineMs, now() + 300_000);
  assert.equal(swarmDispatchDeadline(job, ticket), ticket.expiresAtMs);
  assert.equal(swarmDispatchDeadline(job, { ...ticket, expiresAtMs: now() + 60_000 }), now() + 60_000);
  const { stagedDeadlineMs, ...legacy } = job;
  assert.equal(swarmDispatchDeadline(legacy, ticket), now() + 90_000);
  assert.equal(swarmDispatchDeadline({ ...job, phase: "provisioning", phaseUpdatedAtMs: stagedDeadlineMs }, ticket),
    now() + 480_000);
});

test("worktree provisioning caps each Root at four and the host at eight", async t => {
  const { stage, coordinator, faults, worktreeRequests, requests, tree } = await fixture(t);
  tree();
  const jobs: SwarmDispatchJob[] = [];
  for (const root of ["root", "second"]) {
    jobs.push(...await stage(Array.from({ length: 5 }, (_, i) => ({
      isolation: "worktree" as const, branchName: root + "-" + i,
    })), root));
  }
  let signal!: () => void;
  const full = new Promise<void>(resolve => { signal = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  faults.workspaceError = "unknown_branch";
  faults.beforeWorkspaceCreate = async () => {
    if (worktreeRequests.length === 8) signal();
    await blocked;
  };
  const running = coordinator.dispatchAll(jobs);
  try {
    await Promise.race([full, running]);
    await setImmediate();
    assert.equal(worktreeRequests.length, 8);
    assert.equal(worktreeRequests.filter(req => req.source.branchName.startsWith("root-")).length, 4);
  } finally {
    release();
  }
  assert.equal((await running).length, 10);
  assert.equal(worktreeRequests.length, 10);
  assert.equal(requests.length, 0);
});

test("pool caps same-Root and host-wide jobs, dispose releases running and waiting callers", async t => {
  const { stage, coordinator, faults, requests, sends, state, deps } = await fixture(t);
  const jobs: SwarmDispatchJob[] = [];
  for (const id of ["root", "two", "three", "four"]) {
    jobs.push(...await stage(Array.from({ length: 9 }, () => ({})), id));
  }
  let signal!: () => void;
  const full = new Promise<void>(resolve => { signal = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  faults.beforeCreate = async () => {
    if (requests.length === 16) signal();
    await blocked;
  };
  const running = coordinator.dispatchAll(jobs);
  await full;
  await setImmediate();
  assert.equal(requests.length, 16);
  for (const id of ["root", "two", "three", "four"]) {
    assert.equal(requests.filter(input => input.parent === id).length, 4);
  }
  await coordinator.dispose();
  const results = await running;
  const replacement = new SwarmDispatchCoordinator(deps);
  const staged = state().dispatchJobs!.find(item => item.phase === "staged")!;
  assert.equal((await replacement.dispatch(staged)).errorCode, "DISPATCH_BUSY");
  await replacement.dispose();
  release();
  await setImmediate();
  assert.equal(results.length, 36);
  assert.equal(sends.length, 0);
  assert.equal(state().dispatchJobs!.filter(job => job.phase === "staged").length, 5);
});

test("a live tool permission downgrade during SDK creation fences the first message", async t => {
  const { stage, coordinator, state, sends, faults, context } = await fixture(t);
  const [job] = await stage();
  faults.afterCreate = async () => {
    context.getAgentCapabilities = () => ({ tools: true, disabledTools: ["send_agent_prompt"] });
  };
  const result = await coordinator.dispatch(job);
  assert.equal(result.errorCode, "TOOL_DISABLED");
  assert.equal(state().reservations[0].status, "released");
  assert.equal(sends.length, 0);
});

test("definitively refused sends retain the binding and retry with identical content and message ID", async t => {
  const { stage, coordinator, requests, sends, state, faults, probes } = await fixture(t);
  const [job] = await stage();
  faults.send = async () => { throw Object.assign(new Error("queue full"), { accepted: false, code: "QUEUE_FULL" }); };
  const result = await coordinator.dispatch(job);
  assert.equal(result.errorCode, "SEND_REJECTED");
  assert.equal(state().reservations[0].status, "bound");
  faults.send = async () => {};
  const [retried] = await coordinator.recover(state());
  assert.equal(retried.state, "queued");
  assert.equal(requests.length, 1);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0], sends[1]);
  assert.deepEqual(probes, [job.preallocatedAgentId, job.preallocatedAgentId]);
});

test("changed dispatch fences during a host failure never compensate a newer phase", async t => {
  const { stage, coordinator, faults, state, store, requests, sends } = await fixture(t);
  const [job] = await stage();
  faults.beforeCreate = async () => {
    const current = state().dispatchJobs![0];
    success(await store.saveState(state(), { dispatchJobs: [{ ...current, phase: "cancelled" }] }));
    throw new Error("host timeout");
  };
  const result = await coordinator.dispatch(job);
  assert.equal(result.errorCode, "VERSION_CONFLICT");
  assert.equal(state().dispatchJobs![0].phase, "cancelled");
  assert.deepEqual([requests.length, sends.length], [1, 0]);
});

test("unconfirmed worktree provisioning is fenced on restart and never calls create twice", async t => {
  const { stage, coordinator, store, state, worktreeRequests, requests } = await fixture(t);
  const [job] = await stage([{ isolation: "worktree", branchName: "topic" }]);
  success(await store.saveState(state(), { dispatchJobs: [{ ...job, phase: "provisioning" }] }));
  const [result] = await coordinator.recover(state());
  assert.equal(result.state, "outcome_unknown");
  assert.equal(result.errorCode, "WORKSPACE_CREATE_UNKNOWN");
  assert.deepEqual(await coordinator.recover(state()), []);
  assert.deepEqual([worktreeRequests.length, requests.length], [0, 0]);
});

test("a pre-creation branch refusal releases only the failed slot, and a missing queue snapshot never retries a create", async t => {
  const { stage, coordinator, state, tree, faults, requests, sends } = await fixture(t);
  tree();
  faults.workspaceError = "unknown_branch";
  faults.queueUnavailable = true;
  faults.afterCreate = async () => { throw new Error("lost response"); };
  const jobs = await stage([{ isolation: "worktree", branchName: "feature" }, {}]);
  const results = await coordinator.dispatchAll(jobs);
  assert.deepEqual(results.map(item => item.errorCode), ["UNKNOWN_BRANCH", "AGENT_CREATE_UNKNOWN"]);
  assert.deepEqual(state().reservations.map(ticket => ticket.status), ["released", "reserved"]);
  assert.deepEqual(await coordinator.recover(state()), []);
  assert.deepEqual([requests.length, sends.length], [1, 0]);
});

test("a workspace snapshot with an unproven failure keeps the reservation even for a familiar error message", async t => {
  const f = await fixture(t);
  f.tree();
  f.faults.workspaceError = "unknown";
  const [job] = await f.stage([{ isolation: "worktree", branchName: "feature" }]);
  const result = await f.coordinator.dispatch(job);
  assert.equal(result.state, "outcome_unknown");
  assert.equal(result.errorCode, "WORKSPACE_CREATE_UNKNOWN");
  assert.equal(f.state().reservations[0].status, "reserved");
  assert.equal(f.requests.length, 0);
});

test("a live handoff timeout in draining keeps the intent until a later queue receipt", async t => {
  const f = await fixture(t);
  const [job] = await f.stage();
  f.faults.send = async () => {
    success(await f.store.markDraining(serverId, "root"));
    f.faults.queueUnavailable = true;
    throw new Error("TIMEOUT");
  };
  const result = await f.coordinator.dispatch(job);
  assert.equal(result.state, "outcome_unknown");
  assert.equal(result.errorCode, "DELIVERY_UNKNOWN");
  const inFlight = () => Object.values(f.state().deliveryState!).some(c => c.inFlightMessageId === job.initialMessageId);
  assert.ok(inFlight());
  await f.coordinator.recover(f.state());
  assert.ok(inFlight());
  f.faults.queueUnavailable = false;
  f.queues.set(job.preallocatedAgentId, [job.initialMessageId]);
  await f.coordinator.recover(f.state());
  assert.equal(f.state().dispatchJobs![0].phase, "queued");
  assert.equal(inFlight(), false);
  assert.equal(f.sends.length, 1);
});

test("Watchdog backs off failed handoff writes even for repeated outcome_unknown probes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const [job] = await f.stage();
  f.faults.send = async () => {
    success(await f.store.markDraining(serverId, "root"));
    f.faults.queueUnavailable = true;
    throw new Error("TIMEOUT");
  };
  assert.equal((await f.coordinator.dispatch(job)).state, "outcome_unknown");
  let time = now() + 60_000;
  const runtime = new SwarmRuntimeService({
    store: f.store, isReady: () => true, getSettings: () => DEFAULT_TEAM_SETTINGS, homeDir: f.path, now: () => time,
  });
  t.after(() => runtime.dispose());
  runtime["dispatchers"].set(serverId, new SwarmDispatchCoordinator({ ...f.deps, now: () => time }));
  runtime["observedPaseo"] = f.deps.paseo;
  const watchdog = runtime["watchdog"];
  const save = f.store.saveState.bind(f.store);
  let attempts = 0;
  f.store.saveState = async (...args: Parameters<typeof save>) => {
    if (++attempts <= 6) return { ok: false, code: "WRITE_FAILED" };
    return save(...args);
  };
  await watchdog.notifyRootActivity(JSON.stringify([serverId, "root"]));
  for (const delay of [2000, 5000, 15000, 30000, 60000, 60000]) {
    assert.equal(watchdog.getNextDeadlineMs(), time + delay);
    if (attempts === 6) {
      f.faults.queueUnavailable = false;
      f.queues.set(job.preallocatedAgentId, [job.initialMessageId]);
    }
    time += delay;
    t.mock.timers.tick(delay);
    await runtime.flush();
  }
  assert.equal(attempts, 7);
  assert.equal(f.state().dispatchJobs![0].phase, "queued");
  assert.equal(f.sends.length, 1);
  assert.equal(watchdog.getNextDeadlineMs(), null);
});

test("a stopped run cancels staged jobs before another host request", async t => {
  const { stage, coordinator, state, store, requests, sends } = await fixture(t);
  await stage();
  success(await store.markDraining(serverId, "root"));
  const [result] = await coordinator.recover(state());
  assert.equal(result.state, "cancelled");
  assert.equal(state().reservations[0].status, "released");
  assert.deepEqual([requests.length, sends.length], [0, 0]);
});

test("a cold staged existingWorkspaceId excludes another Root with no static paths before consume", async t => {
  const { stage, tree, state, claims, requests, store } = await fixture(t);
  tree();
  const [job] = await stage([{ isolation: "worktree", existingWorkspaceId: "tree" }]);
  assert.equal(state().reservations[0].consumedWorkspaceId, undefined);
  assert.equal(job.phase, "staged");
  const another = success(await store.getOrCreateRun(serverId, "another", "cfg"));
  const scope = { serverId, rootCommanderId: "another", workspaceIds: ["tree"] };
  const locked = await claims.withWorkspaceLocks(scope, lease =>
    lease.commit({ ...another, board: { ...another.board, tasks: state().board.tasks } },
      async () => assert.fail("conflicting second reservation")));
  assert.partialDeepStrictEqual(locked, { ok: false, code: "FILE_CLAIM_CONFLICT" });
  assert.equal(requests.length, 0);
});

test("timed-out host creates keep their physical slots until late settlement, leaving siblings recoverable", async t => {
  const { deps, coordinator, faults, stage, requests, state, sends } = await fixture(t);
  const jobs = await stage(Array.from({ length: 9 }, () => ({})));
  const workspace = deps.paseo.workspaces.ref("main");
  t.mock.method(deps.paseo.workspaces, "ref", (id: string) => {
    assert.equal(id, "main");
    return workspace;
  });
  const create = t.mock.method(workspace.agents, "create");
  let signalFull!: () => void;
  const full = new Promise<void>(resolve => { signalFull = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const lateFailure = new Error("host rejected creation after the local timeout");
  faults.beforeCreate = async input => {
    if (input.agentId === jobs[8].preallocatedAgentId) return;
    if (requests.length === 8) signalFull();
    await blocked;
    throw lateFailure;
  };

  // Expire the real creation leases only once all eight SDK calls are pending.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dispatching = coordinator.dispatchAll(jobs);
  await full;
  const snapshot = state();
  const deadline = swarmDispatchDeadline(snapshot.dispatchJobs![0], snapshot.reservations[0]);
  assert.ok(deadline);
  t.mock.timers.tick(deadline - now());
  const results = await dispatching;
  t.mock.timers.reset();
  assert.equal(requests.length, 8);
  assert.deepEqual(results.slice(0, 8).map(item => item.state), Array(8).fill("outcome_unknown"));
  assert.equal(results[8].errorCode, "DISPATCH_BUSY");
  assert.equal((await coordinator.dispatch(jobs[8])).errorCode, "DISPATCH_BUSY");
  assert.equal(state().dispatchJobs![8].phase, "staged");

  // Wait for the SDK promises tracked by the physical pool, not just the gate.
  const settled = Promise.allSettled(create.mock.calls.map(call => call.result));
  release();
  assert.deepEqual(await settled, Array(8).fill({ status: "rejected", reason: lateFailure }));
  const [resumed] = await coordinator.recover(state());
  assert.equal(resumed.taskId, jobs[8].taskId);
  assert.equal(resumed.state, "queued");
  assert.equal(requests.length, 9);
  assert.deepEqual(sends.map(send => send.id), [jobs[8].preallocatedAgentId]);
});

test("expired host authorization holds capacity through late settlement, once per Worker", async t => {
  const { stage, state } = await fixture(t);
  const [job] = await stage();
  for (const phase of ["provisioning", "creating", "bound", "outcome_unknown"] as const) {
    const input = { rootCommanderId: "root", localServerId: serverId, currentGeneration: job.generation,
      totalCap: 1, roleCaps: { backend: 1 }, capacityKnown: true, nowMs: state().reservations[0].expiresAtMs + 1,
      reservations: state().reservations, dispatchJobs: [{ ...job, phase, errorCode: "PARENT_CLOSED" }] };
    const capacity = computeSwarmAuthoritativeCapacity({ ...input, agents: [] });
    assert.deepEqual([capacity.totalReserved, capacity.totalAvailableSlots, capacity.byRole.backend.reserved], [1, 0, 1]);
    const running = computeSwarmAuthoritativeCapacity({ ...input, agents: [{ agentId: job.preallocatedAgentId,
      status: "running", rootCommanderId: "root", parentAgentId: "root", roleId: "backend" }] });
    assert.deepEqual([running.totalRunning, running.totalReserved], [1, 0]);
    assert.equal(computeSwarmAuthoritativeCapacity({ ...input, agents: [], dispatchJobs: [] }).totalAvailableSlots, 1);
  }
});

test("cold admission counts durable 8/Root and 16/host across other unloaded roots", async t => {
  const f = await fixture(t);
  for (const [id, count] of [["root", 8], ["two", 5], ["three", 3]] as const) {
    const jobs = await f.stage(Array.from({ length: count + 1 }, () => ({})), id);
    const dispatchJobs = jobs.map((job, i) => i === count ? job : { ...job, phase: "outcome_unknown" as const });
    success(await f.store.saveState(f.state(id), { dispatchJobs }));
    if (id === "root") {
      const cold = new SwarmDispatchCoordinator(f.deps);
      assert.equal((await cold.dispatch(jobs[count])).errorCode, "DISPATCH_BUSY");
      await cold.dispose();
    }
  }
  const [next] = await f.stage([{}], "other");
  const fresh = new SwarmDispatchCoordinator(f.deps);
  assert.equal((await fresh.dispatch(next)).errorCode, "DISPATCH_BUSY");
  assert.equal(f.requests.length, 0);
  await fresh.dispose();
});

test("late queue evidence releases a cold slot before admitting a sibling without resending", async t => {
  const f = await fixture(t);
  const jobs = await f.stage(Array.from({ length: 9 }, () => ({})));
  f.faults.send = async () => { throw new Error("uncertain"); };
  const first = await f.coordinator.dispatchAll(jobs.slice(0, 8));
  assert.deepEqual(first.map(item => item.errorCode), Array(8).fill("DELIVERY_UNKNOWN"));
  await f.coordinator.dispose();

  const cold = new SwarmDispatchCoordinator(f.deps);
  t.after(() => cold.dispose());
  assert.equal((await cold.dispatch(jobs[8])).errorCode, "DISPATCH_BUSY");
  f.queues.set(jobs[0].preallocatedAgentId, [jobs[0].initialMessageId]);
  f.faults.send = async () => {};
  const resumed = await cold.recover(f.state());
  assert.deepEqual(resumed.map(item => item.state), ["queued", "queued"]);
  assert.deepEqual(f.state().dispatchJobs!.map(item => item.phase),
    ["queued", ...Array(7).fill("outcome_unknown"), "queued"]);
  assert.equal(f.requests.length, 9);
  assert.equal(f.sends.length, 9);
  assert.deepEqual(new Set(f.sends.map(send => send.options.messageId)), new Set(jobs.map(job => job.initialMessageId)));
});

test("a late closed Worker only settles the creation with the matching nonce and digest", async t => {
  const f = await fixture(t);
  const [job] = await f.stage();
  f.faults.queueUnavailable = true;
  f.faults.afterCreate = async () => { throw new Error("lost response"); };
  assert.equal((await f.coordinator.dispatch(job)).errorCode, "AGENT_CREATE_UNKNOWN");
  await f.coordinator.dispose();
  const cold = new SwarmDispatchCoordinator(f.deps);
  t.after(() => cold.dispose());
  f.faults.queueUnavailable = false;
  const worker = f.agents.get(job.preallocatedAgentId)!;
  const metadata = worker.metadata;
  worker.status = "closed";
  worker.metadata = {};
  assert.deepEqual(await cold.recover(f.state()), []);
  assert.equal(f.state().reservations[0].status, "reserved");
  worker.metadata = metadata;
  const [result] = await cold.recover(f.state());
  assert.equal(result.state, "cancelled");
  assert.equal(f.state().reservations[0].status, "released");
  assert.deepEqual([f.requests.length, f.sends.length], [1, 0]);
});

test("four late completed workspace receipts release every timed-out slot and survive a cold reload", async t => {
  const f = await fixture(t);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: f.main });
  const specs = ["a", "b", "c", "d"].map(branchName => ({ branchName, isolation: "worktree" as const }));
  const jobs = await f.stage([...specs, { isolation: "worktree", branchName: "e" }]);
  type Request = Parameters<HostPaseoApi["workspaces"]["create"]>[0];
  const requests: Request[] = [];
  let signalFull!: () => void;
  const full = new Promise<void>(resolve => { signalFull = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let releaseTransport!: () => void;
  const transport = new Promise<void>(resolve => { releaseTransport = resolve; });
  t.after(releaseTransport);
  const created = t.mock.method(f.deps.paseo.workspaces, "create", async (input: Request) => {
    requests.push(input);
    if (requests.length === 4) signalFull();
    await blocked;
    const job = jobs.find(item => item.workspaceIdempotencyKey === input.idempotencyKey)!;
    assert.equal(input.metadata?.[SWARM_WORKSPACE_RECEIPT_KEY], workspaceRequestDigest(job));
    const id = "late-" + job.taskId;
    f.tree(id, job.branchName!);
    const event = { kind: "workspace" as const, phase: "completed" as const, revision: 2, workspaceId: id,
      agentId: null, error: null, idempotencyKey: job.workspaceIdempotencyKey };
    input.onEvent?.({ ...event, idempotencyKey: "foreign", workspaceId: "wrong" });
    input.onEvent?.(event);
    // A terminal host event can precede the SDK request promise.
    await transport;
    return f.deps.paseo.workspaces.ref(id);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.coordinator.dispatchAll(jobs);
  await full;
  t.mock.timers.tick(300_000);
  const results = await running;
  t.mock.timers.reset();
  assert.deepEqual(results.map(item => item.errorCode), [...Array(4).fill("WORKSPACE_CREATE_UNKNOWN"), "DISPATCH_BUSY"]);
  const all = Promise.all(created.mock.calls.map(call => call.result));
  release();
  const end = performance.now() + 8000;
  while (f.state().dispatchJobs!.some(job => job.phase === "outcome_unknown") && performance.now() < end) await setImmediate();
  const targets = jobs.slice(0, 4).map(job => "late-" + job.taskId);
  assert.deepEqual(f.state().dispatchJobs!.slice(0, 4).map(job => job.targetWorkspaceId), targets);
  created.mock.restore();
  assert.equal((await f.coordinator.dispatch(jobs[4])).state, "queued");
  releaseTransport();
  await all;
  assert.deepEqual([requests.length, f.requests.length, f.sends.length], [4, 1, 1]);
  const cold = await f.restart();
  const restored = await cold.load("root");
  assert.deepEqual(restored.dispatchJobs!.slice(0, 4).map(job => job.completedWorkspaceId), targets);
  assert.deepEqual(restored.reservations.slice(0, 4).map(item => item.status), Array(4).fill("released"));
});

test("only legacy workspace jobs without a launch digest may use exact unmarked branch names", async t => {
  const f = await fixture(t);
  const jobs = await f.stage(["alpha", "beta", "gamma"].map(branchName => ({ branchName, isolation: "worktree" })));
  for (const [i, job] of jobs.entries()) {
    f.tree(job.taskId, job.branchName! + (i === 1 ? "-2" : ""));
    if (i > 0) Object.assign(f.workspaces.get(job.taskId)!, { metadata: {
      [SWARM_WORKSPACE_RECEIPT_KEY]: i === 1 ? workspaceRequestDigest(job) : "wrong",
    } });
  }
  success(await f.store.saveState(f.state(), { dispatchJobs: jobs.map((job, i) => i === 0
    ? { ...job, configDigest: undefined, phase: "provisioning" } : { ...job, phase: "outcome_unknown", errorCode: "WORKSPACE_CREATE_UNKNOWN" }) }));
  const cold = await f.restart();
  await cold.service.recover(await cold.load("root"));
  assert.deepEqual(f.state().dispatchJobs!.map(job => job.targetWorkspaceId), ["task0", "task1", null]);
  assert.equal(f.state().dispatchJobs![2].phase, "outcome_unknown");
  assert.deepEqual([f.worktreeRequests.length, f.requests.length, f.sends.length], [0, 0, 0]);
});

test("eight persisted DELIVERY_UNKNOWN per Root and sixteen per host settle through the bounded read pool before a ninth launch", async t => {
  const f = await fixture(t);
  const roots = ["root", "second"];
  f.faults.send = async () => { throw new Error("uncertain"); };
  for (const root of roots) {
    const jobs = await f.stage(Array.from({ length: root === "root" ? 9 : 8 }, () => ({})), root);
    const results = await f.coordinator.dispatchAll(jobs.slice(0, 8));
    assert.deepEqual(results.map(item => item.errorCode), Array(8).fill("DELIVERY_UNKNOWN"));
    for (const job of jobs.slice(0, 8)) f.queues.set(job.preallocatedAgentId, [job.initialMessageId]);
  }
  const cold = await f.restart();
  const snapshots = await Promise.all(roots.map(cold.load));
  const ninth = snapshots[0].dispatchJobs![8];
  assert.equal((await cold.service.dispatch(ninth)).errorCode, "DISPATCH_BUSY");
  let active = 0, peak = 0;
  const ref = f.deps.paseo.agents.ref.bind(f.deps.paseo.agents);
  t.mock.method(f.deps.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    const list = handle.queue.list.bind(handle.queue);
    Object.assign(handle.queue, { async list() {
      peak = Math.max(peak, ++active);
      await setImmediate();
      active--;
      return list();
    } });
    return handle;
  });
  f.probes.length = 0;
  f.faults.send = async () => {};
  await Promise.all(snapshots.map(state => cold.service.recover(state)));
  assert.equal(peak, SWARM_RECEIPT_PROBES_PER_HOST);
  assert.equal(new Set(f.probes).size, 16);
  for (const root of roots) assert.deepEqual(f.state(root).dispatchJobs!.slice(0, 8).map(job => job.phase), Array(8).fill("queued"));
  if (f.state().dispatchJobs![8].phase === "staged") await cold.service.dispatch(ninth);
  assert.equal(f.state().dispatchJobs![8].phase, "queued");
  assert.deepEqual([f.requests.length, f.sends.length], [17, 17]);
});

for (const marked of [true, false]) {
  test("timed-out workspace requests ignore unmarked exact branches, matching suffixed entries = " + marked, async t => {
    const f = await fixture(t);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: f.main });
    const jobs = await f.stage([...["a", "b", "c", "d"].map(branchName => ({ branchName, isolation: "worktree" as const })), { isolation: "worktree", branchName: "e" }]);
    let release!: () => void;
    let full!: () => void;
    const transport = new Promise<void>(resolve => { release = resolve; });
    const admitted = new Promise<void>(resolve => { full = resolve; });
    t.after(release);
    let count = 0;
    const requests = t.mock.method(f.deps.paseo.workspaces, "create", async () => {
      if (++count === 4) full();
      await transport;
      throw new Error("disconnected");
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const running = f.coordinator.dispatchAll(jobs);
    await admitted;
    t.mock.timers.tick(300_000);
    assert.deepEqual((await running).map(item => item.errorCode), [...Array(4).fill("WORKSPACE_CREATE_UNKNOWN"), "DISPATCH_BUSY"]);
    t.mock.timers.reset();
    release();
    await Promise.allSettled(requests.mock.calls.map(call => call.result));
    for (const job of jobs.slice(0, 4)) {
      f.tree("old-" + job.taskId, job.branchName!);
      if (!marked) continue;
      f.tree(job.taskId, job.branchName! + "-2");
      Object.assign(f.workspaces.get(job.taskId)!, { metadata: { [SWARM_WORKSPACE_RECEIPT_KEY]: workspaceRequestDigest(job) } });
    }
    requests.mock.restore();
    const cold = await f.restart();
    await cold.service.recover(await cold.load("root"));
    const recovered = f.state().dispatchJobs!.slice(0, 4);
    assert.deepEqual(recovered.map(job => job.targetWorkspaceId), marked ? ["task0", "task1", "task2", "task3"] : [null, null, null, null]);
    assert.deepEqual(recovered.map(job => job.errorCode), Array(4).fill(marked ? "WORKSPACE_RECOVERED" : "WORKSPACE_CREATE_UNKNOWN"));
    assert.deepEqual(f.state().reservations.slice(0, 4).map(ticket => ticket.status), Array(4).fill(marked ? "released" : "reserved"));
    assert.equal(f.state().dispatchJobs![4].phase, marked ? "queued" : "staged");
    assert.deepEqual([requests.mock.callCount(), f.requests.length, f.sends.length], marked ? [4, 1, 1] : [4, 0, 0]);
  });
}

for (const method of ["refresh", "list"] as const) {
  test("eight probes keep the four physical " + method + " slots through caller timeouts", async t => {
    const f = await fixture(t);
    const [job] = await f.stage();
    f.agents.set(job.preallocatedAgentId, { id: job.preallocatedAgentId });
    let active = 0;
    let peak = 0;
    let calls = 0;
    let release!: () => void;
    const transport = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    const ref = f.deps.paseo.agents.ref.bind(f.deps.paseo.agents);
    t.mock.method(f.deps.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      const read = method === "refresh" ? handle.refresh.bind(handle) : handle.queue.list.bind(handle.queue);
      Object.assign(method === "refresh" ? handle : handle.queue, { async [method]() {
        calls++;
        peak = Math.max(peak, ++active);
        await transport;
        active--;
        return read();
      } });
      return handle;
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const batch = () => Promise.all(Array.from({ length: 4 }, () => probeSwarmDispatch(f.deps.paseo, job, undefined, 50)));
    const first = batch();
    await setImmediate();
    assert.equal(active, 4);
    t.mock.timers.tick(50);
    assert.ok((await first).every(item => item.status === "unknown"));
    const next = batch();
    await setImmediate();
    assert.deepEqual([active, calls, peak], [4, 4, 4]);
    release();
    assert.ok((await next).every(item => item.status === "found"));
    assert.deepEqual([active, calls, peak], [0, 8, 4]);
  });
}
