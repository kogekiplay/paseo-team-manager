import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import { describeHostQaLanes } from "../../shared/freefall-qa.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  archiveStaleSubagentsRpc, clearSessionOverridesRpc, getRosterCallDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc,
  reloadIdleSessionsRpc, WorkspaceTeamAgentSchema, getDesktopQaStatusRpc, refreshDesktopQaRpc,
  type RosterCallDetailInput,
} from "../../shared/contracts.ts";
import { extractEmbeddedRosterOutput, RosterSnapshotSchema } from "../../shared/roster-timeline.ts";
import {
  DEFAULT_TEAM_SETTINGS, getMemberModelSpecs, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings, TeamPresetSchema,
} from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import { createRosterHistory } from "../roster-history.ts";
import { handlePreviewCommanderPrompt, handleRosterCallDetail, handleWorkspaceTeamState, registerTeamRpcs } from "../rpc.ts";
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
    catalogCache?: Parameters<typeof registerTeamRpcs>[3]) {
  const handlers = new Map<string, (input: unknown, context: { paseo: HostPaseoApi }) => unknown>();
  const server = {
    handle: (rpc: { name: string }, handler: NonNullable<ReturnType<typeof handlers.get>>) => handlers.set(rpc.name, handler),
  } as unknown as Pick<PluginServerContext, "handle">;
  registerTeamRpcs(server, { ...settings, getSettings }, homeDir, catalogCache, undefined, getProtectedAgentIds, desktop);
  return handlers;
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
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: cwd }) }) },
    agents: { list: async (options: HostAgentListOptions) => {
      if (options.filter?.labels && scanFailed) throw new Error("child listing unavailable");
      return { entries, pageInfo: { nextCursor: null } };
    } },
  } as unknown as HostPaseoApi;
  let values = DEFAULT_TEAM_SETTINGS;
  const handlers = registeredHandlers(undefined, undefined, () => values);
  const workspace = async () => getWorkspaceTeamStateRpc.output.parse(await handlers.get(getWorkspaceTeamStateRpc.name)!(
    { workspaceId: root.workspaceId, agentId }, { paseo },
  ));
  const preview = async (draft: unknown = {}) => previewCommanderPromptRpc.output.parse(
    await handlers.get(previewCommanderPromptRpc.name)!(previewCommanderPromptRpc.input.parse(draft), { paseo }),
  );
  const baseline = await preview();
  assert.partialDeepStrictEqual(baseline.swarmMode, { enabled: false, active: false, expired: false });
  const { swarmMode: _swarmMode, ...legacy } = baseline;
  assert.deepEqual(previewCommanderPromptRpc.output.parse(legacy), legacy);
  assert.partialDeepStrictEqual((await workspace()).swarmMode, { enabled: false, active: false, expired: false });
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: 2, multiplier: 4 });
  values = { ...values, swarmMode };
  const state = await workspace();
  assert.deepEqual(state.swarmMode, { ...swarmMode, active: true, expired: false, remainingMs: 7_200_000 });
  assert.equal(state.activePreset.members[0].maxConcurrency, 2);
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
    enabled: true, active: true, expired: false, concurrencyMode: "target", multiplier: 4, targetConcurrency: 128,
    durationHours: null, activatedAt: null, expiresAt: null, remainingMs: null,
  });
  assert.match(draft.commanderPrompt, /backend 并行 128[\s\S]*目标 128，手动关闭/);
  assert.partialDeepStrictEqual(draft.resolvedMembers[0], { baseMaxConcurrency: 2, maxConcurrency: 128 });
  assert.equal(previewCommanderPromptRpc.input.safeParse({ swarmMode: { targetConcurrency: 129 } }).success, false);
  t.mock.timers.tick(7_200_000);
  const expired = await workspace();
  assert.deepEqual(expired.swarmMode, { ...swarmMode, active: false, expired: true, remainingMs: null });
  assert.partialDeepStrictEqual(expired.resolvedMembers[0], {
    baseMaxConcurrency: 2, maxConcurrency: 2, runningCount: 3, availableSlots: 0,
  });
  assert.deepEqual(await preview(), { ...baseline, swarmMode: expired.swarmMode });
  scanFailed = true;
  assert.equal((await workspace()).resolvedMembers[0].availableSlots, undefined);
});

function pauseHostRead() {
  let start!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<void>(resolve => { resume = resolve; });
  return { started, resume, wait() { start(); return pending; } };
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
      assert.deepEqual(state.swarmMode, { ...values.swarmMode, active: false, expired: false, remainingMs: null });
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
  assert.deepEqual(current.swarmMode, { ...values.swarmMode, active: false, expired: false, remainingMs: null });
  assert.doesNotMatch(current.commanderPrompt, /Swarm/);
  assert.partialDeepStrictEqual(current.resolvedMembers[0], { baseMaxConcurrency: 2, maxConcurrency: 2 });
  const explicit = previewCommanderPromptRpc.output.parse(await draft);
  assert.deepEqual(explicit.swarmMode, { ...swarmMode, active: true, expired: false, remainingMs: null });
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
  assert.deepEqual(parentsChecked(), archived.flatMap(id => [id, id]));
  for (const input of [{}, { includeAllCommanders: true }]) {
    archived.length = calls.length = 0;
    assert.deepEqual(await call(input), {
      ok: true, archivedCount: 5, keptWarmCount: 2, skippedBusyCount: 2, skippedWorktreeCount: 1, failedCount: 0, error: null,
    });
    assert.deepEqual(archived.sort(), ["one-stale", "panel", "process", "review", "two-stale"]);
    assert.deepEqual(calls.filter(({ filter }) => !filter?.labels).map(({ page }) => page?.cursor), [undefined, "more"]);
    assert.deepEqual(parentsChecked(), archived.flatMap(id => [id, id]));
    for (const { filter, includeBackground } of calls) {
      assert.equal(includeBackground, true);
      assert.ok(filter?.statuses?.includes("closed"));
    }
  }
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
