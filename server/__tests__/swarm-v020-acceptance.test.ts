import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginHookAgent, PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../../index.server.ts";
import {
  MAX_SWARM_DASHBOARD_PROJECTION_BYTES, getSessionTeamStateRpc, getSwarmBoardDetailRpc, getSwarmChangesRpc, getWorkspaceTeamStateRpc,
  swarmDirectoryUpdatesSubscription, type SwarmDirectoryUpdatesEvent,
} from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { postSwarmMessage } from "../../shared/swarm-board.ts";
import { swarmContractKeyInput, SWARM_TICKET_LABEL_KEY } from "../../shared/swarm-plan.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SWARM_LAUNCH_DIGEST_KEY } from "../swarm-dispatch.ts";
import { SwarmLaunchRejected, SwarmPlanRequiredError, SwarmRuntimeService, type SwarmDispatch } from "../swarm-runtime.ts";
import { scanSwarmHostAgents } from "../swarm-scope.ts";
import { SwarmRootSnapshotSchema } from "../swarm-snapshot-compat.ts";
import { fileName, SwarmStore } from "../swarm-store.ts";
import { capabilities, commanderSnapshot, notifications } from "./test-helpers.ts";

type Open = PluginHookRequests["agent.open.before"];
type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type Handler = (input: object, context: { paseo: HostPaseoApi; signal: AbortSignal; push?: (event: unknown) => Promise<void> }) => unknown;
const modes = [{ id: "plan", label: "Plan", isUnattended: false }, { id: "admin", label: "Admin", isUnattended: true }];
const scope = { workspaceId: "main", rootCommanderId: "root" };
const task = (taskId: string) => ({ taskId, roleId: "backend", title: taskId, goal: "Review " + taskId });

async function fixture(t: TestContext, {
  withHistory = false, legacyContractKeys = [] as string[], invalidSettings = false, workspaceEnabled = true, backendAutoAccept = false,
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "swarm-v020-"));
  const [preset, ...otherPresets] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = parseTeamSettings({
    ...DEFAULT_TEAM_SETTINGS, allowCommanderSessionRename: true, autoArchiveStaleSubagents: false,
    workspaceOverrides: workspaceEnabled ? {} : { [scope.workspaceId]: { enabled: false } },
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", additionalModels: [],
      features: backendAutoAccept && member.roleId === "backend" ? { auto_accept: true } : {},
    })) }, ...otherPresets],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 8, maxDepth: 2,
    }),
  });
  const agent = (id: string, parentAgentId: string | null = "root", labels: Record<string, string> = {}) => ({
    ...commanderSnapshot(id, cwd, scope.workspaceId), parentAgentId, title: id, updatedAt: new Date().toISOString(), background: false,
    model: "main", availableModes: modes, currentModeId: "plan", options: { auto_accept: false },
    labels: parentAgentId ? { ...labels, [PARENT_AGENT_ID_LABEL]: parentAgentId } : labels,
    metadata: {} as Open["metadata"],
  });
  const root = agent("root", null);
  const rows = new Map([[root.id, root]]);
  const created: string[] = [];
  const sends: string[] = [];
  const hooks = new Map<string, Handler>();
  const handlers = new Map<string, Handler>();
  let revision = 1;
  const state = () => ({ status: "ready", revision: String(revision), values: structuredClone(settings) });
  let update!: (next: ReturnType<typeof state>) => void;
  const plugin = {
    registerSettings: () => ({
      read: async () => invalidSettings ? { status: "invalid" } : state(),
      subscribe(listener: typeof update) { update = listener; return () => {}; },
    }),
    addHook(name: string, handler: Handler) { hooks.set(name, handler); return () => hooks.delete(name); },
    handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); },
  } as unknown as PluginServerContext;
  function ref(id: string) {
    return {
      address: { serverId: "local", agentId: id },
      refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
      queue: { list: async () => ({ items: [], held: false }) },
      setMetadata: async (patch: object) => Object.assign(rows.get(id)!.metadata, patch),
      send: async () => { sends.push(id); },
    };
  }
  const catalog = {
    generatedAt: new Date().toISOString(), cwd, entries: [{
      provider: "codex", status: "ready", label: "Codex", enabled: true, modes, defaultModeId: "plan",
      models: [{ id: "main", provider: "codex", label: "Main", isDefault: true }],
    }],
  };
  async function create(input: Create) {
    const config = { provider: "codex", model: root.model, modeId: "plan", cwd,
      providerOptions: root.options, featureValues: root.options };
    const request = { workspaceId: scope.workspaceId, config, metadata: input.metadata };
    assert.ok(input.metadata?.[SWARM_LAUNCH_DIGEST_KEY]);
    await hook("agent.create.before", { request });
    const member = agent(input.agentId!, String(input.parent), input.labels);
    member.metadata = input.metadata ?? {};
    const result = await open(member);
    assert.ok(result?.tools.some(tool => tool.name === "team_swarm_board"));
    rows.set(member.id, member);
    await hook("agent.create.after", { agent: member });
    created.push(member.id);
    return ref(member.id);
  }
  const paseo = {
    agents: { ref, list: async () => ({ entries: Array.from(rows.values(), agent => ({ agent })), pageInfo: { nextCursor: null } }) },
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    workspaces: { ref: (id: string) => ({
      refresh: async () => ({ id, workspaceDirectory: cwd, projectId: "project", workspaceKind: "directory", branch: "main" }),
      agents: { create },
    }) },
    providers: {
      snapshot: async () => catalog, waitForReady: async () => catalog,
      listControls: async () => ({ provider: "codex", controls: [], options: root.options }),
    },
  } as unknown as HostPaseoApi;
  const context = { paseo, signal: new AbortController().signal };
  const previous = process.env.PASEO_HOME;
  let dispose: ReturnType<typeof contribute> | undefined;
  t.after(async () => {
    await dispose?.();
    await rm(cwd, { recursive: true, force: true });
  });
  if (withHistory || legacyContractKeys.length) {
    const store = new SwarmStore({ paseoHome: cwd });
    try {
      const run = await store.getOrCreateRun("local", root.id, "history");
      assert.ok(run.ok);
      const messages = Array.from({ length: 50 }, (_, index) => ({
        revision: index + 1, messageId: "message-" + (index + 1), authorAgentId: root.id, authorRoleId: "commander",
        kind: "finding" as const, summary: "Private body", body: "Private body", createdAtMs: Date.now(),
        toAgentIds: Array.from({ length: 12 }, (_, i) => "会".repeat(245) + index + "-" + i),
        toRoleIds: [], toTaskIds: [],
      }));
      const saved = await store.saveState(run.state, { board: { ...run.state.board, revision: 50, messages } });
      assert.ok(saved.ok, JSON.stringify(saved.ok ? null : saved));
    } finally {
      await store.dispose();
    }
    if (legacyContractKeys.length) {
      // Older snapshots can contain keys that are no longer valid event IDs. Restore them before the plugin boots.
      const path = join(cwd, "plugin-data", "paseo-team-manager", "swarm-v1", fileName("local", root.id));
      const saved = SwarmRootSnapshotSchema.parse(JSON.parse(await readFile(path, "utf8")));
      const { serverId, rootCommanderId, runId, generation } = saved.board;
      const actor = { serverId, rootCommanderId, runId, generation, agentId: root.id, roleId: "commander", bound: true };
      for (const [index, contractKey] of legacyContractKeys.entries()) {
        const result = postSwarmMessage(saved.board, {
          actor, operationId: "old-" + index, nowMs: saved.updatedAtMs, kind: "contract", contractKey,
          body: "Contract " + index, summary: "Title " + index,
        });
        assert.ok(result.ok);
        saved.board = result.board;
      }
      await writeFile(path, JSON.stringify(SwarmRootSnapshotSchema.parse(saved)));
    }
  }
  process.env.PASEO_HOME = cwd;
  try {
    dispose = contribute(plugin, {
      probe: async () => ({ available: true }), clearCache() {},
      rename: async ({ title }) => { root.title = title; return { ok: true }; },
    });
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
  const hook = async (name: string, payload: object) => hooks.get(name)!(payload, context);
  async function open(row: typeof root, reason: Open["reason"] = "create",
    caps: Open["capabilities"] & { workspaceManage?: boolean } = capabilities) {
    const { id, workspaceId, provider, title, background, labels, metadata } = row;
    const request: Open = { agentId: id, workspaceId, provider, cwd, reason, purpose: "interactive",
      title, background, labels, metadata, tools: [], env: {}, mcpServers: {}, capabilities: caps };
    return await hook("agent.open.before", { request }) as Open | undefined;
  }
  const commander = await open(root);
  const call = async (name: string, input: object) => {
    const tool = commander?.tools.find(tool => tool.name === name);
    assert.ok(tool, name);
    const result = await tool.execute(input, { ...context, agent: root, notifications });
    assert.equal(result.isError, undefined, result.text ?? "");
    return result.structuredContent;
  };
  const plan = async (tasks: (ReturnType<typeof task> & { allowLeadSpawn?: boolean })[], autoDispatch: boolean) =>
    await call("team_swarm_plan", { operationId: "plan", tasks, autoDispatch }) as {
      dispatches: SwarmDispatch[]; results: { state: string; errorCode?: string }[];
    };
  const detail = async (overrides = {}) => getSwarmBoardDetailRpc.output.parse(
    await handlers.get(getSwarmBoardDetailRpc.name)!({ ...scope, dashboardVersion: 1, ...overrides }, context));
  const session = async (agentId: string) => getSessionTeamStateRpc.output.parse(
    await handlers.get(getSessionTeamStateRpc.name)!({ agentId }, context));
  const configure = (patch: Partial<typeof settings.swarmMode>) => {
    Object.assign(settings.swarmMode!, patch);
    revision++;
    update(state());
  };
  return { rows, root, created, sends, agent, handlers, context, hook, open, call, plan, detail, session, configure, commander };
}

function endedAgent(row: Awaited<ReturnType<typeof fixture>>["root"]): PluginHookAgent {
  const { id, cwd, workspaceId, provider, title, background, parentAgentId, metadata } = row;
  return { id, cwd, workspaceId, provider, title, background, parentAgentId, metadata };
}

async function captureOuterScan(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
  await f.detail();
  const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
  const { paseo } = f.context;
  const rescan = async () => {
    const scanResult = await scanSwarmHostAgents(paseo, { getOpenSeq: runtime["options"].getOpenSeq });
    assert.ok(scanResult.ok);
    return () => runtime.getWorkspaceBoardSnapshot(paseo, f.root.id, { dashboardVersion: 1, scanResult });
  };
  const outer = await rescan();
  assert.ok(await outer());
  return { outer, runtime, rescan };
}

function pauseColdEndRead(t: TestContext, agents: HostPaseoApi["agents"], id: string, snapshot: object | null) {
  const ref = agents.ref.bind(agents);
  let release!: () => void;
  const resume = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let first = true;
  t.mock.method(agents, "ref", (key: string) => {
    const handle = ref(key);
    if (key !== id) return handle;
    const refresh = handle.refresh.bind(handle);
    return Object.assign(handle, { refresh: async () => {
      if (!first) return refresh();
      first = false;
      entered();
      await resume;
      return snapshot ? { agent: snapshot } : null;
    } });
  });
  return { waiting, release };
}

for (const event of ["close", "archive"]) {
  for (const staleRow of [false, true]) {
    test("cold SDK " + event + " is invalidated by a reopen and close before lookup returns, stale row = " + staleRow, async t => {
      const f = await fixture(t);
      const { runtime, outer } = await captureOuterScan(t, f);
      const ended = t.mock.method(runtime, "onAgentEnded");
      const old = f.agent("reused", f.root.id, { [LABEL_KEYS.role]: "backend" });
      const paused = pauseColdEndRead(t, f.context.paseo.agents, old.id, staleRow ? { ...old, status: "closed" } : null);
      const stale = f.hook("agent." + event + ".after", { agent: endedAgent(old) });
      const nested = f.agent(old.id, f.root.id, { [LABEL_KEYS.kind]: "commander" });
      try {
        await Promise.race([paused.waiting, stale.then(() => assert.fail("missing cold lookup"))]);
        f.rows.set(nested.id, nested);
        await f.open(nested, "resume");
        assert.ok(runtime["options"].getOpenSeq?.(nested.id));
        f.rows.delete(nested.id);
        await f.hook("agent.close.after", { agent: endedAgent(nested) });
        await ended.mock.calls[0].result;
        assert.equal(runtime["options"].getOpenSeq?.(nested.id), undefined);
      } finally {
        paused.release();
      }
      await stale;
      assert.equal(ended.mock.callCount(), 1);
      assert.equal(ended.mock.calls[0].arguments[1].identity?.kind, "nested-commander");
      assert.ok(await outer());
      await f.hook("agent.archive.after", { agent: endedAgent(nested) });
      assert.equal(ended.mock.calls[1].arguments[1].identity?.kind, "nested-commander");
      assert.ok(await outer());
    });
  }
}

test("a completed SDK archive invalidates a pending cold close before it can repopulate the cache", async t => {
  const f = await fixture(t);
  const { runtime, outer } = await captureOuterScan(t, f);
  const ended = t.mock.method(runtime, "onAgentEnded");
  const old = f.agent("late", f.root.id, { [LABEL_KEYS.role]: "backend" });
  const paused = pauseColdEndRead(t, f.context.paseo.agents, old.id, { ...old, status: "closed" });
  const closing = f.hook("agent.close.after", { agent: endedAgent(old) });
  const nested = f.agent(old.id, f.root.id, { [LABEL_KEYS.kind]: "commander" });
  f.rows.set(nested.id, Object.assign(nested, { archivedAt: new Date().toISOString() }));
  try {
    await Promise.race([paused.waiting, closing.then(() => assert.fail("missing cold lookup"))]);
    await f.hook("agent.archive.after", { agent: endedAgent(nested) });
    await ended.mock.calls[0].result;
    assert.equal(ended.mock.calls[0].arguments[2], true);
  } finally {
    paused.release();
  }
  await closing;
  assert.equal(ended.mock.callCount(), 1);
  await f.hook("agent.archive.after", { agent: endedAgent(nested) });
  assert.equal(ended.mock.calls[1].arguments[1].identity?.kind, "nested-commander");
  assert.ok(await outer());
});

const commanderLabel = { [LABEL_KEYS.kind]: "commander" };
const memberLabel = { [LABEL_KEYS.role]: "backend" };
const conflictLabels = { ...commanderLabel, ...memberLabel };
const roleMetadata = { [METADATA_KEYS.roleId]: "backend" };
const commanderMetadata = { [METADATA_KEYS.kind]: "commander" };

for (const { labels, closeMetadata = {}, archiveMetadata = {}, closeKind, archiveKind, evict, staleRole } of [
  { labels: commanderLabel, closeKind: "nested-commander", archiveKind: "nested-commander" },
  { labels: commanderLabel, closeMetadata: roleMetadata, closeKind: "conflict", archiveKind: "nested-commander" },
  { labels: memberLabel, closeMetadata: roleMetadata, closeKind: "team-member", archiveKind: "team-member" },
  { labels: conflictLabels, closeMetadata: roleMetadata, closeKind: "conflict", archiveKind: "conflict" },
  { labels: commanderLabel, evict: true, closeKind: "nested-commander", archiveKind: "nested-commander" },
  { labels: commanderLabel, evict: true, staleRole: true, closeKind: "nested-commander", archiveKind: "nested-commander" },
  { labels: memberLabel, evict: true, archiveMetadata: commanderMetadata, closeKind: "team-member", archiveKind: "conflict" },
  { labels: conflictLabels, evict: true, archiveMetadata: commanderMetadata, closeKind: "conflict", archiveKind: "conflict" },
]) {
  const churn = evict ? " after 4097 same-category closes" : "";
  const transition = (staleRole ? "cleared host role, " : "") + closeKind + " to " + archiveKind;
  test("concurrent cold SDK close and archive reuse labels on a null lookup" + churn + ": " + transition, async t => {
    const f = await fixture(t);
    const { runtime, outer, rescan } = await captureOuterScan(t, f);
    // Keep the archive's 500 ms lookup deadline under test control during churn.
    if (evict) t.mock.timers.enable({ apis: ["setTimeout"] });
    const ended = t.mock.method(runtime, "onAgentEnded");
    const owner = JSON.stringify(["local", f.root.id]);
    const treeClose = () => runtime["treeCloseSeqByOwner"].get(owner)?.scanSeq ?? 0;
    const row = f.agent("cold", f.root.id, { ...labels, "paseo.parent-server-id": "local" });
    row.metadata = closeMetadata;
    const closed = { agent: { ...row, status: "closed", metadata: staleRole ? roleMetadata : closeMetadata } };
    type Lookup = typeof closed | null;
    const pending: ((result: Lookup) => void)[] = [];
    const refresh = () => new Promise<Lookup>(resolve => pending.push(resolve));
    const { agents } = f.context.paseo;
    const ref = agents.ref.bind(agents);
    t.mock.method(agents, "ref", (id: string) => id === row.id ? { ...ref(id), refresh } : ref(id));

    const closing = f.hook("agent.close.after", { agent: endedAgent(row) });
    const archiving = f.hook("agent.archive.after", { agent: { ...endedAgent(row), metadata: archiveMetadata } });
    let afterClose: number;
    let beforeArchive = outer;
    try {
      assert.equal(pending.length, 2);
      pending[0](closed);
      await closing;
      await ended.mock.calls[0].result;
      assert.equal(ended.mock.calls[0].arguments[1].identity?.kind, closeKind);
      assert.equal(!!(await outer()), closeKind === "nested-commander");
      afterClose = treeClose();
      ended.mock.resetCalls();
      if (evict) {
        for (let i = 0; i < 4097; i++) {
          const other = f.agent("other-" + i, "another-root", labels);
          f.rows.set(other.id, Object.assign(other, { status: "closed" }));
          await f.hook("agent.close.after", { agent: endedAgent(other) });
          await ended.mock.calls[0].result;
          ended.mock.resetCalls();
          f.rows.delete(other.id);
        }
        assert.equal(treeClose(), afterClose);
      }
      // Only a pool member's close invalidated the original scan.
      if (closeKind !== "nested-commander") beforeArchive = await rescan();
      assert.ok(await beforeArchive());
    } finally {
      pending[1]?.(null);
    }
    await archiving;
    assert.equal(ended.mock.callCount(), 1);
    const archive = ended.mock.calls[0];
    await archive.result;
    assert.equal(archive.arguments[2], true);
    assert.equal(archive.arguments[1].identity?.kind, archiveKind);
    assert.deepEqual(archive.arguments[1].metadata, archiveMetadata);
    assert.deepEqual(archive.arguments[1].labels, row.labels);
    assert.equal(treeClose() > afterClose, archiveKind !== "nested-commander");
    assert.equal(!!(await beforeArchive()), archiveKind === "nested-commander");
  });
}

for (const sequence of [["close"], ["archive"], ["close", "archive"]]) {
  test("SDK " + sequence.join(" then ") + " recomputes membership after a metadata role is cleared", async t => {
    const f = await fixture(t);
    const rows = [
      f.agent("member", f.root.id),
      f.agent("metadata-conflict", f.root.id),
      f.agent("label-conflict", f.root.id, { ['"' + LABEL_KEYS.kind + '"']: "commander" }),
    ];
    for (const row of rows) {
      row.metadata = {
        [METADATA_KEYS.roleId]: "backend",
        ...(row.id === "metadata-conflict" && { [METADATA_KEYS.kind]: "commander" }),
      };
      f.rows.set(row.id, row);
      await f.open(row, "resume");
      row.metadata = row.id === "label-conflict" ? {} : { [METADATA_KEYS.kind]: "commander" };
    }
    const { runtime, outer } = await captureOuterScan(t, f);
    const ended = t.mock.method(runtime, "onAgentEnded");
    for (const row of rows) {
      f.rows.delete(row.id);
      for (const event of sequence) {
        await f.hook("agent." + event + ".after", { agent: endedAgent(row) });
        const call = ended.mock.calls.at(-1)!;
        await call.result;
        assert.equal(call.arguments[1].id, row.id);
        assert.equal(call.arguments[1].identity?.kind, "nested-commander", row.id);
        assert.ok(await outer(), row.id + " " + event);
      }
    }
    assert.equal(ended.mock.callCount(), rows.length * sequence.length);
  });
}

test("cached SDK labels retain only normalized identity keys and re-evaluate archive metadata", async t => {
  const f = await fixture(t);
  const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
  for (const kind of ["team-member", "conflict", "demoted"]) {
    const parent = "outer-" + kind;
    const row = f.agent(kind, parent);
    row.labels = {
      ['"' + PARENT_AGENT_ID_LABEL + '"']: parent, "'paseo.parent-server-id'": "local",
      ...(kind !== "demoted" && { ['"' + LABEL_KEYS.role + '"']: " backend " }),
      ...(kind === "conflict" && { [LABEL_KEYS.kind]: "commander" }),
      unrelated: "private",
    };
    row.metadata = { [METADATA_KEYS.kind]: "commander" };
    f.rows.set(row.id, row);
    await f.open(row, "resume");
    f.rows.delete(row.id);
    const agent = endedAgent(row);
    if (kind !== "demoted") agent.metadata = {};
    await f.hook("agent.close.after", { agent });
    agent.metadata = {};
    await f.hook("agent.archive.after", { agent });
    const call = ended.mock.calls.at(-1)!;
    await call.result;
    const closing = call.arguments[1];
    assert.equal(closing.identity?.kind, kind === "demoted" ? "unmanaged-child" : kind);
    assert.deepEqual(closing.labels, {
      [PARENT_AGENT_ID_LABEL]: parent, "paseo.parent-server-id": "local",
      ...(kind !== "demoted" && { [LABEL_KEYS.role]: "backend" }),
      ...(kind === "conflict" && { [LABEL_KEYS.kind]: "commander" }),
    });
    const runtime = call.this as SwarmRuntimeService;
    assert.ok(runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", parent])));
  }
});

test("a cold SDK lookup supplies labels without replacing the end event's metadata, title or background", async t => {
  const f = await fixture(t);
  const { runtime, outer } = await captureOuterScan(t, f);
  const ended = t.mock.method(runtime, "onAgentEnded");
  const row = f.agent("cold", f.root.id, { [LABEL_KEYS.kind]: "commander", extra: "omit from cache" });
  const agent = endedAgent(row);
  f.rows.set(row.id, Object.assign(row, {
    status: "closed", title: "[backend] old", background: true, metadata: { [METADATA_KEYS.roleId]: "backend" },
  }));
  await f.hook("agent.close.after", { agent });
  assert.equal(ended.mock.calls[0].arguments[1].identity?.kind, "nested-commander");
  assert.ok(await outer());
  f.rows.delete(row.id);
  await f.hook("agent.archive.after", { agent });
  assert.deepEqual(ended.mock.calls[1].arguments[1].labels, {
    [PARENT_AGENT_ID_LABEL]: f.root.id, [LABEL_KEYS.kind]: "commander",
  });
  assert.ok(await outer());
});

test("an SDK close with a confirmed empty label set avoids a second lookup on archive", async t => {
  const f = await fixture(t);
  const { agents } = f.context.paseo;
  const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
  const row = f.agent("empty-labels");
  row.labels = {};
  f.rows.set(row.id, Object.assign(row, { status: "closed" }));
  const ref = agents.ref.bind(agents);
  const refresh = t.mock.fn(() => ref(row.id).refresh());
  t.mock.method(agents, "ref", (id: string) => id === row.id ? { ...ref(id), refresh } : ref(id));
  await f.hook("agent.close.after", { agent: endedAgent(row) });
  const agent = endedAgent(row);
  agent.metadata = { [METADATA_KEYS.kind]: "commander" };
  await f.hook("agent.archive.after", { agent });
  assert.equal(refresh.mock.callCount(), 1);
  assert.deepEqual(ended.mock.calls.map(call => call.arguments[1].identity?.kind), ["unmanaged-child", "nested-commander"]);
});

test("a detached SDK ticket retains verified parent labels and forwards Swarm markers only on the bound close", async t => {
  const f = await fixture(t);
  const [ticket] = (await f.plan([task("assigned")], false)).dispatches;
  const row = f.agent("detached-worker", f.root.id, { ...ticket.createAgentParams.labels, "paseo.parent-server-id": "local" });
  f.rows.set(row.id, row);
  const opened = await f.open({ ...row, labels: ticket.createAgentParams.labels });
  assert.ok(opened?.tools.some(tool => tool.name === "team_swarm_board"));
  const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
  f.rows.delete(row.id);
  const agent = { ...endedAgent(row), parentAgentId: null };
  await f.hook("agent.close.after", { agent });
  await ended.mock.calls[0].result;
  const closing = ended.mock.calls[0].arguments[1];
  assert.equal(closing.identity?.parentAgentId, f.root.id);
  assert.equal(closing.parentServerId, "local");
  assert.ok(closing.labels?.[SWARM_TICKET_LABEL_KEY]);
  await f.hook("agent.archive.after", { agent });
  await ended.mock.calls[1].result;
  assert.deepEqual(ended.mock.calls[1].arguments[1].labels, {
    [PARENT_AGENT_ID_LABEL]: f.root.id, "paseo.parent-server-id": "local", [LABEL_KEYS.role]: "backend",
  });
});

for (const churn of ["ordinary sessions", "label Commanders"]) {
  test("an SDK archive after 4097 " + churn + " close preserves the original outer scan", async t => {
    const f = await fixture(t);
    const { paseo } = f.context;
    const nested = f.agent("nested", f.root.id, { [LABEL_KEYS.kind]: "commander" });
    const worker = f.agent("worker", f.root.id, { [LABEL_KEYS.role]: "backend" });
    f.rows.set(nested.id, nested);
    f.rows.set(worker.id, worker);
    assert.ok((await f.open(nested))?.tools.some(tool => tool.name === "team_swarm_plan"));
    await f.open(worker, "resume");
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    await f.detail();
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const scanResult = await scanSwarmHostAgents(paseo, { getOpenSeq: runtime["options"].getOpenSeq });
    assert.ok(scanResult.ok);
    const outer = () => runtime.getWorkspaceBoardSnapshot(paseo, f.root.id, { dashboardVersion: 1, scanResult });
    const before = await outer();
    assert.deepEqual(before?.dashboard.otherAgents.map(agent => agent.agentId), [worker.id]);
    const agent = endedAgent(nested);
    f.rows.delete(nested.id);
    const ended = t.mock.method(runtime, "onAgentEnded");
    await f.hook("agent.close.after", { agent });
    await ended.mock.calls[0].result;
    assert.ok(runtime["closedAgents"].has(JSON.stringify(["local", nested.id])));

    const commanders = churn === "label Commanders";
    for (let i = 0; i < 4097; i++) {
      const row = f.agent("unrelated-" + i, "other-root",
        commanders ? { [LABEL_KEYS.kind]: "commander" } : { [LABEL_KEYS.role]: "backend" });
      await f.open(row, "resume");
      await f.hook("agent.close.after", { agent: endedAgent(row) });
      // The SDK hook returns before the runtime finishes releasing its close fence.
      if (i % 128 === 0) {
        await Promise.all(ended.mock.calls.map(call => call.result));
        ended.mock.resetCalls();
      }
    }
    assert.ok(runtime["evictedCloseSeq"] > scanResult.scanSeq);
    assert.deepEqual((await outer())?.dashboard.otherAgents, before.dashboard.otherAgents);
    if (commanders) f.rows.set(nested.id, Object.assign(nested, { archivedAt: new Date().toISOString() }));
    const ref = paseo.agents.ref.bind(paseo.agents);
    const refresh = t.mock.fn(() => ref(nested.id).refresh());
    t.mock.method(paseo.agents, "ref", (id: string) => id === nested.id ? { ...ref(id), refresh } : ref(id));
    await f.hook("agent.archive.after", { agent });
    assert.equal(ended.mock.callCount(), 1);
    await ended.mock.calls[0].result;
    assert.deepEqual((await outer())?.dashboard.otherAgents, before.dashboard.otherAgents);
    assert.equal(refresh.mock.callCount(), commanders ? 1 : 0);
    assert.equal(ended.mock.calls[0].arguments[1].identity?.kind, "nested-commander");
    assert.ok(!runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", f.root.id])));
  });
}

test("cold SDK archive recovers the host labels, identity and parent server for each pool boundary", async t => {
  const f = await fixture(t);
  const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
  await f.detail();
  const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
  const ended = t.mock.method(runtime, "onAgentEnded");
  const { paseo } = f.context;
  const scanResult = await scanSwarmHostAgents(paseo, { getOpenSeq: runtime["options"].getOpenSeq });
  const outer = () => runtime.getWorkspaceBoardSnapshot(paseo, f.root.id, { dashboardVersion: 1, scanResult });
  assert.ok(await outer());
  for (const kind of ["nested-commander", "team-member", "conflict"]) {
    const parent = kind === "nested-commander" ? f.root.id : "parent-" + kind;
    const row = f.agent(kind, parent, {
      "paseo.parent-server-id": "local",
      ...(kind !== "team-member" && { [LABEL_KEYS.kind]: "commander" }),
      ...(kind !== "nested-commander" && { [LABEL_KEYS.role]: "backend" }),
    });
    f.rows.set(row.id, Object.assign(row, { archivedAt: new Date().toISOString() }));
    await f.hook("agent.archive.after", { agent: endedAgent(row) });
    const call = ended.mock.calls.at(-1)!;
    await call.result;
    assert.partialDeepStrictEqual(call.arguments[1], {
      id: row.id, labels: row.labels, parentServerId: "local", identity: { kind },
    });
    assert.equal(runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", parent])), kind !== "nested-commander");
  }
  assert.ok(await outer());
});

test("a cold SDK close retains recovered Commander labels until the archive consumes them", async t => {
  const f = await fixture(t);
  const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
  const row = f.agent("nested", f.root.id, { [LABEL_KEYS.kind]: "commander" });
  const agent = endedAgent(row);
  f.rows.set(row.id, Object.assign(row, { status: "closed" }));
  await f.hook("agent.close.after", { agent });
  f.rows.delete(row.id);
  await f.hook("agent.archive.after", { agent });
  assert.deepEqual(ended.mock.calls.map(call => call.arguments[1].identity?.kind), ["nested-commander", "nested-commander"]);
  const runtime = ended.mock.calls[0].this as SwarmRuntimeService;
  const outer = JSON.stringify(["local", f.root.id]);
  assert.ok(!runtime["treeCloseSeqByOwner"].has(outer));
  // Without the consumed entry or a host row, use the current event's parent.
  await f.hook("agent.archive.after", { agent });
  assert.ok(runtime["treeCloseSeqByOwner"].has(outer));
});

test("cold SDK end events ignore a live host row and a reopen during the bounded lookup", async t => {
  const f = await fixture(t);
  const { agents } = f.context.paseo;
  const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
  const row = f.agent("reopened", f.root.id, { [LABEL_KEYS.role]: "backend" });
  const agent = endedAgent(row);
  f.rows.set(row.id, row);
  await f.hook("agent.archive.after", { agent });
  assert.equal(ended.mock.callCount(), 0);
  const ref = agents.ref.bind(agents);
  let release!: () => void;
  const resume = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  t.mock.method(agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id !== row.id) return handle;
    return Object.assign(handle, { refresh: async () => {
      entered();
      await resume;
      return { agent: { ...row, status: "closed" } };
    } });
  });
  const closing = f.hook("agent.close.after", { agent });
  try {
    await Promise.race([waiting, closing.then(() => assert.fail("missing host lookup"))]);
    await f.open(row, "resume");
  } finally {
    release();
  }
  await closing;
  assert.equal(ended.mock.callCount(), 0);
  await f.hook("agent.archive.after", { agent });
  assert.equal(ended.mock.callCount(), 1);
  assert.equal(ended.mock.calls[0].arguments[1].identity?.kind, "team-member");
  assert.ok(ended.mock.calls[0].arguments[1].openSeq);
});

for (const sequence of [["close"], ["archive"], ["close", "archive"]]) {
  test("SDK " + sequence.join(" then ") + " preserves a label-only nested Commander across outer scan reuse and eviction", async t => {
    const f = await fixture(t);
    const nested = f.agent("nested", f.root.id, { [LABEL_KEYS.kind]: "commander" });
    const child = f.agent("worker", f.root.id, { [LABEL_KEYS.role]: "backend" });
    f.rows.set(nested.id, nested);
    f.rows.set(child.id, child);
    assert.ok((await f.open(nested))?.tools.some(tool => tool.name === "team_swarm_plan"));
    await f.open(child, "resume");
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    await f.detail();
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const { paseo } = f.context;
    const scanResult = await scanSwarmHostAgents(paseo, { getOpenSeq: runtime["options"].getOpenSeq });
    assert.ok(scanResult.ok);
    const outer = () => runtime.getWorkspaceBoardSnapshot(paseo, f.root.id, { dashboardVersion: 1, scanResult });
    const before = await outer();
    assert.deepEqual(before?.dashboard.otherAgents.map(agent => agent.agentId), [child.id]);
    const agent = endedAgent(nested);
    assert.ok(!("labels" in agent));
    f.rows.delete(nested.id);
    const ended = t.mock.method(runtime, "onAgentEnded");
    for (const event of sequence) {
      await f.hook("agent." + event + ".after", { agent });
      await ended.mock.calls.at(-1)?.result;
      assert.deepEqual((await outer())?.dashboard.otherAgents, before.dashboard.otherAgents);
    }
    assert.equal(ended.mock.callCount(), sequence.length);
    ended.mock.restore();
    for (let i = 0; i < 4097; i++) await runtime.onAgentEnded(paseo, { id: "unrelated-" + i });
    assert.ok(runtime["evictedCloseSeq"] > scanResult.scanSeq);
    assert.deepEqual((await outer())?.dashboard.otherAgents, before.dashboard.otherAgents);
    assert.equal(runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", f.root.id])), false);
  });
}

for (const event of ["close", "archive"]) {
  test("SDK " + event + " preserves member and conflict labels and rechecks mutable Commander metadata", async t => {
    const f = await fixture(t);
    const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
    const commander = { [METADATA_KEYS.kind]: "commander" };
    for (const kind of ["member", "conflict", "promoted", "demoted"]) {
      const parent = "outer-" + kind;
      const row = f.agent(kind, parent, {
        ...((kind === "member" || kind === "conflict") && { [LABEL_KEYS.role]: "backend" }),
        ...(kind === "conflict" && { [LABEL_KEYS.kind]: "commander" }),
      });
      if (kind === "demoted") row.metadata = commander;
      f.rows.set(row.id, row);
      await f.open(row, "resume");
      f.rows.delete(row.id);
      const agent = endedAgent(row);
      agent.metadata = kind === "demoted" ? {} : commander;
      await f.hook("agent." + event + ".after", { agent });
      const call = ended.mock.calls.at(-1)!;
      await call.result;
      assert.equal(call.arguments[1].id, row.id);
      const runtime = call.this as SwarmRuntimeService;
      assert.equal(runtime["treeCloseSeqByOwner"].has(JSON.stringify(["local", parent])), kind !== "promoted", kind);
    }
  });
}

test("a new SDK open supersedes the identity retained for a follow-up archive", async t => {
  const f = await fixture(t);
  const ended = t.mock.method(SwarmRuntimeService.prototype, "onAgentEnded");
  const nested = f.agent("reused", f.root.id, { [LABEL_KEYS.kind]: "commander" });
  f.rows.set(nested.id, nested);
  await f.open(nested);
  f.rows.delete(nested.id);
  await f.hook("agent.close.after", { agent: endedAgent(nested) });
  await ended.mock.calls[0].result;
  const runtime = ended.mock.calls[0].this as SwarmRuntimeService;
  const outer = JSON.stringify(["local", f.root.id]);
  assert.equal(runtime["treeCloseSeqByOwner"].has(outer), false);
  const member = f.agent(nested.id, f.root.id);
  f.rows.set(member.id, member);
  await f.open(member, "resume");
  f.rows.delete(member.id);
  await f.hook("agent.archive.after", { agent: endedAgent(member) });
  await ended.mock.calls[1].result;
  assert.ok(runtime["treeCloseSeqByOwner"].has(outer));
});

test("a nested Commander can start its first plan while workspace and empty V1 detail poll during launch checks", async t => {
  const f = await fixture(t);
  const nested = f.agent("fa49d658", f.root.id, { [LABEL_KEYS.kind]: "commander" });
  f.rows.set(nested.id, nested);
  const tool = (await f.open(nested))?.tools.find(entry => entry.name === "team_swarm_plan");
  assert.ok(tool);
  const target = { rootCommanderId: nested.id };
  const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
  assert.equal((await f.detail(target)).dashboard?.runId, null);
  const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
  const watermark = t.mock.method(runtime["lastCommittedScanSeq"], "set");
  const views = t.mock.method(runtime["views"], "set");
  const { providers } = f.context.paseo;
  const controls = providers.listControls.bind(providers);
  let release!: () => void;
  const resume = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  t.mock.method(providers, "listControls", async (...args: Parameters<typeof controls>) => {
    entered();
    await resume;
    return controls(...args);
  }, { times: 1 });
  const pending = tool.execute({ operationId: "initial", tasks: [task("first")], autoDispatch: false },
    { ...f.context, agent: nested, notifications });
  try {
    await Promise.race([waiting, Promise.resolve(pending).then(() => assert.fail("missing launch check"))]);
    const [panel, detail] = await Promise.all([
      f.handlers.get(getWorkspaceTeamStateRpc.name)!({ workspaceId: scope.workspaceId, agentId: nested.id }, f.context),
      f.detail(target),
    ]);
    assert.partialDeepStrictEqual(getWorkspaceTeamStateRpc.output.parse(panel), { dashboardVersion: 1 });
    assert.partialDeepStrictEqual(detail, { ok: true, found: false, board: null, dashboard: { runId: null } });
    assert.equal(reads.mock.calls.filter(call => call.arguments[1] === nested.id).length, 3);
    assert.equal(watermark.mock.callCount(), 0);
    assert.equal(views.mock.callCount(), 0);
  } finally {
    release();
  }
  const response = await pending;
  assert.equal(response.isError, undefined, response.text ?? "");
  assert.partialDeepStrictEqual(response.structuredContent, { ok: true, replayed: false, generation: 1 });
  assert.equal((await f.detail(target)).board?.tasks[0].taskId, "first");
  assert.equal((await f.detail()).found, false);
});

test("ten active detail polls plus workspace, changes and turn reads cannot preempt a plan or post", async t => {
  const f = await fixture(t);
  const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
  await f.plan([task("first")], false);
  const { board } = await f.detail();
  assert.ok(board);
  const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
  const preflight = runtime["preflight"].bind(runtime);
  const key = JSON.stringify(["local", f.root.id]);
  async function poll() {
    const start = runtime["lastCommittedScanSeq"].get(key)!;
    const previous = runtime["views"].get(key)!.scanSeq;
    const page = getSwarmChangesRpc.output.parse(await f.handlers.get(getSwarmChangesRpc.name)!({
      ...scope, runId: board!.runId, generation: board!.generation, afterSeq: 0, dashboardVersion: 1,
    }, f.context));
    assert.ok(page.ok && page.dashboard);
    for (let index = 0; index < 10; index++) assert.ok((await f.detail()).found);
    const panel = await f.handlers.get(getWorkspaceTeamStateRpc.name)!(scope, f.context);
    assert.equal(getWorkspaceTeamStateRpc.output.parse(panel).swarmBoard?.runId, board!.runId);
    await runtime.onAgentTurn(f.context.paseo, f.root);
    assert.ok(runtime["views"].get(key)!.scanSeq > previous);
    assert.equal(runtime["lastCommittedScanSeq"].get(key), start);
  }
  const checks = t.mock.fn(async (...args: Parameters<typeof preflight>) => {
    const result = await preflight(...args);
    await poll();
    return result;
  });
  runtime["preflight"] = checks;
  const planned = await f.call("team_swarm_plan", { operationId: "next", tasks: [task("second")], autoDispatch: false });
  assert.partialDeepStrictEqual(planned, { ok: true, replayed: false, revision: board.revision + 1 });
  assert.equal(checks.mock.callCount(), 1);
  const verify = runtime.verifyWorkspaceCommander.bind(runtime);
  const post = t.mock.fn(runtime["boardFromScan"].bind(runtime));
  runtime["boardFromScan"] = post;
  t.mock.method(runtime, "verifyWorkspaceCommander", async (...args: Parameters<typeof verify>) => {
    await poll();
    return verify(...args);
  }, { times: 1 });
  const posted = await f.call("team_swarm_board", {
    action: "post", operationId: "post", messageKind: "finding", body: "Ready", expectedVersion: board.revision + 1,
  });
  assert.partialDeepStrictEqual(posted, { ok: true, replayed: false, revision: board.revision + 2 });
  assert.equal(post.mock.callCount(), 1);
  const latest = (await f.detail()).board;
  assert.deepEqual(latest?.tasks.map(row => row.taskId), ["first", "second"]);
  assert.equal(latest?.recentMessages.length, 1);
});

for (const denial of ["MODE_CEILING_EXCEEDED", "TOOL_DISABLED", "CALLER_UNVERIFIED"] as const) {
  test("a plan refresh checks live launch authority before issuing a manual ticket: " + denial, async t => {
    const f = await fixture(t);
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    const brief = denial === "CALLER_UNVERIFIED";
    f.root.options.auto_accept = true;
    if (brief) await f.call("team_swarm_board", {
      action: "set_brief", operationId: "brief", brief: "Review", briefApproval: "required", expectedVersion: 0,
    });
    else await f.plan([task("first")], false);
    const { board } = await f.detail();
    assert.ok(board);
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const preflight = runtime["preflight"].bind(runtime);
    const before = runtime.getRootRunSnapshot("local", f.root.id)!.reservations;
    let checks = 0;
    runtime["preflight"] = async (...args) => {
      const launch = await preflight(...args);
      if (++checks !== 1) return launch;
      assert.equal(launch.evaluated, !brief);
      assert.equal(launch.decisions.size, 0);
      if (brief) {
        const approved = await runtime.decideBrief(f.context.paseo, {
          ...scope, runId: board.runId, generation: board.generation, operationId: "confirm",
          decision: "confirm", briefVersion: 1, expectedVersion: board.revision,
        });
        assert.ok(approved.ok);
      } else {
        await f.call("team_swarm_board", {
          action: "post", operationId: "concurrent", expectedVersion: board.revision, messageKind: "finding", body: "Ready",
        });
      }
      if (denial === "TOOL_DISABLED") {
        const capabilities = runtime["options"].getAgentCapabilities!;
        runtime["options"].getAgentCapabilities = id => ({ ...capabilities(id)!, disabledTools: ["create_agent"] });
      } else {
        const agents = f.context.paseo.agents;
        const ref = agents.ref.bind(agents);
        t.mock.method(agents, "ref", (id: string) => {
          const live = ref(id);
          if (id !== f.root.id) return live;
          const change = brief ? { providerUnavailable: true } : { options: { auto_accept: false } };
          return Object.assign(live, { refresh: async () => ({ agent: { ...f.root, ...change } }) });
        });
      }
      return launch;
    };
    const result = await f.call("team_swarm_plan", { operationId: "rechecked", tasks: [task("second")], autoDispatch: false });
    assert.equal(checks, 2);
    assert.partialDeepStrictEqual(result, { dispatches: [], results: [{ taskId: "second", errorCode: denial }] });
    assert.deepEqual(runtime.getRootRunSnapshot("local", f.root.id)!.reservations, before);
    assert.deepEqual(f.created, []);
  });
}

for (const denial of ["TOOL_DISABLED", "MODE_CEILING_EXCEEDED", "CALLER_UNVERIFIED"] as const) {
  test("six-label dispatch honors live " + denial + " at rename when host policy is available", async t => {
    const f = await fixture(t);
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    await f.detail();
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const settings = structuredClone(runtime["options"].getSettings());
    delete settings.swarmMode!.autoDispatch;
    delete settings.swarmMode!.peerWake;
    runtime["options"].getSettings = () => settings;
    const { paseo } = f.context;
    const workspace = paseo.workspaces.ref.bind(paseo.workspaces);
    t.mock.method(paseo.workspaces, "ref", (id: string) => ({ ...workspace(id), agents: undefined }));
    f.root.options.auto_accept = true;
    const store = runtime["store"];
    const write = store["writeSnapshot"].bind(store);
    const ref = paseo.agents.ref.bind(paseo.agents);
    const change = denial === "TOOL_DISABLED" ? { disabledTools: ["create_agent"] }
      : denial === "MODE_CEILING_EXCEEDED" ? { options: { auto_accept: false } } : { providerUnavailable: true };
    store["writeSnapshot"] = (...args) => {
      store["writeSnapshot"] = write;
      t.mock.method(paseo.agents, "ref", (id: string) => Object.assign(ref(id), {
        refresh: async () => ({ agent: { ...f.root, ...change } }),
      }));
      return write(...args);
    };
    for (const id of ["in-flight", "control"]) {
      const result = await runtime.planDispatch(paseo, f.root, { operationId: id, tasks: [task(id)] });
      assert.deepEqual(result, { ok: false, code: denial });
      assert.equal(runtime.getRootRunSnapshot("local", f.root.id), null);
    }
  });

  for (const boundary of ["queue", "rename"]) {
    test("live " + denial + " at the " + boundary + " boundary matches a new manual request", async t => {
      const f = await fixture(t);
      const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
      await f.detail();
      const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
      const store = runtime["store"];
      f.root.options.auto_accept = true;
      const { agents } = f.context.paseo;
      const ref = agents.ref.bind(agents);
      const change = denial === "TOOL_DISABLED" ? { disabledTools: ["create_agent"] }
        : denial === "MODE_CEILING_EXCEEDED" ? { options: { auto_accept: false } } : { providerUnavailable: true };
      let revoked = false;
      t.mock.method(agents, "ref", (id: string) => Object.assign(ref(id), {
        refresh: async () => ({ agent: revoked ? { ...f.root, ...change } : f.root }),
      }));
      const write = store["writeSnapshot"].bind(store);
      const published: number[] = [];
      store["writeSnapshot"] = async (...args) => {
        if (boundary === "rename") revoked = true;
        const committed = await write(...args);
        if (committed) published.push(JSON.parse(args[1]).reservations.length);
        return committed;
      };
      if (boundary === "queue") {
        const lock = store.withRootLock.bind(store);
        t.mock.method(store, "withRootLock", (...args: Parameters<typeof lock>) => {
          void lock("local", f.root.id, async () => { revoked = true; });
          return lock(...args);
        }, { times: 1 });
      }
      for (const id of ["in-flight", "control"]) {
        const result = await f.call("team_swarm_plan", { operationId: id, tasks: [task(id)], autoDispatch: false });
        assert.equal(revoked, true);
        assert.partialDeepStrictEqual(result, { dispatches: [], results: [{ taskId: id, state: "failed", errorCode: denial }] });
        assert.deepEqual(runtime.getRootRunSnapshot("local", f.root.id)?.reservations ?? [], []);
      }
      assert.ok(published.every(count => count === 0));
      assert.deepEqual(f.created, []);
    });
  }

  test("revocation after final preflight matches a fresh manual plan without another write: " + denial, async t => {
    const f = await fixture(t);
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    await f.detail();
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    f.root.options.auto_accept = true;
    const preflight = runtime["preflight"].bind(runtime);
    runtime["preflight"] = async (...args) => {
      const checked = await preflight(...args);
      runtime["preflight"] = preflight;
      assert.ok(checked.evaluated && !checked.decisions.size);
      if (denial === "TOOL_DISABLED") {
        const capabilities = runtime["options"].getAgentCapabilities!;
        runtime["options"].getAgentCapabilities = id => ({ ...capabilities(id)!, disabledTools: ["create_agent"] });
      } else {
        const { agents } = f.context.paseo;
        const ref = agents.ref.bind(agents);
        const change = denial === "CALLER_UNVERIFIED" ? { providerUnavailable: true } : { options: { auto_accept: false } };
        t.mock.method(agents, "ref", (id: string) => Object.assign(ref(id), {
          refresh: async () => ({ agent: { ...f.root, ...change } }),
        }));
      }
      return checked;
    };
    for (const id of ["in-flight", "control"]) {
      const result = await f.call("team_swarm_plan", { operationId: id, tasks: [task(id)], autoDispatch: false });
      assert.partialDeepStrictEqual(result, { dispatches: [], results: [{ taskId: id, state: "failed", errorCode: denial }] });
    }
    assert.deepEqual(runtime.getRootRunSnapshot("local", f.root.id)!.reservations, []);
  });
}

for (const claims of [false, true]) {
  test("partial revocation at rename restages only eligible tickets" + (claims ? " under workspace claims" : ""), async t => {
    const f = await fixture(t, { backendAutoAccept: true });
    f.root.options.auto_accept = true;
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    await f.detail();
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const { paseo } = f.context;
    const store = runtime["store"];
    if (claims) await f.plan([task("initial")], false);
    const write = store["writeSnapshot"].bind(store);
    const writes: boolean[] = [];
    store["writeSnapshot"] = async (...args) => {
      f.root.options.auto_accept = false;
      const committed = await write(...args);
      writes.push(committed);
      return committed;
    };
    const input = { operationId: "partial", autoDispatch: false, tasks: [
      { ...task("restricted"), ...(claims && { writePaths: ["restricted.ts"] }) },
      { ...task("allowed"), roleId: "frontend" },
    ] };
    const result = await runtime.planDispatch(paseo, f.root, input);
    assert.ok(result.ok);
    assert.deepEqual(writes, [false, true]);
    assert.partialDeepStrictEqual(result.results, [
      { taskId: "restricted", state: "failed", errorCode: "MODE_CEILING_EXCEEDED" },
      { taskId: "allowed", state: "manual" },
    ]);
    assert.deepEqual(result.dispatches.map(item => item.taskId), ["allowed"]);
    assert.deepEqual(runtime.getRootRunSnapshot("local", f.root.id)!.reservations.map(item => item.taskId),
      claims ? ["initial", "allowed"] : ["allowed"]);
    const replay = await runtime.planDispatch(paseo, f.root, input);
    assert.partialDeepStrictEqual(replay, { ok: true, replayed: true, dispatches: [],
      results: [{ taskId: "restricted", errorCode: "MODE_CEILING_EXCEEDED" }] });
  });
}

for (const principal of ["root", "lead"]) {
  test("a Lead cannot issue a Helper ticket after " + principal + " capability revocation at commit", async t => {
    const f = await fixture(t);
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    const [dispatch] = (await f.plan([{ ...task("delegate"), allowLeadSpawn: true }], false)).dispatches;
    const lead = f.agent("lead", f.root.id, dispatch.createAgentParams.labels);
    await f.open(lead);
    f.rows.set(lead.id, lead);
    await f.hook("agent.create.after", { agent: lead });
    const { board } = await f.detail();
    assert.ok(board);
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const { paseo } = f.context;
    const claimed = await runtime.executeBoardAction(paseo, lead, {
      action: "claim", taskId: "delegate", operationId: "claim", expectedVersion: board.revision,
    });
    assert.ok(claimed.ok);
    const store = runtime["store"];
    const write = store["writeSnapshot"].bind(store);
    const get = runtime["options"].getAgentCapabilities!;
    store["writeSnapshot"] = (...args) => {
      runtime["options"].getAgentCapabilities = id =>
        id === principal ? { ...get(id)!, disabledTools: ["create_agent"] } : get(id);
      return write(...args);
    };
    const result = await runtime.planDispatch(paseo, lead, {
      operationId: "helper", tasks: [task("helper")], autoDispatch: false,
    });
    assert.deepEqual(result, { ok: false, code: "TOOL_DISABLED" });
    const run = runtime.getRootRunSnapshot("local", f.root.id)!;
    assert.deepEqual(run.reservations.map(ticket => ticket.taskId), ["delegate"]);
    assert.deepEqual(run.board.tasks.map(task => task.taskId), ["delegate"]);
  });
}

for (const disabled of ["create_agent", "send_agent_prompt", "another_tool"]) {
  test("a capability revoked at the manual snapshot boundary blocks " + disabled, async t => {
    const f = await fixture(t);
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    await f.detail();
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const store = runtime["store"];
    const write = store["writeSnapshot"].bind(store);
    store["writeSnapshot"] = (...args) => {
      const get = runtime["options"].getAgentCapabilities!;
      runtime["options"].getAgentCapabilities = id => ({ ...get(id)!, disabledTools: [disabled] });
      return write(...args);
    };
    const result = await runtime.planDispatch(f.context.paseo, f.root, {
      operationId: "commit", tasks: [task("manual")], autoDispatch: false,
    });
    assert.deepEqual(result, { ok: false, code: "TOOL_DISABLED" });
    assert.equal(runtime.getRootRunSnapshot("local", f.root.id), null);
  });
}

test("a late SDK downgrade issues a full five-minute manual ticket with the persisted deadline", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
  await f.detail();
  const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
  const snapshot = () => runtime.getRootRunSnapshot("local", f.root.id)!;
  const coordinator = runtime["dispatcher"](f.context.paseo, "local");
  const dispatchAll = coordinator.dispatchAll.bind(coordinator);
  t.mock.method(coordinator, "dispatchAll", async (...args: Parameters<typeof dispatchAll>) => {
    const [staged] = snapshot().reservations;
    assert.equal(staged.autoDispatch, true);
    assert.equal(staged.expiresAtMs, now + 90_000);
    now += 1_000;
    const controls = t.mock.method(f.context.paseo.providers, "listControls", async () => { throw new Error("unverified"); });
    const outcomes = await dispatchAll(...args);
    controls.mock.restore();
    return outcomes;
  });
  const plan = await f.plan([task("downgrade")], true);
  assert.equal(plan.dispatches.length, 1);
  assert.ok(plan.dispatches[0].createAgentParams.labels[SWARM_TICKET_LABEL_KEY]);
  assert.equal(plan.dispatches[0].expiresAtMs, now + 300_000);
  assert.equal(snapshot().reservations[0].expiresAtMs, plan.dispatches[0].expiresAtMs);
});

for (const failure of ["cancel", "cancel-during-write", "revoke", "lower-mode", "lower-mode-during-write"] as const) {
  test("a mixed plan releases an unpublished SDK fallback on " + failure + " and replays the settled ledger", async t => {
    const f = await fixture(t);
    // A disabled tool would force both tasks to fall back during preflight.
    await f.open(f.root, "resume", { ...capabilities, workspaceManage: false });
    if (failure.startsWith("lower-mode")) f.root.options.auto_accept = true;
    const reads = t.mock.method(SwarmRuntimeService.prototype, "getWorkspaceBoardSnapshot");
    await f.detail();
    const runtime = reads.mock.calls[0].this as SwarmRuntimeService;
    const controller = new AbortController();
    const { paseo } = f.context;
    const coordinator = runtime["dispatcher"](paseo, "local");
    const dispatchAll = coordinator.dispatchAll.bind(coordinator);
    const snapshot = () => runtime.getRootRunSnapshot("local", f.root.id)!;
    const input = { operationId: "mixed", tasks: [
      task("dynamic"), { ...task("known"), isolation: "worktree", branchName: "feature" },
    ] };
    let initialDigest: string | null | undefined;
    t.mock.method(coordinator, "dispatchAll", async (...args: Parameters<typeof dispatchAll>) => {
      const { reservations } = snapshot();
      assert.equal(reservations.find(ticket => ticket.taskId === "dynamic")?.autoDispatch, true);
      initialDigest = reservations.find(ticket => ticket.taskId === "known")?.ticketDigest;
      const controls = t.mock.method(paseo.providers, "listControls", async () => { throw new Error("unverified"); });
      const outcomes = await dispatchAll(...args);
      controls.mock.restore();
      assert.equal(outcomes[0].mode, "manual");
      if (failure === "cancel") controller.abort();
      const lowerMode = () => {
        const ref = paseo.agents.ref.bind(paseo.agents);
        t.mock.method(paseo.agents, "ref", (id: string) => Object.assign(ref(id), {
          refresh: async () => ({ agent: { ...f.root, options: { auto_accept: false } } }),
        }));
      };
      if (failure === "cancel-during-write" || failure === "lower-mode-during-write") {
        const store = runtime["store"];
        const write = store["writeSnapshot"].bind(store);
        store["writeSnapshot"] = (...args) => {
          store["writeSnapshot"] = write;
          if (failure === "cancel-during-write") controller.abort();
          else lowerMode();
          return write(...args);
        };
      }
      if (failure === "revoke") {
        const get = runtime["options"].getAgentCapabilities!;
        runtime["options"].getAgentCapabilities = id => ({ ...get(id)!, disabledTools: ["create_agent"] });
      }
      if (failure === "lower-mode") lowerMode();
      return outcomes;
    }, { times: 1 });
    const result = await runtime.planDispatch(paseo, f.root, input, controller.signal);
    assert.ok(initialDigest);
    assert.ok(result.ok);
    const cancelled = failure === "cancel" || failure === "cancel-during-write";
    const expected = { taskId: "dynamic", state: cancelled ? "cancelled" : "failed",
      errorCode: cancelled ? "CANCELLED" : failure === "revoke" ? "TOOL_DISABLED" : "MODE_CEILING_EXCEEDED" };
    assert.partialDeepStrictEqual(result.results?.[0], expected);
    assert.equal(result.dispatches.some(item => item.taskId === "dynamic"), false);
    if (!cancelled) assert.equal(result.dispatches.length, 0);
    assert.equal(snapshot().reservations.find(ticket => ticket.taskId === "dynamic")?.status, "released");
    assert.ok(snapshot().reservations.every(ticket => ticket.status !== "reserved" || ticket.ticketDigest));
    const replay = await runtime.planDispatch(paseo, f.root, input);
    assert.ok(replay.ok && replay.replayed);
    assert.deepEqual(replay.dispatches, []);
    assert.partialDeepStrictEqual(replay.results?.[0], expected);
    assert.equal(replay.existingReservations.find(ticket => ticket.taskId === "dynamic")?.status, "released");
  });
}

test("default enforcement rejects a bare or role-tagged create without recording an open, and respects exemptions", async t => {
  const f = await fixture(t);
  const bare = f.agent("bare");
  f.rows.set(bare.id, bare);
  const withPreset = f.agent("child-with-preset", f.root.id);
  withPreset.metadata = { [METADATA_KEYS.presetId]: "default-fullstack" };
  for (const child of [bare, withPreset, f.agent("tagged", "root", { [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: "default" })]) {
    await assert.rejects(f.open(child), (error: unknown) => error instanceof SwarmPlanRequiredError &&
      error.code === "SWARM_PLAN_REQUIRED" && error.message.includes("team_swarm_plan"));
  }
  assert.equal((await f.session(bare.id)).capabilities, null);
  await f.open(bare, "resume");
  await f.open({ ...bare, id: "job", background: true });
  const nested = f.agent("nested", "root", { [LABEL_KEYS.kind]: "commander" });
  f.rows.set(nested.id, nested);
  assert.ok((await f.open(nested))?.tools.some(tool => tool.name === "team_swarm_plan"));
  await assert.rejects(f.open(f.agent("nested-child", nested.id)), SwarmPlanRequiredError);
  f.configure({ enforceSwarmDispatch: false });
  await f.open(f.agent("direct"));
  f.configure({ enabled: false, enforceSwarmDispatch: true });
  await f.open(f.agent("off"));
});

for (const change of ["disable", "unchanged", "still enforced"]) {
  test("a direct member uses the policy current after the parent refresh: " + change, async t => {
    const f = await fixture(t);
    const row = f.agent("in-flight", f.root.id, {
      [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: DEFAULT_TEAM_SETTINGS.defaultPresetId,
    });
    f.rows.set(row.id, row);
    const gate = t.mock.method(SwarmRuntimeService.prototype, "checkOpenDispatchGate");
    const opened = t.mock.method(SwarmRuntimeService.prototype, "onAgentOpened");
    const agents = f.context.paseo.agents;
    const ref = agents.ref.bind(agents);
    let parentReads = 0;
    t.mock.method(agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id !== f.root.id) return handle;
      return { ...handle, refresh: async () => {
        const snapshot = await handle.refresh();
        if (++parentReads === 1 && change !== "unchanged") {
          f.configure({ enforceSwarmDispatch: change === "still enforced" });
        }
        return snapshot;
      } };
    });
    if (change === "disable") {
      const result = await f.open(row);
      assert.match(result?.appendSystemPrompt?.[0] ?? "", /后端开发/);
      assert.deepEqual(result?.tools, []);
      assert.equal(gate.mock.callCount(), 2);
      assert.equal(parentReads, 1);
      assert.ok((await f.session(row.id)).capabilities);
    } else {
      await assert.rejects(f.open(row), SwarmPlanRequiredError);
      const checks = change === "unchanged" ? 1 : 2;
      assert.equal(gate.mock.callCount(), checks);
      assert.equal(parentReads, checks);
      assert.equal(opened.mock.callCount(), 0);
      assert.equal((await f.session(row.id)).capabilities, null);
    }
  });
}

test("a failed parent verification is stale when enforcement ends during the directory fallback", async t => {
  const f = await fixture(t);
  const row = f.agent("offline-parent", f.root.id, {
    [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: DEFAULT_TEAM_SETTINGS.defaultPresetId,
  });
  const agents = f.context.paseo.agents;
  const ref = agents.ref.bind(agents);
  t.mock.method(agents, "ref", (id: string) => id === f.root.id
    ? { ...ref(id), refresh: async () => { throw new Error("parent unavailable"); } } : ref(id));
  const list = t.mock.method(agents, "list", async () => {
    f.configure({ enforceSwarmDispatch: false });
    throw new Error("directory unavailable");
  }, { times: 1 });
  const gate = t.mock.method(SwarmRuntimeService.prototype, "checkOpenDispatchGate");
  const result = await f.open(row);
  assert.equal(list.mock.callCount(), 1);
  assert.equal(gate.mock.callCount(), 2);
  assert.match(result?.appendSystemPrompt?.[0] ?? "", /后端开发/);
  assert.deepEqual(result?.tools, []);
});

test("repeated settings changes exhaust the dispatch checks without applying a stale allow", async t => {
  const f = await fixture(t);
  const row = f.agent("unstable", null);
  f.rows.set(row.id, row);
  const original = SwarmRuntimeService.prototype.checkOpenDispatchGate;
  let checks = 0;
  t.mock.method(SwarmRuntimeService.prototype, "checkOpenDispatchGate", async function (
    this: SwarmRuntimeService, ...args: Parameters<typeof original>
  ) {
    const decision = await original.apply(this, args);
    if (++checks <= 4) f.configure({ enforceSwarmDispatch: true });
    return decision;
  });
  await assert.rejects(f.open(row), { code: "SWARM_DISPATCH_VERIFICATION_UNAVAILABLE" });
  assert.equal(checks, 3);
  assert.equal((await f.session(row.id)).capabilities, null);
});

for (const workspaceEnabled of [true, false]) {
  test("Composer opens top-level Commanders with the chosen team mode, workspace enabled = " + workspaceEnabled, async t => {
    const f = await fixture(t, { workspaceEnabled });
    for (const [id, metadata, enabled, presetId] of [
      ["modeling", { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "default-3d-modeling" }, true, "default-3d-modeling"],
      ["preset-only", { [METADATA_KEYS.presetId]: "default-fullstack" }, workspaceEnabled, "default-fullstack"],
      ["off", { [METADATA_KEYS.teamEnabled]: false, [METADATA_KEYS.presetId]: null }, false, "default-fullstack"],
      ["auto", { [METADATA_KEYS.teamEnabled]: null, [METADATA_KEYS.presetId]: null }, workspaceEnabled, "default-fullstack"],
    ] as const) {
      const row = f.agent(id, null);
      const request = { config: { cwd: row.cwd, provider: row.provider }, workspaceId: row.workspaceId, metadata };
      const created = await f.hook("agent.create.before", { request }) as PluginHookRequests["agent.create.before"] | undefined;
      row.metadata = created?.metadata ?? metadata;
      f.rows.set(id, row);
      const opened = await f.open(row);
      assert.equal(opened?.tools.some(tool => tool.name === "team_swarm_plan") ?? false, enabled, id);
      assert.partialDeepStrictEqual(await f.session(id), {
        sessionKind: "root-commander", isCommander: true, parentAgentId: null,
        activePresetId: presetId, effectiveEnabled: enabled,
      }, id);
    }
  });
}

test("parentless interactive team markers cannot acquire top-level Commander rights", async t => {
  const f = await fixture(t);
  const role = f.agent("detached-role", null, { [LABEL_KEYS.role]: "backend" });
  const marked = (id: string, metadata: Open["metadata"]) => ({ ...f.agent(id, null), metadata });
  for (const row of [
    role,
    f.agent("preset-label", null, { [LABEL_KEYS.preset]: "default-fullstack" }),
    f.agent("preset-id-label", null, { [METADATA_KEYS.presetId]: "default-fullstack" }),
    f.agent("detached-ticket", null, { [SWARM_TICKET_LABEL_KEY]: "Z".repeat(22) }),
    marked("role-id", { [METADATA_KEYS.roleId]: "backend" }),
    marked("role", { [LABEL_KEYS.role]: "backend" }),
    marked("preset", { [LABEL_KEYS.preset]: "default-fullstack" }),
    marked("quoted-preset-id", { "'paseo-team-manager.presetId'": "default-fullstack" }),
    marked("detached-metadata", { "paseo-team-manager.swarm-custom": "marked" }),
    marked("detached-digest", { [SWARM_LAUNCH_DIGEST_KEY]: "invalid" }),
  ]) {
    f.rows.set(row.id, row);
    await assert.rejects(f.open(row), SwarmPlanRequiredError);
    assert.equal((await f.session(row.id)).capabilities, null);
  }
  for (const row of [f.agent("human", null), f.agent("explicit", null, { [LABEL_KEYS.kind]: "commander" })]) {
    f.rows.set(row.id, row);
    assert.ok((await f.open(row))?.tools.some(tool => tool.name === "team_swarm_plan"));
  }
  f.configure({ enforceSwarmDispatch: false });
  await f.open(role);
});

test("quoted metadata roles conflict with explicit Commander labels on first open", async t => {
  const f = await fixture(t);
  const row = f.agent("ambiguous", f.root.id, { [LABEL_KEYS.kind]: "commander" });
  row.metadata = { '"paseo-team-manager.role"': "backend" };
  f.rows.set(row.id, row);
  await assert.rejects(f.open(row), SwarmPlanRequiredError);
  assert.equal((await f.session(row.id)).capabilities, null);
});

test("declaring a Commander cannot hide stripped or unverified dispatch fields", async t => {
  const f = await fixture(t);
  for (const parent of [null, f.root.id]) {
    for (const key of ["paseo-team-manager.swarmUnverified", "'paseo-team-manager.swarm-extra'"]) {
      const row = f.agent("unverified-" + f.rows.size, parent, { [LABEL_KEYS.kind]: "commander" });
      row.metadata = { [key]: true };
      f.rows.set(row.id, row);
      await assert.rejects(f.open(row), SwarmPlanRequiredError);
      assert.equal((await f.session(row.id)).capabilities, null);
    }
  }
});

test("a detached role is still gated when its session opts in to a disabled workspace", async t => {
  const f = await fixture(t, { workspaceEnabled: false });
  assert.equal(f.commander, undefined);
  const row = f.agent("session-enabled", null, { [LABEL_KEYS.role]: "backend" });
  row.metadata = { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "default-fullstack" };
  f.rows.set(row.id, row);
  await assert.rejects(f.open(row), SwarmPlanRequiredError);
  assert.equal((await f.session(row.id)).capabilities, null);
});

test("discarding untrusted create metadata still requires authorization on detached first open", async t => {
  const f = await fixture(t);
  const request = {
    config: { cwd: f.root.cwd, provider: "codex" }, workspaceId: scope.workspaceId,
    metadata: { "paseo-team-manager.swarm-dispatch": "untrusted-id", keep: true },
  };
  const created = await f.hook("agent.create.before", { request }) as PluginHookRequests["agent.create.before"];
  assert.equal(created.metadata?.keep, true);
  assert.doesNotMatch(JSON.stringify(created.metadata), /untrusted-id/);
  const row = { ...f.agent("detached-stripped", null), metadata: created.metadata };
  f.rows.set(row.id, row);
  await assert.rejects(f.open(row), SwarmPlanRequiredError);
  assert.equal((await f.session(row.id)).capabilities, null);
  await f.open({ ...row, background: true });
  f.configure({ enforceSwarmDispatch: false });
  const disabled = await f.hook("agent.create.before", { request }) as PluginHookRequests["agent.create.before"];
  assert.deepEqual(disabled.metadata, { keep: true, "paseo-team-manager.swarmUnverified": true });
  await f.open({ ...row, metadata: disabled.metadata });
});

test("invalid settings at create preserve a stripped dispatch marker for enforcement after recovery", async t => {
  const f = await fixture(t, { invalidSettings: true });
  const request = {
    config: { cwd: f.root.cwd, provider: "codex" }, workspaceId: scope.workspaceId,
    metadata: { '"paseo-team-manager.swarm-dispatch"': "invalid" },
  };
  const created = await f.hook("agent.create.before", { request }) as PluginHookRequests["agent.create.before"];
  assert.deepEqual(created.metadata, { "paseo-team-manager.swarmUnverified": true });
  f.configure({ enabled: true, enforceSwarmDispatch: true });
  const row = { ...f.agent("stripped-while-invalid", null), metadata: created.metadata };
  f.rows.set(row.id, row);
  await assert.rejects(f.open(row), SwarmPlanRequiredError);
  assert.equal((await f.session(row.id)).capabilities, null);
  assert.ok((await f.open(f.root))?.tools.some(tool => tool.name === "team_swarm_plan"));
});

test("recovery after the first dispatch check revalidates stripped metadata before attaching tools", async t => {
  const f = await fixture(t, { invalidSettings: true });
  const request = {
    config: { cwd: f.root.cwd, provider: "codex" }, workspaceId: scope.workspaceId,
    metadata: { "paseo-team-manager.swarm-dispatch": "untrusted" },
  };
  const created = await f.hook("agent.create.before", { request }) as PluginHookRequests["agent.create.before"];
  assert.deepEqual(created.metadata, { "paseo-team-manager.swarmUnverified": true });
  const row = { ...f.agent("recovery-during-open", null), metadata: created.metadata };
  f.rows.set(row.id, row);
  const original = SwarmRuntimeService.prototype.checkOpenDispatchGate;
  const readiness: boolean[] = [];
  t.mock.method(SwarmRuntimeService.prototype, "checkOpenDispatchGate", async function (
    this: SwarmRuntimeService, ...args: Parameters<typeof original>
  ) {
    readiness.push(this.isReady());
    const gate = await original.apply(this, args);
    if (readiness.length === 1) f.configure({ enabled: true, enforceSwarmDispatch: true });
    return gate;
  });
  const opened = t.mock.method(SwarmRuntimeService.prototype, "onAgentOpened");
  await assert.rejects(f.open(row), SwarmPlanRequiredError);
  assert.deepEqual(readiness, [false, true]);
  assert.equal(opened.mock.callCount(), 0);
  assert.equal((await f.session(row.id)).capabilities, null);
});

for (const detached of [true, false]) {
  test("enabling enforcement during Commander roster lookup rechecks preset labels, detached = " + detached, async t => {
    const f = await fixture(t);
    f.configure({ enforceSwarmDispatch: false });
    const row = f.agent("changed-during-lookup", null, detached ? { [LABEL_KEYS.preset]: "default-fullstack" } : {});
    row.metadata = { [METADATA_KEYS.presetId]: "default-fullstack" };
    f.rows.set(row.id, row);
    const agents = f.context.paseo.agents;
    const list = agents.list.bind(agents);
    const lookup = t.mock.method(agents, "list", (options: Parameters<typeof list>[0]) => {
      f.configure({ enforceSwarmDispatch: true });
      return list(options);
    }, { times: 1 });
    if (detached) {
      await assert.rejects(f.open(row), SwarmPlanRequiredError);
      assert.equal((await f.session(row.id)).capabilities, null);
    } else {
      assert.ok((await f.open(row))?.tools.some(tool => tool.name === "team_swarm_plan"));
      assert.ok((await f.session(row.id)).capabilities);
    }
    assert.ok(lookup.mock.callCount() > 0);
  });
}

test("launch rejections accept only fixed reason codes at runtime", () => {
  for (const reason of [undefined, "constructor", "__proto__", "/private/workspace", "TICKET_NOT_FOUND\nsecret"]) {
    const error = new SwarmLaunchRejected(reason as ConstructorParameters<typeof SwarmLaunchRejected>[0]);
    assert.equal(error.message, "SWARM_LAUNCH_MISMATCH");
  }
});

test("manual plan tickets bind once, reject forged and expired creates, and enforce Lead dispatch", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  const plan = await f.plan([{ ...task("lead"), allowLeadSpawn: true }, task("late")], false);
  assert.equal(plan.dispatches.length, 2);
  const [lead, late] = plan.dispatches;
  const token = lead.createAgentParams.labels[SWARM_TICKET_LABEL_KEY];
  assert.ok(token);
  assert.equal(lead.expiresAtMs, now + 300_000);
  const rejected = (reason: string) => (error: unknown) => {
    assert.ok(error instanceof SwarmLaunchRejected);
    assert.ok(error.message.startsWith("SWARM_LAUNCH_MISMATCH: " + reason + " "));
    for (const value of [token, f.root.cwd, lead.dispatchId, late.dispatchId, "Z".repeat(22), "/private/workspace"]) {
      assert.equal(error.message.includes(value), false);
    }
    if (reason === "RESERVATION_EXPIRED") assert.match(error.message, /新的 operationId.*team_swarm_plan.*勿重试旧工单/);
    return true;
  };
  const forged = f.agent("forged", "root", { [SWARM_TICKET_LABEL_KEY]: "Z".repeat(22) });
  f.rows.set(forged.id, forged);
  await assert.rejects(f.open(forged), rejected("TICKET_NOT_FOUND"));
  assert.equal((await f.session(forged.id)).capabilities, null);
  f.rows.delete(forged.id);
  const worker = f.agent("worker", "root", { [SWARM_TICKET_LABEL_KEY]: token });
  await assert.rejects(f.open({ ...worker, workspaceId: "/private/workspace" }), rejected("TARGET_MISMATCH"));
  now += 120_000;
  const opened = await f.open(worker);
  assert.ok(opened?.tools.some(tool => tool.name === "team_swarm_board"));
  f.rows.set(worker.id, worker);
  await f.hook("agent.create.after", { agent: worker });
  await assert.rejects(f.open(f.agent("copy", "root", lead.createAgentParams.labels)), rejected("TICKET_ALREADY_USED"));
  await assert.rejects(f.open(worker), rejected("TICKET_ALREADY_USED"));
  assert.ok((await f.open(worker, "resume"))?.tools.some(tool => tool.name === "team_swarm_board"));
  await assert.rejects(f.open(f.agent("child", worker.id)), SwarmPlanRequiredError);
  const detail = await f.detail();
  assert.deepEqual(detail.dashboard?.members.map(row => row.agentId), [f.root.id, worker.id]);
  assert.equal(JSON.stringify(detail).includes(token), false);
  now = late.expiresAtMs + 1;
  await assert.rejects(f.open(f.agent("expired", "root", late.createAgentParams.labels)), rejected("RESERVATION_EXPIRED"));
});

test("auto dispatch deduplicates adjacent role labels in agents.create and preserves the board title", async t => {
  const f = await fixture(t);
  const { workspaces } = f.context.paseo;
  const ref = workspaces.ref.bind(workspaces);
  const workspace = ref(scope.workspaceId);
  const create = t.mock.method(workspace.agents, "create");
  t.mock.method(workspaces, "ref", (id: string) => id === scope.workspaceId ? workspace : ref(id));
  const title = "[backend][backend]Astra 拆解";
  const plan = await f.plan([{ ...task("auto-title"), title }], true);
  const deadline = performance.now() + 4000;
  while (!f.sends.length && performance.now() < deadline) await delay(15);
  assert.equal(f.sends.length, 1, JSON.stringify(plan.results));
  assert.equal(create.mock.callCount(), 1);
  assert.equal((await f.detail()).board?.tasks[0].title, title);
  assert.equal(create.mock.calls[0].arguments[0].title, "[backend] Astra 拆解");
});

test("auto dispatch crosses create.before and open.before with the tool receipt and publishes the bound member", async t => {
  const f = await fixture(t);
  const plan = await f.plan([task("auto")], true);
  assert.deepEqual(plan.dispatches, []);
  const deadline = performance.now() + 4000;
  while (!f.sends.length && performance.now() < deadline) await delay(15);
  assert.equal(f.created.length, 1, JSON.stringify(plan.results));
  assert.deepEqual(f.sends, f.created);
  const detail = await f.detail();
  assert.ok(detail.dashboard?.members.some(member => member.agentId === f.created[0]));
  assert.doesNotMatch(JSON.stringify(detail), /configDigest|createNonce|swarm-launch-config-digest|deliveryState/);
});

test("a confirmed rename invalidates an empty directory, and an archive revokes it immediately", async t => {
  const f = await fixture(t);
  f.rows.set("outside", f.agent("outside"));
  f.rows.set("hidden", f.agent("hidden", "foreign"));
  const empty = await f.detail();
  assert.equal(empty.ok, true);
  assert.equal(empty.found, false);
  assert.equal(empty.dashboard?.runId, null);
  assert.deepEqual(empty.dashboard?.otherAgents.map(row => row.agentId), ["outside"]);
  assert.doesNotMatch(JSON.stringify(empty), /hidden|foreign/);
  const events: SwarmDirectoryUpdatesEvent[] = [];
  const stop = await f.handlers.get(swarmDirectoryUpdatesSubscription.name)!(scope, {
    ...f.context, push: async e => { events.push(swarmDirectoryUpdatesSubscription.event.parse(e)); },
  }) as () => void;
  await f.call("team_rename_session", { title: "Directory refresh" });
  await delay(410);
  assert.deepEqual(events.map(event => event.reason), ["sync", "dirty"]);
  assert.equal((await f.detail()).agentTitles?.[0].title, "Directory refresh");
  Object.assign(f.root, { archivedAt: new Date().toISOString() });
  await f.hook("agent.archive.after", { agent: f.root });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1)?.reason, "revoked");
  assert.equal((await f.detail()).ok, false);
  stop();
});

test("confirmed rename invalidates a lagging directory even when the management baseline write fails", async t => {
  const f = await fixture(t);
  const { paseo } = f.context;
  const ref = paseo.agents.ref.bind(paseo.agents);
  const previous = { ...f.root };
  t.mock.method(paseo.agents, "ref", (id: string) => ({
    ...ref(id), setMetadata: async () => { throw new Error("offline"); },
  }));
  t.mock.method(paseo.agents, "list", async () => ({ entries: [{ agent: previous }], pageInfo: { nextCursor: null } }));
  const events: string[] = [];
  const stop = await f.handlers.get(swarmDirectoryUpdatesSubscription.name)!(scope, {
    ...f.context, push: async e => { events.push(swarmDirectoryUpdatesSubscription.event.parse(e).reason); },
  }) as () => void;
  const rename = f.commander?.tools.find(tool => tool.name === "team_rename_session");
  assert.ok(rename);
  const result = await rename.execute({ title: "Confirmed write" }, { ...f.context, agent: f.root, notifications });
  assert.partialDeepStrictEqual(result.structuredContent, { reason: "metadata-update-failed" });
  await delay(410);
  assert.deepEqual(events, ["sync", "dirty"]);
  assert.equal((await f.detail()).agentTitles?.[0].title, "Confirmed write");
  stop();
});

async function messageViews(f: Awaited<ReturnType<typeof fixture>>) {
  const detail = await f.detail();
  assert.ok(detail.board && detail.dashboard);
  const { runId, generation } = detail.board;
  const changes = async (afterSeq: number, limit = 100) => getSwarmChangesRpc.output.parse(
    await f.handlers.get(getSwarmChangesRpc.name)!({ ...scope, runId, generation, afterSeq, limit, dashboardVersion: 1 }, f.context));
  const workspace = getWorkspaceTeamStateRpc.output.parse(await f.handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: scope.workspaceId, agentId: f.root.id,
  }, f.context));
  const page = await changes(0);
  assert.ok(page.ok && workspace.swarmBoard);
  assert.deepEqual(workspace.swarmBoard.recentMessages, detail.board.recentMessages);
  assert.deepEqual(page.recentMessages, detail.board.recentMessages);
  assert.deepEqual(workspace.swarmBoard.contracts, detail.board.contracts);
  assert.deepEqual(page.contracts, detail.board.contracts);
  assert.deepEqual(detail.dashboard.messageRoutes.map(row => row.messageId), detail.board.recentMessages.map(row => row.messageId));
  return { board: detail.board, dashboard: detail.dashboard, changes, page };
}

test("workspace, detail and event pages return directed, scoped and contract bodies with their original formatting", async t => {
  const f = await fixture(t);
  await f.plan([task("api")], true);
  const deadline = performance.now() + 4000;
  while (!f.sends.length && performance.now() < deadline) await delay(15);
  assert.equal(f.created.length, 1);
  const title = "TypeError: /tmp/schema.ts\n\tGET /api/v1";
  const direct = "diff --git a/api b/api\n\t+process.env.MODE";
  const scoped = "报错 KeyError: /Users/dev/log";
  const contract = "契约正文 /api".padEnd(1500, "字");
  const plain = "无摘要\nTypeError: \t/updates";
  const post = (operationId: string, fields: object) => f.call("team_swarm_board", {
    action: "post", messageKind: "finding", operationId, ...fields,
  });
  await post("direct", { messageKind: "mention", toAgentId: f.created[0], body: direct, summary: "摘要" });
  await post("scoped", { taskId: "api", body: scoped });
  await post("plain", { body: plain });
  const beforeContract = (await f.detail()).board!;
  await post("contract", { messageKind: "contract", contractKey: "schema", contractValue: contract,
    summary: title, expectedVersion: beforeContract.revision });
  const { board, page, changes } = await messageViews(f);
  assert.deepEqual(board.recentMessages.map(message => message.body), [direct, scoped, plain, contract]);
  assert.equal(board.contracts?.[0].summary, title);
  assert.doesNotMatch(JSON.stringify(page.events), /TypeError|KeyError|diff --git|\/tmp\/schema/);
  const idle = await changes(page.eventSeq);
  assert.ok(idle.ok && !Object.hasOwn(idle, "recentMessages"));
  let cursor = 0;
  const kinds = new Set<string>();
  while (cursor < page.eventSeq) {
    const delta = await changes(cursor, 1);
    assert.ok(delta.ok && delta.nextAfterSeq > cursor);
    const [event] = delta.events;
    kinds.add(event.kind);
    if (event.kind === "message_posted" || event.kind === "contract_updated") {
      assert.deepEqual(delta.recentMessages, board.recentMessages);
    } else {
      assert.equal(Object.hasOwn(delta, "recentMessages"), false, event.kind);
    }
    cursor = delta.nextAfterSeq;
  }
  assert.ok(kinds.has("task_created") && kinds.has("message_posted") && kinds.has("contract_updated"));
});

test("workspace, detail and changes keep the newest 50 full length Chinese messages", async t => {
  const f = await fixture(t);
  await f.plan([task("api")], false);
  const bodies = Array.from({ length: 51 }, (_, i) => ("消息" + i).padEnd(1500, "文"));
  for (const [index, body] of bodies.entries()) {
    await f.call("team_swarm_board", { action: "post", operationId: "msg-" + index, messageKind: "finding", body });
  }
  const { board, dashboard } = await messageViews(f);
  assert.deepEqual(board.recentMessages.map(message => message.body), bodies.slice(1));
  assert.equal(dashboard.messageRoutes.length, 50);
});

test("workspace, detail and changes redact whole historical messages before truncation or cleaning", async t => {
  const f = await fixture(t);
  const { runtime } = await captureOuterScan(t, f);
  await f.plan([task("api")], false);
  const secrets = [
    "api_key=fixture", "password=fixture", "Bearer fixture", "https://user@example.test", "nonce=fixture",
    "ptm_swarm=fixture", "ticketDigest=" + "a".repeat(32), "pass\x00word=fixture", "Bea\u202erer fixture",
    "x\x00sk-fixture", "api_\ud800key=fixture", "Authorization:\nBasic fixture",
  ];
  const bodies = [...secrets, ...secrets.map(value => "字".repeat(420) + " " + value),
    "\x00\u202e\udfff", "保\x00留\ud800\t换行\n和\u2066路径 /tmp/log"];
  for (const [index] of bodies.entries()) {
    await f.call("team_swarm_board", { action: "post", operationId: "message-" + index, messageKind: "finding", body: "old" });
  }
  const current = (await f.detail()).board!;
  await f.call("team_swarm_board", { action: "post", operationId: "contract", messageKind: "contract",
    contractKey: "api", contractValue: "GET /api", expectedVersion: current.revision });
  // Exercise the read boundary independently of the current write and snapshot validators.
  const stored = runtime.getRootRunSnapshot("local", f.root.id)!;
  const messages = stored.board.messages.map((message, index) => ({ ...message, body: bodies[index] ?? message.body }));
  const contracts = stored.board.contracts.map(contract => ({ ...contract, title: "字".repeat(350) + " password=fixture" }));
  const historical = { ...stored, board: { ...stored.board, messages, contracts } };
  runtime["store"]["roots"].set(fileName("local", f.root.id), historical);
  const { board } = await messageViews(f);
  assert.equal(board.contracts?.[0].summary, "[REDACTED]");
  assert.deepEqual(board.recentMessages.map(message => message.body), [
    ...Array(secrets.length * 2).fill("[REDACTED]"), "", "保留\t换行\n和路径 /tmp/log", "GET /api",
  ]);
});

test("legacy path contract keys keep detail, changes and workspace readable after cold load", async t => {
  const f = await fixture(t, { legacyContractKeys: ["/api/v1", "api/v1", "orders"] });
  assert.equal(swarmContractKeyInput.safeParse("/api/v1").success, false);
  const { board, dashboard } = await messageViews(f);
  assert.deepEqual(board.contracts?.map(item => [item.contractKey, item.summary]), [
    ["[REDACTED]", "Title 0"], ["api/v1", "Title 1"], ["orders", "Title 2"],
  ]);
  assert.deepEqual(board.recentMessages.slice(-3).map(message => message.body), ["Contract 0", "Contract 1", "Contract 2"]);
  assert.equal(dashboard.messageRoutes.at(-1)?.contractKey, "orders");
  assert.doesNotMatch(JSON.stringify([board, dashboard]), /"\/api\/v1"/);
});

test("persisted directed messages stay aligned with routes cropped to 256 KiB", async t => {
  const f = await fixture(t, { withHistory: true });
  f.rows.set("outside", f.agent("outside"));
  const detail = await f.detail();
  assert.ok(detail.board && detail.dashboard);
  const { runId, generation } = detail.board;
  const changes = await f.handlers.get(getSwarmChangesRpc.name)!({
    ...scope, runId, generation, afterSeq: 0, dashboardVersion: 1,
  }, f.context);
  const page = getSwarmChangesRpc.output.parse(changes);
  const workspace = getWorkspaceTeamStateRpc.output.parse(await f.handlers.get(getWorkspaceTeamStateRpc.name)!({
    workspaceId: scope.workspaceId, agentId: f.root.id,
  }, f.context));
  assert.equal(workspace.dashboardVersion, 1);
  assert.deepEqual(workspace.swarmBoard?.recentMessages, detail.board.recentMessages);
  assert.ok(workspace.swarmBoard?.recentMessages.every(message => message.body === "Private body"));
  assert.deepEqual(page.dashboard, detail.dashboard);
  assert.equal(detail.dashboard.truncated, true);
  assert.ok(detail.dashboard.messageRoutes.length > 0 && detail.dashboard.messageRoutes.length < 50);
  assert.ok(Buffer.byteLength(JSON.stringify(detail.dashboard)) <= MAX_SWARM_DASHBOARD_PROJECTION_BYTES);
  assert.deepEqual(detail.agentTitles?.map(row => row.agentId), ["root", "outside"]);
  assert.doesNotMatch(JSON.stringify([detail.dashboard, page.dashboard, page.events]), /Private body/);
  const denied = await f.detail({ workspaceId: "foreign" });
  assert.deepEqual(denied, { found: false, board: null, ok: false, error: "swarm-board-unavailable" });
});
