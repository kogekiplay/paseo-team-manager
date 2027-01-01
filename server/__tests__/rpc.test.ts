import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import { describeHostQaLanes } from "../../shared/freefall-qa.ts";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  archiveStaleSubagentsRpc, clearSessionOverridesRpc, getRosterCallDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc,
  reloadIdleSessionsRpc, WorkspaceTeamAgentSchema, getDesktopQaStatusRpc, refreshDesktopQaRpc, getProviderCatalogRpc,
  getSwarmBoardDetailRpc, getSwarmChangesRpc, getSwarmEventsRpc, swarmUpdatesSubscription, type SwarmUpdatesEvent,
  getSwarmPoolDetailRpc, mutateSwarmPoolRpc, decideSwarmPoolRpc, SwarmDashboardProjectionV1Schema, SwarmPoolProjectionSchema,
  swarmDirectoryUpdatesSubscription, type SwarmDirectoryUpdatesEvent, workspaceBadgesSubscription,
  type WorkspaceSwarmFileClaimSummary, type ProviderCatalogEntry, type RosterCallDetailInput,
} from "../../shared/contracts.ts";
import { extractEmbeddedRosterOutput, RosterSnapshotSchema } from "../../shared/roster-timeline.ts";
import {
  DEFAULT_TEAM_SETTINGS, getMemberModelSpecs, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings, TeamPresetSchema,
} from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import {
  detectSensitiveSwarmSecret, isSafeSwarmPublicId, isSafeSwarmPublicText, normalizeSwarmClaimPath, sanitizeSwarmPublicSummary,
} from "../../shared/swarm-plan.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import { createRosterHistory } from "../roster-history.ts";
import { SwarmRuntimeService, type SwarmDispatch } from "../swarm-runtime.ts";
import { SwarmStore } from "../swarm-store.ts";
import { fetchProviderCatalogSnapshot, handlePreviewCommanderPrompt, handleProviderControls, handleRosterCallDetail, handleWorkspaceTeamState, registerTeamRpcs } from "../rpc.ts";
import { createRosterTool } from "../tools.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

const homeDir = "/Users/tester";
const cwd = `${homeDir}/project`;
const agentId = "commander";
const recordedAt = "2026-12-01T10:00:00.000Z";
const savedSnapshot = RosterSnapshotSchema.parse({
  enabled: true, presetId: "old-settings", presetName: "Old settings", agents: [],
  members: [{
    roleId: "advisor", name: "Advisor", enabled: true, status: "explicit",
    configuredProvider: "claude", configuredModel: "claude-sonnet", provider: "claude", model: "claude-sonnet",
    poolModels: [
      { provider: "claude", model: "claude-sonnet", thinkingOptionId: "high" },
      { provider: "codex", model: "gpt-5.4", modeId: "auto", features: { service_tier: "default" } },
    ],
  }],
});
const settings = {
  getSettings: () => DEFAULT_TEAM_SETTINGS, waitReady: async () => {},
  isReady: () => true, getStatus: () => "ready" as const,
};
const unusedPaseo = {} as HostPaseoApi;

test("the preview RPC round-trips manual pools and capacity and fills older summary defaults", () => {
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const draft = TeamPresetSchema.parse({ ...preset, members: [{
    ...preset.members[0], provider: "claude", model: "claude-sonnet", thinkingOptionId: "high",
    additionalModels: [{ provider: "codex", model: "gpt-5.4", modeId: "auto" }],
  }] });
  const input = previewCommanderPromptRpc.input.parse({ preset: draft });
  const output = previewCommanderPromptRpc.output.parse(handlePreviewCommanderPrompt(input, DEFAULT_TEAM_SETTINGS, homeDir));
  assert.deepEqual(output.resolvedMembers[0].poolModels, getMemberModelSpecs(draft.members[0]));
  assert.equal(output.resolvedMembers[0].maxConcurrency, 2);
  assert.match(output.commanderPrompt, /- 候选 2：`\{"provider":"codex\/gpt-5\.4","settings":\{"modeId":"auto"\}\}`/);
  const { poolModels: _poolModels, maxConcurrency: _maxConcurrency, ...legacy } = output.resolvedMembers[0];
  const { resolvedMembers: [parsed] } = previewCommanderPromptRpc.output.parse({ ...output, resolvedMembers: [legacy] });
  assert.deepEqual(parsed.poolModels, []);
  assert.equal(parsed.maxConcurrency, 1);
});

test("prompt previews use the host Freefall setting unless a draft explicitly overrides it in either direction", () => {
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  for (const hostValue of [false, true]) {
    const values = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled: hostValue });
    for (const draft of [{}, { preset, enableFreefallMcp: !hostValue }]) {
      const enabled = draft.enableFreefallMcp ?? hostValue;
      for (const [roleId, heading] of [
        ["qa", "### 桌面操作"], ["frontend", "### 桌面观察"], ["devops", "### 桌面观察"], ["backend", null],
      ] as const) {
        const input = previewCommanderPromptRpc.input.parse({ ...draft, roleId });
        const { commanderPrompt, rolePrompt } = handlePreviewCommanderPrompt(input, values, homeDir, [], "darwin");
        assert.equal(commanderPrompt.includes("### 桌面操作（Freefall MCP）"), enabled);
        assert.ok(rolePrompt);
        if (enabled && heading) assert.ok(rolePrompt.includes(`${heading}（Freefall MCP）`), roleId);
        else assert.doesNotMatch(rolePrompt, /freefall/i);
      }
      assert.equal(values.enableFreefallMcp, hostValue);
    }
  }
  assert.equal(handlePreviewCommanderPrompt({ enableFreefallMcp: true }, DEFAULT_TEAM_SETTINGS, homeDir, [], "darwin").rolePrompt, null);
  assert.throws(() => previewCommanderPromptRpc.input.parse({ enableFreefallMcp: "false" }));
});

test("draft commander and QA previews follow the connected host platform", () => {
  const input = previewCommanderPromptRpc.input.parse({ roleId: "qa", desktopQA: { enabled: true } });
  for (const hostPlatform of ["darwin", "win32", "linux", "other"] as const) {
    const lanes = describeHostQaLanes(hostPlatform);
    const result = handlePreviewCommanderPrompt(input, DEFAULT_TEAM_SETTINGS, homeDir, [], hostPlatform);
    const { commanderPrompt, rolePrompt } = previewCommanderPromptRpc.output.parse(result);
    assert.ok(commanderPrompt.includes(lanes.commanderLine));
    assert.ok(rolePrompt?.includes(lanes.qaOperatorLead));
    assert.ok(commanderPrompt.includes(lanes.scoringChannels));
    assert.ok(rolePrompt?.includes(lanes.scoringChannels));
    const off = handlePreviewCommanderPrompt({ roleId: "qa" }, DEFAULT_TEAM_SETTINGS, homeDir, [], hostPlatform);
    assert.doesNotMatch(off.commanderPrompt + off.rolePrompt, /bsk\/Playwright|simctl|Freefall|WinAppDriver|AT-SPI/);
  }
});

test("the registered RPC returns a recorded snapshot without accessing settings, catalog, or the agent", async () => {
  const history = createRosterHistory();
  const completedAtMs = Date.parse(recordedAt);
  history.record(agentId, { startedAtMs: completedAtMs - 200, completedAtMs, snapshot: savedSnapshot });
  const handlers = new Map<string, (input: RosterCallDetailInput, context: { paseo: HostPaseoApi }) => unknown>();
  const server = {
    handle: (rpc: { name: string }, handler: NonNullable<ReturnType<typeof handlers.get>>) => handlers.set(rpc.name, handler),
  } as unknown as Pick<PluginServerContext, "handle">;
  registerTeamRpcs(server, {
    getSettings: () => assert.fail("recorded lookup read settings"),
    waitReady: async () => assert.fail("recorded lookup waited for settings"),
    isReady: () => assert.fail("recorded lookup checked settings"),
  }, homeDir, undefined, history);
  const handle = handlers.get(getRosterCallDetailRpc.name);
  assert.ok(handle);
  const expected = { found: true, source: "recorded", error: null, recordedAt, snapshot: savedSnapshot };
  for (const timestamp of [recordedAt, undefined]) {
    const input = getRosterCallDetailRpc.input.parse({ agentId, callId: "call", timestamp });
    assert.deepEqual(getRosterCallDetailRpc.output.parse(await handle(input, { paseo: unusedPaseo })), expected);
  }
  assert.equal(getRosterCallDetailRpc.input.safeParse({ agentId, callId: "" }).success, false);
});

test("workspace panel includes only locally parented worktree children and computes each parent's drift", async () => {
  const featureOverrides = { backend: { provider: "codex", model: "parent-one-model" } };
  const worktree = { workspaceId: "other", cwd: `${cwd}-worktree` };
  const agent = (id: string, fields: Partial<HostAgent> = {}) => ({
    id, cwd, workspaceId: "workspace", provider: "codex", labels: {}, title: id, model: "old",
    currentModeId: null, updatedAt: recordedAt, status: "idle" as const, ...fields,
  });
  const child = (id: string, parentId: string, fields: Partial<HostAgent> = {}) => agent(id, {
    labels: { [PARENT_AGENT_ID_LABEL]: parentId, [LABEL_KEYS.role]: "backend" }, ...fields,
  });
  const oneRemote = child("one-child-elsewhere", "one", worktree);
  const entries = [
    agent("one", { metadata: { [METADATA_KEYS.memberOverrides]: featureOverrides } }),
    agent("two", { cwd: `${cwd}/alt`, metadata: { [METADATA_KEYS.memberOverrides]: { backend: { provider: "claude", model: "parent-two-model" } } } }),
    agent("closed", { status: "closed" }),
    agent("background", { background: true }),
    agent("archived", { archivedAt: recordedAt }),
    agent("other-workspace", worktree),
    child("one-child", "one"),
    child("two-child", "two"),
    oneRemote,
    child("two-child-elsewhere", "two", worktree),
    child("outside-child", "other-workspace", worktree),
    child("outside-grandchild", "one-child", worktree),
    child("outside-closed", "one", { ...worktree, status: "closed" }),
    child("outside-archived", "one", { ...worktree, archivedAt: recordedAt }),
    child("orphan", "other-workspace"),
    child("closed-child", "closed"),
  ];
  const parentQueries: string[] = [];
  const paseo = {
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: cwd }) }) },
    agents: {
      ref: (id: string) => ({ refresh: async () => ({ agent: entries.find((item) => item.id === id) }) }),
      list: async (options?: HostAgentListOptions) => {
        const parentId = options?.filter?.labels?.[PARENT_AGENT_ID_LABEL];
        if (parentId) parentQueries.push(parentId);
        // Return unfiltered and duplicate entries so the handler must enforce its own scope.
        return { entries: [...entries, oneRemote].map((agent) => ({ agent })), pageInfo: { nextCursor: null } };
      },
    },
  } as unknown as HostPaseoApi;
  const scopes = new Set<string | undefined>();
  const getState = async (agentId?: string) => getWorkspaceTeamStateRpc.output.parse(await handleWorkspaceTeamState(
    { workspaceId: "workspace", agentId }, paseo, DEFAULT_TEAM_SETTINGS, homeDir, async (directory) => {
      scopes.add(directory);
      return [];
    },
  ));
  const multiple = await getState();
  assert.equal(multiple.cwd, cwd);
  assert.equal(multiple.activeCommanderId, null);
  assert.deepEqual(multiple.sessionMemberOverrides, {});
  assert.deepEqual(scopes, new Set([cwd, `${cwd}/alt`]));
  assert.deepEqual(parentQueries, ["one", "two"]);
  const view = (id: string) => multiple.agents.find(({ agentId }) => agentId === id);
  assert.equal(view("one-child")?.syncStatus, "update-in-place");
  assert.equal(view("one-child")?.targetProviderModel, "codex/parent-one-model");
  assert.equal(view("two-child")?.syncStatus, "replace-provider");
  assert.equal(view("two-child")?.targetProviderModel, "claude/parent-two-model");
  assert.equal(view("orphan")?.syncStatus, undefined);
  assert.equal(view("closed-child")?.syncStatus, undefined);
  const remote = view("one-child-elsewhere");
  assert.equal(remote?.syncStatus, "update-in-place");
  assert.equal(remote?.targetProviderModel, "codex/parent-one-model");
  assert.equal(remote?.isExternalWorktree, true);
  assert.equal(remote?.agentWorkspaceId, worktree.workspaceId);
  assert.equal(remote?.cwd, worktree.cwd);
  assert.equal(view("two-child-elsewhere")?.syncStatus, "replace-provider");
  assert.equal(view("one-child")?.isExternalWorktree, false);
  assert.equal(multiple.agents.filter(({ agentId }) => agentId === "one-child-elsewhere").length, 1);
  for (const id of ["other-workspace", "outside-child", "outside-grandchild", "outside-closed", "outside-archived"]) {
    assert.equal(view(id), undefined, id);
  }
  assert.equal(view("archived"), undefined);

  parentQueries.length = 0;
  const selected = await getState("one");
  assert.deepEqual(parentQueries, ["one"]);
  assert.deepEqual(selected.agents.filter(({ isExternalWorktree }) => isExternalWorktree).map(({ agentId }) => agentId), ["one-child-elsewhere"]);
  assert.equal(selected.agents.find(({ agentId }) => agentId === "one-child-elsewhere")?.syncStatus, "update-in-place");
  for (const requestedId of ["one-child", "other-workspace"]) {
    parentQueries.length = 0;
    const fallback = await getState(requestedId);
    assert.deepEqual(parentQueries, ["one", "two"]);
    assert.deepEqual(fallback.agents.filter(({ isExternalWorktree }) => isExternalWorktree).map(({ agentId }) => agentId),
      ["one-child-elsewhere", "two-child-elsewhere"]);
  }

  entries[1] = agent("two", { status: "closed" });
  const unique = await getState();
  assert.equal(unique.activeCommanderId, "one");
  assert.deepEqual(unique.sessionMemberOverrides, featureOverrides);
});

test("legacy workspace agent payloads receive the worktree defaults", () => {
  const view = {
    agentId, title: null, roleId: "advisor", presetId: "preset", parentAgentId: "parent",
    provider: "codex", model: null, modeId: null, thinkingOptionId: null, status: "idle",
    isCommander: false, background: false, updatedAt: recordedAt,
  };
  assert.deepEqual(WorkspaceTeamAgentSchema.parse(view), {
    ...view, agentWorkspaceId: null, cwd: null, isExternalWorktree: false,
  });
});

test("agent panel prefers the session directory even with an explicit workspace cwd", async () => {
  const agentCwd = `${cwd}/excluded/place`;
  const paseo = {
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: cwd }) }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
      ref: () => ({ refresh: async () => ({ agent: { id: agentId, workspaceId: "workspace", cwd: agentCwd } }) }),
    },
  } as unknown as HostPaseoApi;
  const values = parseTeamSettings({ excludedDirectories: [`${cwd}/excluded`] });
  const input = { workspaceId: "workspace", agentId };
  const panel = await handleWorkspaceTeamState(input, paseo, values, homeDir);
  assert.equal(panel.cwd, agentCwd);
  assert.equal(panel.effectiveEnabled, false);
  assert.equal(panel.decisionSource, "excluded-directory");
  assert.equal(panel.activeCommanderId, undefined);
  assert.equal((await handleWorkspaceTeamState({ ...input, cwd }, paseo, values, homeDir)).effectiveEnabled, false);
  assert.equal((await handleWorkspaceTeamState({ workspaceId: "workspace" }, paseo, values, homeDir)).cwd, cwd);
});

function registeredHandlers(getProtectedAgentIds?: () => ReadonlySet<string>,
    desktop?: Parameters<typeof registerTeamRpcs>[6], getSettings = settings.getSettings,
    catalogCache?: Parameters<typeof registerTeamRpcs>[3], swarmRuntime?: SwarmRuntimeService,
    runtime?: Parameters<typeof registerTeamRpcs>[8], serviceHost?: HostPaseoApi) {
  const handlers = new Map<string, (input: unknown, context: {
    paseo: HostPaseoApi; signal?: AbortSignal; push?: (event: SwarmUpdatesEvent) => Promise<void>;
    account?: { id: string; service: boolean; permissions: string[] };
    origin?: { agentId?: string; scheduleId?: string; sessionId?: string };
  }) => unknown>();
  type Contract = { name: string; input: { parse(value: unknown): unknown }; output?: { parse(value: unknown): unknown } };
  const server = {
    paseo: serviceHost,
    handle(rpc: Contract, handler: NonNullable<ReturnType<typeof handlers.get>>) {
      if (swarmRuntime && rpc.output) {
        const output = rpc.output;
        handlers.set(rpc.name, async (input, context) => output.parse(await handler(rpc.input.parse(input), context)));
      } else handlers.set(rpc.name, handler);
    },
  } as unknown as Pick<PluginServerContext, "handle">;
  const services = registerTeamRpcs(server, { ...settings, getSettings }, homeDir, catalogCache, undefined, getProtectedAgentIds,
    desktop, undefined, runtime, swarmRuntime);
  return Object.assign(handlers, { services });
}

test("registered workspace and preview RPCs resolve live Swarm settings, draft precedence and expiry", async (t) => {
  const now = Date.parse(recordedAt);
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = { ...commanderSnapshot(agentId, cwd), model: null, currentModeId: null, updatedAt: recordedAt };
  const child = { ...root, labels: { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "Backend" } };
  const entries = [
    root, { ...child, id: "local" }, { ...child, id: "worktree", workspaceId: "other" },
    { ...child, id: "starting", status: "initializing" }, { ...child, id: "idle", status: "idle" },
    { ...child, id: "background", background: true }, { ...child, id: "archived", archivedAt: recordedAt },
  ].map(agent => ({ agent }));
  let scanFailed = false;
  const paseo = {
    providers: swarmCatalogHost().paseo.providers,
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: cwd }) }) },
    agents: { list: async (options: HostAgentListOptions) => {
      if (options.filter?.labels && scanFailed) throw new Error("child listing unavailable");
      return { entries, pageInfo: { nextCursor: null } };
    } },
  } as unknown as HostPaseoApi;
  let values = DEFAULT_TEAM_SETTINGS;
  const handlers = registeredHandlers(undefined, undefined, () => values);
  const { v019Mode, v019State, v019Preview } = frozenRpcDecodersV0191AndV0192();
  const workspace = async () => {
    const raw = await handlers.get(getWorkspaceTeamStateRpc.name)!({ workspaceId: root.workspaceId, agentId }, { paseo });
    const state = getWorkspaceTeamStateRpc.output.parse(raw);
    const { swarmEnforceDispatch, swarmDispatchStyle, dashboardVersion, poolProjectionVersion,
      reviewRulingsSupported, liveRefresh, ...legacy } = state;
    assert.equal(reviewRulingsSupported, true);
    assert.deepEqual(v019State.parse(JSON.parse(JSON.stringify(raw))), JSON.parse(JSON.stringify(legacy)));
    return state;
  };
  const preview = async (draft: unknown = {}) => {
    const raw = await handlers.get(previewCommanderPromptRpc.name)!(previewCommanderPromptRpc.input.parse(draft), { paseo });
    const { swarmEnforceDispatch, swarmDispatchStyle, ...legacy } = previewCommanderPromptRpc.output.parse(raw);
    assert.deepEqual(v019Preview.parse(JSON.parse(JSON.stringify(raw))), JSON.parse(JSON.stringify(legacy)));
    return { ...legacy, swarmEnforceDispatch, swarmDispatchStyle };
  };
  const baseline = await preview();
  assert.equal(baseline.swarmEnforceDispatch, true);
  assert.equal(baseline.swarmDispatchStyle, "balanced");
  assert.equal((await workspace()).swarmDispatchStyle, "balanced");
  assert.equal((await workspace()).swarmEnforceDispatch, true);
  assert.equal(v019Mode.safeParse({ ...baseline.swarmMode, enforceSwarmDispatch: true }).success, false);
  assert.partialDeepStrictEqual(baseline.swarmMode, { enabled: false, active: false, expired: false });
  const { swarmMode: _swarmMode, catalogFresh: _fresh, catalogVersion: _version, ...legacy } = baseline;
  assert.deepEqual(previewCommanderPromptRpc.output.parse(legacy), legacy);
  assert.partialDeepStrictEqual((await workspace()).swarmMode, { enabled: false, active: false, expired: false });
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: 2, multiplier: 4 });
  values = { ...values, swarmMode: { ...swarmMode, enforceSwarmDispatch: false } };
  assert.equal((await workspace()).swarmEnforceDispatch, false);
  assert.equal((await preview()).swarmEnforceDispatch, false);
  values = { ...values, swarmMode };
  const state = await workspace();
  assert.equal(state.dashboardVersion, 1);
  const { enforceSwarmDispatch, ...legacyMode } = swarmMode;
  assert.equal(state.swarmEnforceDispatch, enforceSwarmDispatch);
  assert.deepEqual(state.swarmMode, { ...legacyMode, maxDepth: 2, active: true, expired: false, remainingMs: 7_200_000 });
  assert.equal(state.activePreset.members[0].maxConcurrency, 2);
  assert.equal(Object.hasOwn(state, "swarmCapacity"), false);
  assert.partialDeepStrictEqual(state.resolvedMembers[0], {
    baseMaxConcurrency: 2, maxConcurrency: 8, runningCount: 3, idleCount: 1, availableSlots: 5,
  });
  const active = await preview();
  assert.deepEqual(active.swarmMode, state.swarmMode);
  assert.match(active.commanderPrompt, /backend 并行 8[\s\S]*### Swarm 并行模式/);
  assert.partialDeepStrictEqual(active.resolvedMembers[0], { baseMaxConcurrency: 2, maxConcurrency: 8 });
  assert.deepEqual(await preview({ swarmMode: { enabled: false } }), baseline);
  const draft = await preview({ swarmMode: { enabled: true, concurrencyMode: "target", targetConcurrency: 128, durationHours: null } });
  assert.deepEqual(draft.swarmMode, {
    autoDispatch: true, peerWake: true,
    enabled: true, active: true, expired: false, concurrencyMode: "target", multiplier: 4, targetConcurrency: 128, maxDepth: 2,
    providers: [], providerPolicy: "filter", durationHours: null, activatedAt: null, expiresAt: null, remainingMs: null,
  });
  assert.match(draft.commanderPrompt, /backend 并行 128[\s\S]*总上限 128，手动关闭/);
  assert.partialDeepStrictEqual(draft.resolvedMembers[0], { baseMaxConcurrency: 2, maxConcurrency: 128 });
  assert.equal(previewCommanderPromptRpc.input.safeParse({ swarmMode: { targetConcurrency: 129 } }).success, false);
  t.mock.timers.tick(7_200_000);
  const expired = await workspace();
  assert.deepEqual(expired.swarmMode, { ...legacyMode, maxDepth: 2, active: false, expired: true, remainingMs: null });
  assert.partialDeepStrictEqual(expired.resolvedMembers[0], {
    baseMaxConcurrency: 2, maxConcurrency: 2, runningCount: 3, availableSlots: 0,
  });
  assert.deepEqual(await preview(), { ...baseline, swarmMode: expired.swarmMode });
  scanFailed = true;
  assert.equal((await workspace()).resolvedMembers[0].availableSlots, undefined);
});

test("workspace Swarm target counts direct foreground children across presets and fails closed on an unreadable scan", async () => {
  const root = { ...commanderSnapshot(agentId, cwd), model: null, currentModeId: null, updatedAt: recordedAt };
  const child = { ...root, labels: { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "qa" } };
  const entries = [
    root, { ...child, id: "busy" }, { ...child, id: "ready", status: "idle" },
    { ...child, id: "retired", workspaceId: "elsewhere", status: "initializing",
      labels: { ...child.labels, [LABEL_KEYS.role]: "old-role", [LABEL_KEYS.preset]: "previous" } },
    { ...child, id: "background", background: true },
    { ...child, id: "other", labels: { ...child.labels, [PARENT_AGENT_ID_LABEL]: "another" } },
  ].map(agent => ({ agent }));
  let fail = false;
  const paseo = { agents: { list: async (options: HostAgentListOptions) => {
    if (fail && options.filter?.labels) throw new Error("child listing unavailable");
    return { entries, pageInfo: { nextCursor: null } };
  } } } as unknown as HostPaseoApi;
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, concurrencyMode: "target", targetConcurrency: 128,
  });
  const read = async (id = agentId) => getWorkspaceTeamStateRpc.output.parse(await handleWorkspaceTeamState(
    { agentId: id, workspaceId: root.workspaceId }, paseo, { ...DEFAULT_TEAM_SETTINGS, swarmMode }, homeDir, swarmCatalog,
  ));
  const state = await read();
  assert.deepEqual(state.swarmCapacity, {
    totalCap: 128, totalRunning: 2, totalIdle: 1, totalAvailableSlots: 126, capacityKnown: true,
  });
  assert.ok(state.resolvedMembers.every(member => member.availableSlots === 126));
  assert.equal(Object.hasOwn(await read("busy"), "swarmCapacity"), false);
  fail = true;
  const unknown = await read();
  assert.deepEqual(unknown.swarmCapacity, {
    totalCap: 128, totalRunning: 0, totalIdle: 0, totalAvailableSlots: 0, capacityKnown: false,
  });
  assert.ok(unknown.resolvedMembers.every(member => member.availableSlots === undefined));
});

test("workspace and roster count untagged external children in the shared pool but exclude nested Commander trees", async () => {
  const root = { ...commanderSnapshot(agentId, cwd), model: null, currentModeId: null, updatedAt: recordedAt };
  const parent = { [PARENT_AGENT_ID_LABEL]: agentId };
  const backend = { ...root, id: "backend", labels: { ...parent, [LABEL_KEYS.role]: "backend" } };
  const entries = [
    root, backend,
    { ...backend, id: "retired", labels: { ...parent, [LABEL_KEYS.role]: "old-role", [LABEL_KEYS.preset]: "old-preset" } },
    { ...root, id: "untagged", labels: parent, workspaceId: "worktree", cwd: cwd + "-worktree", status: "initializing" },
    { ...root, id: "nested", labels: { ...parent, [LABEL_KEYS.kind]: "commander" } },
    { ...backend, id: "nested-child", labels: { ...backend.labels, [PARENT_AGENT_ID_LABEL]: "nested" } },
    { ...backend, id: "background", background: true }, { ...backend, id: "archived", archivedAt: recordedAt },
    { ...backend, id: "closed", status: "closed" },
  ].map(agent => ({ agent }));
  const paseo = { agents: {
    ref: () => ({ refresh: async () => ({ agent: root }) }),
    list: async () => ({ entries, pageInfo: { nextCursor: null } }),
  } } as unknown as HostPaseoApi;
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, concurrencyMode: "target", targetConcurrency: 3,
  });
  const values = { ...DEFAULT_TEAM_SETTINGS, swarmMode };
  const state = getWorkspaceTeamStateRpc.output.parse(await handleWorkspaceTeamState(
    { agentId, workspaceId: root.workspaceId }, paseo, values, homeDir,
  ));
  const roster = await createRosterTool(() => values, homeDir).execute({}, {
    agent: root, notifications, paseo, signal: new AbortController().signal,
  });
  const snapshot = extractEmbeddedRosterOutput(roster).snapshot;
  assert.ok(snapshot);
  const full = { totalCap: 3, totalRunning: 3, totalIdle: 0, totalAvailableSlots: 0, capacityKnown: true };
  assert.deepEqual(state.swarmCapacity, full);
  assert.deepEqual(snapshot.swarmCapacity, full);
  assert.match(roster.text ?? "", /运行中 3\/3 · 待命 0 · 剩余总槽位 0/);
  assert.partialDeepStrictEqual(state.agents.find(agent => agent.agentId === "untagged"),
    { roleId: null, isExternalWorktree: true, status: "initializing" });
  assert.deepEqual(snapshot.agents.map(agent => agent.agentId), ["backend", "retired"]);
  assert.ok(roster.structuredContent && !Object.hasOwn(roster.structuredContent, "poolAgents"));
  for (const members of [state.resolvedMembers, snapshot.members]) {
    assert.ok(members.every(member => member.availableSlots === 0));
    for (const member of members) assert.equal(member.runningCount, member.roleId === "backend" ? 1 : 0);
  }
});

test("workspace and roster keep role conflicts out of backend counts while sharing Swarm slots", async () => {
  const root = { ...commanderSnapshot(agentId, cwd), model: null, currentModeId: null, updatedAt: recordedAt };
  const labels = { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "backend", [LABEL_KEYS.kind]: "commander" };
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const members = preset.members.map(member => member.roleId === "backend"
    ? { ...member, provider: "codex", model: "gpt-6.3-astra", maxConcurrency: 1 } : member);
  for (const enabled of [false, true]) {
    const swarmMode = buildSwarmModeTogglePatch(undefined, enabled, {
      concurrencyMode: "target", targetConcurrency: 2, durationHours: null,
    });
    const values = { ...DEFAULT_TEAM_SETTINGS, presets: [{ ...preset, members }], swarmMode };
    const conflicts = (enabled ? ["running"] : ["running", "idle"]).map(status => ({ ...root, labels, status, id: status }));
    const paseo = { agents: {
      ref: () => ({ refresh: async () => ({ agent: root }) }),
      list: async () => ({ entries: [root, ...conflicts].map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
    } } as unknown as HostPaseoApi;
    const state = getWorkspaceTeamStateRpc.output.parse(await handleWorkspaceTeamState(
      { agentId, workspaceId: root.workspaceId }, paseo, values, homeDir,
    ));
    const roster = await createRosterTool(() => values, homeDir).execute({}, {
      agent: root, notifications, paseo, signal: new AbortController().signal,
    });
    const snapshot = extractEmbeddedRosterOutput(roster).snapshot;
    assert.ok(snapshot);
    assert.deepEqual(snapshot.agents, []);
    assert.equal(state.agents.filter(view => view.sessionKind === "conflict" && view.roleId === "backend").length, conflicts.length);
    for (const rows of [state.resolvedMembers, snapshot.members]) {
      assert.partialDeepStrictEqual(rows.find(member => member.roleId === "backend"), {
        maxConcurrency: enabled ? 2 : 1, runningCount: 0, idleCount: 0, availableSlots: 1,
      });
    }
    const expected = enabled
      ? { totalCap: 2, totalRunning: 1, totalIdle: 0, totalAvailableSlots: 1, capacityKnown: true }
      : undefined;
    assert.deepEqual(state.swarmCapacity, expected);
    assert.deepEqual(snapshot.swarmCapacity, expected);
  }
});

test("roster tool, live fallback and recorded history share the timed target's ISO deadline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(recordedAt) });
  const root = commanderSnapshot(agentId, cwd);
  const paseo = { agents: {
    ref: () => ({ refresh: async () => ({ agent: root }) }),
    list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
  } } as unknown as HostPaseoApi;
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { concurrencyMode: "target", durationHours: 2 });
  const getSettings = () => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode });
  const history = createRosterHistory();
  const tool = createRosterTool(getSettings, homeDir, undefined, history);
  const result = await tool.execute({}, { agent: root, notifications, paseo, signal: new AbortController().signal });
  const swarmExpiresAt = "2026-12-01T12:00:00.000Z";
  assert.partialDeepStrictEqual(result.structuredContent, { swarmExpiresAt });
  assert.equal(extractEmbeddedRosterOutput(result).snapshot?.swarmExpiresAt, swarmExpiresAt);
  const detail = async (timestamp?: string) => getRosterCallDetailRpc.output.parse(await handleRosterCallDetail(
    { agentId, timestamp }, paseo, { ...settings, getSettings }, homeDir, undefined, history,
  ));
  assert.partialDeepStrictEqual(await detail(), { source: "live-fallback", snapshot: { swarmExpiresAt } });
  t.mock.timers.tick(7_200_000);
  const expired = await detail();
  assert.ok(expired.snapshot && !Object.hasOwn(expired.snapshot, "swarmExpiresAt") && !Object.hasOwn(expired.snapshot, "swarmCapacity"));
  assert.partialDeepStrictEqual(await detail(recordedAt), { source: "recorded", snapshot: { swarmExpiresAt } });
});

function pauseHostRead() {
  let start!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<void>(resolve => { resume = resolve; });
  return { started, resume, wait() { start(); return pending; } };
}

const swarmCatalog: ProviderCatalogEntry[] = [
  {
    provider: "codex", label: "Codex", enabled: true, status: "ready", defaultModeId: "plan", modes: [], controls: [],
    models: [{ id: "gpt-6.3-astra", label: "Astra", thinkingOptions: [] }],
  },
  {
    provider: "antigravity", label: "Antigravity", enabled: true, status: "ready", defaultModeId: null, modes: [], controls: [],
    models: [{ id: "gemini-4-neon", label: "Neon", thinkingOptions: [] }],
  },
];

function swarmCatalogHost() {
  const root = { ...commanderSnapshot(agentId, cwd), model: null, currentModeId: null, updatedAt: recordedAt };
  let invalidate!: () => void;
  const host = {
    read: async () => swarmCatalog,
    invalidate: () => invalidate(),
    root,
    paseo: {
      providers: {
        subscribe(callback: () => void) { invalidate = callback; return () => {}; },
        refresh: async () => ({ acknowledged: true }),
        snapshot: async () => ({ entries: await host.read(), generatedAt: recordedAt }),
        listControls: async () => ({ controls: [] }),
      },
      agents: {
        list: async () => ({ entries: [{ agent: root }], pageInfo: { nextCursor: null } }),
        ref: () => ({ refresh: async () => ({ agent: root }) }),
      },
    } as unknown as HostPaseoApi,
  };
  return host;
}

test("catalog RPC preserves host aliases, hidden compatibility rows and providers without aliases", async () => {
  const host = swarmCatalogHost();
  const [entry, legacy] = swarmCatalog;
  const alias = "claude-fable-5[1m]";
  const models = [
    { id: "claude-fable-5", aliases: [alias], label: "Fable 5", thinkingOptions: [] },
    { id: alias, isSelectable: false, label: "Fable 5", thinkingOptions: [] },
  ];
  host.read = async () => [{ ...entry, provider: "claude", models }, legacy];
  const catalog = getProviderCatalogRpc.output.parse({ homeDir, ...await fetchProviderCatalogSnapshot(host.paseo) });
  assert.deepEqual(catalog.providers[0].models, models);
  assert.deepEqual(catalog.providers[1].models, legacy.models);
});

test("discovery failures fall back to a second snapshot or the initial ready providers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = swarmCatalogHost();
  const loading = { ...swarmCatalog[1], status: "loading" as const };
  let reads = 0;
  host.read = async () => {
    reads++;
    if (reads === 2) return [swarmCatalog[0]];
    if (reads === 4) throw new Error("snapshot unavailable");
    return [swarmCatalog[0], loading];
  };
  let waits = 0;
  host.paseo.providers.waitForReady = async () => {
    if (++waits === 1) throw new Error("discovery failed");
    return new Promise<never>(() => {});
  };
  const read = () => fetchProviderCatalogSnapshot(host.paseo, { cwd, waitReadyTimeoutMs: 5 });
  const recovered = await read();
  assert.deepEqual(recovered.providers.map(item => item.provider), ["codex"]);
  const pending = read();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5);
  const fallback = await pending;
  assert.equal(reads, 4);
  assert.equal(waits, 2);
  assert.partialDeepStrictEqual(fallback.providers[0], { provider: "codex", status: "ready", models: swarmCatalog[0].models });
  assert.equal(fallback.providers[1].status, "loading");
});

test("catalog skips discovery for legacy hosts, disabled providers and zero wait budgets", async () => {
  const host = swarmCatalogHost();
  const loading = { ...swarmCatalog[0], status: "loading" as const };
  host.read = async () => [loading];
  assert.equal((await fetchProviderCatalogSnapshot(host.paseo)).providers[0].status, "loading");
  let waits = 0;
  host.paseo.providers.waitForReady = async () => { waits++; throw new Error("unexpected wait"); };
  await fetchProviderCatalogSnapshot(host.paseo, { waitReadyTimeoutMs: 0 });
  host.read = async () => [{ ...loading, enabled: false }];
  await fetchProviderCatalogSnapshot(host.paseo);
  assert.equal(waits, 0);
});

test("an already aborted catalog read never calls the provider host", async (t) => {
  const { paseo } = swarmCatalogHost();
  const refresh = t.mock.method(paseo.providers, "refresh");
  const snapshot = t.mock.method(paseo.providers, "snapshot");
  const controller = new AbortController();
  controller.abort();
  for (const force of [true, false]) {
    await assert.rejects(fetchProviderCatalogSnapshot(paseo, { refresh: force, signal: controller.signal }), { name: "AbortError" });
  }
  assert.equal(refresh.mock.callCount(), 0);
  assert.equal(snapshot.mock.callCount(), 0);
});

test("hung controls only time out in the catalog and preserve other providers and the independent controls RPC", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { paseo } = swarmCatalogHost();
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const slow = pauseHostRead();
  const controls = [{ type: "toggle", key: "plan", label: "Plan", defaultValue: true }];
  Object.assign(paseo.providers, {
    listControls: async ({ provider }: { provider: string }) => {
      if (provider.startsWith("antigravity/")) await slow.wait();
      return { controls };
    },
  });
  const pending = cache.ensureFreshDetailed(paseo, { cwd });
  const raw = cache.refresh(paseo, { cwd });
  await slow.started;
  const direct = handleProviderControls({ provider: "antigravity", model: "gemini-4-neon", cwd }, paseo, homeDir);
  t.mock.timers.tick(4999);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache.getCachedProviders(cwd), []);
  t.mock.timers.tick(1);
  const read = await pending;
  assert.equal((await raw).incomplete, true);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(await raw)), "incomplete"), false);
  assert.equal(read.fresh, true);
  assert.deepEqual(read.providers[0].controls, controls);
  assert.partialDeepStrictEqual(read.providers[1], {
    provider: "antigravity", models: swarmCatalog[1].models, controls: [], error: "Timed out loading provider controls.",
  });
  slow.resume();
  assert.deepEqual((await direct).controls, controls);
  assert.deepEqual(cache.getCachedProviders(cwd)[1].controls, []);
  const recovered = await cache.refreshDetailed(paseo, { cwd });
  assert.equal(recovered.version, "0:2");
  assert.equal(read.fresh, false);
  assert.deepEqual(recovered.providers[1].controls, controls);
  assert.equal((await cache.refresh(paseo, { cwd })).providers, recovered.providers);
});

function queueInvalidationHost() {
  const { paseo, root, invalidate } = swarmCatalogHost();
  const child = {
    ...root, id: "child", model: "gpt-6.3-astra",
    labels: { [PARENT_AGENT_ID_LABEL]: root.id, [LABEL_KEYS.role]: "backend" },
  };
  Object.assign(paseo.agents, {
    list: async () => ({ entries: [{ agent: root }, { agent: child }], pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({
      refresh: async () => ({ agent: id === root.id ? root : child }),
      queue: { list: async () => { invalidate(); return { held: false, items: [] }; } },
    }),
  });
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    providers: ["codex"], concurrencyMode: "target", targetConcurrency: 128, durationHours: null,
  });
  return { paseo, root, getSettings: () => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }) };
}

test("live roster rechecks scoped Swarm after provider invalidation during the child queue scan", async (t) => {
  const { paseo, root, getSettings } = queueInvalidationHost();
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const reads = t.mock.method(cache, "ensureFreshDetailed");
  const tool = createRosterTool(getSettings, homeDir, cache);
  const result = await tool.execute({}, { notifications, agent: root, paseo, signal: new AbortController().signal });
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[1]), [{ cwd }, { cwd, timeoutMs: 2000 }]);
  assert.partialDeepStrictEqual(result.structuredContent, {
    swarmCapacity: { totalCap: 128, totalRunning: 1, totalAvailableSlots: 127, capacityKnown: true },
    members: [{ roleId: "backend", maxConcurrency: 128, runningCount: 1, availableSlots: 127 }],
  });
  assert.match(result.text ?? "", /Swarm 总并发：运行中 1\/128/);
  assert.doesNotMatch(result.text ?? "", /暂未生效/);
});

for (const rpc of [getWorkspaceTeamStateRpc, getRosterCallDetailRpc]) {
  test(`${rpc.name} recovers scoped capacity after a provider update during queue inspection`, async (t) => {
    const { paseo, root, getSettings } = queueInvalidationHost();
    const cache = createProviderCatalogCache(homeDir);
    t.after(() => cache.dispose());
    const reads = t.mock.method(cache, "ensureFreshDetailed");
    const handlers = registeredHandlers(undefined, undefined, getSettings, cache);
    const result = await handlers.get(rpc.name)!(rpc.input.parse({ agentId, workspaceId: root.workspaceId }), { paseo });
    assert.deepEqual(reads.mock.calls.map(call => call.arguments[1]), [{ cwd }, { cwd, timeoutMs: 2000 }]);
    const swarmCapacity = { totalCap: 128, totalRunning: 1, totalAvailableSlots: 127, capacityKnown: true };
    const backend = { roleId: "backend", maxConcurrency: 128, runningCount: 1, availableSlots: 127 };
    if (rpc === getWorkspaceTeamStateRpc) {
      assert.partialDeepStrictEqual(getWorkspaceTeamStateRpc.output.parse(result), {
        catalogFresh: true, catalogVersion: "1:2", swarmCapacity, resolvedMembers: [backend],
      });
    } else {
      assert.partialDeepStrictEqual(getRosterCallDetailRpc.output.parse(result), {
        source: "live-fallback", snapshot: { swarmCapacity, members: [backend] },
      });
    }
  });
}

test("the preview rechecks a catalog invalidated between the cache read and prompt rendering", async (t) => {
  const { paseo, invalidate } = swarmCatalogHost();
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const original = cache.ensureFreshDetailed;
  const reads = t.mock.method(cache, "ensureFreshDetailed", async (...[api, options]: Parameters<typeof original>) => {
    const catalog = await original(api, options);
    if (!options?.timeoutMs) invalidate();
    return catalog;
  });
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    providers: ["codex"], concurrencyMode: "target", targetConcurrency: 128, durationHours: null,
  });
  const handlers = registeredHandlers(undefined, undefined, () => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }), cache);
  const result = previewCommanderPromptRpc.output.parse(await handlers.get(previewCommanderPromptRpc.name)!({ cwd }, { paseo }));
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[1]), [{ cwd }, { cwd, timeoutMs: 2000 }]);
  assert.partialDeepStrictEqual(result, {
    catalogFresh: true, catalogVersion: "1:2", resolvedMembers: [{ roleId: "backend", maxConcurrency: 128 }],
  });
  assert.match(result.commanderPrompt, /Swarm 已开启（总上限 128，/);
});

test("catalog and preview RPCs share committed versions across consecutive refreshes in the same millisecond", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(recordedAt) });
  const { paseo } = swarmCatalogHost();
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, cache);
  for (const catalogVersion of ["0:1", "0:2"]) {
    const catalog = getProviderCatalogRpc.output.parse(
      await handlers.get(getProviderCatalogRpc.name)!({ cwd, refresh: true }, { paseo }),
    );
    const preview = previewCommanderPromptRpc.output.parse(
      await handlers.get(previewCommanderPromptRpc.name)!({ cwd: "~/project//" }, { paseo }),
    );
    assert.partialDeepStrictEqual(catalog, { fetchedAt: recordedAt, catalogFresh: true, catalogVersion });
    assert.partialDeepStrictEqual(preview, { catalogFresh: true, catalogVersion });
  }
});

test("an invalidated forced catalog and a repeatedly invalidated preview return null versions", async (t) => {
  const host = swarmCatalogHost();
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, cache);
  const handle = handlers.get(getProviderCatalogRpc.name)!;
  const read = async () => getProviderCatalogRpc.output.parse(await handle({ cwd, refresh: true }, { paseo: host.paseo }));
  const scan = pauseHostRead();
  host.read = async () => { await scan.wait(); return swarmCatalog; };
  const pending = read();
  await scan.started;
  host.invalidate();
  scan.resume();
  const stale = await pending;
  assert.partialDeepStrictEqual(stale, { catalogFresh: false, catalogVersion: null });
  assert.equal(stale.providers[0].provider, "codex");
  assert.deepEqual(cache.getCachedProviders(cwd), []);
  const current = await read();
  assert.partialDeepStrictEqual(current, { catalogFresh: true, catalogVersion: "1:1" });
  assert.deepEqual(current.providers, cache.getCachedProviders(cwd));

  host.invalidate();
  const previewScan = pauseHostRead();
  host.read = async () => { await previewScan.wait(); return swarmCatalog; };
  const pendingPreview = handlers.get(previewCommanderPromptRpc.name)!({ cwd }, { paseo: host.paseo });
  await previewScan.started;
  host.invalidate();
  let retries = 0;
  host.read = async () => { retries++; host.invalidate(); return swarmCatalog; };
  previewScan.resume();
  const preview = previewCommanderPromptRpc.output.parse(await pendingPreview);
  // The first read and the single bounded recheck each allow at most three attempts.
  assert.equal(retries, 5);
  assert.partialDeepStrictEqual(preview, { catalogFresh: false, catalogVersion: null });
});

test("superseded reads adopt the committed snapshot and only replacements in the same directory revoke freshness", async (t) => {
  const host = swarmCatalogHost();
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const scan = pauseHostRead();
  host.read = async () => { await scan.wait(); return swarmCatalog; };
  const pending = cache.ensureFreshDetailed(host.paseo, { cwd });
  await scan.started;
  host.read = async () => [swarmCatalog[1]];
  const committed = await cache.refreshDetailed(host.paseo, { cwd, forceRefresh: true });
  scan.resume();
  const read = await pending;
  assert.equal(read.providers, committed.providers);
  assert.equal(read.fresh, true);
  assert.equal(read.unchanged, true);
  assert.equal(read.version, committed.version);

  await cache.refresh(host.paseo, { cwd: "/other", forceRefresh: true });
  assert.equal(read.fresh, true);
  assert.equal(read.version, "0:1");
  await cache.refresh(host.paseo, { cwd: "~/project//", forceRefresh: true });
  assert.equal(read.fresh, false);
  assert.equal(read.unchanged, false);
  assert.equal(read.version, null);
  assert.equal(committed.version, null);
});

test("catalog reads distinguish a cached fallback from the current epoch across timeouts and in-flight invalidations", async (t) => {
  const host = swarmCatalogHost();
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const read = (timeoutMs?: number) => cache.ensureFreshDetailed(host.paseo, { cwd, timeoutMs });
  const initial = await read();
  assert.equal(initial.fresh, true);
  assert.equal(initial.providers[0].provider, "codex");
  const current = { providers: initial.providers, fresh: true, version: "0:1" };
  assert.deepEqual(await read(), current);

  const force = pauseHostRead();
  host.read = async () => { await force.wait(); return swarmCatalog; };
  const refreshing = cache.refresh(host.paseo, { cwd, forceRefresh: true });
  await force.started;
  assert.deepEqual(await read(1), current);
  host.invalidate();
  force.resume();
  await refreshing;
  assert.equal(initial.fresh, false);
  assert.equal(initial.version, null);
  const scan = pauseHostRead();
  host.read = async () => { await scan.wait(); return [swarmCatalog[1]]; };
  const pending = read();
  await scan.started;
  const fallback = { providers: initial.providers, fresh: false, version: null };
  assert.deepEqual(await read(1), fallback);
  assert.deepEqual(await cache.ensureFresh(host.paseo, { cwd, timeoutMs: 1 }), initial.providers);
  host.invalidate();
  host.read = async () => { throw new Error("catalog unavailable"); };
  scan.resume();
  assert.deepEqual(await pending, fallback);
  assert.equal(cache.getCachedProviders(cwd), initial.providers);
  assert.deepEqual(await read(), fallback);
  host.read = async () => [swarmCatalog[1]];
  const recovered = await read();
  assert.equal(recovered.fresh, true);
  assert.equal(recovered.version, "2:2");
  assert.deepEqual(recovered.providers.map(entry => entry.provider), ["antigravity"]);
});

for (const providerPolicy of ["filter", "override"] as const) {
  test(`stale provider snapshots preserve explicit models but never authorize ${providerPolicy} in workspace, preview or roster`, async (t) => {
    const host = swarmCatalogHost();
    const { root, paseo } = host;
    const catalog = createProviderCatalogCache(homeDir);
    t.after(() => catalog.dispose());
    const [preset] = DEFAULT_TEAM_SETTINGS.presets;
    const members = preset.members.slice(0, 2).map((member, i) => ({
      ...member, provider: swarmCatalog[i].provider, model: swarmCatalog[i].models[0].id,
    }));
    const swarmMode = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], providerPolicy, concurrencyMode: "target", targetConcurrency: 8, durationHours: null });
    const values = { ...DEFAULT_TEAM_SETTINGS, swarmMode, presets: [{ ...preset, members }] };
    const handlers = registeredHandlers(undefined, undefined, () => values, catalog);
    const preview = async () => previewCommanderPromptRpc.output.parse(
      await handlers.get(previewCommanderPromptRpc.name)!({ cwd }, { paseo }),
    );
    const workspace = async () => getWorkspaceTeamStateRpc.output.parse(
      await handlers.get(getWorkspaceTeamStateRpc.name)!({ workspaceId: root.workspaceId, agentId }, { paseo }),
    );
    const warm = await preview();
    assert.equal(warm.resolvedMembers[0].maxConcurrency, 8);
    assert.equal(warm.resolvedMembers[1].maxConcurrency, providerPolicy === "override" ? 8 : 2);
    assert.partialDeepStrictEqual(await workspace(), {
      catalogFresh: true, catalogVersion: "0:1", swarmCapacity: { totalCap: 8 },
    });
    host.invalidate();
    host.read = async () => { throw new Error("catalog unavailable"); };
    const stale = await preview();
    const panel = await workspace();
    assert.partialDeepStrictEqual(panel, { catalogFresh: false, catalogVersion: null });
    const roster = await createRosterTool(() => values, homeDir, catalog).execute({}, {
      notifications, agent: root, paseo, signal: new AbortController().signal,
    });
    const snapshot = extractEmbeddedRosterOutput(roster).snapshot;
    const detail = await handleRosterCallDetail({ agentId }, paseo, { ...settings, getSettings: () => values }, homeDir, catalog);
    assert.ok(snapshot && detail.snapshot);
    for (const output of [panel, snapshot, detail.snapshot, roster.structuredContent]) {
      assert.ok(output && !Object.hasOwn(output, "swarmCapacity"));
    }
    for (const rows of [stale.resolvedMembers, panel.resolvedMembers, snapshot.members, detail.snapshot.members]) {
      assert.partialDeepStrictEqual(rows[0], { provider: "codex", model: "gpt-6.3-astra", status: "explicit", maxConcurrency: 2 });
      assert.partialDeepStrictEqual(rows[1], { provider: "antigravity", model: "gemini-4-neon", status: "explicit", maxConcurrency: 2 });
      assert.ok(rows.every(item => !Object.hasOwn(item, "swarmProviderVerified") && !Object.hasOwn(item, "swarmProviderOverridden")));
    }
    assert.equal(panel.resolvedMembers[0].availableSlots, 2);
    assert.equal(snapshot.members[0].availableSlots, 2);
    for (const text of [stale.commanderPrompt, roster.text ?? ""]) {
      assert.doesNotMatch(text, /已将非|Swarm\s*临时切至|Swarm 生效|共享总池|Swarm 总并发/);
      if (providerPolicy === "override") assert.match(text, /当前目录未确认可用 codex 模型，暂保持原模型与常规上限/);
    }
    host.read = async () => swarmCatalog;
    assert.partialDeepStrictEqual(await workspace(), {
      catalogFresh: true, catalogVersion: "1:2", swarmCapacity: { totalCap: 8 },
    });
  });
}

test("uncached workspace and preview RPCs use direct provider reads and handle host failure", async () => {
  const host = swarmCatalogHost();
  const { root, paseo } = host;
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], durationHours: null });
  const handlers = registeredHandlers(undefined, undefined, () => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }));
  const limits = async () => {
    const preview = previewCommanderPromptRpc.output.parse(await handlers.get(previewCommanderPromptRpc.name)!({ cwd }, { paseo }));
    const state = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!(
      { workspaceId: root.workspaceId, agentId }, { paseo },
    ));
    return [preview, state].map(output => output.resolvedMembers[0].maxConcurrency);
  };
  assert.deepEqual(await limits(), [8, 8]);
  host.read = async () => { throw new Error("catalog unavailable"); };
  assert.deepEqual(await limits(), [2, 2]);
});

test("registered workspace and preview RPCs resolve the selected provider after async reads and respect draft scope", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(recordedAt) });
  const root = { ...commanderSnapshot(agentId, cwd), model: null, currentModeId: null, updatedAt: recordedAt };
  const child = {
    ...root, id: "front", provider: "antigravity", model: "gemini-4-neon",
    labels: { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "frontend" },
  };
  const filter = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], durationHours: 2 });
  const override = { ...filter, providerPolicy: "override" as const };
  let values = { ...DEFAULT_TEAM_SETTINGS, swarmMode: filter };
  let duringQueue: (() => void) | undefined;
  const paseo = { agents: {
    list: async () => ({ entries: [{ agent: root }, { agent: child }], pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({
      refresh: async () => ({ agent: id === agentId ? root : child }),
      queue: { list: async () => { duringQueue?.(); return { held: false, items: [] }; } },
    }),
  } } as unknown as HostPaseoApi;
  const catalog = createProviderCatalogCache(homeDir);
  t.after(() => catalog.dispose());
  catalog.ensureFreshDetailed = async () => ({ providers: swarmCatalog, fresh: true });
  const handlers = registeredHandlers(undefined, undefined, () => values, catalog);
  const workspace = async () => getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!(
    { workspaceId: root.workspaceId, agentId }, { paseo },
  ));
  const preview = async (input: unknown = {}) => previewCommanderPromptRpc.output.parse(
    await handlers.get(previewCommanderPromptRpc.name)!(previewCommanderPromptRpc.input.parse(input), { paseo }),
  );
  const filtered = await workspace();
  assert.partialDeepStrictEqual(filtered.resolvedMembers[0], { provider: "codex", swarmProviderVerified: true, maxConcurrency: 8 });
  assert.partialDeepStrictEqual(filtered.resolvedMembers[1], { provider: "antigravity", maxConcurrency: 2, availableSlots: 1 });
  assert.equal(filtered.agents[1].syncStatus, "in-sync");
  duringQueue = () => { values = { ...values, swarmMode: override }; };
  const switched = await workspace();
  assert.partialDeepStrictEqual(switched.swarmMode, { active: true, providers: ["codex"], providerPolicy: "override" });
  assert.partialDeepStrictEqual(switched.resolvedMembers[1], {
    provider: "codex", model: "gpt-6.3-astra", swarmProviderVerified: true, swarmProviderOverridden: true, maxConcurrency: 8, availableSlots: 7,
  });
  assert.partialDeepStrictEqual(switched.agents[1], { syncStatus: "replace-provider", targetProviderModel: "codex/gpt-6.3-astra" });
  assert.deepEqual(switched.activePreset, filtered.activePreset);
  values = { ...values, swarmMode: filter };
  const scan = pauseHostRead();
  catalog.ensureFreshDetailed = async () => { await scan.wait(); return { providers: swarmCatalog, fresh: true }; };
  const live = preview();
  const draft = preview({ swarmMode: filter });
  await scan.started;
  values = { ...values, swarmMode: override };
  scan.resume();
  const current = await live;
  assert.match(current.commanderPrompt, /frontend 并行 8.*Swarm临时切至codex/);
  assert.partialDeepStrictEqual(current.resolvedMembers[1], { provider: "codex", swarmProviderOverridden: true });
  const explicit = await draft;
  assert.match(explicit.commanderPrompt, /frontend 并行 2[\s\S]*仅限提供商：codex/);
  assert.equal(Object.hasOwn(explicit.resolvedMembers[1], "swarmProviderOverridden"), false);
  assert.equal(previewCommanderPromptRpc.input.safeParse({ swarmMode: { providers: ["auto"] } }).success, false);
  t.mock.timers.tick(7_200_000 - 1);
  duringQueue = () => t.mock.timers.tick(1);
  const expired = await workspace();
  assert.equal(expired.swarmMode?.expired, true);
  assert.deepEqual(expired.resolvedMembers[1], filtered.resolvedMembers[1]);
  assert.equal(expired.agents[1].syncStatus, "in-sync");
  assert.doesNotMatch((await preview()).commanderPrompt, /Swarm/);
});

test("workspace sync flags compare each child's actual and base plans under its own Commander", async () => {
  const codex = { provider: "codex", model: "gpt-6.3-astra" };
  const antigravity = { provider: "antigravity", model: "gemini-4-neon" };
  const [base] = DEFAULT_TEAM_SETTINGS.presets;
  const preset = TeamPresetSchema.parse({ ...base, members: base.members.map(member =>
    member.roleId === "advisor" ? { ...member, ...codex, additionalModels: [antigravity] } : member) });
  const root = (id: string, frontend: typeof codex) => ({
    ...commanderSnapshot(id, cwd), model: null, currentModeId: null, updatedAt: recordedAt,
    metadata: { [METADATA_KEYS.memberOverrides]: { frontend } },
  });
  const first = root("A", codex);
  const second = root("B", antigravity);
  const child = (id: string, parentId: string, spec: typeof codex, role = "Frontend") => ({
    ...commanderSnapshot(id, cwd), ...spec, currentModeId: null, updatedAt: recordedAt,
    labels: { [PARENT_AGENT_ID_LABEL]: parentId, [LABEL_KEYS.role]: role },
  });
  const entries = [
    first, second, child("A-front", "A", { ...codex, model: "old" }), child("B-front", "B", antigravity),
    child("A-current", "A", codex), child("A-pool", "A", antigravity, "advisor"),
    child("A-primary", "A", { ...codex, model: "old" }, "advisor"), child("unknown", "B", codex, "removed"),
  ].map(agent => ({ agent }));
  const paseo = { agents: { list: async () => ({ entries, pageInfo: { nextCursor: null } }) } } as unknown as HostPaseoApi;
  const panel = async (providerPolicy: "override" | "filter") => {
    const swarmMode = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], providerPolicy, durationHours: null });
    return getWorkspaceTeamStateRpc.output.parse(await handleWorkspaceTeamState(
      { workspaceId: "workspace" }, paseo, { ...DEFAULT_TEAM_SETTINGS, presets: [preset], swarmMode }, homeDir, swarmCatalog,
    ));
  };
  const multiple = await panel("override");
  assert.equal(multiple.activeCommanderId, null);
  const row = (id: string) => multiple.agents.find(item => item.agentId === id);
  assert.partialDeepStrictEqual(row("A-front"), { parentAgentId: "A", syncStatus: "update-in-place", swarmSyncAffected: false });
  assert.partialDeepStrictEqual(row("B-front"), {
    parentAgentId: "B", syncStatus: "replace-provider", targetProviderModel: "codex/gpt-6.3-astra", swarmSyncAffected: true,
  });
  const filtered = await panel("filter");
  const baseRow = (id: string) => filtered.agents.find(item => item.agentId === id);
  assert.equal(baseRow("A-pool")?.syncStatus, "in-sync");
  assert.partialDeepStrictEqual(row("A-pool"), {
    syncStatus: "replace-provider", targetProviderModel: "codex/gpt-6.3-astra", swarmSyncAffected: true,
  });
  assert.partialDeepStrictEqual(baseRow("A-primary"), {
    syncStatus: "update-in-place", targetProviderModel: "codex/gpt-6.3-astra",
  });
  assert.deepEqual(row("A-primary"), { ...baseRow("A-primary"), swarmSyncAffected: false });
  assert.equal(row("A-current")?.syncStatus, "in-sync");
  assert.equal(row("unknown")?.syncStatus, "unresolved");
  for (const id of ["A", "B", "A-current", "unknown"]) assert.equal(Object.hasOwn(row(id)!, "swarmSyncAffected"), false);
  assert.ok(filtered.agents.every(item => !Object.hasOwn(item, "swarmSyncAffected")));
});

function workspaceWithTwoParents() {
  const entries = ["first", "second"].flatMap(id => {
    const root = { ...commanderSnapshot(id, `${cwd}/${id}`), model: null, currentModeId: null, updatedAt: recordedAt };
    const child = {
      ...root, id: `${id}-child`, provider: "antigravity", model: "gemini-4-neon",
      labels: { [PARENT_AGENT_ID_LABEL]: id, [LABEL_KEYS.role]: "frontend" },
    };
    return [{ agent: root }, { agent: child }];
  });
  const { paseo, invalidate: notify } = swarmCatalogHost();
  Object.assign(paseo, { agents: { list: async () => ({ entries, pageInfo: { nextCursor: null } }) } });
  return { paseo, notify };
}

test("workspace rechecks only stale target and parent directories before planning with the latest Swarm selection", async () => {
  const { paseo } = workspaceWithTwoParents();
  const scan = pauseHostRead();
  const reads: [string | undefined, number | undefined][] = [];
  let epoch = 0;
  let swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: null, providers: ["codex"] });
  const pending = handleWorkspaceTeamState({ workspaceId: "workspace", cwd }, paseo, () => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }),
    homeDir, async (directory, options) => {
      reads.push([directory, options?.timeoutMs]);
      if (directory === `${cwd}/second`) await scan.wait();
      const start = epoch;
      return { providers: swarmCatalog, get fresh() { return start === epoch; } };
    });
  await scan.started;
  epoch++;
  swarmMode = { ...swarmMode, providerPolicy: "override" };
  scan.resume();
  const result = getWorkspaceTeamStateRpc.output.parse(await pending);
  assert.deepEqual(reads, [
    [cwd, undefined], [`${cwd}/first`, undefined], [`${cwd}/second`, undefined],
    [cwd, 2000], [`${cwd}/first`, 2000],
  ]);
  assert.equal(result.catalogFresh, true);
  assert.equal(result.activeCommanderId, null);
  assert.equal(result.resolvedMembers[1].swarmProviderOverridden, true);
  assert.deepEqual(result.agents.filter(agent => agent.parentAgentId).map(agent => agent.targetProviderModel),
    ["codex/gpt-6.3-astra", "codex/gpt-6.3-astra"]);
});

for (const outcome of ["recovered", "budget spent", "still stale", "blocked parent"]) {
  test(`workspace rechecks every parent after a second notification during recovery: ${outcome}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { paseo, notify } = workspaceWithTwoParents();
    const cache = createProviderCatalogCache(homeDir);
    t.after(() => cache.dispose());
    let elapsed = 0;
    t.mock.method(performance, "now", () => elapsed);
    t.mock.method(Date, "now", () => Date.parse(recordedAt) - elapsed);
    const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
      providers: ["codex"], providerPolicy: "override", durationHours: null,
    });
    const second = `${cwd}/second`;
    const scan = pauseHostRead();
    const recovery = pauseHostRead();
    const reads: [string | undefined, number][] = [];
    const pending = handleWorkspaceTeamState({ workspaceId: "workspace", cwd }, paseo,
      { ...DEFAULT_TEAM_SETTINGS, swarmMode }, homeDir, async (dir, options) => {
        if (!options?.timeoutMs) {
          if (dir === second) await scan.wait();
        } else {
          reads.push([dir, options.timeoutMs]);
          if (dir !== second) await recovery.wait();
          else if (outcome === "still stale") return { providers: swarmCatalog, fresh: false };
          else if (outcome === "blocked parent") return new Promise<never>(() => {});
        }
        return cache.ensureFreshDetailed(paseo, { cwd: dir, ...options });
      });
    await scan.started;
    await new Promise(resolve => setImmediate(resolve));
    notify();
    scan.resume();
    await recovery.started;
    assert.deepEqual(reads, [[cwd, 2000], [`${cwd}/first`, 2000]]);
    elapsed = outcome === "budget spent" ? 2000 : 750;
    notify();
    recovery.resume();
    if (outcome === "blocked parent") {
      await new Promise(resolve => setImmediate(resolve));
      elapsed = 2000;
      t.mock.timers.tick(1250);
    }
    const result = getWorkspaceTeamStateRpc.output.parse(await pending);
    assert.deepEqual(reads.slice(2), outcome === "budget spent" ? [] : [[second, 1250]]);
    const recovered = outcome === "recovered";
    assert.equal(result.catalogFresh, recovered);
    if (recovered) assert.match(result.catalogVersion ?? "", /^2:/);
    else assert.equal(result.catalogVersion, null);
    assert.equal(result.resolvedMembers[1].swarmProviderOverridden, recovered ? true : undefined);
    const children = result.agents.filter(agent => agent.parentAgentId);
    assert.equal(children.length, 2);
    assert.deepEqual(children.map(child => child.syncStatus), recovered
      ? ["replace-provider", "replace-provider"] : ["in-sync", "in-sync"]);
  });
}

for (const rpc of [getRosterCallDetailRpc, getWorkspaceTeamStateRpc]) {
  test(`${rpc.name} restores base slots when Swarm is disabled during the last queue read`, async () => {
    const root = { ...commanderSnapshot(agentId, cwd), model: null, currentModeId: null, updatedAt: recordedAt };
    const child = { ...root, id: "busy", labels: { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "backend" } };
    const scan = pauseHostRead();
    const paseo = { agents: {
      list: async () => ({ entries: [{ agent: root }, { agent: child }], pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === agentId ? root : child }),
        queue: { list: async () => {
          await scan.wait();
          return { held: false, items: [] };
        } },
      }),
    } } as unknown as HostPaseoApi;
    const swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: null });
    let values = { ...DEFAULT_TEAM_SETTINGS, swarmMode };
    const handlers = registeredHandlers(undefined, undefined, () => values);
    const pending = handlers.get(rpc.name)!(rpc.input.parse({ workspaceId: root.workspaceId, agentId }), { paseo });
    await scan.started;
    values = { ...values, swarmMode: buildSwarmModeTogglePatch(swarmMode, false) };
    scan.resume();
    const result = await pending;
    const capacity = { baseMaxConcurrency: 2, maxConcurrency: 2, runningCount: 1, availableSlots: 1 };
    if (rpc === getWorkspaceTeamStateRpc) {
      const state = getWorkspaceTeamStateRpc.output.parse(result);
      const { enforceSwarmDispatch, ...mode } = values.swarmMode;
      assert.equal(state.swarmEnforceDispatch, enforceSwarmDispatch);
      assert.deepEqual(state.swarmMode, { ...mode, maxDepth: 2, active: false, expired: false, remainingMs: null });
      assert.partialDeepStrictEqual(state.resolvedMembers.find(member => member.roleId === "backend"), capacity);
    } else {
      const detail = getRosterCallDetailRpc.output.parse(result);
      assert.equal(detail.source, "live-fallback");
      assert.ok(detail.snapshot?.markdownText);
      assert.doesNotMatch(detail.snapshot.markdownText, /Swarm/);
      assert.partialDeepStrictEqual(detail.snapshot.members.find(member => member.roleId === "backend"), capacity);
    }
  });
}

test("preview reads current Swarm settings after provider discovery and honors an explicit draft", async (t) => {
  const catalog = createProviderCatalogCache(homeDir);
  t.after(() => catalog.dispose());
  const scan = pauseHostRead();
  const paseo = { providers: { snapshot: async () => {
    await scan.wait();
    return { entries: [], generatedAt: recordedAt };
  } } } as unknown as HostPaseoApi;
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: null });
  let values = { ...DEFAULT_TEAM_SETTINGS, swarmMode };
  const handlers = registeredHandlers(undefined, undefined, () => values, catalog);
  const preview = handlers.get(previewCommanderPromptRpc.name)!;
  const pending = preview({ cwd }, { paseo });
  const draft = preview({ cwd, swarmMode }, { paseo });
  await scan.started;
  values = { ...values, swarmMode: buildSwarmModeTogglePatch(swarmMode, false) };
  scan.resume();
  const current = previewCommanderPromptRpc.output.parse(await pending);
  const { enforceSwarmDispatch, ...disabled } = values.swarmMode;
  assert.equal(current.swarmEnforceDispatch, enforceSwarmDispatch);
  assert.deepEqual(current.swarmMode, { ...disabled, maxDepth: 2, active: false, expired: false, remainingMs: null });
  assert.doesNotMatch(current.commanderPrompt, /Swarm/);
  assert.partialDeepStrictEqual(current.resolvedMembers[0], { baseMaxConcurrency: 2, maxConcurrency: 2 });
  const explicit = previewCommanderPromptRpc.output.parse(await draft);
  const { enforceSwarmDispatch: draftGuard, ...active } = swarmMode;
  assert.equal(explicit.swarmEnforceDispatch, draftGuard);
  assert.deepEqual(explicit.swarmMode, { ...active, maxDepth: 2, active: true, expired: false, remainingMs: null });
  assert.match(explicit.commanderPrompt, /backend 并行 8[\s\S]*### Swarm 并行模式/);
  assert.partialDeepStrictEqual(explicit.resolvedMembers[0], { baseMaxConcurrency: 2, maxConcurrency: 8 });
});

test("desktop RPCs short-circuit when disabled, route v2 and separate refresh from authorized rechecks", async () => {
  const calls: unknown[] = [];
  let enabled = false;
  const handlers = registeredHandlers(undefined, () => {
    calls.push("factory");
    return {
      async getManagementStatus(workspaceId, detailVersion) {
        calls.push({ workspaceId, detailVersion });
        return { enabled: false };
      },
      async refreshDiagnostics(input) {
        calls.push(input);
        if (input?.workspaceId === "error") throw new Error("Bearer private");
        return { ok: true, enabled: true, refreshedAt: 5, scope: "diagnostics", message: "diagnostics_refreshed",
          error: null, recheckState: "not_requested" };
      },
      async recheckModelHealth(input) {
        calls.push(input);
        throw new Error("Bearer raw-provider-error");
      },
    };
  }, () => applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled }));
  const status = handlers.get(getDesktopQaStatusRpc.name)!;
  const refresh = handlers.get(refreshDesktopQaRpc.name)!;
  const ctx = { paseo: unusedPaseo };
  const query = { workspaceId: "fixture", detailVersion: 2 };
  const diagnostic = { scope: "diagnostics" };
  const model = { scope: "model_recheck", provider: "openai:gpt-6-luna" };
  assert.deepEqual(await status(query, ctx), { enabled: false });
  assert.partialDeepStrictEqual(refreshDesktopQaRpc.output.parse(await refresh(model, ctx)),
    { enabled: false, message: "disabled", recheckState: "not_requested" });
  assert.deepEqual(calls, []);
  enabled = true;
  await status(query, ctx);
  assert.deepEqual(calls, ["factory", query]);
  assert.equal(refreshDesktopQaRpc.output.parse(await refresh(diagnostic, ctx)).message, "diagnostics_refreshed");
  const failed = refreshDesktopQaRpc.output.parse(await refresh(model, ctx));
  assert.partialDeepStrictEqual(failed, { ok: false, error: "refresh_failed", recheckState: "unavailable" });
  assert.doesNotMatch(JSON.stringify(failed), /Bearer|raw-provider/);
  assert.deepEqual(calls, ["factory", query, "factory", diagnostic, "factory", model]);
  const failedDiagnostics = refreshDesktopQaRpc.output.parse(await refresh({ ...diagnostic, workspaceId: "error" }, ctx));
  assert.partialDeepStrictEqual(failedDiagnostics, { ok: false, error: "refresh_failed", recheckState: "not_requested" });
  assert.throws(() => refreshDesktopQaRpc.input.parse({ ...model, provider: "https://untrusted.invalid" }));
});

test("archive RPC scopes by parent, deduplicates pages and keeps one matching idle per enabled commander", async () => {
  const rpc = archiveStaleSubagentsRpc;
  assert.equal(rpc.name, "team.archive_stale_subagents");
  assert.equal(rpc.input.safeParse({ commanderId: "  " }).success, false);
  assert.equal(rpc.input.safeParse({ includeAllCommanders: "false" }).success, false);
  const handle = registeredHandlers(() => new Set(["held", "queued"])).get(rpc.name);
  assert.ok(handle);
  const parent = (id: string, provider: string) => ({
    id, provider, cwd, workspaceId: id, status: "idle", labels: {},
    metadata: { [METADATA_KEYS.memberOverrides]: { backend: { provider, model: "current" } } },
  });
  const child = (id: string, parentId: string, fields: Partial<HostAgent> = {}) => ({
    id, workspaceId: parentId, cwd, status: "idle", provider: "codex", model: "current", updatedAt: recordedAt,
    labels: { [PARENT_AGENT_ID_LABEL]: parentId, [LABEL_KEYS.role]: "backend" }, ...fields,
  });
  const closed = (id: string, parentId: string) => child(id, parentId, {
    status: "closed", labels: { [PARENT_AGENT_ID_LABEL]: parentId },
  });
  const pages = [
    [parent("one", "codex"), child("one-match", "one"), child("one-stale", "one", { provider: "claude", updatedAt: "2027-01-01" }),
      child("two-stale", "two"), child("busy", "one", { status: "initializing" }), child("tree", "one", { workspaceId: "branch" }),
      closed("process", "one"), closed("queued", "one"), closed("held", "one"), { ...parent("former", "codex"), status: "closed" }],
    [parent("two", "claude"), child("two-match", "two", { provider: "claude" }), closed("process", "one"),
      closed("panel", "former"), closed("review", "missing"), child("former-a", "former"), child("former-b", "former"),
      child("two-running", "two", { status: "running" }), child("bad", "two", { status: "error" }),
      { ...closed("background", "one"), background: true }, { ...closed("archived", "one"), archivedAt: recordedAt }],
  ];
  const calls: HostAgentListOptions[] = [];
  const archived: string[] = [];
  const paseo = { agents: {
    list: async (options: HostAgentListOptions) => {
      calls.push(options);
      const second = Boolean(options.page?.cursor);
      return { entries: pages[second ? 1 : 0].map((agent) => ({ agent })), pageInfo: { nextCursor: second ? null : "more" } };
    },
    ref: (id: string) => ({
      refresh: async () => ({ agent: pages.flat().find((agent) => agent.id === id) }),
      archive: async () => { archived.push(id); },
    }),
  } } as unknown as HostPaseoApi;
  const call = async (input: unknown) => rpc.output.parse(await handle(rpc.input.parse(input), { paseo }));
  assert.deepEqual(await call({ commanderId: " one " }), {
    ok: true, archivedCount: 2, keptWarmCount: 1, skippedBusyCount: 1, skippedWorktreeCount: 1, failedCount: 0, error: null,
  });
  assert.deepEqual(archived.sort(), ["one-stale", "process"]);
  assert.deepEqual(calls.slice(0, 4).map(({ filter }) => filter?.labels),
    [{ [PARENT_AGENT_ID_LABEL]: "one" }, { [PARENT_AGENT_ID_LABEL]: "one" }, undefined, undefined]);
  const parentsChecked = () => calls.filter(({ filter }) => filter?.labels && filter.labels[PARENT_AGENT_ID_LABEL] !== "one")
    .map(({ filter }) => filter?.labels?.[PARENT_AGENT_ID_LABEL]).sort();
  assert.deepEqual(parentsChecked(), archived.flatMap(id => [id, id, id, id]));
  for (const input of [{}, { includeAllCommanders: true }]) {
    archived.length = calls.length = 0;
    assert.deepEqual(await call(input), {
      ok: true, archivedCount: 5, keptWarmCount: 2, skippedBusyCount: 2, skippedWorktreeCount: 1, failedCount: 0, error: null,
    });
    assert.deepEqual(archived.sort(), ["one-stale", "panel", "process", "review", "two-stale"]);
    assert.deepEqual(calls.filter(({ filter }) => !filter?.labels).map(({ page }) => page?.cursor), [undefined, "more"]);
    assert.deepEqual(parentsChecked(), archived.flatMap(id => [id, id, id, id]));
    for (const { filter, includeBackground } of calls) {
      assert.equal(includeBackground, true);
      assert.ok(filter?.statuses?.includes("closed"));
    }
  }
});

test("host-wide archive RPC rereads settings and replans only idle children of affected commanders", async (t) => {
  const initial = buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, providers: ["codex"], providerPolicy: "override",
  });
  let values = { ...DEFAULT_TEAM_SETTINGS, swarmMode: initial };
  const catalog = createProviderCatalogCache(homeDir);
  t.after(() => catalog.dispose());
  catalog.ensureFreshDetailed = async () => ({
    fresh: true,
    providers: [swarmCatalog[0], { ...swarmCatalog[1], provider: "claude", models: [{ id: "sonnet", label: "Sonnet", thinkingOptions: [] }] }],
  });
  const root = {
    ...commanderSnapshot(agentId, cwd),
    metadata: { [METADATA_KEYS.memberOverrides]: { backend: { provider: "claude", model: "sonnet" } } },
  };
  const regular = {
    ...commanderSnapshot("regular", cwd), status: "idle", provider: "claude", model: "sonnet", updatedAt: recordedAt,
    labels: { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "backend" },
  };
  const directory = [
    root, regular, { ...regular, id: "temporary", provider: "codex", model: "gpt-6.3-astra" },
    // The host keeps returning this older idle session even after the first batch archives it.
    { ...regular, id: "surplus", provider: "codex", model: "gpt-6.3-astra", updatedAt: "2026-11-01" },
    { ...regular, id: "closed", status: "closed" }, { ...regular, id: "busy", status: "running" },
    { ...regular, id: "branch", workspaceId: "external" },
    commanderSnapshot("unaffected", cwd),
    { ...regular, id: "other", labels: { ...regular.labels, [PARENT_AGENT_ID_LABEL]: "unaffected" } },
  ];
  const archived: string[] = [];
  const replanned: string[] = [];
  let refreshes = 0;
  const paseo = { agents: {
    list: async ({ filter }: HostAgentListOptions) => {
      const parent = filter?.labels?.[PARENT_AGENT_ID_LABEL];
      if (parent && filter?.statuses?.length === 1 && filter.statuses[0] === "idle") replanned.push(parent);
      return { entries: directory.map(agent => ({ agent })), pageInfo: { nextCursor: null } };
    },
    ref: (id: string) => ({
      refresh: async () => {
        if (id === "regular" && ++refreshes === 2) values = { ...values, swarmMode: buildSwarmModeTogglePatch(initial, false) };
        return { agent: directory.find(item => item.id === id) };
      },
      archive: async () => { archived.push(id); },
    }),
  } } as unknown as HostPaseoApi;
  const rpc = archiveStaleSubagentsRpc;
  const handler = registeredHandlers(undefined, undefined, () => values, catalog).get(rpc.name)!;
  const result = rpc.output.parse(await handler({ includeAllCommanders: true }, { paseo }));
  assert.deepEqual(replanned, [agentId]);
  assert.deepEqual(archived.sort(), ["closed", "surplus", "temporary"]);
  assert.deepEqual(result, {
    ok: true, archivedCount: 3, keptWarmCount: 2, skippedBusyCount: 1, skippedWorktreeCount: 1, failedCount: 0, error: null,
  });
});

test("archive RPC does not mutate a partial directory after a page failure", async () => {
  const rpc = archiveStaleSubagentsRpc;
  const touched: string[] = [];
  const paseo = { agents: {
    list: async ({ page }: HostAgentListOptions) => {
      if (page?.cursor) throw new Error("archive listing failed");
      const agent = { id: "stale", status: "closed", labels: { [PARENT_AGENT_ID_LABEL]: agentId } };
      return { entries: [{ agent }], pageInfo: { nextCursor: "more" } };
    },
    ref: (id: string) => { touched.push(id); },
  } } as unknown as HostPaseoApi;
  const output = rpc.output.parse(await registeredHandlers().get(rpc.name)!({}, { paseo }));
  assert.deepEqual(output, {
    ok: false, archivedCount: 0, keptWarmCount: 0, skippedBusyCount: 0, skippedWorktreeCount: 0, failedCount: 0,
    error: "archive listing failed",
  });
  assert.deepEqual(touched, []);
});

test("registered reload RPC scans all workspaces and reloads only distinct foreground idle sessions", async () => {
  const handler = registeredHandlers().get("team.reload_idle_sessions");
  assert.ok(handler);
  assert.equal(reloadIdleSessionsRpc.name, "team.reload_idle_sessions");
  const first = { id: "one", workspaceId: "local", status: "idle" };
  const pages = [
    [first, { id: "busy", status: "running" }, { id: "closed", status: "closed" },
      { id: "archived", status: "idle", archivedAt: recordedAt }, { id: "background", status: "idle", background: true }],
    [first, { id: "two", workspaceId: "other", status: "idle", labels: { [PARENT_AGENT_ID_LABEL]: first.id } },
      { id: "starting", status: "initializing" }, { id: "error", status: "error" },
      { id: "hidden-busy", status: "running", background: true }, { id: "archived-busy", status: "running", archivedAt: recordedAt }],
  ];
  const queries: HostAgentListOptions[] = [];
  const calls: string[] = [];
  const paseo = { agents: {
    list: async (options: HostAgentListOptions) => {
      queries.push(options);
      const page = options.page?.cursor ? 1 : 0;
      return { entries: pages[page].map((agent) => ({ agent })), pageInfo: { nextCursor: page ? null : "next" } };
    },
    ref: (id: string) => ({
      refresh: async () => {
        calls.push(`refresh ${id}`);
        return { agent: { id, status: "idle" } };
      },
      reload: async () => { calls.push(`reload ${id}`); },
    }),
  } } as unknown as HostPaseoApi;
  const result = reloadIdleSessionsRpc.output.parse(await handler(reloadIdleSessionsRpc.input.parse({}), { paseo }));
  assert.deepEqual(queries.map((query) => query.page?.cursor), [undefined, "next"]);
  for (const query of queries) {
    assert.equal(query.includeBackground, false);
    assert.deepEqual(query.filter, { statuses: ["idle", "running", "initializing"] });
  }
  assert.deepEqual(calls, ["refresh one", "refresh two", "reload one", "reload two"]);
  assert.deepEqual(result, { ok: true, reloadedCount: 2, skippedRunningCount: 2, failedCount: 0, error: null });
});

test("registered clear RPC validates inputs, clears one or all and returns structured host errors", async () => {
  const handlers = registeredHandlers();
  const frontend = { provider: "codex", model: "frontend-model" };
  let metadata = {
    retained: true,
    [METADATA_KEYS.memberOverrides]: { backend: { provider: "codex", model: "backend-model" }, frontend },
  } as NonNullable<HostAgent["metadata"]>;
  let failWrite = false;
  const paseo = { agents: { ref: (id: string) => ({
    refresh: async () => ({ agent: {
      id, cwd, workspaceId: "workspace", status: "idle", labels: id === "child" ? { [PARENT_AGENT_ID_LABEL]: agentId } : {}, metadata,
    } }),
    setMetadata: async (patch: typeof metadata) => {
      if (failWrite) throw new Error("write failed");
      metadata = { ...metadata, ...patch };
    },
  }) } } as unknown as HostPaseoApi;
  const clear = async (input: unknown) => clearSessionOverridesRpc.output.parse(
    await handlers.get(clearSessionOverridesRpc.name)!(clearSessionOverridesRpc.input.parse(input), { paseo }),
  );
  assert.equal(clearSessionOverridesRpc.input.safeParse({ agentId: "" }).success, false);
  assert.equal(clearSessionOverridesRpc.input.safeParse({ agentId, roleId: "  " }).success, false);
  assert.equal((await clear({ agentId })).ok, false);
  assert.equal((await clear({ agentId: "child", clearAll: true })).ok, false);
  assert.deepEqual(await clear({ agentId, roleId: " BACKEND " }), { ok: true, sessionMemberOverrides: { frontend }, error: null });
  assert.deepEqual(metadata, { retained: true, [METADATA_KEYS.memberOverrides]: { frontend } });
  failWrite = true;
  assert.match((await clear({ agentId, clearAll: true })).error ?? "", /write failed/);
  failWrite = false;
  assert.deepEqual(await clear({ agentId, clearAll: true }), { ok: true, sessionMemberOverrides: {}, error: null });
  assert.deepEqual(metadata, { retained: true, [METADATA_KEYS.memberOverrides]: null });
});

test("a cache miss waits for settings, uses the refreshed session directory, and rereads settings after listing", async () => {
  const calls: string[] = [];
  const history = createRosterHistory();
  history.record(agentId, { startedAtMs: Date.parse(recordedAt), completedAtMs: Date.parse(recordedAt), snapshot: savedSnapshot });
  const paseo = {
    agents: {
      ref: (id: string) => {
        assert.equal(id, agentId);
        return { refresh: async () => {
          calls.push("refresh");
          return { agent: {
            id, cwd, workspaceId: "workspace", provider: "codex", labels: {}, status: "idle",
            metadata: { [METADATA_KEYS.teamEnabled]: false },
          } };
        } };
      },
      list: async () => {
        calls.push("list");
        return { entries: [], pageInfo: { nextCursor: null } };
      },
    },
  } as unknown as HostPaseoApi;
  const result = await handleRosterCallDetail(
    { agentId, callId: "old-call", timestamp: "2026-12-01T11:00:00.000Z" },
    paseo, {
      waitReady: async () => { calls.push("ready"); },
      getSettings: () => { calls.push("read"); return DEFAULT_TEAM_SETTINGS; },
    }, homeDir, {
      bind: () => { calls.push("bind"); },
      ensureFresh: async (_paseo, options) => {
        calls.push("catalog");
        assert.equal(options?.cwd, cwd);
        return [];
      },
    }, history,
  );
  assert.deepEqual(calls, ["ready", "refresh", "bind", "catalog", "read", "list", "read"]);
  assert.equal(result.found, true);
  assert.equal(result.source, "live-fallback");
  assert.equal(result.error, null);
  assert.ok(result.recordedAt && Number.isFinite(Date.parse(result.recordedAt)));
  assert.equal(result.snapshot?.enabled, false);
  assert.equal(result.snapshot?.source, "agent-metadata");
  assert.notEqual(result.snapshot?.presetId, savedSnapshot.presetId);
  assert.equal(history.findMatch(agentId, { callId: "old-call" }), null);
});

test("missing agents and host refresh errors return data-level failures", async () => {
  const noResult = { found: false, source: null, recordedAt: null, snapshot: null };
  const missing = {
    agents: { ref: () => ({ refresh: async () => null }) },
  } as unknown as HostPaseoApi;
  const failed = {
    agents: { ref: () => ({ refresh: async () => { throw new Error("Refresh failed PRIVATE"); } }) },
  } as unknown as HostPaseoApi;
  assert.deepEqual(await handleRosterCallDetail({ agentId }, missing, settings, homeDir),
    { ...noResult, error: `Agent ${agentId} was not found.` });
  assert.deepEqual(await handleRosterCallDetail({ agentId }, failed, settings, homeDir),
    { ...noResult, error: "Unable to load the roster." });
});

test("v9 preview merges partial settings with the host and explicit desktopQA.enabled wins", () => {
  const values = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled: true, settleMs: 709, strategy: "fast" });
  const preview = (desktopQA: object, enableFreefallMcp?: boolean) => handlePreviewCommanderPrompt(
    previewCommanderPromptRpc.input.parse({ roleId: "qa", desktopQA, enableFreefallMcp }), values, homeDir, [], "darwin");
  assert.doesNotMatch(preview({ enabled: false }, true).commanderPrompt, /Freefall/);
  assert.match(preview({ enabled: true }, false).rolePrompt!, /fast，settleMs=709/);
  assert.match(preview({ strategy: "explore" }).rolePrompt!, /explore，settleMs=709/);
  assert.throws(() => preview({ frameTimeoutMs: 700 }));
  assert.equal(values.desktopQA.strategy, "fast");
});

test("malformed archive scopes cannot silently widen to host cleanup, including direct handler calls", async () => {
  const rpc = archiveStaleSubagentsRpc;
  const handler = registeredHandlers().get(rpc.name)!;
  let scans = 0, archives = 0;
  const paseo = { agents: {
    list: async () => { scans++; return { entries: [], pageInfo: { nextCursor: null } }; },
    ref: () => ({ archive: async () => { archives++; } }),
  } } as unknown as HostPaseoApi;
  for (const input of [
    { agentId: "A" }, { includeAllCommanders: false }, { commanderId: "A", includeAllCommanders: true },
    { commanderId: "A", extra: false }, { commanderId: undefined },
  ]) {
    assert.equal(rpc.input.safeParse(input).success, false);
    assert.partialDeepStrictEqual(rpc.output.parse(await handler(input, { paseo })), { ok: false, archivedCount: 0 });
  }
  assert.equal(scans, 0);
  assert.equal(archives, 0);
});

test("the sole local Commander sees sanitized queues across worktrees through both panel and live fallback", async () => {
  const root = {
    id: agentId, cwd, workspaceId: "workspace", provider: "codex", title: null, labels: {}, metadata: {},
    model: "old", currentModeId: null, updatedAt: recordedAt, status: "idle",
  };
  const labels = { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "backend" };
  const entries = [root,
    { ...root, id: "local", labels, status: "running" },
    { ...root, id: "remote", labels: { ...labels, "paseo.parent-server-id": " local " },
      status: "initializing", workspaceId: "worktree" },
    { ...root, id: "other", workspaceId: "another" },
    { ...root, id: "foreign", labels: { ...labels, [PARENT_AGENT_ID_LABEL]: "other" }, status: "running" },
    { ...root, id: "idle", labels },
  ];
  const reads: string[] = [];
  const paseo = { agents: {
    list: async () => ({ entries: entries.map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({
      address: { serverId: "local" },
      refresh: async () => ({ agent: entries.find(agent => agent.id === id) ?? root }),
      queue: { list: async () => {
        reads.push(id);
        if (id === "local") throw new Error("PRIVATE-ERROR");
        return { held: true, items: ["local", "other"].map(serverId => ({
          id: "PRIVATE-ID", text: "PRIVATE-TEXT", seq: 989182, state: "queued", enqueuedAt: "invalid",
          sender: { kind: "agent_message", agentId, serverId, title: "PRIVATE-TITLE" },
          attachments: [{ url: "PRIVATE-URL" }], providerSwitch: { provider: "PRIVATE-PROVIDER" },
        })) };
      } },
    }),
  } } as unknown as HostPaseoApi;
  const panel = async (agentId?: string, enabled = true) => {
    const raw = await handleWorkspaceTeamState({ workspaceId: root.workspaceId, agentId }, paseo, { ...DEFAULT_TEAM_SETTINGS, enabled }, homeDir);
    assert.doesNotMatch(JSON.stringify(raw), /PRIVATE|989182|providerSwitch|attachments/);
    return getWorkspaceTeamStateRpc.output.parse(raw);
  };
  for (const result of [await panel("local"), await panel("absent"), await panel("other"), await panel(agentId, false)]) {
    assert.ok(result.agents.every(agent => !Object.hasOwn(agent, "messageQueue")));
  }
  assert.deepEqual(reads, []);
  const expected = {
    queuedCount: 2, commanderQueuedCount: 1, humanQueuedCount: 0, dispatchingCount: 0, held: true, oldestWaitMs: null,
  };
  const inferred = await panel();
  assert.equal(inferred.activeCommanderId, agentId);
  for (const state of [inferred, await panel(agentId)]) {
    const view = (id: string) => state.agents.find(agent => agent.agentId === id)!;
    assert.deepEqual(view("remote").messageQueue, expected);
    assert.ok(view("remote").isExternalWorktree);
    assert.equal(view("local").messageQueue, null);
    assert.equal(view("local").syncStatus, view("remote").syncStatus);
    for (const id of ["foreign", "idle", agentId]) assert.ok(!Object.hasOwn(view(id), "messageQueue"));
  }
  const raw = await handleRosterCallDetail({ agentId }, paseo, settings, homeDir);
  assert.doesNotMatch(JSON.stringify(raw), /PRIVATE|989182|providerSwitch|attachments/);
  const detail = getRosterCallDetailRpc.output.parse(raw);
  assert.equal(detail.source, "live-fallback");
  assert.equal(detail.error, null);
  assert.equal(detail.snapshot?.agentListError, null);
  assert.deepEqual(detail.snapshot?.agents.map(agent => agent.messageQueue), [null, expected, undefined]);
  assert.match(detail.snapshot!.markdownText!, /消息排队 2（指挥 1、人类 0），队列已暂停/);
  assert.match(detail.snapshot!.markdownText!, /消息队列状态未知/);
  assert.doesNotMatch(detail.snapshot!.markdownText!, /最早等待/);
  assert.deepEqual(reads, ["local", "remote", "local", "remote", "local", "remote"]);
});

test("a newer panel scan supersedes stale running snapshots, including removed or reassigned children", async () => {
  const root = {
    id: agentId, cwd, workspaceId: "workspace", provider: "codex", title: null, labels: {}, metadata: {},
    model: "old", currentModeId: null, updatedAt: recordedAt, status: "idle",
  };
  const labels = { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "qa" };
  const busy = { ...root, labels, status: "running" };
  const changes = [
    { id: "idle", status: "idle" }, { id: "closed", status: "closed" },
    { id: "archived", archivedAt: recordedAt }, { id: "background", background: true },
    { id: "detached", labels: {} }, { id: "other", labels: { ...labels, [PARENT_AGENT_ID_LABEL]: "other-parent" } },
    { id: "conflict", labels: { ...labels, [LABEL_KEYS.kind]: "commander" } },
    { id: "title", labels: { [PARENT_AGENT_ID_LABEL]: agentId }, title: "[qa] #3" },
  ];
  const older = [root, ...changes.map(({ id }) => ({ ...busy, id })), { ...busy, id: "missing" }];
  const latest = changes.map(change => ({ ...busy, ...change }));
  const reads: string[] = [];
  const paseo = { agents: {
    list: async ({ filter }: HostAgentListOptions) => ({
      entries: (filter?.labels ? latest : older).map(agent => ({ agent })), pageInfo: { nextCursor: null },
    }),
    ref: (id: string) => ({
      refresh: async () => ({ agent: root }),
      queue: { list: async () => { reads.push(id); return { held: false, items: [] }; } },
    }),
  } } as unknown as HostPaseoApi;
  const state = await handleWorkspaceTeamState({ workspaceId: "workspace", agentId }, paseo, DEFAULT_TEAM_SETTINGS, homeDir);
  const view = (id: string) => state.agents.find(agent => agent.agentId === id);
  assert.equal(view("idle")?.status, "idle");
  assert.equal(view("closed")?.status, "closed");
  assert.equal(view("archived"), undefined);
  assert.equal(view("background")?.background, true);
  assert.equal(view("detached")?.parentAgentId, null);
  assert.equal(view("other")?.parentAgentId, "other-parent");
  assert.equal(view("conflict")?.sessionKind, "conflict");
  assert.ok(state.agents.every(agent => !Object.hasOwn(agent, "messageQueue")));
  assert.deepEqual(reads, []);
});

for (const entry of ["team_get_roster", "team.workspace_state", "live-fallback"]) {
  for (const change of ["remote parent", "detached", "idle", "disabled during member refresh", "disabled during queue.list"]) {
    test(`${entry} omits queue data after a late change: ${change}`, async () => {
      const root = commanderSnapshot("A", cwd);
      const labels = { [PARENT_AGENT_ID_LABEL]: root.id, [LABEL_KEYS.role]: "qa" };
      const child = { ...root, id: "M", labels, model: null, currentModeId: null, updatedAt: recordedAt };
      const latest = {
        "remote parent": { ...child, labels: { ...labels, "paseo.parent-server-id": "remote" } },
        detached: { ...child, labels: { [LABEL_KEYS.role]: "qa" } },
        idle: { ...child, status: "idle" },
        "disabled during member refresh": child,
        "disabled during queue.list": child,
      }[change];
      const reads: string[] = [];
      let refreshed = 0, enabled = true;
      const paseo = { agents: {
        list: async () => ({ entries: [{ agent: root }, { agent: child }], pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({
          address: { serverId: "local" },
          refresh: async () => {
            if (id === root.id) return { agent: { ...root, metadata: { [METADATA_KEYS.teamEnabled]: enabled } } };
            refreshed++;
            if (change === "disabled during member refresh") enabled = false;
            return { agent: latest };
          },
          queue: { list: async () => {
            reads.push(id);
            if (change === "disabled during queue.list") enabled = false;
            return { held: true, items: [] };
          } },
        }),
      } } as unknown as HostPaseoApi;
      const run = async () => {
        if (entry === "team.workspace_state") {
          return handleWorkspaceTeamState({ workspaceId: root.workspaceId, agentId: root.id }, paseo, DEFAULT_TEAM_SETTINGS, homeDir);
        }
        if (entry === "live-fallback") {
          const detail = await handleRosterCallDetail({ agentId: root.id }, paseo, settings, homeDir);
          assert.equal(detail.source, "live-fallback");
          return detail.snapshot!;
        }
        const result = await createRosterTool(settings.getSettings, homeDir).execute({}, {
          agent: root, notifications, paseo, signal: new AbortController().signal,
        });
        return extractEmbeddedRosterOutput(result).snapshot!;
      };
      const result = await run();
      const row = result.agents.find(agent => agent.agentId === child.id);
      assert.ok(row);
      assert.equal(refreshed, 1);
      assert.deepEqual(reads, change === "disabled during queue.list" ? [child.id] : []);
      assert.ok(!Object.hasOwn(row, "messageQueue"));
      assert.doesNotMatch(JSON.stringify(result), /消息队列已暂停|消息队列状态未知/);
    });
  }
}

test("panel infers a Commander after merging a child promoted to local or worktree Commander", async () => {
  const root = commanderSnapshot("A", cwd);
  const parent = { [PARENT_AGENT_ID_LABEL]: root.id };
  const busy = { ...root, id: "M", labels: { ...parent, [LABEL_KEYS.role]: "qa" } };
  const plain = { ...root, id: "B", labels: parent };
  for (const workspaceId of [root.workspaceId, "other-worktree"]) {
    const promoted = { ...plain, workspaceId, labels: { ...parent, [LABEL_KEYS.kind]: "commander" } };
    const reads: string[] = [];
    const paseo = { agents: {
      list: async ({ filter }: HostAgentListOptions) => ({
        entries: (filter?.labels ? [promoted, busy] : [root, plain, busy]).map(agent => ({ agent })),
        pageInfo: { nextCursor: null },
      }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === root.id ? root : busy }),
        queue: { list: async () => { reads.push(id); return { held: false, items: [] }; } },
      }),
    } } as unknown as HostPaseoApi;
    const panel = (agentId?: string) => handleWorkspaceTeamState({ workspaceId: root.workspaceId, agentId },
      paseo, DEFAULT_TEAM_SETTINGS, homeDir);
    const result = await panel();
    const local = workspaceId === root.workspaceId;
    assert.equal(result.agents.find(agent => agent.agentId === plain.id)?.sessionKind, "nested-commander");
    assert.equal(result.activeCommanderId, local ? null : root.id);
    assert.deepEqual(reads, local ? [] : [busy.id]);
    assert.equal(Object.hasOwn(result.agents.find(agent => agent.agentId === busy.id)!, "messageQueue"), !local);
    if (local) {
      await panel(root.id);
      assert.deepEqual(reads, [busy.id]);
    }
  }
});

test("live roster fallback and panel recheck settings after provider discovery", async () => {
  const root = {
    id: agentId, cwd, workspaceId: "workspace", provider: "codex", title: null, labels: {}, metadata: {},
    model: null, currentModeId: null, updatedAt: recordedAt, status: "running",
  };
  const child = { ...root, id: "busy", labels: { [PARENT_AGENT_ID_LABEL]: agentId, [LABEL_KEYS.role]: "qa" } };
  const reads: string[] = [];
  const paseo = { agents: {
    list: async () => ({ entries: [root, child].map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({
      refresh: async () => ({ agent: root }),
      queue: { list: async () => { reads.push(id); return { held: false, items: [] }; } },
    }),
  } } as unknown as HostPaseoApi;
  let values = DEFAULT_TEAM_SETTINGS;
  const cache = { ...settings, getSettings: () => values };
  const listModels = async () => {
    await Promise.resolve();
    values = { ...DEFAULT_TEAM_SETTINGS, enabled: false };
    return [];
  };
  const detail = await handleRosterCallDetail({ agentId }, paseo, cache, homeDir, { bind() {}, ensureFresh: listModels });
  assert.equal(detail.source, "live-fallback");
  assert.equal(detail.snapshot?.agents[0].agentId, "busy");
  assert.doesNotMatch(JSON.stringify(detail), /messageQueue|消息队列状态未知/);
  values = DEFAULT_TEAM_SETTINGS;
  const state = await handleWorkspaceTeamState({ agentId, workspaceId: root.workspaceId }, paseo, values, homeDir,
    listModels, undefined, cache.getSettings);
  assert.ok(state.agents.every(agent => !Object.hasOwn(agent, "messageQueue")));
  assert.deepEqual(reads, []);
});

async function swarmRpcFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "team-rpc-"));
  for (const id of ["worker", "helper", "lead"]) await mkdir(join(directory, id));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const values = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "main" })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { durationHours: null, concurrencyMode: "target", targetConcurrency: 8 }),
  };
  delete values.swarmMode.autoDispatch;
  delete values.swarmMode.peerWake;
  const store = new SwarmStore({ directory });
  const runtime = new SwarmRuntimeService({
    homeDir, store, getSettings: () => values, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const root = { ...commanderSnapshot(agentId, cwd), model: "main", currentModeId: null, updatedAt: recordedAt };
  const rows: Partial<HostAgent>[] = [root];
  const paseo = {
    agents: {
      list: async ({ filter }: HostAgentListOptions = {}) => {
        const parent = filter?.labels?.[PARENT_AGENT_ID_LABEL];
        const workspaceId = (filter as { workspaceId?: string })?.workspaceId;
        const filtered = rows.filter(agent => (!workspaceId || agent.workspaceId === workspaceId) &&
          (!parent || agent.parentAgentId === parent));
        return { entries: filtered.map(agent => ({ agent })), pageInfo: { nextCursor: null } };
      },
      ref: (id: string) => ({
        address: { serverId: "local" }, refresh: async () => ({ agent: rows.find(row => row.id === id) }),
        queue: { list: async () => ({ held: false, items: [] }) },
        send: async () => {},
      }),
    },
    workspaces: { ref: (id: string) => ({ refresh: async () => ({
      id, workspaceDirectory: join(directory, id), workspaceKind: "worktree", branch: "swarm/" + id,
      parentWorkspaceId: id === "helper" ? "lead" : root.workspaceId,
    }) }) },
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    providers: { snapshot: async () => ({ generatedAt: recordedAt, entries: [] }) },
  } as unknown as HostPaseoApi;
  return { directory, values, runtime, store, root, rows, paseo };
}

const poolOwner = { id: "owner", service: false, permissions: ["daemon.manage"] };

test("controlled pool RPCs use the host service for runtime work and publish pool snapshots and deltas", async t => {
  const { values, runtime, root, paseo, store } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, undefined, paseo);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id, serverId: "local" };
  const panel = { workspaceId: root.workspaceId, rootCommanderId: root.id, dashboardVersion: 1, poolProjectionVersion: 1 };
  const scoped = Proxy.revocable(paseo, {});
  const context = { paseo: scoped.proxy, account: poolOwner, origin: { sessionId: "ui" } };
  const mutate = t.mock.method(runtime, "mutateSwarmPool");
  const decide = t.mock.method(runtime, "decideSwarmPool");
  const detail = t.mock.method(runtime, "getSwarmPoolDetail");
  const observed = t.mock.method(runtime, "observePaseo");
  const events: SwarmUpdatesEvent[] = [];
  const stop = runtime.subscribeUpdates(scope, event => { events.push(event); });
  t.after(stop);
  const enqueue = { ...scope, action: "enqueue", operationId: "enqueue", expectedVersion: 0, pool: [],
    tasks: [{ taskId: "work", roleId: "backend", title: "Review", goal: "Check implementation", priority: 8 }] };
  const applied = mutateSwarmPoolRpc.output.parse(await handlers.get("team.swarm_pool_mutate")!(enqueue, context));
  assert.partialDeepStrictEqual(applied, { ok: true, mode: "applied", enqueued: 1 });
  assert.ok(events.some(event => event.rootCommanderId === root.id && event.revision === applied.revision));
  const state = store.getState("local", root.id)!;
  const run = { runId: state.board.runId, generation: state.board.generation };
  const task = { ...scope, ...run, taskId: "work" };
  const read = await handlers.get("team.swarm_pool_detail")!(task, context);
  assert.partialDeepStrictEqual(read, { ok: true, claimMode: "exclusive", taskId: "work", participants: [] });
  const stale = await handlers.get("team.swarm_pool_mutate")!({
    ...task, action: "reprioritize", operationId: "stale", expectedVersion: 10, priority: 1,
  }, context);
  assert.deepEqual(stale, { ok: false, mode: "rejected", code: "VERSION_CONFLICT" });
  const proposal = { ...state.board, revision: state.board.revision + 1,
    tasks: state.board.tasks.map(row => ({ ...row, approvalState: "proposed" as const })) };
  const saved = await store.withRootLock("local", root.id, () => store.saveState(state, { board: proposal }));
  assert.ok(saved.ok);
  const approved = await handlers.get("team.swarm_pool_decide")!({
    ...task, operationId: "accept", expectedVersion: 1, decision: "approve_task",
  }, { ...context, origin: { agentId: root.id } });
  assert.partialDeepStrictEqual(approved, { ok: true, mode: "applied" });
  const board = getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!(panel, context));
  const changes = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!({
    ...panel, ...run, afterSeq: 0,
  }, context));
  const poolOnly = { workspaceId: root.workspaceId, rootCommanderId: root.id, poolProjectionVersion: 1 };
  const delta = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!({
    ...poolOnly, ...run, afterSeq: 0,
  }, context));
  assert.equal("dashboard" in delta, false);
  assert.deepEqual(delta.queueSummary, changes.queueSummary);
  const workspace = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: root.workspaceId, agentId: root.id,
  }, context));
  assert.equal(workspace.poolProjectionVersion, 1);
  assert.equal(workspace.swarmBoard?.runId, run.runId);
  assert.equal(Object.hasOwn(workspace.swarmBoard, "poolProjectionVersion"), false);
  for (const snapshot of [board.board, changes, delta]) {
    assert.equal(snapshot?.poolProjectionVersion, 1);
    assert.equal(snapshot.poolVersion, applied.poolVersion);
    assert.equal(snapshot.queueSummary?.waitingRoleCapacity, 1);
    assert.partialDeepStrictEqual(snapshot.tasks[0], {
      claimMode: "exclusive", priority: 8, pendingReason: "waiting_role_capacity", participantCount: 0, submittedCount: 0,
    });
  }
  assert.equal(board.dashboard?.version, 1);
  assert.equal(board.dashboard?.poolProjectionVersion, 1);
  assert.deepEqual(changes.dashboard?.queueSummary, board.dashboard?.queueSummary);
  scoped.revoke();
  await runtime.flush();
  for (const invocation of [...mutate.mock.calls, ...decide.mock.calls, ...detail.mock.calls]) {
    assert.equal(invocation.arguments[0], paseo);
    assert.equal(invocation.arguments[1]?.id, root.id);
    assert.equal(invocation.arguments[1]?.identity?.kind, "root-commander");
  }
  assert.ok(observed.mock.calls.every(call => call.arguments[0] === paseo));
  assert.ok([...runtime["views"].values()].every(view => view.paseo === paseo));
});

test("an active pool serves strict v0.21 pages and negotiated pool projections from the same run", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, undefined, paseo);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const context = { paseo, account: poolOwner };
  const applied = await handlers.get(mutateSwarmPoolRpc.name)!({
    ...scope, action: "enqueue", operationId: "joint", expectedVersion: 0, pool: [],
    tasks: [{ taskId: "joint", roleId: "backend", title: "Review", goal: "Check implementation",
      priority: 9, claimMode: "collaborative", settlement: "quorum", quorum: 2, maxParticipants: 3 }],
  }, context);
  assert.partialDeepStrictEqual(applied, { ok: true, mode: "applied" });

  // The frozen pre-dashboard schemas pin the same strict board, claims, watchdog and events as v0.21.2.
  const { v019State, v019Detail, v019Changes } = frozenRpcDecodersV0191AndV0192();
  const dashboard = z.strictObject(SwarmDashboardProjectionV1Schema.shape).omit({
    poolProjectionVersion: true, poolVersion: true, desiredByRole: true, workerSummaries: true,
    queueSummary: true, coParticipationEdges: true,
  });
  const legacyChanges = v019Changes.extend({ dashboard: dashboard.optional() });
  const state = await handlers.get(getWorkspaceTeamStateRpc.name)!({ workspaceId: root.workspaceId, agentId: root.id }, context);
  assert.partialDeepStrictEqual(state, { dashboardVersion: 1, poolProjectionVersion: 1 });
  const board = v019State.parse(state).swarmBoard;
  assert.ok(board);
  const cursor = { runId: board.runId, generation: board.generation };
  for (const panel of [scope, { ...scope, dashboardVersion: 1 }]) {
    const detail = getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!(panel, context));
    assert.deepEqual(v019Detail.parse(detail).board?.tasks, board.tasks);
    if ("dashboardVersion" in panel) dashboard.parse(detail.dashboard);
    else assert.equal(Object.hasOwn(detail, "dashboard"), false);
    const changes = async (afterSeq: number) => legacyChanges.parse(await handlers.get(getSwarmChangesRpc.name)!({
      ...panel, ...cursor, afterSeq,
    }, context));
    const page = await changes(0);
    assert.equal(page.ok, true);
    assert.deepEqual(page.tasks, board.tasks);
    assert.equal(Object.hasOwn(page, "dashboard"), "dashboardVersion" in panel);
    assert.deepEqual((await changes(page.eventSeq)).tasks, []);

    const negotiated = { ...panel, poolProjectionVersion: 1 };
    const full = getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!(negotiated, context));
    const delta = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!({
      ...negotiated, ...cursor, afterSeq: page.eventSeq,
    }, context));
    assert.deepEqual(delta.events, []);
    for (const snapshot of [full.board, delta]) {
      assert.ok(snapshot);
      SwarmPoolProjectionSchema.parse(z.object(SwarmPoolProjectionSchema.shape).parse(snapshot));
      assert.partialDeepStrictEqual(snapshot.tasks[0], {
        priority: 9, claimMode: "collaborative", settlement: "quorum", quorum: 2, maxParticipants: 3,
        participantCount: 0, submittedCount: 0, participants: [], pendingReason: "waiting_role_capacity",
      });
      assert.equal(snapshot.watchdog?.taskRisks?.[0].required, 2);
    }
    for (const projection of [full.dashboard, delta.dashboard]) {
      if ("dashboardVersion" in panel) assert.equal(projection?.poolProjectionVersion, 1);
      else assert.equal(projection, undefined);
    }
  }
});

test("team.swarm_events paginates v0.21.2 strict events and exposes pool rows only on negotiation", async t => {
  const { values, runtime, root, paseo, store } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, undefined, paseo);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const context = { paseo, account: poolOwner };
  const taskId = "review";
  const created = await handlers.get(mutateSwarmPoolRpc.name)!({
    ...scope, action: "enqueue", operationId: "new", expectedVersion: 0, pool: [],
    tasks: [{ taskId, roleId: "backend", title: "Review", goal: "Verify files" }],
  }, context);
  assert.partialDeepStrictEqual(created, { ok: true, mode: "applied" });
  const state = store.getState("local", root.id)!;
  const start = state.journal!.seq;
  const seat = { taskId, workerId: "worker", slotId: "slot", claimId: "claim" };
  const saved = await store.withRootLock("local", root.id, () => store.saveState(state, {
    context: { explicitEvents: [
      { kind: "worker_changed", workerId: seat.workerId },
      { kind: "file_claimed", path: "src/main.ts", ...seat },
      { kind: "participant_changed", ownerAgentId: "member", ...seat },
      { kind: "file_released", path: "src/main.ts", ...seat },
      { kind: "pool_changed" },
    ] },
  }));
  assert.ok(saved.ok);
  const query = { ...scope, runId: state.board.runId, generation: state.board.generation, limit: 1 };
  const handle = handlers.get("team.swarm_events")!;
  const read = (input: object) => handle({ ...query, ...input }, context);
  const { v0212Events } = frozenRpcDecodersV0191AndV0192();
  const legacy = async (input: object) => v0212Events.parse(await read(input));
  const full = getSwarmEventsRpc.output.parse(await read({ afterSeq: start, limit: 5, poolProjectionVersion: 1 }));
  assert.deepEqual(full.events.map(event => event.kind),
    ["worker_changed", "file_claimed", "participant_changed", "file_released", "pool_changed"]);
  assert.partialDeepStrictEqual(full.events[1], seat);
  assert.equal(v0212Events.safeParse(full).success, false);
  assert.equal(v0212Events.safeParse({ ...full, events: [full.events[1]] }).success, false);
  const first = await legacy({ afterSeq: start });
  assert.deepEqual(first.events.map(event => event.kind), ["file_claimed"]);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextAfterSeq, start + 2);
  const last = await legacy({ afterSeq: first.nextAfterSeq });
  assert.deepEqual(last.events.map(event => event.kind), ["file_released"]);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextAfterSeq, full.eventSeq);
  const hidden = await legacy({ afterSeq: start + 4 });
  assert.deepEqual(hidden.events, []);
  assert.equal(hidden.nextAfterSeq, full.eventSeq);
  assert.equal(hidden.hasMore, false);
  const newest = await legacy({ beforeSeq: full.eventSeq + 1 });
  assert.deepEqual(newest.events, last.events);
  assert.equal(newest.hasMore, true);
  assert.equal(newest.nextBeforeSeq, start + 4);
  const older = await legacy({ beforeSeq: newest.nextBeforeSeq });
  assert.deepEqual(older.events, first.events);
  const single = await legacy({ beforeSeq: newest.nextBeforeSeq, kind: "file_claimed" });
  assert.equal(single.nextBeforeSeq, null);
  assert.equal(single.hasMore, false);
  await assert.rejects(async () => read({ afterSeq: start, beforeSeq: full.eventSeq }));
  await assert.rejects(async () => read({ poolProjectionVersion: 2 }));
});

test("host identity, local Root and workspace checks reject spoofed pool writes and out-of-scope reads", async t => {
  const { values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, undefined, paseo);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const child = { ...root, id: "child", parentAgentId: root.id };
  rows.push(child, { ...root, id: "second" });
  const mutate = t.mock.method(runtime, "mutateSwarmPool");
  const decide = t.mock.method(runtime, "decideSwarmPool");
  const denied = { ok: false, mode: "rejected", code: "UNAUTHORIZED" };
  const input = { ...scope, action: "scale_pool", operationId: "scale", expectedVersion: 0, pool: [{ roleId: "backend", count: 1 }] };
  const owner = { paseo, account: poolOwner };
  const write = handlers.get(mutateSwarmPoolRpc.name)!;
  for (const caller of [
    { paseo }, { ...owner, origin: { agentId: child.id } }, { ...owner, origin: { scheduleId: "job" } },
    { paseo, account: { ...poolOwner, service: true } }, { paseo, account: { ...poolOwner, permissions: ["workspace.read"] } },
  ]) assert.deepEqual(await write(input, caller), denied);
  assert.deepEqual(await write({ ...input, serverId: "remote" }, owner), denied);
  assert.deepEqual(await write({ ...input, workspaceId: "other" }, owner), denied);
  assert.deepEqual(await write({ ...input, rootCommanderId: child.id }, owner), denied);
  assert.deepEqual(await write({ ...input, rootCommanderId: "second" }, { ...owner, origin: { agentId: root.id } }), denied);
  const legacy = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => legacy.services.dispose());
  assert.deepEqual(await legacy.get(mutateSwarmPoolRpc.name)!(input, owner), denied);
  assert.deepEqual(await handlers.get(decideSwarmPoolRpc.name)!({
    ...scope, taskId: "work", expectedVersion: 1, operationId: "approve", decision: "approve_task",
  }, { paseo }), denied);
  assert.equal(mutate.mock.callCount() + decide.mock.callCount(), 0);
  const read = handlers.get(getSwarmPoolDetailRpc.name)!;
  assert.partialDeepStrictEqual(await read({ ...scope, taskId: "work", workspaceId: "other" }, { paseo }),
    { ok: false, code: "UNAUTHORIZED", participants: [], participations: [] });
  assert.partialDeepStrictEqual(await read({ ...scope, taskId: "work" }, { paseo }), { ok: false, code: "TASK_NOT_FOUND" });
});

test("sleeping dashboard reads and unauthorized writes never load a commander", async t => {
  const { values, runtime, root, rows, paseo, store } = await swarmRpcFixture(t);
  const original = paseo.agents.ref;
  const reload = t.mock.fn(async () => {
    rows[0] = root;
    await runtime.onAgentOpened(paseo, root);
  });
  t.mock.method(paseo.agents, "ref", (id: string) => ({ ...original(id), reload }));
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, undefined, paseo);
  t.after(() => handlers.services.dispose());
  const owner = { paseo, account: poolOwner };
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const write = handlers.get(mutateSwarmPoolRpc.name)!;
  const enqueue = { ...scope, action: "enqueue", operationId: "first", expectedVersion: 0, pool: [],
    tasks: [{ taskId: "work", roleId: "backend", title: "Review", goal: "Check implementation" }] };
  assert.partialDeepStrictEqual(await write(enqueue, owner), { ok: true });
  const state = store.getState("local", root.id)!;
  const { runId, generation } = state.board;
  const task = { ...scope, runId, generation, taskId: "work" };
  const update = { ...task, action: "reprioritize", priority: 7, operationId: "edit", expectedVersion: 1 };
  const sleeping = { ...root, status: "closed" as const };
  rows[0] = sleeping;
  await runtime.onAgentEnded(paseo, sleeping);
  assert.partialDeepStrictEqual(await handlers.get(getSwarmPoolDetailRpc.name)!(task, owner), { ok: true });
  assert.partialDeepStrictEqual(await handlers.get(getSwarmBoardDetailRpc.name)!({ ...scope, dashboardVersion: 1 }, owner),
    { ok: true, found: true });
  const panel = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: root.workspaceId, agentId: root.id,
  }, owner));
  assert.equal(panel.swarmBoard?.runId, runId);
  const stop = await handlers.get(swarmUpdatesSubscription.name)!(scope, {
    ...owner, signal: t.signal, push: async () => {},
  });
  assert.ok(typeof stop === "function");
  stop();
  for (const caller of [
    { paseo }, { ...owner, origin: { agentId: "child" } }, { ...owner, origin: { scheduleId: "job" } },
    { paseo, account: { ...poolOwner, service: true } }, { paseo, account: { ...poolOwner, permissions: ["workspace.read"] } },
  ]) {
    assert.partialDeepStrictEqual(await write(update, caller), { ok: false });
    assert.partialDeepStrictEqual(await handlers.get("team.swarm_brief_decide")!({
      ...scope, runId, generation, decision: "confirm", briefVersion: 1, operationId: "confirm", expectedVersion: 1,
    }, caller), { ok: false });
  }
  for (const patch of [{ workspaceId: "foreign" }, { serverId: "other" }, { runId: "other" }]) {
    assert.partialDeepStrictEqual(await write({ ...update, ...patch }, owner), { ok: false });
  }
  for (const patch of [{ archivedAt: recordedAt }, { background: true },
    { metadata: { [METADATA_KEYS.teamEnabled]: false } }, { parentAgentId: "other" }]) {
    rows[0] = { ...sleeping, ...patch };
    assert.partialDeepStrictEqual(await write(update, owner), { ok: false });
  }
  rows.length = 0;
  assert.partialDeepStrictEqual(await write(update, owner), { ok: false });
  assert.equal(reload.mock.callCount(), 0);
  rows.push(sleeping);
  assert.partialDeepStrictEqual(await write(update, owner), { ok: true, mode: "applied" });
  assert.equal(reload.mock.callCount(), 1);
});

test("a proposed pool write refreshes only the matching dashboard subscription", async t => {
  const { values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, undefined, paseo);
  t.after(() => handlers.services.dispose());
  rows.push({ ...root, id: "other" });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events: SwarmDirectoryUpdatesEvent[] = [];
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  for (const rootCommanderId of [root.id, "other"]) {
    await handlers.get(swarmDirectoryUpdatesSubscription.name)!({ ...scope, rootCommanderId }, {
      paseo, signal: controller.signal, push: async event => { events.push(swarmDirectoryUpdatesSubscription.event.parse(event)); },
    });
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(runtime, "mutateSwarmPool", async () => ({ ok: true, mode: "proposed" }));
  const result = await handlers.get(mutateSwarmPoolRpc.name)!({
    ...scope, action: "scale_pool", expectedVersion: 0, operationId: "scale", pool: [{ roleId: "backend", count: 1 }],
  }, { paseo, account: poolOwner });
  assert.deepEqual(result, { ok: true, mode: "proposed" });
  t.mock.timers.tick(350);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.filter(event => event.reason === "dirty").map(event => event.rootCommanderId), [root.id]);
});

test("workspace_state advertises pool v1 before a run and during a v0.21 run without projecting pool data", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const context = { paseo };
  const panel = { workspaceId: root.workspaceId, rootCommanderId: root.id, dashboardVersion: 1, poolProjectionVersion: 1 };
  const workspace = async () => getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: root.workspaceId, agentId: root.id,
  }, context));
  const detail = async () => getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!(panel, context));
  function assertNoPoolData(snapshot: object) {
    for (const key of ["poolProjectionVersion", "poolVersion", "desiredByRole", "workerSummaries", "queueSummary", "coParticipationEdges"]) {
      assert.equal(Object.hasOwn(snapshot, key), false, key);
    }
  }

  const empty = await workspace();
  assert.partialDeepStrictEqual(empty, { dashboardVersion: 1, poolProjectionVersion: 1 });
  assert.equal(empty.swarmBoard, undefined);
  const before = await detail();
  assert.partialDeepStrictEqual(before, { ok: true, found: false, board: null, dashboard: { runId: null } });
  assertNoPoolData(before.dashboard!);

  const plan = await runtime.planDispatch(paseo, root, {
    operationId: "legacy", tasks: [{ taskId: "api", roleId: "backend", title: "API", goal: "Test" }],
  });
  if (!plan.ok) assert.fail(plan.code);
  const live = await workspace();
  assert.partialDeepStrictEqual(live, { dashboardVersion: 1, poolProjectionVersion: 1 });
  assert.equal(live.swarmBoard?.runId, plan.runId);
  const after = await detail();
  assert.equal(after.board?.tasks[0].status, "pending");
  const changes = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!({
    ...panel, runId: plan.runId, generation: plan.generation, afterSeq: after.board.eventSeq,
  }, context));
  assert.equal(changes.ok, true);
  assert.deepEqual(changes.events, []);
  assert.deepEqual(changes.tasks, []);
  for (const snapshot of [live.swarmBoard, after.board, after.dashboard, changes, changes.dashboard]) {
    assert.ok(snapshot);
    assertNoPoolData(snapshot);
  }
});

test("workspace_state skips empty Root preparation while V1 detail verifies absence without publishing a scan", async t => {
  const { values, runtime, root, paseo, store } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const snapshots = t.mock.method(runtime, "getWorkspaceBoardSnapshot");
  const lock = t.mock.method(store, "withRootLock");
  const publish = t.mock.method(runtime["lastCommittedScanSeq"], "set");
  const view = t.mock.method(runtime["views"], "set");
  const prepare = runtime["prepare"].bind(runtime);
  const prepared = t.mock.fn(prepare);
  runtime["prepare"] = prepared;
  const panel = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: root.workspaceId, agentId: root.id,
  }, { paseo }));
  assert.equal(panel.dashboardVersion, 1);
  assert.equal(panel.swarmBoard, undefined);
  assert.equal(snapshots.mock.callCount(), 1);
  assert.equal(snapshots.mock.calls[0].arguments[2]?.dashboardVersion, undefined);
  assert.equal(prepared.mock.callCount(), 0);
  assert.equal(lock.mock.callCount(), 0);
  const detail = getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!({
    ...scope, dashboardVersion: 1,
  }, { paseo }));
  assert.partialDeepStrictEqual(detail, { ok: true, found: false, board: null, dashboard: { runId: null } });
  assert.equal(prepared.mock.callCount(), 1);
  assert.equal(lock.mock.callCount(), 1);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(view.mock.callCount(), 0);
});

for (const window of ["duration", "fixed", "manual"]) {
  test("v0.19.2 decodes registered workspace and preview JSON with a live board and Swarm off, " + window, async t => {
    const now = Date.parse(recordedAt);
    t.mock.timers.enable({ apis: ["Date"], now });
    const { values, runtime, root, paseo } = await swarmRpcFixture(t);
    const { v019State, v019Preview } = frozenRpcDecodersV0191AndV0192();
    Object.assign(root, { title: "Team lead" });
    const fixedExpiresAt = window === "fixed" ? now + 90_000 : null;
    const durationHours = window === "manual" ? null : 2;
    values.swarmMode = buildSwarmModeTogglePatch(values.swarmMode, true, { durationHours, fixedExpiresAt, autoDispatch: false });
    const plan = await runtime.planDispatch(paseo, root, {
      operationId: "start", tasks: [{ taskId: "api", roleId: "backend", title: "API", goal: "Test" }],
    });
    if (!plan.ok) assert.fail(plan.code);
    const post = await runtime.executeBoardAction(paseo, root, {
      action: "post", messageKind: "finding", expectedVersion: plan.revision, operationId: "post",
      body: "Private note", summary: "Ready",
    });
    if (!post.ok) assert.fail(post.code);
    const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
    t.after(() => handlers.services.dispose());
    for (const enabled of [true, false]) {
      if (!enabled) values.swarmMode = buildSwarmModeTogglePatch(values.swarmMode, false);
      const state = v019State.parse(JSON.parse(JSON.stringify(
        await handlers.get("team.workspace_state")!({ workspaceId: root.workspaceId, agentId: root.id }, { paseo }),
      )));
      const preview = v019Preview.parse(JSON.parse(JSON.stringify(
        await handlers.get("team.preview_prompt")!({ cwd }, { paseo }),
      )));
      assert.partialDeepStrictEqual(state.swarmMode, { enabled, active: enabled, durationHours, fixedExpiresAt });
      assert.deepEqual(preview.swarmMode, state.swarmMode);
      if (!enabled) continue;
      assert.equal(state.swarmBoard?.runId, plan.runId);
      assert.equal(state.swarmBoard.tasks[0].taskId, "api");
      assert.equal(state.swarmBoard.recentMessages[0].body, "Private note");
      assert.equal(state.swarmBoard.agentTitlesAuthoritative, true);
      assert.deepEqual(state.swarmBoard.agentTitles, [{ agentId: root.id, title: "Team lead" }]);
      assert.deepEqual(state.swarmBoard.removedAgentTitleIds, []);
      assert.equal(v019State.safeParse({ ...state, swarmBoard: { ...state.swarmBoard, dashboardVersion: 1 } }).success, false);
    }
  });
}

for (const stage of ["empty", "active", "draining"]) {
  test("v0.19.1 and v0.19.2 decode registered board detail and changes without dashboardVersion, " + stage, async t => {
    const now = Date.parse(recordedAt);
    t.mock.timers.enable({ apis: ["Date"], now });
    const { values, runtime, root, paseo } = await swarmRpcFixture(t);
    const { v019Detail, v019Changes } = frozenRpcDecodersV0191AndV0192();
    const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, {
      opened: new Map(), configGeneration: new Map(),
      loadSwarmRun: (host, id) => runtime.loadRun(host.agents.ref(id).address.serverId, id),
    });
    t.after(() => handlers.services.dispose());
    const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
    Object.assign(root, { title: "Legacy Commander" });
    values.swarmMode = buildSwarmModeTogglePatch(values.swarmMode, true, { fixedExpiresAt: now + 5_000, autoDispatch: false });
    // An old client's cursor can outlive the run. The input still requires a positive generation.
    let cursor = { runId: "previous-run", generation: 1, afterSeq: 0 };
    if (stage !== "empty") {
      const plan = await runtime.planDispatch(paseo, root, {
        operationId: "plan", tasks: [{ taskId: "api", roleId: "backend", title: "API", goal: "Test" }],
      });
      if (!plan.ok) assert.fail(plan.code);
      const post = await runtime.executeBoardAction(paseo, root, {
        action: "post", messageKind: "finding", expectedVersion: plan.revision, operationId: "post",
        body: "Public update", summary: "Ready",
      });
      if (!post.ok) assert.fail(post.code);
      cursor = { ...cursor, runId: plan.runId, generation: plan.generation };
      if (stage === "draining") t.mock.timers.tick(5_001);
    }
    const detailJson = JSON.parse(JSON.stringify(await handlers.get("team.swarm_board_detail")!(scope, { paseo })));
    const changesJson = JSON.parse(JSON.stringify(await handlers.get("team.swarm_changes")!({ ...scope, ...cursor }, { paseo })));
    // The old detail envelope stripped unknown keys. Enforce its exact key set on the wire too.
    const detail = v019Detail.strict().parse(detailJson);
    const changes = v019Changes.parse(changesJson);
    assert.deepEqual(v019Detail.parse(detailJson), detailJson);
    assert.deepEqual(changes, changesJson);
    assert.equal(v019Detail.strict().safeParse({ ...detailJson, dashboard: null }).success, false);
    assert.equal(v019Changes.safeParse({ ...changesJson, dashboard: null }).success, false);
    if (stage === "empty") {
      assert.deepEqual(detail, { ok: false, found: false, board: null, error: "swarm-board-unavailable" });
      assert.partialDeepStrictEqual(changes, {
        ok: false, runId: null, generation: 0, needsResync: true, error: "swarm-board-unavailable", tasks: [], events: [],
      });
      return;
    }
    assert.equal(detail.ok, true);
    assert.equal(detail.found, true);
    assert.equal(detail.board?.status, stage);
    assert.equal(detail.board.runId, cursor.runId);
    assert.deepEqual(detail.board.agentTitles, [{ agentId: root.id, title: "Legacy Commander" }]);
    assert.equal(changes.ok, true);
    assert.equal(changes.runId, cursor.runId);
    assert.equal(changes.generation, cursor.generation);
    assert.equal(changes.tasks[0].taskId, "api");
    assert.ok(changes.events.some(event => event.kind === "message_posted"));
    assert.equal(changes.recentMessages?.[0].body, "Public update");
    assert.deepEqual(changes.agentTitles, detail.board.agentTitles);
    assert.equal(v019Detail.safeParse({ ...detail, board: { ...detail.board, dashboard: null } }).success, false);
    assert.equal(v019Changes.safeParse({ ...changes, events: [{ ...changes.events[0], extra: true }] }).success, false);
  });
}

test("v1 detail and sync can read a sleeping commander without making it active", async t => {
  const { values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId };
  const detail = async (rootCommanderId?: string) => getSwarmBoardDetailRpc.output.parse(
    await handlers.get(getSwarmBoardDetailRpc.name)!({ ...scope, rootCommanderId, dashboardVersion: 1 }, { paseo }));
  const sleeping = { ...root, status: "closed" as const, title: "Sleeping" };
  rows[0] = sleeping;
  const empty = await detail();
  assert.partialDeepStrictEqual(empty, {
    ok: true, found: false, board: null, dashboard: { rootCommanderId: root.id, runId: null },
    agentTitles: [{ agentId: root.id, title: sleeping.title }],
  });
  const panel = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!(scope, { paseo }));
  assert.equal(panel.activeCommanderId, null);
  const events: SwarmUpdatesEvent[] = [];
  const stop = await handlers.get(swarmUpdatesSubscription.name)!(scope, {
    paseo, signal: t.signal, push: async event => { events.push(swarmUpdatesSubscription.event.parse(event)); },
  });
  assert.ok(typeof stop === "function");
  await t.waitFor(() => assert.equal(events.length, 1));
  stop();
  assert.partialDeepStrictEqual(events[0], { reason: "sync", rootCommanderId: root.id, runId: null });

  rows.push({ ...sleeping, id: "second" });
  const unavailable = { ok: false, found: false, board: null, error: "swarm-board-unavailable" };
  assert.deepEqual(await detail(), unavailable);
  assert.deepEqual(await detail(root.id), empty);
  rows[1] = { ...root, id: "live" };
  assert.equal((await detail()).dashboard?.rootCommanderId, "live");
  rows.length = 0;
  assert.deepEqual(await detail(), unavailable);
  for (const patch of [
    { archivedAt: recordedAt }, { background: true }, { workspaceId: "other" },
    { metadata: { [METADATA_KEYS.teamEnabled]: false } },
    { parentAgentId: "parent", labels: { [LABEL_KEYS.kind]: "commander", [LABEL_KEYS.role]: "backend" } },
  ]) {
    rows[0] = { ...sleeping, ...patch };
    assert.deepEqual(await detail(), unavailable);
    assert.deepEqual(await detail(root.id), unavailable);
  }
});

test("a sleeping commander's saved board, history and changes load at the same revision", async t => {
  const { values, runtime, store, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const plan = await runtime.planDispatch(paseo, root, {
    operationId: "plan", tasks: [{ taskId: "api", roleId: "backend", title: "API", goal: "Test" }],
  });
  if (!plan.ok) assert.fail(plan.code);
  rows[0] = { ...root, status: "closed" };
  const saved = store.getState("local", root.id)!;
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const detail = getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!({
    ...scope, dashboardVersion: 1, poolProjectionVersion: 1,
  }, { paseo }));
  assert.ok(detail.ok && detail.board);
  assert.equal(detail.board.runId, plan.runId);
  const cursor = { ...scope, runId: detail.board.runId, generation: detail.board.generation };
  const history = getSwarmEventsRpc.output.parse(await handlers.get(getSwarmEventsRpc.name)!(cursor, { paseo }));
  const delta = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!({
    ...cursor, afterSeq: 0, dashboardVersion: 1, poolProjectionVersion: 1,
  }, { paseo }));
  for (const page of [history, delta]) {
    assert.partialDeepStrictEqual(page, { ok: true, needsResync: false, revision: saved.board.revision, runId: plan.runId });
    assert.equal(page.eventSeq, detail.board.eventSeq);
  }
  assert.equal(delta.dashboard?.rootCommanderId, root.id);
  assert.equal(store.getState("local", root.id), saved);
});

test("v1 detail distinguishes an empty run, scopes titles to the Root and refreshes them at a fixed cursor", async t => {
  const { values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const detail = async (input: object) => getSwarmBoardDetailRpc.output.parse(
    await handlers.get(getSwarmBoardDetailRpc.name)!({ ...scope, ...input }, { paseo }));
  Object.assign(root, { title: "Commander" });
  const outside = { ...root, id: "outside", title: "Other activity", parentAgentId: root.id, labels: {} };
  rows.push(outside, { ...outside, id: "unrelated", parentAgentId: "foreign", title: "Hidden" });
  assert.equal((await detail({})).ok, false);
  const empty = await detail({ dashboardVersion: 1 });
  assert.partialDeepStrictEqual(empty, {
    found: false, ok: true, board: null, dashboard: { runId: null, revision: 0, generation: 0 },
    agentTitles: [{ agentId: root.id, title: "Commander" }, { agentId: outside.id, title: outside.title }],
    agentTitlesAuthoritative: true,
  });
  assert.ok(empty.authoritativeCapacity);
  assert.deepEqual(empty.dashboard?.otherAgents.map(agent => agent.agentId), [outside.id]);
  assert.doesNotMatch(JSON.stringify(empty), /Hidden|unrelated/);
  const plan = await runtime.planDispatch(paseo, root, {
    operationId: "plan", tasks: [{ taskId: "api", roleId: "backend", title: "API", goal: "Test" }],
  });
  if (!plan.ok) assert.fail(plan.code);
  const legacy = await detail({});
  assert.deepEqual(Object.keys(legacy).sort(), ["board", "found", "ok"]);
  assert.deepEqual(legacy.board?.agentTitles, [{ agentId: root.id, title: "Commander" }]);
  const live = await detail({ dashboardVersion: 1 });
  assert.equal(live.found, true);
  assert.equal(live.dashboard?.runId, plan.runId);
  assert.equal(live.dashboard?.revision, live.board?.revision);
  assert.deepEqual(live.agentTitles, empty.agentTitles);
  assert.deepEqual(live.authoritativeCapacity, live.board?.authoritativeCapacity);
  const query = { ...scope, runId: plan.runId, generation: plan.generation, afterSeq: live.board!.eventSeq };
  const changes = async (input: object) => getSwarmChangesRpc.output.parse(
    await handlers.get(getSwarmChangesRpc.name)!({ ...query, ...input }, { paseo }));
  assert.equal(Object.hasOwn(await changes({}), "dashboard"), false);
  for (const title of ["New title", "", "/Users/private/path"]) {
    outside.title = title;
    const page = await changes({ dashboardVersion: 1 });
    assert.equal(page.ok, true);
    assert.deepEqual(page.events, []);
    assert.deepEqual(page.dashboard, live.dashboard);
    assert.deepEqual(page.authoritativeCapacity, live.authoritativeCapacity);
    assert.equal(page.agentTitlesAuthoritative, false);
    assert.deepEqual(page.removedAgentTitleIds, title === "New title" ? [] : [outside.id]);
    assert.equal(page.agentTitles?.find(row => row.agentId === outside.id)?.title, title === "New title" ? title : undefined);
  }
  Object.assign(root, { workspaceId: "moved" });
  for (const failed of [await detail({ dashboardVersion: 1 }), await changes({ dashboardVersion: 1 })]) {
    assert.equal(failed.ok, false);
    assert.equal(failed.dashboard, undefined);
    assert.equal(failed.agentTitles, undefined);
  }
});

test("confirmed title survives stale directory reads until echoed, superseded or expired", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(recordedAt) });
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const title = async () => getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!({
    workspaceId: root.workspaceId, rootCommanderId: root.id, dashboardVersion: 1,
  }, { paseo })).agentTitles?.[0]?.title;
  const rename = () => runtime.rememberAgentTitle(paseo, "local", root.id, "Confirmed", "Old");
  Object.assign(root, { title: "Old" });
  assert.equal(await title(), "Old");
  rename();
  assert.equal(await title(), "Confirmed");
  runtime.rememberAgentTitle(paseo, "local", root.id, "Old");
  assert.equal(runtime.cachedAgentTitle("local", root.id), "Confirmed");
  Object.assign(root, { title: "Confirmed" });
  assert.equal(await title(), "Confirmed");
  Object.assign(root, { title: "Old" });
  assert.equal(await title(), "Old");
  rename();
  Object.assign(root, { title: "New edit" });
  assert.equal(await title(), "New edit");
  Object.assign(root, { title: "Old" });
  rename();
  t.mock.timers.tick(30_001);
  assert.equal(await title(), "Old");
});

test("consecutive confirmed renames protect against each lagging directory title until the final echo", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const read = async (title: string) => {
    Object.assign(root, { title });
    const result = await handlers.get(getSwarmBoardDetailRpc.name)!({
      workspaceId: root.workspaceId, rootCommanderId: root.id, dashboardVersion: 1,
    }, { paseo });
    return getSwarmBoardDetailRpc.output.parse(result).agentTitles?.[0]?.title;
  };
  assert.equal(await read("A"), "A");
  runtime.rememberAgentTitle(paseo, "local", root.id, "B", "A");
  runtime.rememberAgentTitle(paseo, "local", root.id, "C", "B");
  for (const title of ["A", "B", "A", "C"]) assert.equal(await read(title), "C");
  assert.equal(await read("A"), "A");
  for (let i = 1; i <= 18; i++) runtime.rememberAgentTitle(paseo, "local", root.id, String(i), String(i - 1));
  assert.equal(await read("2"), "18");
  assert.equal(await read("1"), "1");
});

test("directory updates share the badge feed, merge unmanaged renames/removals and revoke on a Root move", async t => {
  const { values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const child = { ...root, id: "unmanaged", parentAgentId: root.id, title: "First" };
  rows.push(child);
  let subscribed = 0;
  let detached = 0;
  let released = 0;
  let send!: (message: unknown) => void;
  const list = paseo.agents.list;
  t.mock.method(paseo.agents, "list", async (input: HostAgentListOptions) => ({
    ...await list(input),
    ...(input.subscribe && { subscriptionId: "live", subscription: {
      subscribe(observer: { update(message: unknown): void }) {
        subscribed++;
        send = observer.update;
        return () => { detached++; };
      },
      release: async () => { released++; },
    } }),
  }));
  const events: SwarmDirectoryUpdatesEvent[] = [];
  const controller = new AbortController();
  const listen = async (input: object, signal = controller.signal) =>
    await handlers.get(swarmDirectoryUpdatesSubscription.name)!(input, { paseo, signal,
      push: async event => { events.push(swarmDirectoryUpdatesSubscription.event.parse(event)); },
    }) as () => void;
  await assert.rejects(listen({ ...scope, workspaceId: "other" }));
  assert.equal(subscribed, 0);
  const badge = new AbortController();
  await handlers.get(workspaceBadgesSubscription.name)!({}, { paseo, signal: badge.signal, push: async () => {} });
  await listen(scope);
  const release = await listen(scope, new AbortController().signal);
  assert.equal(subscribed, 1);
  assert.deepEqual(events.map(row => row.reason), ["sync", "sync"]);
  release();
  badge.abort();
  assert.equal(detached, 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const update = (payload: object) => send({ type: "agent_update", payload: { subscriptionId: "live", ...payload } });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  update({ subscriptionId: "other", kind: "upsert", agent: child });
  update({ kind: "upsert", agent: { ...child, id: "unrelated", parentAgentId: "other" } });
  await tick(350);
  assert.equal(events.length, 2);
  for (let seq = 1; seq <= 20; seq++) update({ seq, kind: "upsert", agent: { ...child, title: "Rename " + seq } });
  await tick(349);
  assert.equal(events.length, 2);
  await tick(1);
  update({ seq: 18, kind: "upsert", agent: { ...child, title: "Stale" } });
  update({ kind: "upsert", agent: { ...child, id: "remote-child", parentServerId: "other" } });
  await tick(350);
  assert.equal(events.length, 3);
  assert.equal(runtime.cachedAgentTitle("local", child.id), "Rename 20");
  update({ seq: 21, kind: "remove", agentId: child.id });
  await tick(350);
  assert.deepEqual(events.map(row => row.reason), ["sync", "sync", "dirty", "dirty"]);
  Object.assign(root, { workspaceId: "new" });
  update({ seq: 22, kind: "upsert", agent: root });
  await tick(0);
  assert.equal(events.at(-1)?.reason, "revoked");
  assert.deepEqual(events.map(row => row.revision), [0, 0, 1, 2, 3]);
  assert.equal(detached, 1);
  assert.equal(released, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  send({ type: "agent_update", payload: { kind: "upsert", agent: child } });
  await tick(800);
  assert.equal(events.length, 5);
  assert.doesNotMatch(JSON.stringify(events), /Rename|unmanaged|new/);
});

async function liveDirectory(t: TestContext, durationMs?: number) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(recordedAt) });
  const f = await swarmRpcFixture(t);
  const { values, runtime, root, paseo } = f;
  if (durationMs) values.swarmMode = buildSwarmModeTogglePatch(values.swarmMode, true, {
    nowMs: Date.now(), fixedExpiresAt: Date.now() + durationMs,
  });
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const list = paseo.agents.list;
  const release = t.mock.fn(async () => {});
  const detach = t.mock.fn(() => {});
  let send!: (message: unknown) => void;
  t.mock.method(paseo.agents, "list", async (input: HostAgentListOptions) => ({
    ...await list(input),
    ...(input.subscribe && { subscriptionId: "live", subscription: {
      subscribe(observer: { update(message: unknown): void }) { send = observer.update; return detach; }, release,
    } }),
  }));
  const events: string[] = [];
  const controller = new AbortController();
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const start = async () => {
    await handlers.get(swarmDirectoryUpdatesSubscription.name)!({ workspaceId: root.workspaceId, rootCommanderId: root.id }, {
      paseo, signal: controller.signal, push: async event => {
        events.push(swarmDirectoryUpdatesSubscription.event.parse(event).reason);
      },
    });
    await tick(0);
    assert.deepEqual(events, ["sync"]);
  };
  const change = () => send({ type: "agent_update", payload: { subscriptionId: "live", kind: "upsert",
    agent: { ...root, id: "child", parentAgentId: root.id } } });
  return { ...f, tick, events, start, change, release, detach, controller, handlers };
}

test("directory updates follow a sleeping commander until archive", async t => {
  const { start, change, tick, root, events } = await liveDirectory(t);
  Object.assign(root, { status: "closed" });
  await start();
  change();
  await tick(350);
  assert.deepEqual(events, ["sync", "dirty"]);
  Object.assign(root, { archivedAt: recordedAt });
  change();
  await tick(350);
  assert.deepEqual(events, ["sync", "dirty", "revoked"]);
});

test("a merged directory change survives host lookup errors and an independent AbortError without another update", async t => {
  const { start, change, tick, events, paseo, root, controller, release } = await liveDirectory(t);
  await start();
  const ref = paseo.agents.ref.bind(paseo.agents);
  const failures = [new Error("offline"), new DOMException("host interrupted", "AbortError")];
  const refresh = t.mock.fn(async () => {
    const error = failures.shift();
    if (error) throw error;
    return { agent: root };
  });
  t.mock.method(paseo.agents, "ref", (id: string) => id === root.id ? { ...ref(id), refresh } : ref(id));
  change();
  await tick(350);
  assert.equal(refresh.mock.callCount(), 1);
  await tick(249);
  assert.equal(refresh.mock.callCount(), 1);
  await tick(1);
  assert.equal(refresh.mock.callCount(), 2);
  await tick(499);
  assert.deepEqual(events, ["sync"]);
  await tick(1);
  assert.deepEqual(events, ["sync", "dirty"]);
  await tick(5000);
  assert.equal(refresh.mock.callCount(), 3);
  controller.abort();
  assert.equal(release.mock.callCount(), 1);
});

test("a directory dirty survives six consecutive host failures and is delivered without a second invalidation", async t => {
  const { start, change, paseo, root, tick, controller, events, release } = await liveDirectory(t);
  await start();
  const ref = paseo.agents.ref.bind(paseo.agents);
  let offline = true;
  const refresh = t.mock.fn(async () => {
    if (offline) throw new Error("offline");
    return { agent: root };
  });
  t.mock.method(paseo.agents, "ref", (id: string) => id === root.id ? { ...ref(id), refresh } : ref(id));
  change();
  for (const time of [350, 250, 500, 1000, 2000, 4000]) await tick(time);
  assert.equal(refresh.mock.callCount(), 6);
  offline = false;
  await tick(3999);
  assert.deepEqual(events, ["sync"]);
  await tick(1);
  assert.deepEqual(events, ["sync", "dirty"]);
  await tick(40_000);
  assert.equal(refresh.mock.callCount(), 7);
  controller.abort();
  assert.equal(release.mock.callCount(), 1);
});

test("unsubscribe cancels steady directory retries and the window expiry", async t => {
  const { start, change, runtime, tick, controller, events, release } = await liveDirectory(t, 30_000);
  await start();
  const verify = t.mock.method(runtime, "verifyWorkspaceCommander", async () => null);
  change();
  for (const [index, time] of [350, 250, 500, 1000, 2000, 4000].entries()) {
    await tick(time);
    assert.equal(verify.mock.callCount(), index + 1);
  }
  await tick(3999);
  assert.equal(verify.mock.callCount(), 6);
  await tick(1);
  assert.equal(verify.mock.callCount(), 7);
  controller.abort();
  await tick(40_000);
  assert.equal(verify.mock.callCount(), 7);
  assert.equal(release.mock.callCount(), 1);
  assert.deepEqual(events, ["sync"]);
});

test("expiry during the initial Commander refresh closes the handshake before attaching an upstream", async t => {
  const { start, runtime, events, release, detach, controller, tick } = await liveDirectory(t, 5000);
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    const permitted = await verify(...args);
    await tick(5000);
    return permitted;
  });
  await assert.rejects(start, /无法确认蜂群目录访问范围/);
  assert.deepEqual(events, []);
  assert.equal(release.mock.callCount(), 0);
  assert.equal(detach.mock.callCount(), 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("expiry fails closed and releases the directory feed after the sixth inconclusive run read", async t => {
  const { start, runtime, tick, events, release, detach, controller, change } = await liveDirectory(t, 5000);
  const initial = getEventListeners(runtime.signal, "abort").length;
  await start();
  const load = t.mock.method(runtime, "loadRun", async () => { throw new Error("storage offline"); });
  const scheduled = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  await tick(4999);
  assert.equal(load.mock.callCount(), 0);
  for (const [index, time] of [1, 250, 500, 1000, 2000, 4000].entries()) {
    assert.deepEqual(events, ["sync"]);
    scheduled.mock.resetCalls();
    cleared.mock.resetCalls();
    await tick(time);
    assert.equal(load.mock.callCount(), index + 1);
  }
  assert.deepEqual(events, ["sync", "revoked"]);
  assert.equal(detach.mock.callCount(), 1);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(getEventListeners(runtime.signal, "abort").length, initial);
  for (const { result } of scheduled.mock.calls) {
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === result), "final check released its timeout");
  }
  const calls = scheduled.mock.callCount();
  change();
  await tick(60_000);
  assert.equal(scheduled.mock.callCount(), calls);
  assert.equal(load.mock.callCount(), 6);
  assert.deepEqual(events, ["sync", "revoked"]);
});

test("expiry starts a new verification budget when a pending dirty is already on steady retries", async t => {
  const { start, store, root, paseo, change, tick, events, release, detach, controller } = await liveDirectory(t, 9000);
  assert.ok((await store.getOrCreateRun("local", root.id, "generation")).ok);
  assert.ok((await store.markDraining("local", root.id)).ok);
  await start();
  const ref = paseo.agents.ref.bind(paseo.agents);
  const refresh = t.mock.fn(async () => { throw new DOMException("offline", "AbortError"); });
  t.mock.method(paseo.agents, "ref", (id: string) => id === root.id ? { ...ref(id), refresh } : ref(id));
  change();
  for (const time of [350, 250, 500, 1000, 2000, 4000]) await tick(time);
  assert.equal(refresh.mock.callCount(), 6);
  for (const time of [900, 250, 500, 1000, 2000, 4000]) {
    assert.deepEqual(events, ["sync"]);
    await tick(time);
  }
  assert.equal(refresh.mock.callCount(), 12);
  assert.deepEqual(events, ["sync", "revoked"]);
  assert.equal(detach.mock.callCount(), 1);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  await tick(60_000);
  assert.equal(refresh.mock.callCount(), 12);
});

test("completion within an active window retains the directory for other sessions and the next run", async t => {
  const { start, store, root, change, tick, events, release, controller } = await liveDirectory(t);
  assert.ok((await store.getOrCreateRun("local", root.id, "generation")).ok);
  await start();
  assert.ok((await store.markDraining("local", root.id)).ok);
  assert.ok((await store.completeRun("local", root.id)).ok);
  await tick(0);
  change();
  await tick(350);
  assert.deepEqual(events, ["sync", "dirty"]);
  assert.equal(release.mock.callCount(), 0);
  controller.abort();
  assert.equal(release.mock.callCount(), 1);
});

for (const draining of [false, true]) {
  test("finite directory window revokes and releases the last upstream " +
      (draining ? "when the draining run completes" : "at expiry without an active run"), async t => {
    const { start, events, tick, release, detach, controller, store, root } = await liveDirectory(t, 5000);
    if (draining) {
      assert.ok((await store.getOrCreateRun("local", root.id, "generation")).ok);
      assert.ok((await store.markDraining("local", root.id)).ok);
    }
    await start();
    await tick(4999);
    assert.deepEqual(events, ["sync"]);
    await tick(1);
    if (draining) {
      assert.deepEqual(events, ["sync"]);
      assert.equal(release.mock.callCount(), 0);
      assert.ok((await store.completeRun("local", root.id)).ok);
    }
    // Expiry can read the run from disk while the mocked clock stays at the window boundary.
    const deadline = performance.now() + 5_000;
    while (!events.includes("revoked") && performance.now() < deadline) await tick(0);
    assert.deepEqual(events, ["sync", "revoked"]);
    assert.equal(detach.mock.callCount(), 1);
    assert.equal(release.mock.callCount(), 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });
}

test("lifecycle invalidation keeps identical workspace and Root IDs on different hosts independent", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const remote = {
    ...paseo,
    agents: { ...paseo.agents, ref: (id: string) => ({ ...paseo.agents.ref(id), address: { serverId: "remote" } }) },
    hosts: { list: async () => ({ self: { serverId: "remote" } }) },
  } as unknown as HostPaseoApi;
  const events: string[] = [];
  for (const host of [paseo, remote]) {
    await handlers.get(swarmDirectoryUpdatesSubscription.name)!(scope, {
      paseo: host, signal: new AbortController().signal,
      push: async event => {
        const { reason } = swarmDirectoryUpdatesSubscription.event.parse(event);
        events.push(host.agents.ref(root.id).address.serverId + "-" + reason);
      },
    });
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  handlers.services.invalidate("directory", { id: "child", parentAgentId: root.id }, remote);
  t.mock.timers.tick(350);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["local-sync", "remote-sync", "remote-dirty"]);
});

test("abort and disposal cancel a pending directory handshake before any subscription opens", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const lookup = t.mock.method(paseo.hosts, "list", () => new Promise<never>(() => {}));
  const list = t.mock.method(paseo.agents, "list");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["abort", "dispose"]) {
    const controller = new AbortController();
    const opening = handlers.get(swarmDirectoryUpdatesSubscription.name)!(scope, {
      paseo, signal: controller.signal, push: async () => assert.fail("unexpected directory event"),
    }) as Promise<unknown>;
    const rejected = assert.rejects(opening, /无法确认蜂群目录访问范围/);
    await new Promise(resolve => setImmediate(resolve));
    if (action === "abort") controller.abort();
    else await handlers.services.dispose();
    await rejected;
  }
  assert.equal(lookup.mock.callCount(), 2);
  assert.equal(list.mock.callCount(), 0);
});

test("directory updates abort, revoke on settings loss and dispose without late deliveries", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const { services } = handlers;
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const events: string[] = [];
  for (const action of ["unsubscribe", "abort", "disable", "dispose"]) {
    const controller = new AbortController();
    const release = await handlers.get(swarmDirectoryUpdatesSubscription.name)!(scope, {
      paseo, signal: controller.signal, push: async event => {
        events.push(swarmDirectoryUpdatesSubscription.event.parse(event).reason);
      },
    }) as () => void;
    services.invalidate("directory", { id: "child", parentAgentId: root.id });
    if (action === "unsubscribe") release();
    if (action === "abort") controller.abort();
    if (action === "disable") {
      values.enabled = false;
      services.invalidate("settings");
      await new Promise(resolve => setImmediate(resolve));
      values.enabled = true;
    }
    if (action === "dispose") await services.dispose();
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.deepEqual(events, ["sync", "sync", "sync", "revoked", "sync"]);
});

test("a peer_wake advances subscribed eventSeq and both registered RPC pages at the same revision", async t => {
  const { values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  values.swarmMode.peerWake = true;
  Object.assign(root, { title: "  Release\n  Commander " });
  const plan = await runtime.planDispatch(paseo, root, {
    operationId: "plan", tasks: [{ taskId: "api", roleId: "backend", title: "API", goal: "Test" }],
  });
  if (!plan.ok) assert.fail(plan.code);
  const { ptm_swarm } = plan.dispatches[0].createAgentParams.labels;
  const worker = { ...root, id: "worker", title: "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r2)",
    status: "idle" as const, parentAgentId: root.id, labels: { ptm_swarm }, metadata: {} };
  rows.push(worker);
  const opened = await runtime.authorizeOpenBefore(paseo, {
    ...worker, agentId: worker.id, purpose: "interactive", reason: "create",
  }, { root, parent: root, maxDepth: 2 });
  assert.ok(opened.authorized);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const updates: SwarmUpdatesEvent[] = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  await handlers.get(swarmUpdatesSubscription.name)!(scope, {
    paseo, signal: controller.signal, push: async value => { updates.push(swarmUpdatesSubscription.event.parse(value)); },
  });
  await runtime.onAgentTurnBefore(paseo, worker, "busy");
  const post = await runtime.executeBoardAction(paseo, root, {
    action: "post", messageKind: "blocker", body: "Check the API", toTaskId: "api",
    expectedVersion: plan.revision, operationId: "post",
  });
  if (!post.ok || !("eventSeq" in post)) assert.fail(JSON.stringify(post));
  await runtime.onAgentTurnAfter(paseo, worker, "busy", "completed");
  const query = { ...scope, runId: plan.runId, generation: plan.generation, afterSeq: post.eventSeq };
  const page = getSwarmEventsRpc.output.parse(await handlers.get(getSwarmEventsRpc.name)!({ ...query, kind: "peer_wake" }, { paseo }));
  const wake = page.events.find(event => event.deliveryStatus === "queued");
  assert.ok(wake, JSON.stringify(page));
  assert.ok(updates.some(update => update.eventSeq === wake.seq && update.revision === post.revision));
  const changes = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!(query, { paseo }));
  assert.deepEqual(changes.agentTitles, [
    { agentId: root.id, title: "Release Commander" }, { agentId: worker.id, title: worker.title },
  ]);
  assert.equal(Object.hasOwn(page, "agentTitles"), false);
  assert.ok(changes.events.some(event => event.seq === wake.seq));
  assert.equal(Object.hasOwn(changes, "recentMessages"), false);
  const posted = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!({
    ...query, afterSeq: post.eventSeq - 1,
  }, { paseo }));
  assert.ok(posted.events.some(event => event.kind === "message_posted"));
  assert.ok(posted.recentMessages?.some(message => message.kind === "blocker" && message.toTaskId === "api"));
  assert.ok(!JSON.stringify([page, changes, updates]).includes(ptm_swarm));
  Object.assign(root, { title: "Root apiKey=example" });
  worker.title = "[backend] sk-example_key";
  const panel = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: root.workspaceId, agentId: root.id,
  }, { paseo }));
  assert.deepEqual(panel.swarmBoard?.agentTitles, []);
  assert.equal(panel.swarmBoard?.agentTitlesAuthoritative, true);
  assert.deepEqual(panel.swarmBoard?.removedAgentTitleIds, [root.id, worker.id].sort());
  assert.doesNotMatch(JSON.stringify(panel), /sk-example_key|apiKey=example/);
});

test("Swarm titles use only referenced agents and cached worktree snapshots, filtering before truncation", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  Object.assign(root, { title: "  Root  \n  session " });
  const plan = await runtime.planDispatch(paseo, root, {
    operationId: "start", tasks: [{ taskId: "work", roleId: "backend", title: "Work", goal: "Test" }],
  });
  if (!plan.ok) assert.fail(plan.code);
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, scope);
  assert.ok(snapshot);
  const message = {
    messageId: "msg", fromAgentId: "sender", fromRoleId: "backend", toAgentId: "recipient", toRoleId: null,
    taskId: "work", kind: "finding" as const, body: "Check", createdAtMs: 1,
  };
  const owners = ["tree", "blank", "sensitive", "late", "wrong", "foreign", "rejected", "hung", "edge"];
  const summary = {
    ...snapshot.summary,
    tasks: owners.map(ownerAgentId => ({ ...snapshot.summary.tasks[0], taskId: ownerAgentId, ownerAgentId })),
    fileClaims: [{ path: "src/file.ts", taskId: "work", ownerAgentId: "claim", ownerRoleId: "backend",
      isolation: "inherit" as const, workspaceId: root.workspaceId, claimedAtMs: 1 }],
    recentMessages: [message, { ...message, messageId: "again", toAgentId: "tree" }],
  };
  t.mock.method(runtime, "getWorkspaceBoardSnapshot", async () => ({ ...snapshot, summary }));
  const titles = new Map([
    ["tree", "  [backend]\t Fix\n   worktree  "], ["sender", "Worker"], ["recipient", "Reviewer"],
    ["claim", "界".repeat(180)], ["edge", "a".repeat(159) + "🚀"], ["blank", "\n \t"],
    ["sensitive", "test sk-example_key"], ["late", "b".repeat(170) + " apiKey=fake"],
  ]);
  const reads: string[] = [];
  const list = t.mock.method(paseo.agents, "list");
  t.mock.method(paseo.agents, "ref", (id: string) => ({
    address: { serverId: id === "foreign" ? "other" : "local" },
    current: () => null,
    refresh: async () => ({ agent: id === root.id ? root : null }),
    getSnapshot() {
      reads.push(id);
      if (id === "wrong") return { id: "someone-else", title: "Wrong ID" };
      if (id === "rejected") throw new Error("unavailable");
      if (id === "hung") return new Promise(() => {});
      const agent = { id, title: titles.get(id), workspaceId: "other-tree" };
      return id === "tree" ? Promise.resolve({ agent }) : agent;
    },
  }));
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const detail = getSwarmBoardDetailRpc.output.parse(await handlers.get(getSwarmBoardDetailRpc.name)!(scope, { paseo }));
  assert.equal(detail.board?.agentTitlesAuthoritative, false);
  assert.deepEqual(detail.board?.removedAgentTitleIds, ["blank", "late", "sensitive"]);
  assert.deepEqual(detail.board?.agentTitles, [
    { agentId: "claim", title: "界".repeat(160) },
    { agentId: root.id, title: "Root session" },
    { agentId: "edge", title: "a".repeat(159) },
    { agentId: "recipient", title: "Reviewer" },
    { agentId: "sender", title: "Worker" },
    { agentId: "tree", title: "[backend] Fix worktree" },
  ]);
  assert.deepEqual(reads.sort(), [...owners.filter(id => id !== "foreign"), "claim", "sender", "recipient"].sort());
  assert.equal(list.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(detail), /sk-example_key|apiKey=|Wrong ID/);
});

test("Swarm changes cap sorted titles at 256 and resolve only the actors and targets in the returned page", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const query = { workspaceId: root.workspaceId, rootCommanderId: root.id, runId: "run", generation: 1, afterSeq: 0 };
  const event = {
    seq: 2, kind: "peer_wake", atMs: 1, revision: 1, actorAgentId: "agent-003", actorRoleId: "backend",
    targetAgentId: "agent-001", targetRoleId: "qa", wakeReason: "mention", deliveryStatus: "queued",
    taskId: "task", attempt: 1, fromSeq: 1, throughSeq: 1, count: 1, summary: "queued",
  };
  const rows = Array.from({ length: 270 }, (_, i) => {
    const id = "agent-" + String(i).padStart(3, "0");
    return { id, title: "Title " + i };
  });
  const events = [event];
  const fileClaims: WorkspaceSwarmFileClaimSummary[] = [];
  t.mock.method(runtime, "changes", async (_host: unknown, _input: unknown, _signal: unknown,
    onAgents: (directory: Map<string, { id: string; title: string }>, serverId: string, summary: object) => void) => {
    onAgents(new Map(rows.map(row => [row.id, row])), "local", { tasks: [], fileClaims });
    return { ok: true, runId: "run", generation: 1, revision: 1, eventSeq: events.length + 1, events, fileClaims, nextAfterSeq: events.length + 1,
      tasks: [], changedSections: ["events"], hasMore: false, needsResync: false };
  });
  const changes = async () => getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!(query, { paseo }));
  assert.deepEqual((await changes()).agentTitles, [
    { agentId: "agent-001", title: "Title 1" }, { agentId: "agent-003", title: "Title 3" },
  ]);
  const pairs = rows.toReversed();
  events.splice(0, 1, ...Array.from({ length: 100 }, (_, index) => ({
    ...event, seq: index + 2, actorAgentId: pairs[index * 2].id, targetAgentId: pairs[index * 2 + 1].id,
  })));
  for (const { id } of pairs.slice(200)) fileClaims.push({
    taskId: id, path: "src/" + id, ownerAgentId: id, ownerRoleId: "backend",
    isolation: "inherit", workspaceId: root.workspaceId, claimedAtMs: 1,
  });
  assert.deepEqual((await changes()).agentTitles, rows.slice(0, 256).map(({ id, title }) => ({ agentId: id, title })));
});

test("partial changes merge unchanged owners, explicitly remove empty titles and refresh empty adapter snapshots", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const query = { workspaceId: root.workspaceId, rootCommanderId: root.id, runId: "run", generation: 1, afterSeq: 1 };
  const cleared = ["cleared", "diagnostic", "invalid", "redacted", "sensitive"];
  const owners = ["cached", "historical", "foreign", ...cleared];
  const rows = new Map(cleared.map(id => [id, { id, title: "   " }]));
  rows.set(root.id, { id: root.id, title: "Commander" });
  t.mock.method(runtime, "changes", async (_host: unknown, _input: unknown, signal: AbortSignal,
    onAgents: (directory: typeof rows, serverId: string, summary: object) => void) => {
    assert.equal(signal, runtime.signal);
    onAgents(rows, "local", { tasks: owners.map(ownerAgentId => ({ ownerAgentId })) });
    return { ok: true, runId: "run", generation: 1, revision: 1, eventSeq: 1, events: [], nextAfterSeq: 1,
      tasks: [], changedSections: [], hasMore: false, needsResync: false };
  });
  await runtime.onAgentOpened(paseo, { id: "cached", title: "  From\n open " });
  for (const id of rows.keys()) runtime.rememberAgentTitle(paseo, "local", id, "Old title");
  rows.get("sensitive")!.title = "apiKey=example";
  rows.get("redacted")!.title = "[REDACTED]";
  rows.get("invalid")!.title = "bad\u001btitle";
  rows.get("diagnostic")!.title = "TypeError: private host error";
  const reads: string[] = [];
  t.mock.method(paseo.agents, "ref", (id: string) => ({
    address: { serverId: id === "foreign" ? "other" : "local" }, current: () => null,
    getSnapshot() { return null; },
    async refresh() {
      if (id === root.id) return { agent: root };
      reads.push(id);
      return { agent: { id, title: "  From  SDK  " } };
    },
  }));
  assert.equal(runtime.cachedAgentTitle("local", "cached"), "From open");
  runtime.rememberAgentTitle(paseo, "other", "foreign", "Other host");
  const expected = [
    { agentId: "cached", title: "From SDK" }, { agentId: root.id, title: "Commander" },
    { agentId: "historical", title: "From SDK" },
  ];
  for (let i = 0; i < 2; i++) {
    const response = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!(query, { paseo }));
    assert.equal(response.agentTitlesAuthoritative, false);
    assert.deepEqual(response.removedAgentTitleIds, cleared);
    for (const id of response.removedAgentTitleIds!) assert.equal(runtime.cachedAgentTitle("local", id), undefined);
    assert.deepEqual(response.agentTitles, expected);
  }
  assert.deepEqual(reads, ["cached", "historical", "cached", "historical"]);
  assert.equal(runtime.cachedAgentTitle("local", "foreign"), undefined);
  assert.equal(runtime.cachedAgentTitle("local", "sensitive"), undefined);
  for (let i = 0; i < 1024; i++) runtime.rememberAgentTitle(paseo, "local", "row-" + i, String(i));
  assert.equal(runtime.cachedAgentTitle("local", "cached"), undefined);
  assert.equal(runtime.cachedAgentTitle("local", "row-0"), "0");
});

async function historicalBoard(t: TestContext, readTitle: () => Promise<string | null>) {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const result = await runtime.planDispatch(paseo, root, {
    operationId: "start", tasks: [{ taskId: "task", roleId: "backend", title: "Title", goal: "Test" }],
  });
  assert.ok(result.ok);
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, scope);
  assert.ok(snapshot);
  const summary = { ...snapshot.summary, tasks: [{ ...snapshot.summary.tasks[0], ownerAgentId: "history" }] };
  t.mock.method(runtime, "getWorkspaceBoardSnapshot", async () => ({ ...snapshot, summary }));
  const ref = paseo.agents.ref.bind(paseo.agents);
  t.mock.method(paseo.agents, "ref", (id: string) => id !== "history" ? ref(id) : ({
    address: { serverId: "local" }, getSnapshot: async () => null,
    async refresh() {
      return { agent: { id, title: await readTitle() } };
    },
  }));
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const detail = async () => getSwarmBoardDetailRpc.output.parse(
    await handlers.get(getSwarmBoardDetailRpc.name)!(scope, { paseo })).board;
  const panel = async () => getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: scope.workspaceId, agentId: root.id,
  }, { paseo })).swarmBoard;
  return { runtime, root, paseo, detail, panel };
}

for (const route of ["panel", "detail"] as const) {
  test("Root migration during historical refresh discards board and staged titles: " + route, async t => {
    const f = await historicalBoard(t, async () => {
      f.root.workspaceId = "another";
      return "Previous workspace";
    });
    const board = await f[route]();
    assert.equal(f.root.workspaceId, "another");
    assert.ok(!board);
    assert.equal(f.runtime.cachedAgentTitle("local", "history"), undefined);
  });
}

test("full boards revalidate cached historical titles and report host clears and redactions", async t => {
  let title: string | null = "Archive";
  const f = await historicalBoard(t, async () => title);
  for (const cleared of [null, "apiKey=hidden"]) {
    title = "Archive";
    assert.ok((await f.detail())?.agentTitles?.some(row => row.title === title));
    assert.equal(f.runtime.cachedAgentTitle("local", "history"), title);
    title = cleared;
    const board = await f.panel();
    assert.equal(board?.agentTitlesAuthoritative, true);
    assert.ok(board.removedAgentTitleIds?.includes("history"));
    assert.ok(!board.agentTitles?.some(row => row.agentId === "history"));
    assert.equal(f.runtime.cachedAgentTitle("local", "history"), undefined);
  }
});

test("a slow full board cannot restore a historical title after a newer clear", async t => {
  let title: string | null = "Old";
  const f = await historicalBoard(t, async () => title);
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const verify = f.runtime.verifyWorkspaceCommander.bind(f.runtime);
  let first = true;
  t.mock.method(f.runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    if (first) {
      first = false;
      entered();
      await blocked;
    }
    return verify(...args);
  });
  const slow = f.detail();
  await waiting;
  title = null;
  const newer = await f.panel();
  release();
  for (const board of [newer, await slow]) {
    assert.ok(board);
    assert.ok(board.removedAgentTitleIds?.includes("history"));
    assert.ok(!board.agentTitles?.some(row => row.title === "Old"));
  }
  assert.equal(f.runtime.cachedAgentTitle("local", "history"), undefined);
});

test("a timed-out history lookup still observes a newer title tombstone without claiming completeness", async t => {
  const f = await historicalBoard(t, async () => {
    f.runtime.rememberAgentTitle(f.paseo, "local", "history", null);
    return new Promise(() => {});
  });
  f.runtime.rememberAgentTitle(f.paseo, "local", "history", "Old");
  const board = await f.detail();
  assert.equal(board?.agentTitlesAuthoritative, false);
  assert.ok(board.removedAgentTitleIds?.includes("history"));
  assert.ok(!board.agentTitles?.some(row => row.agentId === "history"));
  assert.equal(f.runtime.cachedAgentTitle("local", "history"), undefined);
});

test("a stalled SDK refresh preserves old titles on both full boards until a complete lookup", async t => {
  let hung = true;
  const lookups: string[] = [];
  const f = await historicalBoard(t, async () => {
    lookups.push("history");
    if (hung) return new Promise(() => {});
    return "Archive";
  });
  f.runtime.rememberAgentTitle(f.paseo, "local", "history", "Old");
  for (const board of [await f.panel(), await f.detail()]) {
    assert.ok(board);
    assert.equal(board.agentTitlesAuthoritative, false);
    assert.ok(!board.agentTitles?.some(row => row.agentId === "history"));
    assert.ok(!board.removedAgentTitleIds?.includes("history"));
  }
  hung = false;
  const complete = await f.detail();
  assert.ok(complete);
  assert.equal(complete.agentTitlesAuthoritative, true);
  assert.ok(complete.agentTitles?.some(row => row.title === "Archive"));
  assert.deepEqual(lookups, ["history", "history", "history"]);
});

for (const change of ["migrate", "dispose", "workspace", "child", "disabled"]) {
  test("swarm_changes discards late titles when the Root or runtime changes during refresh: " + change, async t => {
    const { values, runtime, root, paseo } = await swarmRpcFixture(t);
    const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
    const query = { workspaceId: root.workspaceId, rootCommanderId: root.id, runId: "run", generation: 1, afterSeq: 0 };
    t.mock.method(runtime, "changes", async (_host: unknown, _input: unknown, _signal: unknown,
      onAgents: (directory: Map<string, never>, serverId: string, summary: object) => void) => {
      onAgents(new Map<string, never>(), "local", { tasks: [] });
      return { ok: true, runId: "run", generation: 1, revision: 1, eventSeq: 0, events: [], nextAfterSeq: 0,
        tasks: [], changedSections: [], hasMore: false, needsResync: false };
    });
    let host = "local";
    let reads = 0;
    t.mock.method(paseo.agents, "ref", (id: string) => ({
      address: { serverId: host }, current: () => null,
      async refresh() {
        reads++;
        if (change === "migrate") host = "other";
        if (change === "dispose") await runtime.dispose();
        if (change === "disabled") values.enabled = false;
        return { agent: { ...root, id, title: "Wrong host",
          ...(change === "workspace" && { workspaceId: "another" }),
          ...(change === "child" && { parentAgentId: "another" }),
        } };
      },
    }));
    const response = getSwarmChangesRpc.output.parse(await handlers.get(getSwarmChangesRpc.name)!(query, { paseo }));
    assert.equal(reads, change === "migrate" || change === "dispose" ? 1 : 2);
    assert.equal(response.ok, false);
    assert.equal(response.needsResync, true);
    assert.equal(response.agentTitlesAuthoritative, undefined);
    assert.equal(response.agentTitles, undefined);
    assert.equal(runtime.cachedAgentTitle("local", root.id), undefined);
  });
}

test("Swarm RPCs skip live and stored board reads on child scan cancellation but tolerate ordinary failures", async t => {
  const { values, runtime, root, paseo } = await swarmRpcFixture(t);
  const result = await runtime.planDispatch(paseo, root, {
    operationId: "start", tasks: [{ taskId: "work", roleId: "backend", title: "Work", goal: "Test", isolation: "inherit" }],
  });
  if (!result.ok) assert.fail(result.code);
  const snapshot = t.mock.method(runtime, "getWorkspaceBoardSnapshot");
  const loadSwarmRun = t.mock.fn(async () => null);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime, {
    opened: new Map(), configGeneration: new Map(), loadSwarmRun,
  });
  const list = paseo.agents.list.bind(paseo.agents);
  let failure: Error = new DOMException("child list cancelled", "AbortError");
  t.mock.method(paseo.agents, "list", async (options?: HostAgentListOptions) => {
    if (options?.filter?.labels) throw failure;
    return list(options);
  });
  const input = { workspaceId: root.workspaceId };
  const workspace = async () => getWorkspaceTeamStateRpc.output.parse(
    await handlers.get(getWorkspaceTeamStateRpc.name)!(input, { paseo }),
  );
  const detail = () => handlers.get(getSwarmBoardDetailRpc.name)!(input, { paseo });
  for (const enabled of [true, false]) {
    values.swarmMode.enabled = enabled;
    const panel = await workspace();
    const board = await detail();
    assert.equal(snapshot.mock.callCount(), 0);
    assert.equal(loadSwarmRun.mock.callCount(), 0);
    assert.equal(panel.swarmBoard, undefined);
    assert.deepEqual(board, { found: false, ok: false, board: null, error: "swarm-board-unavailable" });
  }
  values.swarmMode.enabled = true;
  const queueSettings = t.mock.fn(() => values);
  const readQueues = () => handleWorkspaceTeamState(input, paseo, values, homeDir, [], undefined, queueSettings);
  await readQueues();
  assert.equal(queueSettings.mock.callCount(), 0);
  failure = new Error("ordinary child list failure");
  await readQueues();
  assert.ok(queueSettings.mock.callCount() > 0);
  assert.equal((await workspace()).swarmBoard?.runId, result.runId);
  assert.partialDeepStrictEqual(await detail(), { ok: true, board: { runId: result.runId } });
  values.swarmMode.enabled = false;
  await workspace();
  await detail();
  assert.equal(loadSwarmRun.mock.callCount(), 2);
});

test("workspace_state captures Doorbell wakeups replaced during snapshot recovery with the same capacity", async t => {
  const { values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  t.after(() => handlers.services.dispose());
  const planned = await runtime.planDispatch(paseo, root, {
    operationId: "start", tasks: [{ taskId: "worker", roleId: "backend", title: "Work", goal: "Test" }],
  });
  assert.ok(planned.ok);
  const worker = { ...root, id: "worker", parentAgentId: root.id, status: "idle" as const, nextTurnPending: false,
    labels: planned.dispatches[0].createAgentParams.labels };
  rows.push(worker);
  const opened = await runtime.authorizeOpenBefore(paseo, {
    ...worker, agentId: worker.id, purpose: "interactive", reason: "create",
  }, { root, parent: root, maxDepth: 2 });
  assert.ok(opened.authorized);
  const recover = runtime["recoverWork"].bind(runtime);
  runtime["recoverWork"] = async (...args) => {
    await recover(...args);
    const [view] = args;
    assert.equal(view.pendingWakeupAgentIds.has(worker.id), false);
    runtime["doorbell"](paseo, "local")["deps"].onPendingWakeupChange!(root.id, new Set([worker.id]));
    assert.equal(view.pendingWakeupAgentIds.has(worker.id), true);
  };
  const panel = getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: root.workspaceId, agentId: root.id,
  }, { paseo }));
  assert.equal(panel.agents.find(row => row.agentId === worker.id)?.swarmPendingWakeup, true);
  assert.equal(panel.swarmBoard?.authoritativeCapacity.totalPendingWakeup, 1);
  assert.equal(panel.swarmCapacity?.pendingWakeupCount, 1);
});

test("Swarm RPCs scope live board, workspace hierarchy and invalidations to the local Root", async t => {
  const { directory, values, runtime, root, rows, paseo } = await swarmRpcFixture(t);
  const handlers = registeredHandlers(undefined, undefined, () => values, undefined, runtime);
  const scope = { workspaceId: root.workspaceId, rootCommanderId: root.id };
  const detail = (input: object) => handlers.get(getSwarmBoardDetailRpc.name)!(input, { paseo });
  const workspaceResponse = () => handlers.get(getWorkspaceTeamStateRpc.name)!({ workspaceId: root.workspaceId }, { paseo });
  const workspace = async () => getWorkspaceTeamStateRpc.output.parse(await workspaceResponse());
  const controller = new AbortController();
  const subscribe = async (input: object, events: SwarmUpdatesEvent[], host = paseo) => {
    const cleanup = await handlers.get(swarmUpdatesSubscription.name)!(input, {
      paseo: host, signal: controller.signal,
      push: async event => { events.push(swarmUpdatesSubscription.event.parse(event)); },
    });
    assert.equal(typeof cleanup, "function");
    return cleanup as () => void;
  };
  assert.deepEqual(await detail(scope), { found: false, ok: false, board: null, error: "swarm-board-unavailable" });
  assert.equal(Object.hasOwn(await workspace(), "swarmBoard"), false);
  const events: SwarmUpdatesEvent[] = [], workspaceEvents: SwarmUpdatesEvent[] = [], foreign: SwarmUpdatesEvent[] = [];
  const unsubscribe = await subscribe(scope, events);
  const closeWorkspace = await subscribe({ workspaceId: root.workspaceId }, workspaceEvents);
  await subscribe({ ...scope, workspaceId: "elsewhere" }, foreign);
  await subscribe({ ...scope, rootCommanderId: "sibling" }, foreign);
  await subscribe(scope, foreign, { agents: { ref: () => ({ address: { serverId: "foreign" } }) } } as unknown as HostPaseoApi);
  const task = { roleId: "backend", title: "Implement", goal: "private goal", isolation: "worktree" };
  const result = await runtime.planDispatch(paseo, root, {
    operationId: "batch", tasks: [
      { ...task, taskId: "lead", allowLeadSpawn: true, branchName: "swarm/lead" },
      { ...task, taskId: "worker", branchName: "swarm/worker" },
    ],
  });
  if (!result.ok) assert.fail(result.code);
  async function attach(spec: SwarmDispatch, parent: Partial<HostAgent> & Pick<HostAgent, "id" | "status">) {
    const { labels } = spec.createAgentParams;
    assert.equal(Object.hasOwn(spec.createAgentParams, "metadata"), false);
    const id = spec.taskId;
    const row = { ...root, id, title: "  [backend]\n\t  " + id + "  ", workspaceId: id, cwd: join(directory, id), labels, parentAgentId: parent.id, metadata: {},
      status: id === "worker" ? "idle" as const : "running" as const, nextTurnPending: id === "worker" };
    rows.push(row);
    if (id === "lead") {
      const before = await workspace();
      assert.equal(before.agents.find(agent => agent.agentId === id)?.swarmRunId, undefined);
      assert.equal(before.swarmCapacity?.reservedCount, 2);
    }
    const opened = await runtime.authorizeOpenBefore(paseo, {
      ...row, agentId: id, purpose: "interactive", reason: "create",
    }, { root, parent, maxDepth: 2 });
    assert.ok(opened.authorized);
    return row;
  }
  const lead = await attach(result.dispatches[0], root);
  await attach(result.dispatches[1], root);
  rows.push({ ...root, id: "plain", title: "Unrelated", parentAgentId: root.id, labels: { [LABEL_KEYS.role]: "backend" } });
  const claim = await runtime.executeBoardAction(paseo, lead, {
    action: "claim", operationId: "claim", taskId: "lead", expectedVersion: 1,
  });
  if (!claim.ok) assert.fail(claim.code);
  const child = await runtime.planDispatch(paseo, lead, {
    operationId: "children", tasks: [{ ...task, taskId: "helper", branchName: "swarm/helper" }],
  });
  if (!child.ok) assert.fail(child.code);
  await attach(child.dispatches[0], lead);
  const response = await workspaceResponse();
  assert.doesNotMatch(JSON.stringify(response), /swarmHasPendingWakeup/);
  const panel = getWorkspaceTeamStateRpc.output.parse(response);
  assert.ok(panel.swarmBoard?.snapshotUpdatedAtMs);
  assert.deepEqual(panel.swarmBoard.agentTitles, [{ agentId: "lead", title: "[backend] lead" }]);
  assert.partialDeepStrictEqual(panel.swarmCapacity, { authoritative: true, totalRunning: 3,
    reservedCount: 0, pendingWakeupCount: 1, totalAvailableSlots: 4 });
  assert.partialDeepStrictEqual(panel.swarmBoard, {
    runId: result.runId, counts: { total: 3 }, authoritativeCapacity: { totalPendingWakeup: 1 },
  });
  for (const [id, depth] of [["lead", 1], ["worker", 1], ["helper", 2]] as const) {
    assert.partialDeepStrictEqual(panel.agents.find(item => item.agentId === id), {
      swarmRootCommanderId: root.id, swarmDepth: depth, swarmRoleKind: id, swarmTaskId: id, swarmRunId: result.runId,
      swarmPendingWakeup: id === "worker",
    });
  }
  assert.equal(Object.hasOwn(panel.agents.find(item => item.agentId === "plain")!, "swarmRoleKind"), false);
  const live = await detail(scope);
  assert.partialDeepStrictEqual(live, { ok: true, board: { runId: result.runId } });
  assert.equal(getSwarmBoardDetailRpc.output.parse(live).board?.counts.total, 3);
  assert.deepEqual(getSwarmBoardDetailRpc.output.parse(live).board?.agentTitles, panel.swarmBoard.agentTitles);
  assert.doesNotMatch(JSON.stringify(live), /private goal/);
  assert.partialDeepStrictEqual(await detail({ workspaceId: root.workspaceId }), { ok: true });
  assert.partialDeepStrictEqual(await detail({ ...scope, workspaceId: "other" }), { ok: false, board: null });
  rows.push({ ...root, id: "another" });
  assert.partialDeepStrictEqual(await detail({ workspaceId: root.workspaceId }), { ok: false, board: null });
  assert.equal((await workspace()).swarmBoard, undefined);
  rows.pop();
  assert.ok(events.some(event => event.runId === result.runId && event.revision >= 2));
  for (const stream of [events, workspaceEvents]) {
    assert.equal(stream.filter(event => event.reason === "sync").length, 1);
  }
  assert.deepEqual(events.filter(event => event.reason !== "sync"), workspaceEvents.filter(event => event.reason !== "sync"));
  assert.deepEqual(foreign, []);
  const count = events.length;
  unsubscribe();
  values.swarmMode.enabled = false;
  await runtime.onSettingsChanged(DEFAULT_TEAM_SETTINGS, values);
  assert.equal(events.length, count);
  assert.equal(workspaceEvents.at(-1)?.reason, "reset");
  controller.abort();
  closeWorkspace();
  t.mock.method(runtime, "getWorkspaceBoardSnapshot", async () => { throw new Error("private failure"); });
  const failed = await detail(scope);
  assert.deepEqual(failed, { found: false, ok: false, board: null, error: "swarm-board-unavailable" });
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  assert.equal((await workspace()).activeCommanderId, root.id);
  await runtime.dispose();
  await assert.rejects(subscribe(scope, events));
  assert.deepEqual(await detail(scope), { found: false, ok: false, board: null, error: "swarm-board-unavailable" });
});

test("registered prompt previews distinguish Lead, Worker, Helper and ordinary roles", async () => {
  const handlers = registeredHandlers();
  const role = async (swarmRoleKind?: string, maxDepth = 2, enabled = true) => {
    const input = previewCommanderPromptRpc.input.parse({
      roleId: "backend", swarmRoleKind, swarmMode: { enabled, maxDepth, durationHours: null },
    });
    const output = await handlers.get(previewCommanderPromptRpc.name)!(input, { paseo: unusedPaseo });
    return previewCommanderPromptRpc.output.parse(output).rolePrompt!;
  };
  assert.doesNotMatch(await role(), /team_swarm_/);
  assert.doesNotMatch(await role("lead", 2, false), /team_swarm_/);
  assert.match(await role("lead"), /team_swarm_plan/);
  assert.doesNotMatch(await role("lead", 1), /team_swarm_plan/);
  assert.match(await role("worker"), /team_swarm_board.*不自行派发/);
  assert.match(await role("helper"), /team_swarm_board.*父 Lead/);
});

test("workspace Commander scans stop sibling pagination only on AbortError", async () => {
  const roots = [commanderSnapshot("A", cwd), commanderSnapshot("B", cwd)];
  for (const error of [new Error("unavailable"), new DOMException("cancelled", "AbortError")]) {
    const pages: string[] = [];
    const paseo = { agents: { list: async ({ filter, page }: HostAgentListOptions) => {
      const parent = filter?.labels?.[PARENT_AGENT_ID_LABEL];
      if (!parent) return { entries: roots.map(agent => ({ agent })), pageInfo: { nextCursor: null } };
      pages.push(parent + ":" + (page?.cursor ?? "first"));
      if (parent === "A") throw error;
      return { entries: [], pageInfo: { nextCursor: page?.cursor ? null : "second" } };
    } } } as unknown as HostPaseoApi;
    await handleWorkspaceTeamState({ workspaceId: "workspace" }, paseo, DEFAULT_TEAM_SETTINGS, homeDir);
    assert.deepEqual(pages, error.name === "AbortError" ? ["A:first", "B:first"] : ["A:first", "B:first", "B:second"]);
  }
});

test("subscription abort stops workspace and Commander pagination in flight", async t => {
  const runtime = new SwarmRuntimeService({ homeDir, getSettings: settings.getSettings, isReady: () => true });
  t.after(() => runtime.dispose());
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, undefined, runtime);
  for (const phase of ["workspace", "children"]) {
    const controller = new AbortController();
    const pages: string[] = [];
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "local" } }) },
      agents: { list: async ({ filter, page }: HostAgentListOptions) => {
        const scope = filter?.labels ? "children" : "workspace";
        pages.push(scope);
        if (scope === phase) controller.abort();
        return {
          entries: [{ agent: commanderSnapshot(agentId, cwd) }],
          pageInfo: { nextCursor: scope === phase && !page?.cursor ? "more" : null },
        };
      } },
    } as unknown as HostPaseoApi;
    const push = t.mock.fn(async () => {});
    await handlers.get(swarmUpdatesSubscription.name)!({ workspaceId: "workspace" }, { paseo, signal: controller.signal, push });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pages, phase === "workspace" ? ["workspace"] : ["workspace", "children"]);
    assert.equal(push.mock.callCount(), 0);
  }
});

test("Swarm subscription stops before authoritative sync when a Commander child list aborts", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = new SwarmRuntimeService({ homeDir, getSettings: settings.getSettings, isReady: () => true });
  t.after(() => runtime.dispose());
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, undefined, runtime);
  const sync = t.mock.method(runtime, "subscriptionSync", async () => ({
    kind: "event" as const, event: {
      rootCommanderId: agentId, runId: "run", generation: 1, revision: 1, status: "active" as const, reason: "sync" as const,
      warningCount: 0, errorCount: 0, totalAvailableSlots: 1, totalReserved: 0, updatedAtMs: 10,
    },
  }));
  const root = commanderSnapshot(agentId, cwd);
  const scans: (string | undefined)[] = [];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    agents: { list: async ({ filter }: HostAgentListOptions) => {
      const parent = filter?.labels?.[PARENT_AGENT_ID_LABEL];
      scans.push(parent);
      if (parent === root.id) throw new DOMException("child list cancelled", "AbortError");
      return { entries: [{ agent: root }], pageInfo: { nextCursor: null } };
    } },
  } as unknown as HostPaseoApi;
  const { signal } = new AbortController();
  const push = t.mock.fn(async () => {});
  const retry = t.mock.method(globalThis, "setTimeout");
  const cleanup = await handlers.get(swarmUpdatesSubscription.name)!({ workspaceId: root.workspaceId }, { paseo, signal, push });
  assert.ok(typeof cleanup === "function");
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signal.aborted, false);
  assert.deepEqual(scans, [undefined, root.id]);
  assert.equal(retry.mock.callCount(), 0);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(push.mock.callCount(), 0);
  cleanup();
  assert.deepEqual(getEventListeners(signal, "abort"), []);
});

test("workspace scan stops follow-up reads after the main list or missing-agent refresh aborts", async t => {
  const root = commanderSnapshot(agentId, cwd);
  for (const phase of ["main", "refresh"]) {
    const refresh = t.mock.fn(async () => { throw new DOMException("refresh cancelled", "AbortError"); });
    const list = t.mock.fn(async () => {
      if (phase === "main") throw new DOMException("list cancelled", "AbortError");
      return { entries: [{ agent: root }], pageInfo: { nextCursor: null } };
    });
    const paseo = { agents: { list, ref: () => ({ refresh }) } } as unknown as HostPaseoApi;
    await handleWorkspaceTeamState({ workspaceId: root.workspaceId, agentId: "missing" }, paseo, DEFAULT_TEAM_SETTINGS, homeDir);
    assert.equal(refresh.mock.callCount(), phase === "main" ? 0 : 1, phase);
    assert.equal(list.mock.callCount(), 1, phase);
  }
});

test("Swarm subscription shares one backoff budget across address and list failures", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = new SwarmRuntimeService({ homeDir, getSettings: settings.getSettings, isReady: () => true });
  t.after(() => runtime.dispose());
  const subscribe = t.mock.method(runtime, "subscribeUpdates");
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, undefined, runtime);
  const hosts = t.mock.fn(async () => ({ self: { serverId: "local" } }));
  hosts.mock.mockImplementationOnce(async () => ({ self: { serverId: "" } }));
  const list = t.mock.fn(async () => { throw new Error("offline"); });
  const paseo = { hosts: { list: hosts }, agents: { list } } as unknown as HostPaseoApi;
  const push = t.mock.fn(async () => {});
  const cleanup = await handlers.get(swarmUpdatesSubscription.name)!({ workspaceId: "workspace" }, {
    paseo, signal: new AbortController().signal, push,
  });
  assert.ok(typeof cleanup === "function");
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  assert.equal(subscribe.mock.callCount(), 0);
  let attempts = 0;
  for (const delay of [250, 500, 1000, 2000, 4000]) {
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(list.mock.callCount(), attempts);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(list.mock.callCount(), ++attempts);
  }
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(hosts.mock.callCount(), 2);
  assert.equal(subscribe.mock.callCount(), 1);
  assert.equal(list.mock.callCount(), 5);
  assert.equal(push.mock.callCount(), 0);
  cleanup();
});

test("Swarm subscription cancels address retries and ignores late host resolution", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = new SwarmRuntimeService({ homeDir, getSettings: settings.getSettings, isReady: () => true });
  t.after(() => runtime.dispose());
  const subscribe = t.mock.method(runtime, "subscribeUpdates");
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, undefined, runtime);
  const push = t.mock.fn(async () => {});
  const flush = () => new Promise(resolve => setImmediate(resolve));
  for (const stop of ["AbortError", "cleanup", "abort", "late"]) {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const list = t.mock.fn(async () => {
      if (stop === "AbortError") throw new DOMException("cancelled", "AbortError");
      if (stop !== "late") throw new Error("offline");
      await pending;
      return { self: { serverId: "local" } };
    });
    const controller = new AbortController();
    const paseo = { hosts: { list } } as unknown as HostPaseoApi;
    const cleanup = await handlers.get(swarmUpdatesSubscription.name)!({ workspaceId: "workspace" }, {
      paseo, signal: controller.signal, push,
    });
    assert.ok(typeof cleanup === "function");
    await flush();
    if (stop === "abort") controller.abort();
    if (stop === "cleanup" || stop === "late") cleanup();
    release();
    await flush();
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(list.mock.callCount(), 1, stop);
    assert.equal(subscribe.mock.callCount(), 0, stop);
    assert.equal(push.mock.callCount(), 0, stop);
    cleanup();
  }
});

test("Swarm subscription bounds list and Root discovery retries and cancels on cleanup, abort or live updates", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = new SwarmRuntimeService({ homeDir, getSettings: settings.getSettings, isReady: () => true });
  t.after(() => runtime.dispose());
  const subscribe = t.mock.method(runtime, "subscribeUpdates");
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, undefined, runtime);
  let offline = true;
  const list = t.mock.fn(async () => {
    if (offline) throw new Error("list offline");
    return { entries: [], pageInfo: { nextCursor: null } };
  });
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    agents: { list, ref: () => ({ address: { serverId: "local" } }) },
  } as unknown as HostPaseoApi;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  async function connect(rootCommanderId?: string) {
    const events: SwarmUpdatesEvent[] = [];
    const controller = new AbortController();
    const cleanup = await handlers.get(swarmUpdatesSubscription.name)!({ workspaceId: "workspace", rootCommanderId }, {
      paseo, signal: controller.signal, push: async event => { events.push(swarmUpdatesSubscription.event.parse(event)); },
    });
    assert.ok(typeof cleanup === "function");
    await flush();
    assert.equal(events.length, 0);
    return { events, cleanup, controller };
  }
  const clear = t.mock.method(globalThis, "clearTimeout");
  async function checkCancellation(stop: "cleanup" | "abort" | "live" | "dispose", rootCommanderId?: string) {
    offline = true;
    const { events, cleanup, controller } = await connect(rootCommanderId);
    const calls = list.mock.callCount();
    const cleared = clear.mock.callCount();
    if (stop === "cleanup") cleanup();
    if (stop === "abort") controller.abort();
    if (stop === "dispose") await runtime.dispose();
    if (stop === "live") {
      const listener = subscribe.mock.calls.at(-1)!.arguments[1];
      await listener({
        rootCommanderId: agentId, runId: "run", generation: 1, revision: 1, status: "active", reason: "board",
        warningCount: 0, errorCount: 0, totalAvailableSlots: 1, totalReserved: 0, updatedAtMs: 10,
      });
    }
    assert.equal(clear.mock.callCount(), cleared + 1);
    assert.ok(clear.mock.calls.at(-1)!.arguments[0] != null);
    offline = false;
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(list.mock.callCount(), calls);
    assert.deepEqual(events.map(event => event.reason), stop === "live" ? ["board"] : []);
    cleanup();
  }

  for (const stop of ["cleanup", "abort", "live"] as const) {
    await checkCancellation(stop);
    await checkCancellation(stop, agentId);
  }

  offline = true;
  const exhausted = await connect();
  const initialCalls = list.mock.callCount();
  for (const delay of [250, 500, 1000, 2000, 4000]) {
    t.mock.timers.tick(delay);
    await flush();
  }
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(list.mock.callCount(), initialCalls + 5);
  assert.deepEqual(exhausted.events, []);
  exhausted.cleanup();

  const recovered = await connect();
  offline = false;
  t.mock.timers.tick(250);
  await flush();
  assert.equal(recovered.events.length, 1);
  assert.partialDeepStrictEqual(recovered.events[0], { reason: "sync", rootCommanderId: null });
  recovered.cleanup();
  await checkCancellation("dispose", agentId);
});

test("Swarm subscription retries rejected handshakes but stops on AbortError or a rejected push", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = new SwarmRuntimeService({ homeDir, getSettings: settings.getSettings, isReady: () => true });
  t.after(() => runtime.dispose());
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, undefined, runtime);
  const paseo = { agents: { ref: () => ({ address: { serverId: "local" } }) } } as unknown as HostPaseoApi;
  const sync = t.mock.method(runtime, "subscriptionSync", async () => ({
    kind: "event" as const, event: {
      rootCommanderId: agentId, runId: "run", generation: 1, revision: 1, status: "active" as const, reason: "sync" as const,
      warningCount: 0, errorCount: 0, totalAvailableSlots: 1, totalReserved: 0, updatedAtMs: 10,
    },
  }));
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const push = t.mock.fn(async () => { throw new Error("stream closed"); });
  const connect = async () => {
    const cleanup = await handlers.get(swarmUpdatesSubscription.name)!({ workspaceId: "workspace", rootCommanderId: agentId }, {
      paseo, signal: new AbortController().signal, push,
    });
    assert.ok(typeof cleanup === "function");
    await flush();
    return cleanup;
  };
  sync.mock.mockImplementationOnce(async () => { throw new Error("discovery offline"); });
  const cleanup = await connect();
  t.mock.timers.tick(249);
  await flush();
  assert.equal(sync.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(push.mock.callCount(), 1);
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(sync.mock.callCount(), 2);
  cleanup();

  sync.mock.mockImplementationOnce(async () => { throw new DOMException("cancelled", "AbortError"); });
  const cancelled = await connect();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(sync.mock.callCount(), 3);
  assert.equal(push.mock.callCount(), 1);
  cancelled();
});

test("Swarm subscription waits for ready, aborts promptly, and rejects failed initialization", async t => {
  let ready = false;
  let resume!: () => void;
  const wait = t.mock.method(settings, "waitReady", () => new Promise<void>(resolve => { resume = resolve; }));
  const runtime = new SwarmRuntimeService({ homeDir, getSettings: settings.getSettings, isReady: () => ready });
  t.after(() => runtime.dispose());
  const listener = t.mock.method(runtime, "subscribeUpdates");
  const handlers = registeredHandlers(undefined, undefined, settings.getSettings, undefined, runtime);
  const paseo = { agents: { ref: () => ({ address: { serverId: "local" } }) } } as unknown as HostPaseoApi;
  const subscribe = async (signal: AbortSignal) => handlers.get(swarmUpdatesSubscription.name)!({
    workspaceId: "workspace", rootCommanderId: "commander",
  }, { paseo, push: async () => {}, signal });
  const aborted = new AbortController();
  const cancelled = subscribe(aborted.signal);
  aborted.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  resume();
  const controller = new AbortController();
  const failed = subscribe(controller.signal);
  resume();
  await assert.rejects(failed, /未就绪/);
  const opening = subscribe(controller.signal);
  assert.equal(listener.mock.callCount(), 0);
  ready = true;
  resume();
  const cleanup = await opening;
  assert.equal(typeof cleanup, "function");
  assert.equal(wait.mock.callCount(), 3);
  assert.equal(listener.mock.callCount(), 1);
  controller.abort();
  ready = false;
  const interrupted = assert.rejects(subscribe(new AbortController().signal), { name: "AbortError" });
  await runtime.dispose();
  await interrupted;
  assert.equal(listener.mock.callCount(), 1);
});

// v0.19.1 and v0.19.2 have byte-identical shared/contracts.ts (6ad03c5c),
// shared/swarm-mode.ts and shared/swarm-events.ts. Freeze their schemas
// independently of the current RPC declarations. Only text predicates are shared.
function frozenRpcDecodersV0191AndV0192() {
  // shared/settings.ts, shared/member-concurrency.ts and shared/roster-timeline.ts
  const AUTO_PROVIDER = "auto";
  const MAX_MEMBER_CONCURRENCY = 128;
  const FeatureValueSchema = z.union([z.string(), z.boolean(), z.number()]);
  const SessionMemberOverrideSchema = z.object({
    provider: z.string().trim().min(1).max(64),
    model: z.string().trim().max(128).default(""),
    thinkingOptionId: z.string().trim().max(64).optional(),
    features: z.record(z.string(), FeatureValueSchema).optional(),
    updatedAt: z.string().trim().max(64).optional(),
    baseFingerprint: z.string().trim().max(512).optional(),
  }).refine((override) => override.provider === AUTO_PROVIDER || override.model.length > 0, {
    message: "Model is required when provider is not auto",
    path: ["model"],
  });
  const maxRoleIdLength = 48;
  const roleIdSchema = z.string().trim().min(1).max(maxRoleIdLength).regex(/^[a-z0-9][a-z0-9_-]*$/i);
  const SessionMemberOverridesMapSchema = z.record(roleIdSchema, SessionMemberOverrideSchema);

  const MemberModelSpecSchema = z.object({
    provider: z.string().trim().min(1).max(64).refine(
      (value) => value.toLowerCase() !== AUTO_PROVIDER,
      { message: "Candidate model provider cannot be auto." },
    ),
    model: z.string().trim().min(1).max(128),
    thinkingOptionId: z.string().trim().max(64).default(""),
    modeId: z.string().trim().max(64).default(""),
    features: z.record(z.string(), FeatureValueSchema).default({}),
  });

  const TeamMemberSchema = z.object({
    id: z.string().trim().min(1).max(64),
    roleId: roleIdSchema,
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean().default(true),
    provider: z.string().trim().min(1).max(64),
    model: z.string().trim().max(128).default(""),
    thinkingOptionId: z.string().trim().max(64).default(""),
    modeId: z.string().trim().max(64).default(""),
    features: z.record(z.string(), FeatureValueSchema).default({}),
    additionalModels: z.array(MemberModelSpecSchema).max(5).default([]),
    maxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).default(1),
    responsibilities: z.string().max(1000).default(""),
    rolePrompt: z.string().max(4000).default(""),
  }).refine((member) => member.provider.toLowerCase() === AUTO_PROVIDER || member.model.length > 0, {
    message: "Model is required when provider is not auto",
    path: ["model"],
  }).superRefine((member, ctx) => {
    if (member.provider.toLowerCase() === AUTO_PROVIDER && member.additionalModels.length > 0) {
      ctx.addIssue({ code: "custom", message: "Auto members cannot specify candidate models.", path: ["additionalModels"] });
    }
    const seen = new Set([`${member.provider.toLowerCase()}/${member.model}`]);
    for (const [index, { provider, model }] of member.additionalModels.entries()) {
      const key = `${provider.toLowerCase()}/${model}`;
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", message: "Duplicate provider and model in model pool.", path: ["additionalModels", index] });
      }
      seen.add(key);
    }
  });
  const TeamPresetSchema = z.object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(400).default(""),
    commanderNoDirectEdit: z.boolean().default(true),
    commanderExtraInstructions: z.string().max(4000).default(""),
    members: z.array(TeamMemberSchema).default([]),
  }).superRefine(({ members }, ctx) => {
    const ids = new Set<string>();
    const roles = new Set<string>();
    for (const [index, { id, roleId }] of members.entries()) {
      if (ids.has(id)) ctx.addIssue({ code: "custom", message: "Duplicate team member ID.", path: ["members", index, "id"] });
      ids.add(id);
      const role = roleId.toLowerCase();
      if (roles.has(role)) ctx.addIssue({ code: "custom", message: "Duplicate team member roleId.", path: ["members", index, "roleId"] });
      roles.add(role);
    }
  });
  const MemberResolutionStatusSchema = z.enum(["explicit", "auto-matched", "fallback-host", "fallback-caller", "unresolved"]);
  const AgentSyncStatusSchema = z.enum(["in-sync", "update-in-place", "replace-provider", "unresolved"]);
  const EffectiveDecisionSourceSchema = z.enum([
    "agent-metadata", "workspace-override", "excluded-directory", "global-default",
  ]);
  const ResolvedModelSpecSchema = z.object({
    provider: z.string(),
    model: z.string(),
    thinkingOptionId: z.string().default(""),
    modeId: z.string().default(""),
    features: z.record(z.string(), FeatureValueSchema).default({}),
  });
  const count = z.number().int().nonnegative();
  const AgentMessageQueueSummarySchema = z.object({
    queuedCount: count,
    commanderQueuedCount: count,
    humanQueuedCount: count,
    dispatchingCount: count,
    held: z.boolean(),
    oldestWaitMs: z.number().nonnegative().nullable(),
  });
  const SessionTitleManagementStatusSchema = z.enum(["disabled", "active", "paused_external"]);

  // shared/swarm-mode.ts
  const MAX_SWARM_MULTIPLIER = 16;
  const SWARM_MAX_DEPTH_VALUES = [1, 2] as const;
  type SwarmMaxDepth = (typeof SWARM_MAX_DEPTH_VALUES)[number];
  const DEFAULT_SWARM_MAX_DEPTH: SwarmMaxDepth = 2;
  const SwarmMaxDepthSchema = z.union([z.literal(1), z.literal(2)]);
  const SWARM_PROVIDER_POLICIES = ["filter", "override"] as const;
  const SwarmProviderPolicySchema = z.enum(SWARM_PROVIDER_POLICIES);
  const MAX_SWARM_PROVIDERS = 32;
  const SwarmConcurrencyModeSchema = z.enum(["multiplier", "target"]);
  const SwarmDurationHoursSchema = z.union([
    z.literal(2), z.literal(6), z.literal(12), z.literal(24), z.null(),
  ]);

  const multiplierSchema = z.number().int().min(2).max(MAX_SWARM_MULTIPLIER);
  const targetSchema = z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY);
  const MAX_SWARM_DATE_MS = 8_640_000_000_000_000;
  const timestampSchema = z.int().min(1).max(MAX_SWARM_DATE_MS).nullable();
  const swarmProvidersWireSchema = z.array(z.string().trim().min(1).max(64)
    .refine((v) => v.toLowerCase() !== "auto", "Invalid Swarm provider")).max(MAX_SWARM_PROVIDERS).default([]);
  const dispatchPreferences = {
    autoDispatch: z.boolean().optional(),
    peerWake: z.boolean().optional(),
  };
  const SwarmModeSummarySchema = z.strictObject({
    ...dispatchPreferences,
    enabled: z.boolean(),
    active: z.boolean(),
    expired: z.boolean(),
    providers: swarmProvidersWireSchema,
    providerPolicy: SwarmProviderPolicySchema.default("filter"),
    maxDepth: SwarmMaxDepthSchema.default(DEFAULT_SWARM_MAX_DEPTH),
    concurrencyMode: SwarmConcurrencyModeSchema,
    multiplier: multiplierSchema,
    targetConcurrency: targetSchema,
    durationHours: SwarmDurationHoursSchema,
    fixedExpiresAt: timestampSchema.optional(),
    activatedAt: timestampSchema,
    expiresAt: timestampSchema,
    remainingMs: z.number().int().nonnegative().nullable(),
  });
  const SwarmCapacitySummarySchema = z.object({
    totalCap: targetSchema,
    totalRunning: z.number().int().min(0),
    totalIdle: z.number().int().min(0),
    totalAvailableSlots: z.number().int().min(0),
    capacityKnown: z.boolean().default(true),
    reservedCount: z.number().int().nonnegative().optional(),
    pendingWakeupCount: z.number().int().nonnegative().optional(),
    authoritative: z.boolean().optional(),
  });

  // shared/swarm-board.ts, shared/swarm-capacity.ts, shared/swarm-claims.ts and shared/swarm-brief.ts
  const SwarmRunStatusSchema = z.enum(["active", "draining", "completed"]);
  const SwarmTaskStatusSchema = z.enum(["pending", "claimed", "in_progress", "blocked", "done", "failed"]);
  const SwarmIntegrationStatusSchema = z.enum(["none", "pending_review", "accepted", "merged"]);
  const SwarmMessageKindSchema = z.enum(["finding", "contract", "mention", "evidence", "blocker"]);
  const SwarmContractStatusSchema = z.enum(["proposed", "accepted", "superseded"]);
  const safeText = (max: number) => z.string().min(1).max(max)
    .refine(value => value.trim().length > 0)
    .refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
  const id = safeText(256).refine(value => value.trim() === value && !/[\u0000-\u001f]/.test(value));
  const SwarmRoleCapacitySnapshotSchema = z.object({
    roleId: TeamMemberSchema.shape.roleId,
    effectiveCap: count,
    running: count,
    reserved: count,
    available: count,
  });
  const SwarmAuthoritativeCapacitySchema = z.object({
    totalCap: count.nullable(),
    totalRunning: count,
    totalStandby: count,
    totalReserved: count,
    totalPendingWakeup: count,
    totalAvailableSlots: count,
    capacityKnown: z.boolean(),
    overSubscribedBy: count,
    byRole: z.record(z.string(), SwarmRoleCapacitySnapshotSchema),
  });
  const MAX_SWARM_CLAIM_PATHS = 16;
  const SwarmClaimPathSchema = z.string().min(1).max(1024).refine(value => {
    try {
      return normalizeSwarmClaimPath(value, false) === value;
    } catch {
      return false;
    }
  });
  const SwarmClaimPathsSchema = z.array(SwarmClaimPathSchema).min(1).max(MAX_SWARM_CLAIM_PATHS);
  const safe = (max: number) => z.string().min(1).max(max).refine(text => !!text.trim())
    .refine(text => !detectSensitiveSwarmSecret(text), "SENSITIVE_CONTENT_REJECTED");
  const items = z.array(safe(300)).max(8);
  const time = z.int().nonnegative();
  const SwarmBriefStatusSchema = z.enum(["auto", "pending", "confirmed"]);
  const SwarmBriefSummarySchema = z.strictObject({
    version: z.int().positive(), goal: safe(1000), acceptance: items,
    writePaths: z.array(SwarmClaimPathsSchema.element).max(16), nonGoals: items,
    status: SwarmBriefStatusSchema, updatedAtMs: time,
  });

  // shared/swarm-watchdog.ts
  const SwarmWarningKindSchema = z.enum([
    "reservation_timeout", "claimed_not_started", "progress_stale", "suspected_stall",
    "agent_exited_unsubmitted", "awaiting_permission", "awaiting_desktop_lock", "awaiting_dependency",
    "capacity_oversubscribed", "depth_overflow", "snapshot_corrupt",
  ]);
  type SwarmWarningKind = z.infer<typeof SwarmWarningKindSchema>;
  const SwarmWarningSeveritySchema = z.enum(["info", "warn", "error"]);
  type SwarmWarningSeverity = z.infer<typeof SwarmWarningSeveritySchema>;
  const SwarmBottleneckReasonSchema = z.enum([
    "none", "insufficient_tasks", "dependency_wait", "capacity_limit", "provider_scope",
    "permission_wait", "desktop_lock", "snapshot_corrupt", "draining",
  ]);
  const severityByKind: Record<SwarmWarningKind, SwarmWarningSeverity> = {
    reservation_timeout: "warn",
    claimed_not_started: "warn",
    progress_stale: "warn",
    suspected_stall: "error",
    agent_exited_unsubmitted: "error",
    awaiting_permission: "info",
    awaiting_desktop_lock: "info",
    awaiting_dependency: "info",
    capacity_oversubscribed: "warn",
    depth_overflow: "error",
    snapshot_corrupt: "error",
  };
  const nonnegativeInt = z.int().nonnegative();
  const identifierPattern = /^[\p{L}\p{N}_.:@/-]+$/u;
  const identifier = z.string()
    .superRefine((value, ctx) => {
      if (!identifierPattern.test(value)) {
        ctx.addIssue({ origin: "string", code: "invalid_format", format: "regex", pattern: identifierPattern.toString(), input: value });
      }
    })
    .refine(value => !/\b(?:sk-|AIza|gh[pousr]_|xoxb-|AKIA)[\w-]+|(?:authorization|api[_-]?key|password|secret|token):/i.test(value));
  const referenceId = identifier.max(256);
  const SwarmWatchdogWarningSchema = z.strictObject({
    id: identifier.max(320),
    kind: SwarmWarningKindSchema,
    severity: SwarmWarningSeveritySchema,
    taskId: referenceId.optional(),
    agentId: referenceId.optional(),
    dispatchId: referenceId.optional(),
    sinceMs: nonnegativeInt,
    elapsedMs: nonnegativeInt,
    detailCode: z.enum([...SwarmWarningKindSchema.options, "waiting_on_agent", "task_blocked"]),
  }).refine(item => item.severity === severityByKind[item.kind]);
  type SwarmWatchdogWarning = z.infer<typeof SwarmWatchdogWarningSchema>;

  function warningCounts(warnings: readonly SwarmWatchdogWarning[]) {
    let warningCount = 0;
    let errorCount = 0;
    for (const { severity } of warnings) {
      if (severity === "warn") warningCount++;
      if (severity === "error") errorCount++;
    }
    return { warningCount, errorCount };
  }

  const SwarmWatchdogSummarySchema = z.strictObject({
    evaluatedAtMs: nonnegativeInt,
    warnings: z.array(SwarmWatchdogWarningSchema),
    warningCount: nonnegativeInt,
    errorCount: nonnegativeInt,
    nextDeadlineMs: nonnegativeInt.nullable(),
    bottleneckReason: SwarmBottleneckReasonSchema,
    recommendedAction: z.enum([
      "none", "dispatch_ready", "resolve_permission", "inspect_stall", "reconcile_reservations", "recover_snapshot",
    ]),
  }).refine(summary => {
    const counts = warningCounts(summary.warnings);
    return summary.warningCount === counts.warningCount && summary.errorCount === counts.errorCount
      && (summary.nextDeadlineMs === null || summary.nextDeadlineMs > summary.evaluatedAtMs)
      && summary.warnings.every(item => item.elapsedMs === summary.evaluatedAtMs - item.sinceMs);
  });

  // shared/contracts.ts
  const ResolvedMemberSummarySchema = z.object({
    memberId: z.string(),
    roleId: z.string(),
    status: MemberResolutionStatusSchema,
    configuredProvider: z.string(),
    configuredModel: z.string(),
    provider: z.string(),
    model: z.string(),
    thinkingOptionId: z.string(),
    modeId: z.string(),
    features: z.record(z.string(), FeatureValueSchema),
    poolModels: z.array(ResolvedModelSpecSchema).default([]),
    maxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).default(1),
    baseMaxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).optional(),
    fallbackReason: z.string().nullable(),
    overriddenInSession: z.boolean().default(false),
    swarmProviderVerified: z.boolean().optional(),
    swarmProviderOverridden: z.boolean().optional(),
    swarmPoolTrimmed: z.boolean().optional(),
  });
  const SessionKindSchema = z.enum([
    "root-commander", "nested-commander", "team-member", "unmanaged-child", "conflict", "background",
  ]);
  const commanderSource = z.enum(["top-level", "label", "metadata"]).nullable();
  const conflictReason = z.enum(["parent-mismatch", "role-and-commander-conflict"]).nullable();
  const swarmSummaryText = z.string().refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
  const SwarmRoleKindSchema = z.enum(["commander", "lead", "worker", "helper"]);
  const WorkspaceTeamAgentSchema = z.object({
    agentId: z.string(),
    title: z.string().nullable(),
    roleId: z.string().nullable(),
    presetId: z.string().nullable(),
    parentAgentId: z.string().nullable(),
    provider: z.string(),
    model: z.string().nullable(),
    modeId: z.string().nullable(),
    thinkingOptionId: z.string().nullable(),
    status: z.string(),
    messageQueue: AgentMessageQueueSummarySchema.nullable().optional(),
    agentWorkspaceId: z.string().nullable().default(null),
    cwd: z.string().nullable().default(null),
    isExternalWorktree: z.boolean().default(false),
    isCommander: z.boolean(),
    sessionKind: SessionKindSchema.optional(),
    commanderSource: commanderSource.optional(),
    conflictReason: conflictReason.optional(),
    protectedFromParentArchive: z.boolean().optional(),
    background: z.boolean(),
    updatedAt: z.string(),
    syncStatus: AgentSyncStatusSchema.nullable().optional(),
    syncReason: z.string().nullable().optional(),
    targetProviderModel: z.string().nullable().optional(),
    swarmSyncAffected: z.boolean().optional(),
    swarmRootCommanderId: z.string().nullable().optional(),
    swarmDepth: z.number().int().min(0).max(2).nullable().optional(),
    swarmRoleKind: SwarmRoleKindSchema.optional(),
    swarmTaskId: z.string().nullable().optional(),
    swarmRunId: z.string().nullable().optional(),
    swarmPendingWakeup: z.boolean().optional(),
    swarmWaitingOn: swarmSummaryText.nullable().optional(),
    swarmWorktreeBranch: z.string().nullable().optional(),
  });
  const swarmId = id;
  const swarmCount = z.number().int().nonnegative();
  const publicSummary = swarmSummaryText.min(1).max(300).refine(isSafeSwarmPublicText);
  const SwarmWaitingRefSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("task"), taskId: swarmId }),
    z.strictObject({ kind: z.literal("contract"), contractKey: swarmId, version: z.int().positive().nullable() }),
    z.strictObject({ kind: z.literal("external"), label: publicSummary }),
  ]);
  const SwarmReviewSummarySchema = z.strictObject({
    returnedBy: swarmId, reviewedBy: swarmId, feedback: publicSummary,
    attempt: z.int().positive(), returnedAtMs: swarmCount,
  });
  const WorkspaceSwarmTaskSummarySchema = z.strictObject({
    attempt: z.int().positive().optional(), waitingRefs: z.array(SwarmWaitingRefSchema).max(512).optional(),
    blockerSummary: publicSummary.nullish(), needsContractReview: z.boolean().optional(),
    ownerWorkspaceId: swarmId.nullish(), ownerNavigable: z.boolean().optional(),
    claimCount: swarmCount.max(64).optional(), reviewSummary: SwarmReviewSummarySchema.nullish(),
    taskId: swarmId,
    parentTaskId: swarmId.nullable(),
    roleId: swarmId,
    title: swarmSummaryText.max(160),
    status: SwarmTaskStatusSchema,
    ownerAgentId: swarmId.nullable(),
    ownerRoleId: swarmId.nullable(),
    dependsOn: z.array(swarmId),
    isolation: z.enum(["inherit", "worktree"]),
    workspaceId: swarmId.nullable(),
    branchName: swarmId.nullable(),
    allowLeadSpawn: z.boolean(),
    waitingOn: swarmSummaryText.nullable(),
    integrationStatus: SwarmIntegrationStatusSchema,
    updatedAtMs: swarmCount,
    version: swarmCount,
  });
  const WorkspaceSwarmMessageSummarySchema = z.strictObject({
    messageId: swarmId,
    kind: SwarmMessageKindSchema,
    fromAgentId: swarmId,
    fromRoleId: swarmId,
    toAgentId: swarmId.nullable(),
    toRoleId: swarmId.nullable(),
    toTaskId: swarmId.refine(isSafeSwarmPublicId).nullish(),
    taskId: swarmId.nullable(),
    body: swarmSummaryText.max(300),
    createdAtMs: swarmCount,
  });
  const collaborationId = swarmId.refine(isSafeSwarmPublicId);
  const WorkspaceSwarmContractSummarySchema = z.strictObject({
    contractKey: collaborationId,
    version: z.int().positive(),
    status: SwarmContractStatusSchema,
    summary: swarmSummaryText.max(300).refine(isSafeSwarmPublicText),
    taskId: collaborationId.nullable(),
    breaking: z.boolean(),
    updatedAtMs: swarmCount,
  });
  const WorkspaceSwarmFileClaimSummarySchema = z.strictObject({
    path: SwarmClaimPathSchema.refine(isSafeSwarmPublicText),
    taskId: collaborationId,
    ownerAgentId: collaborationId,
    ownerRoleId: collaborationId,
    isolation: z.enum(["inherit", "worktree"]),
    workspaceId: collaborationId.nullable(),
    claimedAtMs: swarmCount,
  });
  const WorkspaceSwarmAgentTitleSchema = z.strictObject({
    agentId: swarmId,
    title: swarmSummaryText
      .refine(value => !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(value))
      .trim().min(1).max(160),
  });
  const collaborationFields = {
    removedAgentTitleIds: z.array(swarmId).max(256).optional(),
    agentTitlesAuthoritative: z.boolean().optional(),
    agentTitles: z.array(WorkspaceSwarmAgentTitleSchema).max(256).optional(),
    contracts: z.array(WorkspaceSwarmContractSummarySchema).max(64).optional(),
    fileClaims: z.array(WorkspaceSwarmFileClaimSummarySchema).max(128).optional(),
  };
  const WorkspaceSwarmBoardCountsSchema = z.strictObject({
    total: swarmCount,
    pending: swarmCount,
    claimed: swarmCount,
    inProgress: swarmCount,
    blocked: swarmCount,
    done: swarmCount,
    failed: swarmCount,
    cancelled: swarmCount,
  });
  const WorkspaceSwarmBoardSummarySchema = z.strictObject({
    ...collaborationFields,
    runId: swarmId,
    generation: swarmCount,
    status: SwarmRunStatusSchema,
    revision: swarmCount,
    snapshotUpdatedAtMs: swarmCount.optional(),
    brief: SwarmBriefSummarySchema.nullish(), eventSeq: swarmCount.optional(), evictedThroughSeq: swarmCount.optional(),
    maxDepth: SwarmMaxDepthSchema,
    authoritativeCapacity: SwarmAuthoritativeCapacitySchema,
    counts: WorkspaceSwarmBoardCountsSchema,
    tasks: z.array(WorkspaceSwarmTaskSummarySchema),
    recentMessages: z.array(WorkspaceSwarmMessageSummarySchema).max(50),
    watchdog: SwarmWatchdogSummarySchema,
  }).refine(({ authoritativeCapacity }) => Object.entries(authoritativeCapacity.byRole).every(
    ([key, role]) => !detectSensitiveSwarmSecret(key) && !detectSensitiveSwarmSecret(role.roleId),
  ), "SENSITIVE_CONTENT_REJECTED");
  const SessionTitleManagementSummarySchema = z.object({
    capabilityAvailable: z.boolean(),
    capabilityReason: z.string().nullable(),
    status: SessionTitleManagementStatusSchema,
    managedTitle: z.string().nullable(),
    currentTitle: z.string().nullable(),
  });
  const workspaceTeamStateOutputSchema = z.object({
    workspaceId: z.string(),
    cwd: z.string().nullable(),
    homeDir: z.string(),
    catalogFresh: z.boolean().optional(),
    catalogVersion: z.string().nullable().optional(),
    effectiveEnabled: z.boolean(),
    decisionSource: EffectiveDecisionSourceSchema,
    excludedByDirectory: z.string().nullable(),
    activePresetId: z.string(),
    activePreset: TeamPresetSchema,
    swarmMode: SwarmModeSummarySchema.optional(),
    swarmCapacity: SwarmCapacitySummarySchema.optional(),
    swarmBoard: WorkspaceSwarmBoardSummarySchema.optional(),
    activeCommanderId: z.string().nullable().optional(),
    sessionTitleManagement: SessionTitleManagementSummarySchema.optional(),
    sessionMemberOverrides: SessionMemberOverridesMapSchema.default({}),
    resolvedMembers: z.array(ResolvedMemberSummarySchema.extend({
      runningCount: z.number().int().nonnegative().optional(),
      idleCount: z.number().int().nonnegative().optional(),
      availableSlots: z.number().int().nonnegative().optional(),
    })),
    agents: z.array(WorkspaceTeamAgentSchema),
  });
  const previewCommanderPromptOutputSchema = z.object({
    presetId: z.string(),
    catalogFresh: z.boolean().optional(),
    catalogVersion: z.string().nullable().optional(),
    swarmMode: SwarmModeSummarySchema.optional(),
    commanderPrompt: z.string(),
    rolePrompt: z.string().nullable(),
    resolvedMembers: z.array(ResolvedMemberSummarySchema),
  });

  // shared/swarm-events.ts. collaborationId is the safe run ID used by the event schema.
  const MAX_SWARM_EVENT_SUMMARY_CHARS = 240;
  const MAX_SWARM_EVENT_PAGE = 100;

  const SWARM_EVENT_KINDS = [
    "brief", "task_created", "reserved", "bound", "claimed", "status_changed", "blocked", "reassigned",
    "review_rejected", "verified", "merged", "file_claimed", "file_released", "file_conflict", "contract_updated",
    "message_posted", "watchdog_flagged", "binding_reverted", "run_status_changed", "task_updated", "reservation_released",
    "peer_wake",
  ] as const;
  const SwarmEventKindSchema = z.enum(SWARM_EVENT_KINDS);
  const positive = z.int().positive();
  const eventCount = z.int().nonnegative();
  const SwarmWakeReasonSchema = z.enum(["mention", "contract", "dependency", "completion", "blocker", "stall"]);
  const SwarmDeliveryStatusSchema = z.enum(["queued", "deferred", "failed", "suppressed"]);
  const wakeFields = {
    targetAgentId: collaborationId.optional(), targetRoleId: collaborationId.optional(),
    wakeReason: SwarmWakeReasonSchema.optional(), deliveryStatus: SwarmDeliveryStatusSchema.optional(),
    fromSeq: eventCount.optional(), throughSeq: eventCount.optional(), count: eventCount.optional(),
  };
  const wakeKeys = new Set([
    "seq", "revision", "atMs", "kind", "actorAgentId", "actorRoleId", "taskId", "attempt", "summary", ...Object.keys(wakeFields),
  ]);

  const SwarmEventSchema = z.strictObject({
    ...wakeFields,
    seq: positive, revision: eventCount, atMs: eventCount, kind: SwarmEventKindSchema,
    actorAgentId: collaborationId.optional(), actorRoleId: collaborationId.optional(), taskId: collaborationId.optional(), attempt: positive.optional(),
    taskVersion: positive.optional(), ownerAgentId: collaborationId.optional(), previousOwnerAgentId: collaborationId.optional(),
    fromStatus: SwarmTaskStatusSchema.optional(), toStatus: SwarmTaskStatusSchema.optional(),
    integrationStatus: SwarmIntegrationStatusSchema.optional(), runStatus: SwarmRunStatusSchema.optional(),
    contractKey: collaborationId.optional(), contractVersion: positive.optional(), messageId: collaborationId.optional(), toTaskId: collaborationId.optional(),
    path: SwarmClaimPathSchema.optional(), conflictTaskId: collaborationId.optional(), warningKind: SwarmWarningKindSchema.optional(),
    severity: SwarmWarningSeveritySchema.optional(),
    summary: z.string().min(1).max(MAX_SWARM_EVENT_SUMMARY_CHARS).refine(isSafeSwarmPublicText).optional(),
  }).superRefine((event, ctx) => {
    if (event.kind === "peer_wake") {
      if (Object.keys(event).some(key => !wakeKeys.has(key)) ||
          (event.fromSeq !== undefined && event.throughSeq !== undefined && event.throughSeq < event.fromSeq) ||
          (event.summary && sanitizeSwarmPublicSummary(event.summary) !== event.summary)) {
        ctx.addIssue({ code: "custom", message: "Invalid peer wake context" });
      }
      return;
    }
    if (event.kind !== "message_posted" && Object.hasOwn(event, "toTaskId")) {
      ctx.addIssue({ code: "custom", message: "Unexpected message target" });
    }
    if (Object.keys(wakeFields).some(key => Object.hasOwn(event, key))) {
      ctx.addIssue({ code: "custom", message: "Unexpected delivery fields" });
    }
    function valid() {
      switch (event.kind) {
        case "brief":
        case "binding_reverted": return true;
        case "run_status_changed": return event.runStatus;
        case "claimed": return event.taskId && event.attempt && event.ownerAgentId;
        case "bound": return event.taskId && event.ownerAgentId;
        case "status_changed": return event.taskId && event.toStatus;
        case "blocked": return event.taskId && event.toStatus === "blocked";
        case "review_rejected": return event.taskId && event.attempt && event.previousOwnerAgentId;
        case "verified": return event.taskId && event.integrationStatus === "accepted";
        case "merged": return event.taskId && event.integrationStatus === "merged";
        case "file_claimed":
        case "file_released": return event.taskId && event.path;
        case "file_conflict": return event.path && (event.summary || event.conflictTaskId);
        case "watchdog_flagged": return event.warningKind && event.severity;
        case "contract_updated": return event.contractKey && event.contractVersion;
        case "message_posted": return event.messageId;
        default: return event.taskId;
      }
    }
    if (!valid()) ctx.addIssue({ code: "custom", message: "Missing event context" });
  });

  // shared/contracts.ts
  const SwarmChangedSectionSchema = z.enum([
    "tasks", "brief", "claims", "contracts", "messages", "events", "capacity", "watchdog",
  ]);
  const sections = z.array(SwarmChangedSectionSchema).max(SwarmChangedSectionSchema.options.length);
  const swarmBoardDetailOutputSchema = z.object({
    found: z.boolean(),
    board: WorkspaceSwarmBoardSummarySchema.nullable(),
    ok: z.boolean().optional(),
    error: z.string().nullable().optional(),
  });
  const rpcError = publicSummary.optional();
  const pageFields = {
    ok: z.boolean(), runId: swarmId.nullable(), generation: swarmCount, revision: swarmCount,
    eventSeq: swarmCount, events: z.array(SwarmEventSchema).max(MAX_SWARM_EVENT_PAGE),
    nextAfterSeq: swarmCount, hasMore: z.boolean(), needsResync: z.boolean(), error: rpcError,
  };
  const swarmChangesOutputSchema = z.strictObject({
    ...collaborationFields,
    ...pageFields, evictedThroughSeq: swarmCount.optional(), tasks: z.array(WorkspaceSwarmTaskSummarySchema).max(512), counts: WorkspaceSwarmBoardCountsSchema.optional(),
    authoritativeCapacity: SwarmAuthoritativeCapacitySchema.optional(), watchdog: SwarmWatchdogSummarySchema.optional(),
    recentMessages: z.array(WorkspaceSwarmMessageSummarySchema).max(50).optional(), brief: SwarmBriefSummarySchema.nullish(),
    changedSections: sections,
  });
  return {
    // v0.21.2 shared/contracts.ts uses this same strict event schema and page envelope.
    v0212Events: z.strictObject({ ...pageFields, evictedThroughSeq: swarmCount, nextBeforeSeq: positive.nullable() }),
    v019Mode: SwarmModeSummarySchema, v019State: workspaceTeamStateOutputSchema, v019Preview: previewCommanderPromptOutputSchema,
    v019Detail: swarmBoardDetailOutputSchema, v019Changes: swarmChangesOutputSchema,
  };
}
