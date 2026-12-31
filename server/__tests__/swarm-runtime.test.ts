import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createSwarmWaitingRefResolver, RosterSwarmProgressSchema, swarmBoardDetailOutputSchema, swarmChangesOutputSchema, swarmUpdatesEventSchema,
  WorkspaceSwarmBoardSummarySchema, type SwarmUpdatesEvent,
} from "../../shared/contracts.ts";
import { RosterSnapshotSchema } from "../../shared/roster-timeline.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import {
  decideSwarmBrief, MAX_SWARM_OPERATION_RECEIPTS, MAX_SWARM_PLAN_OPERATION_DIGESTS, postSwarmMessage, readSwarmBoardView,
} from "../../shared/swarm-board.ts";
import { DEFAULT_SWARM_RESERVATION_TTL_MS, getSwarmReservationEffectiveExpiryMs } from "../../shared/swarm-capacity.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { SWARM_TICKET_LABEL_KEY } from "../../shared/swarm-plan.ts";
import { SWARM_LABEL_KEYS, SWARM_METADATA_KEYS } from "../../shared/swarm-scope.ts";
import type { HostAgent, HostPaseoApi } from "../paseo-types.ts";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import { handleWorkspaceTeamState } from "../rpc.ts";
import { buildSwarmDispatchJob, SWARM_LAUNCH_DIGEST_KEY } from "../swarm-dispatch.ts";
import { stageSwarmParentAlert } from "../swarm-doorbell.ts";
import {
  SwarmPlanRequiredError, SwarmRuntimeService, type SwarmCaller, type SwarmDispatch, type SwarmOpenRequest,
  type SwarmPlanResult, type SwarmRuntimeServiceOptions,
} from "../swarm-runtime.ts";
import { resolveLiveSwarmContext, scanSwarmHostAgents } from "../swarm-scope.ts";
import { createSwarmBoardTool, createSwarmPlanTool } from "../swarm-tools.ts";
import { SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL } from "../hooks.ts";
import {
  fileName, InvalidSwarmSnapshotError, SwarmPersistedRootStateSchema, SwarmStore, type SwarmRootRuntimeState,
} from "../swarm-store.ts";

function assertCompensation(state: SwarmRootRuntimeState | null, previous: SwarmRootRuntimeState | null) {
  assert.ok(state?.journal && previous);
  assert.deepEqual(state, { ...previous, journal: state.journal });
  assert.equal(state.journal.events.at(-1)?.kind, "binding_reverted");
  assert.ok(state.journal.seq > (previous.journal?.seq ?? 0));
  assert.deepEqual(state.journal.events.slice(0, previous.journal?.events.length ?? 0), previous.journal?.events ?? []);
}
import { createRosterTool, resolveAgentLiveRosterSnapshot } from "../tools.ts";
import { SwarmWatchdogScheduler } from "../swarm-watchdog.ts";
import { workspaceClaimDigest, workspaceClaimIds } from "../workspace-claim-coordinator.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

const root = { id: "root", status: "idle", cwd: "/home/test/project", workspaceId: "ws", provider: "codex" } as const;
const start = 1_800_000_000_000;
const task = { roleId: "backend", title: "Implement", goal: "Private instructions" };
const plan = (id: string) => ({ operationId: "plan-" + id, tasks: [{ ...task, taskId: id }] });
const claim = (taskId: string) => ({ action: "claim", taskId, operationId: "claim-" + taskId, expectedVersion: 1 });
const openContext = { root, parent: root, maxDepth: 2 } as const;
function commanderContext(paseo: HostPaseoApi) {
  return {
    agent: commanderSnapshot(root.id, root.cwd, root.workspaceId), paseo, notifications, signal: new AbortController().signal,
  };
}

function nativeOpen(spec: SwarmDispatch, agentId: string) {
  return {
    agentId, provider: "codex", workspaceId: root.workspaceId, labels: spec.createAgentParams.labels, metadata: {},
    purpose: "interactive" as const, reason: "create" as const,
  };
}
type Row = Partial<HostAgent> & { id: string };

function success<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

function denied(result: { ok: true } | { ok: false; code: string }, code: string) {
  assert.equal(result.ok ? "ok" : result.code, code);
}

async function fixture(t: TestContext, cap = 5, overrides: Partial<SwarmRuntimeServiceOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-runtime-"));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const env = {
    now: start, ready: true, native: true, fresh: true, version: "catalog:1", wakeups: new Set<string>(),
    providers: [{
      provider: "codex", label: "Codex", enabled: true, status: "ready" as const, defaultModeId: null, modes: [],
      models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }], controls: [],
    }],
    settings: {
      ...DEFAULT_TEAM_SETTINGS,
      presets: [{ ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "main" })) }],
      swarmMode: buildSwarmModeTogglePatch(undefined, true, {
        durationHours: null, concurrencyMode: "target", targetConcurrency: cap, nowMs: start,
      }),
    },
  };
  // This fixture exercises the v0.18 six-label protocol on an existing active window.
  delete env.settings.swarmMode.autoDispatch;
  delete env.settings.swarmMode.peerWake;
  const rows: Row[] = [root];
  const branches = new Map<string, string>();
  const paseo = { workspaces: { ref: (id: string) => ({
    refresh: async () => ({ id, workspaceDirectory: directory, branch: branches.get(id), workspaceKind: "worktree", parentWorkspaceId: root.workspaceId }),
  }) }, agents: {
    list: async () => ({ entries: rows.map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({ address: { serverId: "local" }, refresh: async () => ({ agent: rows.find(row => row.id === id) }) }),
  } } as unknown as HostPaseoApi;
  const options: SwarmRuntimeServiceOptions = {
    directory, homeDir: "/home/test", isReady: () => env.ready, now: () => env.now, getSettings: () => env.settings,
    getAgentCapabilities: () => ({
      tools: true, disabledTools: env.native ? [] : ["create_agent"], limited: false, reasons: [], appendSystemPrompt: true,
    }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: env.fresh, version: env.version, providers: env.providers,
    }) },
    getPendingWakeupAgentIds: () => env.wakeups,
    ...overrides,
  };
  const runtime = new SwarmRuntimeService(options);
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  async function attach(dispatch: SwarmDispatch, id: string, parentAgentId: string = root.id, patch: Partial<Row> = {}) {
    const workspaceId = patch.workspaceId ?? rows.find(row => row.id === parentAgentId)?.workspaceId ?? root.workspaceId;
    if (dispatch.kind === "worktree") branches.set(workspaceId, dispatch.createWorkspaceParams.branchName);
    const { labels } = dispatch.createAgentParams;
    assert.equal(Object.hasOwn(dispatch.createAgentParams, "metadata"), false);
    const authorized = await runtime.authorizeCreateBefore(paseo, {
      config: { provider: "codex", cwd: patch.cwd ?? directory }, metadata: { ...labels }, parentAgentId, workspaceId,
    });
    assert.ok(authorized.metadata?.[SWARM_METADATA_KEYS.createNonce], "create.before must consume a valid ticket");
    const agent: Row = {
      id, parentAgentId, status: "running", labels, workspaceId, cwd: directory, provider: "codex", ...patch,
      metadata: { ...authorized.metadata, ...patch.metadata },
    };
    rows.push(agent);
    return agent;
  }
  return {
    env, rows, paseo, options, runtime, attach, branches, directory,
    state: () => runtime.getRootRunSnapshot("local", root.id)!,
    dispatch: (raw: unknown, caller: SwarmCaller = root) => runtime.planDispatch(paseo, caller, raw),
    board: (raw: unknown, caller: SwarmCaller = root) => runtime.executeBoardAction(paseo, caller, raw),
  };
}

test("waiting refs preserve nonce-named IDs and same-host paths while rejecting private assignments", async t => {
  const { dispatch, attach, board, runtime, paseo } = await fixture(t);
  const created = success(await dispatch({ operationId: "waiting", tasks: [
    { ...task, taskId: "target-nonce" }, { ...task, taskId: "blocked" },
  ] }));
  const worker = await attach(created.dispatches[1], "worker");
  success(await board(claim("blocked"), worker));
  success(await board({
    action: "post", taskId: "blocked", messageKind: "contract", operationId: "contract", expectedVersion: 2,
    contractKey: "api-nonce", contractValue: "Shape",
  }, worker));
  success(await board({ action: "update", taskId: "blocked", status: "in_progress", operationId: "go", expectedVersion: 2 }, worker));
  const blockerPrefix = "等待 /updates 和 /api/v1".padEnd(299, "。");
  const block = {
    action: "update", taskId: "blocked", status: "blocked", operationId: "block", expectedVersion: 3,
    blocker: blockerPrefix + " more details",
    waitingOn: ["target-nonce", "api-nonce", "api-nonce@1", "请检查/Users/fixture/private.txt", "external-nonce",
      "/reports/m4/factory-twin"],
  };
  assert.partialDeepStrictEqual(await board({ ...block, waitingOn: [...block.waitingOn, "createNonce:abc"] }, worker),
    { ok: false, code: "SENSITIVE_CONTENT_REJECTED", issues: [{ field: "waitingOn.6" }] });
  success(await board(block, worker));
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
  const blocked = snapshot?.summary?.tasks.find(item => item.taskId === "blocked");
  assert.deepEqual(blocked?.waitingRefs, [
    { kind: "task", taskId: "target-nonce" },
    { kind: "contract", contractKey: "api-nonce", version: null },
    { kind: "contract", contractKey: "api-nonce", version: 1 },
    { kind: "external", label: "请检查/Users/fixture/private.txt" },
    { kind: "external", label: "external-nonce" },
    { kind: "external", label: "/reports/m4/factory-twin" },
  ]);
  assert.equal(blocked?.blockerSummary, blockerPrefix);
  assert.equal(blocked?.waitingOn,
    "target-nonce, api-nonce, api-nonce@1, 请检查/Users/fixture/private.txt, external-nonce, /reports/m4/factory-twin");
  const result = success(await board({ action: "read" }));
  assert.ok("tasks" in result);
  const indexed = result.tasks.find(item => item.taskId === "blocked");
  assert.ok(indexed && "waitingOn" in indexed);
  assert.equal(indexed.waitingOn, blocked?.waitingOn);
});

test("waiting links check the resolved ID and all external labels before projection", () => {
  const unsafe = ["nonce=private", "password=private", "/Users/fixture/key", "bad\u0000id", "https:alice@example.test"];
  const resolve = createSwarmWaitingRefResolver(unsafe.map(taskId => ({ taskId })),
    [{ contractKey: "nonce=value", version: 1 }]);
  assert.deepEqual(resolve([...unsafe, "nonce=value@1", "https://example.test contact user@example.test,@final.test/a",
    "https://example.test/report（section/Users/fixture/private.txt", "資料/界面/组件.ts"]), [
    { kind: "external", label: "[REDACTED]" },
    { kind: "external", label: "https://example.test/report（section/Users/fixture/private.txt" },
    { kind: "external", label: "資料/界面/组件.ts" },
  ]);
});

test("team_swarm_plan reserves both on-demand explorers in one run and binds their native opens before board reads", async t => {
  const { env, runtime, paseo, rows, state } = await fixture(t, 2);
  const context = commanderContext(paseo);
  const roleId = "explorer";
  assert.equal(env.settings.presets[0].members.find(member => member.roleId === roleId)?.enabled, false);
  const taskIds = ["diag-agv-tasks-coverage", "diag-dual-missing-plan"];
  const response = await createSwarmPlanTool(runtime).execute({
    operationId: "live-qa-diag-20261227a", newRun: true,
    tasks: taskIds.map(taskId => ({ taskId, roleId, isolation: "inherit", title: taskId, goal: "Diagnose coverage" })),
  }, context);
  assert.ok(response.text);
  assert.ok(!response.isError, response.text);
  const result = success(response.structuredContent as SwarmPlanResult);
  assert.partialDeepStrictEqual(result, {
    generation: 1, revision: 1, status: "active", replayed: false,
    authoritativeCapacity: { totalReserved: 2, totalAvailableSlots: 0 },
  });
  assert.equal(state().board.runId, result.runId);
  assert.deepEqual(result.dispatches.map(spec => spec.taskId), taskIds);
  assert.equal(new Set(result.dispatches.map(spec => spec.reservationId)).size, 2);
  assert.equal(state().reservations.length, 2);
  assert.partialDeepStrictEqual(state().reservations, result.dispatches.map(spec => ({
    dispatchId: spec.reservationId, runId: result.runId, taskId: spec.taskId, roleId, status: "reserved",
  })));

  const board = createSwarmBoardTool(runtime);
  for (const spec of result.dispatches) {
    assert.equal(spec.kind, "create");
    assert.doesNotMatch(JSON.stringify(spec.createAgentParams), /:null\b/);
    assert.equal(spec.createAgentParams.labels[LABEL_KEYS.role], roleId);
    const open = nativeOpen(spec, "worker-" + spec.taskId);
    const agent = { ...context.agent, id: open.agentId, parentAgentId: root.id, labels: open.labels };
    rows.push(agent);
    const opened = await runtime.authorizeOpenBefore(paseo, open, openContext);
    assert.partialDeepStrictEqual(opened, { authorized: true, binding: { task: { taskId: spec.taskId, roleId } } });
    const ticket = state().reservations.find(item => item.dispatchId === spec.reservationId);
    assert.partialDeepStrictEqual(ticket, { status: "bound", boundAgentId: agent.id });
    const read = await board.execute({ action: "read" }, { ...context, agent });
    assert.partialDeepStrictEqual(read.structuredContent, { ok: true, runId: result.runId, tasks: [{ taskId: spec.taskId, roleId }] });
  }
  const read = await board.execute({ action: "read" }, context);
  assert.partialDeepStrictEqual(read.structuredContent, {
    ok: true, runId: result.runId, tasks: taskIds.map(taskId => ({ taskId, roleId })),
  });
  for (const taskId of taskIds) {
    const detail = await board.execute({ action: "read", taskId }, context);
    assert.partialDeepStrictEqual(detail.structuredContent, { tasks: [{ taskId, roleId, isolation: "inherit" }] });
  }
});

for (const concurrencyMode of ["target", "multiplier"] as const) {
  test(concurrencyMode + " capacity matches team_get_roster when only an on-demand role matches the provider scope", async t => {
    const { env, runtime, paseo, options, dispatch } = await fixture(t, 5);
    env.providers.push({ ...env.providers[0], provider: "claude", label: "Claude" });
    for (const member of env.settings.presets[0].members) {
      if (member.roleId !== "explorer") member.provider = "claude";
    }
    const { swarmMode } = env.settings;
    swarmMode.concurrencyMode = concurrencyMode;
    swarmMode.multiplier = 2;
    swarmMode.providers = ["codex"];
    const result = success(await dispatch({ operationId: "scoped", tasks: [{ ...task, roleId: "explorer" }] }));
    const capacity = result.authoritativeCapacity;
    const tool = createRosterTool(options.getSettings, options.homeDir, options.catalogCache,
      undefined, undefined, undefined, undefined, runtime);
    const response = await tool.execute({}, commanderContext(paseo));
    const roster = RosterSnapshotSchema.parse(response.structuredContent);
    assert.equal(roster.agentListError, null);
    const cap = concurrencyMode === "target" ? 5 : 6;
    const totalCap = concurrencyMode === "target" ? 5 : roster.members.reduce((sum, member) => sum + member.maxConcurrency, 0);
    assert.partialDeepStrictEqual(capacity, {
      capacityKnown: true, totalCap, totalAvailableSlots: totalCap - 1,
      byRole: { explorer: { effectiveCap: cap, reserved: 1, available: cap - 1 }, backend: { effectiveCap: 2 } },
    });
    assert.partialDeepStrictEqual(roster.swarmCapacity, { totalCap, totalAvailableSlots: totalCap - 1, authoritative: true });
    for (const member of roster.members) {
      assert.equal(capacity.byRole[member.roleId].effectiveCap, member.maxConcurrency);
      assert.equal(capacity.byRole[member.roleId].available, member.availableSlots);
    }
  });

  test(concurrencyMode + " counts running fallback-caller explorers without granting them capacity", async t => {
    const { env, rows, dispatch, paseo, options, directory } = await fixture(t, 4);
    const { presets: [preset], swarmMode } = env.settings;
    preset.members = preset.members.filter(member => ["backend", "explorer"].includes(member.roleId));
    const explorer = preset.members.find(member => member.roleId === "explorer")!;
    explorer.provider = "auto";
    explorer.model = "";
    // This catalog verifies the explicit backend model but supplies no automatic match.
    env.providers[0].models = [];
    swarmMode.providers = ["codex"];
    swarmMode.concurrencyMode = concurrencyMode;
    swarmMode.multiplier = 2;
    const roster = await resolveAgentLiveRosterSnapshot(paseo, root.id, env.settings, options.homeDir, env.providers);
    assert.partialDeepStrictEqual(roster?.members, [
      { roleId: "backend", status: "explicit", maxConcurrency: 4 },
      { roleId: "explorer", enabled: false, status: "fallback-caller", baseMaxConcurrency: 3 },
    ]);
    for (const id of ["first", "second"]) {
      rows.push({ id, parentAgentId: root.id, status: "running", labels: { [LABEL_KEYS.role]: "explorer" } });
    }
    denied(await dispatch({ operationId: "no-model", tasks: [{ ...task, roleId: "explorer" }] }), "UNRESOLVED_MODEL");
    const tasks = ["a", "b", "c", "d"].map(taskId => ({ ...task, taskId }));
    const batch = await dispatch({ operationId: "over-cap", tasks });
    denied(batch, "CAPACITY_EXCEEDED");
    assert.partialDeepStrictEqual(batch, {
      authoritativeCapacity: {
        totalCap: 4, totalRunning: 2, totalAvailableSlots: 2,
        byRole: {
          backend: { effectiveCap: 4, available: 2 },
          explorer: { effectiveCap: 0, available: 0, running: 2 },
        },
      },
    });
    assert.deepEqual(await readdir(directory), []);
  });
}

test("losing a model closes new slots but keeps existing reservations in the authoritative ledger", async t => {
  const { env, dispatch, runtime, paseo } = await fixture(t, 4);
  const explorer = env.settings.presets[0].members.find(member => member.roleId === "explorer")!;
  explorer.provider = "auto";
  explorer.model = "";
  success(await dispatch({ operationId: "reserve", tasks: [{ ...task, roleId: "explorer" }] }));
  env.providers[0].models = [];
  env.version = "catalog:2";
  const summary = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.partialDeepStrictEqual(summary?.authoritativeCapacity, {
    totalReserved: 1, totalAvailableSlots: 3,
    byRole: { explorer: { effectiveCap: 0, available: 0, reserved: 1 } },
  });
});

test("a selectable claude/auto dispatches with and without a provider scope", async t => {
  const { env, dispatch } = await fixture(t);
  const { presets: [preset], swarmMode } = env.settings;
  preset.members = preset.members.filter(member => member.roleId === "backend");
  preset.members[0].provider = "claude";
  preset.members[0].model = "auto";
  const claude = {
    ...env.providers[0], provider: "claude", label: "Claude",
    models: [{ ...env.providers[0].models[0], id: "auto", isSelectable: true }],
  };
  env.providers.push(claude);
  for (const id of ["unscoped", "scoped"]) {
    swarmMode.providers = id === "scoped" ? ["claude"] : [];
    const result = success(await dispatch(plan(id)));
    assert.equal(result.dispatches[0].createAgentParams.provider, "claude/auto");
    assert.equal(result.authoritativeCapacity.byRole.backend.effectiveCap, 5);
  }
});

test("Swarm dispatch skips placeholder primaries for unscoped, filtered and overridden pools", async t => {
  for (const [provider, model, providers, providerPolicy] of [
    ["codex", "auto", [], "filter"],
    ["codex", "auto", ["claude"], "filter"],
    ["codex", "auto", ["codex", "claude"], "override"],
    ["codex", "auto", ["claude"], "override"],
    ["claude", "<pick>", ["claude"], "override"],
  ] as const) {
    const { env, dispatch } = await fixture(t);
    const { presets: [preset], swarmMode } = env.settings;
    const [codex] = env.providers;
    const claude = {
      ...codex, provider: "claude", label: "Claude",
      models: ["<pick>", "auto"].map(id => ({ ...codex.models[0], id, isSelectable: true })),
    };
    codex.models = [];
    env.providers.push(claude);
    preset.members = preset.members.filter(member => member.roleId === "backend");
    preset.members[0] = {
      ...preset.members[0], provider, model,
      additionalModels: [{ provider: "claude", model: "auto", thinkingOptionId: "", modeId: "", features: {} }],
    };
    swarmMode.providers = [...providers];
    swarmMode.providerPolicy = providerPolicy;
    const result = success(await dispatch(plan("promote")));
    assert.equal(result.dispatches[0].createAgentParams.provider, "claude/auto");
    assert.partialDeepStrictEqual(result.authoritativeCapacity, {
      totalCap: 5, byRole: { backend: { effectiveCap: 5, reserved: 1, available: 4 } },
    });
  }
});

test("disabled Swarm keeps ready provider verification on both roster and workspace placeholder models", async t => {
  const { env, options, paseo } = await fixture(t);
  const { presets: [preset], swarmMode } = env.settings;
  env.settings.swarmMode = buildSwarmModeTogglePatch(swarmMode, false);
  env.providers[0].models = [];
  preset.members = preset.members.slice(0, 2);
  preset.members[0].model = "auto";
  preset.members[1].model = "<pick>";
  const tool = createRosterTool(options.getSettings, options.homeDir, options.catalogCache);
  const roster = await tool.execute({}, commanderContext(paseo));
  const panel = await handleWorkspaceTeamState({ workspaceId: root.workspaceId, agentId: root.id },
    paseo, env.settings, options.homeDir, env.providers);
  const expected = preset.members.map(({ provider, model, maxConcurrency }) => ({
    provider, model, maxConcurrency, availableSlots: maxConcurrency, swarmProviderVerified: true,
  }));
  assert.partialDeepStrictEqual(roster.structuredContent, { members: expected });
  assert.partialDeepStrictEqual(panel.resolvedMembers, expected);
});

test("an unreadable child scan leaves only dispatchable workspace slots unknown before the first snapshot", async t => {
  const { env, paseo, options, runtime } = await fixture(t);
  const explorer = env.settings.presets[0].members.find(member => member.roleId === "explorer")!;
  explorer.provider = "auto";
  explorer.model = "";
  env.providers[0].models = [];
  const list = paseo.agents.list;
  t.mock.method(paseo.agents, "list", async (input: Parameters<typeof list>[0]) => {
    if (input?.filter?.labels) throw new Error("child listing unavailable");
    return list(input);
  });
  const panel = await handleWorkspaceTeamState({ workspaceId: root.workspaceId, agentId: root.id },
    paseo, env.settings, options.homeDir, env.providers, undefined, undefined, runtime);
  assert.equal(panel.swarmBoard, undefined);
  assert.equal(panel.swarmCapacity?.capacityKnown, false);
  assert.partialDeepStrictEqual(panel.resolvedMembers.find(member => member.roleId === "explorer"), {
    status: "fallback-caller", availableSlots: 0,
  });
  const backend = panel.resolvedMembers.find(member => member.roleId === "backend");
  assert.equal(backend?.status, "explicit");
  assert.equal(backend.availableSlots, undefined);
});

async function readCapacityViews({ env, paseo, options, runtime }: Awaited<ReturnType<typeof fixture>>) {
  const tool = createRosterTool(options.getSettings, options.homeDir, options.catalogCache,
    undefined, undefined, undefined, undefined, runtime);
  const response = await tool.execute({}, commanderContext(paseo));
  const roster = RosterSnapshotSchema.parse(response.structuredContent);
  const live = await resolveAgentLiveRosterSnapshot(paseo, root.id, env.settings, options.homeDir, env.providers,
    undefined, undefined, undefined, options.catalogCache, runtime);
  assert.ok(live);
  const panel = await handleWorkspaceTeamState({ workspaceId: root.workspaceId, agentId: root.id },
    paseo, env.settings, options.homeDir, env.providers, undefined, undefined, runtime);
  assert.equal(roster.agentListError, null);
  assert.equal(live.agentListError, null);
  return { roster, live, panel, text: response.text ?? "" };
}

test("roster, live history and workspace retain fallback-caller counts and zero slots across the first snapshot", async t => {
  const setup = await fixture(t);
  const { env, rows, dispatch } = setup;
  const explorer = env.settings.presets[0].members.find(member => member.roleId === "explorer")!;
  explorer.provider = "auto";
  explorer.model = "";
  env.providers[0].models = [];
  env.settings.swarmMode.providers = ["codex"];
  for (const status of ["running", "idle"] as const) {
    rows.push({
      ...commanderSnapshot(status, root.cwd, root.workspaceId), status, parentAgentId: root.id, model: "main",
      labels: { [LABEL_KEYS.role]: "explorer" },
    });
  }
  for (const phase of ["before", "after"]) {
    if (phase === "after") success(await dispatch(plan("first")));
    const { roster, live, panel } = await readCapacityViews(setup);
    assert.equal(Boolean(panel.swarmBoard), phase === "after");
    for (const view of [roster, live, panel]) {
      assert.equal(view.swarmCapacity?.totalCap, 5);
      assert.equal(Boolean(view.swarmCapacity?.authoritative), phase === "after");
      const members = "members" in view ? view.members : view.resolvedMembers;
      assert.partialDeepStrictEqual(members.find(member => member.roleId === "explorer"), {
        status: "fallback-caller", maxConcurrency: 3, runningCount: 1, idleCount: 1, availableSlots: 0,
      });
    }
  }
});

test("roster explains an undispatchable explorer with all five target slots free before and after the first snapshot", async t => {
  const { env, dispatch, options, paseo, runtime } = await fixture(t, 5);
  const [preset] = env.settings.presets;
  preset.members = preset.members.filter(member => member.roleId === "backend" || member.roleId === "explorer");
  const explorer = preset.members.find(member => member.roleId === "explorer")!;
  explorer.provider = "auto";
  explorer.model = "";
  env.providers[0].models = [];
  const tool = createRosterTool(options.getSettings, options.homeDir, options.catalogCache,
    undefined, undefined, undefined, undefined, runtime);
  const read = () => tool.execute({}, commanderContext(paseo));
  for (const phase of ["before", "after"]) {
    if (phase === "after") {
      const [reservation] = success(await dispatch(plan("first"))).dispatches;
      env.now = reservation.expiresAtMs;
    }
    const result = await read();
    const roster = RosterSnapshotSchema.parse(result.structuredContent);
    assert.equal(Boolean(roster.swarmCapacity?.authoritative), phase === "after");
    assert.partialDeepStrictEqual(roster.swarmCapacity, {
      capacityKnown: true, totalCap: 5, totalRunning: 0, totalAvailableSlots: 5,
    });
    assert.equal(roster.members.find(member => member.roleId === "backend")?.availableSlots, 5);
    assert.partialDeepStrictEqual(roster.members.find(member => member.roleId === "explorer"), {
      status: "fallback-caller", availableSlots: 0,
    });
    assert.match(result.text ?? "", /剩余总槽位 5/);
    assert.match(result.text ?? "", /`explorer`.*\n.*剩余槽位 0（当前模型不可派发，请先在设置或会话中配置可用模型）/);
    assert.doesNotMatch(result.text ?? "", /已达 Swarm 总并发上限|已达并行上限/);
  }
  t.mock.method(paseo.agents, "list", async () => { throw new Error("child listing unavailable"); });
  const unknown = (await read()).text ?? "";
  assert.match(unknown, /`explorer`.*\n.*当前占用未知.*可派槽位 0.*当前模型不可派发/);
  assert.match(unknown, /`backend`.*\n.*当前占用未知，请重新查询后再派发（可派槽位 0）$/m);
});

test("a placeholder model cannot authorize scoped dispatch or advertise a target cap before the first snapshot", async t => {
  const setup = await fixture(t);
  const { env, dispatch } = setup;
  const { presets: [preset], swarmMode } = env.settings;
  preset.members = preset.members.filter(member => member.roleId === "backend");
  preset.members[0].model = "auto";
  env.providers[0].models = [];
  for (const catalog of [env.providers, []]) {
    env.providers = catalog;
    swarmMode.providers = [];
    denied(await dispatch(plan("unresolved")), "UNRESOLVED_MODEL");
    swarmMode.providers = ["codex"];
    const { roster, live, panel, text } = await readCapacityViews(setup);
    assert.equal(panel.swarmBoard, undefined);
    for (const view of [roster, live, panel]) {
      assert.equal(view.swarmCapacity, undefined);
      const [backend] = "members" in view ? view.members : view.resolvedMembers;
      assert.partialDeepStrictEqual(backend, { maxConcurrency: 2, availableSlots: 0 });
    }
    assert.match(text, /总上限 5 暂未生效/);
    assert.match(live.markdownText ?? "", /总上限 5 暂未生效/);
    denied(await dispatch(plan("scoped")), "PROVIDER_SCOPE");
  }
});

test("a role outside the preset rejects the entire batch including valid on-demand tasks", async t => {
  const { dispatch, directory } = await fixture(t);
  denied(await dispatch({ operationId: "unknown-role", tasks: [
    { ...task, taskId: "valid", roleId: "explorer" }, { ...task, taskId: "unknown", roleId: "missing-role" },
  ] }), "ROLE_MISMATCH");
  assert.deepEqual(await readdir(directory), []);
});

test("20 simultaneous plans saturate exactly the authoritative cap, including running and pending wakeups", async t => {
  const { rows, dispatch, state, env } = await fixture(t, 6);
  for (const [id, status] of [["busy", "running"], ["queued", "idle"], ["standby", "idle"]] as const) {
    rows.push({ id, status, parentAgentId: root.id, labels: { [LABEL_KEYS.role]: task.roleId } });
  }
  env.wakeups.add("queued");
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => dispatch(plan("T" + i))));
  assert.equal(results.filter(result => result.ok).length, 4);
  for (const rejected of results.filter(result => !result.ok)) {
    assert.equal(rejected.code, "CAPACITY_EXCEEDED");
    assert.partialDeepStrictEqual(rejected, {
      authoritativeCapacity: { totalCap: 6, totalRunning: 1, totalReserved: 4, totalPendingWakeup: 1, totalAvailableSlots: 0 },
    });
  }
  assert.equal(state().board.tasks.length, 4);
  assert.equal(state().board.revision, 4);
  assert.equal(new Set(state().reservations.map(ticket => ticket.dispatchId)).size, 4);
});

test("tool inputs reject separately quoted and whole-argument curl credentials before any host read", async t => {
  const { dispatch, board, paseo, directory } = await fixture(t);
  const list = t.mock.method(paseo.agents, "list");
  for (const flag of ["--user", "--proxy-user", "-u", "-U"]) {
    for (const quote of ['"', "'"]) {
      const option = quote + flag + quote;
      const args = [
        option + " demo:example", option + ' "demo:example"', option + " 'demo:example'",
        quote + flag + "=demo:example" + quote,
      ];
      if (flag === "-u" || flag === "-U") args.push(quote + flag + "demo:example" + quote);
      for (const arg of args) {
        const body = "curl " + arg;
        denied(await dispatch({ ...plan("secret"), goal: body }), "SENSITIVE_CONTENT_REJECTED");
        denied(await board({ action: "post", operationId: "secret", expectedVersion: 0, messageKind: "finding", body }),
          "SENSITIVE_CONTENT_REJECTED");
      }
    }
  }
  assert.equal(list.mock.callCount(), 0);
  assert.deepEqual(await readdir(directory), []);
  assert.equal(success(await dispatch({ ...plan("ui"), goal: "design-token: theme and auth-token-ui" })).dispatches.length, 1);
});

test("atomic rejection for partial batches, role caps, DAG and shared resources", async t => {
  const { dispatch, state, env, directory } = await fixture(t, 2);
  const tasks = ["a", "b", "c"].map(taskId => ({ ...task, taskId }));
  denied(await dispatch({ operationId: "big", tasks }), "CAPACITY_EXCEEDED");
  assert.deepEqual(await readdir(directory), []);
  denied(await dispatch({ operationId: "cycle", tasks: [
    { ...tasks[0], dependsOn: ["b"] }, { ...tasks[1], dependsOn: ["a"] },
  ] }), "UNMET_DEPENDENCY");
  denied(await dispatch({ operationId: "overlap", tasks: tasks.slice(0, 2).map(item => ({
    ...item, writePaths: ["server/foo.ts"],
  })) }), "BATCH_CONFLICT");
  env.settings.swarmMode.concurrencyMode = "multiplier";
  env.settings.swarmMode.multiplier = 2;
  env.settings.presets[0].members[0].maxConcurrency = 1;
  success(await dispatch(plan("first")));
  const before = state();
  denied(await dispatch({ operationId: "too-many", tasks: tasks.slice(0, 2) }), "CAPACITY_EXCEEDED");
  denied(await dispatch({ operationId: "rotate", newRun: true, tasks }), "CAPACITY_EXCEEDED");
  assert.equal(before, state());
});

test("operationId retries return read-only worktree receipts and preserve the run even for newRun", async t => {
  const { dispatch, attach, state, env, runtime, paseo } = await fixture(t);
  const input = { operationId: "open", newRun: true, tasks: [
    { ...task, taskId: "A", isolation: "worktree" }, { ...task, taskId: "B" },
  ] };
  const [first, again] = (await Promise.all([dispatch(input), dispatch(input)])).map(result => success(result));
  assert.equal(first.dispatches.length, 2);
  assert.deepEqual(again.dispatches, []);
  assert.equal(again.existingReservations.length, 2);
  assert.equal(again.replayed, true);
  assert.equal(state().runGeneration, 1);
  denied(await dispatch({ ...input, goal: "different" }), "OPERATION_ID_CONFLICT");
  const agent = await attach(first.dispatches[0], "a", root.id, { workspaceId: "new-worktree" });
  await runtime.onAgentCreated(paseo, agent);
  assert.equal(state().reservations[0].boundAgentId, agent.id);
  assert.deepEqual(success(await dispatch(input)).dispatches, []);
  env.now += 90_000;
  const before = state();
  const replay = success(await dispatch(input));
  assert.deepEqual(replay.dispatches, []);
  assert.deepEqual(replay.existingReservations.map(ticket => ticket.status), ["bound", "expired"]);
  assert.equal(state(), before);
  assert.deepEqual(state().reservations.map(ticket => ticket.status), ["bound", "reserved"]);
  assert.equal(state().board.revision, 1);
  await runtime.onAgentEnded(paseo, agent, true);
  assert.equal(state().reservations[0].status, "released");
});

async function missingWorkspacePlan(t: TestContext, unbound = false) {
  const { dispatch, runtime, options, attach, board, rows, paseo, directory, env } = await fixture(t);
  const first = success(await dispatch({ operationId: "seed", tasks: [
    { ...task, taskId: "old", writePaths: ["a.ts", "b.ts", "c.ts"] },
  ] }));
  if (!unbound) {
    const worker = await attach(first.dispatches[0], "worker");
    success(await board(claim("old"), worker));
    success(await board({ action: "update", taskId: "old", operationId: "work", expectedVersion: 2, status: "in_progress" }, worker));
  }
  await runtime.dispose();
  const snapshotPath = join(directory, fileName("local", root.id));
  const current = commanderSnapshot("other", "/home/test/other", "other-ws");
  rows.splice(0, rows.length, current);
  const archivedAt = new Date(start).toISOString();
  const agents = new Map<string, Row>([
    [root.id, { ...root, archivedAt }], ["worker", { id: "worker", archivedAt, status: "idle" }],
  ]);
  let workspaceReads = 0;
  const agentReads: string[] = [];
  let cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const assertOutsideLocks = () => {
    assert.equal(cold["store"].isRootLockHeld(), false);
    assert.ok(!cold["coordinators"].get("local")?.isWorkspaceLockHeld());
  };
  const host = {
    workspace: async (_read: number): Promise<unknown> => { throw new Error("Workspace " + root.workspaceId + " not found"); },
    agent: async (id: string): Promise<unknown> => ({ agent: agents.get(id) }),
  };
  const coldHost = {
    workspaces: { ref: (id: string) => id !== root.workspaceId ? paseo.workspaces.ref(id) :
      { refresh: () => { assertOutsideLocks(); return host.workspace(++workspaceReads); } } },
    agents: { ...paseo.agents, ref: (id: string) => id === current.id ? paseo.agents.ref(id) : {
      address: { serverId: "local" },
      refresh: () => { assertOutsideLocks(); agentReads.push(id); return host.agent(id); },
    } },
  } as unknown as HostPaseoApi;
  const restart = async () => {
    await cold.dispose();
    cold = new SwarmRuntimeService(options);
  };
  const planOther = async (taskId = "current", path = "a.ts") => {
    const response = await createSwarmPlanTool(cold).execute({
      operationId: "next-" + taskId, tasks: [{ ...task, taskId, writePaths: [path] }],
    }, { ...commanderContext(coldHost), agent: current });
    return response.structuredContent as SwarmPlanResult;
  };
  const read = async () => SwarmPersistedRootStateSchema.parse(JSON.parse(await readFile(snapshotPath, "utf8")));
  const snapshot = await read();
  if (!unbound) env.now = getSwarmReservationEffectiveExpiryMs(snapshot.reservations[0]);
  const save = () => writeFile(snapshotPath, JSON.stringify(SwarmPersistedRootStateSchema.parse(snapshot)));
  return { planOther, agents, host, agentReads, workspaceReads: () => workspaceReads, snapshot, save, env, directory,
    read, restart, snapshotPath, cold, coldHost };
}

test("team_swarm_plan recovers past an archived Root and worker in a deleted workspace", async t => {
  const { planOther, agentReads, workspaceReads, snapshot, read, env } = await missingWorkspacePlan(t);
  env.now--;
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.deepEqual(await read(), snapshot);
  env.now++;
  assert.equal(success(await planOther()).dispatches.length, 1);
  assert.equal(workspaceReads(), 4);
  assert.deepEqual(agentReads, [root.id, "worker", "worker", root.id]);
  const retired = await read();
  assert.deepEqual(workspaceClaimIds(retired), []);
  assert.equal(retired.board.revision, snapshot.board.revision + 1);
  assert.equal(retired.board.status, "completed");
  assert.partialDeepStrictEqual(retired.board.tasks[0], {
    status: "failed", dropped: true, version: snapshot.board.tasks[0].version + 1, updatedAtMs: env.now,
  });
  assert.partialDeepStrictEqual(retired.reservations[0], { status: "expired", releaseReason: "timeout" });
  const view = success(readSwarmBoardView(retired.board, { actor: {
    serverId: "local", rootCommanderId: root.id, runId: retired.board.runId, generation: retired.board.generation,
    roleId: "commander", agentId: root.id, bound: true,
  } }));
  assert.partialDeepStrictEqual(view.counts, { failed: 1, total: 1, in_progress: 0 });
});

test("missing workspaces still fence live Roots and workers, including closed Commanders", async t => {
  const { planOther, agents } = await missingWorkspacePlan(t);
  const archived = agents.get(root.id)!;
  for (const status of ["idle", "closed"] as const) {
    agents.set(root.id, { ...root, archivedAt: null, status });
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  }
  agents.set(root.id, archived);
  for (const status of ["running", "initializing", "idle", "error"] as const) {
    agents.set("worker", { id: "worker", archivedAt: null, status });
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  }
  agents.set("worker", { id: "worker", archivedAt: null, status: "closed" });
  success(await planOther());
});

test("recovery requires two definitive workspace misses and conclusive agent reads", async t => {
  const { planOther, host, agentReads, workspaceReads } = await missingWorkspacePlan(t);
  for (const failure of [
    new Error("connection reset"), new Error("DNS host not found"), new Error("Workspace ws not found (timeout)"),
    Object.assign(new Error("Workspace ws not found"), { name: "AbortError" }),
    Object.assign(new Error("Workspace ws not found"), { transient: true }),
    Object.assign(new Error("Workspace ws not found"), { cancelled: true }),
    { code: "WORKSPACE_NOT_FOUND", resourceType: "workspace", resourceId: root.workspaceId, retryable: true },
    Object.assign(new Error("not found"), { name: "NetworkError" }),
    Object.assign(new Error("Workspace ws not found"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("DNS host not found"), { code: "NOT_FOUND" }),
    Object.assign(new Error("Workspace other-ws not found"), { code: "NOT_FOUND" }),
  ]) {
    const before = workspaceReads();
    host.workspace = async () => { throw failure; };
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.equal(workspaceReads(), before + 1);
  }
  for (const second of [async () => { throw new Error("offline"); }, async () => ({ id: root.workspaceId }),
    async () => undefined]) {
    const before = workspaceReads();
    host.workspace = async read => read === before + 1 ? null : second();
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  }
  assert.deepEqual(agentReads, []);
  host.workspace = async () => null;
  for (const id of [root.id, "worker"]) {
    host.agent = async target => {
      if (target === id) throw new Error("Agent not found: " + id + " (host read timeout)");
      return null;
    };
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  }
  host.agent = async () => ({ agent: { id: "wrong", archivedAt: new Date(start).toISOString() } });
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  host.agent = async id => {
    if (id === root.id) throw new Error("Agent " + id + " not found");
    return null;
  };
  success(await planOther());
});

test("ambiguous workspace or agent lookup failures never prove deletion", async t => {
  const { planOther, host, agentReads } = await missingWorkspacePlan(t);
  const ambiguous = [
    async () => undefined,
    async () => { throw new Error("not found"); },
    async () => { throw { code: "NOT_FOUND" }; },
    async () => { throw { code: "AGENT_NOT_FOUND" }; },
    async () => { throw { code: "WORKSPACE_NOT_FOUND" }; },
    async () => { throw { code: "WORKSPACE_NOT_FOUND", resourceId: root.workspaceId }; },
    async () => { throw { code: "AGENT_NOT_FOUND", resourceType: "agent" }; },
    async () => { throw { code: "AGENT_NOT_FOUND", message: "agent not found" }; },
    async () => { throw { code: "WORKSPACE_NOT_FOUND", message: "workspace not found" }; },
    async () => { throw { code: "NOT_FOUND", name: "CancelledError", message: "Workspace ws not found" }; },
    async () => { throw { code: "NOT_FOUND", resourceType: "agent", resourceId: "different" }; },
  ];
  for (const read of ambiguous) {
    host.workspace = read;
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  }
  host.workspace = async () => { throw new Error("Workspace WS not found"); };
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.deepEqual(agentReads, []);
  host.workspace = async () => { throw { code: "NOT_FOUND", resourceType: "workspace", resourceId: root.workspaceId }; };
  for (const id of [root.id, "worker"]) {
    for (const read of ambiguous) {
      host.agent = async target => target === id ? read() : null;
      denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
      assert.equal(agentReads.at(-1), id);
    }
  }
  host.agent = async id => { throw { code: "AGENT_NOT_FOUND", resourceType: "agent", resourceId: id }; };
  success(await planOther());
});

test("cold recovery retains unbound reservations from the full snapshot", async t => {
  const { planOther } = await missingWorkspacePlan(t, true);
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
});

function recoveryJob(snapshot: ReturnType<typeof SwarmPersistedRootStateSchema.parse>) {
  return buildSwarmDispatchJob({
    board: snapshot.board, reservation: snapshot.reservations[0], operationId: "seed", model: "main", nowMs: start,
    decision: { allowed: false, code: "MODE_CEILING_UNVERIFIED", reason: "test", fallbackToManual: true },
  });
}

test("started jobs without tickets, manual bindings and consumed tickets retain their live holders", async t => {
  const { planOther, agents, snapshot, save, read, agentReads } = await missingWorkspacePlan(t, true);
  const job = recoveryJob(snapshot);
  const [ticket] = snapshot.reservations;
  snapshot.board.tasks[0].workspaceId = root.workspaceId;
  snapshot.reservations = [];
  snapshot.dispatchJobs = [{ ...job, phase: "started", targetWorkspaceId: root.workspaceId }];
  const verify = async (id: string) => {
    agents.set(id, { id, status: "running" });
    await save();
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.equal(agentReads.at(-1), id);
    assert.deepEqual(await read(), snapshot);
    agents.set(id, { id, status: "closed" });
  };
  await verify(job.preallocatedAgentId);
  snapshot.dispatchJobs[0].parentAgentId = "lead";
  await verify("lead");
  snapshot.dispatchJobs = [];
  snapshot.manualBindings = [{
    serverId: "local", rootCommanderId: root.id, runId: snapshot.board.runId, generation: snapshot.runGeneration,
    roleId: task.roleId, presetId: "preset", provider: "codex", taskId: job.taskId, dispatchId: job.dispatchId,
    attempt: 1, workspaceId: root.workspaceId, agentId: "manual", parentAgentId: "manual-lead", depth: 2, leadFlag: false,
  }];
  await verify("manual-lead");
  await verify("manual");
  snapshot.manualBindings = [];
  snapshot.reservations = [{ ...ticket, status: "released", parentAgentId: "parent", boundAgentId: "former",
    consumedAtMs: start, consumedWorkspaceId: root.workspaceId }];
  await verify("parent");
  await verify("former");
  success(await planOther());
});

test("recovery rechecks earlier agents and the missing workspace after reading the last Worker", async t => {
  const { planOther, agents, host, read, snapshot, directory } = await missingWorkspacePlan(t);
  const archived = agents.get(root.id)!;
  for (const change of ["root", "archive timestamp", "workspace"]) {
    let restored = false;
    agents.set(root.id, archived);
    host.workspace = async () => restored ? { id: root.workspaceId, workspaceDirectory: directory } : null;
    host.agent = async id => {
      if (id === "worker") {
        if (change === "root") agents.set(root.id, { ...root, status: "running" });
        if (change === "archive timestamp") agents.set(root.id, { ...archived, archivedAt: new Date(start + 1).toISOString() });
        if (change === "workspace") restored = true;
      }
      return { agent: agents.get(id) };
    };
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.deepEqual(await read(), snapshot);
  }
});

test("a lifecycle open after verification invalidates the synchronous retirement guard", async t => {
  const { cold, coldHost, planOther, read, snapshot } = await missingWorkspacePlan(t);
  atSnapshotPhase(cold["store"], "afterRename", () => cold.onAgentLifecycleOpened(coldHost, root.id));
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.deepEqual(await read(), snapshot);
  assert.equal(cold["verifyingRetirements"].size, 0);
  assert.equal((await cold["store"].readClaimRoots("local")).complete, true);
});

function watchRetirement(api: HostPaseoApi) {
  type Listener = (value: unknown) => void;
  type Observer = { update: Listener; snapshot: Listener; error: Listener };
  let agent: Listener | undefined;
  let workspace: Listener | undefined;
  let observer: Observer | undefined;
  const initial = { agents: [] as { agent: Row }[], workspaces: [] as { id: string; background?: boolean }[] };
  const directories = new Map<string, { subscriptionId: string | null }>();
  function openDirectory(name: keyof typeof initial) {
    const subscription = {
      subscriptionId: name as string | null,
      async release() { assert.ok(directories.delete(name)); },
    };
    directories.set(name, subscription);
    return { subscriptionId: name, subscription, entries: initial[name], pageInfo: { nextCursor: null } };
  }
  const stream = {
    subscriptionId: "watch" as string | null,
    ready: Promise.resolve({ subscriptionId: "watch" }),
    subscribe(listener: Observer) {
      observer = listener;
      listener.snapshot({ subscriptionId: "watch" });
      return () => { observer = undefined; };
    },
    releases: 0,
    async release() { this.releases++; },
  };
  const list = api.agents.list;
  Object.assign(api.agents, {
    subscribe(listener: Listener) {
      agent = listener;
      return () => { agent = undefined; };
    },
    async list(query: Parameters<typeof list>[0]) {
      if (!query?.subscribe) return list(query);
      assert.ok(agent);
      assert.equal(query.filter?.includeArchived, true);
      return openDirectory("agents");
    },
  });
  Object.assign(api.workspaces, {
    subscribe(listener: Listener) {
      workspace = listener;
      return () => { workspace = undefined; };
    },
    async list(query: Parameters<typeof api.workspaces.list>[0]) {
      assert.ok(workspace && query?.subscribe);
      assert.equal(query.filter?.query, root.workspaceId);
      assert.equal(query.filter?.idPrefix, undefined);
      return openDirectory("workspaces");
    },
  });
  Object.assign(api, { observeEvents(types: string[]) {
    assert.ok(types.includes("workspace_setup_progress") && types.includes("agent_attention_required"));
    return stream;
  } });
  return {
    stream, directories, initial,
    get agents() { assert.ok(agent && directories.has("agents")); return agent; },
    get workspaces() { assert.ok(workspace && directories.has("workspaces")); return workspace; },
    get events() { assert.ok(observer); return observer; },
    checkReleased() {
      assert.equal(agent, undefined);
      assert.equal(workspace, undefined);
      assert.equal(observer, undefined);
      assert.equal(stream.releases, 1);
      assert.equal(directories.size, 0);
    },
  };
}

for (const signal of [
  "agent", "workspace", "setup", "activity", "reconnect", "reset", "disconnect", "error",
  "agent update", "workspace update", "directory reconnect", "directory disconnect",
] as const) {
  test("retirement observes " + signal + " through the final commit guard and releases all listeners", async t => {
    const { planOther, cold, coldHost, snapshot, read, host, agents } = await missingWorkspacePlan(t);
    const watch = watchRetirement(coldHost);
    let reads = 0;
    host.agent = async id => {
      assert.equal(typeof watch.agents, "function");
      assert.equal(typeof watch.events.update, "function");
      if (++reads === 4 && signal === "agent") {
        watch.agents({ kind: "upsert", agent: { id: "worker", status: "running" } });
      }
      return { agent: agents.get(id) };
    };
    let fired = false;
    if (signal !== "agent") atSnapshotPhase(cold["store"], "beforeRename", () => {
      fired = true;
      switch (signal) {
        case "workspace": watch.workspaces({ kind: "upsert", workspace: { id: root.workspaceId } }); break;
        case "agent update": watch.events.update({ type: "agent_update", payload: {
          kind: "upsert", agent: { ...agents.get("worker"), archivedAt: new Date(start + 1).toISOString() },
        } }); break;
        case "workspace update": watch.events.update({ type: "workspace_update", payload: { kind: "remove", id: root.workspaceId } }); break;
        case "directory reconnect": watch.directories.get("agents")!.subscriptionId = "new-agents"; break;
        case "directory disconnect": watch.directories.get("workspaces")!.subscriptionId = null; break;
        case "setup": watch.events.update({ type: "workspace_setup_progress", payload: { workspaceId: root.workspaceId } }); break;
        case "activity": watch.events.update({ type: "agent_attention_required", payload: { agentId: "worker" } }); break;
        case "reconnect": watch.events.snapshot({ subscriptionId: "new-watch" }); break;
        case "reset": watch.events.update({ type: "status", payload: { status: "server_info" } }); break;
        case "disconnect": watch.stream.subscriptionId = null; break;
        case "error": watch.events.error(new Error("stream lost")); break;
      }
    });
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.equal(reads, 4);
    assert.equal(fired, signal !== "agent");
    assert.deepEqual(await read(), snapshot);
    assert.equal(cold["verifyingRetirements"].size, 0);
    watch.checkReleased();
  });
}

for (const signal of ["workspace restore", "disconnect"] as const) {
  test("retirement rolls back a " + signal + " during the post-rename directory sync", async t => {
    const { planOther, coldHost, directory, snapshot, read } = await missingWorkspacePlan(t);
    const watch = watchRetirement(coldHost);
    const pending = join(directory + ".claims-v1", fileName("local", root.id), "pending");
    const open = fs.open;
    let fired = false;
    const hook = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[0] === directory && !fired && existsSync(pending)) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          const syncing = sync();
          if (signal === "workspace restore") {
            watch.workspaces({ kind: "upsert", workspace: { id: root.workspaceId } });
          } else {
            watch.stream.subscriptionId = null;
          }
          fired = true;
          await syncing;
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(fired);
    assert.deepEqual(await read(), snapshot);
    assert.equal(existsSync(pending), false);
    watch.checkReleased();
  });
}

test("a workspace update queued by the final synchronous retirement guard sees a published snapshot", async t => {
  const { cold, coldHost, directory, planOther, read } = await missingWorkspacePlan(t);
  const watch = watchRetirement(coldHost);
  const store = cold["store"];
  const pending = join(directory + ".claims-v1", fileName("local", root.id), "pending");
  const fences: boolean[] = [];
  const write = store["writeSnapshot"].bind(store);
  store["writeSnapshot"] = (path, json, options) => {
    store["writeSnapshot"] = write;
    return write(path, json, {
      ...options,
      shouldCommit(phase) {
        const verdict = options.shouldCommit(phase);
        if (phase === "afterRename") {
          assert.equal(verdict, true);
          fences.push(existsSync(pending));
          queueMicrotask(() => {
            fences.push(existsSync(pending));
            watch.workspaces({ kind: "upsert", workspace: { id: root.workspaceId } });
          });
        }
        return verdict;
      },
    });
  };
  success(await planOther());
  assert.deepEqual(fences, [true, false]);
  assert.deepEqual(workspaceClaimIds(await read()), []);
  watch.checkReleased();
});

test("retirement observes archive evidence changing between subscription and the first agent read", async t => {
  const { planOther, coldHost, snapshot, read, host, agents } = await missingWorkspacePlan(t);
  const watch = watchRetirement(coldHost);
  host.agent = async id => {
    watch.agents({ kind: "upsert", agent: { ...agents.get(id), archivedAt: new Date(start + 1).toISOString() } });
    return { agent: agents.get(id) };
  };
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.deepEqual(await read(), snapshot);
  watch.checkReleased();
});

for (const name of ["agents", "workspaces"] as const) {
  test("retirement observes a restored resource in the initial " + name + " directory snapshot", async t => {
    const { planOther, coldHost, snapshot, read, agentReads } = await missingWorkspacePlan(t);
    const watch = watchRetirement(coldHost);
    if (name === "agents") watch.initial.agents.push({ agent: { id: "worker", status: "running" } });
    else watch.initial.workspaces.push({ id: root.workspaceId, background: true });
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.deepEqual(agentReads, []);
    assert.deepEqual(await read(), snapshot);
    watch.checkReleased();
  });
}

for (const restored of ["worker", "root", "workspace"] as const) {
  test("retirement reads the same " + restored + " handle's current snapshot at afterRename", async t => {
    const { planOther, cold, coldHost, snapshot, read } = await missingWorkspacePlan(t);
    const watch = watchRetirement(coldHost);
    const workspace = coldHost.workspaces.ref;
    const agent = coldHost.agents.ref;
    let restoredInCache = false;
    let checked = false;
    function current(id: string) {
      if (!restoredInCache || id !== restored) return null;
      checked = true;
      return { id, status: "running" };
    }
    Object.assign(coldHost.agents, { ref: (id: string) => {
      const ref = agent(id);
      let refreshed = false;
      return { ...ref, current: () => refreshed ? current(id) : null, refresh: () => {
        refreshed = true;
        return ref.refresh();
      } };
    } });
    Object.assign(coldHost.workspaces, { ref: (id: string) => {
      const ref = workspace(id);
      let refreshed = false;
      return { ...ref, current: () => refreshed && id === root.workspaceId ? current("workspace") : null, refresh: () => {
        refreshed = true;
        return ref.refresh();
      } };
    } });
    atSnapshotPhase(cold["store"], "afterRename", () => { restoredInCache = true; });
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.ok(checked);
    assert.deepEqual(await read(), snapshot);
    watch.checkReleased();
  });
}

test("unrelated event traffic allows retirement and a failed subscription blocks it before host verification", async t => {
  const { planOther, cold, coldHost, agentReads, agents } = await missingWorkspacePlan(t);
  const failed = watchRetirement(coldHost);
  failed.stream.ready = Promise.reject(new Error("subscription unavailable"));
  void failed.stream.ready.catch(() => {});
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.deepEqual(agentReads, []);
  failed.checkReleased();
  const active = watchRetirement(coldHost);
  atSnapshotPhase(cold["store"], "afterRename", () => {
    active.agents({ kind: "upsert", agent: agents.get("worker") });
    active.agents({ kind: "upsert", agent: { id: "unrelated", status: "running" } });
    active.events.update({ type: "workspace_setup_progress", payload: { workspaceId: "unrelated" } });
  });
  success(await planOther());
  active.checkReleased();
});

test("a failed retirement rollback after disposal remains fenced across a cold restart", async t => {
  const { planOther, cold, snapshotPath, directory, restart, read } = await missingWorkspacePlan(t);
  const key = fileName("local", root.id);
  const pending = join(directory + ".claims-v1", key, "pending");
  const rename = fs.rename;
  let disposal: Promise<void> | undefined;
  let attempts = 0;
  const fault = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (args[1] !== snapshotPath) return rename(...args);
    assert.ok((await stat(pending)).isDirectory());
    if (++attempts === 2) throw Object.assign(new Error("failed restore"), { code: "EIO" });
    await rename(...args);
    disposal = cold.dispose();
  });
  syncBuiltinESMExports();
  try {
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    await disposal;
    assert.equal(attempts, 2);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(workspaceClaimIds(await read()), []);
  assert.ok((await stat(pending)).isDirectory());
  const reader = new SwarmStore({ directory });
  t.after(() => reader.dispose());
  assert.equal((await reader.readClaimRoots("local")).complete, false);
  await assert.rejects(reader.ensureLoaded("local", root.id, { readOnly: true }), InvalidSwarmSnapshotError);
  assert.ok((await reader.readPendingBriefGateState()).corruptKeys.has(key));
  await restart();
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.ok((await stat(pending)).isDirectory());
});

test("a nonterminal dispatch prevents recovery after ticket expiry even if its agent is closed", async t => {
  const { planOther, agents, snapshot, save, agentReads, env, read } = await missingWorkspacePlan(t, true);
  const [reservation] = snapshot.reservations;
  const job = recoveryJob(snapshot);
  snapshot.dispatchJobs = [{ ...job, phase: "creating", deliveryOwner: "doorbell", errorCode: null }];
  Object.assign(reservation, { autoDispatch: true, targetWorkspaceId: job.targetWorkspaceId, deliveryOwner: "doorbell" });
  await save();
  agents.set(job.preallocatedAgentId, { id: job.preallocatedAgentId, status: "closed" });
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  env.now = reservation.expiresAtMs;
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.deepEqual(agentReads, []);
  assert.deepEqual(await read(), snapshot);
});

test("pending writes in a deleted workspace still depend on their Lead and every ancestor", async t => {
  const { planOther, agents, snapshot, save, agentReads } = await missingWorkspacePlan(t, true);
  const [pending] = snapshot.board.tasks;
  const lead = { ...pending, taskId: "lead", status: "in_progress" as const, writePaths: [],
    workspaceId: "elsewhere", ownerAgentId: "lead-agent", allowLeadSpawn: true };
  const middle = { ...lead, taskId: "middle", ownerAgentId: "middle-agent", parentTaskId: lead.taskId };
  Object.assign(pending, { workspaceId: root.workspaceId, parentTaskId: middle.taskId });
  snapshot.board.tasks.push(lead, middle);
  snapshot.reservations = [];
  await save();
  agents.set("middle-agent", { id: "middle-agent", status: "closed" });
  agents.set("lead-agent", { id: "lead-agent", status: "idle" });
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.ok(agentReads.includes("lead-agent"));
  agents.set("lead-agent", { id: "lead-agent", status: "closed" });
  success(await planOther());
});

test("an expired reuse reservation still requires a retired Lead and reuse target for its task", async t => {
  const { planOther, agents, snapshot, save, agentReads, env } = await missingWorkspacePlan(t, true);
  const [ticket] = snapshot.reservations;
  snapshot.board.tasks[0].workspaceId = root.workspaceId;
  Object.assign(ticket, { workspaceId: "elsewhere", targetWorkspaceId: null, parentAgentId: "lead",
    isReuse: true, reuseAgentId: "reuse", depth: 2 });
  await save();
  agents.set("lead", { id: "lead", status: "running" });
  agents.set("reuse", { id: "reuse", status: "idle" });
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  env.now = ticket.expiresAtMs;
  for (const id of ["lead", "reuse"]) {
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.equal(agentReads.at(-1), id);
    agents.set(id, { id, status: "closed" });
  }
  success(await planOther());
});

test("all eight unsettled job phases prevent retirement without tickets or live agents", async t => {
  const { planOther, agents, snapshot, save, agentReads, read } = await missingWorkspacePlan(t, true);
  const job = recoveryJob(snapshot);
  snapshot.reservations = [];
  snapshot.board.tasks[0].workspaceId = root.workspaceId;
  agents.set("lead", { id: "lead", status: "closed" });
  agents.set(job.preallocatedAgentId, { id: job.preallocatedAgentId, status: "closed" });
  for (const phase of ["staged", "waiting_dependency", "workspace_ready", "creating", "provisioning",
    "outcome_unknown", "queued", "bound"] as const) {
    snapshot.dispatchJobs = [{ ...job, phase, parentAgentId: "lead", targetWorkspaceId: null }];
    await save();
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.deepEqual(await read(), snapshot);
  }
  for (const key of ["completedWorkspaceId", "targetWorkspaceId"] as const) {
    snapshot.dispatchJobs = [{ ...job, phase: "creating", taskId: "other", targetWorkspaceId: null, [key]: root.workspaceId }];
    await save();
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.deepEqual(await read(), snapshot);
  }
  assert.deepEqual(agentReads, []);
});

for (const cached of [false, true]) {
  test("workspace retirement rejects a concurrent ticket-only change, cached=" + cached, async t => {
    const { planOther, cold, host, agents, snapshot, save, read } = await missingWorkspacePlan(t);
    if (cached) await cold["store"].ensureLoaded("local", root.id, { readOnly: true });
    const digest = workspaceClaimDigest(snapshot);
    host.agent = async id => {
      if (id === "worker") {
        snapshot.reservations[0].boundAgentId = "replacement";
        assert.equal(workspaceClaimDigest(snapshot), digest);
        await save();
      }
      return { agent: agents.get(id) };
    };
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.equal(snapshot.reservations[0].boundAgentId, "replacement");
    assert.deepEqual(await read(), snapshot);
  });
}

function atSnapshotPhase(
  store: SwarmStore, phase: "prepare" | "beforeRename" | "afterRename", fire: (path: string) => void | Promise<void>,
) {
  const write = store["writeSnapshot"].bind(store);
  store["writeSnapshot"] = (path, json, options) => {
    store["writeSnapshot"] = write;
    return write(path, json, {
      ...options,
      async shouldCommit(point) {
        if (point === phase) await fire(path);
        return options.shouldCommit(point);
      },
    });
  };
}

for (const phase of ["prepare", "beforeRename"] as const) {
  test("a second SwarmStore and workspace retirement cannot both commit at " + phase, async t => {
    const { cold, directory, env, planOther, read, snapshotPath } = await missingWorkspacePlan(t);
    const other = new SwarmStore({ directory, now: () => env.now });
    t.after(() => other.dispose());
    success(await other.markReconciled("local", root.id));
    const prepared = barrier();
    const resume = barrier();
    const changeTicket = () => other.mutateRoot("local", root.id, state => ({
      reservations: [{ ...state.reservations[0], boundAgentId: "competing-worker" }],
      shouldCommit: async point => {
        if (point === "prepare" && phase === "beforeRename") {
          prepared.signal();
          await resume.ready;
        }
        return true;
      },
    }));
    let competing: ReturnType<typeof changeTicket> | undefined;
    // Stage the stale writer before retirement installs its durable fence.
    // A later cold read would correctly wait behind the publication lock.
    if (phase === "beforeRename") {
      competing = changeTicket();
      await Promise.race([prepared.ready, competing]);
    }
    atSnapshotPhase(cold["store"], phase, async path => {
      assert.equal(path, snapshotPath);
      if (phase === "beforeRename") resume.signal();
      else {
        competing = changeTicket();
        await competing;
      }
    });
    const result = await planOther();
    assert.ok(competing);
    const changed = await competing;
    const disk = await read();
    if (phase === "prepare") {
      const { reconciled, corrupted, ...published } = success(changed).state;
      denied(result, "CLAIM_INDEX_UNAVAILABLE");
      assert.equal(disk.reservations[0].boundAgentId, "competing-worker");
      assert.deepEqual(disk, published);
    } else {
      assert.equal(success(result).dispatches.length, 1);
      denied(changed, "VERSION_CONFLICT");
      assert.equal(other.getState("local", root.id), null);
      assert.deepEqual((await other.ensureLoaded("local", root.id))?.board, disk.board);
      assert.partialDeepStrictEqual(disk.board.tasks[0], { status: "failed", dropped: true });
      assert.partialDeepStrictEqual(disk.reservations[0], { status: "expired", releaseReason: "timeout" });
      assert.deepEqual(workspaceClaimIds(disk), []);
    }
  });
}

test("another board cannot read or append to a first Brief aborted at afterRename", async t => {
  const { runtime, options, paseo, directory, state } = await fixture(t);
  const other = new SwarmRuntimeService(options);
  t.after(() => other.dispose());
  const store = runtime["store"];
  const reader = other["store"];
  const controller = new AbortController();
  const waiting = barrier();
  const lock = reader["withSnapshotCommitLock"].bind(reader);
  reader["withSnapshotCommitLock"] = (path, fn) => {
    const pending = lock(path, fn);
    waiting.signal();
    return pending;
  };
  const followUp = async () => {
    const read = await other.executeBoardAction(paseo, root, { action: "read" });
    const post = await other.executeBoardAction(paseo, root, {
      action: "post", operationId: "followup", messageKind: "finding", body: "followup", expectedVersion: 1,
    });
    return { read, post };
  };
  let competing: ReturnType<typeof followUp> | undefined;
  atSnapshotPhase(store, "afterRename", async () => {
    competing = followUp();
    // Let the reader reach the path lock without awaiting it under the writer's lock.
    await Promise.race([waiting.ready, competing]);
    controller.abort();
  });
  const result = await runtime.executeBoardAction(paseo, root, {
    action: "set_brief", brief: "Review", briefApproval: "required", operationId: "first", expectedVersion: 0,
  }, controller.signal);
  denied(result, "ABORTED");
  assert.ok(competing);
  const { read, post } = await competing;
  denied(read, "ROOT_NOT_FOUND");
  denied(post, "ROOT_NOT_FOUND");
  assert.equal(state(), null);
  assert.equal(other.getRootRunSnapshot("local", root.id), null);
  assert.deepEqual(await readdir(directory), []);
  assert.equal((await readdir(directory + ".claims-v1")).includes(fileName("local", root.id)), false);
  assert.equal((await reader.readClaimRoots("local")).complete, true);
  assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
});

async function failBriefCompensation(
  t: TestContext, store: SwarmStore, path: string, rollback: "unlink" | "rename",
  write: (signal: AbortSignal) => Promise<unknown>,
) {
  const controller = new AbortController();
  let attempts = 0;
  atSnapshotPhase(store, "afterRename", () => {
    controller.abort();
    const fail = () => {
      attempts++;
      throw Object.assign(new Error("rollback failed"), { code: "EIO" });
    };
    const { unlink, rename } = fs;
    if (rollback === "unlink") {
      t.mock.method(fs, "unlink", (target: string) => target === path ? fail() : unlink(target));
    } else {
      t.mock.method(fs, "rename", (from: string, to: string) => to === path ? fail() : rename(from, to));
    }
    syncBuiltinESMExports();
  });
  try {
    const result = await write(controller.signal);
    assert.deepEqual(result, { ok: false, code: "WRITE_FAILED", committedOnDisk: true });
    assert.equal(attempts, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test("the first interactive open discards a Brief scan if the directory was swapped during enumeration", async t => {
  const base = await mkdtemp(join(tmpdir(), "swarm-brief-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const directory = join(base, "current");
  const replacement = join(base, "replacement");
  await fs.mkdir(directory);
  const { options, paseo, board } = await fixture(t, 5, { directory: replacement });
  success(await board({ action: "set_brief", brief: "Review", briefApproval: "required", expectedVersion: 0, operationId: "first" }));
  const reader = new SwarmRuntimeService({ ...options, directory });
  t.after(() => reader.dispose());
  const list = fs.readdir;
  let scans = 0;
  const fault = t.mock.method(fs, "readdir", async (path: string) => {
    const names = await list(path);
    if (path === directory && ++scans === 1) {
      assert.deepEqual(names, []);
      await fs.rename(directory, join(base, "old"));
      await fs.rename(replacement, directory);
    }
    return names;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(reader.checkOpenBrief(paseo, childOpen()), { message: "BRIEF_CONFIRMATION_REQUIRED" });
    assert.equal(scans, 2);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
});

test("an empty Brief scan through a symlinked parent observes a failed first publication via the real path", async t => {
  const base = await mkdtemp(join(tmpdir(), "swarm-brief-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const parent = join(base, "real");
  await fs.mkdir(parent);
  const alias = join(base, "alias");
  await fs.symlink(parent, alias, "dir");
  const directory = join(parent, "missing", "snapshots");
  const { runtime, options, paseo } = await fixture(t, 5, { directory });
  const hot = new SwarmRuntimeService({ ...options, directory: join(alias, "missing", "snapshots") });
  t.after(() => hot.dispose());
  await hot.checkOpenBrief(paseo, childOpen());
  await assert.rejects(stat(directory), { code: "ENOENT" });
  const key = fileName("local", root.id);
  await failBriefCompensation(t, runtime["store"], join(directory, key), "unlink", signal =>
    runtime.executeBoardAction(paseo, root, {
      action: "set_brief", brief: "Review", briefApproval: "required", expectedVersion: 0, operationId: "first",
    }, signal));
  assert.ok((await stat(join(directory + ".claims-v1", key, "pending"))).isDirectory());
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  for (const service of [hot, cold]) {
    await assert.rejects(service.checkOpenBrief(paseo, childOpen()), { message: "BRIEF_VERIFICATION_UNAVAILABLE" });
  }
});

const briefBaselines = ["absent", "required empty board", "pending Brief"] as const;
for (const previous of briefBaselines) {
  test("failed set_brief rollback from " + previous + " fences hot and cold gates until reset", async t => {
    await failedBriefRollback(t, previous);
  });
}

async function failedBriefRollback(t: TestContext, previous: typeof briefBaselines[number]) {
  const { runtime, options, paseo, directory, board, state } = await fixture(t);
  const hot = new SwarmRuntimeService(options);
  t.after(() => hot.dispose());
  const check = (service: SwarmRuntimeService) => service.checkOpenBrief(paseo, childOpen());
  await check(hot);
  if (previous !== "absent") {
    const result = await createSwarmPlanTool(runtime).execute({
      ...plan("require"), briefApproval: "required",
    }, commanderContext(paseo));
    assert.partialDeepStrictEqual(result.structuredContent, { ok: false, code: "BRIEF_CONFIRMATION_REQUIRED" });
    assert.partialDeepStrictEqual(state().board, { revision: 0, briefMode: "required" });
    if (previous === "pending Brief") {
      success(await board({ action: "set_brief", brief: "Original", operationId: "original", expectedVersion: 0 }));
      assert.equal(state().board.brief?.status, "pending");
    }
  }
  const revision = previous === "pending Brief" ? 2 : 1;
  const runId = state()?.board.runId;
  const key = fileName("local", root.id);
  const path = join(directory, key);
  const pending = join(directory + ".claims-v1", key, "pending");
  const store = runtime["store"];
  await failBriefCompensation(t, store, path, previous === "absent" ? "unlink" : "rename", signal =>
    runtime.executeBoardAction(paseo, root, {
      action: "set_brief", brief: "Review", briefApproval: "required", operationId: "first", expectedVersion: revision - 1,
    }, signal));
  const tentative = await readFile(path, "utf8");
  assert.partialDeepStrictEqual(JSON.parse(tentative).board, {
    ...(runId && { runId }), revision, brief: { status: "pending", goal: "Review" },
  });
  assert.equal(store.getState("local", root.id), null);
  assert.ok(store.hasCorruptBriefKey("local", root.id));
  assert.ok((await stat(pending)).isDirectory());
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  for (const service of [hot, cold, runtime]) {
    await assert.rejects(check(service), { message: "BRIEF_VERIFICATION_UNAVAILABLE" });
  }
  for (const service of [runtime, cold]) {
    const reader = service["store"];
    assert.deepEqual(await reader.readPendingBriefGateState(), { roots: [], corruptKeys: new Set([key]) });
    assert.equal((await reader.readClaimRoots("local")).complete, false);
    const readOnly = () => reader.ensureLoaded("local", root.id, { readOnly: true });
    await assert.rejects(readOnly(), InvalidSwarmSnapshotError);
    denied(await service.executeBoardAction(paseo, root, { action: "read" }), "SNAPSHOT_CORRUPTED");
    const blocked = await service.executeBoardAction(paseo, root, {
      action: "post", operationId: "followup", messageKind: "finding", body: "followup", expectedVersion: revision,
    });
    assert.ok(!blocked.ok && ["SNAPSHOT_CORRUPTED", "RUN_DRAINING"].includes(blocked.code));
    assert.equal(reader.getState("local", root.id)?.corrupted, true);
    await assert.rejects(readOnly(), InvalidSwarmSnapshotError);
    assert.equal(await readFile(path, "utf8"), tentative);
  }
  denied(await hot.executeBoardAction(paseo, root, { action: "read" }), "SNAPSHOT_CORRUPTED");
  assert.equal(hot["store"].getState("local", root.id)?.corrupted, true);
  await writeFile(path + ".corrupt", "quarantine");
  const restored = success(await board({
    action: "reset_corrupted", operationId: "reset", expectedVersion: 0,
  }));
  assert.notEqual(restored.runId, JSON.parse(tentative).board.runId);
  await check(hot);
  await check(runtime);
  const restarted = new SwarmRuntimeService(options);
  t.after(() => restarted.dispose());
  await check(restarted);
  assert.equal(success(await hot.executeBoardAction(paseo, root, { action: "read" })).runId, restored.runId);
  assert.equal(success(await board({ action: "read" })).runId, restored.runId);
  assert.equal(store.hasCorruptBriefKey("local", root.id), false);
  assert.equal((await store.readClaimRoots("local")).complete, true);
  for (const name of [pending, path + ".corrupt"]) await assert.rejects(stat(name), { code: "ENOENT" });
}

for (const decision of ["confirm", "cancel"] as const) {
  test("failed decideBrief rollback fences " + decision + " until an approved reset", async t => {
    const base = await mkdtemp(join(tmpdir(), "swarm-brief-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const parent = join(base, "real");
    const directory = join(parent, "snapshots");
    const { runtime, options, paseo, board, state } = await fixture(t, 5, { directory });
    success(await board({
      action: "set_brief", brief: "Review", briefApproval: "required", operationId: "review", expectedVersion: 0,
    }));
    const alias = join(base, "alias");
    await fs.symlink(parent, alias, "dir");
    const nested = join(parent, "nested");
    await fs.mkdir(nested);
    const link = join(base, "link");
    await fs.symlink(nested, link, "dir");
    await fs.mkdir(join(directory, "child"));
    const paths = [directory, directory + "/", directory + "//", directory + "/.", directory + "/child/..",
      join(alias, "snapshots") + "/", link + "/../snapshots", link + "/../snapshots/"];
    const readers = () => paths.map(path => {
      const service = new SwarmRuntimeService({ ...options, directory: path });
      t.after(() => service.dispose());
      return service;
    });
    const check = (service: SwarmRuntimeService) => service.checkOpenBrief(paseo, childOpen());
    const hot = readers();
    for (const service of hot) await assert.rejects(check(service), { message: "BRIEF_CONFIRMATION_REQUIRED" });
    const leaf = join(base, "late-link");
    const leafReader = () => {
      const service = new SwarmRuntimeService({ ...options, directory: leaf });
      t.after(() => service.dispose());
      return service;
    };
    const preheated = leafReader();
    await check(preheated);
    await fs.symlink(directory, leaf, "dir");
    const { serverId, rootCommanderId, runId, generation, revision, brief } = state().board;
    const key = fileName(serverId, rootCommanderId);
    const marker = join(directory + ".claims-v1", key, "pending");
    await failBriefCompensation(t, runtime["store"], join(directory, key), "rename", signal =>
      runtime.decideBrief(paseo, {
        rootCommanderId, workspaceId: root.workspaceId, runId, generation, operationId: decision,
        decision, expectedVersion: revision, briefVersion: brief!.version,
      }, signal));
    assert.ok((await stat(marker)).isDirectory());
    const services = [runtime, ...hot, ...readers()];
    for (const service of [...services, preheated, leafReader()]) {
      await assert.rejects(check(service), { message: "BRIEF_VERIFICATION_UNAVAILABLE" });
      assert.equal((await service["store"].readClaimRoots(serverId)).complete, false);
    }
    assert.equal(preheated["store"]["briefDirectory"], undefined);
    await assert.rejects(stat(join(base, "snapshots")), { code: "ENOENT" });
    await assert.rejects(stat(join(directory, ".claims-v1")), { code: "ENOENT" });
    const reset = success(await board({ action: "reset_corrupted", operationId: "reset", expectedVersion: 0 }));
    assert.notEqual(reset.runId, runId);
    await assert.rejects(stat(marker), { code: "ENOENT" });
    for (const service of services) {
      await check(service);
      assert.equal((await service["store"].readClaimRoots(serverId)).complete, true);
    }
  });

  test("a hot interactive gate follows a peer's pending Brief and guarded decision " + decision, async t => {
    const { runtime, options, paseo, board, state, directory } = await fixture(t);
    const hot = new SwarmRuntimeService(options);
    t.after(() => hot.dispose());
    const check = () => hot.checkOpenBrief(paseo, childOpen());
    const initial = success(await board({ action: "set_brief", brief: "Draft", operationId: "draft", expectedVersion: 0 }));
    await hot["store"].ensureLoaded("local", root.id);
    await check();
    success(await board({
      action: "set_brief", brief: "Review", briefApproval: "required", operationId: "review", expectedVersion: initial.revision,
    }));
    await assert.rejects(check(), { message: "BRIEF_CONFIRMATION_REQUIRED" });
    const pending = state();
    const { serverId, rootCommanderId, runId, generation, revision, brief } = pending.board;
    const result = success(decideSwarmBrief(pending.board, {
      actor: { serverId, rootCommanderId, runId, generation, bound: true, agentId: root.id, roleId: "commander" },
      operationId: decision, decision, expectedVersion: revision, briefVersion: brief!.version, nowMs: start,
    }));
    const marker = join(directory + ".claims-v1", fileName(serverId, rootCommanderId), "pending");
    success(await runtime["store"].saveState(pending, {
      board: result.board, context: { action: "decide_brief" },
      async shouldCommit(phase) {
        if (phase === "afterRename") assert.ok((await stat(marker)).isDirectory());
        return true;
      },
    }));
    await assert.rejects(stat(marker), { code: "ENOENT" });
    if (decision === "confirm") await check();
    else await assert.rejects(check(), { message: "BRIEF_CONFIRMATION_REQUIRED" });
    const current = await hot["store"].ensureLoaded(serverId, rootCommanderId);
    assert.deepEqual(current?.board.brief, result.board.brief);
  });
}

test("a stale board reloads the winning revision after a disk conflict and can retry", async t => {
  const { runtime, options, paseo, board } = await fixture(t);
  const other = new SwarmRuntimeService(options);
  t.after(() => other.dispose());
  const post = (expectedVersion: number, operationId: string) => ({
    action: "post", messageKind: "finding", body: operationId, expectedVersion, operationId,
  });
  const first = success(await board({
    action: "set_brief", brief: "Review", briefApproval: "required", operationId: "first", expectedVersion: 0,
  }));
  assert.equal(first.revision, 1);
  assert.equal(success(await other.executeBoardAction(paseo, root, post(1, "winner"))).revision, 2);
  denied(await board(post(1, "stale")), "VERSION_CONFLICT");
  const store = runtime["store"];
  assert.equal(store.getState("local", root.id), null);
  assert.equal((await store.readPendingBriefGateState()).roots.length, 1);
  assert.equal(success(await board({ action: "read" })).revision, 2);
  assert.equal(success(await board(post(2, "retry"))).revision, 3);
  assert.deepEqual(store.getState("local", root.id)?.board.messages.map(item => item.body), ["winner", "retry"]);
});

test("set_brief preserves the missing snapshot fence of a Root with a bound workspace owner", async t => {
  const { runtime, options, paseo, directory, dispatch, attach, board, state } = await fixture(t);
  const [spec] = success(await dispatch({
    operationId: "owner", tasks: [{ ...task, taskId: "old", writePaths: ["a.ts"] }],
  })).dispatches;
  success(await board(claim("old"), await attach(spec, "worker")));
  await runtime.flush();
  assert.deepEqual(workspaceClaimIds(state()), [root.workspaceId]);
  assert.equal(state().reservations[0].status, "bound");
  await runtime.dispose();
  const key = fileName("local", root.id);
  const marker = join(directory + ".claims-v1", key);
  const before = await stat(marker);
  await rm(join(directory, key));
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const store = cold["store"];
  assert.equal((await store.readClaimRoots("local")).complete, false);
  denied(await cold.executeBoardAction(paseo, root, {
    action: "set_brief", brief: "Replacement", operationId: "new", expectedVersion: 0,
  }), "SNAPSHOT_CORRUPTED");
  denied(await store.getOrCreateRun("local", root.id, "config", { newRun: true }), "SNAPSHOT_CORRUPTED");
  assert.deepEqual(await cold.ensureRootProtectionLoaded("local", root.id), { ok: false, failClosed: true });
  assert.equal(store.getState("local", root.id), null);
  assert.equal(store.hasCorruptBriefKey("local", root.id), true);
  assert.deepEqual(await readdir(directory), []);
  assert.equal((await stat(marker)).ino, before.ino);
  assert.equal((await store.readClaimRoots("local")).complete, false);
  assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
});

test("a second SwarmStore starts its fresh run from the restored owner after retirement rollback", async t => {
  const { cold, directory, env, planOther, read, snapshotPath, snapshot } = await missingWorkspacePlan(t);
  const other = new SwarmStore({ directory, now: () => env.now });
  t.after(() => other.dispose());
  let competing: ReturnType<typeof other.getOrCreateRun> | undefined;
  atSnapshotPhase(cold["store"], "afterRename", path => {
    assert.equal(path, snapshotPath);
    competing = other.getOrCreateRun("local", root.id, snapshot.configGeneration, { newRun: true });
    env.ready = false;
  });
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.ok(competing);
  success(await competing);
  const disk = await read();
  assert.equal(disk.runGeneration, snapshot.runGeneration + 1);
  assert.equal(disk.board.runId, other.getState("local", root.id)?.board.runId);
  assert.deepEqual(disk.reservations, snapshot.reservations);
  assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
});

for (const reset of [false, true]) {
  test("a second SwarmStore cannot replace a concurrent " + (reset ? "reset" : "first run"), async t => {
    const { directory } = await fixture(t);
    const first = new SwarmStore({ directory, now: () => start });
    const other = new SwarmStore({ directory, now: () => start });
    t.after(() => Promise.all([first.dispose(), other.dispose()]));
    const path = join(directory, fileName("local", root.id));
    if (reset) await writeFile(path, "{");
    const publish = (store: SwarmStore, shouldCommit?: () => Promise<boolean>) => reset
      ? store.resetCorruptedRoot("local", root.id, "config", undefined, shouldCommit)
      : store.getOrCreateRun("local", root.id, "config", { shouldCommit });
    const result = await publish(first, async () => {
      if (!other.getState("local", root.id)) success(await publish(other));
      return true;
    });
    denied(result, "VERSION_CONFLICT");
    const winner = other.getState("local", root.id);
    assert.ok(winner && !winner.corrupted);
    assert.equal(first.getState("local", root.id), null);
    assert.equal((await first.ensureLoaded("local", root.id))?.board.runId, winner.board.runId);
    assert.equal(JSON.parse(await readFile(path, "utf8")).board.runId, winner.board.runId);
  });
}

test("a cached SwarmStore cannot transition a quarantined or removed Root", async t => {
  const { directory, read, snapshotPath, snapshot } = await missingWorkspacePlan(t);
  const store = new SwarmStore({ directory, now: () => start });
  t.after(() => store.dispose());
  await store.ensureLoaded("local", root.id);
  await writeFile(snapshotPath + ".corrupt", "quarantine");
  denied(await store.markDraining("local", root.id), "SNAPSHOT_CORRUPTED");
  assert.equal(store.getState("local", root.id), null);
  assert.equal(store.hasCorruptBriefKey("local", root.id), true);
  assert.deepEqual(await read(), snapshot);
  await rm(snapshotPath + ".corrupt");
  await store.ensureLoaded("local", root.id);
  await rm(snapshotPath);
  denied(await store.markDraining("local", root.id), "SNAPSHOT_CORRUPTED");
  await assert.rejects(read(), { code: "ENOENT" });
  assert.equal(store.getState("local", root.id), null);
  assert.equal(store.hasCorruptBriefKey("local", root.id), true);
});

test("a quarantine appearing after rename fences the compensating write", async t => {
  const { directory, read, snapshotPath } = await missingWorkspacePlan(t);
  const store = new SwarmStore({ directory, now: () => start });
  t.after(() => store.dispose());
  let fenced: Awaited<ReturnType<typeof read>> | undefined;
  const result = await store.markDraining("local", root.id, async phase => {
    if (phase !== "afterRename") return true;
    await writeFile(snapshotPath + ".corrupt", "quarantine");
    fenced = await read();
    return false;
  });
  denied(result, "SNAPSHOT_CORRUPTED");
  assert.equal(fenced?.board.status, "draining");
  assert.deepEqual(await read(), fenced);
});

test("workspace retirement stops if the Root is quarantined during host verification", async t => {
  const { planOther, snapshotPath, snapshot, read, agents, host } = await missingWorkspacePlan(t);
  host.agent = async id => {
    if (id === "worker") await writeFile(snapshotPath + ".corrupt", "quarantine");
    return { agent: agents.get(id) };
  };
  denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  assert.equal(await readFile(snapshotPath + ".corrupt", "utf8"), "quarantine");
  assert.deepEqual(await read(), snapshot);
});

test("workspace retirement rejects read-only snapshots and failed atomic writes without losing claims", async t => {
  const { planOther, snapshotPath, snapshot, read, cold } = await missingWorkspacePlan(t);
  if (process.platform !== "win32") {
    await fs.chmod(snapshotPath, 0o400);
    try {
      denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
      assert.deepEqual(await read(), snapshot);
    } finally {
      await fs.chmod(snapshotPath, 0o600);
    }
  }
  const rename = fs.rename;
  let failed = false;
  const move = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (args[1] !== snapshotPath) return rename(...args);
    failed = true;
    throw Object.assign(new Error("read-only volume"), { code: "EROFS" });
  });
  syncBuiltinESMExports();
  try {
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
  } finally {
    move.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(failed, true);
  assert.deepEqual(await read(), snapshot);
  assert.deepEqual(cold.getRootRunSnapshot("local", root.id)?.board, snapshot.board);
  success(await planOther());
});

test("workspace retirement preserves another checkout's tasks, dynamic claims and live ticket", async t => {
  const { planOther, snapshot, save, read, env, restart } = await missingWorkspacePlan(t);
  const live = { ...snapshot.board.tasks[0], taskId: "live", ownerAgentId: "other-worker",
    workspaceId: "other-ws", claimScopes: ["src"], writePaths: ["occupied.ts"] };
  const claim = { workspaceId: "other-ws", path: "src/live.ts", taskId: live.taskId, attempt: live.attempt,
    ownerAgentId: live.ownerAgentId, roleId: live.roleId, claimedAtMs: start, revision: snapshot.board.revision };
  const ticket = { ...snapshot.reservations[0], dispatchId: "live-ticket", taskId: live.taskId, workspaceId: "other-ws",
    consumedWorkspaceId: "other-ws", targetWorkspaceId: "other-ws", boundAgentId: live.ownerAgentId, expiresAtMs: env.now + 1000 };
  snapshot.board.tasks.push(live);
  snapshot.board.fileClaims = [claim];
  snapshot.reservations.push(ticket);
  await save();
  success(await planOther());
  const retired = await read();
  assert.deepEqual(workspaceClaimIds(retired), ["other-ws"]);
  assert.equal(retired.board.status, "active");
  assert.equal(retired.board.tasks[0].status, "failed");
  assert.deepEqual(retired.board.tasks[1], live);
  assert.deepEqual(retired.board.fileClaims, [claim]);
  assert.deepEqual(retired.reservations[1], ticket);
  denied(await planOther("static", "occupied.ts"), "FILE_CLAIM_CONFLICT");
  await restart();
  denied(await planOther("dynamic", "src/live.ts"), "FILE_CLAIM_CONFLICT");
});

test("a workspace restored before recovery still conflicts with its published files", async t => {
  const { planOther, host, directory, read, snapshot, agentReads } = await missingWorkspacePlan(t);
  host.workspace = async () => ({ id: root.workspaceId, workspaceDirectory: directory });
  denied(await planOther(), "FILE_CLAIM_CONFLICT");
  assert.deepEqual(agentReads, []);
  assert.deepEqual(await read(), snapshot);
});

test("restoring a checkout after durable retirement agrees on hot and cold plans", async t => {
  const { planOther, host, directory, read, restart, workspaceReads } = await missingWorkspacePlan(t);
  success(await planOther("first", "free.ts"));
  const retired = await read();
  host.workspace = async () => ({ id: root.workspaceId, workspaceDirectory: directory });
  success(await planOther("hot", "a.ts"));
  await restart();
  success(await planOther("cold", "b.ts"));
  assert.deepEqual(await read(), retired);
  assert.equal(workspaceReads(), 3);
});

test("recovery verifies returned worktree owners, dynamic claim owners and bound tickets separately", async t => {
  const { planOther, agents, snapshot, save, agentReads, read } = await missingWorkspacePlan(t);
  const { board } = snapshot;
  const [task] = board.tasks;
  Object.assign(task, { attempt: 2, previousOwnerAgentIds: ["previous"], writePaths: [], claimScopes: ["src"] });
  board.fileClaims = [{ workspaceId: root.workspaceId, path: "src/a", taskId: task.taskId, attempt: 2,
    ownerAgentId: "worker", roleId: task.roleId, claimedAtMs: start, revision: board.revision }];
  board.returnedWorktrees = [{ taskId: task.taskId, attempt: 1, ownerAgentId: "previous", workspaceId: root.workspaceId }];
  snapshot.reservations[0].boundAgentId = "bound";
  await save();
  for (const id of ["previous", "bound"]) {
    agents.set(id, { id, status: "running" });
    denied(await planOther(), "CLAIM_INDEX_UNAVAILABLE");
    assert.equal(agentReads.at(-1), id);
    agents.set(id, { id, status: "closed" });
  }
  agentReads.length = 0;
  success(await planOther());
  assert.deepEqual(agentReads, [root.id, "worker", "previous", "bound", "bound", "previous", "worker", root.id]);
  const retired = await read();
  assert.deepEqual(retired.board.fileClaims, []);
  assert.deepEqual(retired.board.returnedWorktrees, []);
  assert.equal(retired.board.status, "completed");
});

test("cold snapshots reconcile metadata-only members under the root lock before allowing reservations", async t => {
  const { dispatch, runtime, options, attach, paseo } = await fixture(t, 1);
  const ticket = success(await dispatch(plan("a"))).dispatches[0];
  const agent = await attach(ticket, "worker", root.id, {
    labels: {}, metadata: { ...ticket.createAgentParams.labels, [METADATA_KEYS.roleId]: "backend" },
  });
  await runtime.dispose();
  const store = new SwarmStore(options);
  const cold = new SwarmRuntimeService({ ...options, store });
  t.after(() => cold.dispose());
  assert.equal((await store.ensureLoaded("local", root.id))?.reconciled, false);
  denied(await cold.planDispatch(paseo, root, plan("b")), "CAPACITY_EXCEEDED");
  const state = cold.getRootRunSnapshot("local", root.id)!;
  assert.equal(state.reconciled, true);
  assert.equal(state.reservations[0].boundAgentId, agent.id);
  assert.equal(state.reservations[0].status, "bound");
  success(await cold.executeBoardAction(paseo, agent, claim("a")));
  await cold.onAgentOpened(paseo, agent);
  assert.equal(cold.getRootRunSnapshot("local", root.id)?.reservations.length, 1);
});

test("an end hook before the first scan releases only a matching local ticket", async t => {
  const { dispatch, runtime, paseo, state, attach } = await fixture(t, 1);
  const [ticket] = success(await dispatch(plan("a"))).dispatches;
  const ended = await attach(ticket, "short-lived", root.id, { status: "closed" });
  await runtime.onAgentEnded(paseo, { ...ended, parentServerId: "remote" });
  await runtime.onAgentEnded(paseo, { ...ended, parentAgentId: "unrelated" });
  assert.equal(state().reservations[0].status, "reserved");
  await runtime.onAgentEnded(paseo, ended);
  assert.equal(state().reservations[0].status, "released");
  assert.deepEqual(success(await dispatch(plan("a"))).dispatches, []);
  success(await dispatch(plan("b")));
});

test("a Root scan accepts a catalog returned after five seconds and preserves the non-pool generation", async t => {
  const f = await fixture(t);
  const context = success(await f.runtime["discover"](f.paseo, root, {}));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let timeout: number | undefined;
  f.options.catalogCache = {
    async ensureFreshDetailed(_paseo, options) {
      timeout = options?.timeoutMs;
      await new Promise(resolve => setTimeout(resolve, 5100));
      return { providers: f.env.providers, fresh: true, version: f.env.version };
    },
  };
  const pending = f.runtime["prepare"](f.paseo, context, {});
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5100);
  const prepared = await pending;
  assert.equal(timeout, 6500);
  assert.equal(prepared.catalog.version, f.env.version);
  assert.notEqual(prepared.stableGeneration, prepared.configGeneration);
  t.mock.timers.reset();
  f.options.catalogCache = { ensureFreshDetailed: async () => ({
    providers: f.env.providers, fresh: true, version: f.env.version,
  }) };
  success(await f.dispatch(plan("legacy")));
  assert.equal(f.state().configGeneration, prepared.configGeneration);
});

test("settings and cancellation are checked again after the asynchronous catalog read", async t => {
  const controller = new AbortController();
  let change = () => controller.abort();
  const { env, dispatch, paseo, runtime, directory } = await fixture(t, 3, {
    catalogCache: { ensureFreshDetailed: async () => {
      change();
      return { providers: [], fresh: true };
    } },
  });
  denied(await runtime.planDispatch(paseo, root, plan("a"), controller.signal), "ABORTED");
  change = () => { env.settings.presets[0].members[0].model = "new-model"; };
  denied(await dispatch(plan("b")), "VERSION_CONFLICT");
  change = () => { env.settings.swarmMode.enabled = false; };
  denied(await dispatch(plan("c")), "SWARM_INACTIVE");
  assert.deepEqual(await readdir(directory), []);
});

test("quarantine blocks planning and forbids member reset until explicit Commander reset", async t => {
  const { dispatch, attach, runtime, directory, options, paseo } = await fixture(t);
  const member = await attach(success(await dispatch(plan("a"))).dispatches[0], "worker");
  await runtime.dispose();
  const [name] = await readdir(directory);
  await writeFile(join(directory, name), "{broken");
  const store = new SwarmStore(options);
  const cold = new SwarmRuntimeService({ ...options, store });
  t.after(() => cold.dispose());
  const commits: string[] = [];
  store.subscribe(event => commits.push(event.reason));
  denied(await cold.planDispatch(paseo, root, plan("b")), "SNAPSHOT_CORRUPTED");
  assert.deepEqual(await readdir(directory), [name + ".corrupt"]);
  assert.equal(await cold.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 }), null);
  assert.ok((await cold.getWorkspaceBoardSummary(paseo, root.id))?.watchdog.warnings.some(w => w.kind === "snapshot_corrupt"));
  const reset = { operationId: "restore", action: "reset_corrupted", expectedVersion: 0 };
  denied(await cold.executeBoardAction(paseo, member, reset), "FORBIDDEN_ROLE");
  denied(await cold.planDispatch(paseo, member, { ...plan("bad"), resetCorrupted: true }), "FORBIDDEN_ROLE");
  const restored = success(await cold.executeBoardAction(paseo, root, reset));
  assert.equal(restored.status, "active");
  assert.deepEqual(commits, ["reset"]);
  const restarted = new SwarmRuntimeService(options);
  t.after(() => restarted.dispose());
  assert.partialDeepStrictEqual(await restarted.executeBoardAction(paseo, root, reset),
    { ok: true, replayed: true, runId: restored.runId });
  assert.partialDeepStrictEqual(await cold.executeBoardAction(paseo, root, reset), { ok: true, replayed: true, runId: restored.runId });
  assert.equal(success(await cold.planDispatch(paseo, root, plan("next"))).runId, restored.runId);
});

test("a bound Lead can plan while its commander sleeps", async t => {
  const { runtime, paseo, rows, dispatch, board, attach } = await fixture(t);
  const initial = success(await dispatch({ operationId: "group", tasks: [{ ...task, taskId: "lead", allowLeadSpawn: true }] }));
  const lead = await attach(initial.dispatches[0], "lead-agent");
  success(await board(claim("lead"), lead));
  rows[0] = { ...root, status: "closed" };
  await runtime.onAgentEnded(paseo, root);
  const ref = paseo.agents.ref;
  const reload = t.mock.fn(async () => {
    rows[0] = root;
    await runtime.onAgentOpened(paseo, root);
  });
  t.mock.method(paseo.agents, "ref", (id: string) => ({ ...ref(id), reload }));
  const result = success(await runtime.planSwarm(paseo, lead, plan("helper")));
  assert.partialDeepStrictEqual(result, { tasks: [{ taskId: "helper", parentTaskId: "lead" }] });
  assert.equal(reload.mock.callCount(), 1);
});

test("a Helper can resume and report to a sleeping Lead after both ancestors close", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, env, paseo, rows, dispatch, board, attach, state } = await fixture(t);
  const initial = success(await dispatch({ operationId: "group", tasks: [{ ...task, taskId: "lead", allowLeadSpawn: true }] }));
  const lead = await attach(initial.dispatches[0], "lead-agent");
  success(await board(claim("lead"), lead));
  const child = success(await dispatch(plan("child"), lead));
  const helper = await attach(child.dispatches[0], "helper", lead.id);
  success(await board(claim("child"), helper));
  lead.status = "closed";
  await runtime.onAgentEnded(paseo, lead);
  rows[0] = { ...root, status: "closed" };
  await runtime.onAgentEnded(paseo, root);
  const loads: string[] = [];
  const deliveries: string[] = [];
  const ref = paseo.agents.ref;
  t.mock.method(paseo.agents, "ref", (id: string) => ({
    ...ref(id),
    async reload() {
      loads.push(id);
      const agent = rows.find(row => row.id === id)!;
      agent.status = "idle";
      await runtime.onAgentOpened(paseo, agent);
    },
    queue: { list: async () => ({ items: [], held: false }) },
    async send() { deliveries.push(id); },
  }));
  assert.equal(state().reservations[0].status, "bound");
  const auth = await runtime.authorizeOpenBefore(paseo, {
    ...nativeOpen(child.dispatches[0], helper.id), reason: "resume", metadata: helper.metadata, parentAgentId: lead.id,
  }, { root: { ...root, status: "closed" }, parent: { ...lead, status: "closed" }, maxDepth: 2 });
  assert.equal(auth.authorized, true);
  assert.deepEqual(loads, []);
  success(await board({ action: "post", operationId: "report", taskId: "child", expectedVersion: 2,
    messageKind: "mention", toAgentId: lead.id, body: "Ready for review" }, helper));
  assert.deepEqual(loads, [root.id, lead.id]);
  for (let i = 0; i < 20; i++) {
    env.now += 500;
    t.mock.timers.tick(500);
    await runtime.flush();
  }
  assert.deepEqual(deliveries.filter(id => id === lead.id), [lead.id]);
});

test("Lead authorization is live, requires ownership, native create, depth, and current subtree", async t => {
  const { dispatch, attach, board, env, state, rows } = await fixture(t, 10);
  const initial = success(await dispatch({ operationId: "group", tasks: [
    { ...task, taskId: "lead", allowLeadSpawn: true }, { ...task, taskId: "other" },
  ] }));
  const lead = await attach(initial.dispatches[0], "lead-agent");
  const worker = await attach(initial.dispatches[1], "worker");
  const child = plan("child");
  denied(await dispatch(child, lead), "FORBIDDEN_ROLE");
  success(await board(claim("lead"), lead));
  success(await board(claim("other"), worker));
  denied(await dispatch(child, worker), "FORBIDDEN_ROLE");
  denied(await dispatch({ ...child, newRun: true }, lead), "FORBIDDEN_ROLE");
  denied(await dispatch({ ...child, resetCorrupted: true }, lead), "FORBIDDEN_ROLE");
  env.native = false;
  denied(await dispatch(child, lead), "FORBIDDEN_ROLE");
  env.native = true;
  env.settings.swarmMode.maxDepth = 1;
  denied(await dispatch(child, lead), "DEPTH_EXCEEDED");
  env.settings.swarmMode.maxDepth = 2;
  denied(await dispatch({ ...child, tasks: [{ ...task, allowLeadSpawn: true }] }, lead), "DEPTH_EXCEEDED");
  denied(await dispatch({ ...child, tasks: [{ ...task, parentTaskId: "other" }] }, lead), "INVALID_INPUT");
  assert.partialDeepStrictEqual(success(await board({ action: "read" }, lead)), { remainingHelperSlots: 8 });
  const helperPlan = success(await dispatch(child, lead));
  assert.partialDeepStrictEqual(success(await board({ action: "read" }, lead)), { remainingHelperSlots: 7 });
  assert.equal(helperPlan.tasks[0].parentTaskId, "lead");
  assert.equal(helperPlan.tasks[0].allowLeadSpawn, false);
  success(await board({
    action: "update", status: "in_progress", operationId: "start-lead", taskId: "lead", expectedVersion: 2,
  }, lead));
  env.native = false;
  denied(await board({
    action: "update", status: "done", operationId: "finish-lead", taskId: "lead",
    expectedVersion: 3, attempt: 1, evidence: "done",
  }, lead), "ACTIVE_HELPERS");
  assert.equal(state().board.tasks.find(item => item.taskId === "lead")?.version, 3);
  env.native = true;
  const helper = await attach(helperPlan.dispatches[0], "helper", lead.id);
  denied(await dispatch(plan("more"), helper), "DEPTH_EXCEEDED");
  success(await board(claim("child"), helper));
  const action = { action: "update", status: "in_progress", operationId: "start", taskId: "other", expectedVersion: 2 };
  denied(await board(action, lead), "FORBIDDEN_ROLE");
  denied(await board(action, helper), "FORBIDDEN_ROLE");
  assert.deepEqual(await board({ ...action, taskId: "missing" }, helper), await board(action, helper));
  denied(await board({ action: "complete_run", operationId: "end", expectedVersion: state().board.revision }, lead), "FORBIDDEN_ROLE");
  for (const [caller, expected] of [[worker, ["other"]], [lead, ["lead", "child"]], [helper, ["child"]]] as const) {
    const view = success(await board({ action: "read" }, caller));
    assert.ok("tasks" in view);
    assert.deepEqual(view.tasks.map(item => item.taskId), expected);
    assert.equal("remainingHelperSlots" in view, caller === lead);
    if (caller === lead) assert.partialDeepStrictEqual(view, { remainingHelperSlots: 7 });
  }
  const deep = { ...worker, id: "deep", parentAgentId: helper.id };
  rows.push(deep);
  denied(await dispatch(plan("deep"), deep), "DEPTH_EXCEEDED");
  denied(await dispatch(plan("frozen"), lead), "FORBIDDEN_ROLE");
});

test("missing, forged, ambiguous and conflicting host identities cannot spend someone else's ticket", async t => {
  const { dispatch, board, rows, attach, state } = await fixture(t);
  const ticket = success(await dispatch(plan("a"))).dispatches[0];
  const agent = await attach(ticket, "real");
  const forged = { ...agent, id: "forged", labels: { ...ticket.createAgentParams.labels, [SWARM_LABEL_KEYS.taskId]: "b" } };
  const duplicate = { ...agent, id: "duplicate" };
  rows.push(forged, duplicate);
  denied(await board(claim("a"), forged), "FORBIDDEN_ROLE");
  denied(await board(claim("a"), duplicate), "FORBIDDEN_ROLE");
  assert.equal(state().reservations[0].status, "reserved");
  rows.splice(rows.indexOf(duplicate), 1);
  success(await board(claim("a"), agent));
  denied(await dispatch(plan("fake"), { id: "unknown" }), "FORBIDDEN_ROLE");
  denied(await dispatch(plan("x"), { ...root, parentServerId: "remote" }), "FORBIDDEN_ROLE");
  rows[0] = { ...root, archivedAt: new Date(start).toISOString() };
  denied(await dispatch(plan("archived")), "FORBIDDEN_ROLE");
});

test("disabled, unready, inactive and stale scoped catalogs fail closed without files", async t => {
  const { env, runtime, dispatch, directory, paseo } = await fixture(t);
  env.ready = false;
  denied(await dispatch(plan("a")), "SWARM_INACTIVE");
  env.ready = true;
  env.settings.enabled = false;
  denied(await dispatch(plan("a")), "TEAM_DISABLED");
  env.settings.enabled = true;
  env.settings.swarmMode.enabled = false;
  denied(await dispatch(plan("a")), "SWARM_INACTIVE");
  assert.equal(await runtime.getWorkspaceBoardSummary(paseo, root.id), null);
  assert.equal(await runtime.getRosterSwarmProgress(paseo, root.id), null);
  env.settings.swarmMode.enabled = true;
  env.settings.swarmMode.providers = ["codex"];
  env.fresh = false;
  denied(await dispatch(plan("a")), "CATALOG_STALE");
  assert.deepEqual(await readdir(directory), []);
  env.fresh = true;
  success(await dispatch(plan("a")));
});

test("scoped planning rejects a same-epoch provider downgrade during the final Commander check", async t => {
  const cache = createProviderCatalogCache();
  t.after(() => cache.dispose());
  const { env, runtime, paseo, dispatch, directory } = await fixture(t, 5, { catalogCache: cache });
  env.settings.swarmMode.providers = ["codex"];
  let degraded = false;
  Object.assign(paseo, { providers: {
    snapshot: async () => ({ generatedAt: "now", entries: [
      { ...env.providers[0], ...(degraded && { status: "error", error: "offline" }) },
      { provider: "second", status: "loading" },
    ] }),
    listControls: async () => ({ controls: [] }),
  } });
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  const check = t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    const previous = await cache.ensureFreshDetailed(paseo, { cwd: root.cwd });
    assert.equal(previous.version, "0:1");
    degraded = true;
    const updated = await cache.ensureFreshDetailed(paseo, { cwd: root.cwd });
    assert.equal(updated.version, "0:2");
    assert.equal(updated.providers[0].status, "error");
    assert.equal(previous.unchanged, false);
    return verify(...args);
  });
  denied(await dispatch(plan("degraded")), "CATALOG_STALE");
  assert.equal(check.mock.callCount(), 1);
  assert.deepEqual(await readdir(directory), []);
});

test("summary, roster progress and filtered invalidations are strict, bounded and sanitized", async t => {
  const { runtime, dispatch, board, paseo, state } = await fixture(t);
  const events: SwarmUpdatesEvent[] = [];
  const other: SwarmUpdatesEvent[] = [];
  const unsubscribe = runtime.subscribeUpdates({ workspaceId: "ws", rootCommanderId: root.id }, event => events.push(event));
  runtime.subscribeUpdates({ workspaceId: "elsewhere" }, event => other.push(event));
  runtime.subscribeUpdates({}, () => { throw new Error("unavailable subscriber"); });
  success(await dispatch(plan("a")));
  for (let i = 0; i < 51; i++) {
    success(await board({ action: "post", operationId: "message-" + i, expectedVersion: state().board.revision,
      messageKind: "finding", body: "private-" + i + " " + "x".repeat(350) }));
  }
  const summary = WorkspaceSwarmBoardSummarySchema.parse(await runtime.getWorkspaceBoardSummary(paseo, root.id));
  assert.equal(summary.recentMessages.length, 50);
  assert.ok(summary.recentMessages[0].body.startsWith("private-1 "));
  assert.equal(summary.recentMessages[0].body, "private-1 " + "x".repeat(350));
  assert.equal(JSON.stringify(summary).includes(task.goal), false);
  const progress = RosterSwarmProgressSchema.parse(await runtime.getRosterSwarmProgress(paseo, root.id));
  assert.equal(progress.reservedCount, 1);
  assert.equal(progress.pendingTasks, 1);
  assert.ok(events.some(event => event.reason === "board"));
  assert.ok(events.some(event => event.reason === "watchdog"));
  for (const event of events) swarmUpdatesEventSchema.parse(event);
  assert.doesNotMatch(JSON.stringify(events), /private|instructions|Implement/);
  assert.deepEqual(other, []);
  unsubscribe();
  const count = events.length;
  success(await dispatch(plan("b")));
  assert.equal(events.length, count);
});

test("legacy snapshots keep message bodies for historical plural targets", async t => {
  const { runtime, dispatch, state, env, paseo } = await fixture(t);
  success(await dispatch(plan("task-1")));
  let board = state().board;
  const { serverId, rootCommanderId, runId, generation } = board;
  const actor = { agentId: root.id, serverId, rootCommanderId, runId, generation, bound: true, roleId: "commander" };
  for (const [index, targets] of [{ toTaskIds: ["task-1"] }, { toRoleIds: ["backend"] }].entries()) {
    board = success(postSwarmMessage(board, {
      actor, operationId: "historical-" + index, nowMs: env.now, kind: "finding", summary: "Note",
      body: "Historical private message", ...targets,
    })).board;
  }
  success(await runtime["store"].saveState(state(), { board }));
  assert.partialDeepStrictEqual(state().board.messages[0], { toTaskIds: ["task-1"], toAgentIds: [] });
  const summary = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.ok(summary);
  assert.deepEqual(summary.recentMessages.map(message => message.body), Array(2).fill("Historical private message"));
  assert.equal(Object.hasOwn(summary.recentMessages[0], "toTaskIds"), false);
  const page = await runtime.changes(paseo, {
    workspaceId: root.workspaceId, rootCommanderId, runId, generation, afterSeq: summary.eventSeq!,
  });
  assert.ok(page && !Object.hasOwn(page, "recentMessages"));
});

test("closed Root dashboards read the saved revision without recovery or write access", async t => {
  const { runtime, paseo, rows, dispatch, board, state, directory, options } = await fixture(t);
  const planned = success(await dispatch(plan("sleeping")));
  success(await board({ action: "post", messageKind: "finding", operationId: "progress",
    expectedVersion: planned.revision, body: "Private progress", summary: "Work started" }));
  rows[0] = { ...root, status: "closed" };
  await runtime.onAgentEnded(paseo, { id: root.id });
  const saved = state();
  const path = join(directory, fileName("local", root.id));
  const disk = await readFile(path);
  const scope = { dashboardVersion: 1, workspaceId: root.workspaceId } as const;
  assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, scope), null);
  const load = t.mock.method(runtime["store"], "ensureLoaded");
  const recover = t.mock.fn(runtime["recoverWork"].bind(runtime));
  runtime["recoverWork"] = recover;
  const read = { ...scope, allowClosedRootRead: true };
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, read);
  assert.ok(snapshot?.state);
  assert.equal(snapshot.agentsById.get(root.id)?.status, "closed");
  assert.equal(snapshot.state, saved);
  assert.equal(snapshot.dashboard.runId, planned.runId);
  assert.equal(snapshot.summary.revision, saved.board.revision);
  assert.equal(snapshot.summary.tasks[0].taskId, "sleeping");
  assert.equal(snapshot.summary.recentMessages[0]?.body, "Private progress");
  assert.ok(load.mock.callCount() > 0);
  assert.ok(load.mock.calls.every(call => call.arguments[2]?.readOnly === true));
  assert.equal(recover.mock.callCount(), 0);
  assert.equal(state(), saved);
  denied(await dispatch(plan("forbidden")), "FORBIDDEN_ROLE");
  denied(await board({ action: "post", operationId: "forbidden", messageKind: "finding",
    expectedVersion: saved.board.revision, body: "Blocked" }), "FORBIDDEN_ROLE");
  assert.equal(state(), saved);
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const restored = await cold.getWorkspaceBoardSnapshot(paseo, root.id, read);
  assert.deepEqual(restored?.dashboard, snapshot.dashboard);
  assert.equal(restored?.state?.reconciled, false);
  assert.deepEqual(await readFile(path), disk);
});

test("dashboard absence is authoritative only after an active Root and its workspace are revalidated", async t => {
  const { env, runtime, paseo, rows } = await fixture(t);
  const options = { workspaceId: root.workspaceId, dashboardVersion: 1 } as const;
  const read = () => runtime.getWorkspaceBoardSnapshot(paseo, root.id, options);
  rows.push(
    { ...root, id: "busy", parentAgentId: root.id, status: "running", workspaceId: "tree" },
    { id: "waiting", parentAgentId: root.id, status: "idle", labels: { "paseo.workspace-id": "unverified" } },
    { ...root, id: "independent", parentAgentId: root.id, labels: { [LABEL_KEYS.kind]: "commander" } },
  );
  env.wakeups.add("waiting");
  assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { workspaceId: "ws" }), null);
  const snapshot = await read();
  assert.ok(snapshot && snapshot.state === null);
  assert.equal(snapshot.serverId, "local");
  assert.equal(snapshot.summary, null);
  assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
  assert.partialDeepStrictEqual(snapshot.dashboard, {
    runId: null, revision: 0, generation: 0, membersTotal: 1, otherAgentsTotal: 2,
    otherAgents: [
      { agentId: "busy", agentWorkspaceId: "tree", navigable: true },
      { agentId: "waiting", pendingWakeup: true, agentWorkspaceId: null, navigable: false },
    ],
  });
  assert.partialDeepStrictEqual(snapshot.authoritativeCapacity, { totalRunning: 1, totalAvailableSlots: 3 });
  swarmBoardDetailOutputSchema.parse({
    ok: true, found: false, board: null, dashboard: snapshot.dashboard, authoritativeCapacity: snapshot.authoritativeCapacity,
  });
  assert.equal(await runtime.changes(paseo, {
    ...options, rootCommanderId: root.id, runId: "missing", generation: 1, afterSeq: 0,
  }), null);
  assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { ...options, workspaceId: "other" }), null);
  assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, "busy", { ...options, workspaceId: "tree" }), null);
  env.settings.swarmMode.enabled = false;
  assert.equal(await read(), null);
  env.settings.swarmMode.enabled = true;
  const scanned = await scanSwarmHostAgents(paseo, { localServerId: "local" });
  rows[0] = { ...root, archivedAt: new Date(start).toISOString() };
  assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { ...options, scanResult: scanned }), null);
  rows[0] = root;
  t.mock.method(paseo.agents, "list", async () => { throw new Error("host offline"); });
  assert.equal(await read(), null);
});

test("detail and changes use the same verified membership and message bodies at a single revision", async t => {
  const { runtime, paseo, dispatch, attach, board, state, rows } = await fixture(t);
  const batch = success(await dispatch(plan("a")));
  const agent = await attach(batch.dispatches[0], "worker");
  rows.push({ ...root, id: "forged", parentAgentId: root.id, labels: agent.labels });
  for (const [i, post] of [
    { body: "Hidden body /updates" }, { body: "Hidden details", summary: "Published /updates" },
    { body: "Hidden note", summary: "Hidden direct summary /updates", toAgentId: agent.id },
    { contractKey: "api", contractValue: "Hidden contract value", summary: "Hidden /api", messageKind: "contract" },
  ].entries()) {
    success(await board({ action: "post", operationId: "post-" + i, expectedVersion: state().board.revision,
      messageKind: "finding", ...post }));
  }
  const options = { workspaceId: root.workspaceId, dashboardVersion: 1 } as const;
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, options);
  assert.ok(snapshot?.state);
  const { dashboard, summary } = snapshot;
  assert.equal(dashboard.revision, summary.revision);
  assert.deepEqual(dashboard.members.map(member => member.agentId), [root.id, agent.id]);
  assert.equal(dashboard.otherAgentsTotal, 0);
  assert.equal(summary.tasks[0].status, "pending");
  assert.deepEqual(summary.recentMessages.map(message => message.body), [
    "Hidden body /updates", "Hidden details", "Hidden note", "Hidden contract value",
  ]);
  assert.deepEqual(dashboard.messageRoutes.map(route => route.messageId), summary.recentMessages.map(item => item.messageId));
  assert.equal(dashboard.graph.rootAnnouncementCount, 2);
  assert.deepEqual(dashboard.graph.edges, [
    { fromAgentId: root.id, toAgentId: agent.id, count: 1, lastRevision: dashboard.messageRoutes[2].revision },
  ]);
  const detail = swarmBoardDetailOutputSchema.parse({ ok: true, found: true, board: summary, dashboard });
  assert.doesNotMatch(JSON.stringify(detail), /Hidden direct summary|Private instructions/);
  const query = { workspaceId: root.workspaceId, rootCommanderId: root.id, runId: batch.runId,
    generation: batch.generation, afterSeq: summary.eventSeq! };
  const legacy = await runtime.getWorkspaceBoardSnapshot(paseo, root.id);
  const previous = await runtime.changes(paseo, query);
  assert.ok(legacy && previous);
  assert.equal(Object.hasOwn(legacy, "dashboard"), false);
  assert.equal(Object.hasOwn(previous, "dashboard"), false);
  assert.deepEqual(legacy.summary.recentMessages, summary.recentMessages);
  assert.equal(legacy.summary.contracts?.[0].summary, "Hidden /api");
  assert.equal(Object.hasOwn(previous, "recentMessages"), false);
  const changed = await runtime.changes(paseo, { ...query, afterSeq: 0 });
  assert.deepEqual(changed?.recentMessages, summary.recentMessages);
  rows.push({ ...root, id: "newcomer", parentAgentId: root.id });
  const page = swarmChangesOutputSchema.parse(await runtime.changes(paseo, { ...query, dashboardVersion: 1 }));
  assert.deepEqual(page.events, []);
  assert.equal(page.revision, summary.revision);
  assert.equal(Object.hasOwn(page, "recentMessages"), false);
  assert.deepEqual(page.dashboard?.graph, dashboard.graph);
  assert.deepEqual(page.dashboard?.members, dashboard.members);
  assert.deepEqual(page.dashboard?.otherAgents.map(agent => agent.agentId), ["newcomer"]);
  assert.doesNotMatch(JSON.stringify(page), /Hidden note|Hidden contract value|Private instructions/);
  assert.equal(await runtime.changes(paseo, { ...query, generation: query.generation + 1, dashboardVersion: 1 }), null);
});

function childOpen(parentAgentId: string = root.id, labels: Record<string, string> = {}): SwarmOpenRequest {
  return {
    agentId: "child", purpose: "interactive", reason: "create", provider: "codex", workspaceId: root.workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: parentAgentId, ...labels },
  };
}

test("dashboard changes refresh archived task owners with a stationary task cursor", async t => {
  const { runtime, paseo, dispatch, board, attach, rows } = await fixture(t);
  const planResult = success(await dispatch(plan("owned")));
  const worker = await attach(planResult.dispatches[0], "worker");
  success(await board(claim("owned"), worker));
  const options = { workspaceId: root.workspaceId, dashboardVersion: 1 } as const;
  const before = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, options);
  assert.equal(before?.summary?.tasks[0].ownerNavigable, true);
  rows[1] = { ...worker, archivedAt: new Date(start).toISOString() };
  const after = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, options);
  assert.ok(after?.summary);
  const query = { workspaceId: root.workspaceId, rootCommanderId: root.id, runId: planResult.runId,
    generation: planResult.generation, afterSeq: after.summary.eventSeq! };
  assert.deepEqual((await runtime.changes(paseo, query))?.tasks, []);
  const page = await runtime.changes(paseo, { ...query, dashboardVersion: 1 });
  assert.deepEqual(page?.events, []);
  assert.partialDeepStrictEqual(page?.tasks, [{ taskId: "owned", ownerAgentId: worker.id, ownerNavigable: false }]);
});

function planRequired(error: unknown) {
  assert.ok(error instanceof SwarmPlanRequiredError);
  assert.equal(error.code, "SWARM_PLAN_REQUIRED");
  assert.match(error.message, /SWARM_PLAN_REQUIRED.*create_agent.*team_swarm_plan.*dispatches/);
  return true;
}

test("dispatch gate blocks unplanned bare and role-labelled children of local and nested Commanders", async t => {
  const { runtime, paseo, rows } = await fixture(t);
  rows.push({ ...root, id: "nested", parentAgentId: root.id, labels: { [LABEL_KEYS.kind]: "commander" } });
  const unplanned: Record<string, string>[] = [
    {}, { [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: "preset" },
    { [LABEL_KEYS.kind]: "commander", [LABEL_KEYS.role]: "backend" },
    { [SWARM_LABEL_KEYS.dispatchId]: "incomplete" }, { [SWARM_TICKET_LABEL_KEY]: "malformed" },
  ];
  for (const parent of [root.id, "nested"]) {
    for (const labels of unplanned) {
      await assert.rejects(runtime.checkOpenDispatchGate(paseo, childOpen(parent, labels)), planRequired);
    }
  }
  await assert.rejects(runtime.checkOpenDispatchGate(paseo, {
    ...childOpen(), labels: {}, parentAgentId: root.id, metadata: { [METADATA_KEYS.teamEnabled]: false },
  }), planRequired);
  await assert.rejects(runtime.checkOpenDispatchGate(paseo, {
    ...childOpen(), labels: {}, parentAgentId: root.id, metadata: { [METADATA_KEYS.presetId]: "default-fullstack" },
  }), planRequired);
});

test("dispatch gate allows top-level, independent Commander, reconnect, background and disabled scopes", async t => {
  const { runtime, paseo, env, rows } = await fixture(t);
  const request = childOpen();
  const allow = async (patch: Partial<SwarmOpenRequest> = {}) => {
    assert.equal(await runtime.checkOpenDispatchGate(paseo, { ...request, ...patch }, { signal: runtime.signal }), "allow");
  };
  await allow({ labels: {} });
  await allow(childOpen(root.id, { [LABEL_KEYS.kind]: "commander" }));
  await allow({ background: true });
  await allow({ purpose: "history" });
  for (const reason of ["resume", "refresh", "import"] as const) await allow({ reason });
  await allow(childOpen(root.id, { "paseo.parent-server-id": "remote" }));
  await allow({ parentServerId: "remote" });
  const automatic = { ...request, metadata: { [SWARM_LAUNCH_DIGEST_KEY]: "handled-by-auto-authorization" } };
  await allow(automatic);
  assert.equal((await runtime.authorizeOpenBefore(paseo, automatic, openContext)).authorized, false);
  env.settings.enabled = false;
  await allow();
  env.settings.enabled = true;
  env.settings.swarmMode.enabled = false;
  await allow();
  env.settings.swarmMode.enabled = true;
  env.settings.swarmMode.enforceSwarmDispatch = false;
  await allow();
  env.settings.swarmMode.enforceSwarmDispatch = true;
  env.settings.excludedDirectories = ["/home/test"];
  await allow();
  env.settings.excludedDirectories = [];
  env.settings.workspaceOverrides = { ws: { enabled: false } };
  await allow();
  env.settings.workspaceOverrides = {};
  for (const patch of [
    { metadata: { [METADATA_KEYS.teamEnabled]: false } }, { status: "closed" as const }, { background: true },
    { archivedAt: new Date(start).toISOString() }, { parentAgentId: "another", labels: { [LABEL_KEYS.role]: "backend" } },
  ]) {
    rows[0] = { ...root, ...patch };
    await allow();
  }
  rows[0] = root;
  await assert.rejects(runtime.checkOpenDispatchGate(paseo, request), planRequired);
});

test("dispatch gate allows top-level Composer metadata without labels or a Commander marker", async t => {
  const { runtime, paseo, env } = await fixture(t);
  const request: SwarmOpenRequest = {
    agentId: "human", purpose: "interactive", reason: "create", provider: root.provider,
    workspaceId: root.workspaceId, cwd: root.cwd,
  };
  for (const enabled of [true, false]) {
    env.settings.workspaceOverrides = { ws: { enabled } };
    for (const metadata of [
      { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "default-3d-modeling" },
      { [METADATA_KEYS.presetId]: "default-fullstack" },
      { [METADATA_KEYS.teamEnabled]: false, [METADATA_KEYS.presetId]: null },
      { [METADATA_KEYS.teamEnabled]: null, [METADATA_KEYS.presetId]: null },
    ]) {
      assert.equal(await runtime.checkOpenDispatchGate(paseo, { ...request, metadata }), "allow");
    }
  }
});

test("dispatch gate requires authorization for detached team labels and metadata only in enabled scopes", async t => {
  const { runtime, paseo, env } = await fixture(t);
  const detached = { ...childOpen(), labels: {}, cwd: root.cwd };
  const check = (patch: Partial<SwarmOpenRequest>) => runtime.checkOpenDispatchGate(paseo, { ...detached, ...patch });
  const markerSets: Record<string, string>[] = [
    { [LABEL_KEYS.role]: "backend" }, { [METADATA_KEYS.roleId]: "backend" },
    { [LABEL_KEYS.preset]: "default-fullstack" }, { "'paseo-team-manager.presetId'": "default-fullstack" },
    { '"paseo-team-manager.preset"': "default" }, { "'paseo-team-manager.role'": "backend" },
    { [SWARM_LABEL_KEYS.dispatchId]: "unknown" }, { '"paseo-team-manager.swarm-extra"': "x" },
    { [SWARM_TICKET_LABEL_KEY]: "x" },
  ];
  for (const markers of markerSets) {
    assert.equal(await check({ labels: markers }), "require-authorization");
    assert.equal(await check({ metadata: markers }), "require-authorization");
  }
  assert.equal(await check({ labels: { [METADATA_KEYS.presetId]: "default-fullstack" } }), "require-authorization");
  const labels = { [LABEL_KEYS.role]: "backend" };
  assert.equal(await check({ labels, metadata: { [METADATA_KEYS.teamEnabled]: false } }), "require-authorization");
  assert.equal(await check({ labels: { [LABEL_KEYS.kind]: "commander" } }), "allow");
  assert.equal(await check({ metadata: { [METADATA_KEYS.kind]: "commander", [METADATA_KEYS.presetId]: "default" } }), "allow");
  const explicit = { '"paseo-team-manager.kind"': " Commander " };
  assert.equal(await check({ metadata: explicit }), "allow");
  assert.equal(await check({ metadata: explicit, title: "[backend] task" }), "require-authorization");
  assert.equal(await check({ metadata: { ...explicit, "'paseo-team-manager.swarmUnverified'": true } }), "require-authorization");
  assert.equal(await check({ metadata: { ...explicit, '"paseo-team-manager.role"': "qa" } }), "require-authorization");
  assert.equal(await check({}), "allow");
  env.settings.workspaceOverrides = { ws: { enabled: false } };
  assert.equal(await check({ labels }), "allow");
  assert.equal(await check({ labels, metadata: {
    [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "default-fullstack",
  } }), "require-authorization");
  assert.equal(await check({ metadata: {
    '"paseo-team-manager.enabled"': true, "'paseo-team-manager.presetId'": "default-fullstack",
  } }), "require-authorization");
  env.settings.workspaceOverrides = {};
  env.settings.excludedDirectories = [root.cwd];
  assert.equal(await check({ labels }), "allow");
});

test("dispatch gate only exempts absent parents after a complete local lookup and fails closed on outages", async t => {
  const { runtime, paseo } = await fixture(t);
  const request = childOpen();
  const ref = paseo.agents.ref.bind(paseo.agents);
  const failure = t.mock.method(paseo.agents, "ref", (id: string) => id === root.id
    ? { address: { serverId: "local" }, refresh: async () => { throw new Error("offline"); } } : ref(id));
  await assert.rejects(runtime.checkOpenDispatchGate(paseo, request), planRequired);
  assert.equal(await runtime.checkOpenDispatchGate(paseo, childOpen("missing")), "allow");
  const list = t.mock.method(paseo.agents, "list", async () => { throw new Error("offline"); });
  await assert.rejects(runtime.checkOpenDispatchGate(paseo, request), /SWARM_DISPATCH_VERIFICATION_UNAVAILABLE.*重试/);
  list.mock.restore();
  t.mock.method(paseo.agents, "list", async () => ({ entries: [], pageInfo: { hasMore: true } }));
  await assert.rejects(runtime.checkOpenDispatchGate(paseo, request), /SWARM_DISPATCH_VERIFICATION_UNAVAILABLE/);
  failure.mock.restore();
  await assert.rejects(runtime.checkOpenDispatchGate(paseo, request), planRequired);
});

test("a Commander refresh exceeding 500ms cannot bypass enforcement", async t => {
  const { runtime, paseo } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ref = paseo.agents.ref.bind(paseo.agents);
  t.mock.method(paseo.agents, "ref", (id: string) => id === root.id
    ? { address: { serverId: "local" }, refresh: () => new Promise<never>(() => {}) } : ref(id));
  const list = t.mock.method(paseo.agents, "list");
  const gated = assert.rejects(runtime.checkOpenDispatchGate(paseo, childOpen()), planRequired);
  t.mock.timers.tick(501);
  await gated;
  assert.equal(list.mock.callCount(), 1);
});

for (const compact of [false, true]) {
  test("dispatch gate requires strict authorization for valid, forged and expired " + (compact ? "manual tickets" : "legacy labels"), async t => {
    const { runtime, paseo, env, dispatch, rows } = await fixture(t);
    env.settings.swarmMode.maxDepth = 2;
    const batch = success(await dispatch({
      operationId: "gate", ...(compact && { autoDispatch: false }),
      tasks: [{ ...task, taskId: "lead", allowLeadSpawn: true }, { ...task, taskId: "expiring" }],
    }));
    const requests = batch.dispatches.map(spec => ({
      ...nativeOpen(spec, spec.taskId), labels: { ...spec.createAgentParams.labels, [PARENT_AGENT_ID_LABEL]: root.id },
    }));
    const [valid, expiring] = requests;
    assert.equal(Object.hasOwn(valid.labels, SWARM_TICKET_LABEL_KEY), compact);
    const forged = { ...valid, labels: { ...valid.labels,
      [compact ? SWARM_TICKET_LABEL_KEY : SWARM_LABEL_KEYS.dispatchId]: "unknown-ticket-that-is-long-enough",
    } };
    for (const request of [valid, forged, expiring]) {
      assert.equal(await runtime.checkOpenDispatchGate(paseo, request), "require-authorization");
    }
    assert.equal((await runtime.authorizeOpenBefore(paseo, forged, openContext)).authorized, false);
    const result = await runtime.authorizeOpenBefore(paseo, valid, openContext);
    assert.ok(result.authorized);
    assert.equal(result.recordTools, undefined);
    rows.push({ ...root, id: valid.agentId, labels: valid.labels, parentAgentId: root.id });
    await assert.rejects(runtime.checkOpenDispatchGate(paseo, childOpen(valid.agentId)), planRequired);
    if (compact) {
      const ticket = batch.dispatches[0].createAgentParams.labels[SWARM_TICKET_LABEL_KEY];
      rows[1] = { ...rows[1], labels: { [SWARM_TICKET_LABEL_KEY]: ticket } };
      await assert.rejects(runtime.checkOpenDispatchGate(paseo, childOpen(valid.agentId)), planRequired);
      const load = t.mock.method(SwarmStore.prototype, "ensureLoaded", async () => { throw new Error("unreadable"); });
      await assert.rejects(runtime.checkOpenDispatchGate(paseo, childOpen(valid.agentId)),
        /SWARM_DISPATCH_VERIFICATION_UNAVAILABLE.*重试/);
      load.mock.mockImplementation(async () => null);
      await assert.rejects(runtime.checkOpenDispatchGate(paseo, childOpen(valid.agentId)),
        /SWARM_DISPATCH_VERIFICATION_UNAVAILABLE/);
      load.mock.restore();
    }
    rows[0] = { ...root, metadata: { [METADATA_KEYS.teamEnabled]: false } };
    assert.equal(await runtime.checkOpenDispatchGate(paseo, childOpen(valid.agentId)), "allow");
    rows[0] = root;
    env.now = batch.dispatches[1].expiresAtMs + 1;
    assert.equal(await runtime.checkOpenDispatchGate(paseo, expiring), "require-authorization");
    assert.equal((await runtime.authorizeOpenBefore(paseo, expiring, openContext)).authorized, false);
  });
}

test("archive protection covers active owners, reservations, pending wakeups and watchdog references", async t => {
  const { runtime, env, attach, dispatch, board, paseo, rows, state } = await fixture(t);
  const batch = success(await dispatch({ operationId: "batch", tasks: ["a", "b"].map(taskId => ({ ...task, taskId })) }));
  const owner = await attach(batch.dispatches[0], "owner");
  const bound = await attach(batch.dispatches[1], "bound");
  env.wakeups.add("waiting");
  success(await board(claim("a"), owner));
  await runtime.onAgentTurn(paseo, owner);
  assert.equal(state().reservations[1].boundAgentId, bound.id);
  assert.deepEqual(runtime.getProtectedAgentIdsForRoot("local", "root"), new Set(["root", "owner", "bound", "waiting"]));
  assert.deepEqual(runtime.getProtectedAgentIdsForRoot("remote", "root"), new Set());
  rows.splice(rows.indexOf(owner), 1);
  await runtime.onAgentEnded(paseo, owner);
  assert.ok(runtime.getAllProtectedAgentIds().has(owner.id));
  assert.equal(state().reservations[0].status, "released");
  rows.push({ ...bound, id: "child", parentAgentId: bound.id }, { ...bound, id: "overflow", parentAgentId: "child" });
  await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.ok(runtime.getAllProtectedAgentIds().has("overflow"));
});

test("deactivation removes the idle Root, drains without terminating owners, and emits reset", async t => {
  const watchdog = new SwarmWatchdogScheduler({ evaluateRoot: async () => null });
  const remove = t.mock.method(watchdog, "removeRoot");
  const { env, dispatch, board, attach, runtime, state, rows } = await fixture(t, 3, { watchdog });
  const worker = await attach(success(await dispatch(plan("x"))).dispatches[0], "worker");
  success(await board(claim("x"), worker));
  const events: SwarmUpdatesEvent[] = [];
  runtime.subscribeUpdates({}, event => events.push(event));
  const prev = env.settings;
  env.settings = { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } };
  await runtime.onSettingsChanged(env.settings, prev);
  assert.ok(remove.mock.calls.some(call => call.arguments[0] === JSON.stringify(["local", root.id])));
  assert.equal(state().board.status, "draining");
  assert.ok(events.some(event => event.reason === "reset"));
  assert.equal(rows[1].status, "running");
  denied(await dispatch(plan("y")), "SWARM_INACTIVE");
  success(await board({ action: "update", operationId: "finish", taskId: "x", status: "done", evidence: "ok", expectedVersion: 2 }, worker));
  success(await board({ action: "complete_run", operationId: "complete", expectedVersion: state().board.revision }));
  assert.equal(state().board.status, "completed");
  assert.deepEqual(runtime.getAllProtectedAgentIds(), new Set());
});

for (const change of ["disable Swarm", "exclude the Root directory"] as const) {
  test("reset remains the final event for an idle draining Root after settings " + change, async t => {
    const { env, dispatch, runtime, state } = await fixture(t);
    success(await dispatch(plan("idle")));
    await runtime.flush();
    const events: SwarmUpdatesEvent[] = [];
    runtime.subscribeUpdates({ workspaceId: root.workspaceId }, event => events.push(event));
    const notify = t.mock.method(runtime["watchdog"], "notifyRootActivity");
    const prev = env.settings;
    env.settings = change === "disable Swarm"
      ? { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } }
      : { ...prev, excludedDirectories: [root.cwd] };
    await runtime.onSettingsChanged(env.settings, prev);
    await runtime.flush();
    assert.equal(state().board.status, "draining");
    assert.equal(events.at(-1)?.reason, "reset");
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(runtime["watchdog"].getNextDeadlineMs(), null);
  });
}

for (const retry of [false, true]) {
  test("settings probe a draining parent receipt and retire the scheduler after settlement, retry=" + retry, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { env, dispatch, runtime, state, paseo } = await fixture(t);
    success(await dispatch(plan("receipt")));
    await runtime.flush();
    const alert = stageSwarmParentAlert(state(), {}, {
      ticket: { ...state().reservations[0], deliveryOwner: "native" }, kind: "turn_failed",
    }, env.now);
    assert.ok(alert);
    success(await runtime["store"].saveState(state(), { parentAlerts: [{
      ...alert, status: "frozen", frozenRecipientId: root.id, frozenSourceAgentId: alert.sourceAgentId, sendAttempted: true,
    }] }));
    const ref = paseo.agents.ref.bind(paseo.agents);
    let probes = 0;
    t.mock.method(paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === root.id) Object.assign(handle, { queue: { list: async () => {
        probes++;
        if (retry && probes === 1) throw new Error("offline");
        return { held: false, items: [{ id: alert.messageId }] };
      } } });
      return handle;
    });
    const prev = env.settings;
    env.settings = { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } };
    await runtime.onSettingsChanged(env.settings, prev);
    assert.equal(state().board.status, "draining");
    assert.equal(probes, 1);
    const watchdog = runtime["watchdog"];
    if (retry) {
      assert.equal(state().parentAlerts![0].nextRetryAtMs, env.now + 2_000);
      assert.equal(watchdog.getNextDeadlineMs(), env.now + 2_000);
      env.now += 2_000;
      t.mock.timers.tick(2_000);
      await runtime.flush();
      assert.equal(probes, 2);
    }
    assert.equal(state().parentAlerts![0].status, "settled");
    assert.equal(watchdog.getNextDeadlineMs(), null);
    assert.deepEqual(watchdog.listSummaries(), []);
  });
}

for (const restored of ["nested", "top-level", "metadata"]) {
  test("cold workspace fallback waits for Commander identity before applying defaults, " + restored, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { env, dispatch, runtime, rows, paseo, options } = await fixture(t);
    const nested = { ...root, cwd: "/project", parentAgentId: "outer", labels: { [LABEL_KEYS.kind]: "commander" } };
    rows[0] = nested;
    success(await dispatch(plan("identity"), nested));
    await runtime.dispose();
    const service = new SwarmRuntimeService(options);
    t.after(() => service.dispose());
    const prev = env.settings;
    env.settings = { ...prev, autoApplyToNewTopLevelAgents: false, excludedDirectories: ["/elsewhere"] };
    const ref = paseo.agents.ref.bind(paseo.agents);
    let missing = true;
    t.mock.method(paseo.workspaces, "ref", (id: string) => ({
      refresh: async () => ({ id, workspaceDirectory: "/project" }),
    }));
    t.mock.method(paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (missing && id === root.id) Object.assign(handle, { refresh: async () => null });
      return handle;
    });
    await service["store"].ensureLoaded("local", root.id);
    service["observedPaseo"] = paseo;
    const drain = t.mock.method(service["store"], "markDraining");
    const status = () => service.getRootRunSnapshot("local", root.id)?.board.status;
    await service.onSettingsChanged(env.settings, prev);
    assert.equal(status(), "active");
    assert.equal(drain.mock.callCount(), 0);
    assert.equal(service["watchdog"].getNextDeadlineMs(), env.now + 2000);
    missing = false;
    if (restored === "top-level") rows[0] = { ...root, cwd: "/project" };
    if (restored === "metadata") rows[0] = { ...root, cwd: undefined, metadata: { [METADATA_KEYS.teamEnabled]: true } };
    env.now += 2000;
    t.mock.timers.tick(2000);
    await service.flush();
    assert.equal(status(), restored === "top-level" ? "draining" : "active");
    assert.equal(service["watchdog"].getNextDeadlineMs(), null);
  });
}

for (const source of ["auto-expiry", "cold settings", "cold watchdog", "cold workspace", "cold override", "cold startup", "cold offline",
  "cold expiry", "cold load", "concurrent load", "cold draining load", "cold load expiry", "ready expiry", "ready draining"]) {
  test("frozen receipt survives " + source + " changing active to draining", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { env, dispatch, runtime, state, paseo, options, directory } = await fixture(t);
    const hot = source === "auto-expiry";
    if (source.endsWith("expiry")) env.settings.swarmMode.expiresAt = env.now + 10;
    success(await dispatch(plan("frozen")));
    await runtime.flush();
    const alert = stageSwarmParentAlert(state(), {}, {
      ticket: { ...state().reservations[0], deliveryOwner: "native" }, kind: "turn_failed",
    }, env.now)!;
    success(await runtime["store"].saveState(state(), { parentAlerts: [{
      ...alert, status: "frozen", frozenRecipientId: root.id, frozenSourceAgentId: alert.sourceAgentId, sendAttempted: true,
    }] }));
    const ref = paseo.agents.ref.bind(paseo.agents);
    let probes = 0;
    let offline = source === "cold offline";
    const workspaceRef = paseo.workspaces.ref.bind(paseo.workspaces);
    t.mock.method(paseo.workspaces, "ref", (id: string) => {
      if (offline) throw new Error("offline");
      return workspaceRef(id);
    });
    t.mock.method(paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === root.id) {
        if (offline) Object.assign(handle, { refresh: async () => { throw new Error("offline"); } });
        if (source === "cold workspace" || source === "cold override") Object.assign(handle, { refresh: async () => null });
        Object.assign(handle, { queue: { list: async () => {
          if (++probes === 1) throw new Error("offline");
          return { held: false, items: [{ id: alert.messageId }] };
        } } });
      }
      return handle;
    });
    if (source === "cold draining load") success(await runtime["store"].markDraining("local", root.id));
    const service = hot ? runtime : new SwarmRuntimeService(options);
    const current = () => service.getRootRunSnapshot("local", root.id)!;
    if (hot) {
      env.now += 10;
      t.mock.timers.tick(10);
    } else {
      await runtime.dispose();
      t.after(() => service.dispose());
      const prev = env.settings;
      if (source === "cold override") {
        env.settings = { ...prev, workspaceOverrides: { [root.workspaceId]: { enabled: false } } };
      } else if (!source.endsWith("expiry")) {
        env.settings = { ...prev, excludedDirectories: [source === "cold workspace" ? directory : root.cwd] };
      }
      if (source === "cold startup") {
        Object.assign(paseo, { hosts: { list: async () => ({ self: { serverId: "local" } }) } });
        service.observePaseo(paseo);
        await service.flush();
      } else {
        service["observedPaseo"] = paseo;
        if (source.includes("load")) {
          const events: SwarmUpdatesEvent[] = [];
          service.subscribeUpdates({ rootCommanderId: root.id }, event => events.push(event));
          const reads = source === "concurrent load" ? 3 : 1;
          const [loaded] = await Promise.all(Array.from({ length: reads }, () => service.loadRun("local", root.id)));
          assert.equal(loaded?.board.status, source.endsWith("expiry") ? "active" : "draining");
          const transitioned = source === "cold load" || source === "concurrent load";
          assert.equal(events.filter(event => event.reason === "reset").length, transitioned ? 1 : 0);
          if (transitioned) assert.equal(probes, 1);
        } else {
          await service["store"].ensureLoaded("local", root.id);
          if (source === "cold watchdog" || source.endsWith("expiry")) {
            await service["watchdog"].notifyRootActivity(JSON.stringify(["local", root.id]));
          } else await service.onSettingsChanged(env.settings, prev);
        }
        if (source.endsWith("expiry")) {
          assert.equal(current().board.status, "active");
          assert.equal(service["watchdog"].getNextDeadlineMs(), env.now + 10);
          if (source === "ready expiry") env.ready = false;
          env.now += 10;
          t.mock.timers.tick(10);
          if (source === "ready expiry") {
            assert.equal(probes, 0);
            env.ready = true;
            service.onSettingsReady();
          }
        }
        if (offline) {
          assert.equal(current().board.status, "active");
          assert.equal(service["watchdog"].getNextDeadlineMs(), env.now + 2_000);
          offline = false;
          env.now += 2_000;
          t.mock.timers.tick(2_000);
        }
      }
      assert.equal(service["views"].size, 0);
    }
    await service.flush();
    assert.equal(current().board.status, "draining");
    assert.equal(probes, 1);
    assert.equal(service["watchdog"].getNextDeadlineMs(), env.now + 2_000);
    if (source === "ready draining") env.ready = false;
    env.now += 2_000;
    t.mock.timers.tick(2_000);
    if (source === "ready draining") {
      assert.equal(probes, 1);
      env.ready = true;
      service.onSettingsReady();
    }
    await service.flush();
    assert.equal(probes, 2);
    assert.equal(current().parentAlerts![0].status, "settled");
    assert.equal(service["watchdog"].getNextDeadlineMs(), null);
  });
}

async function stagedDispatch(t: TestContext) {
  const context = await fixture(t);
  const { dispatch, runtime, state } = context;
  success(await dispatch({ ...plan("write-backoff"), autoDispatch: false }));
  await runtime.flush();
  const store = runtime["store"];
  const [ticket] = state().reservations;
  const [job] = state().dispatchJobs!;
  // Simulate shutdown after staging the dispatch, before any host effects.
  success(await store.saveState(state(), {
    reservations: [{ ...ticket, ticketDigest: undefined, autoDispatch: true, deliveryOwner: "doorbell",
      expiresAtMs: ticket.createdAtMs + DEFAULT_SWARM_RESERVATION_TTL_MS }],
    dispatchJobs: [{ ...job, phase: "staged", errorCode: null, deliveryOwner: "doorbell" }],
  }));
  return context;
}

test("commander cleanup retains staged dispatches and their leases until archive", async t => {
  const { runtime, paseo, rows, state } = await stagedDispatch(t);
  const { dispatchJobs, reservations } = state();
  rows[0] = { ...root, status: "closed" };
  await runtime.onAgentEnded(paseo, { id: root.id });
  assert.deepEqual(state().dispatchJobs, dispatchJobs);
  assert.deepEqual(state().reservations, reservations);
  await runtime.onAgentEnded(paseo, { id: root.id }, true);
  assert.equal(state().dispatchJobs?.[0].phase, "cancelled");
  assert.equal(state().reservations[0].status, "released");
});

test("direct cold loadRun schedules the active dispatch lease without a view", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { env, runtime, paseo, options } = await stagedDispatch(t);
  await runtime.dispose();
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  cold["observedPaseo"] = paseo;
  const state = await cold.loadRun("local", root.id);
  assert.equal(state?.board.status, "active");
  assert.equal(cold["views"].size, 0);
  assert.equal(cold["watchdog"].getNextDeadlineMs(), env.now + 90_000);
  env.now += 90_000;
  t.mock.timers.tick(90_000);
  await cold.flush();
  assert.equal(cold.getRootRunSnapshot("local", root.id)?.reconciled, true);
  assert.equal(cold["views"].size, 1);
  assert.notEqual(cold.getRootRunSnapshot("local", root.id)?.dispatchJobs![0].phase, "staged");
});

test("unrelated settings preserve a draining dispatch write retry and its absolute deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { env, runtime, state } = await stagedDispatch(t);
  const store = runtime["store"];
  success(await store.markDraining("local", root.id));
  env.settings = { ...env.settings, swarmMode: { ...env.settings.swarmMode, enabled: false } };
  env.now += 90_000;
  const watchdog = runtime["watchdog"];
  const key = JSON.stringify(["local", root.id]);
  const save = store.saveState.bind(store);
  let attempts = 0;
  store.saveState = async (...args: Parameters<typeof save>) => {
    if (++attempts <= 4) return { ok: false, code: "WRITE_FAILED" };
    return save(...args);
  };
  const advance = async (ms: number) => {
    env.now += ms;
    t.mock.timers.tick(ms);
    await runtime.flush();
  };
  await watchdog.notifyRootActivity(key);
  for (const delay of [2000, 5000]) {
    assert.equal(watchdog.getNextDeadlineMs(), env.now + delay);
    await advance(delay);
  }
  const deadline = env.now + 15_000;
  assert.equal(attempts, 3);
  assert.equal(watchdog.getNextDeadlineMs(), deadline);
  await advance(1000);
  const prev = env.settings;
  env.settings = { ...prev, excludedDirectories: ["/unrelated"] };
  await runtime.onSettingsChanged(env.settings, prev);
  assert.equal(attempts, 3);
  assert.equal(watchdog.getNextDeadlineMs(), deadline);
  await advance(14_000);
  assert.equal(attempts, 4);
  assert.equal(watchdog.getNextDeadlineMs(), env.now + 30_000);
  await advance(30_000);
  assert.equal(attempts, 5);
  assert.equal(state().dispatchJobs![0].phase, "cancelled");
  assert.equal(watchdog.getNextDeadlineMs(), null);
  assert.equal(watchdog["roots"].get(key)?.expiryRetries ?? 0, 0);
});

test("a draining parent write backs off, resets after progress and settles without a resend", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { env, dispatch, runtime, state, paseo } = await fixture(t);
  success(await dispatch(plan("write-retry")));
  await runtime.flush();
  const store = runtime["store"];
  const alert = stageSwarmParentAlert(state(), {}, {
    ticket: { ...state().reservations[0], deliveryOwner: "native" }, kind: "turn_failed",
  }, env.now)!;
  success(await store.saveState(state(), { parentAlerts: [{
    ...alert, status: "frozen", frozenRecipientId: root.id, frozenSourceAgentId: alert.sourceAgentId, sendAttempted: true,
  }] }));
  const ref = paseo.agents.ref.bind(paseo.agents);
  let probes = 0;
  t.mock.method(paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    Object.assign(handle, { queue: { list: async () => {
      if (++probes === 3) throw new Error("offline");
      return { held: false, items: [{ id: alert.messageId }] };
    } } });
    return handle;
  });
  const save = store.saveState.bind(store);
  store.saveState = async (...args: Parameters<typeof save>) => {
    if ([1, 2, 4].includes(probes)) return { ok: false, code: "WRITE_FAILED" };
    return save(...args);
  };
  const prev = env.settings;
  env.settings = { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } };
  await runtime.onSettingsChanged(env.settings, prev);
  for (const delay of [2000, 5000, 2000, 2000]) {
    assert.equal(runtime["watchdog"].getNextDeadlineMs(), env.now + delay);
    env.now += delay;
    t.mock.timers.tick(delay);
    await runtime.flush();
  }
  assert.equal(probes, 5);
  assert.equal(state().parentAlerts![0].status, "settled");
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), null);
});

test("a slow receipt crosses the next draining deadline without losing the second probe", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { env, dispatch, runtime, state, paseo } = await fixture(t);
  success(await dispatch(plan("slow")));
  await runtime.flush();
  const parentAlerts = [0, 1000].map(delay => {
    const alert = stageSwarmParentAlert(state(), {}, {
      ticket: { ...state().reservations[0], deliveryOwner: "native" }, kind: "turn_failed", progressEpoch: delay,
    }, env.now)!;
    return { ...alert, status: "frozen" as const, frozenRecipientId: root.id, frozenSourceAgentId: alert.sourceAgentId,
      sendAttempted: true as const, nextRetryAtMs: env.now + delay };
  });
  success(await runtime["store"].saveState(state(), { parentAlerts }));
  const ref = paseo.agents.ref.bind(paseo.agents);
  let probes = 0;
  t.mock.method(paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === root.id) Object.assign(handle, { queue: { list: async () => {
      if (++probes === 1) env.now += 1500;
      return { held: false, items: parentAlerts.map(item => ({ id: item.messageId })) };
    } } });
    return handle;
  });
  const prev = env.settings;
  env.settings = { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } };
  await runtime.onSettingsChanged(env.settings, prev);
  env.now += 2000;
  t.mock.timers.tick(2000);
  await runtime.flush();
  assert.equal(probes, 2);
  assert.deepEqual(state().parentAlerts!.map(a => a.status), ["settled", "settled"]);
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), null);
});

for (const phase of ["beforeRename", "afterRename"] as const) {
  test("loadRun rechecks settings at " + phase + " and returns the restored active state", async t => {
    const { env, dispatch, runtime, state, options } = await fixture(t);
    success(await dispatch(plan("load-race")));
    await runtime.flush();
    const previous = state();
    const settings = env.settings;
    env.settings = { ...settings, swarmMode: { ...settings.swarmMode, enabled: false } };
    atSnapshotPhase(runtime["store"], phase, () => { env.settings = settings; });
    const loaded = await runtime.loadRun("local", root.id);
    assert.equal(env.settings, settings);
    assert.equal(loaded?.board.status, "active");
    assert.equal(loaded, state());
    assert.equal(loaded?.board.revision, previous.board.revision);
    const cold = new SwarmStore(options);
    t.after(() => cold.dispose());
    assert.equal((await cold.ensureLoaded("local", root.id))?.board.status, "active");
  });

  test("settings re-enable during " + phase + " cancels both the draining file and reset publication", async t => {
    const { env, dispatch, runtime, state, directory } = await fixture(t);
    success(await dispatch(plan("race")));
    await runtime.flush();
    const events: SwarmUpdatesEvent[] = [];
    runtime.subscribeUpdates({ workspaceId: root.workspaceId }, event => events.push(event));
    const prev = env.settings;
    const disabled = phase === "beforeRename"
      ? { ...prev, excludedDirectories: [root.cwd] }
      : { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } };
    let enabled: Promise<void> | undefined;
    atSnapshotPhase(runtime["store"], phase, () => {
      env.settings = prev;
      enabled = runtime.onSettingsChanged(prev, disabled);
    });
    env.settings = disabled;
    await runtime.onSettingsChanged(disabled, prev);
    assert.ok(enabled);
    await enabled;
    assert.equal(state().board.status, "active");
    assert.equal(events.some(e => e.reason === "reset"), false);
    const cold = new SwarmStore({ directory, now: () => env.now });
    t.after(() => cold.dispose());
    assert.equal((await cold.ensureLoaded("local", root.id))?.board.status, "active");
  });
}

test("dashboard reads leave a failed Root's pending wake untouched until a new user turn completes", async t => {
  const { runtime, env, dispatch, rows, board, paseo, state } = await fixture(t);
  env.settings.swarmMode.peerWake = true;
  const { runId, generation, dispatches } = success(await dispatch(plan("review")));
  const open = nativeOpen(dispatches[0], "worker");
  const worker = { ...root, id: open.agentId, parentAgentId: root.id, labels: open.labels };
  rows.push(worker);
  assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
  success(await board(claim("review"), worker));
  const ref = paseo.agents.ref.bind(paseo.agents);
  const queue = t.mock.fn(async () => ({ held: false, items: [] }));
  const sent: string[] = [];
  t.mock.method(paseo.agents, "ref", (id: string) => Object.assign(ref(id), {
    queue: { list: queue },
    send: async () => { sent.push(id); },
    timeline: { refetch: async () => ({ agentId: id, projection: "projected",
      entries: [{ turnId: "resume", item: { type: "user_message" } }] }) },
  }));
  await runtime.onAgentTurnBefore(paseo, root, "interrupted");
  success(await board({ action: "post", operationId: "notify", taskId: "review", expectedVersion: 2,
    messageKind: "mention", toAgentId: root.id, body: "Ready for review" }, worker));
  await runtime.onAgentTurnAfter(paseo, root, "interrupted", "failed");
  const pending = state().pendingNotifications;
  assert.ok(pending?.length === 1 && !pending[0].needsResync);
  const { deliveryKey, throughSeq } = pending[0];
  assert.equal(state().board.status, "active");
  assert.partialDeepStrictEqual(state().deliveryState?.[deliveryKey], {
    pausedReason: "turn_failed", inFlightMessageId: null, lastOutcomeTurnId: "interrupted",
  });

  const suppressed = () => state().journal!.events.filter(event =>
    event.kind === "peer_wake" && event.targetAgentId === root.id && event.deliveryStatus === "suppressed").length;
  const count = suppressed();
  const afterSeq = state().journal!.seq;
  const options = { workspaceId: root.workspaceId, dashboardVersion: 1 } as const;
  queue.mock.resetCalls();
  for (let i = 0; i < 5; i++) {
    const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, options);
    assert.equal(snapshot?.summary?.eventSeq, afterSeq);
    const page = await runtime.changes(paseo, { ...options, rootCommanderId: root.id, runId, generation, afterSeq });
    assert.deepEqual(page?.events, []);
    assert.equal(state().journal!.seq, afterSeq);
    assert.equal(suppressed(), count);
    assert.deepEqual(state().pendingNotifications, pending);
  }
  assert.equal(queue.mock.callCount(), 0);
  assert.deepEqual(sent, []);
  await runtime.onAgentTurnBefore(paseo, root, "resume");
  await runtime.onAgentTurnAfter(paseo, root, "resume", "completed");
  assert.deepEqual(sent, [root.id]);
  assert.partialDeepStrictEqual(state().deliveryState?.[deliveryKey], { pausedReason: null, lastNudgedSeq: throughSeq });
  assert.deepEqual(state().pendingNotifications ?? [], []);
});

test("an evicted anonymous after arriving before its successor consumes exactly one callback", async t => {
  const { runtime, dispatch, paseo, state } = await fixture(t);
  success(await dispatch(plan("retired")));
  const ref = paseo.agents.ref.bind(paseo.agents);
  t.mock.method(paseo.agents, "ref", (id: string) => Object.assign(ref(id), {
    queue: { list: async () => ({ held: false, items: [] }) },
  }));
  const agent = { ...root, openSeq: 7 };
  await runtime.onAgentTurnBefore(paseo, agent, null);
  const bell = runtime["bells"].get("local")!;
  await bell.recheckBusy(root.id, bell.busyDeadline(root.id)!);
  assert.equal(runtime["evictedAnonymousTurns"].get(agent.id), 1);
  await runtime.onAgentTurnAfter(paseo, agent, null, "canceled");
  assert.equal(runtime["evictedAnonymousTurns"].has(agent.id), false);
  assert.ok(Object.values(state().deliveryState ?? {}).every(cursor => !cursor.pausedReason));
  await runtime.onAgentTurnBefore(paseo, agent, null);
  await runtime.onAgentTurnAfter(paseo, agent, null, "completed");
  assert.equal(runtime["turns"].has(agent.id), false);
});

for (const outcome of ["completed", "failed"] as const) {
  test("a late anonymous failure cannot stop running C during A's delayed cancellation, C " + outcome, async t => {
    const { runtime, env, dispatch, rows, board, paseo, state } = await fixture(t);
    env.settings.swarmMode.peerWake = true;
    const [spec] = success(await dispatch(plan("anonymous"))).dispatches;
    const open = nativeOpen(spec, "worker");
    const worker: Row = { ...root, id: open.agentId, parentAgentId: root.id, labels: open.labels };
    rows.push(worker);
    assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
    success(await board(claim("anonymous"), worker));
    const session = { ...worker, openSeq: 7 };
    const ref = paseo.agents.ref.bind(paseo.agents);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    let block = false;
    t.mock.method(paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      Object.assign(handle, { queue: { list: async () => ({ held: false, items: [] }) } });
      if (id === worker.id && block) Object.assign(handle, { refresh: async () => {
        block = false;
        await gate;
        return null;
      } });
      return handle;
    });
    const before = () => runtime.onAgentTurnBefore(paseo, session, null);
    const after = (result: "canceled" | "completed" | "failed") => runtime.onAgentTurnAfter(paseo, session, null, result);
    const pauses = () => Object.values(state().deliveryState ?? {}).flatMap(c => c.pausedReason ? [c.pausedReason] : []);
    await before();
    const bell = runtime["bells"].get("local")!;
    await bell.recheckBusy(root.id, bell.busyDeadline(root.id)!);
    assert.equal(runtime["evictedAnonymousTurns"].get(worker.id), 1);
    await before();
    block = true;
    const late = after("canceled");
    assert.equal(block, false);
    worker.status = "running";
    await before();
    const tokenC = runtime["turns"].get(worker.id);
    assert.ok(tokenC);
    if (outcome === "completed") {
      release();
      await late;
    }
    await after("failed");
    release();
    await late;
    assert.equal(runtime["turns"].get(worker.id), tokenC);
    assert.equal(bell.getActiveTurnAgentIds().has(worker.id), true);
    assert.deepEqual(pauses(), []);
    assert.deepEqual(state().parentAlerts ?? [], []);
    assert.equal(runtime["evictedAnonymousTurns"].has(worker.id), false);
    worker.status = "idle";
    await after(outcome);
    assert.equal(runtime["turns"].has(worker.id), false);
    assert.deepEqual(pauses(), outcome === "failed" ? ["turn_failed"] : []);
    assert.deepEqual(state().parentAlerts?.map(alert => alert.kind) ?? [], outcome === "failed" ? ["turn_failed"] : []);
  });
}

for (const evidence of ["idle", "running", "error"] as const) {
  test("after A and B retire, a null refresh defers A's cancellation while C awaits " + evidence, async t => {
    const { runtime, env, dispatch, rows, board, paseo, state } = await fixture(t);
    env.settings.swarmMode.peerWake = true;
    const [spec] = success(await dispatch(plan("anonymous"))).dispatches;
    const open = nativeOpen(spec, "worker");
    const worker: Row = { ...root, id: open.agentId, parentAgentId: root.id, labels: open.labels };
    rows.push(worker);
    assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
    success(await board(claim("anonymous"), worker));
    const session = { ...worker, openSeq: 7 };
    const ref = paseo.agents.ref.bind(paseo.agents);
    let unknown = false;
    t.mock.method(paseo.agents, "ref", (id: string) => Object.assign(ref(id), {
      queue: { list: async () => ({ held: false, items: [] }) },
      ...(id === worker.id && unknown && { refresh: async () => null }),
    }));
    const startTurn = () => runtime.onAgentTurnBefore(paseo, session, null);
    const after = (outcome: "completed" | "failed" | "canceled") => runtime.onAgentTurnAfter(paseo, session, null, outcome);
    const paused = () => Object.values(state().deliveryState ?? {}).find(cursor => cursor.pausedReason)?.pausedReason;
    await startTurn();
    const bell = runtime["bells"].get("local")!;
    const probe = () => bell.recheckBusy(root.id, bell.busyDeadline(root.id)!);
    await probe();
    await startTurn();
    await probe();
    assert.equal(runtime["evictedAnonymousTurns"].get(worker.id), 2);
    await startTurn();
    unknown = true;
    await after("canceled");
    const current = runtime["turns"].get(worker.id);
    assert.equal(current?.remainingAfters, 2);
    assert.equal(current?.pendingOutcome?.outcome, "canceled");
    await probe();
    assert.ok(bell.getActiveTurnAgentIds().has(worker.id));
    assert.equal(bell.isStopped(worker.id), false);
    assert.equal(paused(), undefined);
    assert.deepEqual(state().parentAlerts ?? [], []);
    if (evidence === "error") {
      await after("failed");
      await after("completed");
      assert.ok(bell.getActiveTurnAgentIds().has(worker.id));
      assert.equal(paused(), undefined);
    }
    unknown = false;
    worker.status = evidence;
    await probe();
    if (evidence === "running") {
      assert.ok(bell.getActiveTurnAgentIds().has(worker.id));
      await after("failed");
      worker.status = "idle";
      await after("completed");
      assert.equal(paused(), undefined);
      assert.deepEqual(state().parentAlerts ?? [], []);
    } else {
      assert.equal(paused(), evidence === "idle" ? "user_canceled" : "turn_failed");
      if (evidence === "idle") {
        await after("completed");
        await after("failed");
        assert.equal(paused(), "turn_failed");
      }
    }
    assert.equal(bell.getActiveTurnAgentIds().has(worker.id), false);
    assert.equal(runtime["turns"].has(worker.id), false);
    assert.equal(runtime["evictedAnonymousTurns"].has(worker.id), false);
  });
}

for (const status of ["idle", "missing", "overlapping hooks", "failure first", "extra callback"]) {
  for (const outcome of ["failed", "completed"] as const) {
    test("late anonymous cancellation and " + outcome + " preserve the strongest outcome, " + status, async t => {
      const { runtime, env, dispatch, rows, board, paseo, state } = await fixture(t);
      env.settings.swarmMode.peerWake = true;
      const [spec] = success(await dispatch(plan("anonymous"))).dispatches;
      const open = nativeOpen(spec, "worker");
      const worker = { ...root, id: open.agentId, parentAgentId: root.id, labels: open.labels };
      rows.push(worker);
      assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
      success(await board(claim("anonymous"), worker));
      const session = { ...worker, openSeq: 7 };
      const ref = paseo.agents.ref.bind(paseo.agents);
      let missing = false;
      let reads = 0;
      t.mock.method(paseo.agents, "ref", (id: string) => {
        const handle = ref(id);
        Object.assign(handle, { queue: { list: async () => ({ held: false, items: [] }) } });
        if (id === worker.id) {
          if (missing) Object.assign(handle, { refresh: async () => null });
          Object.assign(handle, { timeline: { refetch: async () => {
            reads++;
            return { agentId: id, projection: "projected", entries: [
              { turnId: "anonymous", timestamp: new Date(env.now).toISOString(),
                item: { type: "assistant_message", text: "request failed (code 503)" } },
            ] };
          } } });
        }
        return handle;
      });
      await runtime.onAgentTurnBefore(paseo, session, null);
      const bell = runtime["bells"].get("local")!;
      await bell.recheckBusy(root.id, bell.busyDeadline(root.id)!);
      assert.equal(runtime["evictedAnonymousTurns"].get(worker.id), 1);
      await runtime.onAgentTurnBefore(paseo, session, null);
      missing = status === "missing";
      const after = (result: "canceled" | "completed" | "failed") => runtime.onAgentTurnAfter(paseo, session, null, result);
      const paused = () => Object.values(state().deliveryState ?? {}).find(cursor => cursor.pausedReason)?.pausedReason;
      if (status === "extra callback") await Promise.all([after("canceled"), after(outcome), after("canceled")]);
      else if (status === "overlapping hooks") await Promise.all([after("canceled"), after(outcome)]);
      else if (status === "failure first") {
        await after(outcome);
        await after("canceled");
      } else {
        await after("canceled");
        assert.equal(paused(), missing ? undefined : "user_canceled");
        missing = false;
        await after(outcome);
      }
      assert.equal(paused(), "turn_failed");
      const failure = outcome === "failed" ? "turn_failed" : "turn_error_output";
      assert.deepEqual(state().parentAlerts?.map(a => a.kind),
        status === "failure first" || status === "missing" ? [failure] : ["turn_canceled", failure]);
      assert.equal(reads, outcome === "completed" ? 1 : 0);
      assert.equal(runtime["turns"].has(worker.id), false);
      assert.equal(runtime["evictedAnonymousTurns"].has(worker.id), false);
      await after("canceled");
      assert.equal(paused(), "turn_failed");
    });
  }
}

test("late failures after 4096 newer closes cannot recreate unscoped stops", async t => {
  const { runtime, paseo } = await fixture(t);
  t.mock.method(runtime, "onAgentTurn", async () => undefined);
  const retired = Array.from({ length: 20 }, (_, i) => ({ id: "retired-" + i, openSeq: 1 }));
  for (const agent of retired) {
    await runtime.onAgentTurnBefore(paseo, agent, null);
    await runtime.onAgentEnded(paseo, agent, true);
  }
  for (let i = 0; i < 4096; i++) await runtime.onAgentEnded(paseo, { id: "next-" + i });
  for (const [i, agent] of retired.entries()) {
    assert.equal(runtime["closedAgents"].has(JSON.stringify(["local", agent.id])), false);
    await runtime.onAgentTurnAfter(paseo, agent, i % 2 ? null : "late", "failed");
  }
  const bell = runtime["bells"].get("local")!;
  assert.equal(bell["unscopedStops"].size, 0);
  assert.equal(runtime["turnGenerations"].size, 0);
});

test("close and archive retire all unscoped turn state and preserve reopened fences", async t => {
  const { runtime, paseo } = await fixture(t);
  t.mock.method(runtime, "onAgentTurn", async () => undefined);
  for (let i = 0; i < 100; i++) {
    const session = { id: "unrelated-" + i, openSeq: 1 };
    await runtime.onAgentTurnBefore(paseo, session, null);
    if (i % 3 === 0) await runtime.onAgentTurnAfter(paseo, session, null, "completed");
    runtime["evictedAnonymousTurns"].set(session.id, 1);
    await runtime.onAgentEnded(paseo, { ...session, parentServerId: i % 5 === 0 ? "remote" : "local" }, i % 2 === 0);
  }
  const bell = runtime["bells"].get("local")!;
  assert.deepEqual([runtime["turns"].size, runtime["turnGenerations"].size,
    runtime["evictedAnonymousTurns"].size, bell["turnFences"].size, bell.getActiveTurnAgentIds().size], [0, 0, 0, 0, 0]);
  await runtime.onAgentTurnAfter(paseo, { id: "unrelated-5", openSeq: 1 }, null, "canceled");
  assert.equal(bell.isStopped("unrelated-5"), false);
  await runtime.onAgentTurnBefore(paseo, { id: "unrelated-1", openSeq: 2 }, null);
  const current = runtime["turns"].get("unrelated-1");
  assert.ok(current);
  await runtime.onAgentEnded(paseo, { id: "unrelated-1", openSeq: 1 }, true);
  await runtime.onAgentTurnAfter(paseo, { id: "unrelated-1", openSeq: 1 }, null, "canceled");
  assert.equal(runtime["turns"].get("unrelated-1"), current);
});

test("20 retries at cap one issue one native dispatch and consume the creation ticket exactly once", async t => {
  const { dispatch, runtime, paseo, state, board, rows, env, options } = await fixture(t, 1);
  const results = (await Promise.all(Array.from({ length: 20 }, () => dispatch(plan("a"))))).map(success);
  const executable = results.flatMap(result => result.dispatches);
  assert.equal(executable.length, 1);
  const replays = results.filter(result => result.replayed);
  assert.equal(replays.length, 19);
  for (const replay of replays) {
    assert.deepEqual(replay.dispatches, []);
    assert.equal(replay.existingReservations.length, 1);
    assert.doesNotMatch(JSON.stringify(replay), /createAgentParams|sendAgentPromptParams|createNonce|swarm-create-nonce/);
  }
  const { labels } = executable[0].createAgentParams;
  const metadata = { ...labels };
  const request = {
    config: { provider: "codex", cwd: root.cwd }, workspaceId: root.workspaceId, parentAgentId: root.id,
    labels: { ...labels, keep: "yes" }, metadata: { ...metadata, keep: "yes" },
  };
  const create = (patch = {}) => runtime.authorizeCreateBefore(paseo, { ...request, ...patch });
  for (const patch of [
    { config: { ...request.config, provider: "claude" } }, { workspaceId: "elsewhere" }, { parentAgentId: "impostor" },
    { labels: { ...request.labels, [SWARM_GENERATION_LABEL]: "99" } },
    { metadata: { ...request.metadata, [SWARM_LABEL_KEYS.taskId]: "other" } },
    { metadata: { ...request.metadata, [SWARM_METADATA_KEYS.createNonce]: "fake" } },
    { labels: { ...request.labels, [LABEL_KEYS.role]: "qa" } },
  ]) {
    const denied = await create(patch);
    assert.equal(denied.metadata?.keep, "yes");
    assert.equal(denied.labels?.keep, "yes");
    assert.doesNotMatch(JSON.stringify(denied), /paseo-team-manager\.swarm-/);
  }
  assert.equal(state().reservations[0].consumedAtMs, undefined);
  const creates = await Promise.all(Array.from({ length: 20 }, () => create()));
  const accepted = creates.filter(item => item.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  assert.equal(accepted.length, 1);
  const [ticket] = state().reservations;
  assert.ok(ticket.createNonce);
  assert.equal(ticket.createNonce, accepted[0].metadata?.[SWARM_METADATA_KEYS.createNonce]);
  assert.equal(creates.filter(item => !JSON.stringify(item).includes("paseo-team-manager.swarm-")).length, 19);
  assert.ok(!JSON.stringify(success(await dispatch(plan("a")))).includes(ticket.createNonce));
  const forged: Row = { ...root, id: "forged", parentAgentId: root.id, labels, metadata };
  rows.push(forged);
  denied(await board(claim("a"), forged), "FORBIDDEN_ROLE");
  forged.metadata = accepted[0].metadata;
  forged.provider = "claude";
  denied(await board(claim("a"), forged), "FORBIDDEN_ROLE");
  forged.provider = "codex";
  forged.workspaceId = "other";
  denied(await board(claim("a"), forged), "FORBIDDEN_ROLE");
  assert.equal(state().reservations[0].status, "reserved");
  await runtime.dispose();
  env.now = ticket.expiresAtMs + 1;
  forged.workspaceId = root.workspaceId;
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  success(await cold.executeBoardAction(paseo, forged, claim("a")));
  assert.equal(cold.getRootRunSnapshot("local", root.id)?.reservations[0].boundAgentId, forged.id);
});

test("SDK creates at the lease boundary and after disable lose all Swarm fields", async t => {
  const { dispatch, env, runtime, paseo, state } = await fixture(t);
  const [spec] = success(await dispatch(plan("a"))).dispatches;
  const { labels } = spec.createAgentParams;
  const request = { metadata: { ...labels }, config: { provider: "codex", cwd: root.cwd }, workspaceId: root.workspaceId };
  env.settings.swarmMode.enabled = false;
  assert.doesNotMatch(JSON.stringify(await runtime.authorizeCreateBefore(paseo, request)), /paseo-team-manager\.swarm-/);
  env.settings.swarmMode.enabled = true;
  env.now = spec.expiresAtMs;
  assert.doesNotMatch(JSON.stringify(await runtime.authorizeCreateBefore(paseo, request)), /paseo-team-manager\.swarm-/);
  assert.equal(state().reservations[0].releaseReason, "timeout");
});

test("cold idle pending rows, caller queue and hook wakeups share one deduplicated budget", async t => {
  const { dispatch, runtime, options, attach, board, rows, env, paseo } = await fixture(t, 3);
  const owner = await attach(success(await dispatch(plan("a"))).dispatches[0], "worker", root.id,
    { status: "idle", nextTurnPending: true });
  success(await board(claim("a"), owner));
  await runtime.dispose();
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  env.wakeups.add("hook");
  rows.push({ ...root, id: "other", parentAgentId: "sibling", nextTurnPending: true });
  const snapshot = await cold.getWorkspaceBoardSnapshot(paseo, root.id, {
    pendingWakeupAgentIds: new Set(["queue", "hook", owner.id]),
  });
  assert.ok(snapshot);
  assert.deepEqual(snapshot.pendingWakeupAgentIds, new Set(["worker", "queue", "hook"]));
  assert.partialDeepStrictEqual(snapshot.summary.authoritativeCapacity, { totalPendingWakeup: 3, totalAvailableSlots: 0 });
  assert.ok(!snapshot.summary.watchdog.warnings.some(warning => warning.kind === "agent_exited_unsubmitted"));
  env.settings.swarmMode.targetConcurrency = 2;
  denied(await cold.planDispatch(paseo, root, plan("b")), "CAPACITY_EXCEEDED");
});

test("capacity, provider scope, max depth and catalog changes leave in-flight tasks in their original run", async t => {
  const { dispatch, env, board, state, attach, runtime } = await fixture(t, 4);
  const initial = success(await dispatch(plan("a")));
  const worker = await attach(initial.dispatches[0], "worker");
  success(await board(claim("a"), worker));
  const prev = structuredClone(env.settings);
  env.settings.swarmMode.targetConcurrency = 2;
  env.settings.swarmMode.providers = ["codex"];
  env.settings.swarmMode.maxDepth = 1;
  env.version = "new-epoch:2";
  await runtime.onSettingsChanged(env.settings, prev);
  const next = success(await dispatch(plan("b")));
  assert.equal(next.runId, initial.runId);
  assert.equal(next.generation, initial.generation);
  assert.equal(next.authoritativeCapacity.totalAvailableSlots, 0);
  assert.equal(state().board.tasks[0].ownerAgentId, worker.id);
  success(await board({ action: "update", operationId: "progress", taskId: "a", expectedVersion: 2, status: "in_progress" }, worker));
  denied(await dispatch({ ...plan("rotate"), newRun: true }), "INVALID_TRANSITION");
});

test("an older scan cannot overwrite a newer workspace view or leak its events after migration", async t => {
  const { dispatch, runtime, rows, paseo, board } = await fixture(t);
  success(await dispatch(plan("a")));
  const events: SwarmUpdatesEvent[] = [];
  runtime.subscribeUpdates({ workspaceId: root.workspaceId }, event => events.push(event));
  const stale = await scanSwarmHostAgents(paseo);
  rows[0] = { ...root, workspaceId: "new" };
  assert.ok(await runtime.getWorkspaceBoardSummary(paseo, root.id, { workspaceId: "new" }));
  assert.equal(await runtime.getWorkspaceBoardSummary(paseo, root.id, { scanResult: stale }), null);
  assert.equal(await runtime.getWorkspaceBoardSummary(paseo, root.id, { workspaceId: root.workspaceId }), null);
  success(await board({ action: "post", operationId: "m", messageKind: "finding", body: "ok", expectedVersion: 1 }));
  assert.deepEqual(events, []);
  const scanned = await scanSwarmHostAgents(paseo);
  rows[0] = { ...root, workspaceId: "new", archivedAt: new Date(start).toISOString() };
  assert.equal(await runtime.getWorkspaceBoardSummary(paseo, root.id, { workspaceId: "new", scanResult: scanned }), null);
});

test("claim_files selects the bound task's hint only after ownership, attempt and version checks", async t => {
  const { dispatch, state, attach, board } = await fixture(t, 2);
  const { dispatches } = success(await dispatch({ operationId: "plan", tasks: [
    { ...task, taskId: "dynamic", claimScopes: ["generated"] },
    { ...task, taskId: "static", writePaths: ["export.ts"] },
  ] }));
  const generator = await attach(dispatches[0], "generator");
  const exporter = await attach(dispatches[1], "exporter");
  const files = {
    action: "claim_files", taskId: "static", operationId: "files", paths: ["export.ts"], attempt: 1, expectedVersion: 2,
  };
  assert.deepEqual(await board(files, exporter), { ok: false, code: "UNAUTHORIZED" });
  success(await board(claim("dynamic"), generator));
  success(await board(claim("static"), exporter));
  const before = state().board;
  for (const stale of [{ attempt: 2 }, { expectedVersion: 1 }]) {
    const result = await board({ ...files, ...stale }, exporter);
    denied(result, "VERSION_CONFLICT");
    assert.ok(!("hint" in result));
  }
  assert.deepEqual(await board({ ...files, taskId: "dynamic" }, generator), { ok: false, code: "CLAIM_SCOPE_VIOLATION" });
  const result = await board(files, exporter);
  denied(result, "CLAIM_SCOPE_VIOLATION");
  assert.ok("hint" in result && result.hint?.includes("静态 writePaths"));
  assert.deepEqual(state().board, before);
});

test("reassignment retires the previous ticket and redispatches the same task ID at attempt two", async t => {
  const { dispatch, state, attach, board, env } = await fixture(t, 1);
  const input = { operationId: "first", tasks: [{ ...task, taskId: "a", writePaths: ["server/file.ts"] }] };
  const member = await attach(success(await dispatch(input)).dispatches[0], "old");
  success(await board(claim("a"), member));
  const reassign = { action: "resolve", resolution: "reassign_task", taskId: "a", expectedVersion: 2, operationId: "retry" };
  denied(await board(reassign), "INVALID_TRANSITION");
  member.status = "error";
  success(await board(reassign));
  assert.partialDeepStrictEqual(state().reservations[0], { status: "released", releaseReason: "reassigned" });
  assert.partialDeepStrictEqual(state().board.tasks[0], { attempt: 2, ownerAgentId: null, status: "pending" });
  denied(await board({ action: "read" }, member), "FORBIDDEN_ROLE");
  const expired = success(await dispatch({ ...input, operationId: "second" }));
  assert.equal(state().reservations[1].taskAttempt, 2);
  denied(await dispatch({ ...input, operationId: "third" }), "UNMET_DEPENDENCY");
  env.now = expired.dispatches[0].expiresAtMs;
  const replacement = success(await dispatch({ ...input, operationId: "third" }));
  assert.equal(state().reservations[1].status, "expired");
  assert.equal(state().reservations[2].taskAttempt, 3);
  assert.deepEqual(success(await dispatch({ ...input, operationId: "second" })).dispatches, []);
  const next = await attach(replacement.dispatches[0], "new");
  success(await board({ ...claim("a"), expectedVersion: state().board.tasks[0].version }, next));
  assert.equal(state().board.tasks[0].ownerAgentId, next.id);
  assert.equal(state().board.tasks.length, 1);
});

test("the sole scheduler persists expiry and recovers a newly visible SDK owner without a foreground call", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, env, dispatch, state, options, attach, rows, board } = await fixture(t);
  const { dispatches } = success(await dispatch({ operationId: "mixed", tasks: [
    { ...task, taskId: "expired" }, { ...task, taskId: "recover" },
  ] }));
  await attach(dispatches[1], "appeared");
  const delay = dispatches[0].expiresAtMs - env.now;
  env.now += delay;
  t.mock.timers.tick(delay);
  await runtime.flush();
  const disk = new SwarmStore(options);
  const saved = await disk.ensureLoaded("local", root.id);
  assert.deepEqual(saved?.reservations.map(ticket => ticket.status), ["expired", "bound"]);
  assert.equal(saved?.reservations[1].boundAgentId, "appeared");
  assert.deepEqual(saved?.reservations, state().reservations);
  await disk.dispose();
  // Recovery itself observed registration. The next scan can confirm exit immediately.
  rows.pop();
  success(await board({ action: "resolve", resolution: "drop_task", taskId: "recover", expectedVersion: 1, operationId: "exit" }));
});

test("an unavailable directory at expiry retries before retiring a reservation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, env, dispatch, state, paseo } = await fixture(t);
  const [spec] = success(await dispatch(plan("retry"))).dispatches;
  t.mock.method(paseo.agents, "list", async () => { throw new Error("offline"); }, { times: 1 });
  const delay = spec.expiresAtMs - env.now;
  env.now += delay;
  t.mock.timers.tick(delay);
  await runtime.flush();
  assert.equal(state().reservations[0].status, "reserved");
  env.now += 2_000;
  t.mock.timers.tick(2_000);
  await runtime.flush();
  assert.equal(state().reservations[0].status, "expired");
});

test("watchdog persists expiry after six consecutive host scan failures without foreground activity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, env, dispatch, state, paseo, options } = await fixture(t);
  const [spec] = success(await dispatch(plan("prolonged"))).dispatches;
  t.mock.method(paseo.agents, "list", async () => { throw new Error("offline"); }, { times: 6 });
  for (const delay of [spec.expiresAtMs - env.now, 2_000, 5_000, 15_000, 30_000, 60_000]) {
    env.now += delay;
    t.mock.timers.tick(delay);
    await runtime.flush();
    assert.equal(state().reservations[0].status, "reserved");
  }
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), env.now + 60_000);
  env.now += 60_000;
  t.mock.timers.tick(60_000);
  await runtime.flush();
  assert.equal(state().reservations[0].status, "expired");
  const disk = new SwarmStore(options);
  assert.deepEqual((await disk.ensureLoaded("local", root.id))?.reservations, state().reservations);
  await disk.dispose();
});

for (const decision of ["confirm", "cancel"] as const) {
  test("an expired window waits for a pending Brief without polling until " + decision, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { runtime, env, board, state } = await fixture(t);
    env.settings.swarmMode.expiresAt = env.now + 10;
    success(await board({
      action: "set_brief", brief: "Review", briefApproval: "required", operationId: "brief", expectedVersion: 0,
    }));
    const watchdog = runtime["watchdog"];
    const store = runtime["store"];
    assert.equal(watchdog.getNextDeadlineMs(), env.now + 10);
    env.now += 10;
    t.mock.timers.tick(10);
    await runtime.flush();
    const waiting = state();
    assert.equal(waiting.board.brief?.status, "pending");
    assert.equal(waiting.board.status, "active");
    assert.equal(watchdog.getNextDeadlineMs(), null);
    const activity = t.mock.method(watchdog, "notifyRootActivity");
    env.now += 10_000;
    t.mock.timers.tick(10_000);
    await runtime.flush();
    assert.equal(activity.mock.callCount(), 0);
    assert.equal(state(), waiting);
    // Publish a trusted decision directly, without a foreground runtime read or settings change.
    const { serverId, rootCommanderId, runId, generation, revision } = waiting.board;
    const result = success(decideSwarmBrief(waiting.board, {
      actor: { serverId, rootCommanderId, runId, generation, bound: true, agentId: root.id, roleId: "commander" },
      operationId: decision, decision, expectedVersion: revision, briefVersion: 1, nowMs: env.now,
    }));
    success(await store.saveState(waiting, { board: result.board, context: { action: "decide_brief" } }));
    await runtime.flush();
    assert.equal(activity.mock.callCount(), 1);
    assert.equal(state().board.status, decision === "confirm" ? "draining" : "completed");
    assert.equal(watchdog.getNextDeadlineMs(), null);
  });
}

test("the sole scheduler drains an expired window and publishes the transition without a foreground call", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, env, dispatch, state, options } = await fixture(t);
  env.settings.swarmMode.expiresAt = start + 10;
  success(await dispatch(plan("a")));
  const events: SwarmUpdatesEvent[] = [];
  runtime.subscribeUpdates({ workspaceId: root.workspaceId }, event => events.push(event));
  env.now += 10;
  t.mock.timers.tick(10);
  await Promise.resolve();
  await runtime.flush();
  assert.equal(state().board.status, "draining");
  assert.ok(events.some(event => event.status === "draining"));
  const cold = new SwarmStore(options);
  assert.equal((await cold.ensureLoaded("local", root.id))?.board.status, "draining");
});

test("lazy expiry drains, allows integration and dead-owner failure, and completes in one durable commit", async t => {
  const { env, dispatch, board, state, attach, runtime, options, paseo } = await fixture(t);
  const batch = success(await dispatch({ operationId: "work", tasks: [
    { ...task, taskId: "a" }, { ...task, taskId: "b", isolation: "worktree" },
  ] }));
  const owner = await attach(batch.dispatches[0], "owner");
  const branch = await attach(batch.dispatches[1], "branch", root.id, { workspaceId: "branch" });
  success(await board(claim("a"), owner));
  success(await board(claim("b"), branch));
  success(await board({ action: "update", operationId: "working", taskId: "b", status: "in_progress", expectedVersion: 2 }, branch));
  env.settings.swarmMode.expiresAt = env.now;
  success(await board({ action: "read" }));
  assert.equal(state().board.status, "draining");
  const fail = { action: "update", operationId: "fail", taskId: "a", expectedVersion: 2, status: "failed" };
  denied(await board(fail), "FORBIDDEN_ROLE");
  owner.status = "closed";
  success(await board(fail));
  success(await board({ action: "update", operationId: "finish", taskId: "b", status: "done", expectedVersion: 3, evidence: "ok" }, branch));
  for (const integrationStatus of ["accepted", "merged"]) {
    success(await board({ action: "resolve", resolution: "set_integration_status", integrationStatus,
      taskId: "b", expectedVersion: state().board.tasks[1].version, operationId: integrationStatus }));
  }
  const complete = { action: "complete_run", operationId: "complete", expectedVersion: state().board.revision };
  await runtime.dispose();
  const store = new SwarmStore(options);
  const cold = new SwarmRuntimeService({ ...options, store });
  const commits: string[] = [];
  store.subscribe(event => commits.push(event.reason));
  env.now += 100_000;
  success(await cold.executeBoardAction(paseo, root, complete));
  assert.deepEqual(commits, ["lifecycle"]);
  assert.deepEqual(cold.getRootRunSnapshot("local", root.id)?.reservations, []);
  await cold.dispose();
  const restart = new SwarmRuntimeService(options);
  t.after(() => restart.dispose());
  assert.partialDeepStrictEqual(await restart.executeBoardAction(paseo, root, complete),
    { ok: true, replayed: true, status: "completed", runId: batch.runId });
});

const HALF_HOUR_MS = 30 * 60_000;
type Fixture = Awaited<ReturnType<typeof fixture>>;

function toggled({ settings, now }: Fixture["env"], enabled: boolean) {
  return { swarmMode: buildSwarmModeTogglePatch(settings.swarmMode, enabled, { nowMs: now }) };
}

async function applySettings({ env, runtime }: Fixture, patch: Partial<Fixture["env"]["settings"]>, service = runtime) {
  const previous = env.settings;
  env.settings = { ...previous, ...patch };
  await service.onSettingsChanged(env.settings, previous);
}

function statusChanges(state: SwarmRootRuntimeState) {
  return state.journal?.events.filter(event => event.kind === "run_status_changed").map(event => event.runStatus);
}

for (const change of ["toggle", "expiry", "team", "directory"] as const) {
  test("a run drained by a settings change continues once the settings return, " + change, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = await fixture(t);
    const { env, runtime, dispatch, board, attach, state, paseo } = f;
    if (change === "expiry") env.settings.swarmMode.expiresAt = env.now + 10;
    const { dispatches } = success(await dispatch({
      operationId: "work", tasks: ["a", "b"].map(taskId => ({ ...task, taskId })),
    }));
    const worker = await attach(dispatches[0], "worker");
    success(await board(claim("a"), worker));
    await runtime.flush();
    const { board: before, reservations } = state();
    if (change === "expiry") {
      env.now += 10;
      t.mock.timers.tick(10);
      await runtime.flush();
    } else {
      await applySettings(f, change === "toggle" ? toggled(env, false)
        : change === "team" ? { enabled: false } : { excludedDirectories: [root.cwd] });
    }
    assert.equal(state().board.status, "draining");
    env.now += 5_000;
    const updates: SwarmUpdatesEvent[] = [];
    runtime.subscribeUpdates({ workspaceId: root.workspaceId }, event => updates.push(event));
    await applySettings(f, change === "team" ? { enabled: true }
      : change === "directory" ? { excludedDirectories: [] } : toggled(env, true));
    const resumed = state();
    assert.equal(resumed.board.status, "active");
    assert.equal(resumed.board.runId, before.runId);
    assert.deepEqual(resumed.board.tasks, before.tasks);
    assert.deepEqual(resumed.reservations, reservations);
    assert.deepEqual(statusChanges(resumed), ["draining", "active"]);
    assert.equal(updates.at(-1)?.status, "active");
    assert.ok(updates.some(event => event.status === "active" && event.requiresFullRefresh));
    assert.equal((await runtime.getWorkspaceBoardSummary(paseo, root.id))?.status, "active");
    // The claimed task goes on, and the unused ticket still opens the second worker.
    success(await board({ action: "update", taskId: "a", status: "in_progress", operationId: "go", expectedVersion: 2 }, worker));
    success(await board(claim("b"), await attach(dispatches[1], "second")));
  });
}

for (const cold of [false, true]) {
  test("a commander plan resumes a late drain with the new tasks in one commit, cold=" + cold, async t => {
    const f = await fixture(t);
    const { env, runtime, dispatch, state, paseo, options } = f;
    const first = success(await dispatch(plan("first")));
    await runtime.flush();
    await applySettings(f, toggled(env, false));
    denied(await runtime.planSwarm(paseo, root, plan("second")), "SWARM_INACTIVE");
    env.now += HALF_HOUR_MS + 1;
    await applySettings(f, toggled(env, true));
    const drained = state();
    assert.equal(drained.board.status, "draining");
    if (cold) await runtime.dispose();
    const service = cold ? new SwarmRuntimeService(options) : runtime;
    if (cold) t.after(() => service.dispose());
    const store = service["store"];
    const commits: string[][] = [];
    store.subscribe(event => {
      if (event.reason !== "lifecycle" && event.reason !== "board") return;
      const { board } = store.getState("local", root.id)!;
      commits.push([board.status, ...board.tasks.map(task => task.taskId)]);
    });
    const submit = (input: unknown) => service.planSwarm(paseo, root, input);
    const invalid = { ...plan("second"), tasks: [{ ...task, taskId: "second", dependsOn: ["missing"] }] };
    assert.equal((await submit(invalid)).ok, false);
    const unchanged = store.getState("local", root.id)!;
    assert.deepEqual(unchanged.board, drained.board);
    assert.deepEqual(unchanged.reservations, drained.reservations);
    assert.deepEqual(commits, []);
    const result = success(await submit(plan("second")));
    assert.equal(result.runId, first.runId);
    assert.equal(success(await submit(plan("second"))).replayed, true);
    assert.deepEqual(commits, [["active", "first", "second"]]);
    assert.deepEqual(statusChanges(store.getState("local", root.id)!), ["draining", "active"]);
  });
}

test("only an unfinished run whose drain began at most 30 minutes ago resumes by itself", async t => {
  for (const reason of ["in time", "late", "finished", "completed", "archived"] as const) {
    const f = await fixture(t);
    const { env, rows, runtime, dispatch, board, attach, state, paseo } = f;
    const worker = await attach(success(await dispatch(plan("work"))).dispatches[0], "worker");
    success(await board(claim("work"), worker));
    await runtime.flush();
    await applySettings(f, toggled(env, false));
    const finish = { action: "update", taskId: "work", status: "done", evidence: "ok", operationId: "finish", expectedVersion: 2 };
    if (reason === "finished" || reason === "completed") success(await board(finish, worker));
    if (reason === "completed") {
      success(await board({ action: "complete_run", operationId: "complete", expectedVersion: state().board.revision }));
    }
    if (reason === "archived") {
      rows[0] = { ...root, status: "closed", archivedAt: "2027-01-15T08:00:00.000Z" };
      await runtime.onAgentEnded(paseo, { id: root.id });
    }
    env.now += HALF_HOUR_MS + (reason === "late" ? 1 : 0);
    await applySettings(f, toggled(env, true));
    await runtime.flush();
    assert.equal(state().board.status, reason === "in time" ? "active" : reason === "completed" ? "completed" : "draining", reason);
  }
});

test("a run that its commander is closing, or whose drain has left the journal, waits for the commander", async t => {
  for (const reason of ["complete_run", "journal"] as const) {
    const f = await fixture(t);
    const { env, runtime, dispatch, board, state, paseo, options, directory } = f;
    success(await dispatch(plan("pending")));
    await runtime.flush();
    if (reason === "complete_run") {
      // An alert that may already be in the commander's queue postpones the completion.
      const alert = stageSwarmParentAlert(state(), {}, {
        ticket: { ...state().reservations[0], deliveryOwner: "native" }, kind: "turn_failed",
      }, env.now)!;
      success(await runtime["store"].saveState(state(), { parentAlerts: [{
        ...alert, status: "frozen", frozenRecipientId: root.id, frozenSourceAgentId: alert.sourceAgentId, sendAttempted: true,
      }] }));
      const ref = paseo.agents.ref.bind(paseo.agents);
      t.mock.method(paseo.agents, "ref", (id: string) => Object.assign(ref(id), {
        queue: { list: async () => { throw new Error("offline"); } },
      }));
      denied(await board({ action: "complete_run", operationId: "close", expectedVersion: state().board.revision }), "INVALID_TRANSITION");
    }
    assert.equal(state().board.status, reason === "complete_run" ? "draining" : "active");
    await applySettings(f, toggled(env, false));
    assert.equal(state().board.status, "draining");
    await runtime.dispose();
    if (reason === "journal") {
      const path = join(directory, fileName("local", root.id));
      const { journal, ...snapshot } = JSON.parse(await readFile(path, "utf8"));
      assert.ok(journal);
      await writeFile(path, JSON.stringify(snapshot));
    }
    const cold = new SwarmRuntimeService(options);
    t.after(() => cold.dispose());
    cold["observedPaseo"] = paseo;
    env.now += 5_000;
    env.settings = { ...env.settings, ...toggled(env, true) };
    assert.equal((await cold.loadRun("local", root.id))?.board.status, "draining", reason);
    await cold.flush();
    assert.equal(cold.getRootRunSnapshot("local", root.id)?.board.status, "draining", reason);
  }
});

for (const order of ["Swarm on before the reload", "Swarm on after the reload", "commander opens first"] as const) {
  test("a drained run resumes across a plugin reload, " + order, async t => {
    const f = await fixture(t);
    const { env, runtime, options, dispatch, state, paseo } = f;
    success(await dispatch(plan("pending")));
    await runtime.flush();
    await applySettings(f, toggled(env, false));
    const { runId } = state().board;
    await runtime.dispose();
    env.now += 5_000;
    Object.assign(paseo, { hosts: { list: async () => ({ self: { serverId: "local" } }) } });
    const cold = new SwarmRuntimeService(options);
    t.after(() => cold.dispose());
    const current = () => cold.getRootRunSnapshot("local", root.id);
    if (order === "Swarm on after the reload") {
      cold.observePaseo(paseo);
      await cold.flush();
      assert.equal(current()?.board.status, "draining");
      await applySettings(f, toggled(env, true), cold);
    } else {
      env.settings = { ...env.settings, ...toggled(env, true) };
      if (order === "commander opens first") {
        cold["observedPaseo"] = paseo;
        assert.partialDeepStrictEqual(await cold.loadRun("local", root.id), { board: { runId, status: "active" } });
      } else cold.observePaseo(paseo);
    }
    await cold.flush();
    assert.partialDeepStrictEqual(current(), { reconciled: true, board: { runId, status: "active" } });
    assert.deepEqual(statusChanges(current()!), ["draining", "active"]);
  });
}

test("reopening before the drain is published still leaves the run active", async t => {
  const f = await fixture(t);
  const { env, runtime, dispatch, state } = f;
  success(await dispatch(plan("pending")));
  await runtime.flush();
  const store = runtime["store"];
  const drain = store.markDraining.bind(store);
  let reopened: Promise<void> | undefined;
  t.mock.method(store, "markDraining", (...[server, id, shouldCommit]: Parameters<typeof drain>) => drain(server, id, async phase => {
    const allowed = await shouldCommit!(phase);
    // The write has passed its last check when the setting changes again.
    if (phase === "afterRename") reopened ??= Promise.resolve().then(() => applySettings(f, toggled(env, true)));
    return allowed;
  }));
  await applySettings(f, toggled(env, false));
  assert.ok(reopened);
  await reopened;
  assert.equal(state().board.status, "active");
  assert.deepEqual(statusChanges(state()), ["draining", "active"]);
});

for (const last of [true, false]) {
  test("rapid toggles across two runs settle on the last setting, enabled=" + last, async t => {
    const f = await fixture(t);
    const { env, rows, runtime, dispatch } = f;
    const other = { ...root, id: "other" };
    rows.push(other);
    success(await dispatch(plan("one")));
    success(await dispatch(plan("two"), other));
    await runtime.flush();
    const statuses = () => [root.id, other.id].map(id => runtime.getRootRunSnapshot("local", id)?.board.status);
    // Each pause lets the previous change get a little further before the next one overtakes it.
    for (const pauseMs of [0, 1, 2, 4, 8, 16, 32]) {
      const changes: Promise<void>[] = [];
      for (const enabled of [!last, last, !last, last]) {
        changes.push(applySettings(f, toggled(env, enabled)));
        if (pauseMs) await new Promise<void>(resolve => setTimeout(resolve, pauseMs));
      }
      await Promise.all(changes);
      await runtime.flush();
      assert.deepEqual(statuses(), Array(2).fill(last ? "active" : "draining"), "pause " + pauseMs);
    }
  });
}

test("one run that cannot be written neither delays the other nor waits for another settings change", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const { env, rows, runtime, dispatch, state } = f;
  const other = { ...root, id: "other" };
  rows.push(other);
  success(await dispatch(plan("one")));
  success(await dispatch(plan("two"), other));
  await runtime.flush();
  await applySettings(f, toggled(env, false));
  const store = runtime["store"];
  const save = store.saveState.bind(store);
  let failures = 0;
  t.mock.method(store, "saveState", async (...[base, patch]: Parameters<typeof save>) => {
    if (patch.context?.action === "resume_run" && base.rootCommanderId === root.id && ++failures <= 2) {
      return { ok: false, code: "WRITE_FAILED" };
    }
    return save(base, patch);
  });
  await applySettings(f, toggled(env, true));
  assert.equal(store.getState("local", other.id)?.board.status, "active");
  assert.equal(state().board.status, "draining");
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), env.now + 2_000);
  env.now += 2_000;
  t.mock.timers.tick(2_000);
  await runtime.flush();
  assert.equal(failures, 3);
  assert.equal(state().board.status, "active");
});

test("a run resumes for a sleeping commander, and an unreadable commander is asked for again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const { env, rows, runtime, dispatch, state, paseo } = f;
  success(await dispatch(plan("pending")));
  await runtime.flush();
  await applySettings(f, toggled(env, false));
  rows[0] = { ...root, status: "closed" };
  await runtime.onAgentEnded(paseo, { id: root.id });
  const ref = paseo.agents.ref.bind(paseo.agents);
  let offline = true;
  t.mock.method(paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (offline) Object.assign(handle, { refresh: async () => { throw new Error("offline"); } });
    return handle;
  });
  runtime["observedPaseo"] = paseo;
  await applySettings(f, toggled(env, true));
  assert.equal(state().board.status, "draining");
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), env.now + 2_000);
  offline = false;
  env.now += 2_000;
  t.mock.timers.tick(2_000);
  await runtime.flush();
  assert.equal(state().board.status, "active");
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), null);
});

test("queued settings changes and old close events cannot drain or release a reopened run", async t => {
  let openSeq = 1;
  const { env, runtime, state, dispatch, board, attach, paseo, options } = await fixture(t, 2, { getOpenSeq: () => openSeq });
  const worker = await attach(success(await dispatch(plan("a"))).dispatches[0], "worker");
  success(await board(claim("a"), worker));
  const enabled = env.settings;
  const disabled = { ...enabled, swarmMode: { ...enabled.swarmMode, enabled: false } };
  env.settings = disabled;
  const pending = runtime.onSettingsChanged(disabled, enabled);
  env.settings = enabled;
  await Promise.all([pending, runtime.onSettingsChanged(enabled, disabled)]);
  assert.equal(state().board.status, "active");
  const ended = runtime.onAgentEnded(paseo, { ...worker, openSeq });
  openSeq++;
  await ended;
  assert.equal(state().reservations[0].status, "bound");
  await runtime.dispose();
  const store = new SwarmStore(options);
  const cold = new SwarmRuntimeService({ ...options, store });
  t.after(() => cold.dispose());
  await store.ensureLoaded("local", root.id);
  success(await store.getOrCreateRun("local", "other", "generation"));
  const drain = store.markDraining.bind(store);
  t.mock.method(store, "markDraining", (server: string, id: string) => {
    if (id === root.id) throw new Error("unwritable");
    return drain(server, id);
  });
  const warn = t.mock.method(console, "warn", () => {});
  env.settings = disabled;
  await cold.onSettingsChanged(disabled, enabled);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(store.getState("local", "other")?.board.status, "draining");
});

test("disposal cancels a hanging background directory scan immediately and ignores its late result", async t => {
  const { runtime, paseo, directory } = await fixture(t);
  let stopped = false;
  t.mock.method(paseo.agents, "list", () => new Promise(() => {}));
  const pending = runtime.onAgentTurn(paseo, root).then(() => { stopped = true; });
  await runtime.dispose();
  assert.equal(runtime.signal.aborted, true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(stopped, true);
  await pending;
  assert.deepEqual(await readdir(directory), []);
});


test("out-of-order scans on concurrent retries recover only the winning receipt", async t => {
  const { dispatch, paseo, state } = await fixture(t, 1);
  const list = paseo.agents.list.bind(paseo.agents);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  t.mock.method(paseo.agents, "list", async () => {
    const snapshot = await list();
    if (++requests < 20) await gate;
    return snapshot;
  });
  const delayed = Array.from({ length: 19 }, () => dispatch(plan("race")));
  const winner = success(await dispatch(plan("race")));
  assert.equal(winner.dispatches.length, 1);
  release();
  for (const result of await Promise.all(delayed)) {
    assert.partialDeepStrictEqual(success(result), { replayed: true, dispatches: [], runId: winner.runId });
  }
  assert.equal(state().reservations.length, 1);
  assert.equal(state().board.revision, 1);
});

test("a Root moving during catalog resolution cannot authorize a plan against its former workspace", async t => {
  const { dispatch, rows, directory } = await fixture(t, 1, {
    catalogCache: { ensureFreshDetailed: async () => {
      rows[0] = { ...root, workspaceId: "moved" };
      return { providers: [], fresh: true };
    } },
  });
  denied(await dispatch(plan("moved")), "FORBIDDEN_ROLE");
  assert.deepEqual(await readdir(directory), []);
});


test("the first action after a cold expiry completes atomically without a draining snapshot", async t => {
  const { dispatch, runtime, options, env, paseo } = await fixture(t, 1);
  const planned = success(await dispatch(plan("unused")));
  await runtime.dispose();
  env.settings.swarmMode.expiresAt = env.now;
  const store = new SwarmStore(options);
  const cold = new SwarmRuntimeService({ ...options, store });
  t.after(() => cold.dispose());
  const statuses: string[] = [];
  store.subscribe(event => statuses.push(event.status));
  const complete = { action: "complete_run", expectedVersion: planned.revision, operationId: "closed" };
  success(await cold.executeBoardAction(paseo, root, complete));
  assert.deepEqual(statuses, ["completed"]);
  const summary = await cold.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(summary?.status, "completed");
  assert.notEqual(summary?.watchdog.bottleneckReason, "draining");
  const disk = await new SwarmStore(options).ensureLoaded("local", root.id);
  assert.deepEqual(disk?.reservations, []);
  assert.equal(disk?.board.operationReceipts.at(-1)?.operationId, "closed");
  assert.partialDeepStrictEqual(await cold.executeBoardAction(paseo, root, complete), { ok: true, replayed: true });
});

test("required Brief blocks first opens and SDK directory recovery of previously issued tickets", async t => {
  const { runtime, dispatch, attach, state, paseo, board } = await fixture(t);
  const [spec] = success(await dispatch(plan("preexisting"))).dispatches;
  const agent = await attach(spec, "worker");
  const current = state();
  success(await runtime["store"].saveState(current, { board: { ...current.board, briefMode: "required" } }));
  const request = { ...nativeOpen(spec, agent.id), metadata: agent.metadata };
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, request, openContext), { authorized: false });
  success(await board({ action: "read" }));
  assert.equal(state().reservations[0].status, "reserved");
  denied(await board(claim("preexisting"), agent), "FORBIDDEN_ROLE");
});

test("publishing a first binding does not invalidate concurrent SDK opens of different tickets", async t => {
  const { dispatch, runtime, paseo, state, attach, rows } = await fixture(t);
  const { dispatches } = success(await dispatch({
    operationId: "parallel", tasks: ["one", "two"].map(taskId => ({ ...task, taskId })),
  }));
  const first = await attach(dispatches[0], "first");
  rows.pop(); // The host may publish the two directory rows together.
  const second = await attach(dispatches[1], "second");
  rows.push(first);
  const opens = await Promise.all([first, second].map((agent, index) => runtime.authorizeOpenBefore(paseo,
    { ...nativeOpen(dispatches[index], agent.id), metadata: agent.metadata }, openContext)));
  assert.deepEqual(opens.map(result => result.authorized), [true, true]);
  assert.deepEqual(state().reservations.map(ticket => ticket.boundAgentId), ["first", "second"]);
});

test("labels cannot bind via a scan, and twenty competing first opens persist just one authorized ID", async t => {
  const { dispatch, runtime, paseo, rows, state, env, board, options } = await fixture(t, 1);
  const [spec] = success(await dispatch(plan("native"))).dispatches;
  assert.equal(Object.hasOwn(spec.createAgentParams, "metadata"), false);
  const create = { config: { provider: "codex", cwd: root.cwd }, metadata: {}, workspaceId: root.workspaceId };
  assert.equal(await runtime.authorizeCreateBefore(paseo, create), create);
  const requests = Array.from({ length: 20 }, (_, i) => nativeOpen(spec, "worker-dup-" + (i + 1)));
  const agents = requests.map(({ agentId, labels }) => ({
    ...root, id: agentId, parentAgentId: root.id, labels, metadata: {},
  }));
  const orphan = { ...agents[0], id: "orphan", parentAgentId: null };
  rows.push(orphan);
  denied(await dispatch(plan("orphan"), orphan), "FORBIDDEN_ROLE");
  denied(await board({ action: "read" }, orphan), "FORBIDDEN_ROLE");
  rows.pop();
  rows.push(...agents);
  await runtime.onAgentCreated(paseo, agents[0]);
  denied(await board(claim("native"), agents[0]), "FORBIDDEN_ROLE");
  assert.equal(state().reservations[0].status, "reserved");
  const save = t.mock.method(SwarmStore.prototype, "saveState");
  const results = await Promise.all(requests.map(request => runtime.authorizeOpenBefore(paseo, request, openContext)));
  assert.equal(results.filter(result => result.authorized).length, 1);
  assert.equal(results.filter(result => !result.authorized).length, 19);
  const index = results.findIndex(result => result.authorized);
  const winner = agents[index];
  assert.partialDeepStrictEqual(state().reservations[0], {
    status: "bound", boundAgentId: winner.id, consumedAtMs: env.now, consumedWorkspaceId: root.workspaceId,
  });
  assert.equal(state().reservations[0].createNonce, undefined);
  assert.equal(save.mock.callCount(), 1);
  await runtime.dispose();
  env.now = spec.expiresAtMs + 1;
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  for (const reason of ["resume", "refresh"] as const) {
    assert.ok((await cold.authorizeOpenBefore(paseo, { ...requests[index], reason }, openContext)).authorized);
  }
  assert.equal(save.mock.callCount(), 1);
  const loser = (index + 1) % agents.length;
  assert.deepEqual(await cold.authorizeOpenBefore(paseo, requests[loser], openContext), { authorized: false });
  denied(await cold.executeBoardAction(paseo, agents[loser], claim("native")), "FORBIDDEN_ROLE");
  success(await cold.executeBoardAction(paseo, winner, claim("native")));
  env.settings.swarmMode.enabled = false;
  assert.partialDeepStrictEqual(await cold.authorizeOpenBefore(paseo, requests[index], openContext),
    { authorized: true, status: "draining" });
  assert.deepEqual(await cold.authorizeOpenBefore(paseo, requests[loser], openContext), { authorized: false });
});

test("native first open rejects wrong scope, branch, marker, expiry and released attempts before authorizing", async t => {
  const { dispatch, runtime, env, branches, state, paseo, options } = await fixture(t);
  const [tree, expiring] = success(await dispatch({ operationId: "trees", tasks: [
    { ...task, taskId: "work", isolation: "worktree", branchName: "swarm/tree" }, { ...task, taskId: "other" },
  ] })).dispatches;
  const request = { ...nativeOpen(tree, "worker"), cwd: options.directory, workspaceId: "actual-tree" };
  const rejected = async (patch = {}) => {
    assert.deepEqual(await runtime.authorizeOpenBefore(paseo, { ...request, ...patch }, openContext), { authorized: false });
    assert.equal(state().reservations[0].status, "reserved");
    assert.equal(state().reservations[0].consumedAtMs, undefined);
  };
  await rejected();
  branches.set(request.workspaceId, "swarm/wrong");
  await rejected();
  branches.set(request.workspaceId, "swarm/tree");
  for (const patch of [
    { purpose: "history" }, { background: true }, { provider: "claude" }, { workspaceId: root.workspaceId },
    { parentAgentId: "other" }, { parentServerId: "remote" }, { metadata: { [SWARM_METADATA_KEYS.createNonce]: "fake" } },
    { metadata: { [SWARM_LABEL_KEYS.taskId]: "other" } },
  ]) await rejected(patch);
  for (const [key, value] of [
    [SWARM_GENERATION_LABEL, "99"], [SWARM_ROOT_LABEL, "other"], [SWARM_LABEL_KEYS.depth, "2"],
    [SWARM_LABEL_KEYS.runId, "old"], [SWARM_LABEL_KEYS.taskId, "other"], [SWARM_LABEL_KEYS.lead, "true"],
    [SWARM_LABEL_KEYS.dispatchId, "unknown"], [LABEL_KEYS.role, "qa"], [SWARM_METADATA_KEYS.createNonce, "fake"],
  ]) await rejected({ labels: { ...request.labels, [key]: value } });
  await runtime.dispose();
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const save = t.mock.method(SwarmStore.prototype, "saveState");
  assert.ok((await cold.authorizeOpenBefore(paseo, request, openContext)).authorized);
  assert.equal(save.mock.callCount(), 1);
  assert.partialDeepStrictEqual(cold.getRootRunSnapshot("local", root.id)?.reservations[0],
    { status: "bound", boundAgentId: "worker", consumedWorkspaceId: "actual-tree" });
  assert.deepEqual(await cold.authorizeOpenBefore(paseo, { ...request, workspaceId: "other" }, openContext), { authorized: false });
  await cold.onAgentEnded(paseo, { id: request.agentId });
  assert.deepEqual(await cold.authorizeOpenBefore(paseo, request, openContext), { authorized: false });
  env.now = expiring.expiresAtMs;
  assert.deepEqual(await cold.authorizeOpenBefore(paseo, nativeOpen(expiring, "late"), openContext), { authorized: false });
  assert.equal(cold.getRootRunSnapshot("local", root.id)?.reservations[1].boundAgentId, undefined);
});

test("SDK nonce is required on first open and resume, including recovery after an in-lease consumption", async t => {
  const { dispatch, runtime, paseo, env, state } = await fixture(t);
  const [sdk, unused] = success(await dispatch({ operationId: "sdk", tasks: [
    { ...task, taskId: "sdk" }, { ...task, taskId: "unused" },
  ] })).dispatches;
  env.now = sdk.expiresAtMs - 1;
  const metadata = { ...sdk.createAgentParams.labels };
  const created = await runtime.authorizeCreateBefore(paseo, {
    config: { provider: "codex", cwd: root.cwd }, workspaceId: root.workspaceId, metadata,
  });
  assert.ok(created.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  const request = { ...nativeOpen(sdk, "sdk-agent"), labels: {}, metadata: created.metadata };
  const missing = { ...request, metadata };
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, missing, openContext), { authorized: false });
  env.now = sdk.expiresAtMs;
  assert.ok((await runtime.authorizeOpenBefore(paseo, request, openContext)).authorized);
  assert.partialDeepStrictEqual(state().reservations[0], {
    boundAgentId: "sdk-agent", consumedAtMs: sdk.expiresAtMs - 1, updatedAtMs: env.now,
  });
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, { ...missing, reason: "resume" }, openContext), { authorized: false });
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, { ...request, agentId: "clone" }, openContext), { authorized: false });
  env.settings.swarmMode.enabled = false;
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, nativeOpen(unused, "off"), openContext), { authorized: false });
  assert.equal(state().board.status, "draining");
});

function sdkCreate(spec: SwarmDispatch, workspaceId: string = root.workspaceId, cwd: string = root.cwd) {
  return { config: { provider: "codex", cwd }, workspaceId, metadata: { ...spec.createAgentParams.labels } };
}

for (const elapsed of [92_700, 299_900]) {
  test("worktree dispatch still binds and exposes team_swarm_board after " + elapsed + " ms", async t => {
    const { runtime, env, state, paseo, branches, rows, directory } = await fixture(t, 1);
    const context = commanderContext(paseo);
    const planned = await createSwarmPlanTool(runtime).execute({
      operationId: "slow-worktree", tasks: [{ ...task, taskId: "tree", isolation: "worktree" }],
    }, context);
    const result = success(planned.structuredContent as SwarmPlanResult);
    const [spec] = result.dispatches;
    assert.equal(spec.kind, "worktree");
    const workspaceId = "slow-tree";
    branches.set(workspaceId, spec.createWorkspaceParams.branchName);
    env.now = start + elapsed;
    const summary = await runtime.getWorkspaceBoardSummary(paseo, root.id);
    assert.equal(summary?.authoritativeCapacity.totalReserved, 1);
    assert.equal(summary?.watchdog.nextDeadlineMs, start + 300_000);
    assert.deepEqual(summary?.watchdog.warnings, []);
    assert.equal(spec.expiresAtMs, start + 300_000);
    assert.equal(state().reservations[0].expiresAtMs, spec.expiresAtMs);

    const open = { ...nativeOpen(spec, "worker"), workspaceId, cwd: directory };
    if (elapsed === 92_700) {
      const created = await runtime.authorizeCreateBefore(paseo, sdkCreate(spec, workspaceId, directory));
      assert.ok(created.metadata?.[SWARM_METADATA_KEYS.createNonce]);
      open.metadata = created.metadata;
    }
    const agent = {
      ...context.agent, id: open.agentId, parentAgentId: root.id, workspaceId, cwd: directory, labels: open.labels, metadata: open.metadata,
    };
    rows.push(agent);
    assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
    assert.partialDeepStrictEqual(state().reservations[0], { status: "bound", boundAgentId: agent.id });
    const read = await createSwarmBoardTool(runtime).execute({ action: "read" }, { ...context, agent });
    assert.partialDeepStrictEqual(read.structuredContent, { ok: true, runId: result.runId, tasks: [{ taskId: "tree" }] });
  });
}

test("Watchdog expires untouched inherit and worktree tickets independently in the same batch", async t => {
  const { runtime, env, dispatch, state, paseo, branches } = await fixture(t, 2);
  const [local, tree] = success(await dispatch({ operationId: "mixed", tasks: [
    { ...task, taskId: "local", isolation: "inherit" }, { ...task, taskId: "tree", isolation: "worktree" },
  ] })).dispatches;
  assert.equal(local.expiresAtMs, start + 90_000);
  assert.equal(tree.kind, "worktree");
  branches.set("tree", tree.createWorkspaceParams.branchName);
  env.now = start + 90_000;
  const first = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(first?.authoritativeCapacity.totalReserved, 1);
  assert.equal(first?.watchdog.nextDeadlineMs, start + 300_000);
  assert.deepEqual(first?.watchdog.warnings.map(w => w.taskId), ["local"]);
  env.now = start + 300_000;
  const create = await runtime.authorizeCreateBefore(paseo, sdkCreate(tree, "tree"));
  assert.equal(create.metadata?.[SWARM_METADATA_KEYS.createNonce], undefined);
  const open = { ...nativeOpen(tree, "late"), workspaceId: "tree" };
  assert.equal((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized, false);
  const last = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(last?.authoritativeCapacity.totalReserved, 0);
  assert.ok(last?.watchdog.warnings.some(w => w.kind === "reservation_timeout" && w.dispatchId === tree.dispatchId));
  assert.partialDeepStrictEqual(state().reservations[1], { status: "expired", releaseReason: "timeout" });
});

test("worktree branch verification accepts a slow host lookup but stops at three seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, dispatch, paseo, directory } = await fixture(t, 1);
  const [tree] = success(await dispatch({
    operationId: "branch", tasks: [{ ...task, taskId: "tree", isolation: "worktree", branchName: "swarm/tree" }],
  })).dispatches;
  let delay = 3_000;
  t.mock.method(paseo.workspaces, "ref", (id: string) => ({
    refresh: async () => {
      await Promise.resolve();
      t.mock.timers.tick(delay);
      return { id, workspaceDirectory: directory, branch: "swarm/tree", workspaceKind: "worktree", parentWorkspaceId: root.workspaceId };
    },
  }));
  const open = { ...nativeOpen(tree, "worker"), workspaceId: "tree", cwd: directory };
  assert.equal((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized, false);
  delay = 2_999;
  assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
});

test("SDK recovery holds the last slot until the exclusive deadline and refuses a late open", async t => {
  const { dispatch, env, runtime, paseo, state } = await fixture(t, 1);
  const [spec] = success(await dispatch(plan("slow"))).dispatches;
  env.now = spec.expiresAtMs - 10;
  const created = await runtime.authorizeCreateBefore(paseo, sdkCreate(spec));
  assert.ok(created.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  const deadline = env.now + 15_000;
  env.now = deadline - 1;
  denied(await dispatch(plan("other")), "CAPACITY_EXCEEDED");
  const summary = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(summary?.authoritativeCapacity.totalReserved, 1);
  assert.equal(summary?.watchdog.nextDeadlineMs, deadline);
  assert.equal(state().reservations[0].status, "reserved");
  env.now = deadline;
  const open = { ...nativeOpen(spec, "late"), metadata: created.metadata };
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, open, openContext), { authorized: false });
  const expired = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(expired?.authoritativeCapacity.totalReserved, 0);
  assert.equal(expired?.watchdog.warnings[0].kind, "reservation_timeout");
  assert.equal(state().reservations[0].releaseReason, "timeout");
  const [fresh] = success(await dispatch({ ...plan("slow"), operationId: "again" })).dispatches;
  assert.notEqual(fresh.dispatchId, spec.dispatchId);
  assert.equal(state().board.tasks[0].attempt, 2);
  assert.equal(state().reservations[1].taskAttempt, 2);
});

test("a matching worktree branch without the exact parent workspace cannot consume or bind", async t => {
  const { dispatch, runtime, paseo, state, directory } = await fixture(t);
  const [spec] = success(await dispatch({ operationId: "tree", tasks: [
    { ...task, taskId: "tree", isolation: "worktree", branchName: "same-name" },
  ] })).dispatches;
  const request = { ...nativeOpen(spec, "worker"), workspaceId: "destination", cwd: directory };
  let parentWorkspaceId: string | null | undefined;
  t.mock.method(paseo.workspaces, "ref", (id: string) => ({
    refresh: async () => ({ id, workspaceDirectory: directory, branch: "same-name", workspaceKind: "worktree", parentWorkspaceId }),
  }));
  for (parentWorkspaceId of [undefined, null, "", "foreign"]) {
    const create = await runtime.authorizeCreateBefore(paseo, sdkCreate(spec, request.workspaceId, directory));
    assert.doesNotMatch(JSON.stringify(create), /paseo-team-manager\.swarm-/);
    assert.deepEqual(await runtime.authorizeOpenBefore(paseo, request, openContext), { authorized: false });
    assert.equal(state().reservations[0].consumedAtMs, undefined);
  }
  parentWorkspaceId = root.workspaceId;
  assert.ok((await runtime.authorizeOpenBefore(paseo, request, openContext)).authorized);
});

for (const bindFirst of [false, true]) {
  test("pending reassignment retires a " + (bindFirst ? "bound" : "reserved") + " ticket in one commit", async t => {
    const { dispatch, board, state, runtime, paseo } = await fixture(t, 1);
    const input = plan("retry");
    const [spec] = success(await dispatch(input)).dispatches;
    const open = nativeOpen(spec, "worker");
    if (bindFirst) assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
    const replay = success(await dispatch(input));
    assert.partialDeepStrictEqual(replay, { replayed: true, dispatches: [] });
    assert.equal(replay.existingReservations[0].dispatchId, spec.dispatchId);
    denied(await dispatch({ ...input, operationId: "too-soon" }), "UNMET_DEPENDENCY");
    const save = t.mock.method(SwarmStore.prototype, "saveState");
    const resolve = { action: "resolve", resolution: "reassign_task", taskId: "retry", expectedVersion: 1, operationId: "retry" };
    success(await board(resolve));
    assert.equal(save.mock.callCount(), 1);
    assert.partialDeepStrictEqual(state().reservations[0], { status: "released", releaseReason: "reassigned" });
    assert.partialDeepStrictEqual(state().board.tasks[0], { status: "pending", attempt: 2, ownerAgentId: null });
    const [replacement] = success(await dispatch({ ...input, operationId: "replacement" })).dispatches;
    assert.notEqual(replacement.dispatchId, spec.dispatchId);
    assert.equal(state().reservations[1].taskAttempt, 2);
    assert.partialDeepStrictEqual(success(await board(resolve)), { replayed: true });
    assert.equal(state().reservations[1].status, "reserved");
    assert.deepEqual(await runtime.authorizeOpenBefore(paseo, open, openContext), { authorized: false });
    assert.doesNotMatch(JSON.stringify(await runtime.authorizeCreateBefore(paseo, sdkCreate(spec))), /swarm-create-nonce/);
    assert.ok((await runtime.authorizeOpenBefore(paseo, nativeOpen(replacement, "new"), openContext)).authorized);
  });
}

test("nested Commander hooks follow local ancestors for creation, first open and resume", async t => {
  const { dispatch, runtime, paseo, state, rows } = await fixture(t);
  const nested = { ...root, parentAgentId: "outer", labels: { [LABEL_KEYS.kind]: "commander" } };
  rows[0] = nested;
  const context = { ...openContext, parent: nested, root: nested };
  const [spec] = success(await dispatch(plan("a"))).dispatches;
  const request = nativeOpen(spec, "worker");
  let mode = "cycle";
  const ref = paseo.agents.ref.bind(paseo.agents);
  t.mock.method(paseo.agents, "ref", (id: string) => {
    if (id === root.id || id === request.agentId) return ref(id);
    return { address: { serverId: "local" }, refresh: async () => {
      if (mode === "error") throw new Error("unavailable");
      if (mode === "missing") return { agent: null };
      const parentAgentId = mode === "cycle" ? root.id : mode === "member" ? request.agentId : id + "x";
      return { agent: { ...root, id, parentAgentId } };
    } };
  });
  for (mode of ["cycle", "error", "overflow"]) {
    const create = await runtime.authorizeCreateBefore(paseo, sdkCreate(spec));
    assert.doesNotMatch(JSON.stringify(create), /swarm-create-nonce/);
    assert.deepEqual(await runtime.authorizeOpenBefore(paseo, request, context), { authorized: false });
    assert.equal(state().reservations[0].consumedAtMs, undefined);
  }
  mode = "member";
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, request, context), { authorized: false });
  mode = "missing";
  const created = await runtime.authorizeCreateBefore(paseo, sdkCreate(spec));
  assert.ok(created.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  const authorized = { ...request, metadata: created.metadata };
  assert.ok((await runtime.authorizeOpenBefore(paseo, authorized, context)).authorized);
  mode = "cycle";
  assert.deepEqual(await runtime.authorizeOpenBefore(paseo, { ...authorized, reason: "resume" }, context), { authorized: false });
});

function barrier() {
  let signal!: () => void;
  const ready = new Promise<void>(resolve => { signal = resolve; });
  return { ready, signal };
}

for (const pause of ["before commit", "after commit"] as const) {
  test("resume queued while close is paused " + pause + " sees the original durable binding", async t => {
    let openSeq = 1;
    const { dispatch, runtime, options, paseo, state } = await fixture(t, 1, { getOpenSeq: () => openSeq });
    const [spec] = success(await dispatch(plan("bound"))).dispatches;
    const open = nativeOpen(spec, "worker");
    assert.ok((await runtime.authorizeOpenBefore(paseo, open, { ...openContext, openSeq })).authorized);
    const original = state().reservations;
    const store = runtime["store"];
    const save = store.saveState.bind(store);
    const paused = barrier();
    const proceed = barrier();
    t.mock.method(store, "saveState", async (...args: Parameters<typeof save>) => {
      const pending = pause === "after commit" ? await save(...args) : null;
      paused.signal();
      await proceed.ready;
      return pending ?? save(...args);
    }, { times: 1 });
    const close = runtime.onAgentEnded(paseo, { id: open.agentId, openSeq });
    await paused.ready;
    openSeq++;
    const resumed = runtime.authorizeOpenBefore(paseo, { ...open, reason: "resume" }, { ...openContext, openSeq });
    proceed.signal();
    await close;
    assert.ok((await resumed).authorized);
    assert.deepEqual(state().reservations, original);
    const disk = await new SwarmStore(options).ensureLoaded("local", root.id);
    assert.deepEqual(disk?.reservations, original);
  });
}

test("failed cold binding publishes nothing and repeats the directory scan before committing once", async t => {
  const { runtime, dispatch, options, paseo } = await fixture(t);
  const [spec] = success(await dispatch(plan("cold"))).dispatches;
  await runtime.dispose();
  const store = new SwarmStore(options);
  const cold = new SwarmRuntimeService({ ...options, store });
  t.after(() => cold.dispose());
  const prior = await store.ensureLoaded("local", root.id);
  assert.equal(prior?.reconciled, false);
  const events: string[] = [];
  store.subscribe(event => events.push(event.reason));
  const scan = t.mock.method(paseo.agents, "list");
  const save = t.mock.method(store, "saveState");
  save.mock.mockImplementationOnce(async () => ({ ok: false, code: "WRITE_FAILED" }));
  const request = nativeOpen(spec, "first");
  assert.deepEqual(await cold.authorizeOpenBefore(paseo, request, openContext), { authorized: false });
  assert.equal(store.getState("local", root.id), prior);
  assert.equal(prior?.reservations[0].status, "reserved");
  assert.equal(cold["lastCommittedScanSeq"].size, 0);
  assert.equal(cold["views"].size, 0);
  assert.deepEqual(events, []);
  assert.equal(scan.mock.callCount(), 1);
  assert.ok((await cold.authorizeOpenBefore(paseo, request, openContext)).authorized);
  assert.equal(scan.mock.callCount(), 2);
  assert.equal(save.mock.callCount(), 2);
  assert.equal(store.getState("local", root.id)?.reconciled, true);
  assert.equal(cold["lastCommittedScanSeq"].size, 1);
  assert.deepEqual(events, ["capacity"]);
  const disk = await new SwarmStore(options).ensureLoaded("local", root.id);
  assert.equal(disk?.reservations[0].boundAgentId, "first");
});

test("cancelling during the directory scan strips the SDK request and leaves the nonce available for retry", async t => {
  const { runtime, dispatch, state, paseo } = await fixture(t);
  const [spec] = success(await dispatch(plan("cancel"))).dispatches;
  const request = sdkCreate(spec);
  const controller = new AbortController();
  const startScan = barrier();
  const returnScan = barrier();
  const list = paseo.agents.list.bind(paseo.agents);
  t.mock.method(paseo.agents, "list", async () => {
    startScan.signal();
    await returnScan.ready;
    return list();
  }, { times: 1 });
  const pending = runtime.authorizeCreateBefore(paseo, request, controller.signal);
  await startScan.ready;
  controller.abort();
  assert.doesNotMatch(JSON.stringify(await pending), /paseo-team-manager\.swarm-/);
  returnScan.signal();
  assert.equal(state().reservations[0].consumedAtMs, undefined);
  const created = await runtime.authorizeCreateBefore(paseo, request);
  assert.ok(created.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  assert.equal(created.metadata[SWARM_METADATA_KEYS.createNonce], state().reservations[0].createNonce);
});

test("close advances the scan watermark so a scan that saw the worker cannot restore its wakeup", async t => {
  const { runtime, dispatch, rows, paseo, state } = await fixture(t, 1);
  const [spec] = success(await dispatch(plan("close"))).dispatches;
  const open = nativeOpen(spec, "worker");
  assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
  rows.push({ ...root, id: open.agentId, labels: open.labels, parentAgentId: root.id, nextTurnPending: true });
  const before = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(before?.authoritativeCapacity.totalPendingWakeup, 1);
  const stale = await scanSwarmHostAgents(paseo);
  rows.pop();
  const events = observeCapacity(runtime, open.agentId);
  await runtime.onAgentEnded(paseo, { id: open.agentId });
  assert.equal(state().reservations[0].status, "released");
  assert.ok(stale.ok);
  const watermark = runtime["lastCommittedScanSeq"].get(events.key)!;
  assert.ok(watermark > stale.scanSeq);
  assert.deepEqual(events.byRoot.map(event => event.watermark), [watermark]);
  assert.deepEqual(events.byWorkspace, events.byRoot);
  assert.equal(await runtime.getWorkspaceBoardSummary(paseo, root.id, { scanResult: stale }), null);
  assert.equal(runtime.getAllProtectedAgentIds().has(open.agentId), false);
  const after = await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(after?.authoritativeCapacity.totalAvailableSlots, 1);
});

test("disabling Swarm preserves a due drain retry when a slower Root finishes at the deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, dispatch, state, env } = await fixture(t);
  success(await dispatch(plan("fast")));
  await runtime.flush();
  const store = runtime["store"];
  const watchdog = runtime["watchdog"];
  success(await store.getOrCreateRun("local", "slow", "generation"));
  const clear = t.mock.method(watchdog, "clearAll");
  const drain = store.markDraining.bind(store);
  let attempts = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  t.mock.method(store, "markDraining", async (...args: Parameters<typeof drain>) => {
    if (args[1] === "slow") await gate;
    else if (++attempts <= 2) return { ok: false, code: "WRITE_FAILED" };
    return drain(...args);
  });
  const prev = env.settings;
  env.settings = { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } };
  const changed = runtime.onSettingsChanged(env.settings, prev);
  await new Promise<void>(resolve => setImmediate(resolve));
  await watchdog.flush();
  assert.equal(watchdog.getNextDeadlineMs(), env.now + 2_000);
  env.now += 2_000;
  release();
  await changed;
  assert.equal(store.getState("local", "slow")?.board.status, "draining");
  assert.equal(state().board.status, "active");
  assert.equal(clear.mock.callCount(), 0);
  assert.equal(watchdog.getNextDeadlineMs(), env.now);
  t.mock.timers.tick(2_000);
  await runtime.flush();
  assert.equal(attempts, 3);
  assert.equal(state().board.status, "draining");
  assert.equal(watchdog.getNextDeadlineMs(), null);
  await runtime.onSettingsChanged(env.settings, env.settings);
  assert.ok(clear.mock.callCount() > 0);
});

test("a transient expiry write failure automatically drains after the first backoff", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, env, dispatch, state, options } = await fixture(t, 1);
  env.settings.swarmMode.expiresAt = start + 10;
  success(await dispatch(plan("drain")));
  const drain = t.mock.method(runtime["store"], "markDraining");
  drain.mock.mockImplementationOnce(async () => ({ ok: false, code: "WRITE_FAILED" }));
  async function advance(ms: number) {
    env.now += ms;
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await runtime.flush();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  await advance(10);
  assert.equal(state().board.status, "active");
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), env.now + 2_000);
  await advance(1_999);
  assert.equal(drain.mock.callCount(), 1);
  await advance(1);
  assert.equal(drain.mock.callCount(), 2);
  assert.equal(state().board.status, "draining");
  assert.equal(runtime["watchdog"].getNextDeadlineMs(), null);
  const disk = await new SwarmStore(options).ensureLoaded("local", root.id);
  assert.equal(disk?.board.status, "draining");
});

test("empty Root close fences survive in-flight scans, reopening and reclaim of the write watermark", async t => {
  let openSeq = 1;
  const { runtime, rows, paseo, env, board } = await fixture(t, 5, { getOpenSeq: () => openSeq });
  rows.push({ ...root, id: "pending", parentAgentId: root.id, nextTurnPending: true });
  const scanResult = await scanSwarmHostAgents(paseo);
  const context = await resolveLiveSwarmContext(paseo, { actorAgentId: root.id, settings: env.settings, scanResult });
  assert.ok(context.ok);
  const startScan = barrier();
  const returnScan = barrier();
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    startScan.signal();
    await returnScan.ready;
    return verify(...args);
  }, { times: 1 });
  const stale = runtime.reconcileRoot(paseo, context);
  await startScan.ready;
  denied(await board({ action: "read" }), "ROOT_NOT_FOUND");
  assert.equal(runtime["lastCommittedScanSeq"].size, 0);
  await runtime.onAgentEnded(paseo, { id: root.id, openSeq });
  rows.pop();
  await runtime.pruneExpired();
  assert.equal(runtime["lastCommittedScanSeq"].size, 1);
  const watermark = runtime["lastCommittedScanSeq"].get(JSON.stringify(["local", root.id]))!;
  assert.ok(watermark > context.scanSeq);
  assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1, scanResult }), null);
  assert.equal(runtime["lastCommittedScanSeq"].get(JSON.stringify(["local", root.id])), watermark);
  returnScan.signal();
  denied(await stale, "FORBIDDEN_ROLE");
  assert.equal(runtime["lastCommittedScanSeq"].size, 0);
  openSeq++;
  await runtime.onAgentOpened(paseo, { id: root.id, openSeq });
  await runtime.pruneExpired();
  assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1, scanResult }), null);
  const fresh = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
  assert.equal(fresh?.summary, null);
  assert.equal(fresh?.authoritativeCapacity.totalPendingWakeup, 0);
  for (let index = 0; index < 25; index++) {
    const empty = { ...root, id: "empty-" + index };
    rows.push(empty);
    denied(await board({ action: "read" }, empty), "ROOT_NOT_FOUND");
  }
  const member = { ...root, id: "member", parentAgentId: root.id, labels: { [LABEL_KEYS.role]: "backend" } };
  rows.push(member);
  denied(await board({ action: "read" }, member), "ROOT_NOT_FOUND");
  assert.equal(runtime["inFlightScansByRoot"].size, 0);
  assert.equal(runtime["views"].size, 0);
  assert.equal(runtime["lastCommittedScanSeq"].size, 0);
  runtime["lastCommittedScanSeq"].set("orphan", 1);
  await runtime.pruneExpired();
  assert.equal(runtime["lastCommittedScanSeq"].size, 0);
});

test("an unrelated reopen preserves an explicit scan but a reopened pool member invalidates it", async t => {
  const { runtime, rows, paseo } = await fixture(t);
  const child = { ...root, id: "member", parentAgentId: root.id };
  rows.push(child);
  const scanResult = await scanSwarmHostAgents(paseo);
  const snapshot = () => runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1, scanResult });
  assert.ok(await snapshot());
  for (const id of ["unrelated", child.id]) {
    await runtime.onAgentEnded(paseo, { id, openSeq: 1 });
    await runtime.onAgentOpened(paseo, { id, openSeq: 2 });
    assert.equal(!!await snapshot(), id !== child.id);
  }
});

async function overflowCloseHistory({ runtime, paseo }: Awaited<ReturnType<typeof fixture>>, otherTrees = false) {
  for (let index = 0; index < 4097; index++) {
    const id = "unrelated-" + index;
    const agent = otherTrees ? { id, parentAgentId: "other-tree-" + index } : { id };
    await runtime.onAgentEnded(paseo, { ...agent, openSeq: 1 });
    await runtime.onAgentOpened(paseo, { ...agent, openSeq: 2 });
  }
}

async function reopenAfterScan(host: Awaited<ReturnType<typeof fixture>>) {
  const { env, runtime, rows, paseo } = host;
  const child = rows[1];
  env.ready = false;
  try {
    await runtime.onAgentEnded(paseo, child);
    rows[1] = { ...child, nextTurnPending: true };
    await runtime.onAgentOpened(paseo, rows[1]);
    await overflowCloseHistory(host, true);
  } finally {
    env.ready = true;
  }
  assert.equal(runtime["treeCloseSeqByOwner"].size, 4096);
  assert.ok(!runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", root.id])));
  assert.ok(!runtime["retiredCloseSeqByAgent"].has(JSON.stringify(["local", child.id])));
}

for (const missing of [undefined, Infinity]) {
  test("a non-finite child openSeq cannot prove a scan after both histories evict it: " + missing, async t => {
    const getOpenSeq = (id: string) => id === root.id ? 1 : id === "worker" ? missing : undefined;
    const host = await fixture(t, 1, { getOpenSeq });
    const { runtime, paseo, rows } = host;
    rows.push({ ...root, id: "worker", parentAgentId: root.id });
    const scanResult = await scanSwarmHostAgents(paseo, { getOpenSeq });
    assert.ok(scanResult.ok && scanResult.openSeqs?.has("worker"));
    assert.ok(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1, scanResult }));
    if (missing === undefined) {
      await reopenAfterScan(host);
    } else {
      // The same infinite value on both reads cannot establish continuity even for unrelated churn.
      host.env.ready = false;
      try {
        await overflowCloseHistory(host, true);
        rows[1] = { ...rows[1], nextTurnPending: true };
      } finally {
        host.env.ready = true;
      }
    }
    assert.ok(runtime["evictedCloseSeq"] > scanResult.scanSeq);
    assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1, scanResult }), null);
    const fresh = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
    assert.equal(fresh?.state, null);
    assert.partialDeepStrictEqual(fresh.authoritativeCapacity, { totalPendingWakeup: 1, totalAvailableSlots: 0 });
  });
}

for (const protocol of ["compact", "legacy"]) {
  for (const phase of ["preflight", "generation", "beforeRename"]) {
    test(protocol + " rescans missing openSeq after tree eviction during " + phase, async t => {
      const host = await fixture(t, 1, { getOpenSeq: id => id === root.id ? 1 : undefined });
      const { runtime, rows, dispatch, paseo, directory } = host;
      rows.push({ ...root, id: "worker", parentAgentId: root.id });
      const store = runtime["store"];
      const list = t.mock.method(paseo.agents, "list");
      if (phase === "preflight") {
        const preflight = runtime["preflight"].bind(runtime);
        runtime["preflight"] = async (...args) => {
          runtime["preflight"] = preflight;
          const checked = await preflight(...args);
          await reopenAfterScan(host);
          return checked;
        };
      } else if (phase === "generation") {
        const generation = store.nextRunGeneration.bind(store);
        t.mock.method(store, "nextRunGeneration", async (...args: Parameters<typeof generation>) => {
          const result = await generation(...args);
          await reopenAfterScan(host);
          return result;
        }, { times: 1 });
      } else {
        atSnapshotPhase(store, "beforeRename", () => reopenAfterScan(host));
      }
      const result = await dispatch({ ...plan("eviction"), ...(protocol === "compact" && { autoDispatch: false }) });
      denied(result, "CAPACITY_EXCEEDED");
      assert.partialDeepStrictEqual(result, { authoritativeCapacity: { totalPendingWakeup: 1, totalReserved: 0 } });
      assert.equal(list.mock.callCount(), 2);
      assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
      assert.deepEqual(await readdir(directory), []);
    });
  }
}

test("a failed live member check before rename refreshes the plan even with matching finite generations", async t => {
  const host = await fixture(t, 1, { getOpenSeq: id => id.startsWith("unrelated-") ? undefined : 1 });
  const { runtime, rows, paseo, env, dispatch, directory } = host;
  rows.push({ ...root, id: "worker", parentAgentId: root.id });
  const store = runtime["store"];
  atSnapshotPhase(store, "beforeRename", async () => {
    env.ready = false;
    try {
      await overflowCloseHistory(host, true);
      rows[1] = { ...root, id: "replacement", parentAgentId: root.id, nextTurnPending: true };
    } finally {
      env.ready = true;
    }
  });
  const list = t.mock.method(paseo.agents, "list");
  denied(await dispatch(plan("late-exit")), "CAPACITY_EXCEEDED");
  assert.equal(list.mock.callCount(), 2);
  assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
  assert.deepEqual(await readdir(directory), []);
});

for (const overflow of [false, true]) {
  test("a nested Commander close leaves the outer scan valid, overflow = " + overflow, async t => {
    const getOpenSeq = (id: string) => id.startsWith("unrelated-") ? undefined : 1;
    const host = await fixture(t, 1, { getOpenSeq });
    const { runtime, rows, paseo, env } = host;
    const nested = { ...root, id: "nested", parentAgentId: root.id, labels: { [LABEL_KEYS.kind]: "commander" } };
    rows.push(nested, { ...root, id: "worker", parentAgentId: root.id, nextTurnPending: true });
    const scanResult = await scanSwarmHostAgents(paseo, { getOpenSeq });
    const detail = (id: string) => runtime.getWorkspaceBoardSnapshot(paseo, id, { dashboardVersion: 1, scanResult });
    assert.ok(await detail(root.id));
    assert.ok(await detail(nested.id));
    await runtime.onAgentEnded(paseo, { ...nested, labels: { ...nested.labels, [SWARM_ROOT_LABEL]: root.id } });
    rows.splice(1, 1);
    if (overflow) {
      env.ready = false;
      try {
        await overflowCloseHistory(host);
      } finally {
        env.ready = true;
      }
    }
    const outer = await detail(root.id);
    assert.equal(outer?.state, null);
    assert.equal(outer.authoritativeCapacity.totalPendingWakeup, 1);
    assert.equal(await detail(nested.id), null);
    assert.ok(!runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", root.id])));
  });
}

test("archiving a pool child or conflicting Commander records its parent's close evidence", async t => {
  const { runtime, paseo } = await fixture(t);
  for (const id of ["ordinary", "conflict"]) {
    const parentAgentId = "parent-" + id;
    const labels = id === "conflict" ? { [LABEL_KEYS.kind]: "commander", [LABEL_KEYS.role]: "backend" } : undefined;
    await runtime.onAgentEnded(paseo, { id, parentAgentId, labels, archivedAt: new Date(start).toISOString() }, true);
    assert.ok(runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", parentAgentId])));
  }
});

for (const operation of ["detail", "plan", "explicit"]) {
  test("a delayed " + operation + " list cannot inherit a reopened child's generation across eviction", async t => {
    let generation = 1;
    const getOpenSeq = (id: string) => id === "child" ? generation : undefined;
    const host = await fixture(t, 1, { getOpenSeq });
    const { runtime, rows, paseo, env, directory, dispatch } = host;
    const child = { ...root, id: "child", parentAgentId: root.id };
    rows.push(child);
    const captured = barrier();
    const resume = barrier();
    const list = paseo.agents.list.bind(paseo.agents);
    const calls = t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
      const snapshot = await list(...args);
      captured.signal();
      await resume.ready;
      return snapshot;
    });
    const detail = () => runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
    const pending = operation === "detail" ? detail() : operation === "plan"
      ? dispatch(plan("delayed")) : scanSwarmHostAgents(paseo, { getOpenSeq });
    await captured.ready;
    env.ready = false;
    try {
      await runtime.onAgentEnded(paseo, { ...child, openSeq: generation });
      rows[1] = { ...child, nextTurnPending: true };
      await runtime.onAgentOpened(paseo, { ...child, openSeq: ++generation });
      await overflowCloseHistory(host);
      assert.ok(!runtime["retiredCloseSeqByAgent"].has(JSON.stringify(["local", child.id])));
    } finally {
      env.ready = true;
      resume.signal();
    }
    const result = await pending;
    assert.ok(result);
    if (operation === "explicit") {
      assert.ok("liveAgentsById" in result && result.ok);
      assert.equal(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1, scanResult: result }), null);
      assert.equal(result.openSeqs, undefined);
    } else {
      if (operation === "plan") assert.partialDeepStrictEqual(result, { ok: false, code: "CAPACITY_EXCEEDED" });
      assert.partialDeepStrictEqual(result, { authoritativeCapacity: { totalPendingWakeup: 1, totalAvailableSlots: 0 } });
      assert.equal(calls.mock.callCount(), 2);
    }
    assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
    assert.deepEqual(await readdir(directory), []);
  });
}

for (const source of ["no registry", "no generations", "partial generations", "complete generations"]) {
  test("explicit scan after close history overflow requires complete tree evidence: " + source, async t => {
    const generations = new Map([root.id, "child", "other-root", "stable", "stable-child"].map(id => [id, 1]));
    const getOpenSeq = (id: string) => generations.get(id);
    const host = await fixture(t, 1, source === "no registry" ? {} : { getOpenSeq });
    const { runtime, rows, paseo, env } = host;
    const child = { ...root, id: "child", parentAgentId: root.id };
    rows.push(child, { ...root, id: "other-root" }, { ...root, id: "stable" },
      { ...root, id: "stable-child", parentAgentId: "stable" });
    const scanResult = await scanSwarmHostAgents(paseo, source === "no generations" ? {} : { getOpenSeq });
    assert.ok(scanResult.ok);
    if (source === "partial generations") {
      assert.ok(scanResult.openSeqs instanceof Map);
      scanResult.openSeqs.delete("stable-child");
    }
    const detail = (id: string) => runtime.getWorkspaceBoardSnapshot(paseo, id, { dashboardVersion: 1, scanResult });
    assert.ok(await detail(root.id));
    assert.ok(await detail("other-root"));
    assert.ok(await detail("stable"));
    env.ready = false;
    try {
      for (const agent of [child, { id: "other-root" }]) {
        await runtime.onAgentEnded(paseo, agent);
        generations.set(agent.id, 2);
        await runtime.onAgentOpened(paseo, agent);
      }
      await overflowCloseHistory(host);
    } finally {
      env.ready = true;
    }
    assert.ok(runtime["evictedCloseSeq"] > scanResult.scanSeq);
    assert.equal(await detail(root.id), null);
    assert.equal(!!await detail("stable"), source === "complete generations");
    assert.equal(await detail("other-root"), null);
    assert.ok(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 }));
  });
}

test("an ID-only child close preserves the in-flight tree's evidence after unrelated history eviction", async t => {
  const host = await fixture(t, 1, { getOpenSeq: () => undefined });
  const { runtime, rows, paseo, env, dispatch, directory } = host;
  const child = { ...root, id: "child", parentAgentId: root.id };
  rows.push(child);
  const key = JSON.stringify(["local", root.id]);
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const checked = await preflight(...args);
    runtime["preflight"] = preflight;
    env.ready = false;
    try {
      await runtime.onAgentEnded(paseo, { id: child.id });
      rows[1] = { ...child, nextTurnPending: true };
      await runtime.onAgentOpened(paseo, { id: child.id });
      await overflowCloseHistory(host);
    } finally {
      env.ready = true;
    }
    assert.equal(runtime["treeCloseSeqByOwner"].size, 1);
    assert.ok(runtime["treeCloseSeqByOwner"].get(key)!.scanSeq > args[0].context.scanSeq);
    return checked;
  };
  denied(await dispatch(plan("still-occupied")), "CAPACITY_EXCEEDED");
  assert.deepEqual(await readdir(directory), []);
  assert.equal(runtime["inFlightScansByRoot"].size, 0);
  await runtime.pruneExpired(env.now + 86_400_001);
  assert.equal(runtime["treeCloseSeqByOwner"].size, 0);
});

test("a listed close during each page read bounds internal rescans, unrelated closes leave a clean read alone", async t => {
  const { paseo, runtime, rows, dispatch, directory } = await fixture(t, 1);
  rows.push({ ...root, id: "child", parentAgentId: root.id });
  let id = "unrelated";
  const list = paseo.agents.list.bind(paseo.agents);
  const calls = t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
    const snapshot = await list(...args);
    await runtime.onAgentEnded(paseo, { id });
    return snapshot;
  });
  assert.ok(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 }));
  assert.equal(calls.mock.callCount(), 1);
  id = "child";
  denied(await dispatch(plan("unstable")), "VERSION_CONFLICT");
  assert.equal(calls.mock.callCount(), 4);
  assert.deepEqual(await readdir(directory), []);
});

test("4097 unrelated reopens preserve scoped scans and plans but cannot hide a closed or reopened child", async t => {
  const generations = new Map([root.id, "current", "closed", "reopened", "root-closed", "root-reopened"].map(id => [id, 1]));
  const getOpenSeq = (id: string) => generations.get(id);
  const { runtime, rows, paseo, dispatch, env } = await fixture(t, 5, { getOpenSeq });
  rows.push({ ...root, id: "current", parentAgentId: root.id });
  for (const id of ["closed", "reopened"]) {
    rows.push({ ...root, id: "root-" + id }, { ...root, id, parentAgentId: "root-" + id });
  }
  const scanResult = await scanSwarmHostAgents(paseo, { getOpenSeq });
  const snapshot = (id: string) => runtime.getWorkspaceBoardSnapshot(paseo, id, { dashboardVersion: 1, scanResult });
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const launch = await preflight(...args);
    runtime["preflight"] = preflight;
    // Skip directory refreshes from unrelated open hooks during the simulated burst.
    env.ready = false;
    await runtime.onAgentEnded(paseo, { id: "closed" });
    rows.splice(rows.findIndex(row => row.id === "closed"), 1);
    await runtime.onAgentEnded(paseo, { id: "reopened", openSeq: 1 });
    generations.set("reopened", 2);
    await runtime.onAgentOpened(paseo, { id: "reopened", openSeq: 2 });
    for (let index = 0; index < 4097; index++) {
      await runtime.onAgentEnded(paseo, { id: "other-" + index, openSeq: 1 });
    }
    for (let index = 0; index < 4097; index++) {
      await runtime.onAgentOpened(paseo, { id: "other-" + index, openSeq: 2 });
    }
    env.ready = true;
    assert.ok(runtime["evictedCloseSeq"] > args[0].context.scanSeq);
    assert.ok(!runtime["closedAgents"].has(JSON.stringify(["local", "closed"])));
    assert.ok(!runtime["retiredCloseSeqByAgent"].has(JSON.stringify(["local", "reopened"])));
    assert.ok(await snapshot(root.id));
    assert.equal(await snapshot("root-reopened"), null);
    assert.equal(await snapshot("root-closed"), null);
    return launch;
  };
  assert.equal(success(await dispatch(plan("still-current"))).dispatches.length, 1);
});

test("4096 subsequent closes cannot discard a paused binding release or authorize an evicted empty Root", async t => {
  const { runtime, paseo, state, dispatch, rows } = await fixture(t);
  const [spec] = success(await dispatch(plan("bound"))).dispatches;
  const open = nativeOpen(spec, "waiting");
  assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
  const paused = barrier();
  const proceed = barrier();
  t.mock.method(runtime["permissions"], "cancel", async () => {
    paused.signal();
    await proceed.ready;
  }, { times: 1 });
  const closing = runtime.onAgentEnded(paseo, { id: open.agentId });
  await paused.ready;
  const empty = { ...root, id: "evicted" };
  rows.push(empty);
  try {
    await runtime.onAgentEnded(paseo, empty);
    for (let index = 0; index < 4096; index++) await runtime.onAgentEnded(paseo, { id: "other-" + index });
    assert.ok(runtime["closedAgents"].size <= 4096);
    assert.equal(runtime["closedAgents"].has(JSON.stringify(["local", empty.id])), false);
  } finally {
    proceed.signal();
    await closing;
  }
  assert.equal(state().reservations[0].status, "released");
  let refreshes = 0;
  const ref = paseo.agents.ref.bind(paseo.agents);
  t.mock.method(paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id !== empty.id) return handle;
    return Object.assign(handle, { refresh: async () => ({
      agent: ++refreshes === 1 ? empty : { ...empty, status: "closed" },
    }) });
  });
  denied(await dispatch(plan("late"), empty), "FORBIDDEN_ROLE");
  assert.ok(refreshes >= 2);
  assert.equal(runtime.getRootRunSnapshot("local", empty.id), null);
});

test("an empty Root board read overtaking preflight leaves the first plan eligible without rediscovery", async t => {
  const { dispatch, runtime, board, state, paseo } = await fixture(t);
  const preflight = runtime["preflight"].bind(runtime);
  const key = JSON.stringify(["local", root.id]);
  let scanSeq = 0;
  runtime["preflight"] = async (...args) => {
    const result = await preflight(...args);
    denied(await board({ action: "read" }), "ROOT_NOT_FOUND");
    assert.equal(runtime["lastCommittedScanSeq"].get(key), undefined);
    scanSeq = args[0].context.scanSeq;
    return result;
  };
  const list = t.mock.method(paseo.agents, "list");
  const prepare = t.mock.fn(runtime["prepare"].bind(runtime));
  runtime["prepare"] = prepare;
  success(await dispatch(plan("start")));
  assert.equal(list.mock.callCount(), 2);
  assert.equal(prepare.mock.callCount(), 2);
  assert.equal(runtime["views"].get(key)!.scanSeq, scanSeq);
  assert.equal(state().reservations.length, 1);
});

test("active read/events scans publish newer views without fencing the pending plan", async t => {
  const { dispatch, runtime, board, paseo } = await fixture(t);
  success(await dispatch(plan("first")));
  const key = JSON.stringify(["local", root.id]);
  const start = runtime["lastCommittedScanSeq"].get(key);
  const preflight = runtime["preflight"].bind(runtime);
  let latest = runtime["views"].get(key)!;
  runtime["preflight"] = async (...args) => {
    const launch = await preflight(...args);
    success(await board({ action: "read" }));
    success(await board({ action: "events" }));
    latest = runtime["views"].get(key)!;
    assert.ok(latest.scanSeq > args[0].context.scanSeq);
    assert.equal(runtime["lastCommittedScanSeq"].get(key), start);
    return launch;
  };
  const list = t.mock.method(paseo.agents, "list");
  success(await dispatch(plan("second")));
  assert.equal(list.mock.callCount(), 3);
  assert.equal(runtime["views"].get(key), latest);
});

for (const occupied of [false, true]) {
  test("4097 " + (occupied ? "occupied" : "vacant") + " empty Roots preserve in-flight and late first-plan capacity", async t => {
    const { runtime, rows, paseo, dispatch, directory } = await fixture(t, 1);
    const roots = ["active-compact", "active-legacy", "late-compact", "late-legacy"].map(id => ({ ...root, id }));
    rows.splice(0, rows.length, ...roots);
    const scanResult = await scanSwarmHostAgents(paseo);
    assert.ok(scanResult.ok);
    const waiting = barrier();
    const resume = barrier();
    const preflight = runtime["preflight"].bind(runtime);
    const attempts = new Map<string, number>();
    runtime["preflight"] = async (...args) => {
      const launch = await preflight(...args);
      const id = args[0].context.rootCommanderId;
      attempts.set(id, (attempts.get(id) ?? 0) + 1);
      if (attempts.size === 2) waiting.signal();
      if (id.startsWith("active-")) await resume.ready;
      return launch;
    };
    const startPlan = (agent: Row) =>
      dispatch({ ...plan("initial"), ...(agent.id.endsWith("compact") && { autoDispatch: false }) }, agent);
    const active = roots.slice(0, 2).map(startPlan);
    await waiting.ready;
    const detail = (id: string) => runtime.getWorkspaceBoardSnapshot(paseo, id, { dashboardVersion: 1 });
    const pending = (agent: Row) => ({ ...root, id: agent.id + "-queued", parentAgentId: agent.id, nextTurnPending: true });
    rows.push(...roots.map(pending));
    for (const agent of roots) {
      const snapshot = await detail(agent.id);
      assert.equal(snapshot?.state, null);
      assert.partialDeepStrictEqual(snapshot.authoritativeCapacity, { totalPendingWakeup: 1, totalAvailableSlots: 0 });
    }
    const original = rows.splice(0);
    try {
      for (let index = 0; index < 4097; index++) {
        const other = { ...root, id: "poll-" + index };
        rows[0] = other;
        if (occupied) rows[1] = pending(other);
        const snapshot = await detail(other.id);
        assert.equal(snapshot?.state, null);
        assert.equal(snapshot.authoritativeCapacity.totalPendingWakeup, occupied ? 1 : 0);
      }
    } finally {
      rows.splice(0, rows.length, ...original);
      resume.signal();
    }
    const discover = runtime["discover"].bind(runtime);
    const late = new Set(roots.slice(2).map(agent => agent.id));
    runtime["discover"] = (api, caller, options) =>
      discover(api, caller, late.delete(caller.id) ? { ...options, scanResult } : options);
    const results = await Promise.all([...active, ...roots.slice(2).map(startPlan)]);
    for (const [index, agent] of roots.entries()) {
      denied(results[index], "CAPACITY_EXCEEDED");
      assert.partialDeepStrictEqual(results[index], { authoritativeCapacity: { totalPendingWakeup: 1, totalAvailableSlots: 0 } });
      assert.equal(attempts.get(agent.id), index >= 2 ? 2 : 1);
      assert.equal(runtime.getRootRunSnapshot("local", agent.id), null);
    }
    assert.equal(runtime["emptyRootViews"].size, 4096);
    assert.equal(runtime["lastCommittedScanSeq"].size, 0);
    assert.deepEqual(await readdir(directory), []);
    rows.splice(roots.length);
    await detail(roots[0].id);
    assert.equal(runtime["emptyRootViews"].get(JSON.stringify(["local", roots[0].id]))?.view, null);
  });
}

for (const protocol of ["compact", "legacy"]) {
  for (const queued of [false, true]) {
    test(protocol + " first lifecycle publishes the issuance capacity after V1 sets pending wakeup to " + queued, async t => {
      const { runtime, rows, paseo, dispatch } = await fixture(t, 2);
      const events: SwarmUpdatesEvent[] = [];
      runtime.subscribeUpdates({ serverId: "local", rootCommanderId: root.id, workspaceId: root.workspaceId },
        event => events.push(event));
      const worker = { ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true };
      if (!queued) rows.push(worker);
      const preflight = runtime["preflight"].bind(runtime);
      runtime["preflight"] = async (...args) => {
        const launch = await preflight(...args);
        assert.equal(args[0].view.pendingWakeupAgentIds.has(worker.id), !queued);
        if (queued) rows.push(worker);
        else rows.pop();
        const detail = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
        assert.equal(detail?.state, null);
        assert.equal(detail.authoritativeCapacity.totalPendingWakeup, Number(queued));
        return launch;
      };
      const result = success(await dispatch({ ...plan("first"), ...(protocol === "compact" && { autoDispatch: false }) }));
      assert.equal(result.dispatches.length, 1);
      const capacity = { totalReserved: 1, totalAvailableSlots: queued ? 0 : 1 };
      assert.partialDeepStrictEqual(result.authoritativeCapacity, capacity);
      const published = events.filter(event => event.reason === "lifecycle");
      assert.equal(published.length, 1);
      assert.partialDeepStrictEqual(published[0], {
        runId: result.runId, generation: result.generation, revision: result.revision, ...capacity,
      });
    });
  }

  for (const delayed of [false, true]) {
    test("the latest zero occupancy frees the first " + protocol + " slot, older detail delayed = " + delayed, async t => {
      const { runtime, dispatch, rows, paseo, state } = await fixture(t, 1);
      const key = JSON.stringify(["local", root.id]);
      rows.push({ ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true });
      const detail = () => runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
      const preflight = runtime["preflight"].bind(runtime);
      let latestSeq = 0;
      const checks = t.mock.fn(async (...args: Parameters<typeof preflight>) => {
        const launch = await preflight(...args);
        assert.ok(args[0].view.pendingWakeupAgentIds.has("queued"));
        const captured = barrier();
        const resume = barrier();
        const verify = runtime.verifyWorkspaceCommander.bind(runtime);
        t.mock.method(runtime, "verifyWorkspaceCommander", async (...params: Parameters<typeof verify>) => {
          captured.signal();
          if (delayed) await resume.ready;
          return verify(...params);
        }, { times: 1 });
        const older = detail();
        await captured.ready;
        if (!delayed) await older;
        rows.pop();
        const latest = await detail().finally(resume.signal);
        assert.equal(latest?.state, null);
        assert.partialDeepStrictEqual(latest.authoritativeCapacity, { totalPendingWakeup: 0, totalAvailableSlots: 1 });
        latestSeq = runtime["emptyRootViews"].get(key)?.scanSeq ?? 0;
        const late = await older;
        assert.equal(late?.state, null);
        assert.equal(late.authoritativeCapacity.totalPendingWakeup, 1);
        assert.equal(runtime["lastCommittedScanSeq"].size, 0);
        return launch;
      });
      runtime["preflight"] = checks;
      const result = success(await dispatch({ ...plan("cleared"), ...(protocol === "compact" && { autoDispatch: false }) }));
      assert.equal(checks.mock.callCount(), 1);
      assert.equal(result.dispatches.length, 1);
      assert.equal(state().reservations.length, 1);
      assert.partialDeepStrictEqual(result.authoritativeCapacity, { totalPendingWakeup: 0, totalReserved: 1 });
      assert.equal(runtime["emptyRootViews"].has(key), false);
      const view = runtime["views"].get(key)!;
      assert.ok(latestSeq > 0);
      assert.equal(view.scanSeq, latestSeq);
      assert.deepEqual(view.agents, []);
      assert.equal(view.pendingWakeupAgentIds.size, 0);
      assert.equal(view.context.agentsById.has("queued"), false);
    });
  }

  test("empty V1 occupancy fences the first " + protocol + " reservation without advancing the write watermark", async t => {
    const { runtime, dispatch, rows, paseo, directory } = await fixture(t, 1);
    const preflight = runtime["preflight"].bind(runtime);
    const checks = t.mock.fn(async (...args: Parameters<typeof preflight>) => {
      const launch = await preflight(...args);
      rows.push({ ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true });
      const detail = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
      assert.equal(detail?.state, null);
      assert.partialDeepStrictEqual(detail.authoritativeCapacity, {
        totalPendingWakeup: 1, totalReserved: 0, totalAvailableSlots: 0,
      });
      assert.equal(runtime["lastCommittedScanSeq"].size, 0);
      assert.equal(runtime["views"].size, 0);
      return launch;
    });
    runtime["preflight"] = checks;
    const result = await dispatch({ ...plan("initial"), ...(protocol === "compact" && { autoDispatch: false }) });
    denied(result, "CAPACITY_EXCEEDED");
    assert.partialDeepStrictEqual(result, { authoritativeCapacity: { totalPendingWakeup: 1, totalAvailableSlots: 0 } });
    assert.equal(checks.mock.callCount(), 1);
    assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
    assert.deepEqual(await readdir(directory), []);
    runtime["preflight"] = preflight;
    rows.pop();
    success(await dispatch(plan("released")));
    assert.equal(runtime["emptyRootViews"].size, 0);
  });

  for (const when of ["before", "after"]) {
    test(protocol + " ticket expiring " + when + " the first rename cannot be delivered or retain capacity", async t => {
      const { runtime, dispatch, directory, env, state } = await fixture(t, 1);
      const store = runtime["store"];
      const write = store["writeSnapshot"].bind(store);
      store["writeSnapshot"] = async (...args) => {
        store["writeSnapshot"] = write;
        const deadline = JSON.parse(args[1]).reservations[0].expiresAtMs;
        if (when === "before") env.now = deadline + 1;
        const committed = await write(...args);
        if (when === "after") env.now = deadline + 1;
        return committed;
      };
      const input = { ...plan("initial"), ...(protocol === "compact" && { autoDispatch: false }) };
      const result = await dispatch(input);
      if (when === "before") {
        denied(result, "RESERVATION_UNAVAILABLE");
        assert.equal(state(), null);
        assert.deepEqual(await readdir(directory), []);
        return;
      }
      const delivered = success(result);
      assert.deepEqual(delivered.dispatches, []);
      assert.partialDeepStrictEqual(delivered.authoritativeCapacity, { totalReserved: 0, totalAvailableSlots: 1 });
      if (protocol === "compact") {
        assert.partialDeepStrictEqual(delivered.results, [{ state: "failed", errorCode: "RESERVATION_UNAVAILABLE" }]);
        assert.partialDeepStrictEqual(state().dispatchJobs, [{ phase: "failed", errorCode: "RESERVATION_UNAVAILABLE" }]);
      }
      assert.equal(delivered.eventSeq, state().journal?.seq);
      assert.equal(state().reservations[0].status, "expired");
      const disk = JSON.parse(await readFile(join(directory, (await readdir(directory))[0]), "utf8"));
      assert.deepEqual(disk.reservations, state().reservations);
      assert.partialDeepStrictEqual(success(await dispatch(input)), {
        replayed: true, dispatches: [], existingReservations: [{ status: "expired" }],
      });
    });
  }
}

for (const action of ["newRun", "resetCorrupted", "reset_corrupted"]) {
  test(action + " publishes the capacity of the replacement run at its own revision", async t => {
    const { runtime, rows, directory, dispatch, board, paseo, state } = await fixture(t, 2);
    if (action === "newRun") {
      success(await runtime["store"].getOrCreateRun("local", root.id, "initial"));
    } else {
      await writeFile(join(directory, fileName("local", root.id)), "{broken");
      denied(await dispatch(plan("blocked")), "SNAPSHOT_CORRUPTED");
    }
    const previous = state().board.runId;
    const events: SwarmUpdatesEvent[] = [];
    runtime.subscribeUpdates({ rootCommanderId: root.id, workspaceId: root.workspaceId }, event => events.push(event));
    const worker = { ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true };
    if (action === "reset_corrupted") {
      rows.push(worker);
      success(await board({ action, operationId: "restore", expectedVersion: 0 }));
    } else {
      const preflight = runtime["preflight"].bind(runtime);
      runtime["preflight"] = async (...args) => {
        const launch = await preflight(...args);
        rows.push(worker);
        const latest = await runtime.getWorkspaceBoardSummary(paseo, root.id);
        assert.ok(latest);
        return launch;
      };
      const receipt = success(await dispatch({ ...plan("issued"), [action]: true }));
      assert.equal(receipt.dispatches.length, 1);
      assert.partialDeepStrictEqual(receipt.authoritativeCapacity, { totalReserved: 1, totalAvailableSlots: 0 });
    }
    const { runId, generation, revision } = state().board;
    assert.notEqual(runId, previous);
    const reason = action === "newRun" ? "lifecycle" : "reset";
    const published = events.filter(event => event.reason === reason);
    assert.equal(published.length, 1);
    const reserved = action === "reset_corrupted" ? 0 : 1;
    assert.partialDeepStrictEqual(published[0], {
      runId, generation, revision, totalAvailableSlots: 1 - reserved, totalReserved: reserved,
    });
  });
}

for (const action of ["newRun", "resetCorrupted"]) {
  test(action + " rollback after rename preserves the latest published view and discards the pending plan", async t => {
    const { runtime, rows, directory, dispatch, paseo, state } = await fixture(t, 2);
    const store = runtime["store"];
    const path = join(directory, fileName("local", root.id));
    if (action === "newRun") success(await store.getOrCreateRun("local", root.id, "initial"));
    else {
      await writeFile(path, "{broken");
      denied(await dispatch(plan("blocked")), "SNAPSHOT_CORRUPTED");
    }
    const key = JSON.stringify(["local", root.id]);
    const events: SwarmUpdatesEvent[] = [];
    runtime.subscribeUpdates({ rootCommanderId: root.id }, event => events.push(event));
    const preflight = runtime["preflight"].bind(runtime);
    let latest = runtime["views"].get(key);
    runtime["preflight"] = async (...args) => {
      const launch = await preflight(...args);
      rows.push({ ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true });
      assert.ok(await runtime.getWorkspaceBoardSummary(paseo, root.id));
      latest = runtime["views"].get(key);
      return launch;
    };
    const previous = state();
    const controller = new AbortController();
    let hadPendingView = false;
    atSnapshotPhase(store, "afterRename", () => {
      hadPendingView = runtime["pendingPlanViews"].has(key);
      controller.abort();
    });
    denied(await runtime.planDispatch(paseo, root, { ...plan("replacement"), [action]: true }, controller.signal), "ABORTED");
    assert.equal(hadPendingView, true);
    assert.equal(runtime["pendingPlanViews"].size, 0);
    assert.ok(latest?.pendingWakeupAgentIds.has("queued"));
    assert.equal(runtime["views"].get(key), latest);
    assert.equal(state().board.runId, previous.board.runId);
    assert.equal(events.some(event => event.reason === "reset" || event.reason === "lifecycle"), false);
    if (previous.corrupted) assert.deepEqual(await readdir(directory), [fileName("local", root.id) + ".corrupt"]);
    else assert.equal(JSON.parse(await readFile(path, "utf8")).board.runId, previous.board.runId);
  });
}

test("failed first publication discards the pending plan view before a clean retry", async t => {
  const { runtime, rows, dispatch, paseo, directory } = await fixture(t, 2);
  const events: SwarmUpdatesEvent[] = [];
  runtime.subscribeUpdates({ rootCommanderId: root.id }, event => events.push(event));
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    runtime["preflight"] = preflight;
    const launch = await preflight(...args);
    rows.push({ ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true });
    assert.ok(await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 }));
    return launch;
  };
  const store = runtime["store"];
  const write = store["writeSnapshot"].bind(store);
  store["writeSnapshot"] = async () => {
    store["writeSnapshot"] = write;
    throw new Error("snapshot write failed");
  };
  const input = plan("retry");
  denied(await dispatch(input), "WRITE_FAILED");
  assert.equal(events.length, 0);
  assert.equal(runtime["views"].size, 0);
  assert.equal(runtime["pendingPlanViews"].size, 0);
  assert.deepEqual(await readdir(directory), []);
  rows.pop();
  const result = success(await dispatch(input));
  assert.partialDeepStrictEqual(result.authoritativeCapacity, { totalAvailableSlots: 1, totalReserved: 1 });
  assert.partialDeepStrictEqual(events.find(event => event.reason === "lifecycle"), {
    runId: result.runId, revision: result.revision, totalAvailableSlots: 1, totalReserved: 1,
  });
  assert.equal(runtime["pendingPlanViews"].size, 0);
});

test("a first plan carries the newer empty V1 occupancy into its receipt and published view", async t => {
  const { runtime, dispatch, rows, paseo } = await fixture(t, 2);
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const launch = await preflight(...args);
    rows.push({ ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true });
    await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
    return launch;
  };
  const result = success(await dispatch(plan("first")));
  assert.partialDeepStrictEqual(result.authoritativeCapacity, { totalPendingWakeup: 1, totalReserved: 1, totalAvailableSlots: 0 });
  assert.equal(runtime["emptyRootViews"].size, 0);
  assert.ok(runtime["views"].get(JSON.stringify(["local", root.id]))?.pendingWakeupAgentIds.has("queued"));
});

test("a newer V1 wakeup consumes the last slot of an older plan without a scan retry", async t => {
  const { runtime, dispatch, rows, state, paseo } = await fixture(t, 2);
  success(await dispatch(plan("first")));
  const preflight = runtime["preflight"].bind(runtime);
  const key = JSON.stringify(["local", root.id]);
  const fence = runtime["lastCommittedScanSeq"].get(key);
  const checks = t.mock.fn(async (...args: Parameters<typeof preflight>) => {
    const launch = await preflight(...args);
    rows.push({ ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true });
    const detail = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
    assert.partialDeepStrictEqual(detail?.summary?.authoritativeCapacity, {
      totalPendingWakeup: 1, totalReserved: 1, totalAvailableSlots: 0,
    });
    assert.equal(runtime["lastCommittedScanSeq"].get(key), fence);
    return launch;
  });
  runtime["preflight"] = checks;
  const result = await dispatch(plan("second"));
  denied(result, "CAPACITY_EXCEEDED");
  assert.partialDeepStrictEqual(result, { authoritativeCapacity: { totalPendingWakeup: 1, totalAvailableSlots: 0 } });
  assert.equal(checks.mock.callCount(), 1);
  assert.equal(state().reservations.length, 1);
});

test("a later first publication during the empty V1 lookup refreshes the directory and returns the new run", async t => {
  const { runtime, paseo, dispatch, rows } = await fixture(t);
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    success(await dispatch(plan("published")));
    rows.push({ ...root, id: "queued", parentAgentId: root.id, nextTurnPending: true });
    return verify(...args);
  }, { times: 1 });
  const list = t.mock.method(paseo.agents, "list");
  const result = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1, workspaceId: root.workspaceId });
  assert.ok(result?.state);
  assert.equal(result.summary.tasks[0].taskId, "published");
  assert.equal(result.summary.authoritativeCapacity.totalPendingWakeup, 1);
  assert.equal(list.mock.callCount(), 3);
});

test("an empty V1 probe sees the earlier plan that committed during its catalog lookup", async t => {
  const { runtime, paseo, dispatch } = await fixture(t);
  const started = barrier();
  const resume = barrier();
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const result = await preflight(...args);
    started.signal();
    await resume.ready;
    return result;
  };
  const pending = dispatch(plan("published"));
  await started.ready;
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    resume.signal();
    await pending;
    return verify(...args);
  }, { times: 1 });
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, { dashboardVersion: 1 });
  assert.ok(snapshot?.state);
  assert.equal(snapshot.dashboard.runId, success(await pending).runId);
  assert.equal(snapshot.summary.tasks[0].taskId, "published");
});

test("a real post between preflight and the Root lock reacquires claims and repeats preflight", async t => {
  const { runtime, paseo, dispatch, state } = await fixture(t);
  success(await dispatch(plan("first")));
  const preflight = t.mock.fn(runtime["preflight"].bind(runtime));
  runtime["preflight"] = preflight;
  const lock = runtime["store"].withRootLock.bind(runtime["store"]);
  t.mock.method(runtime["store"], "withRootLock", async (...args: Parameters<typeof lock>) => {
    success(await runtime.executeBoardAction(paseo, root, {
      action: "post", operationId: "winner", messageKind: "finding", body: "Ready", expectedVersion: 1,
    }));
    return lock(...args);
  }, { times: 1 });
  const list = t.mock.method(paseo.agents, "list");
  const result = success(await dispatch({ operationId: "write", tasks: [{ ...task, taskId: "edit", writePaths: ["a.ts"] }] }));
  assert.equal(preflight.mock.callCount(), 2);
  assert.equal(list.mock.callCount(), 3);
  assert.equal(result.replayed, false);
  assert.equal(state().reservations.length, 2);
});

for (const race of ["visible", "sibling", "exited"] as const) {
  test("drop_task compares the original scan only with its target attempt: " + race, async t => {
    const { runtime, paseo, rows, board, dispatch, state } = await fixture(t);
    const [target, sibling] = success(await dispatch({ operationId: "batch", tasks: [
      { ...task, taskId: "target" }, { ...task, taskId: "sibling" },
    ] })).dispatches;
    const bind = async (spec: SwarmDispatch) => {
      const request = nativeOpen(spec, spec.taskId);
      assert.ok((await runtime.authorizeOpenBefore(paseo, request, openContext)).authorized);
      return { ...root, id: request.agentId, labels: request.labels, parentAgentId: root.id };
    };
    if (race === "sibling") await bind(target); // Initial registration grace, absent from both scans.
    const list = paseo.agents.list.bind(paseo.agents);
    t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
      const row = await bind(race === "sibling" ? sibling : target);
      if (race === "exited") await runtime.onAgentEnded(paseo, row);
      else rows.push(row);
      return list(...args);
    }, { times: 1 });
    const drop = { action: "resolve", resolution: "drop_task", taskId: "target", expectedVersion: 1, operationId: "drop" };
    denied(await board(drop), race === "sibling" ? "INVALID_TRANSITION" : "VERSION_CONFLICT");
    assert.equal(state().board.tasks[0].status, "pending");
    assert.equal(state().reservations[0].status, race === "exited" ? "released" : "bound");
    if (race === "exited") success(await board(drop));
    else denied(await board(drop), "INVALID_TRANSITION");
  });
}

test("drop_task rescans after a sibling binds and settles only the unbound target", async t => {
  const { runtime, paseo, rows, board, dispatch, state } = await fixture(t);
  const [spec] = success(await dispatch({ operationId: "both", tasks: [
    { ...task, taskId: "sibling" }, { ...task, taskId: "unbound" },
  ] })).dispatches;
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    const open = nativeOpen(spec, "worker");
    assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
    rows.push({ ...root, id: open.agentId, labels: open.labels, parentAgentId: root.id });
    return verify(...args);
  }, { times: 1 });
  const list = t.mock.method(paseo.agents, "list");
  const result = success(await board({
    action: "resolve", resolution: "drop_task", taskId: "unbound", expectedVersion: 1, operationId: "drop",
  }));
  assert.equal(list.mock.callCount(), 2);
  assert.partialDeepStrictEqual(result, { dropped: true, taskId: "unbound" });
  assert.deepEqual(state().reservations.map(ticket => ticket.status), ["bound", "released"]);
});

test("a close during plan preflight releases the slot and fresh discovery cannot revive the pending wakeup", async t => {
  const { runtime, dispatch, rows, paseo, state } = await fixture(t, 1);
  const [spec] = success(await dispatch(plan("old"))).dispatches;
  const open = nativeOpen(spec, "worker");
  assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
  rows.push({ ...root, id: open.agentId, labels: open.labels, parentAgentId: root.id, nextTurnPending: true });
  assert.equal((await runtime.getWorkspaceBoardSummary(paseo, root.id))?.authoritativeCapacity.totalPendingWakeup, 1);
  const key = JSON.stringify(["local", root.id]);
  const preflight = runtime["preflight"].bind(runtime);
  let closed = 0;
  runtime["preflight"] = async (...args) => {
    const result = await preflight(...args);
    if (closed) {
      assert.equal(args[0].view.pendingWakeupAgentIds.has(open.agentId), false);
      assert.equal(args[0].view.context.agentsById.has(open.agentId), false);
      return result;
    }
    assert.ok(args[0].view.pendingWakeupAgentIds.has(open.agentId));
    // The host list deliberately lags the close.
    await runtime.onAgentEnded(paseo, { id: open.agentId });
    closed = runtime["lastCommittedScanSeq"].get(key)!;
    assert.ok(closed > args[0].context.scanSeq);
    return result;
  };
  const next = success(await dispatch(plan("replacement")));
  assert.partialDeepStrictEqual(next.authoritativeCapacity, { totalPendingWakeup: 0, totalReserved: 1, totalAvailableSlots: 0 });
  assert.deepEqual(state().reservations.map(ticket => ticket.status), ["released", "reserved"]);
  const view = runtime["views"].get(key)!;
  assert.ok(view.scanSeq > closed);
  assert.equal(view.pendingWakeupAgentIds.has(open.agentId), false);
  assert.equal(runtime.getAllProtectedAgentIds().has(open.agentId), false);
});

test("an empty Root closed after preflight cannot publish its first plan without a newer open", async t => {
  let openSeq = 4;
  const { runtime, paseo, directory, dispatch } = await fixture(t, 1, { getOpenSeq: () => openSeq });
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const launch = await preflight(...args);
    runtime["preflight"] = preflight;
    await runtime.onAgentEnded(paseo, { ...root, openSeq });
    return launch;
  };
  denied(await dispatch(plan("new")), "FORBIDDEN_ROLE");
  denied(await dispatch(plan("new")), "FORBIDDEN_ROLE");
  assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
  assert.deepEqual(await readdir(directory), []);
  await runtime.onAgentOpened(paseo, { ...root, openSeq: ++openSeq });
  await runtime.onAgentEnded(paseo, { ...root, openSeq: openSeq - 1 });
  assert.equal(success(await dispatch(plan("new"))).generation, 1);
});

for (const initial of [1, undefined] as const) {
  test("closing and reopening an empty Root during nextRunGeneration fences openSeq " + initial, async t => {
    let openSeq: number | undefined = initial;
    const { runtime, paseo, directory, dispatch } = await fixture(t, 1, { getOpenSeq: () => openSeq });
    const store = runtime["store"];
    const generation = store.nextRunGeneration.bind(store);
    t.mock.method(store, "nextRunGeneration", async (...args: Parameters<typeof generation>) => {
      const next = await generation(...args);
      await runtime.onAgentEnded(paseo, { ...root, openSeq });
      openSeq = (openSeq ?? 0) + 1;
      await runtime.onAgentOpened(paseo, { ...root, openSeq });
      return next;
    }, { times: 1 });
    const result = await dispatch(plan("first"));
    assert.equal(result.ok, false);
    assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
    assert.deepEqual(await readdir(directory), []);
    assert.equal(success(await dispatch(plan("first"))).generation, 1);
  });
}

test("an openSeq first appearing at rename invalidates an in-flight request without a close hook", async t => {
  let openSeq: number | undefined;
  const { runtime, directory, dispatch } = await fixture(t, 1, { getOpenSeq: () => openSeq });
  const store = runtime["store"];
  const write = store["writeSnapshot"].bind(store);
  store["writeSnapshot"] = (...args) => {
    openSeq = 1;
    return write(...args);
  };
  assert.equal((await dispatch(plan("first"))).ok, false);
  assert.deepEqual(await readdir(directory), []);
});

test("a six-label host with a capability registry checks tool revocation at the first write", async t => {
  const { runtime, env, dispatch, directory } = await fixture(t);
  const store = runtime["store"];
  const write = store["writeSnapshot"].bind(store);
  store["writeSnapshot"] = (...args) => {
    env.native = false;
    return write(...args);
  };
  denied(await dispatch(plan("legacy")), "TOOL_DISABLED");
  assert.deepEqual(await readdir(directory), []);
});

test("compact manual opens use the published five-minute deadline and only expose fixed rejection reasons", async t => {
  const { runtime, paseo, state, env, dispatch } = await fixture(t);
  const input = { operationId: "manual", autoDispatch: false, tasks: [
    { ...task, taskId: "first" }, { ...task, taskId: "late" },
  ] };
  const [first, late] = success(await dispatch(input)).dispatches;
  assert.ok(first.createAgentParams.labels[SWARM_TICKET_LABEL_KEY]);
  assert.equal(first.expiresAtMs, start + 300_000);
  assert.deepEqual(state().reservations.map(t => t.expiresAtMs), [first.expiresAtMs, late.expiresAtMs]);
  const request = nativeOpen(first, "worker");
  const authorize = (patch: Partial<SwarmOpenRequest>) =>
    runtime.authorizeOpenBefore(paseo, { ...request, ...patch }, openContext);
  const rejected = (rejectReason: string) => ({ authorized: false, rejectReason });
  assert.deepEqual(await authorize({ labels: { [SWARM_TICKET_LABEL_KEY]: "Z".repeat(22) } }), rejected("TICKET_NOT_FOUND"));
  assert.deepEqual(await authorize({ provider: "another-provider" }), rejected("TARGET_MISMATCH"));
  assert.deepEqual(await authorize({ workspaceId: "/private/workspace" }), rejected("TARGET_MISMATCH"));
  env.now = first.expiresAtMs - 1;
  assert.ok((await authorize({})).authorized);
  assert.deepEqual(await authorize({ agentId: "another-worker" }), rejected("TICKET_ALREADY_USED"));
  assert.deepEqual(await authorize({}), rejected("TICKET_ALREADY_USED"));
  env.now = late.expiresAtMs;
  assert.ok((await authorize({ reason: "resume" })).authorized);
  const expired = nativeOpen(late, "too-late");
  assert.deepEqual(await authorize(expired), rejected("RESERVATION_EXPIRED"));
  await runtime.getWorkspaceBoardSummary(paseo, root.id);
  assert.equal(state().reservations[1].status, "expired");
  assert.deepEqual(await authorize(expired), rejected("RESERVATION_EXPIRED"));
  const replay = success(await dispatch(input));
  assert.deepEqual(replay.dispatches, []);
  assert.equal(replay.existingReservations[1].expiresAtMs, late.expiresAtMs);
});

test("manual tickets and receipts survive cancellation at first publication with no second write", async t => {
  const { runtime, paseo, state, directory, dispatch } = await fixture(t);
  const controller = new AbortController();
  const store = runtime["store"];
  const write = store["writeSnapshot"].bind(store);
  const snapshots: SwarmRootRuntimeState[] = [];
  store["writeSnapshot"] = (...args) => {
    snapshots.push(JSON.parse(args[1]));
    if (snapshots.length === 2) controller.abort();
    return write(...args);
  };
  store.subscribe(() => controller.abort());
  const input = { ...plan("manual"), autoDispatch: false };
  const result = success(await runtime.planDispatch(paseo, root, input, controller.signal));
  assert.equal(result.dispatches.length, 1);
  assert.equal(snapshots.length, 1);
  const ticket = snapshots[0].reservations[0];
  assert.ok(ticket.ticketDigest);
  assert.equal(ticket.expiresAtMs, start + 300_000);
  assert.equal(ticket.expiresAtMs, result.dispatches[0].expiresAtMs);
  assert.deepEqual(snapshots[0].reservations, state().reservations);
  assert.equal(snapshots[0].board.operationReceipts[0].operationId, input.operationId);
  const disk = await readFile(join(directory, (await readdir(directory))[0]), "utf8");
  assert.ok(!disk.includes(result.dispatches[0].createAgentParams.labels[SWARM_TICKET_LABEL_KEY]));
  assert.partialDeepStrictEqual(success(await dispatch(input)), {
    replayed: true, dispatches: [], existingReservations: [{ status: "reserved", expiresAtMs: ticket.expiresAtMs }],
  });
});

test("an unevaluated compact launch cannot issue a manual ticket", async t => {
  const { runtime, dispatch, directory } = await fixture(t);
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const launch = await preflight(...args);
    assert.ok(launch.compact);
    return { ...launch, evaluated: false, decisions: new Map() };
  };
  denied(await dispatch({ ...plan("unchecked"), autoDispatch: false }), "VERSION_CONFLICT");
  assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
  assert.deepEqual(await readdir(directory), []);
});

test("a replay observed in generation one cannot launch again after a replacement run wins", async t => {
  const { runtime, board, dispatch, state } = await fixture(t);
  const input = { ...plan("original"), autoDispatch: false };
  const first = success(await dispatch(input));
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const launch = await preflight(...args);
    runtime["preflight"] = preflight;
    assert.equal(launch.observedReplayRunId, first.runId);
    success(await board({ action: "complete_run", operationId: "complete", expectedVersion: first.revision }));
    assert.equal(success(await dispatch(plan("replacement"))).generation, 2);
    return launch;
  };
  denied(await dispatch(input), "VERSION_CONFLICT");
  assert.deepEqual(state().board.tasks.map(task => task.taskId), ["replacement"]);
  assert.equal(state().reservations.length, 1);
});

for (const action of ["plan", "board"] as const) {
  test(action + " aborts a blocked catalog wait before the shared lookup resolves", async t => {
    const started = barrier();
    const resume = barrier();
    const { runtime, paseo, directory } = await fixture(t, 2, {
      catalogCache: { ensureFreshDetailed: async () => {
        started.signal();
        await resume.ready;
        return { providers: [], fresh: false };
      } },
    });
    const controller = new AbortController();
    const pending = action === "plan" ? runtime.planDispatch(paseo, root, plan("first"), controller.signal)
      : runtime.executeBoardAction(paseo, root, { action: "read" }, controller.signal);
    await started.ready;
    controller.abort();
    try {
      const result = await Promise.race([pending, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
      assert.deepEqual(result, { ok: false, code: "ABORTED" });
    } finally {
      resume.signal();
    }
    assert.deepEqual(await readdir(directory), []);
  });
}

for (const phase of ["draft", "store", "rename"] as const) {
  test("aborting the first plan during " + phase + " leaves no snapshot or publication", async t => {
    const { runtime, paseo, directory } = await fixture(t);
    const store = runtime["store"];
    const controller = new AbortController();
    const published = t.mock.fn();
    store.subscribe(published);
    if (phase === "rename") {
      atSnapshotPhase(store, "afterRename", () => controller.abort());
    } else {
      const generation = store.nextRunGeneration.bind(store);
      let calls = 0;
      t.mock.method(store, "nextRunGeneration", async (...args: Parameters<typeof generation>) => {
        const next = await generation(...args);
        if (++calls === (phase === "draft" ? 1 : 2)) controller.abort();
        return next;
      });
    }
    denied(await runtime.planDispatch(paseo, root, plan("first"), controller.signal), "ABORTED");
    assert.equal(runtime.getRootRunSnapshot("local", root.id), null);
    assert.equal(published.mock.callCount(), 0);
    assert.deepEqual(await readdir(directory), []);
  });
}

for (const action of ["plan", "post", "complete_run"] as const) {
  test("cancellation at the existing " + action + " snapshot boundary preserves the original ledger", async t => {
    const { runtime, paseo, dispatch, state, directory } = await fixture(t);
    const first = success(await dispatch(plan("initial")));
    await runtime.flush();
    const before = state();
    const path = join(directory, (await readdir(directory))[0]);
    const disk = await readFile(path);
    const controller = new AbortController();
    const store = runtime["store"];
    const write = store["writeSnapshot"].bind(store);
    store["writeSnapshot"] = (...args) => {
      controller.abort();
      return write(...args);
    };
    const result = action === "plan" ? await runtime.planDispatch(paseo, root, plan("new"), controller.signal)
      : await runtime.executeBoardAction(paseo, root, { action, operationId: action, expectedVersion: first.revision,
        ...(action === "post" && { messageKind: "finding", body: "Ready" }) }, controller.signal);
    denied(result, "ABORTED");
    assert.equal(state(), before);
    assert.deepEqual(await readFile(path), disk);
  });
}

test("an update overtaken by a turn rechecks the member and the task version exactly once", async t => {
  const { runtime, paseo, dispatch, attach, board, state } = await fixture(t);
  const worker = await attach(success(await dispatch(plan("work"))).dispatches[0], "worker");
  success(await board(claim("work"), worker));
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    await runtime.onAgentTurn(paseo, root);
    return verify(...args);
  }, { times: 1 });
  const update = { action: "update", status: "in_progress", taskId: "work", operationId: "progress", expectedVersion: 2 };
  assert.partialDeepStrictEqual(success(await board(update, worker)), { replayed: false, taskVersion: 3 });
  const list = t.mock.method(paseo.agents, "list");
  denied(await board({ ...update, operationId: "outdated" }, worker), "VERSION_CONFLICT");
  assert.equal(list.mock.callCount(), 1);
  assert.equal(state().board.tasks[0].version, 3);
});

for (const operation of ["plan", "post"] as const) {
  test(operation + " stops after three fresh scans when each lock acquisition is overtaken by a commit", async t => {
    const { runtime, dispatch, board, state, paseo } = await fixture(t);
    const first = success(await dispatch(operation === "plan" ? plan("initial") : {
      operationId: "initial", tasks: Array.from({ length: 4 }, (_, index) => ({ ...task, taskId: "task-" + index })),
    }));
    const list = paseo.agents.list.bind(paseo.agents);
    let polling = false;
    let attempts = 0;
    t.mock.method(paseo.agents, "list", async (...args: Parameters<typeof list>) => {
      if (!polling) {
        attempts++;
        assert.ok(attempts <= 4);
        polling = true;
        if (operation === "plan") {
          const current = state();
          success(await runtime["store"].saveState(current, { reservations: [...current.reservations] }));
        } else {
          const open = nativeOpen(first.dispatches[attempts - 1], "worker-" + attempts);
          assert.ok((await runtime.authorizeOpenBefore(paseo, open, openContext)).authorized);
        }
        polling = false;
      }
      return list(...args);
    });
    const result = operation === "plan" ? await dispatch(plan("new")) : await board({
      action: "post", messageKind: "finding", body: "Progress", expectedVersion: first.revision, operationId: "post",
    });
    assert.deepEqual(result, { ok: false, code: "VERSION_CONFLICT" });
    assert.equal(attempts, 4);
    assert.equal(state().board.revision, first.revision);
    if (operation === "plan") assert.equal(state().reservations.length, 1);
    else assert.deepEqual(state().reservations.map(ticket => ticket.status), ["bound", "bound", "bound", "bound"]);
  });
}

test("explicit run, generation and store CAS conflicts do not trigger discovery retries", async t => {
  const { runtime, dispatch, board, state, paseo } = await fixture(t);
  const first = success(await dispatch(plan("initial")));
  const list = t.mock.method(paseo.agents, "list");
  const post = { action: "post", messageKind: "finding", body: "Progress", expectedVersion: first.revision, operationId: "post" };
  for (const target of [{ runId: "different" }, { generation: first.generation + 1 }]) {
    denied(await dispatch({ ...plan("new"), ...target }), "VERSION_CONFLICT");
    denied(await board({ ...post, ...target }), "VERSION_CONFLICT");
  }
  assert.equal(list.mock.callCount(), 4);
  t.mock.method(runtime["store"], "saveState", async () => ({ ok: false, code: "VERSION_CONFLICT" }));
  denied(await dispatch(plan("new")), "VERSION_CONFLICT");
  denied(await board(post), "VERSION_CONFLICT");
  assert.equal(list.mock.callCount(), 6);
  assert.equal(state().board.revision, first.revision);
});

test("a newer turn cannot hide a configuration change during preflight", async t => {
  const { runtime, dispatch, env, paseo, state } = await fixture(t);
  const first = success(await dispatch(plan("initial")));
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const result = await preflight(...args);
    env.settings.presets[0].members[0].model = "different";
    await runtime.onAgentTurn(paseo, root);
    return result;
  };
  const list = t.mock.method(paseo.agents, "list");
  denied(await dispatch(plan("new")), "VERSION_CONFLICT");
  assert.equal(list.mock.callCount(), 2);
  assert.equal(state().board.revision, first.revision);
});

test("a fresh plan scan rejects a session model override introduced after preflight", async t => {
  const { runtime, rows, dispatch, board, state } = await fixture(t);
  const initial = success(await dispatch(plan("existing")));
  const preflight = runtime["preflight"].bind(runtime);
  runtime["preflight"] = async (...args) => {
    const result = await preflight(...args);
    success(await board({ action: "post", messageKind: "finding", body: "Ready", operationId: "post", expectedVersion: initial.revision }));
    rows[0] = { ...root, metadata: { [METADATA_KEYS.memberOverrides]: { backend: { provider: "codex", model: "other" } } } };
    return result;
  };
  denied(await dispatch(plan("changed")), "VERSION_CONFLICT");
  assert.deepEqual(state().board.tasks.map(task => task.taskId), ["existing"]);
});

test("a concurrent post advances the revision and a fresh scan preserves the losing writer's expectedVersion", async t => {
  const { runtime, state, board, dispatch, paseo } = await fixture(t);
  const { revision } = success(await dispatch(plan("first")));
  const input = { action: "post", messageKind: "finding", body: "Progress", expectedVersion: revision };
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    success(await board({ ...input, operationId: "winner" }));
    return verify(...args);
  }, { times: 1 });
  const list = t.mock.method(paseo.agents, "list");
  denied(await board({ ...input, operationId: "loser" }), "VERSION_CONFLICT");
  assert.equal(list.mock.callCount(), 2);
  assert.equal(state().board.messages.length, 1);
});

test("post replays across restart and both ring evictions before applying the current revision check", async t => {
  const { runtime, options, dispatch, board, state, paseo } = await fixture(t);
  success(await dispatch(plan("post")));
  const post = {
    action: "post", messageKind: "finding", operationId: "original", expectedVersion: state().board.revision,
    body: "First report", toRoleId: "backend",
  };
  const first = success(await board(post));
  const snapshot = state().board;
  const evicted = {
    ...snapshot, operationReceipts: [], messages: [], oldestAvailableRevision: snapshot.revision,
  };
  success(await runtime["store"].saveState(state(), { board: evicted }));
  await runtime.dispose();
  const restarted = new SwarmRuntimeService(options);
  t.after(() => restarted.dispose());
  const write = (input: object) => restarted.executeBoardAction(paseo, root, input);
  assert.partialDeepStrictEqual(success(await write(post)), { ...first, replayed: true });
  for (const change of [{ body: "Second report" }, { toRoleId: "qa" }]) {
    denied(await write({ ...post, ...change }), "OPERATION_ID_CONFLICT");
  }
  denied(await write({ ...post, operationId: "new" }), "VERSION_CONFLICT");
  denied(await write({ action: "complete_run", operationId: post.operationId, expectedVersion: snapshot.revision }),
    "OPERATION_ID_CONFLICT");
  assert.equal(restarted.getRootRunSnapshot("local", root.id)?.board.revision, snapshot.revision);
});

for (const reconcileFirst of [false, true]) {
  test("a verified SDK row at the exact recovery deadline binds with " +
      (reconcileFirst ? "reconciliation first" : "the first open first"), async t => {
    const { runtime, dispatch, attach, env, state, paseo } = await fixture(t, 2);
    const [spec] = success(await dispatch(plan("sdk"))).dispatches;
    env.now = spec.expiresAtMs - 1;
    const agent = await attach(spec, "sdk-agent");
    env.now = getSwarmReservationEffectiveExpiryMs(state().reservations[0]);
    assert.equal(env.now, spec.expiresAtMs + 14_999);
    const events: SwarmUpdatesEvent[] = [];
    runtime.subscribeUpdates({ rootCommanderId: root.id, workspaceId: root.workspaceId }, event => { events.push(event); });
    if (reconcileFirst) await runtime.getWorkspaceBoardSummary(paseo, root.id);
    const request = { ...nativeOpen(spec, agent.id), metadata: agent.metadata };
    assert.ok((await runtime.authorizeOpenBefore(paseo, request, openContext)).authorized);
    assert.partialDeepStrictEqual(events[0], { reason: "capacity", totalReserved: 0, totalAvailableSlots: 1 });
    assert.deepEqual(await runtime.authorizeOpenBefore(paseo, { ...request, agentId: "clone" }, openContext),
      { authorized: false });
    assert.equal(state().reservations[0].boundAgentId, agent.id);
    const summary = await runtime.getWorkspaceBoardSummary(paseo, root.id);
    assert.partialDeepStrictEqual(summary?.authoritativeCapacity, {
      totalRunning: 1, totalReserved: 0, totalAvailableSlots: 1,
    });
    assert.deepEqual(summary?.watchdog.warnings, []);
  });
}

for (const failure of ["write failure", "cancellation after publication"]) {
  test("opening an SDK member preserves the previous Root view and watermark on " + failure, async t => {
    const { runtime, dispatch, attach, env, state, paseo } = await fixture(t, 2);
    const [spec] = success(await dispatch(plan("cancel-open"))).dispatches;
    const agent = await attach(spec, "sdk-agent");
    const request = { ...nativeOpen(spec, agent.id), metadata: agent.metadata };
    const key = JSON.stringify(["local", root.id]);
    const previous = state();
    const oldView = runtime["views"].get(key);
    const watermark = runtime["lastCommittedScanSeq"].get(key);
    const store = runtime["store"];
    const controller = new AbortController();
    const capacities: number[] = [];
    runtime.subscribeUpdates({ rootCommanderId: root.id }, event => {
      if (event.reason === "capacity") capacities.push(event.totalAvailableSlots);
    });
    if (failure === "write failure") {
      t.mock.method(store, "saveState").mock.mockImplementationOnce(async () => ({ ok: false, code: "WRITE_FAILED" }));
    } else {
      store.subscribe(event => {
        if (event.reason === "capacity" && state().reservations[0].status === "bound") controller.abort();
      });
    }
    env.now = getSwarmReservationEffectiveExpiryMs(previous.reservations[0]);
    const opened = await runtime.authorizeOpenBefore(paseo, request, { ...openContext, signal: controller.signal });
    assert.deepEqual(opened, { authorized: false });
    if (failure === "write failure") assert.deepEqual(state(), previous);
    else assertCompensation(state(), previous);
    assert.equal(runtime["views"].get(key), oldView);
    assert.equal(runtime["pendingOpenViews"].size, 0);
    assert.equal(runtime["lastCommittedScanSeq"].get(key), watermark);
    assert.deepEqual(capacities, failure === "write failure" ? [] : [1, 2]);
    assert.ok((await runtime.authorizeOpenBefore(paseo, request, openContext)).authorized);
    assert.equal(capacities.at(-1), 1);
    assert.ok(runtime["views"].get(key)?.liveAgentsById.has(agent.id));
    assert.ok(runtime["lastCommittedScanSeq"].get(key)! > watermark!);
  });
}

function observeCapacity(runtime: SwarmRuntimeService, agentId: string) {
  const key = JSON.stringify(["local", root.id]);
  function snapshot(event: SwarmUpdatesEvent) {
    return {
      available: event.totalAvailableSlots, reserved: event.totalReserved,
      watermark: runtime["lastCommittedScanSeq"].get(key),
      live: runtime["views"].get(key)?.liveAgentsById.has(agentId) ?? false,
      rootProtected: runtime.getProtectedAgentIdsForRoot("local", root.id).has(agentId),
      globallyProtected: runtime.getAllProtectedAgentIds().has(agentId),
    };
  }
  const byRoot: ReturnType<typeof snapshot>[] = [];
  const byWorkspace: ReturnType<typeof snapshot>[] = [];
  runtime.subscribeUpdates({ rootCommanderId: root.id }, event => {
    if (event.reason === "capacity") byRoot.push(snapshot(event));
  });
  runtime.subscribeUpdates({ workspaceId: root.workspaceId }, event => {
    if (event.reason === "capacity") byWorkspace.push(snapshot(event));
  });
  return { key, byRoot, byWorkspace };
}

async function withFailedCompensation<T>(
  t: TestContext, directory: string, afterRename: () => void, run: () => Promise<T>,
) {
  const path = join(directory, (await readdir(directory))[0]);
  const rename = fs.rename;
  let attempts = 0;
  const move = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (args[1] !== path) return rename(...args);
    if (++attempts === 2) throw Object.assign(new Error("rollback failed"), { code: "EIO" });
    await rename(...args);
    afterRename();
  });
  syncBuiltinESMExports();
  try {
    const result = await run();
    assert.equal(attempts, 2);
    return result;
  } finally {
    move.mock.restore();
    syncBuiltinESMExports();
  }
}

test("pre-publication rollback EIO retains the cancelled cold open's binding, scan and protection", async t => {
  const { dispatch, attach, runtime, options, directory, paseo } = await fixture(t, 2);
  const [spec] = success(await dispatch(plan("cancel-at-rename"))).dispatches;
  const worker = await attach(spec, "worker");
  await runtime.dispose();
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const key = JSON.stringify(["local", root.id]);
  const controller = new AbortController();
  const warn = t.mock.method(console, "warn", () => {});
  const rootEvents: SwarmUpdatesEvent[] = [];
  const workspaceEvents: SwarmUpdatesEvent[] = [];
  cold.subscribeUpdates({ rootCommanderId: root.id }, event => rootEvents.push(event));
  cold.subscribeUpdates({ workspaceId: root.workspaceId }, event => workspaceEvents.push(event));
  const pending = cold["pendingOpenViews"];
  let staged: ReturnType<typeof pending.get>;
  const opened = await withFailedCompensation(t, directory, () => {
    staged = pending.get(key);
    controller.abort();
  }, () => cold.authorizeOpenBefore(paseo, { ...nativeOpen(spec, worker.id), metadata: worker.metadata },
    { ...openContext, signal: controller.signal }));
  assert.deepEqual(opened, { authorized: false });
  const state = cold.getRootRunSnapshot("local", root.id);
  assert.ok(state?.reconciled);
  assert.partialDeepStrictEqual(state.reservations[0], { status: "bound", boundAgentId: worker.id });
  const disk = await new SwarmStore(options).ensureLoaded("local", root.id);
  assert.deepEqual(disk, { ...state, reconciled: false });
  assert.ok(staged && "view" in staged);
  assert.ok(staged.view.liveAgentsById.has(worker.id));
  assert.equal(cold["views"].get(key), staged.view);
  assert.ok(cold["lastCommittedScanSeq"].get(key)! > staged.view.scanSeq);
  assert.equal(pending.size, 0);
  assert.deepEqual(rootEvents.map(event => [event.reason, event.totalAvailableSlots, event.totalReserved]), [["capacity", 1, 0]]);
  assert.deepEqual(workspaceEvents, rootEvents);
  assert.ok(cold.getProtectedAgentIdsForRoot("local", root.id).has(worker.id));
  assert.ok(cold.getAllProtectedAgentIds().has(worker.id));
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ["Swarm open rollback failed. Retained committed binding.", "WRITE_FAILED"],
  ]);
});

test("pre-publication rollback EIO refuses cancelled SDK create and fences the committed nonce", async t => {
  const { dispatch, runtime, state, options, directory, paseo } = await fixture(t);
  const [spec] = success(await dispatch(plan("cancel-create"))).dispatches;
  const key = JSON.stringify(["local", root.id]);
  const watermark = runtime["lastCommittedScanSeq"].get(key)!;
  const controller = new AbortController();
  const warn = t.mock.method(console, "warn", () => {});
  const result = await withFailedCompensation(t, directory, () => controller.abort(),
    () => runtime.authorizeCreateBefore(paseo, sdkCreate(spec), controller.signal));
  assert.doesNotMatch(JSON.stringify(result), /paseo-team-manager\.swarm-/);
  assert.ok(state().reservations[0].createNonce);
  assert.deepEqual((await new SwarmStore(options).ensureLoaded("local", root.id))?.reservations, state().reservations);
  assert.ok(runtime["lastCommittedScanSeq"].get(key)! > watermark);
  assert.match(String(warn.mock.calls.at(-1)?.arguments), /WRITE_FAILED/);
});

for (const cancellation of ["none", "before publication", "after publication"]) {
  test("cold SDK create publishes its scan and preserves a live binding, cancellation " + cancellation, async t => {
    const { dispatch, attach, runtime, options, directory, env, paseo, state } = await fixture(t, 4);
    const [first] = success(await dispatch(plan("live"))).dispatches;
    const worker = await attach(first, "worker");
    await runtime.onAgentCreated(paseo, worker);
    // Past the lease, protection depends on the live row or the cold-start fence.
    env.now = first.expiresAtMs + 1;
    const [spec] = success(await dispatch(plan("next"))).dispatches;
    assert.partialDeepStrictEqual(state().reservations[0], { status: "bound", boundAgentId: worker.id });
    await runtime.dispose();
    const cold = new SwarmRuntimeService(options);
    t.after(() => cold.dispose());
    const { key, byRoot, byWorkspace } = observeCapacity(cold, worker.id);
    assert.equal(cold["views"].size, 0);
    assert.equal(cold["lastCommittedScanSeq"].size, 0);
    const controller = new AbortController();
    const warn = t.mock.method(console, "warn", () => {});
    const list = t.mock.method(paseo.agents, "list");
    const catalog = options.catalogCache!;
    assert.ok("ensureFreshDetailed" in catalog);
    const readCatalog = t.mock.method(catalog, "ensureFreshDetailed");
    if (cancellation === "after publication") {
      cold["store"].subscribe(() => controller.abort());
    }
    const create = () => cold.authorizeCreateBefore(paseo, sdkCreate(spec), controller.signal);
    const result = cancellation === "none" ? await create() : await withFailedCompensation(t, directory, () => {
      if (cancellation === "before publication") controller.abort();
    }, create);
    const committed = cold.getRootRunSnapshot("local", root.id);
    assert.ok(committed?.reconciled);
    const nonce = committed.reservations[1].createNonce;
    assert.ok(nonce);
    assert.deepEqual(await new SwarmStore(options).ensureLoaded("local", root.id), { ...committed, reconciled: false });
    if (cancellation === "none") {
      assert.equal(result.metadata?.[SWARM_METADATA_KEYS.createNonce], nonce);
      assert.equal(warn.mock.callCount(), 0);
    } else {
      assert.doesNotMatch(JSON.stringify(result), /paseo-team-manager\.swarm-/);
      assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
        ["Swarm create rollback failed. Retained committed reservations.", "WRITE_FAILED"],
      ]);
    }
    assert.equal(list.mock.callCount(), 1);
    assert.equal(readCatalog.mock.callCount(), 0);
    const watermark = cold["lastCommittedScanSeq"].get(key);
    assert.ok(watermark && watermark > 0);
    assert.deepEqual(byRoot, [{
      available: 2, reserved: 1, watermark, live: true, rootProtected: true, globallyProtected: true,
    }]);
    assert.deepEqual(byWorkspace, byRoot);
    assert.ok(cold.getProtectedAgentIdsForRoot("local", root.id).has(worker.id));
    assert.ok(cold.getAllProtectedAgentIds().has(worker.id));
    assert.equal(cold["pendingOpenViews"].size, 0);
  });
}

test("pre-publication rollback EIO advances the close watermark before both subscribers observe release", async t => {
  let openSeq = 1;
  const { dispatch, attach, runtime, state, options, directory, paseo } = await fixture(t, 1, { getOpenSeq: () => openSeq });
  const [spec] = success(await dispatch(plan("cancel-close"))).dispatches;
  const worker = await attach(spec, "worker");
  const request = { ...nativeOpen(spec, worker.id), metadata: worker.metadata };
  assert.ok((await runtime.authorizeOpenBefore(paseo, request, { ...openContext, openSeq })).authorized);
  const key = JSON.stringify(["local", root.id]);
  const view = runtime["views"].get(key);
  const liveWorker = view?.liveAgentsById.get(worker.id);
  assert.ok(liveWorker);
  const watermark = runtime["lastCommittedScanSeq"].get(key)!;
  const { byRoot, byWorkspace } = observeCapacity(runtime, worker.id);
  const warn = t.mock.method(console, "warn", () => {});
  await withFailedCompensation(t, directory, () => { openSeq++; },
    () => runtime.onAgentEnded(paseo, { id: request.agentId, openSeq }));
  assert.equal(state().reservations[0].status, "released");
  assert.deepEqual((await new SwarmStore(options).ensureLoaded("local", root.id))?.reservations, state().reservations);
  const advanced = runtime["lastCommittedScanSeq"].get(key)!;
  assert.ok(advanced > watermark);
  assert.deepEqual(byRoot.map(event => event.watermark), [advanced]);
  assert.deepEqual(byWorkspace, byRoot);
  assert.equal(byRoot[0].live, true);
  assert.equal(runtime["views"].get(key), view);
  assert.equal(runtime["views"].get(key)?.liveAgentsById.get(worker.id), liveWorker);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ["Swarm close rollback failed. Retained committed release.", "WRITE_FAILED"],
  ]);
});

for (const failRename of [false, true]) {
  test("cancelled cold open keeps both subscription scopes and the scan atomic when rollback rename " +
      (failRename ? "fails" : "succeeds"), async t => {
    const { runtime, dispatch, attach, options, directory, env, paseo, state } = await fixture(t, 2);
    const [spec] = success(await dispatch(plan("cold-cancel"))).dispatches;
    env.now = spec.expiresAtMs - 1;
    const worker = await attach(spec, "worker");
    env.now = getSwarmReservationEffectiveExpiryMs(state().reservations[0]);
    await runtime.dispose();
    const cold = new SwarmRuntimeService(options);
    t.after(() => cold.dispose());
    const store = cold["store"];
    const previous = await store.ensureLoaded("local", root.id);
    assert.ok(previous && !previous.reconciled);
    const path = join(directory, (await readdir(directory))[0]);
    const previousDisk = await readFile(path);
    const key = JSON.stringify(["local", root.id]);
    const controller = new AbortController();
    const rootEvents: SwarmUpdatesEvent[] = [];
    const workspaceEvents: SwarmUpdatesEvent[] = [];
    const unrelated: SwarmUpdatesEvent[] = [];
    cold.subscribeUpdates({ serverId: "local", rootCommanderId: root.id }, event => rootEvents.push(event));
    cold.subscribeUpdates({ serverId: "local", workspaceId: root.workspaceId }, event => workspaceEvents.push(event));
    cold.subscribeUpdates({ serverId: "local", workspaceId: "other" }, event => unrelated.push(event));

    function visible() {
      return {
        snapshot: store.getState("local", root.id)!, view: cold["views"].get(key),
        watermark: cold["lastCommittedScanSeq"].get(key), protected: cold.getProtectedAgentIdsForRoot("local", root.id),
      };
    }
    const published: ReturnType<typeof visible>[] = [];
    store.subscribe(event => {
      if (event.reason !== "capacity") return;
      published.push(visible());
      controller.abort();
    });
    const warn = t.mock.method(console, "warn", () => {});
    const rename = fs.rename;
    let duringRollback: ReturnType<typeof visible> | undefined;
    let boundDisk: Buffer | undefined;
    const move = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
      if (args[1] === path && controller.signal.aborted) {
        duringRollback = visible();
        boundDisk = await readFile(path);
        if (failRename) throw new Error("injected compensation rename failure");
      }
      return rename(...args);
    });
    syncBuiltinESMExports();
    try {
      const request = { ...nativeOpen(spec, worker.id), metadata: worker.metadata };
      const opened = await cold.authorizeOpenBefore(paseo, request, { ...openContext, signal: controller.signal });
      assert.deepEqual(opened, { authorized: false });
    } finally {
      move.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(rootEvents.map(event => event.totalAvailableSlots), failRename ? [1] : [1, 0]);
    assert.deepEqual(workspaceEvents, rootEvents);
    assert.deepEqual(unrelated, []);
    assert.equal(cold["pendingOpenViews"].size, 0);
    const [bound, restored] = published;
    assert.partialDeepStrictEqual(bound.snapshot.reservations[0], { status: "bound", boundAgentId: worker.id });
    assert.ok(bound.view?.liveAgentsById.has(worker.id));
    assert.ok(bound.watermark && bound.watermark > 0);
    assert.ok(bound.protected.has(worker.id));
    assert.deepEqual(duringRollback, bound);
    assert.ok(boundDisk);
    if (failRename) {
      assert.equal(restored, undefined);
      assert.equal(visible().view, bound.view);
      assert.deepEqual(visible(), bound);
      assert.ok(cold.getAllProtectedAgentIds().has(worker.id));
      assert.deepEqual(await readFile(path), boundDisk);
      assert.deepEqual({ ...JSON.parse(boundDisk.toString()), reconciled: true, corrupted: false }, bound.snapshot);
      assert.match(String(warn.mock.calls.at(-1)?.arguments), /WRITE_FAILED/);
    } else {
      assertCompensation(restored.snapshot, previous);
      assert.deepEqual(restored, { snapshot: restored.snapshot, view: undefined, watermark: undefined, protected: new Set() });
      assert.deepEqual(visible(), restored);
      assert.deepEqual(JSON.parse((await readFile(path)).toString()), {
        ...JSON.parse(previousDisk.toString()), journal: restored.snapshot.journal,
      });
      assert.equal(warn.mock.callCount(), 0);
    }
  });
}

for (const valid of [true, false]) {
  test("capacity and Watchdog before reconciliation use " + (valid ? "verified SDK rows" : "no wrong-generation nonce"), async t => {
    const { runtime, dispatch, attach, board, env, state, paseo } = await fixture(t, 2);
    const [spec] = success(await dispatch({ operationId: "batch", tasks: [
      { ...task, taskId: "sdk" }, { ...task, taskId: "other" },
    ] })).dispatches;
    const agent = await attach(spec, "worker");
    const correct = { ...nativeOpen(spec, agent.id), metadata: agent.metadata };
    if (!valid) {
      agent.labels = { ...agent.labels, [SWARM_GENERATION_LABEL]: "99" };
      agent.metadata = { ...agent.metadata, [SWARM_GENERATION_LABEL]: "99" };
    }
    const events: SwarmUpdatesEvent[] = [];
    runtime.subscribeUpdates({ rootCommanderId: root.id }, event => { events.push(event); });
    const key = JSON.stringify(["local", root.id]);
    const deadline = getSwarmReservationEffectiveExpiryMs(state().reservations[0]);
    env.now = deadline - 1;
    // A reassignment publishes the host view and retires only its own ticket in one commit.
    success(await board({ action: "resolve", resolution: "reassign_task", taskId: "other",
      expectedVersion: 1, operationId: "retry-other" }));
    assert.equal(state().reservations[0].status, "reserved");
    assert.partialDeepStrictEqual(events.at(-1), { totalReserved: Number(!valid), totalAvailableSlots: Number(valid) });
    env.now = deadline;
    await runtime["watchdog"].notifyRootActivity(key);
    const before = runtime["watchdog"].getSummary(key);
    assert.deepEqual(before?.warnings.map(item => item.kind), valid ? [] : ["reservation_timeout"]);
    if (!valid) {
      assert.deepEqual(await runtime.authorizeOpenBefore(paseo, correct, openContext), { authorized: false });
    }
    const after = await runtime.getWorkspaceBoardSummary(paseo, root.id);
    assert.deepEqual(after?.watchdog, before);
    assert.equal(state().reservations[0].status, valid ? "bound" : "expired");
    assert.partialDeepStrictEqual(after?.authoritativeCapacity, { totalRunning: 1, totalReserved: 0, totalAvailableSlots: 1 });
  });
}

test("a first SDK open and its live nonce evidence share one worktree lookup at the deadline", async t => {
  const { dispatch, runtime, state, attach, env, paseo } = await fixture(t, 2);
  const [spec] = success(await dispatch({
    operationId: "tree", tasks: [{ ...task, taskId: "tree", isolation: "worktree" }],
  })).dispatches;
  const workspaceId = "sdk-tree";
  const worker = await attach(spec, "worker", root.id, { workspaceId });
  env.now = getSwarmReservationEffectiveExpiryMs(state().reservations[0]);
  const lookup = t.mock.method(paseo.workspaces, "ref");
  const request = { ...nativeOpen(spec, worker.id), metadata: worker.metadata, workspaceId, cwd: worker.cwd };
  assert.ok((await runtime.authorizeOpenBefore(paseo, request, openContext)).authorized);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(state().reservations[0].boundAgentId, worker.id);
});

for (const failure of ["foreign parent", "unavailable"]) {
  test("a consumed SDK worktree with " + failure + " is isolated from Root reads, dispatch and recovery", async t => {
    const { dispatch, runtime, state, attach, branches, env, paseo, board, directory } = await fixture(t, 6);
    const [bad, good] = success(await dispatch({ operationId: "trees", tasks: [
      { ...task, taskId: "bad", isolation: "worktree" }, { ...task, taskId: "good", isolation: "worktree" },
    ] })).dispatches;
    const separateTree = await mkdtemp(join(tmpdir(), "verified-tree-"));
    t.after(() => rm(separateTree, { recursive: true, force: true }));
    const worker = await attach(bad, "untrusted", root.id, { workspaceId: "bad-tree" });
    t.mock.method(paseo.workspaces, "ref", (id: string) => ({
      refresh: async () => {
        if (id === "bad-tree" && failure === "unavailable") throw new Error("unavailable");
        return { id, workspaceDirectory: id === "good-tree" ? separateTree : directory, branch: branches.get(id), workspaceKind: "worktree",
          parentWorkspaceId: id === "bad-tree" ? "foreign" : root.workspaceId };
      },
    }));
    await attach(good, "verified", root.id, { workspaceId: "good-tree", cwd: separateTree });
    const open = { ...nativeOpen(bad, worker.id), metadata: worker.metadata, workspaceId: "bad-tree", cwd: directory };
    assert.deepEqual(await runtime.authorizeOpenBefore(paseo, open, openContext), { authorized: false });
    success(await board({ action: "read" }));
    assert.equal(state().reservations[0].status, "reserved");
    assert.equal(state().reservations[1].boundAgentId, "verified");
    denied(await board(claim("bad"), worker), "FORBIDDEN_ROLE");
    assert.equal(success(await dispatch(plan("independent"))).dispatches.length, 1);
    const initial = await runtime.getWorkspaceBoardSnapshot(paseo, root.id);
    assert.equal(initial?.summary.counts.total, 3);
    assert.equal(initial?.agentsById.has(worker.id), false);
    assert.equal(initial?.agentsById.has("verified"), true);
    assert.equal(initial?.summary.authoritativeCapacity.totalRunning, 2);
    assert.equal(initial?.summary.authoritativeCapacity.totalReserved, 2);
    env.now = getSwarmReservationEffectiveExpiryMs(state().reservations[0]);
    const expired = await runtime.getWorkspaceBoardSummary(paseo, root.id);
    assert.ok(expired?.watchdog.warnings.some(item => item.kind === "reservation_timeout" && item.dispatchId === bad.dispatchId));
    assert.equal(state().reservations[0].releaseReason, "timeout");
    assert.equal(state().reservations[1].boundAgentId, "verified");
    success(await board({ action: "resolve", resolution: "reassign_task", taskId: "bad",
      expectedVersion: 1, operationId: "retire" }));
    const [replacement] = success(await dispatch(plan("bad"))).dispatches;
    assert.notEqual(replacement.dispatchId, bad.dispatchId);
    assert.equal(state().reservations.at(-1)?.taskAttempt, 2);
    assert.deepEqual(await runtime.authorizeOpenBefore(paseo, open, openContext), { authorized: false });
  });
}

test("caller fingerprints retain an original worktree receipt across a replan with a new generated branch", async t => {
  const { dispatch, state, env } = await fixture(t, 2);
  const input = {
    operationId: "auto", goal: "Request", tasks: [{ ...task, taskId: "tree", isolation: "worktree", baseBranch: "main" }],
  };
  const first = success(await dispatch(input));
  const [spec] = first.dispatches;
  env.now = spec.expiresAtMs;
  const replacement = success(await dispatch({ ...input, operationId: "new" }));
  assert.notEqual(first.tasks[0].branchName, replacement.tasks[0].branchName);
  const before = state();
  const replay = success(await dispatch({ tasks: input.tasks, goal: "  Request ", operationId: "auto" }));
  assert.partialDeepStrictEqual(replay, {
    replayed: true, dispatches: [], revision: first.revision,
    existingReservations: [{ dispatchId: spec.dispatchId, status: "expired" }],
    tasks: [{ taskId: "tree", branchName: first.tasks[0].branchName }],
  });
  assert.equal(replay.existingReservations.length, 1);
  for (const changed of [
    { newRun: true }, { resetCorrupted: true }, { goal: "other" },
    { tasks: [{ ...input.tasks[0], branchName: first.tasks[0].branchName }] },
    { tasks: [{ ...input.tasks[0], baseBranch: "feature" }] }, { tasks: [{ ...input.tasks[0], roleId: "qa" }] },
  ]) denied(await dispatch({ ...input, ...changed }), "OPERATION_ID_CONFLICT");
  assert.equal(state(), before);
  assert.equal(state().board.tasks[0].attempt, 2);
  assert.equal(state().board.tasks[0].branchName, replacement.tasks[0].branchName);
});

test("ordinary plan receipts project live SDK bindings without writing on conflict or replay", async t => {
  const { dispatch, attach, state, runtime, directory } = await fixture(t, 2);
  const input = plan("projection");
  const [ticket] = success(await dispatch(input)).dispatches;
  const worker = await attach(ticket, "worker");
  const store = runtime["store"];
  const notify = t.mock.method(runtime["watchdog"], "notifyRootActivity");
  const save = t.mock.method(store, "saveState");
  const reconcile = t.mock.method(store, "markReconciled");
  save.mock.mockImplementationOnce(async () => ({ ok: false, code: "WRITE_FAILED" }));
  const before = state();
  const path = join(directory, (await readdir(directory))[0]);
  const disk = await readFile(path);
  denied(await dispatch({ ...input, goal: "changed" }), "OPERATION_ID_CONFLICT");
  const replay = success(await dispatch(input));
  assert.partialDeepStrictEqual(replay, {
    replayed: true, dispatches: [],
    existingReservations: [{ dispatchId: ticket.dispatchId, status: "bound", boundAgentId: worker.id }],
    authoritativeCapacity: { totalRunning: 1, totalReserved: 0, totalAvailableSlots: 1 },
  });
  assert.equal(state(), before);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(reconcile.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 0);
  assert.deepEqual(await readFile(path), disk);
  denied(await dispatch(plan("new")), "WRITE_FAILED");
  assert.equal(save.mock.callCount(), 1);
  assert.equal(state(), before);
  assert.equal(success(await dispatch(plan("new"))).dispatches.length, 1);
  assert.equal(state().reservations[0].boundAgentId, worker.id);
});

async function evictedPlan(t: TestContext) {
  const { dispatch, state, runtime, options, env, paseo, directory } = await fixture(t, 2);
  const input = { ...plan("evicted"), newRun: true };
  const [original] = success(await dispatch(input)).dispatches;
  let board = state().board;
  const { serverId, rootCommanderId, runId, generation } = board;
  const actor = { agentId: root.id, serverId, rootCommanderId, runId, generation, bound: true, roleId: "commander" };
  for (let index = 0; index < MAX_SWARM_OPERATION_RECEIPTS; index++) {
    board = success(postSwarmMessage(board, {
      actor, operationId: "unrelated-" + index, nowMs: env.now, kind: "finding", summary: "update", body: "note-" + index,
    })).board;
  }
  assert.equal(board.operationReceipts.length, 1024);
  assert.ok(!board.operationReceipts.some(item => item.operationId === input.operationId));
  success(await runtime["store"].saveState(state(), { board }));
  await runtime.dispose();
  env.now = original.expiresAtMs + 1;
  const path = join(directory, (await readdir(directory))[0]);
  const disk = await readFile(path);
  return { input, board, runId, original, options, env, paseo, path, disk };
}

for (const conflict of [false, true]) {
  test("cold plan digest " + (conflict ? "conflict" : "replay") +
      " after 1024 posts never starts a Watchdog drain across expiry", async t => {
    const { input, original, options, env, paseo, path, disk } = await evictedPlan(t);
    const expiry = original.expiresAtMs + 3;
    env.settings.swarmMode.expiresAt = expiry;
    // The digest lookup and the post-transaction activity check both see an
    // active window. A queued Watchdog evaluation would see it expire.
    let checkingReceipt = false;
    const cold = new SwarmRuntimeService({
      ...options,
      getAgentCapabilities: id => {
        checkingReceipt = true;
        return options.getAgentCapabilities?.(id);
      },
      now: () => {
        const now = env.now;
        if (checkingReceipt && now < expiry) env.now++;
        return now;
      },
    });
    t.after(() => cold.dispose());
    const notify = t.mock.method(cold["watchdog"], "notifyRootActivity");
    const drain = t.mock.method(cold["store"], "markDraining");
    const before = await cold["store"].ensureLoaded("local", root.id);
    const snapshot = await stat(path);
    assert.equal(before?.board.revision, 1025);
    assert.equal(before?.reconciled, false);
    const request = conflict ? { ...input, goal: "changed" } : input;
    const result = await cold.planDispatch(paseo, root, request);
    if (conflict) denied(result, "OPERATION_ID_CONFLICT");
    else assert.partialDeepStrictEqual(success(result), {
      replayed: true, dispatches: [], existingReservations: [{ status: "expired" }],
    });
    await cold.flush();
    assert.equal(env.now, expiry);
    assert.equal(cold.getRootRunSnapshot("local", root.id)?.board.revision, 1025);
    assert.equal(cold.getRootRunSnapshot("local", root.id), before);
    assert.equal((await stat(path)).ino, snapshot.ino);
    assert.deepEqual(await readFile(path), disk);
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(drain.mock.callCount(), 0);
  });
}

test("1024 unrelated posts and a restart cannot reissue a timed-out plan or reuse its operationId", async t => {
  const { input, board, runId, original, options, paseo, path, disk } = await evictedPlan(t);
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const save = t.mock.method(cold["store"], "saveState");
  const reconcile = t.mock.method(cold["store"], "markReconciled");
  save.mock.mockImplementationOnce(async () => ({ ok: false, code: "WRITE_FAILED" }));
  const replay = success(await cold.planDispatch(paseo, root, input));
  assert.partialDeepStrictEqual(replay, {
    replayed: true, dispatches: [], existingReservations: [{ dispatchId: original.dispatchId, status: "expired" }],
    authoritativeCapacity: { capacityKnown: true, totalReserved: 0, totalAvailableSlots: 2 },
  });
  assert.doesNotMatch(JSON.stringify(replay), /createAgentParams|createWorkspaceParams|subscribeAgentParams|createNonce/);
  denied(await cold.planDispatch(paseo, root, { ...input, newRun: false }), "OPERATION_ID_CONFLICT");
  denied(await cold.planDispatch(paseo, root, { ...input, goal: "other" }), "OPERATION_ID_CONFLICT");
  assert.equal(save.mock.callCount(), 0);
  assert.equal(reconcile.mock.callCount(), 0);
  assert.deepEqual(await readFile(path), disk);
  const untouched = cold.getRootRunSnapshot("local", root.id)!;
  assert.equal(untouched.reconciled, false);
  assert.equal(untouched.reservations[0].status, "reserved");
  save.mock.restore();
  denied(await cold.executeBoardAction(paseo, root, {
    action: "complete_run", operationId: input.operationId, expectedVersion: board.revision,
  }), "OPERATION_ID_CONFLICT");
  denied(await cold.executeBoardAction(paseo, root, {
    action: "post", messageKind: "finding", operationId: input.operationId, expectedVersion: board.revision, body: "other",
  }), "OPERATION_ID_CONFLICT");
  const result = cold.getRootRunSnapshot("local", root.id)!;
  assert.equal(result.reservations.length, 1);
  assert.equal(result.board.revision, board.revision);
  assert.equal(result.board.tasks[0].attempt, 1);
  assert.equal(result.board.runId, runId);
});

test("full plan history rejects a new plan before issuing work, while the first operation still replays", async t => {
  const { runtime, state, dispatch } = await fixture(t);
  const input = plan("first");
  const [first] = success(await dispatch(input)).dispatches;
  const board = state().board;
  const digests = { ...board.planOperationDigests };
  const original = digests[JSON.stringify([root.id, input.operationId])];
  assert.equal(MAX_SWARM_PLAN_OPERATION_DIGESTS, 1024);
  for (let index = 1; index < MAX_SWARM_PLAN_OPERATION_DIGESTS; index++) {
    const operationId = "other-" + index;
    digests[JSON.stringify([root.id, operationId])] = {
      ...original, operationId, revision: index + 1, ticketIds: ["ticket-" + index],
    };
  }
  success(await runtime["store"].saveState(state(), { board: {
    ...board, revision: MAX_SWARM_PLAN_OPERATION_DIGESTS, planOperationDigests: digests,
  } }));
  const full = state();
  denied(await dispatch(plan("never-created")), "PLAN_IDEMPOTENCY_LIMIT_REACHED");
  const replay = success(await dispatch(input));
  assert.partialDeepStrictEqual(replay, { replayed: true, dispatches: [], existingReservations: [{ dispatchId: first.dispatchId }] });
  assert.equal(state(), full);
  assert.equal(full.reservations.length, 1);
  assert.equal(full.board.tasks.length, 1);
  assert.equal(Object.keys(full.board.planOperationDigests!).length, 1024);
});

test("draining close rolls back a release when a newer open arrives in the publication microtask", async t => {
  let openSeq = 1;
  const { runtime, dispatch, state, paseo, options, env } = await fixture(t, 1, { getOpenSeq: () => openSeq });
  const [spec] = success(await dispatch(plan("bound"))).dispatches;
  const request = nativeOpen(spec, "worker");
  assert.ok((await runtime.authorizeOpenBefore(paseo, request, { ...openContext, openSeq })).authorized);
  env.settings.swarmMode.enabled = false;
  const before = await runtime.loadRun("local", root.id);
  assert.equal(before?.board.status, "draining");
  const observed: string[] = [];
  runtime["store"].subscribe(event => {
    if (event.reason !== "capacity") return;
    observed.push(state().reservations[0].status);
    if (state().reservations[0].status === "released") openSeq++;
  });
  env.now += 10;
  await runtime.onAgentEnded(paseo, { id: request.agentId, openSeq });
  assert.deepEqual(observed, ["released", "bound"]);
  assertCompensation(state(), before);
  const disk = await new SwarmStore(options).ensureLoaded("local", root.id);
  assert.deepEqual(disk?.reservations, before?.reservations);
  assert.equal(disk?.updatedAtMs, before?.updatedAtMs);
  assert.ok((await runtime.authorizeOpenBefore(paseo, { ...request, reason: "resume" }, { ...openContext, openSeq })).authorized);
});

test("cancelling SDK create in the cold publication microtask restores the previous nonce and reconciliation fence", async t => {
  const { dispatch, runtime, options, env, paseo } = await fixture(t, 2);
  const [spec] = success(await dispatch(plan("cold"))).dispatches;
  await runtime.dispose();
  const store = new SwarmStore(options);
  const cold = new SwarmRuntimeService({ ...options, store });
  t.after(() => cold.dispose());
  const before = await store.ensureLoaded("local", root.id);
  assert.ok(before && !before.reconciled);
  const { key, byRoot, byWorkspace } = observeCapacity(cold, "worker");
  const controller = new AbortController();
  const observed: boolean[] = [];
  const unsubscribe = store.subscribe(event => {
    if (event.reason !== "capacity") return;
    const current = store.getState("local", root.id)!;
    observed.push(current.reconciled);
    if (current.reservations[0].createNonce) controller.abort();
  });
  env.now += 10;
  const canceled = await cold.authorizeCreateBefore(paseo, sdkCreate(spec), controller.signal);
  unsubscribe();
  assert.deepEqual(observed, [true, false]);
  assert.deepEqual(byRoot.map(event => event.available), [1, 0]);
  assert.deepEqual(byWorkspace, byRoot);
  assert.ok(byRoot[0].watermark);
  assert.equal(byRoot[1].watermark, undefined);
  assert.equal(cold["views"].has(key), false);
  assert.equal(cold["lastCommittedScanSeq"].has(key), false);
  assert.equal(cold["pendingOpenViews"].size, 0);
  assert.doesNotMatch(JSON.stringify(canceled), /paseo-team-manager\.swarm-/);
  const restored = store.getState("local", root.id);
  assertCompensation(restored, before);
  assert.deepEqual(await new SwarmStore(options).ensureLoaded("local", root.id), restored);
  const retry = await cold.authorizeCreateBefore(paseo, sdkCreate(spec));
  assert.ok(retry.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  assert.equal(store.getState("local", root.id)?.reconciled, true);
});

test("failed roster scan returns an unknown target cap only for eligible target pools, never multiplier", async t => {
  const { env, options, paseo, runtime } = await fixture(t, 5);
  t.mock.method(paseo.agents, "list", async () => { throw new Error("offline"); });
  for (const concurrencyMode of ["target", "multiplier"] as const) {
    env.settings.swarmMode.concurrencyMode = concurrencyMode;
    const result = await resolveAgentLiveRosterSnapshot(paseo, root.id, env.settings, options.homeDir, [],
      undefined, undefined, undefined, undefined, runtime);
    assert.ok(result);
    assert.equal(result.agentListError, "agent-list-unavailable");
    assert.ok(result.members.length && result.members.every(item => item.availableSlots === 0));
    if (concurrencyMode === "multiplier") assert.equal(Object.hasOwn(result, "swarmCapacity"), false);
    else assert.deepEqual(result.swarmCapacity, {
      totalCap: 5, totalRunning: 0, totalIdle: 0, totalAvailableSlots: 0, capacityKnown: false,
    });
  }
});
