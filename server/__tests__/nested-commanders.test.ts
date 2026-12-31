import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { resolvePresetMembers } from "../../shared/catalog-defaults.ts";
import { getSessionTeamStateRpc, getWorkspaceTeamStateRpc, setSessionTeamModeRpc, type SetSessionTeamModeInput } from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings } from "../../shared/settings.ts";
import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";
import type { SessionRuntime } from "../hooks.ts";
import {
  handleRosterCallDetail, handleSessionTeamState, handleSetSessionTeamMode, handleSetSessionTitleManagement, handleWorkspaceTeamState,
} from "../rpc.ts";
import {
  autoArchiveCommanderSubagents, clearCommanderSessionOverrides, createRosterTool, createUpdateMemberModelTool,
  handleArchiveStaleSubagents, listCommanderDriftedSubagents, resolveAgentLiveRosterSnapshot,
} from "../tools.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

const home = "/home";
const [base] = DEFAULT_TEAM_SETTINGS.presets;
const alternate = { ...base, id: "second", name: "Second", members: [{ ...base.members[0], provider: "codex", model: "new" }] };
const settings = parseTeamSettings({ presets: [base, alternate], workspaceOverrides: { own: { presetId: alternate.id } } });
const child = (parent: string, labels: Record<string, string> = {}) => ({ [PARENT_AGENT_ID_LABEL]: parent, ...labels });
const nested = (parent: string) => child(parent, { [LABEL_KEYS.kind]: "commander" });
const role = (parent: string, role = "backend") => child(parent, { [LABEL_KEYS.role]: role });
type Row = Partial<HostAgent> & Pick<HostAgent, "id" | "status" | "cwd" | "labels">;
function row(id: string, labels: Record<string, string> = {}, patch: Partial<HostAgent> = {}): Row {
  return { ...commanderSnapshot(id), labels, title: id, model: "old", currentModeId: null,
    updatedAt: "2020-01-01T00:00:00.000Z", status: "idle", ...patch };
}

function host(...rows: Row[]) {
  const byId = new Map(rows.map(item => [item.id, item]));
  const reads: string[] = [], archived: string[] = [], reloaded: string[] = [], writes: string[] = [];
  const scans: HostAgentListOptions[] = [];
  const queueReads: string[] = [];
  const hooks = {
    serverId: undefined as string | undefined,
    onRead: (_id: string) => {}, onWrite: (_id: string): void | Promise<void> => {}, onReload: () => {},
    nextCursor: (_parent?: string): string | null => null,
    onList: (_parent?: string): void | Promise<void> => {}, onArchive: (_id: string): void | Promise<void> => {},
  };
  const paseo = {
    agents: {
      ref: (id: string) => ({
        address: { serverId: hooks.serverId },
        queue: { list: async () => { queueReads.push(id); return { held: false, items: [] }; } },
        refresh: async () => {
          reads.push(id);
          hooks.onRead(id);
          const agent = byId.get(id);
          return agent ? { agent: structuredClone(agent) } : null;
        },
        setMetadata: async (patch: NonNullable<HostAgent["metadata"]>) => {
          writes.push(id);
          await hooks.onWrite(id);
          const agent = byId.get(id)!;
          agent.metadata = { ...agent.metadata, ...patch };
        },
        reload: async () => { hooks.onReload(); reloaded.push(id); },
        archive: async () => { archived.push(id); await hooks.onArchive(id); },
      }),
      list: async (options: HostAgentListOptions) => {
        scans.push(options);
        const parent = options.filter?.labels?.[PARENT_AGENT_ID_LABEL];
        const entries = [...byId.values()].filter(item => !item.archivedAt && (!item.background || options.includeBackground) &&
          (!parent || item.labels[PARENT_AGENT_ID_LABEL] === parent))
          .map(agent => ({ agent: structuredClone(agent) }));
        await hooks.onList(parent);
        return { entries, pageInfo: { nextCursor: hooks.nextCursor(parent) } };
      },
    },
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: home }) }) },
  } as unknown as HostPaseoApi;
  const context = (id: string, parentAgentId: string | null = null): AgentToolContext => ({
    agent: { ...commanderSnapshot(id), parentAgentId }, paseo, notifications, signal: new AbortController().signal,
  });
  const runtime: SessionRuntime = { opened: new Map(), configGeneration: new Map() };
  const state = async (agentId: string) => getSessionTeamStateRpc.output.parse(await handleSessionTeamState(
    { agentId, cwd: "/ignored", workspaceId: "ignored" }, paseo, settings, home, runtime));
  const change = async (agentId: string, action: SetSessionTeamModeInput["action"], presetId?: string) =>
    setSessionTeamModeRpc.output.parse(await handleSetSessionTeamMode({ agentId, action, presetId }, paseo, () => settings, home, runtime));
  return { paseo, context, reads, queueReads, archived, reloaded, writes, scans, state, change, hooks, byId };
}

test("single-session RPCs confirm historical children, preserve kind on off/auto/preset, and demote explicitly", async () => {
  const b = row("B", child("A"), { workspaceId: "own", metadata: {
    [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: base.id, retained: true,
  } });
  const f = host(row("A"), b);
  assert.partialDeepStrictEqual(await f.state("B"), {
    sessionKind: "unmanaged-child", parentAgentId: "A", parentTitle: "A", globalEnabled: true, effectiveEnabled: false,
    hasPendingHistoricalConfirmation: true, protectedFromParentArchive: true, pendingReload: false, capabilities: null,
    workspaceId: "own", cwd: "/tmp", explicitTeamEnabled: true, explicitPresetId: base.id,
  });
  assert.deepEqual(f.reads, ["B", "A"]);
  for (const action of ["auto", "off", "preset", "disable_nested_commander"] as const) {
    assert.equal((await f.change("B", action, base.id)).reason, "unmanaged-child");
  }
  assert.equal((await f.change("B", "enable_nested_commander", "gone")).reason, "invalid-preset");
  assert.deepEqual(f.writes, []);
  assert.deepEqual(await f.change("B", "enable_nested_commander"), {
    ok: true, reason: null, error: null, reloaded: true, reloadRequired: false,
  });
  assert.partialDeepStrictEqual(await f.state("B"), {
    sessionKind: "nested-commander", commanderSource: "metadata", hasPendingHistoricalConfirmation: false,
    activePresetId: base.id, effectiveEnabled: true, decisionSource: "agent-metadata",
  });
  assert.equal((await f.change("B", "off")).reloaded, true);
  assert.partialDeepStrictEqual(await f.state("B"), { isNestedCommander: true, effectiveEnabled: false, explicitTeamEnabled: false });
  assert.equal((await f.change("B", "auto")).ok, true);
  assert.partialDeepStrictEqual(await f.state("B"), {
    isNestedCommander: true, effectiveEnabled: true, explicitTeamEnabled: null, explicitPresetId: null, activePresetName: "Second",
  });
  assert.equal((await f.change("B", "preset", base.id)).ok, true);
  assert.equal((await f.state("B")).activePresetId, base.id);
  assert.equal((await f.change("B", "disable_nested_commander")).ok, true);
  assert.partialDeepStrictEqual(await f.state("B"), {
    sessionKind: "unmanaged-child", explicitTeamEnabled: null, explicitPresetId: null, protectedFromParentArchive: false,
  });
  assert.equal(b.metadata?.retained, true);
  assert.deepEqual(f.reloaded, Array(5).fill("B"));
  assert.deepEqual(f.scans, []);
});

test("Handoff and Committee children can become independent commanders and survive parent cleanup", async () => {
  for (const title of ["[Handoff] 接续工作", "[Committee] 评审"]) {
    const target = row("B", child("A"), { title });
    const f = cascadingHost(row("A"), target, row("labeled", nested("A"), { title, status: "closed" }),
      row("stale", role("A"), { status: "closed" }));
    assert.partialDeepStrictEqual(await f.state("B"), {
      sessionKind: "unmanaged-child", roleId: null, roleSource: null, conflictReason: null, effectiveEnabled: false,
    });
    assert.partialDeepStrictEqual(await f.state("labeled"), {
      sessionKind: "nested-commander", commanderSource: "label", conflictReason: null, protectedFromParentArchive: true,
    });
    const cleanup = () => autoArchiveCommanderSubagents(f.paseo, "A", settings, home);
    assert.equal((await cleanup()).archivedCount, 1);
    assert.deepEqual(f.archived, ["stale"]);

    assert.equal((await f.change("B", "enable_nested_commander", base.id)).ok, true);
    assert.partialDeepStrictEqual(await f.state("B"), {
      sessionKind: "nested-commander", commanderSource: "metadata", conflictReason: null, effectiveEnabled: true,
      protectedFromParentArchive: true, roleId: null, parentAgentId: "A",
    });
    target.status = "closed";
    assert.equal((await cleanup()).archivedCount, 0);
    assert.deepEqual(f.archived, ["stale"]);
  }
});

test("session mode rejects commanders with explicit roles or role titles", async () => {
  const f = host(row("A"),
    row("role-label", role("A"), { title: "[Handoff #2]", metadata: { [METADATA_KEYS.kind]: "commander" } }),
    row("role-metadata", nested("A"), { title: "[Committee/review]", metadata: { [METADATA_KEYS.roleId]: "qa" } }),
    row("qa", nested("A"), { title: "[qa] test" }),
    row("backend", child("A"), { title: "[backend] task", metadata: { [METADATA_KEYS.kind]: "commander" } }));
  for (const id of ["role-label", "role-metadata", "qa", "backend"]) {
    assert.partialDeepStrictEqual(await f.state(id), {
      sessionKind: "conflict", conflictReason: "role-and-commander-conflict", effectiveEnabled: false,
    });
    assert.equal((await f.change(id, "enable_nested_commander")).reason, "conflict");
  }
  assert.deepEqual(f.writes, []);
});

test("invalid targets, actions and presets fail without writing, racing turns defer reload", async () => {
  const b = row("B", nested("A"));
  const f = host(row("A"), b, row("C", role("B", "commander")), row("D", nested("A"), { title: "[qa]" }),
    row("E", {}, { background: true }), row("F", nested("A"), { parentAgentId: "X" }));
  for (const [id, reason] of [["C", "team-member"], ["D", "conflict"], ["E", "background"], ["F", "conflict"], ["missing", "not-found"]]) {
    assert.partialDeepStrictEqual(await f.change(id, "off"), { ok: false, reason, reloaded: false, reloadRequired: false });
  }
  assert.equal((await f.change("B", "disable_nested_commander")).reason, "label-managed");
  assert.equal((await f.change("A", "enable_nested_commander")).reason, "invalid-action");
  assert.equal((await f.change("A", "preset")).reason, "invalid-preset");
  assert.deepEqual(f.writes, []);
  for (const status of ["running", "initializing"] as const) {
    b.status = "idle";
    f.hooks.onWrite = () => { b.status = status; };
    assert.partialDeepStrictEqual(await f.change("B", "off"), { ok: true, reloaded: false, reloadRequired: true });
    assert.partialDeepStrictEqual(await f.state("B"), { status, pendingReload: true, isNestedCommander: true, effectiveEnabled: false });
  }
  assert.deepEqual(f.reloaded, []);
  assert.deepEqual(f.scans, []);
});

test("A → B → C isolates roster capacity, drift, member overrides and workspace inference", async () => {
  const a = row("A");
  const b = row("B", nested("A"), { workspaceId: "own", cwd: "/own" });
  const c = row("C", role("B"), { workspaceId: "own" });
  const f = host(a, b, c);
  const roster = createRosterTool(() => settings, home);
  assert.match(roster.description, /派发依据.*无需查 list_profiles.*recommendedTitlePrefix.*title.*不可.*create_agent/);
  const view = async (id: string, parent: string | null) => (await roster.execute({}, f.context(id, parent))).structuredContent;
  assert.partialDeepStrictEqual(await view("A", null), { agents: [], presetId: base.id });
  assert.partialDeepStrictEqual(await view("B", "A"), { agents: [{ agentId: "C" }], members: [{ idleCount: 1 }], presetId: "second" });
  a.status = "closed";
  assert.partialDeepStrictEqual(await view("B", "A"), { agents: [{ agentId: "C" }], presetId: "second" });
  assert.deepEqual(f.reloaded, []);
  a.status = "idle";
  assert.equal((await roster.execute({}, f.context("C", "B"))).isError, true);
  assert.equal(await resolveAgentLiveRosterSnapshot(f.paseo, "C", settings, home, []), null);
  const { resolved } = resolvePresetMembers(alternate, [], "codex");
  const drift = (id: string) => listCommanderDriftedSubagents(f.paseo, id, resolved, alternate.id);
  assert.deepEqual(await drift("A"), []);
  assert.deepEqual((await drift("B")).map(item => item.agentId), ["C"]);
  const update = createUpdateMemberModelTool(() => settings, home);
  assert.equal((await update.execute({ roleId: "backend", provider: "codex/other" }, f.context("B", "A"))).isError, undefined);
  const panel = async (workspaceId: string) => getWorkspaceTeamStateRpc.output.parse(await handleWorkspaceTeamState(
    { workspaceId, cwd: home }, f.paseo, settings, home));
  const local = await panel("workspace");
  assert.equal(local.activeCommanderId, "A");
  assert.partialDeepStrictEqual(local.agents.find(agent => agent.agentId === "B"), {
    isExternalWorktree: true, isCommander: true, parentAgentId: "A", sessionKind: "nested-commander",
  });
  assert.equal(local.agents.some(agent => agent.agentId === "C"), false);
  const own = await panel("own");
  assert.equal(own.activeCommanderId, "B");
  assert.equal(own.activePreset.members[0].model, "other");
  assert.equal(own.resolvedMembers[0].model, "other");
  assert.equal(own.resolvedMembers[0].overriddenInSession, true);
  assert.equal((await clearCommanderSessionOverrides(f.paseo, { agentId: "B", clearAll: true }, settings, home)).ok, true);
  b.title = "[backend] conflict";
  assert.equal((await update.execute({ clearAll: true }, f.context("B", "A"))).isError, true);
  assert.equal((await clearCommanderSessionOverrides(f.paseo, { agentId: "B", clearAll: true }, settings, home)).ok, false);
  assert.deepEqual(f.writes, ["B", "B"]);
});

test("archive scope and roster hints protect nested, conflict, historical and intermediate nodes across workspaces", async () => {
  const closed = { status: "closed" } as const;
  const f = host(row("A"), row("B", nested("A")), row("C", role("B"), closed),
    row("off", nested("A"), { ...closed, metadata: { [METADATA_KEYS.teamEnabled]: false } }),
    row("conflict", nested("A"), { ...closed, title: "[backend]" }),
    row("legacy", child("A"), { ...closed, metadata: { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "old" } }),
    row("bridge", child("A"), closed), row("middle", child("bridge")), row("nested", nested("middle"), { workspaceId: "own" }),
    row("eligible", child("A"), closed));
  const roster = createRosterTool(() => settings, home);
  const hint = (await roster.execute({}, f.context("A"))).text!.split("\n").at(-1);
  assert.equal(hint, "可归档 1 个（archive_agent）：eligible(closed)");
  const manual = (commanderId?: string) => handleArchiveStaleSubagents(f.paseo, commanderId ? { commanderId } : {}, settings, home);
  for (const id of ["bridge", "conflict", "legacy", "C"]) assert.equal((await manual(id)).ok, false);
  assert.deepEqual(f.archived, []);
  assert.equal((await autoArchiveCommanderSubagents(f.paseo, "A", settings, home)).archivedCount, 1);
  assert.deepEqual(f.archived, ["eligible"]);
  assert.equal((await manual("B")).archivedCount, 1);
  assert.deepEqual(f.archived, ["eligible", "C"]);
  f.archived.length = 0;
  assert.equal((await manual()).archivedCount, 2);
  assert.deepEqual(f.archived.sort(), ["C", "eligible"]);
});

test("both closed and idle archive candidates are revalidated after changes and cancellation", async () => {
  for (const status of ["closed", "idle"] as const) {
    for (const change of [
      { labels: nested("A") }, { labels: child("B") }, { parentAgentId: "B" }, { updatedAt: "2026-05-05" },
      { metadata: { [METADATA_KEYS.kind]: "commander" } }, { status: "running" }, { title: "updated" },
      { currentModeId: "plan" }, { locked: true }, { cancel: true },
    ]) {
      const target = row("old", role("A"), { status });
      const f = host(row("A"), target, row("warm", role("A"), { updatedAt: "2026-01-01" }));
      const locks = new Set<string>();
      const controller = new AbortController();
      let checked = false;
      f.hooks.onRead = id => {
        if (id !== "old") return;
        checked = true;
        if ("locked" in change) locks.add(id);
        else if ("cancel" in change) controller.abort();
        else Object.assign(target, change);
      };
      await handleArchiveStaleSubagents(f.paseo, { commanderId: "A" }, settings, home,
        { signal: controller.signal, getProtectedAgentIds: () => locks });
      assert.ok(checked);
      assert.deepEqual(f.archived, []);
    }
  }
});

test("desktop QA revalidates the direct nested commander on each action and still releases after revocation", async t => {
  const policy = applyDesktopQaPatch(settings, { enabled: true });
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  lock.onAgentTurnBefore("C", "real-turn");
  const tool = createDesktopQaLockTool(() => policy, home, lock);
  const b = row("B", nested("A"));
  const c = row("C", role("B", "qa"), { status: "running" });
  const f = host(b, c);
  const call = async (input: object) =>
    (await tool.execute(input, f.context("C", "B"))).structuredContent as { status: string; leaseToken: string };
  const acquire = { action: "acquire", scenarioId: "case" };
  const { status, leaseToken } = await call(acquire);
  assert.equal(status, "held");
  assert.deepEqual(f.reads, ["C", "B", "C"]);
  b.metadata = { [METADATA_KEYS.teamEnabled]: false };
  assert.equal((await call({ action: "renew", leaseToken })).status, "blocked");
  assert.equal((await call({ action: "release", leaseToken })).status, "released");
  b.metadata = {};
  for (const labels of [child("A"), role("A"), { ...nested("A"), [LABEL_KEYS.role]: "qa" }]) {
    b.labels = labels;
    assert.equal((await call(acquire)).status, "blocked");
  }
  b.labels = nested("A");
  b.status = "closed";
  const resumed = await call(acquire);
  assert.equal(resumed.status, "held");
  assert.equal((await call({ action: "release", leaseToken: resumed.leaseToken })).status, "released");
  b.archivedAt = "2026-01-01";
  assert.equal((await call(acquire)).status, "blocked");
  b.archivedAt = null;
  b.status = "idle";
  c.labels = child("B");
  c.title = "[qa]";
  assert.equal((await call(acquire)).status, "blocked");
  c.labels = role("other", "qa");
  assert.equal((await call(acquire)).status, "blocked");
});

test("single-session errors stay structured and a persisted write survives a failed reload", async () => {
  const a = row("A");
  const f = host(a);
  f.hooks.onRead = () => { throw new Error("private details"); };
  assert.deepEqual(await f.change("A", "off"), {
    ok: false, reason: "read-failed", error: "无法读取当前会话。", reloaded: false, reloadRequired: false,
  });
  f.hooks.onRead = () => {};
  f.hooks.onWrite = () => { throw new Error("private details"); };
  assert.equal((await f.change("A", "preset", base.id)).reason, "write-failed");
  assert.deepEqual(f.reloaded, []);
  f.hooks.onWrite = () => { f.hooks.onRead = () => { throw new Error("temporary refresh failure"); }; };
  assert.deepEqual(await f.change("A", "auto"), {
    ok: true, reason: null, error: null, reloaded: false, reloadRequired: true,
  });
  f.hooks.onRead = () => {};
  assert.equal((await f.state("A")).pendingReload, true);
  f.hooks.onWrite = () => {};
  f.hooks.onReload = () => { throw new Error("temporary reload failure"); };
  assert.partialDeepStrictEqual(await f.change("A", "off"), { ok: true, reloaded: false, reloadRequired: true });
  assert.partialDeepStrictEqual(await f.state("A"), { effectiveEnabled: false, pendingReload: true });
  assert.deepEqual(f.reloaded, []);
});

// Reproduce @getpaseo/server 0.22.1 cascadeArchiveChildren, including the
// destructive side effect of detaching an open tab or cross-workspace child.
function cascadingHost(...rows: Row[]) {
  const f = host(...rows);
  const detached: string[] = [];
  function cascade(id: string) {
    const target = f.byId.get(id)!;
    target.archivedAt = "2026-01-01";
    for (const child of f.byId.values()) {
      if (child.archivedAt || child.labels[PARENT_AGENT_ID_LABEL] !== id) continue;
      const open = Object.entries(child.labels).some(([key, value]) => key.startsWith("paseo.open-agent-tab.") && value === "true");
      if (open || child.workspaceId !== target.workspaceId) {
        detached.push(child.id);
        delete child.labels[PARENT_AGENT_ID_LABEL];
      } else cascade(child.id);
    }
  }
  f.hooks.onArchive = cascade;
  return { ...f, detached };
}

for (const mode of ["auto", "targeted", "global"] as const) {
  const cleanup = (f: ReturnType<typeof host>, protectedAgentIds = new Set<string>()) =>
    mode === "auto" ? autoArchiveCommanderSubagents(f.paseo, "A", settings, home, { protectedAgentIds })
      : handleArchiveStaleSubagents(f.paseo, mode === "targeted" ? { commanderId: "A" } : { includeAllCommanders: true },
        settings, home, { protectedAgentIds });

  for (const status of ["idle", "closed"] as const) {
    test(mode + " skips a candidate changing from " + status + " to running during the leaf check", async () => {
      const target = row("B", role("A"), { status });
      const warm = row("warm", role("A"), { updatedAt: "2025-01-01T00:00:00.000Z" });
      const f = cascadingHost(row("A"), target, warm);
      f.hooks.onList = parent => {
        if (parent === "B") target.status = "running";
      };
      const result = await cleanup(f);
      assert.equal(target.status, "running");
      assert.equal(result.skippedBusyCount, 1);
      assert.equal(result.archivedCount, 0);
      assert.deepEqual(f.archived, []);
    });
  }

  test(mode + " cleanup and roster never cascade through live children or detach them", async () => {
    for (const fields of [
      { status: "running" }, { status: "initializing", background: true }, { status: "error" },
      { workspaceId: "other" }, { labels: child("B", { "paseo.open-agent-tab.web": "true" }) },
      { labels: nested("B") }, { labels: nested("B"), title: "[qa] conflict" },
    ] satisfies Partial<HostAgent>[]) {
      const b = row("B", child("A"), { status: "closed" });
      const c = row("C", role("B", "qa"), fields);
      const f = cascadingHost(row("A"), b, c);
      const locks = new Set(c.status === "running" ? ["C"] : []);
      const roster = createRosterTool(() => settings, home);
      assert.doesNotMatch((await roster.execute({}, f.context("A"))).text!, /可归档/);
      assert.equal((await cleanup(f, locks)).archivedCount, 0);
      assert.deepEqual(f.archived, []);
      assert.deepEqual(f.detached, []);
      assert.ok(!c.archivedAt && !b.archivedAt);
      c.archivedAt = "2026-01-01";
      assert.equal((await cleanup(f)).archivedCount, 1);
      assert.deepEqual(f.archived, ["B"]);
    }
  });

  test(mode + " rechecks leaf status when C appears or becomes a commander after the scan", async () => {
    for (const promote of [false, true]) {
      const b = row("B", child("A"), { status: "closed" });
      const c = row("C", child("B"), { status: "running" });
      const f = cascadingHost(row("A"), b);
      let checked = false;
      f.hooks.onRead = id => {
        if (id !== "B") return;
        checked = true;
        f.byId.set("C", c);
        if (promote) c.metadata = { [METADATA_KEYS.kind]: "commander" };
      };
      assert.equal((await cleanup(f)).archivedCount, 0);
      assert.ok(checked && !b.archivedAt && !c.archivedAt);
      assert.deepEqual(f.archived, []);
      assert.deepEqual(f.detached, []);
      assert.ok(f.scans.some(scan => scan.includeBackground && scan.filter?.labels?.[PARENT_AGENT_ID_LABEL] === "B"));
    }
  });
}

test("a concurrent promotion owns the write queue before cleanup validates its stale candidate", async () => {
  const b = row("B", child("A"), { status: "closed" });
  const f = cascadingHost(row("A"), b);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let promotion!: ReturnType<typeof f.change>;
  f.hooks.onWrite = () => gate;
  f.hooks.onList = parent => {
    if (parent === "A") promotion = f.change("B", "enable_nested_commander", base.id);
  };
  const cleaning = handleArchiveStaleSubagents(f.paseo, { commanderId: "A" }, settings, home);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.writes, ["B"]);
  assert.equal(f.reads.filter(id => id === "B").length, 1);
  assert.deepEqual(f.archived, []);
  resume();
  assert.equal((await promotion).ok, true);
  assert.equal((await cleaning).archivedCount, 0);
  assert.equal(f.reads.filter(id => id === "B").length, 3);
  assert.deepEqual(f.archived, []);
});

test("a failed leaf query never authorizes an archive", async () => {
  const f = cascadingHost(row("A"), row("B", child("A"), { status: "closed" }));
  f.hooks.onList = parent => { if (parent === "B") throw new Error("directory unavailable"); };
  const result = await handleArchiveStaleSubagents(f.paseo, { commanderId: "A" }, settings, home);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(f.archived, []);
});

test("QA fails closed when detached before refresh or during parent validation", async t => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const policy = applyDesktopQaPatch(settings, { enabled: true });
  const tool = createDesktopQaLockTool(() => policy, home, lock);
  lock.onAgentTurnBefore("C", "turn");
  for (const race of ["already-detached", "detach", "role", "status", "reparent"]) {
    const c = row("C", role("B", "qa"), { status: "running" });
    const f = host(row("B", nested("A")), c);
    if (race === "already-detached") c.labels = { [LABEL_KEYS.role]: "qa" };
    f.hooks.onRead = id => {
      if (id !== "B") return;
      if (race === "detach") c.labels = { [LABEL_KEYS.role]: "qa" };
      if (race === "role") c.labels = role("B", "backend");
      if (race === "status") c.status = "idle";
      if (race === "reparent") c.labels = role("other", "qa");
    };
    const result = await tool.execute({ action: "acquire", scenarioId: "case" }, f.context("C", "B"));
    assert.partialDeepStrictEqual(result.structuredContent, { status: "blocked" });
    assert.equal(lock.status("C").status, "idle");
    assert.deepEqual(f.reads, race === "already-detached" ? ["C"] : ["C", "B", "C"]);
  }
});

test("reload_if_idle refreshes one target, refuses live turns and remembers failures", async () => {
  const a = row("A");
  const f = host(a, row("archived", {}, { archivedAt: "2026-01-01" }), row("bg", {}, { background: true }));
  const reload = (id = "A") => f.change(id, "reload_if_idle");
  for (const status of ["running", "initializing", "error"] as const) {
    a.status = status;
    assert.deepEqual(await reload(), { ok: false, reason: "agent-busy", error: "会话当前正在运行，请等待空闲后再重载。",
      reloaded: false, reloadRequired: true });
  }
  for (const id of ["archived", "bg", "missing"]) assert.equal((await reload(id)).ok, false);
  assert.deepEqual(f.reloaded, []);
  a.status = "idle";
  f.hooks.onReload = () => { throw new Error("private"); };
  assert.partialDeepStrictEqual(await reload(), { ok: false, reason: "reload-failed", reloaded: false, reloadRequired: true });
  assert.equal((await f.state("A")).pendingReload, true);
  f.hooks.onReload = () => {};
  assert.deepEqual(await reload(), { ok: true, reason: null, error: null, reloaded: true, reloadRequired: false });
  assert.equal((await f.state("A")).pendingReload, false);
  assert.deepEqual(f.reloaded, ["A"]);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.scans, []);
});

test("a closed session reloads manually and after mode or title changes unless a turn starts", async () => {
  const a = row("A", {}, { status: "closed" });
  const f = host(a);
  const reloaded = { ok: true, reloaded: true, reloadRequired: false };
  assert.partialDeepStrictEqual(await f.change("A", "reload_if_idle"), reloaded);
  assert.partialDeepStrictEqual(await f.change("A", "preset", alternate.id), reloaded);
  assert.partialDeepStrictEqual(await f.state("A"), { explicitPresetId: alternate.id, pendingReload: false });
  f.hooks.serverId = "local";
  const toggleTitle = (enabled: boolean) => handleSetSessionTitleManagement({ agentId: a.id, enabled }, f.paseo, () => "ready", {
    probe: async () => ({ available: true }), rename: async () => assert.fail("unexpected rename"), clearCache() {},
  }, () => settings, home);
  assert.partialDeepStrictEqual(await toggleTitle(true), reloaded);
  assert.deepEqual(f.reloaded, ["A", "A", "A"]);
  f.hooks.onWrite = () => { a.status = "running"; };
  const deferred = { ok: true, reloaded: false, reloadRequired: true };
  assert.partialDeepStrictEqual(await toggleTitle(false), deferred);
  a.status = "closed";
  assert.partialDeepStrictEqual(await f.change("A", "off"), deferred);
  assert.equal((await f.state("A")).pendingReload, true);
  Object.assign(a, { status: "closed", archived: true });
  assert.equal((await f.change("A", "reload_if_idle")).reason, "not-found");
  assert.equal((await toggleTitle(true)).ok, false);
  assert.deepEqual(f.reloaded, ["A", "A", "A"]);
});

test("roster discards a catalog if the commander becomes conflicting or disabled during lookup", async () => {
  for (const conflict of [true, false]) {
    const b = row("B", nested("A"));
    const f = host(b);
    const roster = createRosterTool(() => settings, home, { ensureFresh: async () => {
      if (conflict) b.title = "[backend] reassigned";
      else b.metadata = { [METADATA_KEYS.teamEnabled]: false };
      return [];
    } });
    const result = await roster.execute({}, f.context("B", "A"));
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(f.reads, ["B", "B"]);
    assert.deepEqual(f.scans, []);
  }
});

test("a timed-out archive retains the session write queue until the host mutation settles", async () => {
  const b = row("timeout-child", child("A"), { status: "closed" });
  const f = host(row("A"), b);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  f.hooks.onArchive = async () => {
    await gate;
    b.archivedAt = "2026-01-01";
  };
  const result = await handleArchiveStaleSubagents(f.paseo, { commanderId: "A" }, settings, home, { timeoutMs: 20 });
  assert.match(result.error ?? "", /archive 超时/);
  const promote = f.change(b.id, "enable_nested_commander", base.id);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.writes, []);
  resume();
  assert.equal((await promote).reason, "not-found");
  assert.deepEqual(f.writes, []);
});

test("a repeated cursor in final child pagination never implies an empty subtree", async () => {
  const f = cascadingHost(row("A"), row("B", child("A"), { status: "closed" }));
  f.hooks.nextCursor = parent => parent === "B" ? "loop" : null;
  const result = await handleArchiveStaleSubagents(f.paseo, { commanderId: "A" }, settings, home);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(f.archived, []);
});

test("auto preview clears only the explicit switch and preset and retains nested policy and labeled preset", async () => {
  const alt = { ...alternate, id: "alt", name: "Labeled team" };
  const policy = parseTeamSettings({
    presets: [base, alt], defaultPresetId: base.id, autoApplyToNewTopLevelAgents: false,
    excludedDirectories: ["/excluded"], workspaceOverrides: { "/project": { enabled: false, presetId: base.id } },
  });
  const b = row("B", { ...nested("A"), [LABEL_KEYS.preset]: "alt" }, {
    metadata: { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: base.id },
  });
  const f = host(row("A"), b);
  for (const [cwd, effectiveEnabled, decisionSource, excludedByDirectory] of [
    ["/project", false, "workspace-override", null],
    ["/excluded/sub", false, "excluded-directory", "/excluded"],
    ["/elsewhere", true, "global-default", null],
  ] as const) {
    b.cwd = cwd;
    const state = getSessionTeamStateRpc.output.parse(await handleSessionTeamState(
      { agentId: "B", cwd: "/ignored" }, f.paseo, policy, home));
    assert.equal(state.activePresetId, base.id);
    assert.equal(state.effectiveEnabled, true);
    assert.deepEqual(state.autoModePreview, { effectiveEnabled, decisionSource, excludedByDirectory, presetId: "alt", presetName: alt.name });
  }
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.scans, []);
});

test("A → B → C only B can inspect C, even with the whole tree visible in one workspace", async () => {
  const f = host(row("A"), row("B", nested("A"), { status: "running" }),
    row("C", role("B", "qa"), { status: "initializing" }),
    row("title-only", child("A"), { title: "[qa] #3", status: "running" }),
    row("conflict", nested("A"), { metadata: { [METADATA_KEYS.roleId]: "qa" }, status: "running" }));
  const panel = async (agentId?: string) => getWorkspaceTeamStateRpc.output.parse(await handleWorkspaceTeamState(
    { workspaceId: "workspace", agentId }, f.paseo, settings, home));
  const roster = createRosterTool(() => settings, home);
  await roster.execute({}, f.context("A"));
  assert.equal((await roster.execute({}, f.context("C", "B"))).isError, true);
  await resolveAgentLiveRosterSnapshot(f.paseo, "A", settings, home, []);
  for (const id of [undefined, "A", "C", "conflict", "missing"]) {
    const result = await panel(id);
    assert.ok(result.agents.some(agent => agent.agentId === "C"));
    assert.ok(result.agents.every(agent => !Object.hasOwn(agent, "messageQueue")));
  }
  assert.deepEqual(f.queueReads, []);
  assert.equal((await panel("B")).agents.find(agent => agent.agentId === "C")?.messageQueue?.queuedCount, 0);
  await roster.execute({}, f.context("B", "A"));
  assert.deepEqual(f.queueReads, ["C", "C"]);
  f.byId.get("B")!.metadata = { [METADATA_KEYS.teamEnabled]: false };
  await panel("B");
  await resolveAgentLiveRosterSnapshot(f.paseo, "B", settings, home, []);
  assert.equal((await roster.execute({}, f.context("B", "A"))).isError, true);
  assert.deepEqual(f.queueReads, ["C", "C"]);
});

test("a remote parent with the same ID cannot grant queue, roster, sync or archive access", async () => {
  for (const serverId of ["local", undefined]) {
    const labels = { ...role("A"), "paseo.parent-server-id": "remote" };
    const f = host(row("A"), row("busy", labels, { status: "running" }),
      row("worktree", labels, { status: "initializing", workspaceId: "other" }),
      row("stale", labels, { status: "closed" }));
    f.hooks.serverId = serverId;
    const roster = await createRosterTool(() => settings, home).execute({}, f.context("A"));
    assert.partialDeepStrictEqual(roster.structuredContent, { agents: [], members: [{ runningCount: 0 }] });
    assert.doesNotMatch(roster.text!, /可归档|消息排队|队列状态未知/);
    const cache = {
      getSettings: () => settings, waitReady: async () => {}, isReady: () => true, getStatus: () => "ready" as const,
    };
    const detail = await handleRosterCallDetail({ agentId: "A" }, f.paseo, cache, home);
    assert.equal(detail.source, "live-fallback");
    assert.deepEqual(detail.snapshot?.agents, []);
    for (const agentId of [undefined, "A"]) {
      const panel = await handleWorkspaceTeamState({ workspaceId: "workspace", agentId }, f.paseo, settings, home);
      const busy = panel.agents.find(view => view.agentId === "busy")!;
      assert.equal(busy.parentAgentId, null);
      assert.equal(busy.syncStatus, undefined);
      assert.equal(busy.protectedFromParentArchive, true);
      assert.ok(!panel.agents.some(view => view.agentId === "worktree" || Object.hasOwn(view, "messageQueue")));
    }
    const session = await f.state("busy");
    assert.equal(session.parentAgentId, null);
    assert.equal(session.parentTitle, null);
    assert.equal(session.protectedFromParentArchive, true);
    for (const scope of [{ commanderId: "A" }, { includeAllCommanders: true }] as const) {
      const result = await handleArchiveStaleSubagents(f.paseo, scope, settings, home);
      assert.ok(result.ok);
    }
    assert.deepEqual(f.archived, []);
    assert.deepEqual(f.queueReads, []);
  }
});

test("the roster rechecks its commander's current metadata after listing children", async () => {
  const f = host(row("A"), row("busy", role("A"), { status: "running" }));
  f.hooks.onList = () => { f.byId.get("A")!.metadata = { [METADATA_KEYS.teamEnabled]: false }; };
  const result = await createRosterTool(() => settings, home).execute({}, f.context("A"));
  assert.doesNotMatch(JSON.stringify(result), /messageQueue|消息队列状态未知/);
  assert.deepEqual(f.queueReads, []);
});

test("a Commander disabled while history waits for models or between worker waves loses queue access", async () => {
  const root = row("A");
  const busy = Array.from({ length: 7 }, (_, i) => row("busy-" + i, role("A"), { status: "running" }));
  const f = host(root, ...busy);
  const cache = {
    getSettings: () => settings, waitReady: async () => {}, isReady: () => true, getStatus: () => "ready" as const,
  };
  const disable = () => { root.metadata = { [METADATA_KEYS.teamEnabled]: false }; };
  const result = await handleRosterCallDetail({ agentId: "A" }, f.paseo, cache, home, {
    bind() {},
    ensureFresh: async () => { await Promise.resolve(); disable(); return []; },
  });
  assert.equal(result.source, "live-fallback");
  assert.equal(result.snapshot?.agents.length, 7);
  assert.doesNotMatch(JSON.stringify(result), /messageQueue|消息队列状态未知/);
  assert.deepEqual(f.queueReads, []);

  root.metadata = {};
  f.hooks.onRead = () => { if (f.queueReads.length) disable(); };
  const roster = await createRosterTool(() => settings, home).execute({}, f.context("A"));
  assert.deepEqual(f.queueReads, ["busy-0", "busy-1", "busy-2", "busy-3"]);
  assert.doesNotMatch(JSON.stringify(roster), /messageQueue|消息队列状态未知/);
});
