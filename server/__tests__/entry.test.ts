import { commanderSnapshot, capabilities, createScope, notifications } from "./test-helpers.ts";
import { success, swarmHost } from "./helpers/swarm-host.ts";
import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { AgentToolDefinition, PluginHookRequests, PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import contribute from "../../index.server.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { FreefallModelHealthService } from "../freefall-model-health.ts";
import {
  getSessionTeamStateRpc, setSessionTeamModeRpc, clearSessionOverridesRpc, getProviderCatalogRpc, getProviderControlsRpc, getRosterCallDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc, setSessionTitleManagementRpc,
  type SessionTeamStateOutput,
} from "../../shared/contracts.ts";
import { LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings, teamSettings } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { SWARM_LABEL_KEYS, SWARM_METADATA_KEYS, SWARM_WORKER_LABEL_KEYS } from "../../shared/swarm-scope.ts";
import { SwarmRuntimeService, type SwarmDispatch } from "../swarm-runtime.ts";
import { SwarmStore } from "../swarm-store.ts";
import { SwarmWatchdogScheduler } from "../swarm-watchdog.ts";
import { createSettingsCache } from "../settings-cache.ts";
import type { SessionTitleWriter } from "../session-title.ts";
import type { HostAgent, HostPaseoApi, HostProviderControlsInput, HostProviderSnapshotResult } from "../paseo-types.ts";

type PaseoAgent = HostAgent;
type PaseoApi = HostPaseoApi;
type PaseoProviderControlsInput = HostProviderControlsInput;
type PaseoProviderSnapshotResult = HostProviderSnapshotResult;

type SettingsState = PluginSettingsState<typeof teamSettings.schema>;
type Handler = (input: unknown, context: { paseo: PaseoApi }) => unknown;

function createServerFixture(readSettings: () => Promise<SettingsState>) {
  const handlers = new Map<string, Handler>();
  const hooks = new Map<string, Handler>();
  const cleanupEvents: string[] = [];
  let listener: (state: SettingsState) => void = () => {};
  const context = {
    registerSettings(definition: unknown) {
      assert.equal(definition, teamSettings);
      return {
        read: readSettings,
        subscribe(callback: typeof listener) {
          listener = callback;
          return async () => { cleanupEvents.push("settings"); };
        },
      };
    },
    addHook(name: string, handler: Handler) {
      assert.ok(!hooks.has(name));
      hooks.set(name, handler);
      return () => { cleanupEvents.push(name); hooks.delete(name); };
    },
    handle(contract: { name: string }, handler: Handler) {
      assert.ok(!handlers.has(contract.name));
      handlers.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;
  return { context, handlers, hooks, cleanupEvents, updateSettings: (state: SettingsState) => listener(state) };
}

const cwd = "/tmp/team-project";
const snapshotDate = "2026-11-23T01:02:03.000Z";
const snapshot: PaseoProviderSnapshotResult = {
  requestId: "snapshot", generatedAt: snapshotDate,
  entries: [
    {
      provider: "codex", enabled: true, status: "ready", label: "Codex", defaultModeId: "full-access",
      modes: [{ id: "full-access", label: "Full Access", description: "Unattended mode", icon: "key" }],
      models: [
        { provider: "codex", id: "other", label: "Other" },
        { provider: "codex", id: "auto/gpt-6.2-sol", label: "GPT-6.2 Sol", isDefault: true, defaultThinkingOptionId: "xhigh",
          thinkingOptions: [{ id: "xhigh", label: "Extra High", isDefault: true }] },
        { provider: "codex", id: "hidden-model", label: "Hidden", isSelectable: false },
      ],
    },
    { provider: "broken", enabled: true, status: "ready", models: [{ provider: "broken", id: "model", label: "Model" }] },
    { provider: "disabled", enabled: false, status: "ready", models: [{ provider: "disabled", id: "model", label: "Model" }] },
    { provider: "missing", enabled: true, status: "unavailable", error: "Not installed" },
  ],
};
const controls = [
  { type: "toggle", key: "plan_mode", label: "Plan", defaultValue: false },
  { type: "select", key: "service_tier", label: "Speed", desktopTrigger: "label", defaultValue: "default",
    choices: [{ value: "default", label: "Normal" }, { value: "priority", label: "Fast" }] },
];

const hookNames = [
  "agent.create.before", "agent.open.before", "agent.create.after", "agent.turn.before", "agent.turn.after",
  "agent.permission.before", "agent.permission.after", "agent.close.after", "agent.archive.after",
];

test("an early host context starts one permission scan when default settings become ready", async t => {
  let ready!: (state: SettingsState) => void;
  const initial = new Promise<SettingsState>(resolve => { ready = resolve; });
  const fixture = createServerFixture(() => initial);
  const scans = t.mock.method(SwarmStore.prototype, "listPermissionRoots", async () => []);
  const dispose = contribute(fixture.context);
  t.after(dispose);
  const context = { paseo: { hosts: { list: async () => ({ self: { serverId: "local" } }) } } as unknown as PaseoApi };
  const hook = fixture.hooks.get("agent.create.after")!;
  await hook({ agent: { id: "ordinary", background: true } }, context);
  assert.equal(scans.mock.callCount(), 0);
  ready({ status: "ready", revision: "1", values: parseTeamSettings({}) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans.mock.callCount(), 1);
  await hook({ agent: { id: "ordinary", background: true } }, context);
  assert.equal(scans.mock.callCount(), 1);
});

async function drainingPermissionEntry(t: TestContext, readSettings: () => Promise<SettingsState>, parentAgentId = "root") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "permission-ready-"));
  const store = new SwarmStore({ paseoHome: directory });
  const fixture = createServerFixture(readSettings);
  let dispose: ReturnType<typeof contribute> | undefined;
  t.after(async () => {
    await dispose?.();
    await store.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const created = await store.getOrCreateRun("local", "root", "config");
  assert.ok(created.ok);
  const { board, updatedAtMs } = created.state;
  assert.ok((await store.saveState(created.state, { reservations: [{
    dispatchId: "dispatch", runId: board.runId, generation: board.generation, taskId: "api", roleId: "backend",
    rootCommanderId: "root", parentAgentId, depth: parentAgentId === "root" ? 1 : 2, isReuse: false, workspaceId: "ws",
    targetProvider: "codex", createdAtMs: updatedAtMs, updatedAtMs, expiresAtMs: updatedAtMs + 60_000,
    status: "bound", boundAgentId: "child", deliveryOwner: "doorbell",
  }] })).ok);
  assert.ok((await store.markDraining("local", "root")).ok);
  await store.dispose();
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = directory;
  try {
    dispose = contribute(fixture.context);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
  return fixture;
}

test("initially invalid settings returning to defaults trigger a cold draining approval without a second hook", async t => {
  const sends: string[] = [];
  const withdrawals: string[] = [];
  const pendingPermissions = [{ id: "waiting-during-invalid", kind: "tool" }];
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    agents: { ref: (id: string) => ({
      address: { serverId: "local" },
      refresh: async () => ({ agent: id === "root" ? { id, status: "idle" } : {
        id, parentAgentId: "root", pendingPermissions,
      } }),
      send: async (text: string) => sends.push(id + " " + text),
      queue: { withdraw: async () => {
        withdrawals.push(id);
        return { withdrawn: true };
      } },
    }) },
  } as unknown as PaseoApi;
  const observer = t.mock.method(SwarmRuntimeService.prototype, "observePaseo");
  const change = t.mock.method(SwarmRuntimeService.prototype, "onSettingsChanged");
  const scans = t.mock.method(SwarmStore.prototype, "listPermissionRoots");
  let resolve!: (state: SettingsState) => void;
  const initial = new Promise<SettingsState>(done => { resolve = done; });
  const fixture = await drainingPermissionEntry(t, () => initial);
  await fixture.hooks.get("agent.create.after")!({ agent: { id: "ordinary", background: true } }, { paseo });
  resolve({ status: "invalid", revision: "1", error: "invalid settings" });
  await new Promise(done => setImmediate(done));
  assert.equal(scans.mock.callCount(), 0);
  fixture.updateSettings({ status: "ready", revision: "2", values: parseTeamSettings({}) });
  const runtime = observer.mock.calls[0].this as SwarmRuntimeService;
  await runtime.flush();
  assert.equal(change.mock.callCount(), 0);
  assert.equal(scans.mock.callCount(), 1);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /^root .*waiting-during-invalid/);
  // Let the timer expire during another invalid interval and lose the resolution event.
  fixture.updateSettings({ status: "invalid", revision: "3", error: "invalid settings" });
  pendingPermissions.length = 0;
  t.mock.timers.tick(15_000);
  await runtime.flush();
  assert.deepEqual(withdrawals, []);
  fixture.updateSettings({ status: "ready", revision: "4", values: parseTeamSettings({}) });
  await runtime.flush();
  assert.deepEqual(withdrawals, ["root"]);
  assert.equal(scans.mock.callCount(), 1);
  assert.equal(change.mock.callCount(), 0);
});

test("permission hooks accept draining work with Swarm off and resolutions after plugin disable", async t => {
  const values = parseTeamSettings({ swarmMode: buildSwarmModeTogglePatch(undefined, true) });
  const f = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  const before = t.mock.method(SwarmRuntimeService.prototype, "onAgentPermissionRequested", async () => {});
  const after = t.mock.method(SwarmRuntimeService.prototype, "onAgentPermissionResolved", async () => {});
  const dispose = contribute(f.context);
  const context = { paseo: {} as PaseoApi };
  const request = { id: "permission" };
  const agent = { id: "child" };
  const resolution = { behavior: "deny" };
  const requested = f.hooks.get("agent.permission.before")!;
  const resolved = f.hooks.get("agent.permission.after")!;
  const emit = async (current: typeof agent) => {
    await requested({ agent: current, request }, context);
    await resolved({ agent: current, requestId: request.id, resolution }, context);
  };
  f.updateSettings({ status: "ready", revision: "2", values });
  await emit(Object.assign({ background: true }, agent));
  assert.equal(before.mock.callCount() + after.mock.callCount(), 0);
  await emit(agent);
  assert.deepEqual(before.mock.calls[0].arguments, [context.paseo, agent, request]);
  assert.deepEqual(after.mock.calls[0].arguments, [context.paseo, agent, request.id, resolution]);
  f.updateSettings({ status: "ready", revision: "3", values: parseTeamSettings({}) });
  await emit(agent);
  assert.equal(before.mock.callCount(), 2);
  f.updateSettings({ status: "ready", revision: "4", values: parseTeamSettings({ enabled: false }) });
  await emit(agent);
  await dispose();
  await emit(agent);
  assert.equal(before.mock.callCount(), 2);
  assert.equal(after.mock.callCount(), 3);
  assert.equal(f.hooks.size, 0);
});

test("entry registers all hooks and all RPCs, uses a racing settings update and cleans up", async (t) => {
  let resolveInitial!: (state: SettingsState) => void;
  const initial = new Promise<SettingsState>((resolve) => { resolveInitial = resolve; });
  const fixture = createServerFixture(() => initial);
  const dispose = contribute(fixture.context);
  t.after(async () => {
    if (fixture.cleanupEvents.length === 0) await dispose();
  });
  assert.deepEqual([...fixture.hooks.keys()], hookNames);
  assert.deepEqual([...fixture.handlers.keys()], [
    "team.desktop_qa_status", "team.desktop_qa_refresh", "team.provider_catalog", "team.provider_controls", "team.session_state", "team.set_session_mode", "team.workspace_state",
    "team.member_queues", "team.swarm_board_detail", "team.swarm_updates", "team.swarm_directory_updates", "team.swarm_events", "team.swarm_runtime_status",
    "team.swarm_runtime_status_updates", "team.swarm_changes", "team.swarm_brief_decide",
    "team.swarm_pool_mutate", "team.swarm_pool_decide", "team.swarm_pool_detail",
    "team.workspace_badges", "team.workspace_badges_snapshot", "team.project_teams_list", "team.project_team_preview",
    "team.project_team_export", "team.planning_prepare", "team.planning_validate",
    "team.preview_prompt", "team.roster_call_detail", clearSessionOverridesRpc.name,
    "team.set_session_title_management", "team.reload_idle_sessions", "team.archive_stale_subagents",
  ]);

  const defaults = parseTeamSettings({});
  const selected = { ...defaults.presets[0], id: "latest", commanderExtraInstructions: "验证最新配置。" };
  const values = parseTeamSettings({ ...defaults, presets: [selected], defaultPresetId: selected.id });
  fixture.updateSettings({ status: "ready", revision: "2", values });
  resolveInitial({ status: "ready", revision: "1", values: defaults });

  const providerCalls: unknown[] = [];
  const listingCalls: boolean[] = [];
  const childLabels = { [PARENT_AGENT_ID_LABEL]: "root", [LABEL_KEYS.role]: "FRONTEND", [LABEL_KEYS.preset]: "latest" };
  const agent = (id: string, fields: Partial<PaseoAgent> = {}) => ({
    id, provider: "codex", cwd, workspaceId: "workspace", title: id, status: "idle", labels: {},
    model: null, currentModeId: null, updatedAt: snapshotDate, ...fields,
  });
  const entries = [
    agent("root", { title: "[backend] top-level", metadata: { [METADATA_KEYS.teamEnabled]: false } }),
    agent("child", { labels: childLabels, metadata: { [METADATA_KEYS.roleId]: "backend" },
      currentModeId: "full-access", effectiveThinkingOptionId: "high" }),
    agent("helper", { background: true }),
    agent("other", { workspaceId: "other-workspace", metadata: { [METADATA_KEYS.teamEnabled]: false } }),
  ];
  const paseo = {
    providers: {
      refresh: async (input: unknown) => { providerCalls.push(["refresh", input]); },
      snapshot: async (input: unknown) => { providerCalls.push(["snapshot", input]); return snapshot; },
      listControls: async (input: PaseoProviderControlsInput) => {
        providerCalls.push(["listControls", input]);
        if (input.provider.startsWith("broken/")) throw new Error("Provider timed out");
        return { controls, options: { service_tier: "priority", extra: 3, nullable: null, nested: { ignored: true } }, error: null };
      },
    },
    workspaces: { ref: (id: string) => ({ refresh: async () => {
      assert.equal(id, "workspace");
      return { id, workspaceDirectory: cwd };
    } }) },
    agents: {
      list: async (options: { includeBackground: boolean }) => {
        listingCalls.push(options.includeBackground);
        return { entries: entries.map((item) => ({ agent: item })), pageInfo: { nextCursor: null } };
      },
      ref: (id: string) => ({ refresh: async () => ({ agent: entries.find((item) => item.id === id) }) }),
    },
  } as unknown as PaseoApi;
  const call = (name: string, input: unknown) => fixture.handlers.get(name)!(input, { paseo });
  assert.deepEqual(await call("team.desktop_qa_status", {}), { enabled: false });
  assert.partialDeepStrictEqual(await call("team.desktop_qa_refresh", { scope: "model_recheck" }),
    { enabled: false, message: "disabled", recheckState: "not_requested" });
  const open = {
    capabilities,
    agentId: "root", workspaceId: "workspace", provider: "codex", cwd, reason: "create", purpose: "interactive",
    title: null, background: false, labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {},
  };
  const openHook = fixture.hooks.get("agent.open.before")!;
  const openResult = await openHook({ request: open }, { paseo }) as { appendSystemPrompt: string[]; tools: AgentToolDefinition[] };
  assert.match(openResult.appendSystemPrompt[0], /验证最新配置/);
  assert.match(openResult.appendSystemPrompt[0], /待自动同步的已有子智能体[\s\S]*`child`.*目标 `codex\/auto\/gpt-6\.2-sol`/);
  assert.match(openResult.appendSystemPrompt[0], /`update_agent` 参数 `{"agentId":"child"/);
  assert.doesNotMatch(openResult.appendSystemPrompt[0], /"modeId"/);
  assert.deepEqual(openResult.tools.map(({ name }) => name), ["team_get_roster", "team_update_member_model"]);
  const childOpen = await openHook({ request: { ...open, agentId: "child", labels: childLabels } }, { paseo }) as typeof openResult;
  assert.deepEqual(childOpen.tools, []);
  assert.doesNotMatch(childOpen.appendSystemPrompt[0], /team_get_roster|team_update_member_model/);
  assert.deepEqual(listingCalls, [false, false]); // Drift and automatic cleanup both exclude background work.
  const createResult = await fixture.hooks.get("agent.create.before")!({ request: {
    ...createScope,
    config: { provider: "codex", cwd, title: "[backend] task" },
    metadata: { [METADATA_KEYS.roleId]: "backend" },
  } }, { paseo });
  assert.equal((createResult as { metadata: Record<string, unknown> }).metadata[METADATA_KEYS.presetId], "latest");

  const catalog = getProviderCatalogRpc.output.parse(await call(getProviderCatalogRpc.name, { cwd, refresh: true }));
  assert.deepEqual(await call(getProviderCatalogRpc.name, { cwd: `${cwd}//` }), catalog);
  assert.deepEqual(providerCalls, [
    ["snapshot", { cwd }],
    ["listControls", { provider: "codex/auto/gpt-6.2-sol", modeId: "full-access", cwd }],
    ["listControls", { provider: "broken/model", modeId: undefined, cwd }],
    ["refresh", { cwd }], ["snapshot", { cwd }],
    ["listControls", { provider: "codex/auto/gpt-6.2-sol", modeId: "full-access", cwd }],
    ["listControls", { provider: "broken/model", modeId: undefined, cwd }],
  ]);
  assert.equal(catalog.homeDir, homedir());
  assert.equal(catalog.fetchedAt, snapshotDate);
  assert.equal(catalog.providers[0].models[1].thinkingOptions[0].id, "xhigh");
  assert.deepEqual(catalog.providers[0].models[0].thinkingOptions, []);
  assert.equal(catalog.providers[0].models[2].isSelectable, false);
  assert.deepEqual(catalog.providers[0].modes, [{ id: "full-access", label: "Full Access", description: "Unattended mode" }]);
  assert.deepEqual(catalog.providers[0].controls, controls);
  assert.equal(catalog.providers[1].error, "Provider timed out");
  assert.deepEqual(catalog.providers[1].controls, []);
  assert.equal(catalog.providers[2].enabled, false);
  assert.equal(catalog.providers[3].error, "Not installed");

  const detail = getProviderControlsRpc.output.parse(await call(getProviderControlsRpc.name, { provider: "codex", model: "auto/gpt-6.2-sol", modeId: "full-access", cwd }));
  assert.deepEqual(detail, { provider: "codex", controls, defaults: { service_tier: "priority", plan_mode: false, extra: 3, nullable: null }, error: null });
  assert.deepEqual(getProviderControlsRpc.output.parse(await call(getProviderControlsRpc.name, { provider: "codex" })), detail);
  assert.deepEqual(providerCalls.at(-1), ["listControls", { provider: "codex/auto/gpt-6.2-sol", modeId: undefined, cwd: homedir() }]);
  const detailError = getProviderControlsRpc.output.parse(await call(getProviderControlsRpc.name, { provider: "broken", model: "model", cwd }));
  assert.deepEqual(detailError, { provider: "broken", controls: [], defaults: {}, error: "Provider timed out" });

  const state = getWorkspaceTeamStateRpc.output.parse(await call(getWorkspaceTeamStateRpc.name, { workspaceId: "workspace", agentId: "root" }));
  assert.equal(state.cwd, cwd);
  assert.equal(state.effectiveEnabled, false);
  assert.equal(state.decisionSource, "agent-metadata");
  assert.equal(state.activePresetId, "latest");
  assert.deepEqual(state.agents.map(({ agentId, isCommander, roleId, presetId, background }) => [agentId, isCommander, roleId, presetId, background]), [
    ["root", true, null, null, false], ["child", false, "frontend", "latest", false], ["helper", false, null, null, true],
  ]);
  assert.equal(state.agents[1].parentAgentId, "root");
  assert.equal(state.agents[1].thinkingOptionId, "high");
  assert.equal(state.agents[1].syncStatus, undefined);
  const overrides = { frontend: { provider: "codex", model: "other" } };
  const metadata = { [METADATA_KEYS.memberOverrides]: overrides };
  entries[0] = { ...entries[0], metadata };
  const resumed = await openHook({ request: { ...open, reason: "resume", metadata } }, { paseo }) as typeof openResult;
  assert.match(resumed.appendSystemPrompt[0], /当前会话模型覆盖已生效[\s\S]*"provider":"codex\/other"/);
  const updated = getWorkspaceTeamStateRpc.output.parse(await call(getWorkspaceTeamStateRpc.name, { workspaceId: "workspace", agentId: "root" }));
  assert.deepEqual(updated.sessionMemberOverrides, overrides);
  assert.deepEqual(updated.activePreset.members.find(({ roleId }) => roleId === "frontend")?.model, "other");
  assert.deepEqual(updated.resolvedMembers.filter(({ overriddenInSession }) => overriddenInSession).map(({ roleId }) => roleId), ["frontend"]);
  assert.equal(updated.agents[1].syncStatus, "update-in-place");
  assert.equal(updated.agents[1].targetProviderModel, "codex/other");
  assert.match(updated.agents[1].syncReason ?? "", /model/);
  const other = getWorkspaceTeamStateRpc.output.parse(await call(getWorkspaceTeamStateRpc.name, { workspaceId: "workspace", agentId: "other" }));
  assert.equal(other.decisionSource, "global-default");
  assert.deepEqual(other.sessionMemberOverrides, {});
  assert.ok(other.agents.every(({ agentId }) => agentId !== "other"));
  assert.equal(other.agents[1].targetProviderModel, "codex/other");

  const preview = previewCommanderPromptRpc.output.parse(await call(previewCommanderPromptRpc.name, { roleId: " BACKEND " }));
  assert.equal(preview.presetId, "latest");
  assert.match(preview.commanderPrompt, /验证最新配置/);
  assert.match(preview.rolePrompt ?? "", /后端开发/);
  assert.ok(preview.resolvedMembers.every(({ overriddenInSession }) => overriddenInSession === false));
  const draft = { ...selected, id: "draft", commanderNoDirectEdit: false };
  const draftPreview = previewCommanderPromptRpc.output.parse(await call(previewCommanderPromptRpc.name, { preset: draft, presetId: "latest", roleId: "unknown" }));
  assert.equal(draftPreview.presetId, "draft");
  assert.equal(draftPreview.rolePrompt, null);
  assert.match(draftPreview.commanderPrompt, /可自行处理小型修改/);

  const rosterTool = resumed.tools.find(({ name }) => name === "team_get_roster");
  assert.ok(rosterTool);
  const rosterQuery = { agentId: open.agentId, callId: "roster-call", timestamp: new Date().toISOString() };
  const rosterResult = await rosterTool.execute({}, {
    notifications,
    agent: {
      id: open.agentId, workspaceId: open.workspaceId, parentAgentId: null, provider: open.provider,
      cwd: open.cwd, title: open.title, background: open.background, metadata,
    },
    paseo,
    signal: new AbortController().signal,
  });
  const recorded = getRosterCallDetailRpc.output.parse(await call(getRosterCallDetailRpc.name, rosterQuery));
  assert.equal(recorded.found, true);
  assert.equal(recorded.source, "recorded");
  assert.equal(recorded.snapshot?.enabled, true);
  assert.equal(recorded.snapshot?.markdownText, rosterResult.text);
  assert.equal(recorded.snapshot?.members.find(({ roleId }) => roleId === "frontend")?.model, "other");

  await dispose();
  assert.deepEqual(fixture.cleanupEvents.sort(), [...hookNames, "settings"].sort());
  assert.equal(fixture.hooks.size, 0);
  entries[0] = { ...entries[0], metadata: { [METADATA_KEYS.teamEnabled]: false } };
  const fallback = getRosterCallDetailRpc.output.parse(await call(getRosterCallDetailRpc.name, rosterQuery));
  assert.equal(fallback.found, true);
  assert.equal(fallback.source, "live-fallback");
  assert.equal(fallback.snapshot?.enabled, false);
});

test("cache keeps the last valid values across read failures, invalid updates and disposal", async () => {
  const fixture = createServerFixture(async () => { throw new Error("read failed"); });
  const cache = createSettingsCache(fixture.context);
  assert.equal(cache.getStatus(), "loading");
  assert.equal(cache.isReady(), false);
  await cache.waitReady();
  assert.equal(cache.getStatus(), "invalid");
  assert.equal(cache.isReady(), false);
  assert.equal(cache.getSettings().enabled, true);
  fixture.updateSettings({ status: "ready", revision: "1", values: parseTeamSettings({ enabled: false }) });
  assert.equal(cache.getStatus(), "ready");
  fixture.updateSettings({ status: "invalid", revision: "2", error: "invalid settings" });
  assert.equal(cache.getStatus(), "invalid");
  assert.equal(cache.isReady(), true);
  assert.equal(cache.getSettings().enabled, false);
  await cache.dispose();
  await cache.dispose();
  fixture.updateSettings({ status: "ready", revision: "3", values: parseTeamSettings({}) });
  assert.equal(cache.getSettings().enabled, false);
  assert.deepEqual(fixture.cleanupEvents, ["settings"]);
});

test("a subscription's early invalid event does not discard a valid initial read", async (t) => {
  let resolveRead!: (state: SettingsState) => void;
  const fixture = createServerFixture(() => new Promise((resolve) => { resolveRead = resolve; }));
  const cache = createSettingsCache(fixture.context);
  t.after(cache.dispose);
  await Promise.resolve();
  fixture.updateSettings({ status: "invalid", revision: "2", error: "temporarily invalid" });
  assert.equal(cache.getStatus(), "invalid");
  assert.equal(cache.isReady(), false);
  const values = parseTeamSettings({ enabled: false });
  resolveRead({ status: "ready", revision: "1", values });
  await cache.waitReady();
  assert.equal(cache.getStatus(), "invalid");
  assert.equal(cache.isReady(), true);
  assert.deepEqual(cache.getSettings(), values);
});

const createRequest: PluginHookRequests["agent.create.before"] = {
  ...createScope,
  config: { provider: "codex", cwd },
  metadata: { [METADATA_KEYS.roleId]: "backend" },
};
const interactiveOpen: PluginHookRequests["agent.open.before"] = {
  capabilities,
  agentId: "commander", workspaceId: "workspace", provider: "codex", cwd, reason: "resume", purpose: "interactive",
  title: null, background: false, labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {},
};

test("only local foreground opens signal permissions synchronously while settings are loading", async t => {
  let ready!: (state: SettingsState) => void;
  const initial = new Promise<SettingsState>(resolve => { ready = resolve; });
  const fixture = createServerFixture(() => initial);
  const observe = t.mock.method(SwarmRuntimeService.prototype, "observePaseo");
  const scans = t.mock.method(SwarmStore.prototype, "listPermissionRoots", async () => []);
  const dispose = contribute(fixture.context);
  const read = t.mock.fn(async () => null);
  const paseo = {
    hosts: { list: read },
    agents: { ref: (id: string) => ({ address: { serverId: id === "unknown" ? "" : "local" }, refresh: read }) },
  } as unknown as PaseoApi;
  await fixture.hooks.get("agent.create.after")!({ agent: { id: "ordinary", background: true } }, { paseo });
  const runtime = observe.mock.calls[0].this as SwarmRuntimeService;
  const permissions = runtime["permissions"];
  const opened = t.mock.method(permissions, "rootOpened");
  const lifecycle = t.mock.method(runtime, "onAgentLifecycleOpened");
  const open = fixture.hooks.get("agent.open.before")!;
  const requests = [
    { agentId: "background", background: true },
    { agentId: "history", purpose: "history" },
    { agentId: "created", reason: "create", background: true },
    { agentId: "created", reason: "create", purpose: "history" },
    { agentId: "unknown" },
    { agentId: "remote-label", labels: { "paseo.parent-server-id": "other" } },
    { agentId: "remote-metadata", metadata: { "paseo.parent-server-id": "other" } },
    { agentId: "conflict", labels: { "paseo.parent-server-id": "local" }, metadata: { parentServerId: "other" } },
    { agentId: "root", metadata: { parentServerId: "local" } },
  ];
  const key = JSON.stringify(["local", "created"]);
  const check = { invalidated: false };
  permissions["closedRoots"].set(key, {});
  permissions["activeRootChecks"].set(key, new Set([check]));
  const opening = requests.map(fields => open({ request: { ...interactiveOpen, ...fields } }, { paseo }));
  const create = { ...interactiveOpen, reason: "create", agentId: "created" };
  try {
    assert.deepEqual(opened.mock.calls.map(call => call.arguments), [["local", "root"]]);
    assert.equal(check.invalidated, false);
    assert.equal(permissions["closedRoots"].has(key), true);
    const observePaseo = runtime.observePaseo.bind(runtime);
    let invalidatedAtObservation = false;
    t.mock.method(runtime, "observePaseo", (host: PaseoApi) => {
      invalidatedAtObservation = check.invalidated;
      observePaseo(host);
    });
    opening.push(open({ request: create }, { paseo }));
    assert.deepEqual(opened.mock.calls.map(call => call.arguments), [["local", "root"], ["local", "created"]]);
    assert.equal(invalidatedAtObservation, true);
    assert.equal(permissions["closedRoots"].has(key), false);
    assert.equal(scans.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
  } finally {
    ready({ status: "ready", revision: "1", values: parseTeamSettings({ enabled: false }) });
    await Promise.all(opening);
    await dispose();
  }
  assert.equal(opened.mock.callCount(), 2);
  const calls = lifecycle.mock.callCount();
  await open({ request: create }, { paseo });
  assert.equal(lifecycle.mock.callCount(), calls);
});

for (const disabled of [true, false]) {
  test("the registered open hook resumes standby after host publication, team disabled during open=" + disabled, async t => {
    const observe = t.mock.method(SwarmRuntimeService.prototype, "observePaseo");
    const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
    const opened = t.mock.method(SwarmRuntimeService.prototype, "onAgentOpened");
    const settingsChanged = t.mock.method(SwarmRuntimeService.prototype, "onSettingsChanged");
    const values = parseTeamSettings({ autoArchiveStaleSubagents: false });
    const recipient = disabled ? "root" : "lead";
    const fixture = await drainingPermissionEntry(t, async () => ({ status: "ready", revision: "1", values }), recipient);
    const root = { ...commanderSnapshot("root", cwd, "ws"), status: "idle" };
    const lead = { ...commanderSnapshot("lead", cwd, "ws"), parentAgentId: root.id };
    const child = { ...commanderSnapshot("child", cwd, "ws"), parentAgentId: recipient,
      pendingPermissions: [{ id: "still-pending", kind: "tool" }] };
    const agents = [root, lead, child];
    const sends: { id: string; messageId: string }[] = [];
    const withdrawals: typeof sends = [];
    const rootReads: string[] = [];
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "local" } }) },
      providers: { snapshot: async () => snapshot, listControls: async () => ({ controls }) },
      agents: {
        list: async () => ({ entries: agents.map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({
          address: { serverId: "local", agentId: id },
          async refresh() {
            if (id === root.id) rootReads.push(root.status);
            return { agent: agents.find(agent => agent.id === id) };
          },
          async send(_text: string, { messageId }: { messageId: string }) {
            sends.push({ id, messageId });
          },
          queue: {
            list: async () => ({ items: [] }),
            async withdraw(messageId: string) {
              withdrawals.push({ id, messageId });
              return { withdrawn: true };
            },
          },
        }),
      },
    } as unknown as PaseoApi;
    const hook = (name: string, input: object) => fixture.hooks.get(name)!(input, { paseo });
    await hook("agent.create.after", { agent: { id: "ordinary", background: true } });
    await new Promise(resolve => setImmediate(resolve));
    const runtime = observe.mock.calls[0].this as SwarmRuntimeService;
    const permissions = runtime["permissions"];
    const deliveries = () => runtime["store"].getState("local", root.id)!.permissionDeliveries;
    const toggle = async (enabled: boolean) => {
      fixture.updateSettings({ status: "ready", revision: enabled ? "3" : "2", values: { ...values, enabled } });
      await settingsChanged.mock.calls.at(-1)!.result;
      await runtime.flush();
    };
    await runtime.flush();
    assert.equal(sends.length, 1);
    const first = sends[0];
    assert.equal(first.id, recipient);
    assert.match(first.messageId, /^[0-9a-f-]{36}$/);
    const settled = deliveries();
    assert.equal(settled?.[0].status, "settled");
    root.status = "closed";
    await hook("agent.close.after", { agent: root });
    await ended.mock.calls.at(-1)!.result;
    await runtime.flush();
    assert.deepEqual(withdrawals, [first]);
    assert.equal(deliveries()?.[0].status, "standby");
    if (disabled) await toggle(false);
    assert.equal(permissions["closedRoots"].size, 1);
    const opening = hook("agent.open.before", { request: { ...interactiveOpen, agentId: root.id, workspaceId: "ws" } });
    assert.equal(permissions["closedRoots"].size, 0); // Synchronous, even before the settings await.
    await opening;
    if (disabled) {
      assert.equal(opened.mock.callCount(), 0);
    } else {
      await opened.mock.calls.at(-1)!.result;
      await runtime.flush();
      rootReads.length = 0;
      t.mock.timers.tick(15_000);
      await runtime.flush();
      assert.deepEqual(rootReads, ["closed"]);
      assert.equal(permissions["closedRoots"].size, 1);
    }
    assert.equal(deliveries()?.[0].status, "standby");
    assert.deepEqual(sends, [first]);
    rootReads.length = 0;
    root.status = "idle";
    if (disabled) await toggle(true);
    else {
      t.mock.timers.tick(15_000);
      await runtime.flush();
    }
    assert.equal(rootReads[0], "idle");
    assert.equal(permissions["closedRoots"].size, 0);
    assert.equal(permissions["activeRootChecks"].size, 0);
    assert.deepEqual(deliveries(), settled);
    assert.deepEqual(sends, [first, first]);
    assert.deepEqual(withdrawals, [first]);
  });
}

test("both waiting hooks skip invalid initial settings and recover on a valid subscription update", async (t) => {
  for (const read of [
    async () => ({ status: "invalid", revision: "1", error: "Invalid settings" } as const),
    async () => { throw new Error("Settings unavailable"); },
  ]) {
    const fixture = createServerFixture(read);
    t.after(contribute(fixture.context));
    let catalogCalls = 0;
    const paseo = {
      providers: { snapshot: async () => { catalogCalls++; return { generatedAt: snapshotDate, entries: [] }; } },
      agents: { list: async () => ({ entries: [], pageInfo: { nextCursor: null } }) },
    } as unknown as PaseoApi;
    const create = () => fixture.hooks.get("agent.create.before")!({ request: createRequest }, { paseo });
    const open = () => fixture.hooks.get("agent.open.before")!({ request: interactiveOpen }, { paseo });
    assert.equal(await create(), undefined);
    assert.equal(await open(), undefined);
    const clear = fixture.handlers.get(clearSessionOverridesRpc.name)!;
    assert.equal(clearSessionOverridesRpc.output.parse(await clear({ agentId: "commander", clearAll: true }, { paseo })).ok, false);
    assert.equal(catalogCalls, 0);
    fixture.updateSettings({ status: "ready", revision: "2", values: parseTeamSettings({}) });
    assert.ok(await open());
    assert.equal(catalogCalls, 1);
  }
});

test("0.22.1 create requests scope defaults before fetching the catalog", async (t) => {
  const fixture = createServerFixture(async () => ({
    status: "ready", revision: "1",
    values: parseTeamSettings({ workspaceOverrides: { off: { enabled: false }, on: { enabled: true } } }),
  }));
  t.after(contribute(fixture.context));
  const snapshots: string[] = [];
  const paseo = { providers: {
    snapshot: async ({ cwd }: { cwd: string }) => { snapshots.push(cwd); return snapshot; },
    listControls: async () => ({ controls }),
  } } as unknown as PaseoApi;
  const create = (request: unknown) => fixture.hooks.get("agent.create.before")!({ request }, { paseo });
  const open = (request: unknown) => fixture.hooks.get("agent.open.before")!({ request }, { paseo });
  const disabledRequest = { ...createRequest, workspaceId: "off" };
  assert.equal(await create(disabledRequest), undefined);
  assert.equal(await create({ ...createRequest, metadata: { [METADATA_KEYS.roleId]: "  " } }), undefined);
  assert.equal(await open({ ...interactiveOpen, workspaceId: "off" }), undefined);
  assert.deepEqual(snapshots, []);
  const otherWorkspace = { ...disabledRequest, workspaceId: "on", config: { ...createRequest.config, workspaceId: "off" } };
  assert.equal((await create(otherWorkspace) as typeof otherWorkspace).workspaceId, "on");
  assert.equal((await create(createRequest) as typeof createRequest).config.model, "auto/gpt-6.2-sol");
  assert.deepEqual(snapshots, [cwd]);
  fixture.updateSettings({ status: "ready", revision: "2", values: parseTeamSettings({ enforceMemberDefaultsOnCreate: false }) });
  assert.equal(await create({ ...createRequest, config: { ...createRequest.config, cwd: "/other" } }), undefined);
  fixture.updateSettings({ status: "ready", revision: "3", values: parseTeamSettings({ enabled: false }) });
  assert.equal(await create({ ...createRequest, config: { ...createRequest.config, cwd: "/other" } }), undefined);
  assert.equal(await open({ ...interactiveOpen, cwd: "/other" }), undefined);
  assert.deepEqual(snapshots, [cwd]);
});

test("children inherit parent enablement and preset through a bounded lookup without querying the model catalog", async (t) => {
  const defaults = parseTeamSettings({});
  const [preset] = defaults.presets;
  const alternate = { ...preset, id: "alternate", name: "Parent preset", members: preset.members.map((member) => ({
    ...member, rolePrompt: "Parent-specific role instructions",
  })) };
  const values = parseTeamSettings({ ...defaults, autoApplyToNewTopLevelAgents: false, presets: [preset, alternate] });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  t.after(contribute(fixture.context));
  const parentIds: string[] = [];
  const paseo = { agents: {
    ref: (id: string) => ({ refresh: async () => {
      parentIds.push(id);
      if (id === "rejected") throw new Error("parent unavailable");
      if (id === "stalled") return new Promise<never>(() => {});
      return { agent: {
        id, cwd, workspaceId: "parent-workspace", labels: {},
        metadata: { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: alternate.id },
      } };
    } }),
  } } as unknown as PaseoApi;
  const request = { ...interactiveOpen, agentId: "child", labels: {
    [PARENT_AGENT_ID_LABEL]: "parent", [LABEL_KEYS.role]: "backend",
  } };
  const open = (requested: typeof interactiveOpen) =>
    fixture.hooks.get("agent.open.before")!({ request: requested }, { paseo }) as Promise<typeof interactiveOpen | undefined>;
  assert.match((await open(request))?.appendSystemPrompt?.[0] ?? "", /Parent-specific role instructions/);
  const labeled = await open({ ...request, labels: { ...request.labels, [LABEL_KEYS.preset]: preset.id } });
  assert.match(labeled?.appendSystemPrompt?.[0] ?? "", /全栈开发团队/);
  assert.deepEqual(labeled?.tools, []);
  assert.equal(await open({ ...request, metadata: { [METADATA_KEYS.teamEnabled]: false } }), undefined);
  assert.ok(await open({ ...request, metadata: { [METADATA_KEYS.teamEnabled]: true } }));
  for (const id of ["rejected", "stalled"]) {
    assert.equal(await open({ ...request, labels: { ...request.labels, [PARENT_AGENT_ID_LABEL]: id } }), undefined);
  }
  assert.deepEqual(parentIds, ["parent", "parent", "parent", "rejected", "stalled"]);
});

test("cache subscriptions start after the first read and only report changed ready values", async () => {
  const initial = parseTeamSettings({});
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values: initial }));
  const cache = createSettingsCache(fixture.context);
  const changes: unknown[] = [];
  const listener = (next: typeof initial, prev: typeof initial) => changes.push([next, prev]);
  const unsubscribe = cache.subscribe(listener);
  await cache.waitReady();
  const changed = parseTeamSettings({ enabled: false });
  fixture.updateSettings({ status: "ready", revision: "2", values: parseTeamSettings({}) });
  fixture.updateSettings({ status: "invalid", revision: "3", error: "invalid settings" });
  fixture.updateSettings({ status: "ready", revision: "4", values: changed });
  assert.deepEqual(changes, [[changed, initial]]);
  unsubscribe();
  fixture.updateSettings({ status: "ready", revision: "5", values: initial });
  assert.equal(changes.length, 1);
  cache.subscribe(listener);
  await cache.dispose();
  fixture.updateSettings({ status: "ready", revision: "6", values: changed });
  assert.equal(changes.length, 1);
});

test("opening commanders discard a drift snapshot if scheduling settings change during the read", async (t) => {
  const initial = parseTeamSettings({});
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values: initial }));
  t.after(contribute(fixture.context));
  const changed = parseTeamSettings(initial);
  changed.presets[0].members[0] = { ...changed.presets[0].members[0], provider: "codex", model: "other" };
  const request = {
    capabilities,
    agentId: "root", workspaceId: "workspace", provider: "codex", cwd, reason: "resume", purpose: "interactive",
    title: null, background: false, labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {},
  };
  const child = {
    id: "child", workspaceId: "workspace", provider: "codex", cwd, model: "old",
    status: "idle", labels: { [PARENT_AGENT_ID_LABEL]: "root", [LABEL_KEYS.role]: "backend" },
  };
  let listStarted!: () => void;
  let releaseList!: () => void;
  const started = new Promise<void>((resolve) => { listStarted = resolve; });
  const release = new Promise<void>((resolve) => { releaseList = resolve; });
  const paseo = {
    providers: { snapshot: async () => snapshot, listControls: async () => ({ controls }) },
    agents: {
      list: async () => {
        listStarted();
        await release;
        return { entries: [{ agent: child }], pageInfo: { nextCursor: null } };
      },
      ref: () => assert.fail("the open hook only lists agents"),
    },
  } as unknown as PaseoApi;
  const open = fixture.hooks.get("agent.open.before")!;
  const pending = open({ request }, { paseo }) as Promise<{ appendSystemPrompt: string[] }>;
  await started;
  fixture.updateSettings({ status: "ready", revision: "2", values: changed });
  releaseList();
  const result = await pending;
  assert.match(result.appendSystemPrompt[0], /"provider":"codex\/other"/);
  assert.doesNotMatch(result.appendSystemPrompt[0], /### 待自动同步的已有子智能体/);
  assert.match(result.appendSystemPrompt[0], /`team_get_roster` 核对容量与同步计划/);
});

test("workspace state still resolves directory policy when either host lookup is unavailable", async (t) => {
  const values = parseTeamSettings({ excludedDirectories: ["/tmp"] });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  const dispose = contribute(fixture.context);
  t.after(dispose);
  const paseo = {
    workspaces: { ref: () => { throw new Error("workspace unavailable"); } },
    agents: {
      list: async () => { throw new Error("agent directory unavailable"); },
      ref: (id: string) => ({ refresh: async () => ({ agent: { id, workspaceId: "workspace", cwd, metadata: { [METADATA_KEYS.teamEnabled]: true } } }) }),
    },
  } as unknown as PaseoApi;
  const call = fixture.handlers.get(getWorkspaceTeamStateRpc.name)!;
  const fromCwd = getWorkspaceTeamStateRpc.output.parse(await call({ workspaceId: "workspace", cwd }, { paseo }));
  assert.equal(fromCwd.excludedByDirectory, "/tmp");
  assert.equal(fromCwd.effectiveEnabled, false);
  assert.deepEqual(fromCwd.agents, []);
  const fromAgent = getWorkspaceTeamStateRpc.output.parse(await call({ workspaceId: "workspace", agentId: "root" }, { paseo }));
  assert.equal(fromAgent.cwd, cwd);
  assert.equal(fromAgent.effectiveEnabled, true);
  assert.equal(fromAgent.decisionSource, "agent-metadata");
});

test("only effective provider selection, authorization or fallback changes reset model circuits", async t => {
  const values = parseTeamSettings({ enableFreefallMcp: true });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  const clear = t.mock.method(FreefallModelHealthService.prototype, "clear");
  t.mock.method(DesktopQaCoordinator.prototype, "getManagementStatus", async () => ({ enabled: false }));
  const dispose = contribute(fixture.context);
  t.after(dispose);
  await new Promise(resolve => setImmediate(resolve));
  await fixture.handlers.get("team.desktop_qa_status")!({}, { paseo: {} as PaseoApi });
  let revision = 1;
  let current = values;
  function update(patch: Parameters<typeof applyDesktopQaPatch>[1]) {
    current = applyDesktopQaPatch(current, patch);
    fixture.updateSettings({ status: "ready", revision: String(++revision), values: current });
  }
  update({ desktopQADeciderPolicy: { maxRetries: 0 } });
  update({ desktopQADeciderPolicy: { detectQuotaExhaustion: false, reportActualBackend: false } });
  update({ planner: "inherit", decider: "inherit" });
  assert.equal(clear.mock.callCount(), 0);
  update({ planner: "ollama:codex/gpt-6.1-terra" });
  update({ decider: "openai:gpt-6-luna" });
  update({ desktopQADeciderPolicy: { fallbackEnabled: true } });
  update({ desktopQADeciderPolicy: { fallbackProviders: ["gemini:gemini-decision-2"] } });
  update({ desktopQADeciderPolicy: { authorizedProviders: ["gemini:gemini-decision-2", "openai:gpt-6-luna"] } });
  update({ desktopQADeciderPolicy: { authorizedProviders: ["openai:gpt-6-luna", "gemini:gemini-decision-2"] } });
  assert.equal(clear.mock.callCount(), 5);
});

test("one host contribution coordinates QA across workspaces, turn end, close, archive, switch-off and unload", async (t) => {
  const values = parseTeamSettings({ enableFreefallMcp: true });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  const dispose = contribute(fixture.context);
  t.after(async () => { if (fixture.hooks.size) await dispose(); });
  const agents = ["A", "B", "C"].map((id) => ({
    id, workspaceId: "ws-" + id, provider: "codex", cwd, title: id, background: false, metadata: {},
    parentAgentId: "parent-" + id, labels: { [PARENT_AGENT_ID_LABEL]: "parent-" + id, [LABEL_KEYS.role]: "qa" },
  }));
  const [a, b, c] = agents;
  const paseo = { agents: { ref: (id: string) => ({ refresh: async () => ({
    agent: id.startsWith("parent-") ? commanderSnapshot(id) : { ...agents.find((agent) => agent.id === id), status: "running" },
  }) }) } } as unknown as PaseoApi;
  const hook = (name: string, payload: object) => fixture.hooks.get(name)!(payload, { paseo });
  const open = async (agent: typeof a) => {
    const result = await hook("agent.open.before", { request: {
      capabilities,
      ...agent, agentId: agent.id, reason: "create", purpose: "interactive", tools: [], env: {}, mcpServers: {},
    } }) as { tools: AgentToolDefinition[] };
    return result.tools;
  };
  const [desktop] = await open(a);
  assert.equal(desktop.name, "team_desktop_qa_lock");
  const call = async (agent: typeof a, input: object = { action: "status" }) => {
    const result = await desktop.execute(input, { notifications, agent, paseo, signal: new AbortController().signal });
    return result.structuredContent as { status: string; reason?: string; turnId: string };
  };
  const acquire = { action: "acquire", scenarioId: "test" };
  for (const agent of agents) await hook("agent.turn.before", { agent, turnId: "turn-" + agent.id });
  assert.equal((await call(a, acquire)).turnId, "turn-A");
  assert.equal((await call(b, acquire)).status, "queued");
  assert.equal((await call(c, acquire)).status, "queued");
  await hook("agent.turn.after", { agent: a, turnId: "old" });
  assert.equal((await call(a)).status, "held");
  await hook("agent.turn.after", { agent: a, turnId: "turn-A" });
  assert.equal((await call(b)).status, "held");
  await hook("agent.close.after", { agent: b });
  assert.equal((await call(c)).status, "held");
  await hook("agent.archive.after", { agent: c });
  assert.equal((await call(c)).status, "idle");
  for (const agent of agents) assert.equal((await call(agent, acquire)).reason, "missing-turn-id");
  await hook("agent.turn.before", { agent: a, turnId: "new-A" });
  assert.equal((await call(a, acquire)).status, "held");
  fixture.updateSettings({ status: "invalid", revision: "1-bad", error: "invalid" });
  assert.equal((await call(a, acquire)).reason, "desktop-qa-disabled");
  assert.deepEqual(await open(a), []);
  fixture.updateSettings({ status: "ready", revision: "1-good", values });
  assert.equal((await call(a)).status, "idle");
  assert.equal((await call(a, acquire)).status, "held");
  fixture.updateSettings({ status: "ready", revision: "2", values: applyDesktopQaPatch(values, { enabled: false }) });
  assert.deepEqual(await open(a), []);
  assert.equal((await call(a)).reason, "desktop-qa-disabled");
  fixture.updateSettings({ status: "ready", revision: "3", values });
  assert.equal((await call(a)).status, "idle");
  await hook("agent.turn.before", { agent: b, turnId: "new-B" });
  assert.equal((await call(b, acquire)).status, "held");
  assert.equal((await call(a, acquire)).status, "queued");
  await dispose();
  assert.equal(fixture.hooks.size, 0);
  assert.equal((await call(c, acquire)).reason, "disposed");
});

async function waitForCleanup(ready: () => boolean, timeoutMessage: () => string) {
  const deadline = performance.now() + 10_000;
  while (!ready()) {
    if (performance.now() >= deadline) assert.fail(timeoutMessage());
    await flush();
  }
}

test("automatic cleanup is nonblocking, per commander, deduplicated during work and for 30s after completion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const values = parseTeamSettings({});
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  const dispose = contribute(fixture.context);
  t.after(async () => { if (fixture.hooks.size) await dispose(); });
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  const scans: string[] = [];
  const archived: string[] = [];
  const child = (parent: string) => ({
    id: parent + "-old", status: "closed", updatedAt: snapshotDate, labels: { [PARENT_AGENT_ID_LABEL]: parent },
  });
  const paseo = {
    providers: { snapshot: async () => ({ generatedAt: snapshotDate, entries: [] }) },
    agents: {
      list: async ({ filter }: { filter: { statuses: string[]; labels: Record<string, string> } }) => {
        if (!filter.labels || !filter.statuses.includes("closed")) return { entries: [], pageInfo: { nextCursor: null } };
        const parent = filter.labels[PARENT_AGENT_ID_LABEL];
        if (parent.endsWith("-old")) return { entries: [], pageInfo: { nextCursor: null } };
        scans.push(parent);
        if (parent === "commander") await blocked;
        if (parent === "failed") throw new Error("cleanup unavailable");
        return { entries: [{ agent: child(parent) }], pageInfo: { nextCursor: null } };
      },
      ref: (id: string) => ({
        address: { serverId: "local" },
        refresh: async () => ({ agent: id.startsWith("child-") ? { id, labels: { [PARENT_AGENT_ID_LABEL]: id.slice(6) } }
          : id.endsWith("-old") ? child(id.slice(0, -4)) : {
          id, status: id === "commander" && !archived.includes("commander-old") ? "closed" : "running",
          workspaceId: "workspace", cwd, labels: {}, metadata: { [METADATA_KEYS.teamEnabled]: id !== "disabled" },
        } }),
        archive: async () => { archived.push(id); },
      }),
    },
  } as unknown as PaseoApi;
  const open = (request: typeof interactiveOpen) => fixture.hooks.get("agent.open.before")!({ request }, { paseo });
  const turn = (parentAgentId: string | null, background = false) => fixture.hooks.get("agent.turn.after")!({
    agent: { id: "child-" + parentAgentId, parentAgentId, background }, turnId: "turn",
  }, { paseo });
  const waitArchived = async (count: number) => {
    await waitForCleanup(
      () => archived.length >= count,
      () => `Timed out waiting for ${count} archives, received ${archived.length}`,
    );
    await flush();
  };
  await open({ ...interactiveOpen, purpose: "history" });
  await open({ ...interactiveOpen, background: true });
  await open({ ...interactiveOpen, metadata: { [METADATA_KEYS.teamEnabled]: false } });
  await turn(null);
  await turn("background", true);
  await flush();
  assert.deepEqual(scans, []);
  assert.ok(await open(interactiveOpen));
  await flush();
  assert.deepEqual(scans, ["commander"]);
  t.mock.timers.tick(60_000);
  await turn("commander");
  await turn("another");
  await turn("failed");
  await turn("disabled");
  await waitArchived(1);
  assert.deepEqual(scans, ["commander", "another", "failed", "disabled"]);
  assert.deepEqual(archived, ["another-old"]);
  unblock();
  await waitArchived(2);
  assert.deepEqual(archived, ["another-old", "commander-old"]);
  t.mock.timers.tick(29_999);
  await turn("commander");
  await flush();
  assert.equal(scans.length, 4);
  t.mock.timers.tick(1);
  await turn("commander");
  await waitArchived(3);
  assert.equal(scans.length, 5);
  assert.equal(archived.length, 3);
  for (const patch of [{ autoArchiveStaleSubagents: false }, { enabled: false }]) {
    fixture.updateSettings({ status: "ready", revision: "off", values: parseTeamSettings(patch) });
    await open(interactiveOpen);
    await turn("off");
    await flush();
    assert.equal(scans.length, 5);
  }
});

test("disabling automatic cleanup or unloading while refresh is pending prevents further archives", async () => {
  for (const unload of [true, false]) {
    const values = parseTeamSettings({});
    const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
    const dispose = contribute(fixture.context);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const agent = { id: "old", labels: { [PARENT_AGENT_ID_LABEL]: "parent" }, status: "closed", updatedAt: snapshotDate };
    let refreshing = false;
    let archived = false;
    const paseo = { agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { nextCursor: null } }),
      ref: (id: string) => ({
        address: { serverId: "local" },
        refresh: async () => {
          if (id === "child") return { agent: { id, labels: { [PARENT_AGENT_ID_LABEL]: "parent" } } };
          if (id === "parent") return { agent: { id, status: "idle", cwd, labels: {} } };
          refreshing = true;
          await blocked;
          return { agent };
        },
        archive: async () => { archived = true; },
      }),
    } } as unknown as PaseoApi;
    await fixture.hooks.get("agent.turn.after")!({ agent: { id: "child", parentAgentId: "parent" } }, { paseo });
    await waitForCleanup(() => refreshing, () => "Timed out waiting for the stale agent refresh to start");
    assert.ok(refreshing);
    if (unload) await dispose();
    else fixture.updateSettings({ status: "ready", revision: "2", values: { ...values, autoArchiveStaleSubagents: false } });
    release();
    await flush();
    assert.equal(archived, false);
    if (!unload) await dispose();
  }
});

function setupSessionTitleEntry() {
  const values = parseTeamSettings({ autoArchiveStaleSubagents: false, workspaceOverrides: { off: { enabled: false } } });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  const { agentId, workspaceId, provider } = interactiveOpen;
  type Metadata = NonNullable<PaseoAgent["metadata"]>;
  const current = {
    id: agentId, workspaceId, provider, cwd, title: " 初始标题 " as string | null,
    labels: {}, metadata: { retained: true } as Metadata, background: false, parentAgentId: null as string | null,
    model: null, currentModeId: null, status: "idle", updatedAt: snapshotDate,
  };
  const agents = [current];
  const calls = { probes: [] as unknown[], patches: [] as Metadata[], reloads: 0, clears: 0, titles: [] as string[] };
  const handle = {
    address: { serverId: "srv_test" },
    refresh: async () => ({ agent: { ...current } }),
    async setMetadata(patch: Metadata) {
      calls.patches.push(patch);
      current.metadata = { ...current.metadata, ...patch };
      if (patch[METADATA_KEYS.managedTitle] === null) delete current.metadata[METADATA_KEYS.managedTitle];
    },
    reload: async () => { calls.reloads++; },
  };
  const writer: SessionTitleWriter = {
    async probe(id) {
      calls.probes.push(id);
      return id === "srv_test" ? { available: true } : { available: false, reason: "host-mismatch" };
    },
    async rename({ title }) {
      calls.titles.push(title);
      current.title = title;
      return { ok: true };
    },
    clearCache() { calls.clears++; },
  };
  const dispose = contribute(fixture.context, writer);
  const paseo = {
    agents: {
      ref: () => handle,
      list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { nextCursor: null } }),
    },
    providers: { snapshot: async () => ({ generatedAt: snapshotDate, entries: [] }) },
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: cwd }) }) },
  } as unknown as PaseoApi;
  const hook = (name: string, payload: object) => fixture.hooks.get(name)!(payload, { paseo });
  const open = (fields: object = {}) => hook("agent.open.before", { request: {
    ...interactiveOpen, metadata: current.metadata, title: current.title, ...fields,
  } }) as Promise<typeof interactiveOpen | undefined>;
  const toggle = async (enabled: boolean) => setSessionTitleManagementRpc.output.parse(
    await fixture.handlers.get(setSessionTitleManagementRpc.name)!({ agentId, enabled }, { paseo }));
  const state = async (fields: object = {}) => getWorkspaceTeamStateRpc.output.parse(
    await fixture.handlers.get(getWorkspaceTeamStateRpc.name)!({ workspaceId, ...fields }, { paseo }));
  return { fixture, calls, handle, writer, paseo, current, agents, open, toggle, state, hook, dispose };
}

test("agent.open.before resolves workspace creation from each host snapshot for Swarm only", async t => {
  const observer = t.mock.method(SwarmRuntimeService.prototype, "observePaseo");
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const agentId = f.current.id;
  const state = f.fixture.handlers.get(getSessionTeamStateRpc.name)!;
  for (const [overrides, workspaceManage] of [
    [{}, true],
    [{ disabledTools: ["create_workspace"] }, false],
    [{ tools: false }, false],
    [{ disabledTools: ["other_tool"] }, true],
    [{ workspaceManage: false }, false],
    [{ workspaceManage: true, disabledTools: ["create_workspace"] }, true],
  ] as const) {
    await f.open({ capabilities: { ...capabilities, ...overrides } });
    const runtime = observer.mock.calls[0].this as SwarmRuntimeService;
    const summary = (await state({ agentId }, { paseo: f.paseo }) as SessionTeamStateOutput).capabilities;
    assert.ok(summary);
    assert.equal(Object.hasOwn(summary, "workspaceManage"), false);
    assert.deepEqual(runtime["options"].getAgentCapabilities?.(agentId), { ...summary, workspaceManage });
  }
});

test("commander open recovers scoped Swarm after the title probe invalidates the drift catalog", async (t) => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    providers: ["codex"], concurrencyMode: "target", targetConcurrency: 128, durationHours: null,
  });
  const values = parseTeamSettings({ autoArchiveStaleSubagents: false, allowCommanderSessionRename: true, swarmMode });
  f.fixture.updateSettings({ status: "ready", revision: "2", values });
  const child = {
    ...f.current, id: "child", model: "old-model",
    labels: { [PARENT_AGENT_ID_LABEL]: f.current.id, [LABEL_KEYS.role]: "backend" },
  };
  Object.assign(f.paseo.agents, {
    list: async () => ({ entries: [{ agent: child }], pageInfo: { nextCursor: null } }),
  });
  let invalidate!: () => void;
  let snapshots = 0;
  Object.assign(f.paseo.providers, {
    subscribe(callback: () => void) { invalidate = callback; return () => {}; },
    snapshot: async () => { snapshots++; return snapshot; },
    listControls: async () => ({ controls }),
  });
  const baseline = await f.open();
  assert.match(baseline?.appendSystemPrompt?.[0] ?? "", /### 待自动同步的已有子智能体/);
  f.writer.probe = async () => {
    invalidate();
    return { available: true };
  };
  const opened = await f.open();
  const prompt = opened?.appendSystemPrompt?.[0] ?? "";
  assert.equal(snapshots, 2);
  assert.match(prompt, /Swarm 已开启（总上限 128，/);
  assert.match(prompt, /backend 并行 128/);
  assert.doesNotMatch(prompt, /暂未生效|### 待自动同步的已有子智能体/);
});

test("workspace state rechecks the scoped catalog after the title capability probe invalidates it", async (t) => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    providers: ["codex"], concurrencyMode: "target", targetConcurrency: 128, durationHours: null,
  });
  const values = parseTeamSettings({ autoArchiveStaleSubagents: false, allowCommanderSessionRename: true, swarmMode });
  f.fixture.updateSettings({ status: "ready", revision: "2", values });
  let invalidate!: () => void;
  let snapshots = 0;
  Object.assign(f.paseo.providers, {
    subscribe(callback: () => void) { invalidate = callback; return () => {}; },
    snapshot: async () => { snapshots++; return snapshot; },
    listControls: async () => ({ controls }),
  });
  f.writer.probe = async () => {
    await new Promise(resolve => setImmediate(resolve));
    invalidate();
    return { available: true };
  };
  const state = await f.state({ agentId: f.current.id });
  assert.equal(snapshots, 2);
  assert.partialDeepStrictEqual(state, {
    catalogFresh: true, catalogVersion: "1:2", swarmCapacity: { totalCap: 128 },
    resolvedMembers: [{ roleId: "backend", maxConcurrency: 128 }],
  });
});

for (const mode of ["off", "unscoped", "scoped"]) {
  test(`commander open waits past 2000ms for a 2100ms provider snapshot only with scoped Swarm (${mode})`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = setupSessionTitleEntry();
    t.after(f.dispose);
    const swarmMode = buildSwarmModeTogglePatch(undefined, mode !== "off", {
      durationHours: null, providers: mode === "scoped" ? ["codex"] : [],
      concurrencyMode: "target", targetConcurrency: 128,
    });
    const values = parseTeamSettings({ autoArchiveStaleSubagents: false, swarmMode });
    f.fixture.updateSettings({ status: "ready", revision: "2", values });
    let notify!: () => void;
    Object.assign(f.paseo.providers, {
      subscribe(callback: () => void) { notify = callback; return () => {}; },
    });
    const baseline = (await f.open())?.appendSystemPrompt?.[0];
    assert.ok(baseline && !baseline.includes("codex/auto/gpt-6.2-sol"));
    notify();
    Object.assign(f.paseo.providers, {
      snapshot: () => new Promise(resolve => setTimeout(() => resolve(snapshot), 2100)),
      listControls: async () => ({ controls }),
    });
    const settled = t.mock.fn();
    const pending = f.open().then(opened => { settled(); return opened?.appendSystemPrompt?.[0]; });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled.mock.callCount(), mode === "scoped" ? 0 : 1);
    t.mock.timers.tick(100);
    const prompt = await pending;
    if (mode === "scoped") {
      assert.match(prompt ?? "", /Swarm 已开启（总上限 128，/);
      assert.match(prompt ?? "", /codex\/auto\/gpt-6.2-sol/);
    } else assert.equal(prompt, baseline);
  });
}

test("Swarm off immediately uses the loading snapshot after warm invalidation and preserves the review governance prompt bytes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  let invalidate!: () => void;
  let reads = 0;
  const waitForReady = t.mock.fn(() => new Promise(resolve => setTimeout(() => resolve(snapshot), 2100)));
  Object.assign(f.paseo.providers, {
    subscribe(callback: () => void) { invalidate = callback; return () => {}; },
    snapshot: async () => ++reads === 1 ? snapshot : {
      ...snapshot, entries: [{ provider: "codex", enabled: true, status: "loading" }],
    },
    waitForReady,
    listControls: async () => ({ controls }),
  });
  const warm = (await f.open())?.appendSystemPrompt?.[0] ?? "";
  assert.match(warm, /codex\/auto\/gpt-6.2-sol/);
  assert.match(warm, /service_tier/);
  invalidate();
  const settled = t.mock.fn();
  const pending = f.open().then(opened => { settled(); return opened?.appendSystemPrompt?.[0] ?? ""; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(waitForReady.mock.callCount(), 0);
  assert.equal(settled.mock.callCount(), 1);
  const prompt = await pending;
  assert.doesNotMatch(prompt, /codex\/auto\/gpt-6.2-sol|service_tier/);
  // Captured with the review governance rule and the warm-to-loading snapshots above.
  assert.equal(createHash("sha256").update(prompt).digest("hex"), "47b8804984e665766ea75053d3f62556ea45f32cbda406f006f48a440bb7a123");
});

test("disabling Swarm during a blocked catalog recheck restores the original commander prompt bytes", async t => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const values = parseTeamSettings({ autoArchiveStaleSubagents: false, allowCommanderSessionRename: true });
  f.fixture.updateSettings({ status: "ready", revision: "2", values });
  let notify!: () => void;
  let reads = 0;
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  Object.assign(f.paseo.providers, {
    subscribe(callback: () => void) { notify = callback; return () => {}; },
    snapshot: async () => {
      if (++reads === 1) return snapshot;
      await blocked;
      return { ...snapshot, entries: [] };
    },
    listControls: async () => ({ controls }),
  });
  const baseline = (await f.open())?.appendSystemPrompt?.[0];
  assert.ok(baseline?.includes("codex/auto/gpt-6.2-sol"));
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], durationHours: null });
  f.fixture.updateSettings({ status: "ready", revision: "3", values: { ...values, swarmMode } });
  f.writer.probe = async () => { notify(); return { available: true }; };
  const pending = f.open();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  f.fixture.updateSettings({ status: "ready", revision: "4", values });
  resume();
  assert.equal((await pending)?.appendSystemPrompt?.[0], baseline);
});

for (const mode of ["off", "unscoped", "disabled during probe"]) {
  test(`commander open preserves the original prompt bytes across a title-probe invalidation with Swarm ${mode}`, async (t) => {
    const f = setupSessionTitleEntry();
    t.after(f.dispose);
    const values = parseTeamSettings({
      autoArchiveStaleSubagents: false, allowCommanderSessionRename: true,
      swarmMode: buildSwarmModeTogglePatch(undefined, mode === "unscoped", { durationHours: null }),
    });
    f.fixture.updateSettings({ status: "ready", revision: "2", values });
    let invalidate!: () => void;
    let reads = 0;
    Object.assign(f.paseo.providers, {
      subscribe(callback: () => void) { invalidate = callback; return () => {}; },
      snapshot: async () => ++reads === 1 ? snapshot : { ...snapshot, entries: [] },
      listControls: async () => ({ controls }),
    });
    const baseline = (await f.open())?.appendSystemPrompt?.[0];
    assert.ok(baseline?.includes("codex/auto/gpt-6.2-sol"));
    if (mode === "disabled during probe") {
      const swarmMode = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], durationHours: null });
      f.fixture.updateSettings({ status: "ready", revision: "3", values: { ...values, swarmMode } });
    }
    f.writer.probe = async () => {
      if (mode === "disabled during probe") f.fixture.updateSettings({ status: "ready", revision: "4", values });
      invalidate();
      return { available: true };
    };
    const prompt = (await f.open())?.appendSystemPrompt?.[0];
    assert.equal(reads, 1);
    assert.equal(prompt, baseline);
  });
}

test("entry exposes renaming only to an authorized interactive commander without changing its prompt", async (t) => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const baseline = await f.open();
  assert.deepEqual(baseline?.tools.map(({ name }) => name), ["team_get_roster", "team_update_member_model"]);
  assert.deepEqual(f.calls.probes, []);
  assert.equal((await f.toggle(true)).ok, true);
  const authorized = await f.open();
  assert.deepEqual(authorized?.tools.map(({ name }) => name), ["team_get_roster", "team_update_member_model", "team_rename_session"]);
  assert.deepEqual(authorized?.appendSystemPrompt, baseline?.appendSystemPrompt);
  const hasTool = async (overrides: object) =>
    !!(await f.open(overrides))?.tools.some(({ name }) => name === "team_rename_session");
  const metadata = f.current.metadata;
  for (const change of [
    { background: true }, { purpose: "history" }, { parentAgentId: "parent" },
    { labels: { [PARENT_AGENT_ID_LABEL]: "parent", [LABEL_KEYS.role]: "backend" } },
    { metadata: {} }, { agentId: "another" }, { title: "外部改名" },
    { metadata: { ...metadata, [METADATA_KEYS.teamEnabled]: false } },
    { workspaceId: "off", metadata: { ...metadata, [METADATA_KEYS.teamEnabled]: true } },
  ]) assert.equal(await hasTool(change), false);
  f.handle.address.serverId = "";
  assert.equal(await hasTool({}), false);
  assert.deepEqual(f.calls.probes, ["srv_test", "srv_test"]);
  f.handle.address.serverId = "srv_other";
  assert.equal(await hasTool({}), false);
  f.writer.probe = async () => { throw new Error("unavailable"); };
  assert.equal(await hasTool({}), false);
  f.paseo.agents.ref = () => { throw new Error("missing address"); };
  assert.equal(await hasTool({}), false);
});

test("workspace title summary tracks authorization, manual edits, renewed consent and revocation", async (t) => {
  const { dispose, current, calls, state, toggle, handle } = setupSessionTitleEntry();
  t.after(dispose);
  const { id: agentId } = current;
  const available = { capabilityAvailable: true, capabilityReason: null };
  assert.deepEqual((await state({ agentId })).sessionTitleManagement, {
    ...available, status: "disabled", managedTitle: null, currentTitle: "初始标题",
  });
  const enabled = await toggle(true);
  assert.deepEqual(enabled, {
    ok: true, capabilityAvailable: true, status: "active", managedTitle: "初始标题", currentTitle: "初始标题",
    reloaded: true, reloadRequired: false, error: null,
  });
  const activated = await state();
  assert.equal(activated.activeCommanderId, agentId);
  assert.deepEqual(activated.sessionTitleManagement, {
    ...available, status: "active", managedTitle: "初始标题", currentTitle: "初始标题",
  });
  assert.deepEqual(Object.keys(calls.patches[0]), [METADATA_KEYS.managedTitle]);
  assert.equal(current.metadata.retained, true);
  current.title = " 手动设置 ";
  assert.deepEqual((await state({ agentId })).sessionTitleManagement, {
    ...available, status: "paused_external", managedTitle: "初始标题", currentTitle: "手动设置",
  });
  assert.equal((await toggle(true)).managedTitle, "手动设置");
  handle.address.serverId = "srv_wrong";
  const unavailable = (await state()).sessionTitleManagement;
  assert.equal(unavailable?.capabilityAvailable, false);
  assert.equal(unavailable?.capabilityReason, "host-mismatch");
  const probes = calls.probes.length;
  const disabled = await toggle(false);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.status, "disabled");
  assert.equal(disabled.managedTitle, null);
  assert.equal(disabled.currentTitle, "手动设置");
  assert.equal(disabled.reloaded, true);
  assert.deepEqual(calls.patches.at(-1), { [METADATA_KEYS.managedTitle]: null });
  assert.equal(calls.probes.length, probes);
  assert.equal(calls.reloads, 3);
  assert.deepEqual(calls.titles, []);
});

test("workspace state only probes enabled teams with an unambiguous active commander", async (t) => {
  const { dispose, state, current, agents, calls, fixture } = setupSessionTitleEntry();
  t.after(dispose);
  agents.push({ ...current, id: "another" });
  assert.equal((await state()).sessionTitleManagement, undefined);
  agents.pop();
  current.labels = { [PARENT_AGENT_ID_LABEL]: "parent" };
  assert.equal((await state({ agentId: current.id })).sessionTitleManagement, undefined);
  current.labels = {};
  current.metadata[METADATA_KEYS.teamEnabled] = false;
  assert.equal((await state()).sessionTitleManagement?.capabilityReason, "team-disabled");
  current.metadata[METADATA_KEYS.teamEnabled] = true;
  fixture.updateSettings({ status: "ready", revision: "2", values: parseTeamSettings({
    workspaceOverrides: { workspace: { enabled: false } },
  }) });
  assert.equal((await state({ agentId: current.id })).sessionTitleManagement?.capabilityReason, "team-disabled");
  assert.deepEqual(calls.probes, []);
});

test("an unarchived closed commander reloads when title authorization is granted or revoked", async (t) => {
  const { dispose, current, toggle, calls } = setupSessionTitleEntry();
  t.after(dispose);
  current.status = "closed";
  const reloaded = { ok: true, reloaded: true, reloadRequired: false };
  assert.partialDeepStrictEqual(await toggle(true), { ...reloaded, status: "active" });
  assert.ok(current.metadata[METADATA_KEYS.managedTitle]);
  assert.equal(calls.reloads, 1);
  assert.partialDeepStrictEqual(await toggle(false), { ...reloaded, status: "disabled" });
  assert.equal(current.metadata[METADATA_KEYS.managedTitle], undefined);
  assert.equal(calls.reloads, 2);
});

test("authorization fails closed on invalid settings, unavailable sessions, host mismatch or metadata errors", async (t) => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  for (const fields of [
    { status: "closed", archivedAt: snapshotDate }, { archivedAt: snapshotDate }, { parentAgentId: "parent" },
    { labels: { [PARENT_AGENT_ID_LABEL]: "parent" } }, { background: true }, { id: "other" },
  ]) {
    const original = f.handle.refresh;
    f.handle.refresh = async () => ({ agent: { ...f.current, ...fields } });
    assert.equal((await f.toggle(true)).ok, false);
    f.handle.refresh = original;
  }
  f.handle.address.serverId = "";
  assert.equal((await f.toggle(true)).ok, false);
  assert.deepEqual(f.calls.probes, []);
  f.handle.address.serverId = "srv_wrong";
  const mismatch = await f.toggle(true);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error ?? "", /宿主/);
  f.handle.address.serverId = "srv_test";
  f.handle.setMetadata = async () => { throw new Error("private"); };
  const failure = await f.toggle(true);
  assert.equal(failure.ok, false);
  assert.doesNotMatch(failure.error ?? "", /private/);
  f.fixture.updateSettings({ status: "invalid", revision: "2", error: "broken" });
  assert.equal((await f.toggle(true)).ok, false);
  assert.equal((await f.state()).sessionTitleManagement?.capabilityReason, "settings-not-ready");
  assert.deepEqual(f.calls.probes, ["srv_wrong", "srv_test"]);
  assert.equal(f.calls.reloads, 0);
  assert.equal(f.calls.patches.length, 0);
});

test("metadata survives failed reload, running sessions and idle-to-running races require a later reload", async (t) => {
  const { dispose, current, toggle, handle, calls } = setupSessionTitleEntry();
  t.after(dispose);
  current.title = " ";
  handle.reload = async () => { calls.reloads++; throw new Error("busy"); };
  const first = await toggle(true);
  assert.deepEqual(first, {
    ok: true, status: "active", managedTitle: null, currentTitle: null, capabilityAvailable: true,
    reloaded: false, reloadRequired: true, error: null,
  });
  assert.ok(current.metadata[METADATA_KEYS.managedTitle]);
  const write = handle.setMetadata;
  handle.setMetadata = async (patch) => { current.status = "running"; await write(patch); };
  for (const enabled of [false, true]) {
    const outcome = await toggle(enabled);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.reloaded, false);
    assert.equal(outcome.reloadRequired, true);
  }
  assert.equal(calls.reloads, 1);
  assert.equal(calls.patches.length, 3);
});

test("entry enforces turn IDs and fallback tokens, clearing on turn end, close, archive and disposal", async (t) => {
  const f = setupSessionTitleEntry();
  t.after(async () => { if (f.fixture.hooks.size) await f.dispose(); });
  f.current.status = "running";
  assert.equal((await f.toggle(true)).ok, true);
  const tool = (await f.open())?.tools.find(({ name }) => name === "team_rename_session");
  assert.ok(tool);
  const context = { notifications, agent: { ...f.current }, paseo: f.paseo, signal: new AbortController().signal };
  const rename = async (title: string) => {
    const result = await tool.execute({ title }, context);
    return result.isError ? (result.structuredContent as { reason: string }).reason : "success";
  };
  const lifecycle = (name: string, turnId?: string) => f.hook(name, { agent: f.current, turnId });
  await lifecycle("agent.turn.before", "one");
  assert.equal(await rename("第一轮"), "success");
  await lifecycle("agent.turn.before", "one");
  await lifecycle("agent.turn.after", "older");
  assert.equal(await rename("同轮"), "turn-limit-reached");
  await lifecycle("agent.turn.before", "two");
  assert.equal(await rename("第二轮"), "success");
  await lifecycle("agent.turn.after", "two");
  assert.equal(await rename("无轮次标识"), "success");
  assert.equal(await rename("同一无标识轮次"), "turn-limit-reached");
  for (const event of ["agent.turn.after", "agent.close.after", "agent.archive.after"]) {
    await lifecycle(event);
    assert.equal(await rename(event), "success");
  }
  await f.dispose();
  assert.equal(await rename("已卸载"), "settings-not-ready");
  assert.equal(f.calls.titles.length, 6);
  assert.equal(f.calls.clears, 1);
});

test("nested commanders use their own title turns, restricted launch capabilities and scoped pending reloads", async t => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const { current, paseo, fixture } = f;
  const agentId = current.id;
  current.parentAgentId = "A";
  current.labels = { [PARENT_AGENT_ID_LABEL]: "A" };
  current.metadata[METADATA_KEYS.kind] = "commander";
  const state = async () => getSessionTeamStateRpc.output.parse(
    await fixture.handlers.get(getSessionTeamStateRpc.name)!({ agentId }, { paseo }));
  const open = (overrides = {}) => f.open({ labels: current.labels, capabilities: { ...capabilities, ...overrides } });
  assert.equal((await f.toggle(true)).ok, true);
  const promptOnly = await open({ tools: false });
  assert.match(promptOnly?.appendSystemPrompt?.[0] ?? "", /指挥 Commander/);
  assert.deepEqual(promptOnly?.tools, []);
  assert.partialDeepStrictEqual((await state()).capabilities, { limited: true, reasons: ["tools-unavailable"] });
  const toolsOnly = await open({ appendSystemPrompt: false, disabledTools: ["team_rename_session"] });
  assert.equal(toolsOnly?.appendSystemPrompt, undefined);
  assert.deepEqual(toolsOnly?.tools.map(tool => tool.name), ["team_get_roster", "team_update_member_model"]);
  assert.partialDeepStrictEqual((await state()).capabilities, {
    appendSystemPrompt: false, disabledTools: ["team_rename_session"], limited: true, reasons: ["prompt-unavailable", "disabled-tools"],
  });
  assert.equal(await open({ tools: false, appendSystemPrompt: false }), undefined);
  const commander = await open();
  const rename = commander?.tools.find(tool => tool.name === "team_rename_session");
  assert.ok(rename);
  current.status = "running";
  const call = (title: string) => rename.execute({ title }, { notifications, agent: current, paseo, signal: new AbortController().signal });
  await f.hook("agent.turn.before", { agent: current, turnId: "one" });
  assert.equal((await call("任务一")).isError, undefined);
  assert.equal((await call("同轮")).isError, true);
  await f.hook("agent.turn.before", { agent: current, turnId: "two" });
  assert.equal((await call("任务二")).isError, undefined);
  const change = await fixture.handlers.get(setSessionTeamModeRpc.name)!({ agentId, action: "off" }, { paseo });
  assert.partialDeepStrictEqual(setSessionTeamModeRpc.output.parse(change), { ok: true, reloaded: false, reloadRequired: true });
  assert.partialDeepStrictEqual(await state(), { sessionKind: "nested-commander", effectiveEnabled: false, pendingReload: true });
  await f.hook("agent.close.after", { agent: current });
  assert.partialDeepStrictEqual(await state(), { pendingReload: true, capabilities: null });
  assert.equal(await open(), undefined);
  assert.equal((await state()).pendingReload, false);
  for (const event of ["agent.close.after", "agent.archive.after"]) {
    await open();
    await f.hook(event, { agent: current });
    assert.equal((await state()).capabilities, null);
  }
  current.title = "[qa] conflict";
  assert.equal((await f.toggle(false)).ok, false);
  assert.equal((await call("冲突")).isError, true);
});

test("turn completion never triggers the parent of a nested commander, conflict, or unconfirmed child", async t => {
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values: parseTeamSettings({}) }));
  t.after(contribute(fixture.context));
  const scans: string[] = [];
  const reads: string[] = [];
  const nested = { [PARENT_AGENT_ID_LABEL]: "A", [LABEL_KEYS.kind]: "commander" };
  const paseo = { agents: {
    list: async ({ filter }: { filter: { statuses: string[]; labels: Record<string, string> } }) => {
      if (filter.statuses.includes("closed")) scans.push(filter.labels[PARENT_AGENT_ID_LABEL]);
      return { entries: [], pageInfo: { nextCursor: null } };
    },
    ref: (id: string) => ({ refresh: async () => {
      reads.push(id);
      if (id === "unknown") return null;
      if (id === "broken") throw new Error("unavailable");
      return { agent: { ...commanderSnapshot(id), labels: id === "C"
        ? { [PARENT_AGENT_ID_LABEL]: "B", [LABEL_KEYS.role]: "qa" } : nested } };
    } }),
  } } as unknown as PaseoApi;
  const end = (id: string, parentAgentId = "A") =>
    fixture.hooks.get("agent.turn.after")!({ agent: { id, parentAgentId, background: false }, turnId: id }, { paseo });
  for (const [id, title] of [["B", "B"], ["conflict", "[qa]"]]) {
    await fixture.hooks.get("agent.open.before")!({ request: { ...interactiveOpen, agentId: id, title, labels: nested,
      metadata: { [METADATA_KEYS.teamEnabled]: false } } }, { paseo });
    await end(id);
  }
  assert.deepEqual(reads, []);
  await end("uncached");
  await end("unknown");
  await end("broken");
  await end("C", "B");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(scans, ["B"]);
  assert.deepEqual(reads, ["uncached", "unknown", "broken", "C", "B"]);
});

test("even locally enabled children without a valid preset label look up their immediate commander only", async t => {
  const [base] = parseTeamSettings({}).presets;
  const alternate = { ...base, id: "alt", name: "Nested preset" };
  const values = parseTeamSettings({ presets: [base, alternate], workspaceOverrides: { parent: { presetId: "alt" } } });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  t.after(contribute(fixture.context));
  const reads: string[] = [];
  const paseo = { agents: { ref: (id: string) => ({ refresh: async () => {
    reads.push(id);
    return { agent: { ...commanderSnapshot(id, "/other", "parent"), labels: {
      [PARENT_AGENT_ID_LABEL]: "A", [LABEL_KEYS.kind]: "commander",
    } } };
  } }) } } as unknown as PaseoApi;
  const request = { ...interactiveOpen, agentId: "C", labels: {
    [PARENT_AGENT_ID_LABEL]: "B", [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: "deleted",
  } };
  const response = await fixture.hooks.get("agent.open.before")!({ request }, { paseo }) as typeof interactiveOpen;
  assert.match(response.appendSystemPrompt![0], /Nested preset/);
  assert.deepEqual(reads, ["B"]);
});

test("title authorization revalidates the direct commander after a slow probe", async t => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  f.current.labels = { [PARENT_AGENT_ID_LABEL]: "A", [LABEL_KEYS.kind]: "commander" };
  f.writer.probe = async () => {
    f.current.title = "[backend] concurrent assignment";
    return { available: true };
  };
  assert.equal((await f.toggle(true)).ok, false);
  assert.deepEqual(f.calls.patches, []);
  assert.equal(f.calls.reloads, 0);
});

test("a failed reload after open.before retains its generation and old opens cannot acknowledge a new mode", async t => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const agentId = f.current.id;
  const state = async () => getSessionTeamStateRpc.output.parse(
    await f.fixture.handlers.get(getSessionTeamStateRpc.name)!({ agentId }, { paseo: f.paseo }));
  const change = async (action: string) => setSessionTeamModeRpc.output.parse(
    await f.fixture.handlers.get(setSessionTeamModeRpc.name)!({ agentId, action }, { paseo: f.paseo }));
  f.handle.reload = async () => {
    await f.open();
    throw new Error("provider launch failed after open.before");
  };
  assert.deepEqual(await change("off"), { ok: true, reason: null, error: null, reloaded: false, reloadRequired: true });
  assert.equal((await state()).pendingReload, true);
  assert.equal((await change("reload_if_idle")).reason, "reload-failed");
  assert.equal((await state()).pendingReload, true);
  const old = { ...f.current.metadata };
  f.current.status = "running";
  assert.equal((await change("auto")).reloadRequired, true);
  await f.open({ metadata: old });
  assert.equal((await state()).pendingReload, true);
  await f.open();
  assert.equal((await state()).pendingReload, false);
  assert.equal(f.calls.patches.length, 2);
});

test("switching a commander off cancels a child archive waiting for its final refresh", async t => {
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values: parseTeamSettings({}) }));
  t.after(contribute(fixture.context));
  const agent = commanderSnapshot("A");
  const child = { id: "B", labels: { [PARENT_AGENT_ID_LABEL]: "A" }, status: "closed", updatedAt: snapshotDate };
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let archived = false;
  const paseo = { agents: {
    list: async () => ({ entries: [{ agent: child }], pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({
      address: { serverId: "local" },
      refresh: async () => {
        if (id === "A") return { agent };
        if (id === "trigger") return { agent: { ...child, id } };
        start();
        await blocked;
        return { agent: child };
      },
      setMetadata: async (patch: object) => { agent.metadata = { ...agent.metadata, ...patch }; },
      archive: async () => { archived = true; },
    }),
  } } as unknown as PaseoApi;
  await fixture.hooks.get("agent.turn.after")!({ agent: { id: "trigger", parentAgentId: "A" } }, { paseo });
  await started;
  const outcome = await fixture.handlers.get(setSessionTeamModeRpc.name)!({ agentId: "A", action: "off" }, { paseo });
  assert.equal(setSessionTeamModeRpc.output.parse(outcome).ok, true);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(archived, false);
});

test("a cache miss cannot delay QA turn registration or resurrect a lease after a late event", async t => {
  const values = parseTeamSettings({ enableFreefallMcp: true, autoArchiveStaleSubagents: false });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  t.after(contribute(fixture.context));
  const agent = { ...commanderSnapshot("C"), parentAgentId: "B",
    labels: { [PARENT_AGENT_ID_LABEL]: "B", [LABEL_KEYS.role]: "qa" } };
  let stalled = true;
  let reads = 0;
  const paseo = { agents: { ref: (id: string) => ({ refresh: async () => {
    reads++;
    if (stalled) return new Promise<never>(() => {});
    return { agent: id === "B" ? commanderSnapshot("B") : agent };
  } }) } } as unknown as PaseoApi;
  const hook = (name: string, turnId: string) => fixture.hooks.get(name)!({ agent, turnId }, { paseo });
  // No opened identity yet. A 500ms host read in turn.before would lose this token.
  await hook("agent.turn.before", "real-turn");
  assert.equal(reads, 0);
  stalled = false;
  const opened = await fixture.hooks.get("agent.open.before")!({ request: {
    ...interactiveOpen, ...agent, agentId: "C",
  } }, { paseo }) as typeof interactiveOpen;
  const [tool] = opened.tools;
  const call = async (input: object) => (await tool.execute(input, {
    agent, paseo, notifications, signal: new AbortController().signal,
  })).structuredContent;
  const acquire = { action: "acquire", scenarioId: "test" };
  assert.partialDeepStrictEqual(await call(acquire), { status: "held", turnId: "real-turn" });
  await hook("agent.turn.after", "late-old-turn");
  assert.partialDeepStrictEqual(await call({ action: "status" }), { status: "held" });
  await hook("agent.turn.after", "real-turn");
  assert.partialDeepStrictEqual(await call({ action: "status" }), { status: "idle" });
  assert.partialDeepStrictEqual(await call({ ...acquire, turnId: "real-turn" }), { status: "blocked", reason: "missing-turn-id" });
  await hook("agent.turn.before", "next");
  assert.partialDeepStrictEqual(await call(acquire), { status: "held", turnId: "next" });
  await hook("agent.turn.after", "real-turn");
  assert.partialDeepStrictEqual(await call({ action: "status" }), { status: "held", turnId: "next" });
});

test("member session_state uses the same label, metadata, parent and workspace precedence as the open prompt", async t => {
  const [preset] = parseTeamSettings({}).presets;
  const presets = ["default", "workspace", "parent", "saved", "labeled"].map(id => ({ ...preset, id, name: "Template-" + id }));
  const values = parseTeamSettings({ presets, defaultPresetId: "default", workspaceOverrides: { workspace: { presetId: "workspace" } } });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  t.after(contribute(fixture.context));
  for (const [label, saved, parentEnabled, expected] of [
    ["labeled", "saved", true, "labeled"], ["deleted", "saved", true, "saved"],
    ["deleted", "deleted", true, "parent"], ["deleted", "deleted", false, "workspace"],
  ] as const) {
    const member = { ...commanderSnapshot("C", cwd), labels: {
      [PARENT_AGENT_ID_LABEL]: "B", [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: label,
    }, metadata: { [METADATA_KEYS.presetId]: saved } };
    const parent = { ...commanderSnapshot("B", "/other", "other"), labels: {
      [PARENT_AGENT_ID_LABEL]: "A", [LABEL_KEYS.kind]: "commander", [LABEL_KEYS.preset]: "parent",
    } };
    const paseo = { agents: { ref: (id: string) => ({ refresh: async () => {
      assert.ok(["B", "C"].includes(id));
      return id === "C" ? { agent: member } : parentEnabled ? { agent: parent } : null;
    } }) } } as unknown as PaseoApi;
    const response = await fixture.hooks.get("agent.open.before")!({ request: {
      ...interactiveOpen, ...member, agentId: "C",
    } }, { paseo }) as typeof interactiveOpen;
    const state = getSessionTeamStateRpc.output.parse(
      await fixture.handlers.get(getSessionTeamStateRpc.name)!({ agentId: "C" }, { paseo }));
    assert.equal(state.activePresetId, expected);
    assert.equal(state.activePresetName, "Template-" + expected);
    assert.ok(response.appendSystemPrompt![0].includes(state.activePresetName));
  }
});

test("QA cannot acquire when its parent turns off during the second operator refresh", async t => {
  const values = parseTeamSettings({ enableFreefallMcp: true, autoArchiveStaleSubagents: false });
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
  t.after(contribute(fixture.context));
  const parent = { ...commanderSnapshot("B"), labels: { [PARENT_AGENT_ID_LABEL]: "A", [LABEL_KEYS.kind]: "commander" } };
  const agent = { ...commanderSnapshot("C"), parentAgentId: "B", labels: {
    [PARENT_AGENT_ID_LABEL]: "B", [LABEL_KEYS.role]: "qa", [LABEL_KEYS.preset]: values.defaultPresetId,
  } };
  const reads: string[] = [];
  let revoked = false;
  const paseo = { agents: { ref: (id: string) => ({
    refresh: async () => {
      reads.push(id);
      if (id === "C" && reads.length === 3) {
        const change = await fixture.handlers.get(setSessionTeamModeRpc.name)!({ agentId: "B", action: "off" }, { paseo });
        revoked = setSessionTeamModeRpc.output.parse(change).ok;
      }
      return { agent: structuredClone(id === "B" ? parent : agent) };
    },
    setMetadata: async (patch: object) => { parent.metadata = { ...parent.metadata, ...patch }; },
  }) } } as unknown as PaseoApi;
  const opened = await fixture.hooks.get("agent.open.before")!({ request: {
    ...interactiveOpen, ...agent, agentId: "C",
  } }, { paseo }) as typeof interactiveOpen;
  await fixture.hooks.get("agent.turn.before")!({ agent, turnId: "real-turn" }, { paseo });
  const result = await opened.tools[0].execute({ action: "acquire", scenarioId: "case" }, {
    agent, paseo, notifications, signal: new AbortController().signal,
  });
  assert.deepEqual(reads.slice(0, 3), ["C", "B", "C"]);
  assert.ok(revoked);
  assert.partialDeepStrictEqual(result.structuredContent, { status: "blocked", reason: "desktop-qa-disabled" });
});

for (const path of ["team.reload_idle_sessions", "team.set_session_title_management"]) {
  test(path + " preserves a pending generation when the provider fails after open.before", async t => {
    const f = setupSessionTitleEntry();
    t.after(f.dispose);
    const agentId = f.current.id;
    const call = (name: string, input: object) => f.fixture.handlers.get(name)!(input, { paseo: f.paseo });
    const state = async () => getSessionTeamStateRpc.output.parse(await call(getSessionTeamStateRpc.name, { agentId }));
    f.current.status = "running";
    await call(setSessionTeamModeRpc.name, { agentId, action: "auto" });
    assert.equal((await state()).pendingReload, true);
    f.current.status = "idle";
    let pendingInOpen: boolean | undefined;
    f.handle.reload = async () => {
      await f.open();
      pendingInOpen = (await state()).pendingReload;
      throw new Error("provider failed");
    };
    if (path === "team.reload_idle_sessions") {
      assert.partialDeepStrictEqual(await call(path, {}), { ok: false, reloadedCount: 0, failedCount: 1 });
    } else {
      assert.partialDeepStrictEqual(await f.toggle(true), { ok: true, reloaded: false, reloadRequired: true });
    }
    assert.equal((await state()).pendingReload, true);
    assert.equal(pendingInOpen, true);
    f.handle.reload = async () => { await f.open(); };
    assert.partialDeepStrictEqual(await call("team.reload_idle_sessions", {}), { ok: true, reloadedCount: 1 });
    assert.equal((await state()).pendingReload, false);
  });
}

test("batch reload refreshes inside the target write queue after a concurrent mode change", async t => {
  const f = setupSessionTitleEntry();
  t.after(f.dispose);
  const agentId = f.current.id;
  let resume!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const writing = new Promise<void>(resolve => { started = resolve; });
  const write = f.handle.setMetadata;
  f.handle.setMetadata = async patch => {
    started();
    await gate;
    f.current.status = "running";
    await write(patch);
  };
  const change = f.fixture.handlers.get(setSessionTeamModeRpc.name)!({ agentId, action: "off" }, { paseo: f.paseo });
  await writing;
  const batch = f.fixture.handlers.get("team.reload_idle_sessions")!({}, { paseo: f.paseo });
  await new Promise<void>(resolve => setImmediate(resolve));
  resume();
  await change;
  assert.partialDeepStrictEqual(await batch, { ok: true, reloadedCount: 0, skippedRunningCount: 1 });
  assert.equal(f.calls.reloads, 0);
});

test("live queues require a ready cache and stop on invalidation, disable or disposal during scans", async t => {
  const fixture = createServerFixture(async () => { throw new Error("initial settings unavailable"); });
  const dispose = contribute(fixture.context);
  t.after(async () => { if (fixture.hooks.size) await dispose(); });
  const agent = commanderSnapshot("A", cwd);
  const busy = { ...agent, id: "busy", labels: { [PARENT_AGENT_ID_LABEL]: "A", [LABEL_KEYS.role]: "qa" }, model: null };
  let onList: (() => void | Promise<void>) | undefined;
  const reads: string[] = [];
  const paseo = {
    providers: { snapshot: async () => snapshot, listControls: async () => ({ controls }) },
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === agent.id ? agent : busy }),
        queue: { list: async () => { reads.push(id); return { held: false, items: [] }; } },
      }),
      list: async () => {
        await onList?.();
        return { entries: [{ agent }, { agent: busy }], pageInfo: { nextCursor: null } };
      },
    },
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: cwd }) }) },
  } as unknown as PaseoApi;
  const call = (name: string) => fixture.handlers.get(name)!({ workspaceId: agent.workspaceId, agentId: agent.id }, { paseo });
  const panel = () => call(getWorkspaceTeamStateRpc.name);
  const history = () => call(getRosterCallDetailRpc.name);
  const verifyUnqueried = async (run: () => unknown) => {
    const result = JSON.stringify(await run());
    assert.match(result, /"agentId":"busy"/);
    assert.doesNotMatch(result, /messageQueue|消息队列状态未知/);
    assert.deepEqual(reads, []);
  };
  await verifyUnqueried(panel);
  await verifyUnqueried(history);

  const values = parseTeamSettings({ autoArchiveStaleSubagents: false });
  const ready = () => fixture.updateSettings({ status: "ready", revision: "ok", values });
  const invalid = () => fixture.updateSettings({ status: "invalid", revision: "bad", error: "invalid settings" });
  ready();
  const opened = await fixture.hooks.get("agent.open.before")!({ request: {
    ...agent, agentId: agent.id, capabilities, reason: "create", purpose: "interactive", tools: [], env: {}, mcpServers: {},
  } }, { paseo }) as { tools: AgentToolDefinition[] };
  const tool = opened.tools.find(({ name }) => name === "team_get_roster")!;
  const roster = () => tool.execute({}, { agent, notifications, paseo, signal: new AbortController().signal });
  for (const run of [panel, history, roster]) {
    assert.match(JSON.stringify(await run()), /"messageQueue":\{"queuedCount":0/);
    assert.deepEqual(reads.splice(0), ["busy"]);
  }
  invalid();
  for (const run of [panel, history, roster]) await verifyUnqueried(run);

  for (const run of [panel, history, roster]) {
    ready();
    onList = async () => {
      await Promise.resolve();
      fixture.updateSettings({ status: "ready", revision: "off", values: { ...values, enabled: false } });
    };
    await verifyUnqueried(run);
  }
  ready();
  onList = dispose;
  await verifyUnqueried(roster);
  onList = undefined;
  await verifyUnqueried(panel);
  await verifyUnqueried(history);
});

async function residentEntry(t: TestContext,
  mode: "active" | "completed" | "replaced" | "missing" | "assigned" | "retired" | "draining" = "active", enabled = true) {
  // after hooks run in order. Stop the new contribution before the host
  // removes its temporary snapshot directory and restores PASEO_HOME.
  let dispose: ReturnType<typeof contribute> | undefined;
  t.after(async () => { await dispose?.(); });
  const host = await swarmHost(t, { timers: t.mock.timers });
  const { root, paseo, settings } = host;
  if (mode === "assigned") await host.start();
  else success(await host.submit({ operationId: "first", pool: [{ roleId: "backend", count: 1 }] }));
  const agent = host.agent();
  await host.complete(agent);
  if (mode === "completed" || mode === "replaced") {
    success(await host.board({ action: "complete_run", operationId: "finish", expectedVersion: host.state().board.revision }));
    if (mode === "replaced") {
      success(await host.submit({ operationId: "second", newRun: true, pool: [{ roleId: "backend", count: 1 }] }));
    }
  }
  if (mode === "retired") {
    success(await host.submit({ operationId: "retire", pool: [{ roleId: "backend", count: 0 }] }));
    assert.equal(host.state().workerPool?.workers[0].state, "retired");
  }
  if (mode === "draining") success(await host.runtime["store"].markDraining("local", root.id));
  await host.runtime.dispose();
  // Boot a fresh contribution with the dispatcher's actual persisted snapshot.
  if (mode !== "missing") {
    const data = join(process.env.PASEO_HOME!, "plugin-data", "paseo-team-manager");
    await mkdir(data, { recursive: true });
    await rename(join(root.cwd, "state"), join(data, "swarm-v1"));
  }
  const observer = t.mock.method(SwarmRuntimeService.prototype, "observePaseo");
  const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values: { ...settings, enabled } }));
  dispose = contribute(fixture.context);
  const labels = { ...agent.labels, [PARENT_AGENT_ID_LABEL]: root.id };
  const metadata = agent.metadata as typeof interactiveOpen.metadata;
  const open = async (reason: typeof interactiveOpen.reason, patch: Partial<typeof interactiveOpen> = {}) => {
    const request = { ...interactiveOpen, agentId: agent.id, provider: agent.provider, workspaceId: agent.workspaceId,
      cwd: agent.cwd, labels, metadata, reason, ...patch };
    return await fixture.hooks.get("agent.open.before")!({ request }, { paseo }) as typeof interactiveOpen | undefined;
  };
  const runtime = () => observer.mock.calls[0].this as SwarmRuntimeService;
  const setTeam = (enabled: boolean) => fixture.updateSettings({
    status: "ready", revision: enabled ? "3" : "2", values: { ...settings, enabled },
  });
  return { host, agent, labels, metadata, root, paseo, open, runtime, setTeam, fixture };
}

function ordinaryWorker(result: typeof interactiveOpen | undefined) {
  assert.deepEqual(result?.tools, []);
  assert.match(result!.appendSystemPrompt!.join(""), /团队子智能体.*backend/);
  assert.doesNotMatch(result!.appendSystemPrompt!.join(""), /team_swarm_|claim_next/);
}

for (const mode of ["completed", "replaced", "missing", "retired"] as const) {
  test("Paseo 0.23.2 resumes and refreshes an ordinary member after worker removal: " + mode, async t => {
    const f = await residentEntry(t, mode);
    f.agent.status = "closed";
    ordinaryWorker(await f.open("resume"));
    f.agent.status = "idle";
    ordinaryWorker(await f.open("refresh", { capabilities: { ...capabilities, disabledTools: ["create_agent"] } }));
    f.host.timeoutNext("agents.refresh");
    ordinaryWorker(await f.open("resume"));
    const state = f.runtime()["store"].getState("local", f.root.id);
    assert.ok(!state || state.board.status === "completed" ||
      !state.workerPool?.workers.some(worker => worker.agentId === f.agent.id && worker.state !== "retired"));
    const pull = await f.runtime().executeBoardAction(f.paseo, f.agent, {
      action: "claim_next", operationId: "old-pull", expectedVersion: 1,
    });
    assert.equal(pull.ok, false);
    const child = { ...interactiveOpen, agentId: "child", reason: "create", labels: {
      [PARENT_AGENT_ID_LABEL]: f.agent.id, [LABEL_KEYS.role]: "backend",
    } };
    await f.fixture.hooks.get("agent.open.before")!({ request: child }, { paseo: f.paseo });
  });
}

for (const mode of ["active", "draining"] as const) {
  test("Paseo 0.23.2 verifies a resident on both resume and refresh: " + mode, async t => {
    const f = await residentEntry(t, mode);
    f.agent.status = "closed";
    assert.deepEqual((await f.open("resume"))?.tools.map(tool => tool.name), ["team_swarm_board"]);
    f.agent.status = "idle";
    assert.deepEqual((await f.open("refresh"))?.tools.map(tool => tool.name), ["team_swarm_board"]);
  });
}

test("resident history skips authorization while create still requires the original launch receipt", async t => {
  const f = await residentEntry(t, "completed");
  const { [SWARM_WORKER_LABEL_KEYS.workerId]: id, ...metadata } = f.metadata;
  assert.ok(id);
  for (const patch of [{}, { metadata }, { metadata: { ...metadata, [SWARM_WORKER_LABEL_KEYS.workerId]: "changed" } }]) {
    await assert.rejects(f.open("create", patch), /SWARM_LAUNCH_MISMATCH/);
    for (const reason of ["create", "resume", "refresh"] as const) {
      assert.equal(await f.open(reason, { ...patch, purpose: "history" }), undefined);
    }
  }
});

test("resident reopens after archival or disabling the commander, Swarm, or team", async t => {
  const f = await residentEntry(t);
  Object.assign(f.root, { archivedAt: new Date().toISOString() });
  ordinaryWorker(await f.open("refresh"));
  Object.assign(f.root, { archivedAt: null, metadata: { [METADATA_KEYS.teamEnabled]: false } });
  ordinaryWorker(await f.open("resume"));
  Object.assign(f.root, { metadata: {} });
  f.fixture.updateSettings({ status: "ready", revision: "2", values: {
    ...f.host.settings, swarmMode: buildSwarmModeTogglePatch(f.host.settings.swarmMode, false),
  } });
  ordinaryWorker(await f.open("refresh"));
  f.setTeam(false);
  assert.deepEqual((await f.open("resume"))?.tools ?? [], []);
});

test("current worker distinguishes unavailable evidence from changed model and tools", async t => {
  const f = await residentEntry(t);
  f.host.timeoutNext("agents.refresh");
  await assert.rejects(f.open("resume"), /暂时.*重发/);
  const store = f.runtime()["store"];
  t.mock.method(store, "ensureLoaded", async () => { throw new Error("unreadable"); }, { times: 1 });
  await assert.rejects(f.open("refresh"), /暂时.*重发/);
  f.agent.model = "other";
  await assert.rejects(f.open("resume"), /模型.*恢复/);
  f.agent.model = "main";
  for (const patch of [{ tools: false }, { disabledTools: ["create_agent"] }]) {
    await assert.rejects(f.open("refresh", { capabilities: { ...capabilities, ...patch } }), /工具.*恢复/);
  }
  assert.deepEqual((await f.open("resume"))?.tools.map(tool => tool.name), ["team_swarm_board"]);
});

test("restoring a resident board defers reload until background commands finish", async t => {
  const f = await residentEntry(t, "active", false);
  assert.deepEqual((await f.open("refresh"))?.tools ?? [], []);
  const runtime = f.runtime();
  const ref = f.paseo.agents.ref;
  const work: { count: number; runningCount?: number } = { count: 2, runningCount: 1 };
  Object.assign(f.agent, { backgroundWork: work });
  const reload = t.mock.fn(async () => {
    const opened = await f.open("resume");
    assert.deepEqual(opened?.tools.map(tool => tool.name), ["team_swarm_board"]);
  });
  t.mock.method(f.paseo.agents, "ref", (id: string) => id === f.agent.id ? { ...ref(id), reload } : ref(id));
  f.setTeam(true);
  success(await runtime.executeBoardAction(f.paseo, f.root, { action: "read" }));
  success(await runtime.planSwarm(f.paseo, f.root, { operationId: "assign", pool: [],
    tasks: [{ taskId: "next", title: "Verify", roleId: "backend", goal: "Run checks" }] }));
  const advance = async () => {
    t.mock.timers.tick(2_100);
    await runtime["scheduler"](f.paseo, "local").flush();
    return runtime.getRootRunSnapshot("local", f.root.id)!.board.claims ?? [];
  };
  assert.deepEqual(await advance(), []);
  assert.equal(reload.mock.callCount(), 0);
  delete work.runningCount;
  assert.deepEqual(await advance(), []);
  assert.equal(reload.mock.callCount(), 0);
  work.runningCount = 0;
  let claims = await advance();
  for (let i = 0; i < 5 && !claims.length; i++) claims = await advance();
  assert.equal(reload.mock.callCount(), 1);
  assert.equal(claims[0]?.agentId, f.agent.id);
});

for (const mode of ["assigned", "active"] as const) {
  test("resident opened without a team regains its board before " + (mode === "assigned" ? "a mention" : "a new claim"), async t => {
    const f = await residentEntry(t, mode, false);
    assert.deepEqual((await f.open("refresh"))?.tools ?? [], []);
    const runtime = f.runtime();
    const state = () => runtime["store"].getState("local", f.root.id)!;
    const ref = f.paseo.agents.ref;
    const events: string[] = [];
    let allowReload = false;
    let attempts = 0;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id !== f.agent.id) return handle;
      return {
        ...handle,
        async reload() {
          attempts++;
          if (!allowReload) throw new Error("Host busy");
          if (mode === "active" && state().board.claims?.length) events.push("premature claim");
          const opened = await f.open("resume");
          events.push(...opened?.tools.map(tool => tool.name) ?? []);
        },
        async send(...args: Parameters<typeof handle.send>) {
          events.push("send");
          return handle.send(...args);
        },
      };
    });
    f.setTeam(true);
    success(await runtime.executeBoardAction(f.paseo, f.root, { action: "read" }));
    if (mode === "assigned") {
      success(await runtime.executeBoardAction(f.paseo, f.root, { action: "post", operationId: "reply",
        messageKind: "mention", toTaskId: state().board.claims![0].taskId, body: "Please check" }));
    } else {
      success(await runtime.planSwarm(f.paseo, f.root, { operationId: "assign", pool: [],
        tasks: [{ taskId: "next", title: "Verify", roleId: "backend", goal: "Run checks" }] }));
    }
    const advance = async () => {
      t.mock.timers.tick(500);
      await runtime["scheduler"](f.paseo, "local").flush();
      if (state().board.claims?.length) await runtime["doorbell"](f.paseo, "local").ring(f.root.id, f.agent.id);
    };
    for (let i = 0; i < 10 && !attempts; i++) await advance();
    assert.ok(attempts);
    assert.equal(events.length, 0);
    assert.equal(state().board.claims?.length, mode === "assigned" ? 1 : 0);
    allowReload = true;
    for (let i = 0; i < 20 && !events.includes("send"); i++) await advance();
    assert.deepEqual(events, ["team_swarm_board", "send"]);
    assert.equal(state().board.claims?.[0].agentId, f.agent.id);
  });
}

test("a previous resident's still attached tool explains completion without accessing the replacement board", async t => {
  const f = await residentEntry(t);
  const tool = (await f.open("resume"))!.tools.find(tool => tool.name === "team_swarm_board")!;
  const runtime = f.runtime();
  const call = (input: object) => runtime.executeBoardAction(f.paseo, f.root, input);
  const read = success(await call({ action: "read" }));
  success(await call({ action: "complete_run", operationId: "finish", expectedVersion: read.revision }));
  const board = t.mock.method(runtime, "executeBoardAction");
  const context = { paseo: f.paseo, notifications, signal: new AbortController().signal,
    agent: { ...commanderSnapshot(f.agent.id, f.agent.cwd), ...f.agent, metadata: f.metadata } };
  for (const replacement of [false, true]) {
    if (replacement) {
      success(await runtime.planSwarm(f.paseo, f.root, { operationId: "replace", newRun: true,
        pool: [{ roleId: "backend", count: 0 }] }));
    }
    const result = await tool.execute({ action: "read" }, context);
    assert.match(result.text ?? "", /已结束.*直接回复/);
    assert.doesNotMatch(result.text ?? "", /FORBIDDEN_ROLE|HOST_UNAVAILABLE/);
    assert.equal(board.mock.callCount(), 0);
  }
});

test("Paseo 0.22.4 opens bind labels once, route Helper cleanup to Root and resume draining on disk", async t => {
  const directory = await mkdtemp(join(tmpdir(), "team-entry-"));
  const [preset] = parseTeamSettings({}).presets;
  const configured = parseTeamSettings({
    autoApplyToNewTopLevelAgents: false, autoArchiveStaleSubagents: false,
    presets: [preset, { ...preset, id: "inherited", members: preset.members.map(member => ({
      ...member, provider: "codex", model: "other", rolePrompt: "Inherited from Root",
    })) }],
  });
  const active = { ...configured, swarmMode: buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, concurrencyMode: "target", targetConcurrency: 8, dispatchStyle: "aggressive",
  }) };
  // This fixture exercises the v0.18 six-label protocol on an existing active window.
  active.swarmMode.enforceSwarmDispatch = false;
  delete active.swarmMode.autoDispatch;
  delete active.swarmMode.peerWake;
  const created = t.mock.method(SwarmRuntimeService.prototype, "onAgentCreated");
  const opened = t.mock.method(SwarmRuntimeService.prototype, "onAgentOpened");
  const turns = t.mock.method(SwarmRuntimeService.prototype, "onAgentTurn");
  const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
  const changed = t.mock.method(SwarmRuntimeService.prototype, "onSettingsChanged");
  const disposed = t.mock.method(SwarmRuntimeService.prototype, "dispose");
  const summaries = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSummary");
  const watchdog = t.mock.method(SwarmWatchdogScheduler.prototype, "notifyRootActivity");
  const cleared = t.mock.method(SwarmWatchdogScheduler.prototype, "clearAll");
  const boot = (values = configured) => {
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = directory;
    try {
      const fixture = createServerFixture(async () => ({ status: "ready", revision: "1", values }));
      return { ...fixture, dispose: contribute(fixture.context) };
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  };
  let fixture = boot();
  t.after(async () => {
    if (fixture.hooks.size) await fixture.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const make = (id: string, parentAgentId: string | null, labels: Record<string, string> = {}) => ({
    ...commanderSnapshot(id, cwd), parentAgentId, model: "other", currentModeId: null, updatedAt: snapshotDate,
    labels: parentAgentId ? { ...labels, [PARENT_AGENT_ID_LABEL]: parentAgentId } : labels,
    metadata: parentAgentId ? {} as Record<string, string> : { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "inherited" },
  });
  const root = make("commander", null);
  const ordinary = make("ordinary", root.id, { [LABEL_KEYS.role]: "backend" });
  const rows = [root, ordinary];
  const worktrees = new Map<string, string>();
  const closed = new Set<string>();
  const scans: string[] = [];
  const paseo = {
    workspaces: { ref: (id: string) => ({ refresh: async () => ({
      id, workspaceDirectory: worktrees.get(id) ?? directory, workspaceKind: "worktree", branch: "swarm/" + id,
      parentWorkspaceId: id === "helper-tree" ? "lead-tree" : root.workspaceId,
    }) }) },
    agents: {
      ref: (id: string) => ({
        address: { serverId: "entry-host" }, refresh: async () => {
          const agent = rows.find(row => row.id === id);
          return { agent: closed.has(id) ? { ...agent, status: "closed" } : agent };
        },
      }),
      list: async ({ filter }: { filter?: { labels?: Record<string, string>; statuses?: string[] } }) => {
        const parent = filter?.labels?.[PARENT_AGENT_ID_LABEL];
        if (parent && filter?.statuses?.includes("closed")) scans.push(parent);
        return { entries: rows.map(agent => ({ agent })), pageInfo: { nextCursor: null } };
      },
    },
    providers: { snapshot: async () => snapshot, listControls: async () => ({ controls }) },
  } as unknown as HostPaseoApi;
  const hook = (name: string, payload: object) => fixture.hooks.get(name)!(payload, { paseo });
  const open = async (agent: typeof root, reason: typeof interactiveOpen.reason = "resume") => {
    const { id, labels, metadata, workspaceId, provider, title } = agent;
    const request = { ...interactiveOpen, agentId: id, labels, metadata, workspaceId, provider, title, reason, cwd: agent.cwd };
    const target = structuredClone({ labels: request.labels, metadata: request.metadata });
    const result = await hook("agent.open.before", { request }) as typeof interactiveOpen | undefined;
    assert.deepEqual({ labels: request.labels, metadata: request.metadata }, target);
    if (result) {
      assert.deepEqual({ labels: result.labels, metadata: result.metadata }, target);
      assert.equal(Object.hasOwn(result, "parentAgentId"), false);
    }
    return result;
  };
  const names = (request?: typeof interactiveOpen) => request?.tools.map(tool => tool.name).filter(name => name.startsWith("team_swarm"));
  const board = "team_swarm_board";
  const plan = "team_swarm_plan";
  const call = async (request: typeof interactiveOpen | undefined, agent: typeof root, name: string, input: object) => {
    const tool = request?.tools.find(tool => tool.name === name);
    assert.ok(tool);
    return tool.execute(input, { agent, paseo, notifications, signal: new AbortController().signal });
  };
  const disabled = await open(root);
  const original = await open(ordinary);
  assert.deepEqual(names(disabled), []);
  assert.deepEqual(names(original), []);
  await hook("agent.create.after", { agent: ordinary });
  await hook("agent.turn.before", { agent: ordinary, turnId: "off" });
  await hook("agent.turn.after", { agent: ordinary, turnId: "off" });
  const panel = () => fixture.handlers.get(getWorkspaceTeamStateRpc.name)!({ workspaceId: root.workspaceId }, { paseo });
  assert.equal(getWorkspaceTeamStateRpc.output.parse(await panel()).swarmBoard, undefined);
  assert.equal(summaries.mock.callCount(), 0);
  assert.equal(watchdog.mock.callCount(), 0);
  assert.equal(opened.mock.callCount() + turns.mock.callCount() + created.mock.callCount(), 0);
  assert.deepEqual(await readdir(directory), []);

  fixture.updateSettings({ status: "ready", revision: "2", values: active });
  const commander = await open(root);
  assert.deepEqual(names(commander), [board, plan]);
  assert.match(commander!.appendSystemPrompt!.join(""), /高扇出.*每批≤32项/);
  assert.deepEqual(await open(ordinary), original);
  const invalid = make("invalid-manual", root.id, { ptm_swarm: "Z".repeat(22) });
  rows.push(invalid);
  assert.equal(await open(invalid, "create"), undefined, "an unbound ticket cannot confer Commander tools");
  rows.pop();
  const waiting = make("waiting", null);
  rows.push(waiting);
  const briefing = await call(await open(waiting), waiting, board, {
    action: "set_brief", brief: "Await review", briefApproval: "required", operationId: "brief", expectedVersion: 0,
  });
  assert.equal(briefing.isError, undefined, briefing.text ?? "");
  const before = { config: { provider: "codex", cwd }, env: {}, workspaceId: waiting.workspaceId, metadata: {} };
  assert.equal(await hook("agent.create.before", { request: before }), undefined);
  const pendingChild = make("pending-child", waiting.id);
  await assert.rejects(open(pendingChild, "create"), { message: "BRIEF_CONFIRMATION_REQUIRED" });
  await assert.rejects(open(make("marked", waiting.id, { [SWARM_LABEL_KEYS.runId]: "untrusted" }), "create"),
    { message: "BRIEF_CONFIRMATION_REQUIRED" });
  const waitingLead = make("waiting-lead", waiting.id, { [LABEL_KEYS.role]: "backend" });
  rows.push(waitingLead);
  await assert.rejects(open(make("grandchild", waitingLead.id), "create"), { message: "BRIEF_CONFIRMATION_REQUIRED" });
  rows.pop();
  await open(make("separate", root.id), "create");
  await open(make("nested", waiting.id, { [LABEL_KEYS.kind]: "commander" }), "create");
  await open(make("foreign", waiting.id, { "paseo.parent-server-id": "remote" }), "create");
  await hook("agent.open.before", { request: { ...interactiveOpen, agentId: "background", reason: "create",
    labels: pendingChild.labels, background: true } });
  for (const reason of ["resume", "refresh", "import"] as const) await open(pendingChild, reason);
  rows.pop();
  const task = { title: "Implement", goal: "test", roleId: "backend" };
  const planned = await call(commander, root, plan, { operationId: "batch", tasks: [
    { ...task, taskId: "lead", allowLeadSpawn: true, isolation: "worktree", branchName: "swarm/lead-tree" },
    { ...task, taskId: "worker" },
  ] });
  assert.equal(planned.isError, undefined, planned.text ?? "");
  const native = async (result: typeof planned, id: string, parentAgentId: string, index = 0) => {
    const spec = (result.structuredContent as { dispatches: SwarmDispatch[] }).dispatches[index];
    const workspaceId = spec.kind === "worktree" ? id + "-tree" : root.workspaceId;
    assert.equal(Object.hasOwn(spec.createAgentParams, "metadata"), false);
    const request = { config: { provider: "codex", cwd }, env: {}, workspaceId, metadata: {} };
    assert.equal(await hook("agent.create.before", { request }), undefined);
    assert.deepEqual(request.metadata, {});
    assert.doesNotMatch(JSON.stringify(result), /swarm-create-nonce/);
    if (spec.kind === "worktree") worktrees.set(workspaceId, await mkdtemp(join(directory, "tree-")));
    return { ...make(id, parentAgentId, spec.createAgentParams.labels), workspaceId, cwd: worktrees.get(workspaceId) ?? directory };
  };
  const lead = await native(planned, "lead", root.id);
  const worker = await native(planned, "worker-1", root.id, 1);
  // Only the planner's labels reach this open. Parentage must come from
  // the host row, and a missing row cannot turn the worker into a Commander.
  delete worker.labels[PARENT_AGENT_ID_LABEL];
  assert.equal(await open(worker, "create"), undefined);
  rows.push(lead, worker);
  await hook("agent.create.after", { agent: lead });
  assert.equal(created.mock.callCount(), 1);
  await created.mock.calls[0].result;
  const leadOpen = await open(lead, "create");
  assert.deepEqual(names(leadOpen), [board, plan]);
  const leadPrompt = leadOpen!.appendSystemPrompt![0];
  assert.match(leadPrompt, /team_swarm_plan/);
  assert.match(leadPrompt, /主动拆细.*直派≤8个Helper/);
  assert.ok(leadPrompt.includes(`工作目录 \`${lead.cwd}\``));
  const normalizedLeadPrompt = leadPrompt.replace(lead.cwd, cwd);
  assert.ok(normalizedLeadPrompt.length <= 590, String(normalizedLeadPrompt.length));
  const workerOpen = await open(worker, "create");
  assert.deepEqual(names(workerOpen), [board]);
  assert.match(workerOpen!.appendSystemPrompt![0], /team_swarm_board/);
  assert.doesNotMatch(workerOpen!.appendSystemPrompt![0], /team_swarm_plan/);
  assert.deepEqual(names(await open(worker, "refresh")), [board]);
  for (const [action, expectedVersion, status] of [
    ["claim", 1, undefined], ["update", 2, "in_progress"], ["update", 3, "done"],
  ] as const) {
    const result = await call(workerOpen, worker, board, {
      action, taskId: "worker", operationId: "worker-" + expectedVersion, expectedVersion,
      ...(status && { status }), ...(status === "done" && { evidence: "verified" }),
    });
    assert.equal(result.isError, undefined, result.text ?? "");
  }
  const spoof = make("spoof", root.id, { ...lead.labels, [SWARM_LABEL_KEYS.dispatchId]: "wrong" });
  assert.deepEqual(names(await open(spoof)), []);
  const claimed = await call(leadOpen, lead, board, { action: "claim", operationId: "claim", expectedVersion: 1, taskId: "lead" });
  assert.equal(claimed.isError, undefined, claimed.text ?? "");
  const childPlan = await call(leadOpen, lead, plan, { operationId: "delegate", tasks: [
    { ...task, taskId: "helper", isolation: "worktree", branchName: "swarm/helper-tree" },
  ] });
  assert.equal(childPlan.isError, undefined, childPlan.text ?? "");
  const helper = await native(childPlan, "helper", lead.id);
  delete helper.labels[LABEL_KEYS.preset];
  rows.push(helper);
  const helperOpen = await open(helper, "create");
  assert.deepEqual(names(helperOpen), [board]);
  assert.match(helperOpen!.appendSystemPrompt![0], /Inherited from Root[\s\S]*向父 Lead 汇报/);
  scans.length = 0;
  assert.equal(await open({ ...helper, workspaceId: "other" }), undefined);
  assert.equal(await open({ ...helper, labels: { ...helper.labels, "paseo.parent-server-id": "remote" } }), undefined);
  await open(helper);
  const duplicatePlan = await call(commander, root, plan, {
    operationId: "duplicates", tasks: [{ ...task, taskId: "duplicate" }, { ...task, taskId: "sdk" }],
  });
  assert.equal(duplicatePlan.isError, undefined, duplicatePlan.text ?? "");
  const copies = await Promise.all(Array.from({ length: 20 }, (_, i) => native(duplicatePlan, "worker-dup-" + (i + 1), root.id)));
  rows.push(...copies);
  const opens = await Promise.all(copies.map(agent => open(agent, "create")));
  const winners = opens.filter(result => names(result)?.includes(board));
  assert.equal(winners.length, 1);
  assert.match(winners[0]!.appendSystemPrompt![0], /team_swarm_board/);
  const winner = copies[opens.indexOf(winners[0])];
  for (const [i, agent] of copies.entries()) {
    if (agent === winner) continue;
    assert.deepEqual(names(opens[i]) ?? [], []);
    assert.doesNotMatch(opens[i]?.appendSystemPrompt?.join("") ?? "", /team_swarm_|True Swarm/);
    assert.partialDeepStrictEqual(await call(commander, agent, board, { action: "read" }), {
      isError: true, structuredContent: { code: "FORBIDDEN_ROLE" },
    });
  }
  assert.deepEqual(names(await open(winner)), [board]);
  rows.splice(rows.indexOf(copies[0]), copies.length, winner);
  const sdk = (duplicatePlan.structuredContent as { dispatches: SwarmDispatch[] }).dispatches[1];
  const sdkRequest = { config: { provider: "codex", cwd }, workspaceId: root.workspaceId, metadata: { ...sdk.createAgentParams.labels } };
  const createSdk = async () => await hook("agent.create.before", { request: sdkRequest }) as typeof sdkRequest;
  const accepted = await createSdk();
  assert.ok(accepted.metadata[SWARM_METADATA_KEYS.createNonce]);
  const replay = await createSdk();
  assert.doesNotMatch(JSON.stringify(replay), /paseo-team-manager\.swarm-/);
  assert.equal(replay.metadata[METADATA_KEYS.roleId], "backend");
  assert.deepEqual(names(await open(make("copy", root.id, sdk.createAgentParams.labels), "create")), []);
  const sdkMember = { ...make("sdk", root.id), metadata: accepted.metadata };
  for (const metadata of [
    { ...accepted.metadata, [SWARM_METADATA_KEYS.createNonce]: "bad" },
    { ...accepted.metadata, "paseo-team-manager.swarm-launch-config-digest": "bad" },
  ]) {
    await assert.rejects(open({ ...sdkMember, metadata }, "create"), /SWARM_LAUNCH_MISMATCH/);
  }
  rows.push(sdkMember);
  assert.deepEqual(names(await open(sdkMember, "create")), [board]);
  fixture.updateSettings({ status: "ready", revision: "3", values: { ...active, autoArchiveStaleSubagents: true } });
  await hook("agent.turn.before", { agent: helper, turnId: "helper" });
  await hook("agent.turn.after", { agent: helper, turnId: "helper" });
  await Promise.all(turns.mock.calls.map(call => call.result));
  assert.equal(turns.mock.callCount(), 2);
  assert.deepEqual(scans, [root.id]);
  fixture.updateSettings({ status: "ready", revision: "4", values: configured });
  await changed.mock.calls.at(-1)!.result;
  assert.ok(cleared.mock.callCount() > 0);
  for (const agent of [root, lead, worker, helper]) assert.deepEqual(names(await open(agent)), [board]);
  assert.deepEqual(await open(ordinary), original);
  assert.equal((await call(commander, root, plan, { operationId: "late", tasks: [task] })).isError, true);
  await hook("agent.close.after", { agent: { ...worker, openSeq: -1 } });
  await hook("agent.archive.after", { agent: helper });
  assert.equal(ended.mock.callCount(), 0, "delayed events must respect the current open and live host row");
  closed.add(worker.id);
  closed.add(helper.id);
  await hook("agent.close.after", { agent: worker });
  await hook("agent.archive.after", { agent: helper });
  await Promise.all(ended.mock.calls.map(call => call.result));
  assert.deepEqual(ended.mock.calls.map(call => [call.arguments[1].id, call.arguments[2]]), [[worker.id, false], ["helper", true]]);
  await fixture.dispose();
  assert.equal(disposed.mock.callCount(), 1);
  assert.equal((await call(commander, root, board, { action: "read" })).isError, true);
  fixture = boot(active);
  for (const cache of ["cold", "warm"]) {
    const resumed = await open(root);
    assert.deepEqual(names(resumed), [board, plan], cache);
    assert.doesNotMatch(resumed!.appendSystemPrompt!.join(""), /排空/);
    assert.match(resumed!.appendSystemPrompt!.join(""), /高扇出.*每批≤32项/);
  }
  await fixture.dispose();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  fixture = boot();
  const draining = await open(root);
  assert.deepEqual(names(draining), [board]);
  assert.doesNotMatch(draining!.appendSystemPrompt!.join(""), /高扇出|每批≤32项|team_swarm_plan/);
  const read = await call(draining, root, board, { action: "read" });
  assert.partialDeepStrictEqual(read.structuredContent, { ok: true, status: "draining" });
  t.mock.timers.tick(31 * 60_000);
  fixture.updateSettings({ status: "ready", revision: "2", values: active });
  await changed.mock.calls.at(-1)!.result;
  const late = await open(root);
  assert.deepEqual(names(late), [board, plan]);
  assert.match(late!.appendSystemPrompt!.join(""), /排空中[\s\S]*team_swarm_plan.*pool.*newRun/);
  const blocked = await call(late, root, board, {
    action: "post", operationId: "late-post", messageKind: "finding", body: "pending",
  });
  assert.partialDeepStrictEqual(blocked.structuredContent, { ok: false, code: "RUN_DRAINING" });
  assert.match(blocked.text!, /team_swarm_plan.*newRun/);
  const more = await call(late, root, plan, { operationId: "more", tasks: [{ ...task, taskId: "more" }] });
  assert.partialDeepStrictEqual(more.structuredContent, { ok: true, status: "active",
    runId: (read.structuredContent as { runId: string }).runId });
  fixture.updateSettings({ status: "ready", revision: "3", values: configured });
  await changed.mock.calls.at(-1)!.result;
  const finished = await call(await open(lead), lead, board, {
    action: "update", operationId: "finish-lead", taskId: "lead", status: "done", expectedVersion: 2, evidence: "verified",
  });
  assert.equal(finished.isError, undefined, finished.text ?? "");
  const complete = await call(draining, root, board, {
    action: "complete_run", operationId: "finish", expectedVersion: (finished.structuredContent as { revision: number }).revision,
  });
  assert.partialDeepStrictEqual(complete.structuredContent, { ok: true, status: "completed" });
  assert.deepEqual(names(await open(root)), []);
  assert.equal(await open(helper), undefined);
  assert.equal(getWorkspaceTeamStateRpc.output.parse(await panel()).swarmBoard, undefined);
});
