import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import { describeHostQaLanes } from "../../shared/freefall-qa.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  archiveStaleSubagentsRpc, clearSessionOverridesRpc, getRosterCallDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc,
  reloadIdleSessionsRpc, WorkspaceTeamAgentSchema,
  type RosterCallDetailInput,
} from "../../shared/contracts.ts";
import { RosterSnapshotSchema } from "../../shared/roster-timeline.ts";
import {
  DEFAULT_TEAM_SETTINGS, getMemberModelSpecs, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings, TeamPresetSchema,
} from "../../shared/settings.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";
import { createRosterHistory } from "../roster-history.ts";
import { handlePreviewCommanderPrompt, handleRosterCallDetail, handleWorkspaceTeamState, registerTeamRpcs } from "../rpc.ts";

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
const settings = { getSettings: () => DEFAULT_TEAM_SETTINGS, waitReady: async () => {} };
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

function registeredHandlers(getProtectedAgentIds?: () => ReadonlySet<string>) {
  const handlers = new Map<string, (input: unknown, context: { paseo: HostPaseoApi }) => unknown>();
  const server = {
    handle: (rpc: { name: string }, handler: NonNullable<ReturnType<typeof handlers.get>>) => handlers.set(rpc.name, handler),
  } as unknown as Pick<PluginServerContext, "handle">;
  registerTeamRpcs(server, { ...settings, isReady: () => true }, homeDir, undefined, undefined, getProtectedAgentIds);
  return handlers;
}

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
    status: "closed", updatedAt: new Date().toISOString(), labels: { [PARENT_AGENT_ID_LABEL]: parentId },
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

test("a cache miss waits for settings, refreshes the session once, and uses its directory for the catalog", async () => {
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
      list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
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
  assert.deepEqual(calls, ["ready", "read", "refresh", "bind", "catalog"]);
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
    agents: { ref: () => ({ refresh: async () => { throw new Error("Refresh failed"); } }) },
  } as unknown as HostPaseoApi;
  assert.deepEqual(await handleRosterCallDetail({ agentId }, missing, settings, homeDir),
    { ...noResult, error: `Agent ${agentId} was not found.` });
  assert.deepEqual(await handleRosterCallDetail({ agentId }, failed, settings, homeDir),
    { ...noResult, error: "Refresh failed" });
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
