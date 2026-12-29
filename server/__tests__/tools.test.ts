import { notifications } from "./test-helpers.ts";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolvePresetMembers } from "../../shared/catalog-defaults.ts";
import type { ProviderCatalogEntry, WorkspaceTeamAgent } from "../../shared/contracts.ts";
import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import { describeHostQaLanes } from "../../shared/freefall-qa.ts";
import { extractEmbeddedRosterOutput, RosterSnapshotSchema } from "../../shared/roster-timeline.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { SwarmRuntimeService, type SwarmDispatch } from "../swarm-runtime.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import type { RosterHistory } from "../roster-history.ts";
import {
  autoArchiveCommanderSubagents, createRoleCapacityLookup, createRosterTool, createUpdateMemberModelTool, handleArchiveStaleSubagents,
  handleReloadIdleSessions, listCommanderActiveChildren, listCommanderDriftedSubagents, resolveAgentLiveRosterSnapshot,
} from "../tools.ts";

const homeDir = "/Users/tester";
const cwd = `${homeDir}/project`;
const commander = {
  id: "commander", workspaceId: "workspace", cwd, parentAgentId: null, provider: "codex", title: "Commander",
  metadata: { [METADATA_KEYS.teamEnabled]: false }, background: false,
};
const currentCommander = { ...commander, status: "idle", labels: {}, metadata: { [METADATA_KEYS.teamEnabled]: true } };
const child = {
  ...commander, id: "backend", title: null, model: null, status: "idle" as const,
  labels: { [PARENT_AGENT_ID_LABEL]: commander.id, [LABEL_KEYS.role]: "backend" },
};

const catalog: ProviderCatalogEntry[] = [
  { provider: "codex", label: "Codex", enabled: true, status: "ready", defaultModeId: "plan", modes: [{ id: "plan", label: "Plan" }],
    models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }], controls: [] },
  { provider: "claude", label: "Claude", enabled: true, status: "ready", defaultModeId: null, modes: [],
    models: [{ id: "alternate", label: "Alternate", thinkingOptions: [] }], controls: [] },
];
const catalogCache = { ensureFreshDetailed: async () => ({ providers: catalog, fresh: true, unchanged: true }) };
const external = { workspaceId: "worktree-2", cwd: `${cwd}-worktree-2` };

function createHost({ children = [child], listError, current = currentCommander }: {
  children?: readonly Partial<HostAgent>[]; listError?: string; current?: Omit<typeof currentCommander, "metadata"> & { metadata: HostAgent["metadata"] };
} = {}): HostPaseoApi {
  let metadata: HostAgent["metadata"] = current.metadata;
  return {
    agents: {
      ref: (id: string) => ({
        refresh: async () => id === commander.id ? { agent: { ...current, metadata } } : null,
        setMetadata: async (patch: HostAgent["metadata"]) => { metadata = { ...metadata, ...patch }; },
      }),
      list: async () => {
        if (listError) throw new Error(listError);
        return { entries: children.map((agent) => ({ agent })), pageInfo: { nextCursor: null } };
      },
    },
  } as unknown as HostPaseoApi;
}

function idleHost(ids: string[], ref: (id: string) => { refresh?: () => Promise<unknown>; reload: () => Promise<void> }): HostPaseoApi {
  const agents = createHost({ children: ids.map((id) => ({ id, status: "idle" })) }).agents;
  return { agents: { list: agents.list, ref } } as unknown as HostPaseoApi;
}

test("idle reload rechecks each session and skips newly busy, closed, archived or background sessions", async () => {
  const latest: Record<string, Partial<HostAgent>> = {
    running: { status: "running" }, starting: { status: "initializing" }, closed: { status: "closed" },
    error: { status: "error" }, archived: { status: "idle", archivedAt: "2026-12-01T10:00:00.000Z" },
    background: { status: "idle", background: true }, ready: { status: "idle" },
  };
  const reloaded: string[] = [];
  const paseo = idleHost(Object.keys(latest), (id) => ({
    refresh: async () => ({ agent: { id, ...latest[id] } }),
    reload: async () => { reloaded.push(id); },
  }));
  assert.deepEqual(await handleReloadIdleSessions(paseo),
    { ok: true, reloadedCount: 1, skippedRunningCount: 2, failedCount: 0, error: null });
  assert.deepEqual(reloaded, ["ready"]);
});

test("idle reload fails closed when refresh is missing, empty or rejected", async () => {
  const ids = ["missing", "empty", "rejected"];
  const reloaded: string[] = [];
  const paseo = idleHost(ids, (id) => ({
    refresh: id === "missing" ? undefined : async () => {
      if (id === "rejected") throw new Error("refresh failed");
      return null;
    },
    reload: async () => { reloaded.push(id); },
  }));
  assert.deepEqual(await handleReloadIdleSessions(paseo),
    { ok: false, reloadedCount: 0, skippedRunningCount: 0, failedCount: 3, error: "无法确认会话仍为空闲。" });
  assert.deepEqual(reloaded, []);
});

test("idle reload continues after individual failures and reports only the first formatted error", async () => {
  const ids = ["first", "second", "third", "last"];
  const firstError = "  provider unavailable  ";
  const attempted: string[] = [];
  const paseo = idleHost(ids, (id) => ({
    refresh: async () => ({ agent: { id, status: "idle" } }),
    reload: async () => {
      attempted.push(id);
      if (id === "first") throw { content: firstError };
      if (id === "third") throw new Error("later failure");
    },
  }));
  assert.deepEqual(await handleReloadIdleSessions(paseo),
    { ok: false, reloadedCount: 2, skippedRunningCount: 0, failedCount: 2, error: firstError });
  assert.deepEqual(attempted, ids);
});

test("idle reload succeeds with no idle candidates and counts only busy sessions", async () => {
  const paseo = createHost({ children: [{ id: "busy", status: "running" }, { id: "closed", status: "closed" }] });
  assert.deepEqual(await handleReloadIdleSessions(paseo),
    { ok: true, reloadedCount: 0, skippedRunningCount: 1, failedCount: 0, error: null });
});

test("a later listing failure prevents any reload and returns zero counts", async () => {
  let pages = 0;
  const attempted: string[] = [];
  const paseo = { agents: {
    list: async () => {
      if (++pages === 2) throw new Error("listing failed");
      return { entries: [{ agent: child }, { agent: { id: "busy", status: "running" } }], pageInfo: { nextCursor: "more" } };
    },
    ref: (id: string) => ({ reload: async () => { attempted.push(id); } }),
  } } as unknown as HostPaseoApi;
  assert.deepEqual(await handleReloadIdleSessions(paseo),
    { ok: false, reloadedCount: 0, skippedRunningCount: 0, failedCount: 0, error: "listing failed" });
  assert.deepEqual(attempted, []);
});

test("the compact roster produces the same seven-member snapshot from tool and MCP envelopes", async () => {
  const paseo = createHost();
  const entries: Parameters<RosterHistory["record"]>[] = [];
  const tool = createRosterTool(() => DEFAULT_TEAM_SETTINGS, homeDir, undefined, {
    record: (...args) => { entries.push(args); },
  });
  const before = Date.now();
  const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
  const after = Date.now();
  assert.deepEqual(Object.keys(result).sort(), ["structuredContent", "text"]);
  const output = result.structuredContent as { presetName: string; members: object[] };
  assert.equal(Object.hasOwn(output, "resolvedMembers"), false);
  assert.equal(Object.hasOwn(output, "preset"), false);
  assert.equal(output.presetName, DEFAULT_TEAM_SETTINGS.presets[0].name);
  assert.equal(output.members.length, 7);
  assert.ok(output.members.every((member) => Object.hasOwn(member, "createAgentParams") && !Object.hasOwn(member, "rolePrompt")));

  assert.equal(entries.length, 1);
  const [[agentId, { startedAtMs, completedAtMs, snapshot }]] = entries;
  assert.equal(agentId, commander.id);
  assert.ok(before <= startedAtMs && startedAtMs <= completedAtMs && completedAtMs <= after);
  assert.deepEqual(RosterSnapshotSchema.parse(snapshot), snapshot);
  assert.deepEqual(extractEmbeddedRosterOutput(result).snapshot, snapshot);
  const embedded = extractEmbeddedRosterOutput({
    structuredContent: output, content: [{ type: "text", text: result.text }],
  });
  assert.deepEqual(RosterSnapshotSchema.parse(embedded.snapshot), snapshot);
  assert.equal(embedded.snapshot?.presetName, DEFAULT_TEAM_SETTINGS.presets[0].name);
  assert.deepEqual(embedded.snapshot?.members.map(({ roleId }) => roleId), DEFAULT_TEAM_SETTINGS.presets[0].members.map(({ roleId }) => roleId));
  assert.equal(snapshot.markdownText, result.text);
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.agents[0].roleId, "backend");
  assert.deepEqual(await resolveAgentLiveRosterSnapshot(paseo, commander.id, DEFAULT_TEAM_SETTINGS, homeDir, []), snapshot);
});

test("the roster tool and live fallback expose host lanes only when enabled, without guessing lock state", async (t) => {
  const paseo = createHost();
  const context = { notifications, agent: commander, paseo, signal: new AbortController().signal };
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  let settings = DEFAULT_TEAM_SETTINGS;
  const baseline = await createRosterTool(() => settings, homeDir, catalogCache).execute({}, context);
  for (const hostPlatform of ["darwin", "win32", "linux", "other"] as const) {
    const { rosterNote } = describeHostQaLanes(hostPlatform);
    const roster = createRosterTool(() => settings, homeDir, catalogCache, undefined, () => lock, hostPlatform);
    const live = () => resolveAgentLiveRosterSnapshot(paseo, commander.id, settings, homeDir, catalog, hostPlatform);
    settings = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled: false });
    assert.deepEqual(await roster.execute({}, context), baseline);
    const off = await live();
    assert.ok(off && !Object.hasOwn(off, "desktopQa"));
    assert.doesNotMatch(off.markdownText!, /hostPlatform|desktopQa|bsk\/Playwright/);

    settings = applyDesktopQaPatch(settings, { enabled: true });
    const result = await roster.execute({}, context);
    assert.ok(result.text?.includes(rosterNote));
    assert.partialDeepStrictEqual(result.structuredContent, {
      desktopQa: { hostPlatform, state: "idle", queueLength: 0 }, desktopQaDispatch: { count: 1 },
    });
    const snapshot = await live();
    assert.equal(snapshot?.desktopQa?.hostPlatform, hostPlatform);
    assert.ok(snapshot?.markdownText);
    assert.ok(snapshot.markdownText.includes(rosterNote));
    assert.match(snapshot.markdownText, /桌面占用未知/);
    assert.doesNotMatch(snapshot.markdownText, /派发计划|"state":"idle"/);
    assert.ok(!Object.hasOwn(snapshot.desktopQa!, "state"));
  }
});

test("an existing roster tool and live fallback follow Swarm activation and expiry across worktrees", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const children = [
    { ...child, id: "local", status: "running" as const },
    { ...child, id: "remote", ...external, status: "running" as const },
    { ...child, id: "starting", ...external, status: "initializing" as const },
    child,
  ];
  const paseo = createHost({ children });
  let settings = DEFAULT_TEAM_SETTINGS;
  const tool = createRosterTool(() => settings, homeDir, catalogCache);
  const read = async () => {
    const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
    const snapshot = extractEmbeddedRosterOutput(result).snapshot;
    assert.ok(snapshot);
    assert.deepEqual(await resolveAgentLiveRosterSnapshot(paseo, commander.id, settings, homeDir, catalog), snapshot);
    const expiresAt = 1_800_000_000_000 + 2 * 3_600_000;
    const active = settings.swarmMode?.enabled && Date.now() < expiresAt;
    assert.equal(snapshot.swarmExpiresAt, active ? new Date(expiresAt).toISOString() : undefined);
    const backend = snapshot.members.find(({ roleId }) => roleId === "backend");
    assert.ok(backend);
    assert.equal(backend.baseMaxConcurrency, 2);
    assert.equal(backend.idleCount, 1);
    return { text: result.text ?? "", running: backend.runningCount, limit: backend.maxConcurrency, slots: backend.availableSlots };
  };
  const baseline = await read();
  assert.doesNotMatch(baseline.text, /Swarm/);
  assert.partialDeepStrictEqual(baseline, { running: 3, limit: 2, slots: 0 });
  settings = { ...settings, swarmMode: buildSwarmModeTogglePatch(undefined, true, { multiplier: 8, durationHours: 2 }) };
  const active = await read();
  assert.partialDeepStrictEqual(active, { running: 3, limit: 16, slots: 13 });
  assert.match(active.text, /^## Swarm 并行模式\n.*倍率 ×8.*剩余约120分钟.*解除.*≤1.*扇出.*worktree.*Freefall=1/);
  assert.match(active.text, /并行上限 16（常规 2，Swarm 生效） · 运行中 3\/16 · 待命 1 · 剩余槽位 13/);
  t.mock.timers.tick(2 * 3_600_000);
  assert.deepEqual(await read(), baseline);
  assert.equal(settings.swarmMode?.enabled, true);
  children.splice(1, 2);
  assert.partialDeepStrictEqual(await read(), { running: 1, limit: 2, slots: 1 });
});

test("team_get_roster derives providers, actions, capacity and cleanup from the same post-scan Swarm scope", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const filter = buildSwarmModeTogglePatch(undefined, true, { providers: ["claude"], durationHours: 2 });
  const override = { ...filter, providerPolicy: "override" as const };
  let settings = { ...DEFAULT_TEAM_SETTINGS, swarmMode: filter };
  const paseo = createHost({ children: [
    { ...child, model: "old" }, { ...child, id: "warm", provider: "claude", model: "alternate" },
    { ...child, id: "busy", status: "running", model: "old" },
  ] });
  const list = paseo.agents.list;
  let duringScan: (() => void) | undefined;
  t.mock.method(paseo.agents, "list", async (options: Parameters<typeof list>[0]) => {
    if (options?.includeBackground) duringScan?.();
    return list(options);
  });
  const tool = createRosterTool(() => settings, homeDir, catalogCache);
  const read = async (edit?: () => void) => {
    duringScan = edit;
    const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
    const snapshot = extractEmbeddedRosterOutput(result).snapshot;
    assert.ok(snapshot);
    const output = result.structuredContent as { agents: WorkspaceTeamAgent[] };
    return { text: result.text ?? "", backend: snapshot.members[0], frontend: snapshot.members[1], agents: output.agents };
  };
  const filtered = await read();
  assert.match(filtered.text, /仅限提供商：claude/);
  assert.doesNotMatch(filtered.text, /Swarm 临时切至/);
  assert.partialDeepStrictEqual(filtered.backend, { provider: "codex", maxConcurrency: 2, availableSlots: 1 });
  assert.partialDeepStrictEqual(filtered.frontend, { provider: "claude", maxConcurrency: 8 });
  assert.partialDeepStrictEqual(filtered.agents[0], {
    syncStatus: "update-in-place", targetProviderModel: "codex/main",
    updateAgentParams: { agentId: child.id, settings: { model: "main" } }, createAgentParams: null,
  });
  const switched = await read(() => { settings = { ...settings, swarmMode: override }; });
  assert.match(switched.text, /临时改用提供商：claude/);
  assert.match(switched.text, /已将非 claude 角色临时切至 claude/);
  assert.match(switched.text, /后端开发.* · Swarm 临时切至 claude/);
  assert.match(switched.text, /backend\(superseded-provider\)/);
  assert.partialDeepStrictEqual(switched.backend, {
    provider: "claude", model: "alternate", swarmProviderOverridden: true, baseMaxConcurrency: 2, maxConcurrency: 8, availableSlots: 7,
  });
  assert.partialDeepStrictEqual(switched.agents[0], {
    syncStatus: "replace-provider", targetProviderModel: "claude/alternate", updateAgentParams: null,
    createAgentParams: { provider: "claude/alternate" },
  });
  assert.match(switched.agents[0].syncReason ?? "", /提供方已变更/);
  assert.equal(switched.agents[1].syncStatus, "in-sync");
  assert.partialDeepStrictEqual(switched.agents[2], { syncStatus: "replace-provider", updateAgentParams: null, createAgentParams: null });
  const retargeted = await read(() => { settings = { ...settings, swarmMode: { ...override, providers: ["codex"] } }; });
  assert.partialDeepStrictEqual(retargeted.backend, { provider: "codex", maxConcurrency: 8 });
  assert.deepEqual(retargeted.agents, filtered.agents);
  settings = { ...settings, swarmMode: override };
  const expired = await read(() => t.mock.timers.tick(7_200_000));
  assert.doesNotMatch(expired.text, /Swarm/);
  assert.deepEqual(expired.backend, filtered.backend);
  assert.deepEqual(expired.agents, filtered.agents);
  assert.match(expired.text, /warm\(superseded-provider\)/);
});

function catalogReplacementFixture() {
  const cache = createProviderCatalogCache(homeDir);
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    providers: ["codex"], providerPolicy: "override", durationHours: null,
  });
  const current = { ...currentCommander, metadata: {
    ...currentCommander.metadata,
    [METADATA_KEYS.memberOverrides]: { backend: { provider: "claude", model: "alternate" } },
  } };
  const children = [
    { ...child, id: "regular", provider: "claude", model: "alternate", updatedAt: "2026-11-01" },
    { ...child, id: "temporary", model: "main", updatedAt: "2026-11-02" },
  ];
  const base = createHost({ current, children });
  const archived: string[] = [];
  const refreshed: string[] = [];
  let entries = catalog;
  let invalidate!: () => void;
  const host = {
    offline: false,
    invalidate: () => invalidate(),
    onChildRefresh: async (count: number) => {
      if (count === 2) await replaceCodex();
    },
  };
  const paseo = {
    providers: {
      subscribe(callback: () => void) { invalidate = callback; return () => {}; },
      refresh: async () => { entries = [{ ...catalog[0], status: "unavailable" }, catalog[1]]; },
      snapshot: async () => {
        if (host.offline) throw new Error("catalog unavailable");
        return { entries, generatedAt: "2026-12-01" };
      },
      listControls: async () => ({ controls: [] }),
    },
    agents: {
      list: base.agents.list,
      ref: (id: string) => id === commander.id ? base.agents.ref(id) : {
        refresh: async () => {
          refreshed.push(id);
          await host.onChildRefresh(refreshed.length);
          return { agent: children.find(item => item.id === id) };
        },
        archive: async () => { archived.push(id); },
      },
    },
  } as unknown as HostPaseoApi;
  async function replaceCodex() {
    assert.equal(cache.getCachedProviders(cwd)[0].status, "ready");
    await cache.refresh(paseo, { cwd: "~/project//", forceRefresh: true });
    assert.equal(cache.getCachedProviders(cwd)[0].status, "unavailable");
  }
  return { cache, paseo, host, settings: { ...DEFAULT_TEAM_SETTINGS, swarmMode }, replaceCodex, archived, refreshed };
}

test("team_get_roster revokes the previous snapshot when a forced refresh replaces Codex during the child scan", async (t) => {
  const { cache, paseo, settings, replaceCodex } = catalogReplacementFixture();
  t.after(() => cache.dispose());
  const list = paseo.agents.list;
  t.mock.method(paseo.agents, "list", async (options: Parameters<typeof list>[0]) => {
    await replaceCodex();
    return list(options);
  }, { times: 1 });
  const result = await createRosterTool(() => settings, homeDir, cache).execute({}, {
    notifications, agent: commander, paseo, signal: new AbortController().signal,
  });
  const snapshot = extractEmbeddedRosterOutput(result).snapshot;
  assert.ok(snapshot);
  assert.partialDeepStrictEqual(snapshot.members[0], { provider: "claude", model: "alternate", maxConcurrency: 2, availableSlots: 2 });
  assert.equal(snapshot.members[0].swarmProviderOverridden, undefined);
  assert.match(result.text ?? "", /当前目录未确认可用 codex 模型/);
  assert.doesNotMatch(result.text ?? "", /Swarm 临时切至|Swarm 生效/);
});

test("team_get_roster keeps normal limits for caller fallbacks when the override catalog is empty", async () => {
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, providers: ["codex"], providerPolicy: "override",
  });
  const tool = createRosterTool(() => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }), homeDir);
  const result = await tool.execute({}, {
    notifications, agent: commander, paseo: createHost(), signal: new AbortController().signal,
  });
  assert.match(result.text ?? "", /当前目录未确认可用 codex 模型，暂保持原模型与常规上限/);
  assert.doesNotMatch(result.text ?? "", /已将非|Swarm 临时切至|Swarm 生效/);
  const snapshot = extractEmbeddedRosterOutput(result).snapshot;
  assert.ok(snapshot);
  assert.partialDeepStrictEqual(snapshot.members[0], { status: "fallback-caller", provider: "codex", maxConcurrency: 2 });
  assert.partialDeepStrictEqual(snapshot.members.find(member => member.roleId === "explorer"), {
    status: "fallback-caller", provider: "codex", maxConcurrency: 3,
  });
});

test("team_get_roster drops Swarm slots and the banner when disabled during the child scan", async (t) => {
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: null });
  let settings = { ...DEFAULT_TEAM_SETTINGS, swarmMode };
  const paseo = createHost({ children: [{ ...child, status: "running" }] });
  const list = paseo.agents.list;
  let started!: () => void, resume!: () => void;
  const scanning = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  t.mock.method(paseo.agents, "list", async (options: Parameters<typeof list>[0]) => {
    started();
    await paused;
    return list(options);
  });
  const tool = createRosterTool(() => settings, homeDir);
  const pending = tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
  await scanning;
  settings = { ...settings, swarmMode: buildSwarmModeTogglePatch(swarmMode, false) };
  resume();
  const result = await pending;
  const snapshot = extractEmbeddedRosterOutput(result).snapshot;
  assert.ok(snapshot);
  assert.doesNotMatch(result.text ?? "", /Swarm/);
  assert.match(result.text ?? "", /并行上限 2 · 运行中 1\/2 · 待命 0 · 剩余槽位 1/);
  assert.partialDeepStrictEqual(snapshot.members.find(({ roleId }) => roleId === "backend"),
    { baseMaxConcurrency: 2, maxConcurrency: 2, runningCount: 1, availableSlots: 1 });
});

test("a roster read crossing the Swarm deadline reports only the restored slots", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: 2 });
  t.mock.timers.tick(2 * 3_600_000 - 1);
  const paseo = createHost({ children: [child, { ...child, id: "second-idle" }] });
  const list = paseo.agents.list;
  // Two idle children trigger a second directory read for cleanup eligibility.
  t.mock.method(paseo.agents, "list", async (options: Parameters<typeof list>[0]) => {
    if (options?.includeBackground) t.mock.timers.tick(1);
    return list(options);
  });
  const tool = createRosterTool(() => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }), homeDir);
  const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
  assert.equal(Date.now(), swarmMode.expiresAt);
  assert.doesNotMatch(result.text ?? "", /Swarm/);
  assert.partialDeepStrictEqual(extractEmbeddedRosterOutput(result).snapshot?.members[0],
    { maxConcurrency: 2, availableSlots: 2, idleCount: 2 });
});

test("Swarm target 128 preserves the single desktop dispatch and can be manually disabled", async (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const context = { notifications, agent: commander, paseo: createHost({ children: [] }), signal: new AbortController().signal };
  let settings = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled: true });
  const roster = createRosterTool(() => settings, homeDir, catalogCache, undefined, lock, "darwin");
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    concurrencyMode: "target", targetConcurrency: 128, durationHours: null,
  });
  settings = { ...settings, swarmMode };
  const result = await roster.execute({}, context);
  assert.match(result.text ?? "", /^## Swarm 并行模式\n.*总上限 128，手动关闭/);
  const qa = extractEmbeddedRosterOutput(result).snapshot?.members.find(({ roleId }) => roleId === "qa");
  assert.partialDeepStrictEqual(qa, { baseMaxConcurrency: 3, maxConcurrency: 128, availableSlots: 128 });
  assert.equal(settings.desktopQA.maxDesktopConcurrency, 1);
  assert.partialDeepStrictEqual(result.structuredContent, { desktopQaDispatch: { count: 1 } });
  settings = { ...settings, swarmMode: buildSwarmModeTogglePatch(swarmMode, false) };
  const off = await roster.execute({}, context);
  assert.doesNotMatch(off.text ?? "", /Swarm/);
  assert.match(off.text ?? "", /`worktree` 隔离拉新分支传 `branchName`（基线 `baseBranch`），勿传 `branch`（仅 `checkout-branch` 用）。/);
  assert.partialDeepStrictEqual(extractEmbeddedRosterOutput(off).snapshot?.members.find(({ roleId }) => roleId === "qa"),
    { baseMaxConcurrency: 3, maxConcurrency: 3, availableSlots: 3 });
});

test("role capacity counts legacy and team members but charges role conflicts only to the shared pool", () => {
  const roleId = "backend";
  const capacity = createRoleCapacityLookup([
    { roleId, status: "running" },
    { roleId, status: "idle", sessionKind: "team-member" },
    { roleId, status: "running", sessionKind: "conflict" },
    { roleId, status: "idle", sessionKind: "conflict" },
  ], 3);
  assert.deepEqual(capacity({ roleId, maxConcurrency: 3 }), { runningCount: 1, idleCount: 1, availableSlots: 1 });
});

test("Swarm target shares 128 slots across roles, including out-of-scope QA and former preset members", async () => {
  const preset = DEFAULT_TEAM_SETTINGS.presets[0];
  const members = preset.members.map(member => member.roleId === "qa"
    ? { ...member, provider: "claude", model: "alternate" }
    : { ...member, provider: "codex", model: "main" });
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    concurrencyMode: "target", targetConcurrency: 128, providers: ["codex"], durationHours: null,
  });
  const values = { ...DEFAULT_TEAM_SETTINGS, presets: [{ ...preset, members }], swarmMode };
  const tool = createRosterTool(() => values, homeDir, catalogCache);
  const qa = { ...child, id: "qa", provider: "claude", model: "alternate", status: "running" as const,
    labels: { ...child.labels, [LABEL_KEYS.role]: "qa" } };
  const read = async (children: Partial<HostAgent>[]) => {
    const paseo = createHost({ children });
    const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
    const snapshot = extractEmbeddedRosterOutput(result).snapshot;
    assert.ok(snapshot?.swarmCapacity);
    assert.partialDeepStrictEqual(result.structuredContent, { swarmCapacity: snapshot.swarmCapacity, swarmExpiresAt: null });
    assert.equal(snapshot.swarmExpiresAt, null);
    assert.ok(snapshot.members.every(member => member.availableSlots <= snapshot.swarmCapacity!.totalAvailableSlots));
    return snapshot;
  };
  const spare = await read([qa, child]);
  assert.deepEqual(spare.swarmCapacity, {
    totalCap: 128, totalRunning: 1, totalIdle: 1, totalAvailableSlots: 127, capacityKnown: true,
  });
  for (const member of spare.members) {
    assert.partialDeepStrictEqual(member, member.roleId === "qa"
      ? { maxConcurrency: 3, availableSlots: 2 }
      : { maxConcurrency: 128, availableSlots: 127 });
  }
  const text = spare.markdownText ?? "";
  assert.match(text, /^## Swarm 并行模式\n.*总上限 128.*\n均衡按独立范围拆分，同类批量用fanout，可复用匹配的空闲成员。.*\n.*team_swarm_plan.*\nSwarm 总并发：运行中 1\/128 · 待命 1 · 剩余总槽位 127（本指挥下全部运行中子智能体合计不超过 128）/);
  assert.match(text, /运行中 0\/128 · 待命 1 · 剩余槽位 127（受 Swarm 总上限 128 约束，本轮复用\+新建合计不超过 127）/);
  assert.match(text, /### 团队成员\n调用 `create_agent` \/ `update_agent` 时未使用的可选字段（`settings` \/ `features` \/ `labels` \/ `modeId`）直接省略，禁止传 `null`。/);
  assert.match(text, /^## Swarm 并行模式\n.*create_workspace.*新分支传branchName勿传branch/);
  assert.doesNotMatch(text, /· 空闲/);

  const backends = Array.from({ length: 127 }, (_, i) => ({ ...child, id: `backend-${i}`, status: "running" as const }));
  const full = await read([...backends, qa]);
  assert.equal(full.swarmCapacity?.totalRunning, 128);
  assert.ok(full.members.every(member => member.availableSlots === 0));
  assert.match(full.markdownText ?? "", /运行中 1\/3 · 待命 0 · 剩余槽位 0（已达 Swarm 总并发上限 128，严禁再派发，请等完成回调）/);

  const previous = { ...child, ...external, id: "old", status: "initializing" as const,
    labels: { ...child.labels, [LABEL_KEYS.role]: "retired", [LABEL_KEYS.preset]: "old-preset" } };
  const over = await read([...backends, qa, previous]);
  assert.partialDeepStrictEqual(over.swarmCapacity, { totalRunning: 129, totalAvailableSlots: 0 });
  assert.ok(over.members.every(member => member.availableSlots === 0));
});

test("Swarm target reports unknown occupancy and no dispatch slots when the roster scan fails", async () => {
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { durationHours: null, concurrencyMode: "target" });
  const tool = createRosterTool(() => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }), homeDir);
  const result = await tool.execute({}, {
    notifications, agent: commander, paseo: createHost({ listError: "offline" }), signal: new AbortController().signal,
  });
  const snapshot = extractEmbeddedRosterOutput(result).snapshot;
  assert.equal(snapshot?.agentListError, "agent-list-unavailable");
  assert.deepEqual(snapshot.swarmCapacity, {
    totalCap: 16, totalRunning: 0, totalIdle: 0, totalAvailableSlots: 0, capacityKnown: false,
  });
  assert.ok(snapshot.members.every(member => member.availableSlots === 0));
  assert.match(result.text ?? "", /Swarm 总并发上限：16（子智能体列表读取失败，当前总占用未知，请重新查询后再派发）/);
  assert.doesNotMatch(result.text ?? "", /本轮复用\+新建|已达.*上限/);
});

test("a Commander scan rejects cancellation before and after a page read", async t => {
  const controller = new AbortController();
  const paseo = createHost();
  const list = paseo.agents.list;
  const read = t.mock.method(paseo.agents, "list", async (options: HostAgentListOptions) => {
    controller.abort();
    return list(options);
  });
  const scan = () => listCommanderActiveChildren(paseo, commander.id, controller.signal);
  await assert.rejects(scan(), { name: "AbortError" });
  await assert.rejects(scan(), { name: "AbortError" });
  assert.equal(read.mock.callCount(), 1);
});

for (const phase of ["second page", "cleanup scan"]) {
  test(`Swarm roster discards all counts on cancellation during the ${phase}`, async () => {
    const controller = new AbortController();
    const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 128,
    });
    const tool = createRosterTool(() => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }), homeDir, undefined, {
      record: () => assert.fail("canceled call was recorded"),
    });
    const firstPage = [{ agent: { ...child, status: "running" } }, { agent: closedHelper("closed") }];
    const cursors: (string | undefined)[] = [];
    const paseo = { agents: {
      ref: createHost().agents.ref,
      list: async ({ page }: HostAgentListOptions) => {
        cursors.push(page?.cursor);
        if (cursors.length === 1) {
          return { entries: firstPage, pageInfo: { nextCursor: phase === "second page" ? "more" : null } };
        }
        controller.abort();
        return { entries: [], pageInfo: { nextCursor: null } };
      },
    } } as unknown as HostPaseoApi;
    const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: controller.signal });
    assert.deepEqual(cursors, [undefined, phase === "second page" ? "more" : undefined]);
    const snapshot = extractEmbeddedRosterOutput(result).snapshot;
    assert.equal(snapshot?.agentListError, "agent-list-unavailable");
    assert.deepEqual(snapshot.agents, []);
    assert.deepEqual(snapshot.swarmCapacity, {
      totalCap: 128, totalRunning: 0, totalIdle: 0, totalAvailableSlots: 0, capacityKnown: false,
    });
    assert.ok(snapshot.members.every(member => member.availableSlots === 0));
    assert.match(result.text ?? "", /当前总占用未知/);
    assert.doesNotMatch(result.text ?? "", /运行中 \d+\/128|剩余总槽位|本轮复用\+新建/);
  });
}

test("a failed roster scan closes every role slot even without a shared Swarm target", async () => {
  const paseo = createHost({ listError: "offline" });
  for (const enabled of [false, true]) {
    const swarmMode = buildSwarmModeTogglePatch(undefined, enabled, { durationHours: null, concurrencyMode: "multiplier" });
    const tool = createRosterTool(() => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode }), homeDir);
    const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
    const snapshot = extractEmbeddedRosterOutput(result).snapshot;
    assert.equal(snapshot?.agentListError, "agent-list-unavailable");
    assert.equal(Object.hasOwn(snapshot, "swarmCapacity"), false);
    assert.ok(snapshot.members.every(member => member.availableSlots === 0));
    assert.equal(result.text?.match(/当前占用未知，请重新查询后再派发（可派槽位 0）/g)?.length, snapshot.members.length);
    assert.doesNotMatch(result.text ?? "", /运行中 \d+\/|剩余槽位|本轮复用\+新建|已达.*上限/);
  }
});

test("the default empty-catalog roster stays below 5,900 structured characters without live children", async () => {
  const agent = {
    ...commander, cwd: "/tmp/dev/projects/paseo-team-manager", workspaceId: "ws-local", provider: "antigravity", metadata: {},
  };
  const tool = createRosterTool(() => DEFAULT_TEAM_SETTINGS, homeDir);
  const result = await tool.execute({}, {
    notifications,
    agent, paseo: createHost({ children: [] }), signal: new AbortController().signal,
  });
  const snapshot = extractEmbeddedRosterOutput(result).snapshot;
  assert.equal(snapshot?.members.length, 7);
  assert.ok(snapshot.members.every(({ status }) => status === "fallback-caller"));
  const size = JSON.stringify(result.structuredContent).length;
  assert.equal(size, 5616);
  assert.ok(size < 5900, `Structured roster grew to ${size} characters`);
});

test("the refreshed Antigravity commander keeps the empty roster at 5,756 characters", async () => {
  const agent = {
    ...currentCommander, cwd: "/tmp/dev/projects/paseo-team-manager", workspaceId: "ws-local", provider: "antigravity", metadata: {},
  };
  const paseo = createHost({ children: [], current: agent });
  const result = await createRosterTool(() => DEFAULT_TEAM_SETTINGS, homeDir).execute({}, {
    notifications, agent, paseo, signal: new AbortController().signal,
  });
  const snapshot = extractEmbeddedRosterOutput(result).snapshot;
  assert.equal(snapshot?.members.length, 7);
  assert.ok(snapshot.members.every(({ provider, status }) => provider === "antigravity" && status === "fallback-caller"));
  assert.deepEqual(snapshot.agents, []);
  assert.doesNotMatch(JSON.stringify(result), /messageQueue|忙时合并指令/);
  const size = JSON.stringify(result.structuredContent).length;
  assert.equal(size, 5756);
  assert.ok(size < 5900);
});

test("roster normalizes quoted child labels returned by the host", async () => {
  const quotedLabels = { [`"${LABEL_KEYS.role}"`]: " Advisor ", [`'${LABEL_KEYS.preset}'`]: " audit " };
  const paseo = createHost({ children: [
    {
      ...child, id: "advisor-running", status: "running",
      labels: { ...quotedLabels, [PARENT_AGENT_ID_LABEL]: commander.id },
      metadata: { [METADATA_KEYS.presetId]: "stale-preset" },
    },
    { ...child, id: "advisor-idle", labels: { ...quotedLabels, [`"${PARENT_AGENT_ID_LABEL}"`]: commander.id } },
  ] });
  const tool = createRosterTool(() => DEFAULT_TEAM_SETTINGS, homeDir, catalogCache);
  const result = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
  const { agents } = result.structuredContent as { agents: WorkspaceTeamAgent[] };
  assert.deepEqual(agents.map(({ agentId, parentAgentId, roleId, presetId, isCommander }) => ({
    agentId, parentAgentId, roleId, presetId, isCommander,
  })), ["advisor-running", "advisor-idle"].map((agentId) => ({
    agentId, parentAgentId: commander.id, roleId: "advisor", presetId: "audit", isCommander: false,
  })));
  const advisor = extractEmbeddedRosterOutput(result).snapshot?.members.find(({ roleId }) => roleId === "advisor");
  assert.equal(advisor?.runningCount, 1);
  assert.equal(advisor?.idleCount, 1);
});

test("the roster counts busy children by canonical role across worktrees and excludes idle agents from the slot limit", async () => {
  const preset = DEFAULT_TEAM_SETTINGS.presets[0];
  const settings = { ...DEFAULT_TEAM_SETTINGS, presets: [{ ...preset, members: preset.members.map((member) => member.roleId === "backend" ? {
    ...member, roleId: "Backend", provider: "codex", model: "main",
    additionalModels: [{ provider: "claude", model: "alternate", thinkingOptionId: "", modeId: "", features: {} }],
  } : member) }] };
  const running = { ...child, id: "backend-running", status: "running" as const, model: "main" };
  const idle = { ...child, id: "backend-idle", provider: "claude", model: "alternate" };
  const initializing = {
    ...child, ...external, id: "backend-initializing", title: "[BACKEND #2] API",
    status: "initializing" as const, provider: "claude", model: "alternate",
    labels: { [PARENT_AGENT_ID_LABEL]: commander.id },
  };
  const tool = createRosterTool(() => settings, homeDir, catalogCache);
  const getResult = (children: readonly Partial<HostAgent>[]) => tool.execute({}, {
    notifications,
    agent: commander, paseo: createHost({ children }), signal: new AbortController().signal,
  });

  const spare = await getResult([running, idle]);
  const backend = extractEmbeddedRosterOutput(spare).snapshot?.members.find(({ roleId }) => roleId === "Backend");
  assert.equal(backend?.maxConcurrency, 2);
  assert.equal(backend?.runningCount, 1);
  assert.equal(backend?.idleCount, 1);
  assert.equal(backend?.availableSlots, 1);
  assert.match(spare.text ?? "", /^  并行上限 2 · 运行中 1\/2 · 待命 1 · 剩余槽位 1（本轮复用\+新建合计不超过 1）$/m);
  assert.match(spare.text ?? "", /^待命（idle）不占并行上限。每角色仅留最新 1 个健康 idle.*多余副本.*已合入.*已关闭.*archive_agent/m);
  assert.doesNotMatch(spare.text ?? "", /可归档|无需每次任务完成后归档/);

  const full = await getResult([running, idle, initializing,
    { ...running, id: "unrelated", labels: { [PARENT_AGENT_ID_LABEL]: "other" } },
    { ...running, id: "archived", archivedAt: "2026-12-01T08:00:00Z" },
    { ...running, id: "background", background: true },
    { ...running, id: "closed", status: "closed" },
  ]);
  const snapshot = extractEmbeddedRosterOutput(full).snapshot;
  const structured = full.structuredContent as Pick<NonNullable<typeof snapshot>, "members" | "agents">;
  assert.equal(snapshot?.members[0].runningCount, 2);
  assert.equal(snapshot?.members[0].idleCount, 1);
  assert.equal(snapshot?.members[0].availableSlots, 0);
  assert.equal(structured.members[0].availableSlots, 0);
  assert.equal(snapshot?.members[1].availableSlots, 2);
  assert.equal(snapshot?.agents.length, 3);
  const remote = snapshot?.agents.find(({ agentId }) => agentId === initializing.id);
  assert.equal(remote?.agentWorkspaceId, external.workspaceId);
  assert.equal(remote?.cwd, external.cwd);
  assert.equal(remote?.isExternalWorktree, true);
  assert.match(full.text ?? "", /^  并行上限 2 · 运行中 2\/2 · 待命 1 · 剩余槽位 0（已达并行上限，严禁再派发，请等完成回调）$/m);
  assert.match(full.text ?? "", /^  并行上限 2 · 运行中 0\/2 · 待命 0 · 剩余槽位 2（本轮复用\+新建合计不超过 2）$/m);
  assert.ok(full.text?.includes(`worktree \`${external.cwd}\``));
});

test("the roster shows one DevOps slot and three QA slots and omits the retention reminder without idle children", async () => {
  const paseo = createHost({ children: [{
    ...child,
    id: "devops-running",
    status: "running",
    labels: { ...child.labels, [LABEL_KEYS.role]: "devops" },
  }] });
  const tool = createRosterTool(() => DEFAULT_TEAM_SETTINGS, homeDir, catalogCache);
  const { text = "" } = await tool.execute({}, { notifications, agent: commander, paseo, signal: new AbortController().signal });
  assert.match(text, /^- .*`devops`，常驻.*\n  并行上限 1 · 运行中 1\/1 · 待命 0 · 剩余槽位 0（已达并行上限，严禁再派发，请等完成回调）$/m);
  assert.match(text, /^- .*`qa`，按需.*\n  并行上限 3 · 运行中 0\/3 · 待命 0 · 剩余槽位 3（本轮复用\+新建合计不超过 3）$/m);
  assert.doesNotMatch(text, /待命（idle）不占并行上限/);
});

test("busy children are skipped on reopen and defer both kinds of sync in the roster and update tool", async () => {
  const children = [
    { ...child, id: "busy-update", status: "running" as const, model: "old" },
    { ...child, ...external, id: "busy-replace", status: "initializing" as const, provider: "claude", model: "alternate" },
    { ...child, id: "idle-update", model: "old" },
  ];
  const paseo = createHost({ children });
  const getSettings = () => DEFAULT_TEAM_SETTINGS;
  const preset = getSettings().presets[0];
  const { resolved } = resolvePresetMembers(preset, catalog);
  const openPlan = await listCommanderDriftedSubagents(paseo, commander.id, resolved, preset.id);
  assert.deepEqual(openPlan.map(({ agentId }) => agentId), ["idle-update"]);

  const context = { notifications, agent: commander, paseo, signal: new AbortController().signal };
  const roster = await createRosterTool(getSettings, homeDir, catalogCache).execute({}, context);
  const update = await createUpdateMemberModelTool(getSettings, homeDir, catalogCache)
    .execute({ roleId: "backend", provider: "codex/main" }, context);
  for (const [result, field] of [[roster, "agents"], [update, "affectedAgents"]] as const) {
    assert.equal(result.isError, undefined);
    const text = result.text ?? "";
    const output = result.structuredContent as Record<typeof field, {
      agentId: string; syncStatus: string; updateAgentParams: unknown; createAgentParams: unknown;
    }[]>;
    const busy = output[field].filter(({ agentId }) => agentId.startsWith("busy-"));
    assert.deepEqual(busy.map(({ syncStatus, updateAgentParams, createAgentParams }) =>
      [syncStatus, updateAgentParams, createAgentParams]), [
      ["update-in-place", null, null], ["replace-provider", null, null],
    ]);
    assert.deepEqual(output[field].find(({ agentId }) => agentId === "idle-update")?.updateAgentParams,
      { agentId: "idle-update", settings: { model: "main" } });
    assert.equal(text.match(/运行中（待本轮完成后再同步，切勿中途变更）/g)?.length, 2);
    assert.equal(text.match(/`update_agent` 参数/g)?.length, 1);
    assert.doesNotMatch(text, /`create_agent` 参数|"modeId"/);
    assert.match(text, /空闲漂移实例.*\n运行中漂移实例.*\n仅按实际任务需求新建替代会话，勿 1:1 克隆多个旧会话/);
    assert.ok(text.includes(`worktree \`${external.cwd}\``));
  }
});

test("live roster reports a missing agent or a degraded agent listing", async () => {
  const paseo = createHost({ listError: "List unavailable" });
  assert.equal(await resolveAgentLiveRosterSnapshot(paseo, "missing", DEFAULT_TEAM_SETTINGS, homeDir, []), null);
  const snapshot = await resolveAgentLiveRosterSnapshot(paseo, commander.id, DEFAULT_TEAM_SETTINGS, homeDir, []);
  assert.deepEqual(snapshot?.agents, []);
  assert.equal(snapshot?.agentListError, "agent-list-unavailable");
  assert.match(snapshot?.markdownText ?? "", /读取子智能体列表失败/);
  assert.doesNotMatch(JSON.stringify(snapshot), /List unavailable/);
});

test("canceled roster executions leave no historical snapshot", async () => {
  const tool = createRosterTool(() => DEFAULT_TEAM_SETTINGS, homeDir, undefined, {
    record: () => assert.fail("canceled call was recorded"),
  });
  const controller = new AbortController();
  controller.abort();
  const result = await tool.execute({}, { notifications, agent: commander, paseo: createHost(), signal: controller.signal });
  assert.ok(result.text);
});

const closedHelper = (id: string, updatedAt = "2020-01-01T00:00:00Z") => ({
  ...child, id, updatedAt, status: "closed" as const, labels: { [PARENT_AGENT_ID_LABEL]: commander.id },
});

test("canceling archive scans during planning or the last child check stops without reporting a failure", async () => {
  for (const phase of ["plan", "descendants"]) {
    const controller = new AbortController();
    const target = closedHelper("old");
    const archived: string[] = [];
    const paseo = { agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === commander.id ? currentCommander : target }),
        archive: async () => { archived.push(id); },
      }),
      list: async ({ filter }: HostAgentListOptions) => {
        const parentId = filter?.labels?.[PARENT_AGENT_ID_LABEL];
        if (parentId === (phase === "plan" ? commander.id : target.id)) controller.abort();
        return { entries: [{ agent: target }], pageInfo: { nextCursor: null } };
      },
    } } as unknown as HostPaseoApi;
    const result = await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, DEFAULT_TEAM_SETTINGS, homeDir,
      { signal: controller.signal });
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(archived, []);
    assert.partialDeepStrictEqual(result, { ok: true, failedCount: 0, archivedCount: 0, error: null });
  }
});

test("auto archive honors grace and model resolution, preserving the active worktree, errors, locks and title-only roles", async () => {
  const children = [
    closedHelper("old"), closedHelper("recent", new Date().toISOString()), closedHelper("locked"),
    { ...child, id: "best", model: "main", updatedAt: "2020-01-01" },
    { ...child, id: "replacement", provider: "claude", model: "alternate", updatedAt: "2021-01-01" },
    { ...child, id: "parallel", model: "old", updatedAt: "2022-01-01" },
    { ...child, id: "title", title: "[backend] #3", labels: { [PARENT_AGENT_ID_LABEL]: commander.id } },
    { ...child, id: "branch", ...external }, { ...child, id: "busy", status: "running" as const },
    { ...child, id: "error", status: "error" as const },
  ];
  const base = createHost({ children });
  const archived: string[] = [];
  const paseo = { agents: {
    list: base.agents.list,
    ref: (id: string) => id === commander.id ? base.agents.ref(id) : {
      refresh: async () => ({ agent: children.find((item) => item.id === id) }),
      archive: async () => { archived.push(id); },
    },
  } } as unknown as HostPaseoApi;
  const settings = DEFAULT_TEAM_SETTINGS;
  const options = { catalogCache: { ensureFresh: async () => catalog.slice(0, 1) }, protectedAgentIds: new Set(["locked"]) };
  for (const inactive of [{ ...settings, enabled: false }, { ...settings, autoArchiveStaleSubagents: false }]) {
    await autoArchiveCommanderSubagents(paseo, commander.id, inactive, homeDir, options);
  }
  assert.deepEqual(archived, []);
  assert.deepEqual(await autoArchiveCommanderSubagents(paseo, commander.id, settings, homeDir, options), {
    ok: true, archivedCount: 3, keptWarmCount: 1, skippedBusyCount: 1, skippedWorktreeCount: 1, failedCount: 0, error: null,
  });
  assert.deepEqual(archived.sort(), ["old", "parallel", "replacement"]);
  const roster = await createRosterTool(() => settings, homeDir, options.catalogCache).execute({}, {
    notifications,
    agent: commander, paseo, signal: new AbortController().signal,
  });
  assert.match(roster.text!.split("\n").at(-1)!, /可归档 5 个.*recent\(closed\).*parallel\(surplus-idle\).*replacement\(superseded-provider\)/);
});

test("auto archive keeps the Swarm target while fresh and replans if the catalog expires before the write", async (t) => {
  const children = [
    { ...child, model: "main", updatedAt: "2026-11-02" },
    { ...child, id: "warm", provider: "claude", model: "alternate", updatedAt: "2026-11-01" },
  ];
  const base = createHost({ children });
  const archived: string[] = [];
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  let invalidate!: () => void;
  let offline = false;
  let reads = 0;
  const paseo = {
    providers: {
      subscribe(callback: () => void) { invalidate = callback; return () => {}; },
      snapshot: async () => {
        if (offline) throw new Error("catalog unavailable");
        return { entries: catalog, generatedAt: "2026-12-01" };
      },
      listControls: async () => ({ controls: [] }),
    },
    agents: {
      list: base.agents.list,
      ref: (id: string) => id === commander.id ? base.agents.ref(id) : {
        refresh: async () => {
          if (offline && ++reads === 2) invalidate();
          return { agent: children.find(item => item.id === id) };
        },
        archive: async () => { archived.push(id); },
      },
    },
  } as unknown as HostPaseoApi;
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { providers: ["claude"], providerPolicy: "override", durationHours: null });
  const archive = () => autoArchiveCommanderSubagents(paseo, commander.id, { ...DEFAULT_TEAM_SETTINGS, swarmMode }, homeDir, { catalogCache: cache });
  assert.equal((await archive()).ok, true);
  assert.deepEqual(archived, [child.id]);
  archived.length = 0;
  offline = true;
  assert.partialDeepStrictEqual(await archive(), { ok: true, keptWarmCount: 1, archivedCount: 1 });
  assert.deepEqual(archived, ["warm"]);
});

for (const mode of ["auto", "manual"]) {
  test(`${mode} archive keeps temporary Codex when the recovered catalog commits before the old read returns`, async (t) => {
    const { cache, paseo, host, settings, archived, refreshed } = catalogReplacementFixture();
    t.after(() => cache.dispose());
    host.onChildRefresh = async () => {};
    let start!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    t.mock.method(paseo.providers, "snapshot", async () => {
      start();
      await blocked;
      return { entries: [catalog[1]], generatedAt: "2026-12-01" };
    }, { times: 1 });

    const options = { catalogCache: cache };
    const pending = mode === "auto"
      ? autoArchiveCommanderSubagents(paseo, commander.id, settings, homeDir, options)
      : handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, settings, homeDir, options);
    await started;
    host.invalidate();
    await cache.refresh(paseo, { cwd });
    assert.equal(cache.getCachedProviders(cwd)[0].status, "ready");
    resume();

    assert.partialDeepStrictEqual(await pending, { ok: true, archivedCount: 1, keptWarmCount: 1, failedCount: 0 });
    assert.deepEqual(archived, ["regular"]);
    assert.deepEqual(refreshed, ["regular", "regular", "regular"]);
  });

  for (const invalidateAgain of [false, true]) {
    const scenario = invalidateAgain ? "vetoes a second catalog change" : "keeps the recovered Codex session";
    test(`${mode} archive replans once on catalog recovery and ${scenario}`, async (t) => {
      const { cache, paseo, host, settings, archived, refreshed } = catalogReplacementFixture();
      t.after(() => cache.dispose());
      await cache.refresh(paseo, { cwd });
      host.invalidate();
      host.offline = true;
      host.onChildRefresh = async (count) => {
        if (count === 2) {
          // Recover in the same epoch at the last check before archiving Codex.
          host.offline = false;
          await cache.refresh(paseo, { cwd });
        }
        if (count === 4 && invalidateAgain) host.invalidate();
      };
      const planFreshness: boolean[] = [];
      const ensureFreshDetailed = cache.ensureFreshDetailed;
      cache.ensureFreshDetailed = async (api, options) => {
        const read = await ensureFreshDetailed(api, options);
        planFreshness.push(read.fresh);
        return read;
      };
      const options = { catalogCache: cache };
      const result = mode === "auto"
        ? await autoArchiveCommanderSubagents(paseo, commander.id, settings, homeDir, options)
        : await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, settings, homeDir, options);
      assert.deepEqual(planFreshness, [false, true]);
      assert.deepEqual(refreshed, invalidateAgain
        ? ["temporary", "temporary", "regular", "regular"]
        : ["temporary", "temporary", "regular", "regular", "regular"]);
      assert.deepEqual(archived, invalidateAgain ? [] : ["regular"]);
      assert.partialDeepStrictEqual(result, { ok: true, archivedCount: archived.length, keptWarmCount: 1, failedCount: 0 });
    });
  }

  test(`${mode} archive replans when a forced refresh replaces the snapshot before the idle write`, async (t) => {
    const { cache, paseo, settings, archived, refreshed } = catalogReplacementFixture();
    t.after(() => cache.dispose());
    const options = { catalogCache: cache };
    const result = mode === "auto"
      ? await autoArchiveCommanderSubagents(paseo, commander.id, settings, homeDir, options)
      : await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, settings, homeDir, options);
    assert.partialDeepStrictEqual(result, { ok: true, archivedCount: 1, keptWarmCount: 1, failedCount: 0 });
    assert.deepEqual(refreshed, ["regular", "regular", "temporary", "temporary", "temporary"]);
    assert.deepEqual(archived, ["temporary"]);
  });

  for (const change of ["expiry", "disable", "providers", "policy", "second change"]) {
    test(`${mode} archive rechecks idle choices and replans at most once on Swarm ${change}`, async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
      const initial = buildSwarmModeTogglePatch(undefined, true, {
        providers: ["codex"], providerPolicy: "override", durationHours: 2,
      });
      let swarmMode = initial;
      const getSettings = () => ({ ...DEFAULT_TEAM_SETTINGS, swarmMode });
      const current = { ...currentCommander, metadata: {
        ...currentCommander.metadata,
        [METADATA_KEYS.memberOverrides]: { backend: { provider: "claude", model: "alternate" } },
      } };
      const children = [
        { ...child, id: "regular", provider: "claude", model: "alternate", updatedAt: "2026-11-01" },
        { ...child, id: "temporary", model: "main", updatedAt: "2026-11-02" },
      ];
      const base = createHost({ current, children });
      const archived: string[] = [];
      const refreshed: string[] = [];
      let plans = 0;
      const options = { catalogCache: { ensureFreshDetailed: async () => {
        plans++;
        return { providers: catalog, fresh: true, unchanged: true };
      } } };
      const paseo = { agents: {
        list: base.agents.list,
        ref: (id: string) => id === commander.id ? base.agents.ref(id) : {
          refresh: async () => {
            refreshed.push(id);
            if (change === "second change") {
              // Veto the original plan before checking descendants, then veto the new plan at the final refresh.
              if (refreshed.length === 1) swarmMode = buildSwarmModeTogglePatch(initial, false);
              if (refreshed.length === 3) swarmMode = initial;
            } else if (refreshed.length === 2) {
              assert.equal(id, "regular");
              if (change === "expiry") t.mock.timers.tick(7_200_000);
              if (change === "disable") swarmMode = buildSwarmModeTogglePatch(initial, false);
              if (change === "providers") swarmMode = { ...initial, providers: ["claude"] };
              if (change === "policy") swarmMode = { ...initial, providerPolicy: "filter" };
            }
            return { agent: children.find(item => item.id === id) };
          },
          archive: async () => { archived.push(id); },
        },
      } } as unknown as HostPaseoApi;
      const result = mode === "auto"
        ? await autoArchiveCommanderSubagents(paseo, commander.id, getSettings, homeDir, options)
        : await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, getSettings, homeDir, options);
      assert.equal(plans, 2);
      assert.deepEqual(refreshed, change === "second change"
        ? ["regular", "temporary", "temporary"] : ["regular", "regular", "temporary", "temporary", "temporary"]);
      assert.deepEqual(archived, change === "second change" ? [] : ["temporary"]);
      assert.deepEqual(result, {
        ok: true, archivedCount: archived.length, keptWarmCount: 1, skippedBusyCount: 0, skippedWorktreeCount: 0,
        failedCount: 0, error: null,
      });
    });
  }
}

test("archive workers recheck changing statuses, worktrees, ownership and newly acquired locks right before archiving", async () => {
  const changes: Record<string, Partial<HostAgent>> = {
    "now-busy": { status: "running" }, "now-starting": { status: "initializing" }, "now-archived": { archivedAt: "2026-01-01" },
    "now-background": { background: true }, "now-broken": { status: "error" }, "now-open": { status: "idle" },
    "new-parent": { labels: { [PARENT_AGENT_ID_LABEL]: "other" } }, "now-locked": {}, "unchanged": {}, "missing": {}, "rejected": {},
  };
  const children = [
    ...Object.keys(changes).map((id) => closedHelper(id)),
    { ...child, id: "warm", updatedAt: "2022-01-01" }, { ...child, id: "moved", updatedAt: "2020-01-01" },
    { ...child, id: "updated", updatedAt: "2021-01-01" },
  ];
  changes.moved = external;
  changes.updated = { updatedAt: "2023-01-01" };
  const base = createHost({ children });
  const protectedIds = new Set<string>();
  const archived: string[] = [];
  const paseo = { agents: {
    list: base.agents.list,
    ref: (id: string) => id === commander.id ? base.agents.ref(id) : {
      refresh: async () => {
        if (id === "now-locked") protectedIds.add(id);
        if (id === "missing") return null;
        if (id === "rejected") throw new Error("unavailable");
        return { agent: { ...children.find((item) => item.id === id), ...changes[id] } };
      },
      archive: async () => { archived.push(id); },
    },
  } } as unknown as HostPaseoApi;
  const output = await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, DEFAULT_TEAM_SETTINGS, homeDir,
    { getProtectedAgentIds: () => new Set(protectedIds) });
  assert.deepEqual(output, {
    ok: true, archivedCount: 1, keptWarmCount: 1, skippedBusyCount: 2, skippedWorktreeCount: 1, failedCount: 0, error: null,
  });
  assert.deepEqual(archived, ["unchanged"]);
});

test("archive workers cap concurrency at six and isolate failures, reporting the first formatted error", async () => {
  const children = Array.from({ length: 40 }, (_, i) => closedHelper(String(i)));
  const attempted = new Set<string>();
  let active = 0;
  let peak = 0;
  const paseo = { agents: {
    list: createHost({ children }).agents.list,
    ref: (id: string) => ({
      refresh: async () => ({ agent: closedHelper(id) }),
      archive: async () => {
        attempted.add(id);
        peak = Math.max(peak, ++active);
        await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        if (id === "0") throw { content: "first failure" };
        if (id === "20") throw new Error("later failure");
      },
    }),
  } } as unknown as HostPaseoApi;
  assert.deepEqual(await handleArchiveStaleSubagents(paseo, {}, DEFAULT_TEAM_SETTINGS, homeDir), {
    ok: false, archivedCount: 38, keptWarmCount: 0, skippedBusyCount: 0, skippedWorktreeCount: 0, failedCount: 2, error: "first failure",
  });
  assert.equal(attempted.size, 40);
  assert.equal(peak, 6);
});

test("12 idle reloads run in two concurrent waves with six workers", async () => {
  const ids = Array.from({ length: 12 }, (_, n) => String(n));
  let active = 0, peak = 0;
  const host = idleHost(ids, id => ({
    refresh: async () => ({ agent: { id, status: "idle" } }),
    reload: async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
    },
  }));
  assert.equal((await handleReloadIdleSessions(host)).reloadedCount, 12);
  assert.equal(peak, 6);
});

test("stuck refresh, reload or archive is bounded, redacted and never resumed into a late mutation", async () => {
  const options = { concurrency: 2, timeoutMs: 15 };
  for (const operation of ["refresh", "reload", "archive"]) {
    const ids = ["private-frozen", "next", "last"];
    const done: string[] = [];
    let resume!: () => void;
    const stuck = new Promise<void>(resolve => { resume = resolve; });
    const ref = (id: string) => ({
      refresh: async () => {
        if (id === ids[0] && operation === "refresh") await stuck;
        return { agent: operation === "archive" ? closedHelper(id) : { id, status: "idle" } };
      },
      archive: async () => { if (id === ids[0]) return stuck; done.push(id); },
      reload: async () => { if (id === ids[0]) return stuck; done.push(id); },
    });
    const result = operation === "archive"
      ? await handleArchiveStaleSubagents({ agents: { list: createHost({ children: ids.map(id => closedHelper(id)) }).agents.list,
          ref } } as unknown as HostPaseoApi, {}, DEFAULT_TEAM_SETTINGS, homeDir, options)
      : await handleReloadIdleSessions(idleHost(ids, ref), options);
    resume();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(result.failedCount, 1);
    assert.match(result.error!, new RegExp(operation + " 超时"));
    assert.doesNotMatch(result.error!, /private/);
    assert.deepEqual(done, ids.slice(1));
  }
});

test("queue text distinguishes a pause, a short wait, dispatching only and missing support without changing capacity", async () => {
  const ids = ["paused", "young", "dispatching", "unsupported", "failed"];
  const children = ids.map(id => ({ ...child, id, status: "initializing" as const }));
  const { agents } = createHost({ children });
  const paseo = { agents: {
    list: agents.list,
    ref: (id: string) => {
      if (id === commander.id) return agents.ref(id);
      const refresh = async () => ({ agent: children.find(child => child.id === id) });
      if (id === "unsupported") return { refresh };
      return { refresh, queue: { list: () => {
        if (id === "failed") throw new Error("PRIVATE-FAILURE");
        return { held: id !== "dispatching", items: id === "paused" ? [] : [{
          state: id === "young" ? "queued" : "dispatching", sender: { kind: "user" },
          text: "PRIVATE-BODY", enqueuedAt: new Date().toISOString(),
        }] };
      } } };
    },
  } } as unknown as HostPaseoApi;
  const roster = createRosterTool(() => DEFAULT_TEAM_SETTINGS, homeDir, catalogCache);
  const result = await roster.execute({}, { agent: commander, notifications, paseo, signal: new AbortController().signal });
  const snapshot = extractEmbeddedRosterOutput(result).snapshot!;
  assert.equal(snapshot.agentListError, null);
  assert.deepEqual(snapshot.agents.map(a => a.messageQueue?.dispatchingCount ?? a.messageQueue), [0, 0, 1, null, null]);
  assert.ok(snapshot.agents.every(a => a.syncStatus === snapshot.agents[0].syncStatus));
  assert.equal(snapshot.members.find(m => m.roleId === "backend")?.runningCount, ids.length);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.deepEqual(result.text!.split("\n").filter(line => line.startsWith("  消息")), [
    "  消息队列已暂停", "  消息排队 1（指挥 0、人类 1），最早等待 <1 分钟，队列已暂停",
    "  消息队列状态未知", "  消息队列状态未知",
  ]);
  assert.equal(result.text!.match(/忙时合并指令/g)?.length, 1);
});

test("Root cleanup archives Helper leaves first and rechecks desktop, task, pending and worktree protection", async t => {
  const directory = await mkdtemp(join(tmpdir(), "team-archive-"));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const values = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "main" })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { durationHours: null, concurrencyMode: "target", targetConcurrency: 8 }),
  };
  delete values.swarmMode.autoDispatch;
  delete values.swarmMode.peerWake;
  const runtime = new SwarmRuntimeService({
    directory, homeDir, catalogCache, isReady: () => true, getSettings: () => values,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const rows: Partial<HostAgent>[] = [
    { ...currentCommander, status: "idle" }, closedHelper("desktop"), closedHelper("retained"),
    { ...closedHelper("queued"), nextTurnPending: true }, closedHelper("old"),
  ];
  const archived: string[] = [];
  const paseo = { workspaces: { ref: (id: string) => ({ refresh: async () => ({
    id, workspaceDirectory: directory, workspaceKind: "worktree", parentWorkspaceId: commander.workspaceId, branch: "swarm/branch",
  }) }) }, agents: {
    list: async () => ({ entries: rows.map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
    ref: (id: string) => ({
      address: { serverId: "local" }, refresh: async () => ({ agent: rows.find(row => row.id === id) }),
      archive: async () => { archived.push(id); rows.splice(rows.findIndex(row => row.id === id), 1); },
    }),
  } } as unknown as HostPaseoApi;
  const task = { roleId: "backend", title: "Implement", goal: "test" };
  const plan = await runtime.planDispatch(paseo, currentCommander, { operationId: "batch", tasks: [
    { ...task, taskId: "lead", allowLeadSpawn: true },
    { ...task, taskId: "active" }, { ...task, taskId: "branch", isolation: "worktree", branchName: "swarm/branch" },
  ] });
  if (!plan.ok) assert.fail(plan.code);
  const attach = async (spec: SwarmDispatch, parent: Partial<HostAgent> & Pick<HostAgent, "id" | "status">) => {
    const workspaceId = spec.kind === "worktree" ? "worktree" : commander.workspaceId;
    const { labels } = spec.createAgentParams;
    assert.equal(Object.hasOwn(spec.createAgentParams, "metadata"), false);
    const agent = {
      ...closedHelper(spec.taskId), cwd: directory, workspaceId, parentAgentId: parent.id, status: "idle" as HostAgent["status"], metadata: {},
      labels: { ...labels, [PARENT_AGENT_ID_LABEL]: parent.id },
    };
    const opened = await runtime.authorizeOpenBefore(paseo, {
      ...agent, agentId: agent.id, purpose: "interactive", reason: "create",
    }, { root: currentCommander, parent, maxDepth: 2 });
    assert.ok(opened.authorized);
    rows.push(agent);
    return agent;
  };
  const lead = await attach(plan.dispatches[0], { ...currentCommander, status: "idle" });
  const active = await attach(plan.dispatches[1], { ...currentCommander, status: "idle" });
  const branch = await attach(plan.dispatches[2], { ...currentCommander, status: "idle" });
  const claim = async (agent: typeof lead) => {
    const result = await runtime.executeBoardAction(paseo, agent, {
      action: "claim", taskId: agent.id, expectedVersion: 1, operationId: "claim-" + agent.id,
    });
    if (!result.ok) assert.fail(result.code);
  };
  await claim(lead);
  await claim(active);
  await claim(branch);
  const delegated = await runtime.planDispatch(paseo, lead, { operationId: "delegate", tasks: [{ ...task, taskId: "helper" }] });
  if (!delegated.ok) assert.fail(delegated.code);
  const helper = await attach(delegated.dispatches[0], lead);
  await claim(helper);
  for (const agent of [helper, lead, branch]) {
    for (const [status, expectedVersion] of [["in_progress", 2], ["done", 3]] as const) {
      const result = await runtime.executeBoardAction(paseo, agent, {
        action: "update", status, taskId: agent.id, operationId: status + agent.id, expectedVersion, evidence: "verified",
      });
      if (!result.ok) assert.fail(result.code);
    }
  }
  for (const agent of [helper, lead, active, branch]) {
    agent.status = "closed";
    await runtime.onAgentEnded(paseo, agent);
  }
  const options = {
    swarmRuntime: runtime, protectedAgentIds: new Set(["retained"]), getProtectedAgentIds: () => new Set(["desktop"]),
  };
  const first = await autoArchiveCommanderSubagents(paseo, commander.id, values, homeDir, options);
  assert.partialDeepStrictEqual(first, { ok: true, archivedCount: 2, skippedWorktreeCount: 1 });
  assert.deepEqual(archived, ["helper", "old"]);
  const second = await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, values, homeDir, options);
  assert.partialDeepStrictEqual(second, { ok: true, archivedCount: 1, skippedWorktreeCount: 1 });
  assert.deepEqual(archived, ["helper", "old", "lead"]);

  // A cold restart must protect the owner even with all plugin markers lost.
  await runtime.dispose();
  rows.splice(0, rows.length, { ...currentCommander, status: "idle" }, closedHelper(active.id));
  const cold = () => new SwarmRuntimeService({ homeDir, directory, isReady: () => true, getSettings: () => values });
  const restored = cold();
  const protectedOwner = await autoArchiveCommanderSubagents(paseo, commander.id, values, homeDir, { swarmRuntime: restored });
  assert.partialDeepStrictEqual(protectedOwner, { ok: true, archivedCount: 0 });
  assert.ok(restored.getAllProtectedAgentIds().has(active.id));
  await restored.dispose();
  const [name] = await readdir(directory);
  await writeFile(join(directory, name), "{bad");
  const corrupted = cold();
  t.after(() => corrupted.dispose());
  const halted = await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, values, homeDir, { swarmRuntime: corrupted });
  assert.partialDeepStrictEqual(halted, { ok: false, archivedCount: 0, failedCount: 1 });
  assert.deepEqual(await readdir(directory), [name]);
  assert.deepEqual(archived, ["helper", "old", "lead"]);
});

test("archive aborts on incomplete pages and rechecks children born during the last refresh", async () => {
  for (const mode of ["no-cursor", "stuck", "max-pages", "new-child"]) {
    const target = closedHelper("candidate");
    let refreshes = 0, pages = 0, archived = 0;
    const paseo = { agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (id === target.id) refreshes++;
          return { agent: id === target.id ? target : currentCommander };
        },
        archive: async () => { archived++; },
      }),
      list: async ({ filter }: HostAgentListOptions) => {
        if (mode !== "new-child") {
          pages++;
          const nextCursor = mode === "max-pages" ? String(pages) : mode === "stuck" ? "same" : null;
          return { entries: [{ agent: target }], pageInfo: { hasMore: true, nextCursor } };
        }
        const parentId = filter?.labels?.[PARENT_AGENT_ID_LABEL];
        const descendant = { ...child, id: "new", parentAgentId: target.id, labels: { [PARENT_AGENT_ID_LABEL]: target.id } };
        const rows = refreshes >= 2 ? [target, descendant] : [target];
        return { entries: rows.filter(row => !parentId || row.labels[PARENT_AGENT_ID_LABEL] === parentId)
          .map(agent => ({ agent })), pageInfo: { nextCursor: null } };
      },
    } } as unknown as HostPaseoApi;
    const result = await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, DEFAULT_TEAM_SETTINGS, homeDir);
    assert.equal(archived, 0, mode);
    if (mode === "new-child") {
      assert.equal(refreshes, 2);
      assert.equal(result.ok, true);
    } else {
      assert.equal(result.ok, false);
      assert.ok(pages <= 100);
    }
  }
});

for (const change of ["running", "pending wakeup"] as const) {
  test("archive vetoes a target becoming " + change + " on page two of the final leaf check", async () => {
    const target = closedHelper("candidate");
    const changed = change === "running" ? { ...target, status: "running" } : { ...target, nextTurnPending: true };
    let refreshes = 0;
    let advanced = false;
    let archived = false;
    const paseo = { agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (id !== target.id) return { agent: currentCommander };
          refreshes++;
          return { agent: advanced ? changed : target };
        },
        archive: async () => { archived = true; },
      }),
      list: async ({ filter, page }: HostAgentListOptions) => {
        if (filter?.labels?.[PARENT_AGENT_ID_LABEL] !== target.id) {
          return { entries: [{ agent: target }], pageInfo: { nextCursor: null } };
        }
        if (refreshes === 2 && !page?.cursor) return { entries: [], pageInfo: { nextCursor: "second" } };
        if (page?.cursor === "second") advanced = true;
        return { entries: [], pageInfo: { nextCursor: null } };
      },
    } } as unknown as HostPaseoApi;
    const result = await handleArchiveStaleSubagents(paseo, { commanderId: commander.id }, DEFAULT_TEAM_SETTINGS, homeDir);
    assert.equal(advanced, true);
    assert.equal(refreshes, 3);
    assert.equal(archived, false);
    assert.partialDeepStrictEqual(result, { ok: true, archivedCount: 0, failedCount: 0 });
  });
}
