import assert from "node:assert/strict";
import fs, { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  RosterSwarmProgressSchema, swarmBoardDetailOutputSchema, swarmChangesOutputSchema, swarmUpdatesEventSchema,
  WorkspaceSwarmBoardSummarySchema, type SwarmUpdatesEvent,
} from "../../shared/contracts.ts";
import { RosterSnapshotSchema } from "../../shared/roster-timeline.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import {
  MAX_SWARM_OPERATION_RECEIPTS, MAX_SWARM_PLAN_OPERATION_DIGESTS, postSwarmMessage,
} from "../../shared/swarm-board.ts";
import { getSwarmReservationEffectiveExpiryMs } from "../../shared/swarm-capacity.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { SWARM_TICKET_LABEL_KEY } from "../../shared/swarm-plan.ts";
import { SWARM_LABEL_KEYS, SWARM_METADATA_KEYS } from "../../shared/swarm-scope.ts";
import type { HostAgent, HostPaseoApi } from "../paseo-types.ts";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import { handleWorkspaceTeamState } from "../rpc.ts";
import { SWARM_LAUNCH_DIGEST_KEY } from "../swarm-dispatch.ts";
import {
  SwarmPlanRequiredError, SwarmRuntimeService, type SwarmCaller, type SwarmDispatch, type SwarmOpenRequest,
  type SwarmPlanResult, type SwarmRuntimeServiceOptions,
} from "../swarm-runtime.ts";
import { scanSwarmHostAgents } from "../swarm-scope.ts";
import { createSwarmBoardTool, createSwarmPlanTool } from "../swarm-tools.ts";
import { SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL } from "../hooks.ts";
import { SwarmStore, type SwarmRootRuntimeState } from "../swarm-store.ts";

function assertCompensation(state: SwarmRootRuntimeState | null, previous: SwarmRootRuntimeState | null) {
  assert.ok(state?.journal && previous);
  assert.deepEqual(state, { ...previous, journal: state.journal });
  assert.equal(state.journal.events.at(-1)?.kind, "binding_reverted");
  assert.ok(state.journal.seq > (previous.journal?.seq ?? 0));
  assert.deepEqual(state.journal.events.slice(0, previous.journal?.events.length ?? 0), previous.journal?.events ?? []);
}
import { createRosterTool, resolveAgentLiveRosterSnapshot } from "../tools.ts";
import { SwarmWatchdogScheduler } from "../swarm-watchdog.ts";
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
    ok: true, runId: result.runId, tasks: taskIds.map(taskId => ({ taskId, roleId, isolation: "inherit" })),
  });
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
  const helperPlan = success(await dispatch(child, lead));
  assert.equal(helperPlan.tasks[0].parentTaskId, "lead");
  assert.equal(helperPlan.tasks[0].allowLeadSpawn, false);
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
  assert.equal(summary.recentMessages[0].body.length, 300);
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

test("legacy snapshots and changes redact historical plural targets before dropping recipient fields", async t => {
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
  assert.deepEqual(summary.recentMessages.map(message => message.body), ["[REDACTED]", "[REDACTED]"]);
  assert.equal(Object.hasOwn(summary.recentMessages[0], "toTaskIds"), false);
  const page = await runtime.changes(paseo, {
    workspaceId: root.workspaceId, rootCommanderId, runId, generation, afterSeq: summary.eventSeq!,
  });
  assert.deepEqual(page?.recentMessages, summary.recentMessages);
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

test("detail and changes opt into the same verified membership and public messages at a single revision", async t => {
  const { runtime, paseo, dispatch, attach, board, state, rows } = await fixture(t);
  const batch = success(await dispatch(plan("a")));
  const agent = await attach(batch.dispatches[0], "worker");
  rows.push({ ...root, id: "forged", parentAgentId: root.id, labels: agent.labels });
  for (const [i, post] of [
    { body: "Hidden body" }, { body: "Hidden details", summary: "Published" },
    { body: "Hidden note", summary: "Hidden direct summary", toAgentId: agent.id },
    { contractKey: "api", contractValue: "Hidden contract value", messageKind: "contract" },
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
    "[REDACTED]", "Published", "[REDACTED]", "[REDACTED]",
  ]);
  assert.deepEqual(dashboard.messageRoutes.map(route => route.messageId), summary.recentMessages.map(item => item.messageId));
  assert.equal(dashboard.graph.rootAnnouncementCount, 2);
  assert.deepEqual(dashboard.graph.edges, [
    { fromAgentId: root.id, toAgentId: agent.id, count: 1, lastRevision: dashboard.messageRoutes[2].revision },
  ]);
  const detail = swarmBoardDetailOutputSchema.parse({ ok: true, found: true, board: summary, dashboard });
  assert.doesNotMatch(JSON.stringify(detail), /Hidden|Private instructions/);
  const query = { workspaceId: root.workspaceId, rootCommanderId: root.id, runId: batch.runId,
    generation: batch.generation, afterSeq: summary.eventSeq! };
  const legacy = await runtime.getWorkspaceBoardSnapshot(paseo, root.id);
  const previous = await runtime.changes(paseo, query);
  assert.ok(legacy && previous);
  assert.equal(Object.hasOwn(legacy, "dashboard"), false);
  assert.equal(Object.hasOwn(previous, "dashboard"), false);
  assert.deepEqual(legacy.summary.recentMessages.map(message => message.body), [
    "Hidden body", "Hidden details", "[REDACTED]", "[REDACTED]",
  ]);
  assert.equal(legacy.summary.contracts?.[0].summary, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify([legacy.summary, previous]), /Hidden contract value|Hidden note/);
  assert.deepEqual(previous.recentMessages, legacy.summary.recentMessages);
  rows.push({ ...root, id: "newcomer", parentAgentId: root.id });
  const page = swarmChangesOutputSchema.parse(await runtime.changes(paseo, { ...query, dashboardVersion: 1 }));
  assert.deepEqual(page.events, []);
  assert.equal(page.revision, summary.revision);
  assert.deepEqual(page.recentMessages, summary.recentMessages);
  assert.deepEqual(page.dashboard?.graph, dashboard.graph);
  assert.deepEqual(page.dashboard?.members, dashboard.members);
  assert.deepEqual(page.dashboard?.otherAgents.map(agent => agent.agentId), ["newcomer"]);
  assert.doesNotMatch(JSON.stringify(page), /Hidden|Private instructions/);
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

test("dispatch gate requires authorization for detached team labels and metadata only in enabled scopes", async t => {
  const { runtime, paseo, env } = await fixture(t);
  const detached = { ...childOpen(), labels: {}, cwd: root.cwd };
  const check = (patch: Partial<SwarmOpenRequest>) => runtime.checkOpenDispatchGate(paseo, { ...detached, ...patch });
  const markerSets: Record<string, string>[] = [
    { [LABEL_KEYS.role]: "backend" }, { [LABEL_KEYS.preset]: "default" },
    { [METADATA_KEYS.presetId]: "default" }, { "'paseo-team-manager.presetId'": "default" },
    { '"paseo-team-manager.preset"': "default" }, { "'paseo-team-manager.role'": "backend" },
    { [SWARM_LABEL_KEYS.dispatchId]: "unknown" }, { '"paseo-team-manager.swarm-extra"': "x" },
    { [SWARM_TICKET_LABEL_KEY]: "x" },
  ];
  for (const markers of markerSets) {
    assert.equal(await check({ labels: markers }), "require-authorization");
    assert.equal(await check({ metadata: markers }), "require-authorization");
  }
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

test("deactivation clears scheduler, drains without terminating owners, and emits reset", async t => {
  const watchdog = new SwarmWatchdogScheduler({ evaluateRoot: async () => null });
  const clear = t.mock.method(watchdog, "clearAll");
  const { env, dispatch, board, attach, runtime, state, rows } = await fixture(t, 3, { watchdog });
  const worker = await attach(success(await dispatch(plan("x"))).dispatches[0], "worker");
  success(await board(claim("x"), worker));
  const events: SwarmUpdatesEvent[] = [];
  runtime.subscribeUpdates({}, event => events.push(event));
  const prev = env.settings;
  env.settings = { ...prev, swarmMode: { ...prev.swarmMode, enabled: false } };
  await runtime.onSettingsChanged(env.settings, prev);
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(state().board.status, "draining");
  assert.ok(events.some(event => event.reason === "reset"));
  assert.equal(rows[1].status, "running");
  denied(await dispatch(plan("y")), "SWARM_INACTIVE");
  success(await board({ action: "update", operationId: "finish", taskId: "x", status: "done", evidence: "ok", expectedVersion: 2 }, worker));
  success(await board({ action: "complete_run", operationId: "complete", expectedVersion: state().board.revision }));
  assert.equal(state().board.status, "completed");
  assert.deepEqual(runtime.getAllProtectedAgentIds(), new Set());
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

test("empty Root watermarks survive older in-flight scans and are reclaimed on the last return", async t => {
  const { runtime, rows, paseo, dispatch, board } = await fixture(t);
  const startScan = barrier();
  const returnScan = barrier();
  const list = paseo.agents.list.bind(paseo.agents);
  t.mock.method(paseo.agents, "list", async () => {
    startScan.signal();
    await returnScan.ready;
    return list();
  }, { times: 1 });
  const stale = dispatch(plan("old"));
  await startScan.ready;
  denied(await board({ action: "read" }), "ROOT_NOT_FOUND");
  await runtime.pruneExpired();
  assert.equal(runtime["lastCommittedScanSeq"].size, 1);
  returnScan.signal();
  denied(await stale, "VERSION_CONFLICT");
  assert.equal(runtime["lastCommittedScanSeq"].size, 0);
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
  assert.equal(cold["lastCommittedScanSeq"].get(key), staged.scanSeq);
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
