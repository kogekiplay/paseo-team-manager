import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../../index.server.ts";
import {
  MAX_SWARM_DASHBOARD_PROJECTION_BYTES, getSessionTeamStateRpc, getSwarmBoardDetailRpc, getSwarmChangesRpc, getWorkspaceTeamStateRpc,
  swarmDirectoryUpdatesSubscription, type SwarmDirectoryUpdatesEvent,
} from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { SWARM_TICKET_LABEL_KEY } from "../../shared/swarm-plan.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SWARM_LAUNCH_DIGEST_KEY } from "../swarm-dispatch.ts";
import { SwarmLaunchRejected, SwarmPlanRequiredError, SwarmRuntimeService, type SwarmDispatch } from "../swarm-runtime.ts";
import { SwarmStore } from "../swarm-store.ts";
import { capabilities, commanderSnapshot, notifications } from "./test-helpers.ts";

type Open = PluginHookRequests["agent.open.before"];
type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type Handler = (input: object, context: { paseo: HostPaseoApi; signal: AbortSignal; push?: (event: unknown) => Promise<void> }) => unknown;
const modes = [{ id: "plan", label: "Plan", isUnattended: false }, { id: "admin", label: "Admin", isUnattended: true }];
const scope = { workspaceId: "main", rootCommanderId: "root" };
const task = (taskId: string) => ({ taskId, roleId: "backend", title: taskId, goal: "Review " + taskId });

async function fixture(t: TestContext, { withHistory = false, invalidSettings = false, workspaceEnabled = true } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "swarm-v020-"));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = parseTeamSettings({
    ...DEFAULT_TEAM_SETTINGS, allowCommanderSessionRename: true, autoArchiveStaleSubagents: false,
    workspaceOverrides: workspaceEnabled ? {} : { [scope.workspaceId]: { enabled: false } },
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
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
  if (withHistory) {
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
  async function open(row: typeof root, reason: Open["reason"] = "create") {
    const { id, workspaceId, provider, title, background, labels, metadata } = row;
    const request: Open = { agentId: id, workspaceId, provider, cwd, reason, purpose: "interactive",
      title, background, labels, metadata, tools: [], env: {}, mcpServers: {}, capabilities };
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

test("default enforcement rejects a bare or role-tagged create without recording an open, and respects exemptions", async t => {
  const f = await fixture(t);
  const bare = f.agent("bare");
  f.rows.set(bare.id, bare);
  for (const child of [bare, f.agent("tagged", "root", { [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: "default" })]) {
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

test("parentless interactive team markers cannot acquire top-level Commander rights", async t => {
  const f = await fixture(t);
  const role = f.agent("detached-role", null, { [LABEL_KEYS.role]: "backend" });
  const metadata = f.agent("detached-metadata", null);
  metadata.metadata = { "paseo-team-manager.swarm-custom": "marked" };
  const preset = f.agent("detached-preset", null);
  preset.metadata = { "paseo-team-manager.presetId": "default-fullstack" };
  const forged = f.agent("detached-ticket", null, { [SWARM_TICKET_LABEL_KEY]: "Z".repeat(22) });
  const digest = f.agent("detached-digest", null);
  digest.metadata = { [SWARM_LAUNCH_DIGEST_KEY]: "invalid" };
  for (const row of [role, metadata, preset, forged, digest]) {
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

test("the dispatch gate honors a detached session enabling its preset in a disabled workspace", async t => {
  const f = await fixture(t, { workspaceEnabled: false });
  assert.equal(f.commander, undefined);
  const row = f.agent("session-enabled", null);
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

test("a policy change during Commander roster lookup rolls back the provisional open", async t => {
  const f = await fixture(t);
  f.configure({ enforceSwarmDispatch: false });
  const row = f.agent("changed-during-lookup", null);
  row.metadata = { [METADATA_KEYS.presetId]: "default-fullstack" };
  f.rows.set(row.id, row);
  const agents = f.context.paseo.agents;
  const list = agents.list.bind(agents);
  t.mock.method(agents, "list", (options: Parameters<typeof list>[0]) => {
    f.configure({ enforceSwarmDispatch: true });
    return list(options);
  }, { times: 1 });
  await assert.rejects(f.open(row), SwarmPlanRequiredError);
  assert.equal((await f.session(row.id)).capabilities, null);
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
  const forged = f.agent("forged", "root", { [SWARM_TICKET_LABEL_KEY]: "Z".repeat(22) });
  f.rows.set(forged.id, forged);
  await assert.rejects(f.open(forged), SwarmLaunchRejected);
  assert.equal((await f.session(forged.id)).capabilities, null);
  f.rows.delete(forged.id);
  const worker = f.agent("worker", "root", { [SWARM_TICKET_LABEL_KEY]: token });
  const opened = await f.open(worker);
  assert.ok(opened?.tools.some(tool => tool.name === "team_swarm_board"));
  f.rows.set(worker.id, worker);
  await f.hook("agent.create.after", { agent: worker });
  await assert.rejects(f.open(f.agent("copy", "root", lead.createAgentParams.labels)), SwarmLaunchRejected);
  await assert.rejects(f.open(worker), SwarmLaunchRejected);
  assert.ok((await f.open(worker, "resume"))?.tools.some(tool => tool.name === "team_swarm_board"));
  await assert.rejects(f.open(f.agent("child", worker.id)), SwarmPlanRequiredError);
  const detail = await f.detail();
  assert.deepEqual(detail.dashboard?.members.map(row => row.agentId), [f.root.id, worker.id]);
  assert.equal(JSON.stringify(detail).includes(token), false);
  now = late.expiresAtMs + 1;
  await assert.rejects(f.open(f.agent("expired", "root", late.createAgentParams.labels)), SwarmLaunchRejected);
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

test("persisted private traffic is redacted and cropped to 256 KiB across workspace, detail and changes", async t => {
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
  assert.ok(workspace.swarmBoard?.recentMessages.every(message => message.body === "[REDACTED]"));
  assert.deepEqual(page.dashboard, detail.dashboard);
  assert.equal(detail.dashboard.truncated, true);
  assert.ok(detail.dashboard.messageRoutes.length > 0 && detail.dashboard.messageRoutes.length < 50);
  assert.ok(Buffer.byteLength(JSON.stringify(detail.dashboard)) <= MAX_SWARM_DASHBOARD_PROJECTION_BYTES);
  assert.deepEqual(detail.agentTitles?.map(row => row.agentId), ["root", "outside"]);
  assert.doesNotMatch(JSON.stringify([workspace, detail, page]), /Private body/);
  const denied = await f.detail({ workspaceId: "foreign" });
  assert.deepEqual(denied, { found: false, board: null, ok: false, error: "swarm-board-unavailable" });
});
