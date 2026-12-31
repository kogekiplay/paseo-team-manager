import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  DEFAULT_TEAM_SETTINGS, LABEL_KEYS, PARENT_AGENT_ID_LABEL, SETTINGS_VERSION, computeMemberConfigFingerprint, computeTeamSyncFingerprint,
  createDefaultPresets, downgradeTeamSettingsV019ToV018, downgradeTeamSettingsV10ToV9, parseTeamSettings,
} from "../../shared/settings.ts";
import { resolveEffectiveTeamConfig } from "../../shared/policy.ts";
import { applyAgentOpenBefore } from "../hooks.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt } from "../../shared/prompt-builder.ts";
import { buildSwarmModeTogglePatch, computeSwarmGeneration, resolveSwarmModeState } from "../../shared/swarm-mode.ts";
import { postSwarmMessage } from "../../shared/swarm-board.ts";
import { SWARM_METADATA_KEYS } from "../../shared/swarm-scope.ts";
import {
  getSwarmChangesRpc, getSwarmRuntimeStatusRpc, getWorkspaceBadgesSnapshotRpc,
  swarmChangesOutputSchema, swarmEventsOutputSchema, swarmRuntimeStatusSubscription, type SwarmUpdatesEvent,
} from "../../shared/contracts.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { registerTeamRpcs } from "../rpc.ts";
import { SWARM_LAUNCH_DIGEST_KEY } from "../swarm-dispatch.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmRuntimeServiceOptions } from "../swarm-runtime.ts";
import { downgradeSwarmRootV019ToV018, swarmPrivateFields } from "../swarm-snapshot-compat.ts";
import { evaluateSwarmStall, type SwarmStallInput } from "../swarm-stall.ts";
import { SwarmWatchdogScheduler } from "../swarm-watchdog.ts";
import { SwarmStore } from "../swarm-store.ts";
import { WorkspaceBadgeHub } from "../workspace-badges.ts";
import { createSwarmBoardTool, createSwarmPlanTool } from "../swarm-tools.ts";
import { createRenameSessionTool, createRosterTool, createUpdateMemberModelTool } from "../tools.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import { createPaseoCliSessionTitleWriter } from "../session-title.ts";
import { notifications } from "./test-helpers.ts";

const serverId = "local";
const modes = [{ id: "plan", label: "Plan", isUnattended: false }, { id: "admin", label: "Admin", isUnattended: true }];
const task = (taskId: string) => ({ taskId, roleId: "backend", title: taskId, goal: "Inspect " + taskId });
type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];

function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

async function until(check: () => boolean) {
  const end = performance.now() + 4000;
  while (!check() && performance.now() < end) await delay(15);
  assert.ok(check());
}

async function fixture(t: TestContext, faults: {
  getOpenSeq?: (id: string) => number | undefined;
  missingDirectory?: boolean; revokeBeforeOpen?: boolean; onSend?: () => Promise<void>; startDuringSend?: boolean;
  skipTools?: boolean; refuseTaskId?: string; crossProvider?: boolean; permissionReconcileMs?: number;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "team-v019-"));
  const main = join(directory, "main");
  const tree = join(directory, "tree");
  await mkdir(main);
  const { crossProvider } = faults;
  const full = { id: "full-access", label: "Full access", isUnattended: true };
  const targetModes = crossProvider ? [{ id: "auto", label: "Default", isUnattended: false }, full] : modes;
  const targetModeId = crossProvider ? full.id : "plan";
  const root = {
    id: "root", workspaceId: "main", cwd: main, status: "idle" as const,
    provider: crossProvider ? "antigravity" : "codex", model: "main",
    availableModes: crossProvider ? [full] : modes, currentModeId: targetModeId,
    options: crossProvider ? {} : { auto_accept: false },
  };
  type Row = Omit<typeof root, "status"> & SwarmCaller & { status: string };
  const rows = new Map<string, Row>([[root.id, root]]);
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 8,
    }),
  };
  const desktop = new Set<string>();
  const sends: { id: string; text: string; options: { messageId: string; sourceAgentId: string; sourceAgentServerId: string } }[] = [];
  const withdrawals: { id: string; messageId: string; timeout: number }[] = [];
  const opens: boolean[] = [];
  const failures: unknown[] = [];
  const creates: Create[] = [];
  const options: SwarmRuntimeServiceOptions = {
    directory: join(directory, "state"), homeDir: directory, getSettings: () => settings, isReady: () => true,
    permissionReconcileMs: faults.permissionReconcileMs, getOpenSeq: faults.getOpenSeq,
    getDesktopProtectedAgentIds: () => desktop,
    getAgentCapabilities: id => rows.get(id)?.status === "closed" ? undefined : ({
      tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true,
      workspaceManage: typeof paseo.workspaces.create === "function" }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: "catalog", providers: [{ provider: "codex", status: "ready" as const, label: "Codex",
        enabled: true, defaultModeId: targetModes[0].id, modes: targetModes, controls: [],
        models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }] }],
    }) },
  };
  let store = new SwarmStore(options);
  let runtime = new SwarmRuntimeService({ ...options, store });
  const state = () => store.getState(serverId, root.id)!;
  const updates: SwarmUpdatesEvent[] = [];
  runtime.subscribeUpdates({ serverId, rootCommanderId: root.id, workspaceId: "main" }, event => updates.push(event));
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });

  const timeline = new Map<string, { turnId: string; timestamp?: string; item: { type: string; text?: string } }[]>();
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      async refresh() { return rows.has(id) ? { agent: rows.get(id) } : null; },
      queue: {
        list: async () => ({ held: false, items: [] }),
        async withdraw(messageId: string, { timeout }: { timeout: number }) {
          withdrawals.push({ id, messageId, timeout });
          return { withdrawn: true, item: { id: messageId } };
        },
      },
      timeline: { refetch: async () => {
        if (store.isRootLockHeld()) failures.push("timeline under lock");
        return { agentId: id, projection: "projected", entries: timeline.get(id) ?? [] };
      } },
      async send(text: string, options: typeof sends[number]["options"]) {
        if (store.isRootLockHeld()) failures.push("send under lock");
        sends.push({ id, text, options });
        await faults.onSend?.();
        if (faults.startDuringSend) {
          await runtime.onAgentTurnBefore(paseo, rows.get(id)!, "early");
          assert.equal(state().dispatchJobs![0].phase, "bound");
          assert.equal(Object.values(state().deliveryState!).some(item => item.inFlightMessageId === options.messageId), true);
        }
      },
    };
  }
  const open = (row: Row) => runtime.authorizeOpenBefore(paseo, {
    ...row, agentId: row.id, purpose: "interactive", reason: "create",
  }, { root, parent: root, maxDepth: 2 });

  function workspace(id: string) {
    const cwd = id === "tree" ? tree : main;
    return {
      id, refresh: async () => ({ id, projectId: "project", workspaceDirectory: faults.missingDirectory ? undefined : cwd,
        workspaceKind: id === "tree" ? "worktree" : "directory", branch: id === "tree" ? "feature" : "main",
        parentWorkspaceId: id === "tree" ? root.workspaceId : null }),
      agents: { async create(input: Create) {
        if (store.isRootLockHeld()) failures.push("create under lock");
        creates.push(input);
        if (faults.refuseTaskId && faults.refuseTaskId === input.metadata?.[SWARM_METADATA_KEYS.taskId]) {
          throw Object.assign(new Error("rejected"), { code: "AGENT_CREATE_REJECTED" });
        }
        try {
          const providerOptions = crossProvider ? undefined : { auto_accept: false };
          assert.deepEqual(input.config?.options, providerOptions);
          assert.equal(input.config?.modeId, targetModeId);
          const config = { provider: "codex", model: root.model, modeId: targetModeId, cwd,
            providerOptions, featureValues: { ...providerOptions } };
          const request = { workspaceId: id, metadata: input.metadata, config };
          assert.ok(request.metadata?.[SWARM_LAUNCH_DIGEST_KEY]);
          assert.ok(request.metadata?.[SWARM_METADATA_KEYS.createNonce]);
          for (const patch of [{ cwd: cwd + "/other" }, { toolPolicy: {} }, { provider: "other" },
            { thinkingOptionId: "higher" }, { featureValues: { auto_accept: true } },
            { featureValues: { ...providerOptions, extra: false } }, { providerOptions: crossProvider ? { auto_accept: true } : {} },
            { modeId: "auto" }]) {
            await assert.rejects(runtime.authorizeCreateBefore(paseo, { ...request, config: { ...config, ...patch } } as typeof request));
          }
          await assert.rejects(runtime.authorizeCreateBefore(paseo, { ...request, env: { EXTRA: "x" } }));
          await assert.rejects(runtime.authorizeCreateBefore(paseo, { ...request, workspaceId: "other" }));
          assert.deepEqual(await runtime.authorizeCreateBefore(paseo, request), request);
          await assert.rejects(runtime.authorizeCreateBefore(paseo, request));
          await assert.rejects(runtime.authorizeCreateBefore(paseo, { ...request, config: { ...config, modeId: "admin" } }));
          await assert.rejects(runtime.authorizeCreateBefore(paseo, {
            ...request, metadata: { ...request.metadata, [SWARM_METADATA_KEYS.createNonce]: "stale" },
          }));
          assert.equal(typeof input.parent, "string");
          const parent = rows.get(String(input.parent))!;
          assert.ok(parent);
          const opening: Parameters<typeof applyAgentOpenBefore>[0] = {
            agentId: input.agentId!, workspaceId: id, cwd, provider: config.provider, purpose: "interactive", reason: "create",
            title: input.title ?? null, background: false, metadata: input.metadata ?? {},
            labels: { ...input.labels, [PARENT_AGENT_ID_LABEL]: parent.id }, tools: [], env: {}, mcpServers: {},
            capabilities: { tools: !faults.skipTools, appendSystemPrompt: true, disabledTools: [], mcpServers: true },
          };
          assert.equal(await ref(opening.agentId).refresh(), null);
          if (faults.revokeBeforeOpen) Object.assign(root, { disabledTools: ["archive_agent"] });
          const authorization = await runtime.authorizeOpenBefore(paseo, opening, { root, parent, maxDepth: 2 });
          opens.push(authorization.authorized);
          if (faults.revokeBeforeOpen && !authorization.authorized) throw Object.assign(new Error("denied"), { code: "AGENT_CREATE_REJECTED" });
          if (authorization.authorized) {
            const { roleKind, task } = authorization.binding;
            const boardTool = createSwarmBoardTool(runtime);
            const parent = resolveEffectiveTeamConfig({ ...root, settings, homeDir: directory });
            const attached = applyAgentOpenBefore(opening, settings, [], directory, [], [], parent,
              undefined, undefined, [boardTool], { active: true, roleKind, maxDepth: 2, taskId: task.taskId, allowLeadSpawn: false });
            assert.match(attached?.appendSystemPrompt?.join("") ?? "", /team_swarm_board/);
            assert.equal(attached?.tools.includes(boardTool), !faults.skipTools);
            if (attached?.tools.includes(boardTool)) assert.ok(await authorization.recordTools?.());
          }
          const row = { ...root, id: opening.agentId, cwd, workspaceId: id, parentAgentId: parent.id,
            provider: config.provider, currentModeId: config.modeId, availableModes: targetModes,
            labels: opening.labels, metadata: opening.metadata };
          assert.equal(state().reservations.find(ticket => ticket.createNonce === input.metadata?.[SWARM_METADATA_KEYS.createNonce])!.status, "reserved");
          rows.set(row.id, row);
          await runtime.onAgentCreated(paseo, row);
          return ref(row.id);
        } catch (error) {
          if (!(faults.revokeBeforeOpen && error instanceof Error && error.message === "denied")) failures.push(error);
          throw error;
        }
      } },
    };
  }
  const paseo = {
    hosts: { list: async () => ({ self: { serverId } }) },
    providers: {
      waitForReady: async ({ cwd }: { cwd: string }) => ({ cwd,
        entries: [
          { provider: "codex", status: "ready", modes: targetModes, models: [{ id: root.model }] },
          ...(crossProvider ? [{ provider: root.provider, status: "ready", modes: root.availableModes }] : []),
        ] }),
      listControls: async ({ provider }: { provider: string }) => ({
        provider: provider.split("/")[0], options: root.options, controls: [],
      }),
    },
    workspaces: { ref: workspace },
    agents: { ref, list: async () => ({ entries: Array.from(rows.values(), agent => ({ agent })), pageInfo: { nextCursor: null } }) },
  } as unknown as HostPaseoApi;
  const board = async (input: unknown, caller: SwarmCaller = root) =>
    success(await runtime.executeBoardAction(paseo, caller, input));
  const plan = async (tasks: unknown[], extra = {}) =>
    success(await runtime.planDispatch(paseo, root, { operationId: "plan", tasks, ...extra }));
  const agent = (taskId: string) => rows.get(state().reservations.find(item => item.taskId === taskId)!.boundAgentId!)!;
  const post = async (toTaskId: string, body: string, messageKind = "mention") => board({
    action: "post", operationId: "post-" + body, expectedVersion: state().board.revision, messageKind, body, toTaskId,
  });
  return {
    root, rows, main, tree, directory, settings, state, creates, failures, opens, updates, sends, withdrawals, paseo, desktop, timeline,
    get runtime() { return runtime; }, get store() { return store; }, open, board, plan, agent, post,
    async restart() {
      await runtime.dispose();
      store = new SwarmStore(options);
      runtime = new SwarmRuntimeService({ ...options, store });
    },
  };
}

test("Antigravity full access reaches the Codex SDK create, open and first queued handoff", async t => {
  const f = await fixture(t, { crossProvider: true });
  await f.plan([task("api")]);
  assert.equal(f.root.provider, "antigravity");
  assert.deepEqual(f.creates.map(input => input.config), [{ provider: "codex/main", modeId: "full-access" }]);
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.opens, [true]);
  assert.equal(f.state().dispatchJobs![0].phase, "queued");
  assert.deepEqual(f.sends.map(item => item.id), [f.agent("api").id]);
});

test("a pre-claim permission alerts the parent with peer wakes off and clears Watchdog on resolution", async t => {
  const f = await fixture(t);
  f.settings.swarmMode = { ...f.settings.swarmMode, peerWake: false };
  await f.plan([task("api")]);
  const child = f.agent("api");
  const request = { id: "request-A", kind: "tool", name: "team_swarm_board", provider: "codex" } as const;
  Object.assign(child, { pendingPermissions: [request] });
  const notify = () => f.runtime.onAgentPermissionRequested(f.paseo, child, request);
  const watchdogUpdates = () => f.updates.filter(item => item.reason === "watchdog").length;
  const initial = watchdogUpdates();
  await Promise.all([notify(), notify()]);
  assert.deepEqual(f.sends.map(item => item.id), [child.id, f.root.id]);
  assert.equal(f.state().permissionDeliveries?.length, 1);
  await until(() => watchdogUpdates() > initial);
  const read = () => f.runtime.getWorkspaceBoardSummary(f.paseo, f.root.id);
  const before = await read();
  assert.partialDeepStrictEqual(before?.watchdog.warnings[0], {
    kind: "awaiting_permission", agentId: child.id, taskId: "api",
  });
  assert.partialDeepStrictEqual(f.state().board.tasks[0], { status: "pending", ownerAgentId: null });
  const waiting = watchdogUpdates();
  Object.assign(child, { pendingPermissions: [] });
  await f.runtime.onAgentPermissionResolved(f.paseo, child, request.id, { behavior: "deny" });
  await until(() => watchdogUpdates() > waiting);
  assert.deepEqual((await read())?.watchdog.warnings, []);
  assert.deepEqual(f.state().permissionDeliveries, []);
  await notify();
  assert.equal(f.sends.length, 2);
});

test("a cold permission hook can validate the persisted ticket before the first directory scan", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const { id, parentAgentId, metadata } = f.agent("api");
  const agent = { id, parentAgentId, metadata };
  const request = { id: "before-scan", kind: "tool", name: "board", provider: "codex" } as const;
  Object.assign(f.agent("api"), { pendingPermissions: [request] });
  await f.restart();
  assert.equal(f.store.listLoadedRoots().length, 0);
  await f.runtime.onAgentPermissionRequested(f.paseo, agent, request);
  assert.deepEqual(f.sends.map(send => send.id), [id, f.root.id]);
  assert.equal(f.state().permissionDeliveries?.length, 1);
  await f.restart();
  await f.runtime.onAgentPermissionRequested(f.paseo, agent, request);
  assert.equal(f.sends.length, 2);
  await f.runtime.onAgentPermissionResolved(f.paseo, agent, request.id, { behavior: "deny" });
  assert.deepEqual(f.state().permissionDeliveries, []);
});

for (const reason of ["close", "archive"]) {
  test("a cold " + reason + " hook withdraws persisted approvals before startup discovery", async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    const request = { id: "before-close", kind: "tool", name: "board", provider: "codex" } as const;
    Object.assign(child, { pendingPermissions: [request] });
    await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
    const { messageId } = f.sends[1].options;
    await f.restart();
    await f.runtime.onAgentEnded(f.paseo, child, reason === "archive");
    await f.runtime.flush();
    assert.deepEqual(f.withdrawals, [{ id: f.root.id, messageId, timeout: 2_000 }]);
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.state().reservations[0].status, "released");
  });
}

test("a cold Root close withdraws every bound child and orphaned receipt from disk", async t => {
  const f = await fixture(t);
  await f.plan([task("api"), task("worker")]);
  const messages: string[] = [];
  for (const taskId of ["api", "worker"]) {
    const child = f.agent(taskId);
    const request = { id: "request-" + taskId, kind: "tool", name: "board", provider: "codex" } as const;
    Object.assign(child, { pendingPermissions: [request] });
    await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
    messages.push(f.sends.at(-1)!.options.messageId);
  }
  const orphan = { digest: "0".repeat(64), recipientId: "former-lead", status: "settled" as const };
  assert.ok((await f.store.mutateRoot(serverId, f.root.id, state => ({
    permissionDeliveries: [...state.permissionDeliveries!, orphan],
  }))).ok);
  await f.restart();
  assert.equal(f.store.listLoadedRoots().length, 0);
  await f.runtime.onAgentEnded(f.paseo, f.root);
  await f.runtime.flush();
  assert.deepEqual(f.withdrawals.filter(item => item.id === f.root.id).map(item => item.messageId).sort(), messages.sort());
  assert.deepEqual(f.withdrawals.find(item => item.id === "former-lead"),
    { id: "former-lead", messageId: "00000000-0000-8000-8000-000000000000", timeout: 2_000 });
  assert.deepEqual(f.state().permissionDeliveries?.map(item => [item.recipientId, item.status]),
    [[f.root.id, "standby"], [f.root.id, "standby"]]);
});

async function planHelper(f: Fixture) {
  await f.plan([{ ...task("lead"), allowLeadSpawn: true }]);
  const lead = f.agent("lead");
  await f.board({ action: "claim", taskId: "lead", operationId: "take", expectedVersion: 1 }, lead);
  await f.board({ action: "update", status: "in_progress", taskId: "lead", operationId: "start", expectedVersion: 2 }, lead);
  success(await f.runtime.planDispatch(f.paseo, lead, { operationId: "delegate", tasks: [task("helper")] }));
  return { lead, helper: f.agent("helper") };
}

test("an SDK Helper resumes under sleeping ancestors and delivers one completion to its Lead", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  const { lead, helper } = await planHelper(f);
  await f.board({ operationId: "take-helper", taskId: "helper", action: "claim", expectedVersion: 1 }, helper);
  await f.board({ operationId: "start-helper", taskId: "helper", action: "update", status: "in_progress", expectedVersion: 2 }, helper);
  f.sends.length = 0;
  for (const agent of [f.root, lead]) {
    Object.assign(agent, { status: "closed" });
    await f.runtime.onAgentEnded(f.paseo, agent);
  }
  const resume = (agent: typeof lead, parent: typeof lead) => f.runtime.authorizeOpenBefore(f.paseo, {
    ...agent, agentId: agent.id, purpose: "interactive", reason: "resume",
  }, { root: f.root, parent, maxDepth: 2 });
  assert.partialDeepStrictEqual(await resume(lead, f.root), { authorized: true, binding: { roleKind: "lead" } });
  assert.partialDeepStrictEqual(await resume(helper, lead), { authorized: true, binding: { roleKind: "helper" } });
  helper.currentModeId = "admin";
  assert.equal((await resume(helper, lead)).authorized, false);
  helper.currentModeId = "plan";
  Object.assign(lead, { disabledTools: ["create_agent"] });
  assert.equal((await resume(helper, lead)).authorized, false);
  Object.assign(lead, { disabledTools: [] });
  const loads: string[] = [];
  const ref = f.paseo.agents.ref;
  t.mock.method(f.paseo.agents, "ref", (id: string) => ({
    ...ref(id),
    async reload() {
      loads.push(id);
      const agent = f.rows.get(id)!;
      if (id === lead.id) assert.ok((await resume(lead, f.root)).authorized);
      agent.status = "idle";
      await f.runtime.onAgentOpened(f.paseo, agent);
    },
  }));
  await f.board({ operationId: "done-helper", taskId: "helper", action: "update", status: "done", expectedVersion: 3,
    evidence: "tests passed" }, helper);
  assert.deepEqual(loads, [f.root.id, lead.id]);
  t.mock.timers.tick(500);
  await until(() => !!f.state().journal?.events.some(event => event.wakeReason === "completion" && event.deliveryStatus === "queued"));
  t.mock.timers.tick(10_000);
  await f.runtime.flush();
  assert.deepEqual(f.sends.map(send => send.id), [lead.id]);
  assert.match(f.sends[0].text, /helper 已完成/);
});

test("a ticket-only Lead keeps its place while an awake Helper is bound", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t);
  const group = await f.plan([{ ...task("lead"), allowLeadSpawn: true }], { autoDispatch: false });
  const lead = { ...f.root, id: "lead", parentAgentId: f.root.id, labels: group.dispatches[0].createAgentParams.labels };
  f.rows.set(lead.id, lead);
  assert.ok((await f.open(lead)).authorized);
  await f.board({ action: "claim", taskId: "lead", operationId: "claim", expectedVersion: 1 }, lead);
  const child = success(await f.runtime.planDispatch(f.paseo, lead,
    { operationId: "child", tasks: [task("helper")], autoDispatch: false }));
  const helper = { ...f.root, id: "helper", parentAgentId: lead.id, labels: child.dispatches[0].createAgentParams.labels };
  f.rows.set(helper.id, helper);
  const open = (reason: "create" | "resume") => f.runtime.authorizeOpenBefore(f.paseo, {
    ...helper, agentId: helper.id, purpose: "interactive", reason,
  }, { root: f.root, parent: lead, maxDepth: 2 });
  assert.ok((await open("create")).authorized);
  await f.board({ action: "claim", taskId: "helper", operationId: "take-helper", expectedVersion: 1 }, helper);
  t.mock.timers.tick(60 * 60_000);
  Object.assign(lead, { status: "closed" });
  await f.runtime.onAgentEnded(f.paseo, lead);
  await f.board({ action: "read" });
  assert.ok(f.state().reservations.every(ticket => ticket.status === "bound"));
  assert.ok((await open("resume")).authorized);
  const ref = f.paseo.agents.ref;
  const loads: string[] = [];
  t.mock.method(f.paseo.agents, "ref", (id: string) => ({
    ...ref(id), async reload() {
      loads.push(id);
      Object.assign(lead, { status: "idle" });
      await f.runtime.onAgentOpened(f.paseo, lead);
    },
  }));
  await f.board({ action: "read" }, helper);
  assert.deepEqual(loads, [lead.id]);
  Object.assign(lead, { status: "closed" });
  await f.runtime.onAgentEnded(f.paseo, lead);
  f.rows.delete(helper.id);
  await f.runtime.onAgentEnded(f.paseo, helper);
  assert.ok(f.state().reservations.every(ticket => ticket.status !== "bound"));
});

test("opening and ending 1,000 non-Root sessions leaves no permission checks or closure fences", async t => {
  const f = await fixture(t);
  const permissions = f.runtime["permissions"];
  for (let index = 0; index < 1_000; index++) {
    const role = ["lead", "helper", "ordinary"][index % 3];
    const id = role + "-" + index;
    const parentAgentId = role === "helper" ? "lead-" + (index - 1) : role === "lead" ? f.root.id : null;
    const labels = parentAgentId ? { [PARENT_AGENT_ID_LABEL]: parentAgentId } : undefined;
    f.runtime.onAgentLifecycleOpened(f.paseo, id, labels, {});
    await f.runtime.onAgentEnded(f.paseo, { id, labels, parentAgentId }, index % 2 === 0);
  }
  assert.equal(permissions["activeRootChecks"].size, 0);
  assert.equal(permissions["closedRoots"].size, 0);
  assert.equal(f.runtime["permissionChecks"].size, 0);
});

for (const inFlight of [true, false]) {
  test("ending only the Lead retracts the Helper alert and pins the original recipient, inFlight=" + inFlight, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let block = false;
    const f = await fixture(t, { onSend: () => block ? gate : Promise.resolve() });
    const { lead, helper } = await planHelper(f);
    await f.runtime.flush();
    const request = { id: "helper-pending", kind: "tool", name: "board", provider: "codex" } as const;
    Object.assign(helper, { pendingPermissions: [request] });
    const queued = new Set<string>();
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id !== lead.id) return handle;
      const send = handle.send.bind(handle);
      const withdraw = handle.queue.withdraw.bind(handle.queue);
      Object.assign(handle, { async send(...args: Parameters<typeof send>) {
        const receipt = await send(...args);
        queued.add(args[1]!.messageId!);
        return receipt;
      } });
      Object.assign(handle.queue, { async withdraw(...args: Parameters<typeof withdraw>) {
        if (!queued.delete(args[0])) return { withdrawn: false, reason: "not_found" };
        return withdraw(...args);
      } });
      return handle;
    });
    const statuses: string[] = [];
    t.after(f.store.subscribe(() => {
      const record = f.state().permissionDeliveries?.[0];
      if (record) statuses.push(record.status);
    }));
    const messages = () => f.sends.filter(item => item.text.includes("helper-pending"));
    block = inFlight;
    const sending = f.runtime.onAgentPermissionRequested(f.paseo, helper, request);
    try {
      await until(() => messages().length === 1);
      if (!inFlight) await sending;
      assert.equal(f.state().permissionDeliveries?.[0].status, inFlight ? "pending" : "settled");
      assert.equal(queued.size, inFlight ? 0 : 1);
      lead.status = inFlight ? "archived" : "closed";
      await f.runtime.onAgentEnded(f.paseo, lead, inFlight);
      assert.equal(f.runtime["permissions"].count(serverId, helper.id), 0);
      assert.equal(f.state().permissionDeliveries?.[0].status, inFlight ? "unacked" : "standby");
      assert.equal(f.withdrawals.length, inFlight ? 0 : 1);
    } finally {
      release();
    }
    await sending;
    const { messageId } = messages()[0].options;
    for (let pass = 0; pass < 3; pass++) {
      await f.runtime["schedulePermissionRecovery"]({ paseo: f.paseo }, f.state());
      assert.equal(queued.size, 0);
      assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ status: "standby", recipientId: lead.id }]);
    }
    assert.equal(statuses.includes("settled"), !inFlight);
    assert.deepEqual(f.withdrawals, [{ id: lead.id, messageId, timeout: 2_000 }]);
    assert.deepEqual(messages().map(item => item.id), [lead.id]);
    if (inFlight) {
      lead.status = "idle";
      await f.runtime.onAgentOpened(f.paseo, lead);
      t.mock.timers.tick(2_000);
      await until(() => f.state().permissionDeliveries?.[0].status === "settled");
      assert.deepEqual(messages().map(item => [item.id, item.options.messageId]), [[lead.id, messageId], [lead.id, messageId]]);
    }
    Object.assign(helper, { pendingPermissions: [] });
    await f.runtime.onAgentPermissionResolved(f.paseo, helper, request.id, { behavior: "deny" });
    await f.runtime.flush();
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(queued.size, 0);
  });
}

for (const restart of [false, true]) {
  test("a Root reopening after a Lead withdrawal keeps the original Helper route, restart=" + restart, async t => {
    const f = await fixture(t);
    const { lead, helper } = await planHelper(f);
    const request = { id: "helper-approval", kind: "tool", name: "board", provider: "codex" } as const;
    Object.assign(helper, { pendingPermissions: [request] });
    const notify = () => f.runtime.onAgentPermissionRequested(f.paseo, helper, request);
    await notify();
    const { messageId } = f.sends.at(-1)!.options;
    const recipients = () => f.sends.filter(item => item.options.messageId === messageId).map(item => item.id);
    assert.deepEqual(recipients(), [lead.id]);
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    let blocked = restart;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === lead.id && blocked) Object.assign(handle.queue, {
        withdraw: async () => { throw new Error("Host read timeout"); },
        list: async () => ({ items: [{ id: messageId }] }),
      });
      return handle;
    });
    Object.assign(f.root, { status: "closed" });
    await f.runtime.onAgentEnded(f.paseo, f.root);
    await f.runtime.flush();
    if (restart) {
      assert.equal(f.state().permissionDeliveries?.[0].status, "retract");
      await f.restart();
      blocked = false;
      f.runtime.observePaseo(f.paseo);
      await f.runtime.flush();
    }
    assert.deepEqual(f.withdrawals, [{ id: lead.id, messageId, timeout: 2_000 }]);
    assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: lead.id, status: "standby" }]);
    lead.status = "closed";
    Object.assign(f.root, { status: "idle" });
    f.runtime.onAgentLifecycleOpened(f.paseo, f.root.id);
    await f.runtime.onAgentOpened(f.paseo, f.root);
    await notify();
    await f.runtime.flush();
    assert.deepEqual(recipients(), [lead.id]);
    assert.equal(f.state().permissionDeliveries?.[0].status, "standby");
    Object.assign(helper, { pendingPermissions: [] });
    await f.runtime.onAgentPermissionResolved(f.paseo, helper, request.id, { behavior: "allow" });
    await f.runtime.flush();
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.withdrawals.length, 1);
  });
}

test("Watchdog retries a cold Root read and retracts both Lead and Root alerts after an offline close", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t, { permissionReconcileMs: 500 });
  const { lead, helper } = await planHelper(f);
  const queued = new Map<string, string>();
  for (const agent of [lead, helper]) {
    const request = { id: "cold-" + agent.id, kind: "tool", name: "board", provider: "codex" } as const;
    Object.assign(agent, { pendingPermissions: [request] });
    await f.runtime.onAgentPermissionRequested(f.paseo, agent, request);
    const send = f.sends.at(-1)!;
    queued.set(send.id, send.options.messageId);
  }
  await f.runtime.flush();
  const receipts = f.state().permissionDeliveries!;
  assert.deepEqual(receipts.map(item => [item.recipientId, item.status]), [[f.root.id, "settled"], [lead.id, "settled"]]);
  const expected = Array.from(queued, ([id, messageId]) => ({ id, messageId, timeout: 2_000 }));
  await f.restart();
  Object.assign(f.root, { status: "closed" });
  const original = f.paseo.agents.ref.bind(f.paseo.agents);
  let unavailable = true;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = original(id);
    if (id === f.root.id && unavailable) Object.assign(handle, {
      refresh: async () => { throw new Error("Host read stopped"); },
    });
    const withdraw = handle.queue.withdraw.bind(handle.queue);
    Object.assign(handle.queue, {
      async withdraw(...args: Parameters<typeof withdraw>) {
        if (queued.get(id) !== args[0]) throw new Error("unexpected UUID");
        queued.delete(id);
        return withdraw(...args);
      },
    });
    return handle;
  });
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  assert.deepEqual(f.state().permissionDeliveries, receipts);
  assert.deepEqual(f.withdrawals, []);
  assert.equal(f.runtime["permissionChecks"].size, 1);
  unavailable = false;
  t.mock.timers.tick(500);
  await f.runtime.flush();
  assert.deepEqual(f.withdrawals, expected);
  assert.equal(queued.size, 0);
  assert.deepEqual(f.state().permissionDeliveries, receipts.map(item => ({ ...item, status: "standby" })));
  assert.equal(f.runtime["permissions"].count(serverId, helper.id), 0);
  assert.equal(f.runtime["permissions"].count(serverId, lead.id), 0);
});

async function runInitialStartupRetries(t: TestContext, f: Fixture) {
  const scans = t.mock.method(f.store, "listPermissionRoots");
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  for (const delay of [2_000, 10_000, 30_000]) {
    t.mock.timers.tick(delay);
    await f.runtime.flush();
  }
  assert.equal(scans.mock.callCount(), 4);
  assert.ok(f.runtime["startupRetry"]);
  assert.equal(f.runtime["pendingPermissionRecovery"].size, 1);
  assert.equal(f.runtime["permissionChecks"].size, 1);
  assert.equal(f.runtime["watchdog"].getNextDeadlineMs(), Date.now() + 18_000);
}

for (const status of ["active", "draining"]) {
  test("Watchdog discovers a host-only approval after all four cold Root reads fail, " + status, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t, { permissionReconcileMs: 60_000 });
    await f.plan([task("api")]);
    if (status === "draining") await disableSwarm(f);
    const child = f.agent("api");
    Object.assign(child, { pendingPermissions: [{ id: "host-only", kind: "tool", provider: "codex" }] });
    await f.restart();
    const original = f.paseo.agents.ref.bind(f.paseo.agents);
    let failed = 0;
    const refs = t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = original(id);
      if (id === f.root.id) Object.assign(handle, { refresh: async () => {
        failed++;
        throw new Error("Host read stopped");
      } });
      return handle;
    });
    await runInitialStartupRetries(t, f);
    assert.equal(failed, 4);
    assert.equal(f.runtime["permissions"].hasPending(f.state()), false);
    assert.equal(f.runtime["permissions"]["bindings"].size, 0);
    assert.equal(f.sends.length, 1);
    refs.mock.restore();
    t.mock.timers.tick(18_000);
    await f.runtime.flush();
    assert.equal(f.runtime["pendingPermissionRecovery"].size, 0);
    assert.deepEqual(f.sends.map(item => item.id), [child.id, f.root.id]);
    assert.match(f.sends[1].text, /host-only/);
    assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
    Object.assign(child, { pendingPermissions: [] });
    t.mock.timers.tick(60_000);
    await f.runtime.flush();
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.runtime["permissionChecks"].size, 0);
    assert.equal(f.runtime["watchdog"].getNextDeadlineMs(), null);
  });
}

for (const failure of ["discovery", "isLocal"]) {
  test("completed cleanup outlives all cold retries and skips the Root read, outage=" + failure, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t, { permissionReconcileMs: 60_000 });
    success(await f.store.getOrCreateRun(serverId, f.root.id, "cold"));
    success(await f.store.markDraining(serverId, f.root.id));
    success(await f.store.completeRun(serverId, f.root.id));
    const record = { digest: "0".repeat(64), recipientId: "old-lead", status: "unacked" as const };
    success(await f.store.saveState(f.state(), { permissionDeliveries: [record] }));
    await f.restart();
    let calls = 0;
    const hosts = t.mock.method(f.paseo.hosts, "list", async () => {
      calls++;
      if (failure === "discovery" || calls % 2 === 0) throw new Error("host unavailable");
      return { self: { serverId } };
    });
    const original = f.paseo.agents.ref.bind(f.paseo.agents);
    let rootReads = 0;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = original(id);
      if (id === f.root.id) Object.assign(handle, { refresh: async () => {
        rootReads++;
        throw new Error("closed Root cannot refresh");
      } });
      return handle;
    });
    await runInitialStartupRetries(t, f);
    assert.equal(calls, failure === "discovery" ? 4 : 8);
    assert.deepEqual(f.state().permissionDeliveries, [record]);
    assert.deepEqual(f.withdrawals, []);
    hosts.mock.restore();
    t.mock.timers.tick(18_000);
    await f.runtime.flush();
    assert.equal(rootReads, 0);
    assert.deepEqual(f.withdrawals, [{ id: "old-lead", messageId: "00000000-0000-8000-8000-000000000000", timeout: 2_000 }]);
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.runtime["permissions"]["withdrawals"].size, 0);
    assert.equal(f.runtime["pendingPermissionRecovery"].size, 0);
    assert.equal(f.runtime["permissionChecks"].size, 0);
    assert.equal(f.runtime["watchdog"].getNextDeadlineMs(), null);
    assert.deepEqual(f.runtime["watchdog"].listSummaries(), []);
    t.mock.timers.tick(120_000);
    await f.runtime.flush();
    assert.equal(f.withdrawals.length, 1);
  });
}

async function setTeamEnabled(f: Fixture, enabled: boolean) {
  const previous = { ...f.settings };
  f.settings.enabled = enabled;
  await f.runtime.onSettingsChanged(f.settings, previous);
  await f.runtime.flush();
}

test("team disable pauses standby and new approvals, then re-enabling resumes both without a board read", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t, { permissionReconcileMs: 500 });
  await f.plan([task("api")]);
  const child = f.agent("api");
  const request = { id: "paused", kind: "tool", name: "board", provider: "codex" } as const;
  Object.assign(child, { pendingPermissions: [request] });
  await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  await f.runtime.onAgentEnded(f.paseo, f.root);
  const standby = f.state().permissionDeliveries![0];
  assert.equal(standby.status, "standby");
  await setTeamEnabled(f, false);
  f.runtime.onAgentLifecycleOpened(f.paseo, f.root.id);
  const next = { ...request, id: "while-off" };
  Object.assign(child, { pendingPermissions: [request, next] });
  await f.runtime.onAgentPermissionRequested(f.paseo, child, next);
  await f.runtime["schedulePermissionRecovery"]({ paseo: f.paseo }, f.state());
  t.mock.timers.tick(60_000);
  await f.runtime.flush();
  assert.equal(f.runtime["permissionChecks"].size, 0);
  assert.equal(f.runtime["watchdog"].getNextDeadlineMs(), null);
  assert.deepEqual(f.state().permissionDeliveries, [standby]);
  assert.equal(f.sends.length, 2);
  await setTeamEnabled(f, true);
  assert.equal(f.state().board.status, "active");
  assert.deepEqual(f.state().permissionDeliveries?.map(item => item.status), ["settled", "settled"]);
  assert.deepEqual(f.sends.map(item => item.id), [child.id, f.root.id, f.root.id, f.root.id]);
  assert.equal(f.sends.filter(item => item.options.messageId === f.sends[1].options.messageId).length, 2);
  assert.equal(f.runtime["permissionChecks"].size, 1);
});

for (const status of ["unacked", "retract"] as const) {
  test("team disable keeps cleanup running and stops Watchdog after " + status, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t, { permissionReconcileMs: 500 });
    await f.plan([task("api")]);
    await f.runtime.flush();
    const child = f.agent("api");
    Object.assign(child, { pendingPermissions: [{ id: "held", kind: "tool", provider: "codex" }] });
    const record = { digest: "a".repeat(64), recipientId: f.root.id, status };
    success(await f.store.saveState(f.state(), { permissionDeliveries: [record] }));
    await setTeamEnabled(f, false);
    assert.equal(f.runtime["permissionChecks"].size, 1);
    t.mock.timers.tick(500);
    await f.runtime.flush();
    assert.equal(f.withdrawals.length, 1);
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.runtime["permissionChecks"].size, 0);
    assert.equal(f.runtime["watchdog"].getNextDeadlineMs(), null);
    assert.equal(f.sends.length, 1);
  });
}

test("disabling only Swarm still forwards fresh approvals during draining", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  await disableSwarm(f);
  assert.ok(f.settings.enabled);
  const child = f.agent("api");
  const request = { id: "draining-new", kind: "tool", name: "board", provider: "codex" } as const;
  Object.assign(child, { pendingPermissions: [request] });
  await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
  assert.deepEqual(f.sends.map(item => item.id), [child.id, f.root.id]);
  assert.match(f.sends[1].text, /draining-new/);
  assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
});

test("startup retries a transient snapshot scan once without new host events", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const child = f.agent("api");
  Object.assign(child, { pendingPermissions: [{ id: "startup-retry", kind: "tool", provider: "codex" }] });
  await f.restart();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scan = f.store.listPermissionRoots.bind(f.store);
  const scans = t.mock.method(f.store, "listPermissionRoots", scan);
  scans.mock.mockImplementationOnce(async () => { throw new Error("temporarily unavailable"); });
  f.runtime.observePaseo(f.paseo);
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  assert.equal(scans.mock.callCount(), 1);
  assert.equal(f.sends.length, 1);
  t.mock.timers.tick(2_000);
  await f.runtime.flush();
  assert.equal(scans.mock.callCount(), 2);
  assert.deepEqual(f.sends.map(item => item.id), [child.id, f.root.id]);
  assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  assert.equal(scans.mock.callCount(), 2);
});

test("repeated host activity preserves startup backoff until the host instance changes", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  await f.restart();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const hosts = t.mock.method(f.paseo.hosts, "list", async () => { throw new Error("offline"); });
  const observe = async (paseo = f.paseo) => {
    f.runtime.observePaseo(paseo);
    await f.runtime.flush();
  };
  for (let i = 0; i < 5; i++) await observe();
  assert.equal(hosts.mock.callCount(), 1);
  t.mock.timers.tick(2_000);
  await f.runtime.flush();
  t.mock.timers.tick(9_999);
  await observe();
  assert.equal(hosts.mock.callCount(), 2);
  t.mock.timers.tick(1);
  await f.runtime.flush();
  assert.equal(hosts.mock.callCount(), 3);
  const replacement = { ...f.paseo };
  await observe(replacement);
  await observe(replacement);
  assert.equal(hosts.mock.callCount(), 4);
  const { list } = replacement.hosts;
  try {
    Object.assign(replacement.hosts, { list: undefined });
    await observe(replacement);
  } finally {
    Object.assign(replacement.hosts, { list });
  }
  await observe(replacement);
  await observe(replacement);
  assert.equal(hosts.mock.callCount(), 5);
});

test("startup keeps retrying host discovery at the last interval until a cold outbox recovers", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const worker = f.agent("api");
  f.desktop.add(f.root.id);
  await f.runtime.onAgentEnded(f.paseo, worker);
  const messageId = f.state().parentAlerts![0].messageId;
  await f.restart();
  f.desktop.clear();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const hosts = t.mock.method(f.paseo.hosts, "list", async () => { throw new Error("offline"); });
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  for (const ms of [2_000, 10_000, 30_000, 30_000]) {
    t.mock.timers.tick(ms);
    await f.runtime.flush();
  }
  assert.equal(hosts.mock.callCount(), 5);
  hosts.mock.restore();
  t.mock.timers.tick(29_999);
  await f.runtime.flush();
  assert.equal(f.runtime["startupRecovery"], "idle");
  t.mock.timers.tick(1);
  await f.runtime.flush();
  assert.equal(f.runtime["startupRecovery"], "complete");
  assert.equal(f.runtime["startupRetry"], undefined);
  t.mock.timers.tick(500);
  await until(() => f.state()?.parentAlerts?.[0].status === "settled");
  assert.equal(f.sends.at(-1)?.options.messageId, messageId);
});

test("startup refills a cold overflow-only outbox and escalates a retired recipient to Root", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  success(await f.store.saveState(f.state(), {
    parentAlertOverflows: [{ recipientId: "retired", count: 7, updatedAtMs: Date.now() }],
  }));
  await f.restart();
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  assert.equal(f.state().parentAlertOverflows, undefined);
  assert.partialDeepStrictEqual(f.state().parentAlerts?.[0], { recipientId: "root", escalatedToRoot: true });
  await until(() => f.state().parentAlerts?.[0]?.status === "settled");
  assert.match(f.sends.at(-1)!.text, /另有 7 条告警待处理/);
});

test("a stalled permission send cannot hold board reconciliation or plugin disposal", { timeout: 5_000 }, async t => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let stall = false;
  const f = await fixture(t, { onSend: () => stall ? blocked : Promise.resolve() });
  await f.plan([task("api")]);
  const child = f.agent("api");
  Object.assign(child, { pendingPermissions: [{ id: "slow-send", kind: "tool", provider: "codex" }] });
  await f.restart();
  stall = true;
  const read = () => f.runtime.getWorkspaceBoardSummary(f.paseo, f.root.id);
  try {
    const summary = await read();
    assert.ok(summary?.watchdog.warnings.some(warning => warning.kind === "awaiting_permission"));
    await until(() => f.sends.length === 2);
    assert.ok(await read());
    assert.equal(f.state().permissionDeliveries?.[0].status, "pending");
    await f.runtime.dispose();
  } finally {
    release();
  }
  assert.deepEqual(f.sends.map(item => item.id), [child.id, f.root.id]);
});

for (const delayed of [false, true]) {
  test("an empty directory cannot narrow a pending full permission scan, delayed=" + delayed, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    Object.assign(child, { pendingPermissions: [{ id: "full-scan", kind: "tool", provider: "codex" }] });
    await f.restart();
    await f.store.ensureLoaded(serverId, f.root.id, { readOnly: true });
    const schedule = (full: boolean) => f.runtime["schedulePermissionRecovery"](
      full ? { paseo: f.paseo } : { paseo: f.paseo, context: { directory: new Map() } }, f.state());
    const permissions = f.runtime["permissions"];
    const recover = permissions.recover.bind(permissions);
    const passes: string[] = [];
    t.mock.method(permissions, "recover", (...args: Parameters<typeof recover>) => {
      passes.push(args[2] ? "directory" : "full");
      if (delayed && passes.length <= 4) void schedule(passes.length === 4);
      return recover(...args);
    });
    if (delayed) {
      await schedule(false);
      assert.deepEqual(passes, Array(4).fill("directory"));
      assert.equal(f.runtime["permissionRechecks"].size, 1);
      t.mock.timers.tick(49);
    } else {
      void schedule(true);
    }
    await schedule(false);
    t.mock.timers.tick(50);
    await f.runtime.flush();
    assert.deepEqual(passes, delayed ? ["directory", "directory", "directory", "directory", "full"] : ["full"]);
    assert.equal(f.runtime["permissionRechecks"].size, 0);
    assert.deepEqual(f.sends.map(item => item.id), [child.id, f.root.id]);
    assert.match(f.sends[1].text, /full-scan/);
    assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
  });
}

test("three overlapping board recoveries probe once, then recheck the latest pending permissions serially", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const child = f.agent("api");
  Object.assign(child, { pendingPermissionsCount: 1, pendingPermissions: [] });
  await f.restart();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const original = f.paseo.agents.ref.bind(f.paseo.agents);
  let reads = 0;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = original(id);
    if (id !== child.id) return handle;
    const refresh = handle.refresh.bind(handle);
    return Object.assign(handle, { async refresh() {
      reads++;
      if (reads !== 1) return refresh();
      const snapshot = { agent: { ...child, pendingPermissions: [] } };
      await waiting;
      return snapshot;
    } });
  });
  const read = () => f.runtime.getWorkspaceBoardSummary(f.paseo, f.root.id);
  try {
    assert.ok(await read());
    await until(() => reads === 1);
    assert.ok(await read());
    Object.assign(child, { pendingPermissions: [{ id: "merged-rerun", kind: "tool", provider: "codex" }] });
    assert.ok(await read());
    assert.equal(reads, 1);
  } finally {
    release();
  }
  await f.runtime.flush();
  assert.equal(reads, 3); // First probe, one merged follow-up and the pre-send live check.
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1].text, /merged-rerun/);
});

for (const staleReads of [2, 4]) {
  test("a new approval arriving during recovery pass " + staleReads + " schedules the next live probe", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    Object.assign(child, { pendingPermissionsCount: 1, pendingPermissions: [] });
    await f.restart();
    const original = f.paseo.agents.ref.bind(f.paseo.agents);
    const gates = Array.from({ length: staleReads }, () => {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, release };
    });
    let probes = 0;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = original(id);
      if (id !== child.id) return handle;
      const refresh = handle.refresh.bind(handle);
      return Object.assign(handle, { async refresh() {
        const gate = gates[probes++];
        if (!gate) return refresh();
        const snapshot = { agent: { ...child, pendingPermissions: [] } };
        await gate.promise;
        return snapshot;
      } });
    });
    const read = () => f.runtime.getWorkspaceBoardSummary(f.paseo, f.root.id);
    try {
      assert.ok(await read());
      for (const [index, gate] of gates.entries()) {
        await until(() => probes === index + 1);
        if (index === staleReads - 1) {
          Object.assign(child, { pendingPermissions: [{ id: "after-empty-read", kind: "tool", provider: "codex" }] });
        }
        assert.ok(await read());
        assert.equal(probes, index + 1);
        gate.release();
      }
      await f.runtime.flush();
      if (staleReads === 4) {
        assert.equal(probes, 4);
        t.mock.timers.tick(50);
        await f.runtime.flush();
      }
      assert.equal(probes, staleReads + 2); // Discovery and a final live check just before send.
      assert.equal(f.sends.length, 2);
      assert.match(f.sends[1].text, /after-empty-read/);
      assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
    } finally {
      for (const gate of gates) gate.release();
    }
  });
}

for (const draining of [false, true]) {
  for (const missing of [false, true]) {
    const event = missing ? "a deleted child" : "a lost resolution";
    test("Watchdog alone clears " + event + " and stops polling, draining=" + draining, async t => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const f = await fixture(t, { permissionReconcileMs: 500 });
      await f.plan([task("api")]);
      const child = f.agent("api");
      const request = { id: "timer-only", kind: "tool", name: "board", provider: "codex" } as const;
      Object.assign(child, { pendingPermissions: [request] });
      await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
      if (draining) await disableSwarm(f);
      await f.runtime.flush();
      const updates = () => f.updates.filter(item => item.reason === "watchdog").length;
      const before = updates();
      const original = f.paseo.agents.ref.bind(f.paseo.agents);
      let probes = 0;
      t.mock.method(f.paseo.agents, "ref", (id: string) => {
        const handle = original(id);
        if (id !== child.id) return handle;
        const refresh = handle.refresh.bind(handle);
        return Object.assign(handle, { async refresh() {
          probes++;
          return refresh();
        } });
      });
      assert.equal(f.runtime["permissions"].count(serverId, child.id), 1);
      if (missing) f.rows.delete(child.id);
      else Object.assign(child, { pendingPermissions: [], pendingPermissionsCount: 0 });
      t.mock.timers.tick(499);
      await f.runtime.flush();
      assert.equal(probes, 0);
      t.mock.timers.tick(1);
      await f.runtime.flush();
      assert.equal(probes, 1);
      assert.deepEqual(f.withdrawals, [{ id: f.root.id, messageId: f.sends[1].options.messageId, timeout: 2_000 }]);
      assert.deepEqual(f.state().permissionDeliveries, []);
      assert.equal(f.runtime["permissions"].count(serverId, child.id), 0);
      assert.equal(f.runtime["permissionChecks"].size, 0);
      assert.ok(updates() > before);
      t.mock.timers.tick(2_000);
      await f.runtime.flush();
      assert.equal(probes, 1);
    });
  }

  test("first workspace badge RPC discovers pending permissions without hooks or board reads, draining=" + draining, async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    const request = { id: "cold-badge", kind: "tool", provider: "codex", name: "board" } as const;
    Object.assign(child, { pendingPermissions: [request] });
    if (draining) await disableSwarm(f);
    success(await f.store.getOrCreateRun(serverId, "empty", "config"));
    success(await f.store.getOrCreateRun(serverId, "done", "config"));
    success(await f.store.markDraining(serverId, "done"));
    success(await f.store.completeRun(serverId, "done"));
    await f.restart();
    assert.deepEqual(f.store.listLoadedRoots(), []);
    type Handler = (input: unknown, ctx: { paseo: HostPaseoApi }) => Promise<unknown>;
    let read!: Handler;
    const server = { handle(contract: { name: string }, handler: Handler) {
      if (contract.name === getWorkspaceBadgesSnapshotRpc.name) read = handler;
    } } as unknown as Parameters<typeof registerTeamRpcs>[0];
    const services = registerTeamRpcs(server, {
      getSettings: () => f.settings, waitReady: async () => {}, isReady: () => true,
    }, f.main, undefined, undefined, undefined, undefined, undefined, undefined, f.runtime);
    t.after(() => services.dispose());
    await read({}, { paseo: f.paseo });
    await f.runtime.flush();
    assert.deepEqual(f.store.listLoadedRoots().map(state => state.rootCommanderId), [f.root.id]);
    assert.equal(f.state().board.status, draining ? "draining" : "active");
    assert.deepEqual(f.sends.map(send => send.id), [child.id, f.root.id]);
    assert.match(f.sends[1].text, /cold-badge/);
    assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
    await read({}, { paseo: f.paseo });
    await f.runtime.flush();
    assert.equal(f.sends.length, 2);
  });

  test("Watchdog reconciles a missed resolution even when the directory count is zero, draining=" + draining, async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    if (draining) await disableSwarm(f);
    const request = { id: "stale", kind: "tool", name: "board", provider: "codex" } as const;
    Object.assign(child, { pendingPermissions: [request] });
    const updates = () => f.updates.filter(update => update.reason === "watchdog").length;
    const initial = updates();
    await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
    await f.runtime.flush();
    assert.ok(updates() > initial);
    const board = () => f.runtime.getWorkspaceBoardSummary(f.paseo, f.root.id);
    assert.ok((await board())?.watchdog.warnings.some(w => w.kind === "awaiting_permission"));
    await f.runtime.flush();
    const prior = updates();
    Object.assign(child, { pendingPermissions: [], pendingPermissionsCount: 0 });
    await board();
    await f.runtime.flush();
    assert.ok(updates() > prior);
    assert.deepEqual(f.withdrawals, [{ id: f.root.id, messageId: f.sends[1].options.messageId, timeout: 2_000 }]);
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal((await board())?.watchdog.warnings.some(w => w.kind === "awaiting_permission"), false);
  });

  test("cold directory recovery uses live requests and durable receipts, draining=" + draining, async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    if (draining) await disableSwarm(f);
    const request = { id: "cold-1", kind: "tool", name: "board", provider: "codex" } as const;
    const pendingPermissions = [request, { ...request, id: "cold-2" }];
    Object.assign(child, { pendingPermissions });
    // Directory projections can omit the complete permission payload.
    t.mock.method(f.paseo.agents, "list", async () => ({
      entries: [{ agent: f.root }, { agent: { ...child, pendingPermissions: undefined, pendingPermissionsCount: 2 } }],
      pageInfo: { nextCursor: null },
    }));
    await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
    assert.equal(f.sends.length, 2);
    await f.restart();
    const read = () => f.runtime.getWorkspaceBoardSummary(f.paseo, f.root.id);
    assert.ok(await read());
    await f.runtime.flush();
    assert.equal(f.sends.length, 3);
    assert.match(f.sends[2].text, /cold-2/);
    assert.equal(f.state().permissionDeliveries?.length, 2);
    assert.doesNotMatch(JSON.stringify(f.state()), /cold-[12]/);
    await f.restart();
    await read();
    await f.runtime.flush();
    await f.runtime.onAgentPermissionRequested(f.paseo, child, request);
    assert.equal(f.sends.length, 3);
    await f.runtime.onAgentPermissionResolved(f.paseo, child, request.id, { behavior: "allow" });
    await read();
    assert.equal(f.sends.length, 3);
  });
}

test("loading an active v9 window without policy fields enables SDK dispatch, peer wakes and live delta titles", async t => {
  const f = await fixture(t);
  const { autoDispatch, peerWake, ...stored } = f.settings.swarmMode;
  const upgraded = parseTeamSettings({ ...f.settings, swarmMode: stored });
  assert.deepEqual(upgraded.swarmMode, stored);
  f.settings.swarmMode = upgraded.swarmMode!;
  const { runId, generation } = await f.plan([task("api")]);
  assert.equal(f.creates.length, 1);
  const owner = f.agent("api");
  Object.assign(owner, { title: " [backend]  #2 Swarm:\n  修复 DT2W " });
  await f.board({ action: "claim", taskId: "api", operationId: "claim", expectedVersion: 1 }, owner);
  await f.runtime.onAgentTurnBefore(f.paseo, owner, "busy");
  await f.post("api", "review-changes");
  await f.runtime.onAgentTurnAfter(f.paseo, owner, "busy", "completed");
  assert.deepEqual(f.sends.map(send => send.id), [owner.id, owner.id]);

  const input = getSwarmChangesRpc.input.parse({
    workspaceId: f.root.workspaceId, rootCommanderId: f.root.id, runId, generation, afterSeq: 0,
  });
  type Handler = (input: unknown, ctx: { paseo: HostPaseoApi }) => Promise<unknown>;
  let read!: Handler;
  const server = { handle(contract: { name: string }, handler: Handler) {
    if (contract.name === getSwarmChangesRpc.name) read = handler;
  } } as unknown as Parameters<typeof registerTeamRpcs>[0];
  const services = registerTeamRpcs(server, {
    getSettings: () => f.settings, waitReady: async () => {}, isReady: () => true,
  }, f.main, undefined, undefined, undefined, undefined, undefined, undefined, f.runtime);
  t.after(() => services.dispose());
  const scan = t.mock.method(f.runtime, "getWorkspaceBoardSnapshot");
  const changes = async () => swarmChangesOutputSchema.parse(await read(input, { paseo: f.paseo }));
  const page = await changes();
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(page.agentTitlesAuthoritative, false);
  assert.deepEqual(page.removedAgentTitleIds, [f.root.id]);
  assert.deepEqual(page.agentTitles, [{ agentId: owner.id, title: "[backend] #2 Swarm: 修复 DT2W" }]);
  assert.equal(JSON.stringify(f.state()).includes("DT2W"), false);
  for (const title of ["sk-fake_secret", "x".repeat(175) + " apiKey=example", "  \t\n "]) {
    Object.assign(owner, { title });
    const redacted = await changes();
    assert.equal(redacted.agentTitlesAuthoritative, false);
    assert.deepEqual(redacted.removedAgentTitleIds, [f.root.id, owner.id].sort());
    assert.equal(f.runtime.cachedAgentTitle(serverId, owner.id), undefined);
    assert.deepEqual(redacted.agentTitles, []);
  }
  Object.assign(owner, { title: "新".repeat(190) });
  assert.deepEqual((await changes()).agentTitles, [{ agentId: owner.id, title: "新".repeat(160) }]);
});

test("dispatch status subscription sends the initial host value, expiry, changes and reset until abort", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const f = await fixture(t);
  f.settings.swarmMode = buildSwarmModeTogglePatch(f.settings.swarmMode, true, { nowMs: now, fixedExpiresAt: now + 5000 });
  Object.assign(f.root, { disabledTools: ["create_agent"] });
  await f.plan([task("first")]);
  const events: (string | null)[] = [];
  type Handler = (input: unknown, ctx: {
    paseo: HostPaseoApi; signal: AbortSignal; push(event: unknown): Promise<void>;
  }) => Promise<() => void>;
  let listen!: Handler;
  const server = { handle(contract: { name: string }, handler: Handler) {
    if (contract.name === swarmRuntimeStatusSubscription.name) listen = handler;
  } } as unknown as Parameters<typeof registerTeamRpcs>[0];
  const services = registerTeamRpcs(server, {
    getSettings: () => f.settings, waitReady: async () => {}, isReady: () => true,
  }, f.main, undefined, undefined, undefined, undefined, undefined, undefined, f.runtime);
  t.after(() => services.dispose());
  const controller = new AbortController();
  const cleanup = await listen({}, {
    paseo: f.paseo, signal: controller.signal, push: async event => {
      events.push(swarmRuntimeStatusSubscription.event.parse(event).autoDispatchStatus?.reasonCode ?? null);
    },
  });
  assert.deepEqual(events, ["TOOL_DISABLED"]);
  const previous = { ...f.settings };
  t.mock.timers.tick(5000);
  await delay(0);
  assert.deepEqual(events, ["TOOL_DISABLED", null]);
  f.settings.swarmMode = buildSwarmModeTogglePatch(f.settings.swarmMode, true, {
    nowMs: now + 5001, fixedExpiresAt: null, durationHours: null,
  });
  await f.runtime.onSettingsChanged(f.settings, previous);
  assert.equal(f.runtime.autoDispatchStatus(serverId), null);
  f.runtime["recordDispatchOutcome"]("foreign", "failed", "BINDING_REJECTED");
  f.runtime["recordDispatchOutcome"](serverId, "failed", "unlisted arbitrary string");
  f.runtime["recordDispatchOutcome"](serverId, "manual", "MODE_REAPPROVAL_REQUIRED");
  f.runtime["recordDispatchOutcome"](serverId, "queued");
  await delay(0);
  assert.deepEqual(events, ["TOOL_DISABLED", null, "MODE_REAPPROVAL_REQUIRED", null]);
  controller.abort();
  f.runtime["recordDispatchOutcome"](serverId, "failed", "TOOL_DISABLED");
  assert.equal(f.runtime["statusListeners"].size, 0);
  await delay(0);
  assert.equal(events.length, 4);
  cleanup();
});

function blockNextPlanCatalog(runtime: SwarmRuntimeService) {
  const cache = runtime["options"].catalogCache;
  assert.ok(cache && "ensureFreshDetailed" in cache);
  const read = cache.ensureFreshDetailed;
  let entered!: () => void;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  cache.ensureFreshDetailed = async (...args) => {
    cache.ensureFreshDetailed = read;
    entered();
    await blocked;
    return read.apply(cache, args);
  };
  return { reading, release };
}

test("a plan blocked in prepare cannot republish TOOL_DISABLED to subscriptions or RPC after auto dispatch reopens", async t => {
  const f = await fixture(t);
  Object.assign(f.root, { disabledTools: ["create_agent"] });
  await f.plan([task("denied")]);
  const prior = f.runtime["dispatchWindow"];
  assert.ok(prior);
  type Handler = (input: unknown, ctx: {
    paseo: HostPaseoApi; signal: AbortSignal; push(event: unknown): Promise<void>;
  }) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const server = { handle(contract: { name: string }, handler: Handler) {
    handlers.set(contract.name, handler);
  } } as unknown as Parameters<typeof registerTeamRpcs>[0];
  const services = registerTeamRpcs(server, {
    getSettings: () => f.settings, waitReady: async () => {}, isReady: () => true,
  }, f.main, undefined, undefined, undefined, undefined, undefined, undefined, f.runtime);
  t.after(() => services.dispose());
  const events: (string | null)[] = [];
  const ctx = {
    paseo: f.paseo, signal: new AbortController().signal, push: async (event: unknown) => {
      events.push(swarmRuntimeStatusSubscription.event.parse(event).autoDispatchStatus?.reasonCode ?? null);
    },
  };
  const listen = () => handlers.get(swarmRuntimeStatusSubscription.name)!({}, ctx);
  const status = async () => getSwarmRuntimeStatusRpc.output.parse(
    await handlers.get(getSwarmRuntimeStatusRpc.name)!({}, ctx)).autoDispatchStatus;
  const toggle = async (autoDispatch: boolean) => {
    const previous = { ...f.settings };
    f.settings.swarmMode = { ...f.settings.swarmMode, autoDispatch };
    await f.runtime.onSettingsChanged(f.settings, previous);
    assert.equal(f.settings.swarmMode.activatedAt, prior.activatedAt);
  };
  await listen();
  assert.deepEqual(events, ["TOOL_DISABLED"]);
  const catalog = blockNextPlanCatalog(f.runtime);
  const pending = f.plan([task("late-denial")], { operationId: "blocked" });
  await catalog.reading;
  await toggle(false);
  assert.deepEqual(events, ["TOOL_DISABLED", null]);
  assert.equal(await status(), null);
  await toggle(true);
  catalog.release();
  assert.equal((await pending).results?.[0].errorCode, "TOOL_DISABLED");
  assert.deepEqual(events, ["TOOL_DISABLED", null]);
  assert.equal(await status(), null);
  await listen();
  assert.deepEqual(events, ["TOOL_DISABLED", null, null]);
  assert.equal(await status(), null);
  f.runtime["recordDispatchOutcome"](serverId, "failed", "CHECKOUT_UNVERIFIED");
  f.runtime["recordDispatchOutcome"](serverId, "queued", null, prior);
  assert.equal((await status())?.reasonCode, "CHECKOUT_UNVERIFIED");
});

test("a plan blocked in prepare cannot clear a newer warning when the SDK queues it after reopening", async t => {
  const f = await fixture(t);
  const catalog = blockNextPlanCatalog(f.runtime);
  const pending = f.plan([task("late-sdk")]);
  await catalog.reading;
  for (const autoDispatch of [false, true]) {
    const previous = { ...f.settings };
    f.settings.swarmMode = { ...f.settings.swarmMode, autoDispatch };
    await f.runtime.onSettingsChanged(f.settings, previous);
  }
  f.runtime["recordDispatchOutcome"](serverId, "failed", "CHECKOUT_UNVERIFIED");
  catalog.release();
  assert.equal((await pending).results?.[0].state, "queued");
  assert.equal(f.runtime.autoDispatchStatus(serverId)?.reasonCode, "CHECKOUT_UNVERIFIED");
});

test("reopening immediately after an unobserved expiry drops the warning and fences late SDK outcomes", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const f = await fixture(t);
  const window = (nowMs: number) => buildSwarmModeTogglePatch(f.settings.swarmMode, true, {
    nowMs, fixedExpiresAt: nowMs + 30_000,
  });
  f.settings.swarmMode = window(start);
  Object.assign(f.root, { disabledTools: ["create_agent"] });
  await f.plan([task("denied")]);
  const previous = { ...f.settings };
  const prior = f.runtime["dispatchWindow"];
  assert.ok(prior);
  t.mock.timers.tick(30_001);
  f.settings.swarmMode = window(Date.now());
  await f.runtime.onSettingsChanged(f.settings, previous);
  assert.equal(f.runtime.autoDispatchStatus(serverId), null);
  f.runtime["recordDispatchOutcome"](serverId, "failed", "TOOL_DISABLED", prior);
  assert.equal(f.runtime.autoDispatchStatus(serverId), null);
  f.runtime["recordDispatchOutcome"](serverId, "failed", "CHECKOUT_UNVERIFIED");
  f.runtime["recordDispatchOutcome"](serverId, "queued", null, prior);
  assert.equal(f.runtime.autoDispatchStatus(serverId)?.reasonCode, "CHECKOUT_UNVERIFIED");
});

test("a queued SDK response from the old activation cannot clear the next window's warning", async t => {
  const f = await fixture(t, { onSend: async () => {
    const previous = { ...f.settings };
    f.settings.swarmMode = buildSwarmModeTogglePatch(f.settings.swarmMode, true, {
      nowMs: f.settings.swarmMode.activatedAt! + 1000,
    });
    await f.runtime.onSettingsChanged(f.settings, previous);
    f.runtime["recordDispatchOutcome"](serverId, "failed", "CHECKOUT_UNVERIFIED");
  } });
  const result = await f.plan([task("late")]);
  assert.equal(result.results?.[0].state, "queued");
  assert.equal(f.runtime.autoDispatchStatus(serverId)?.reasonCode, "CHECKOUT_UNVERIFIED");
});

for (const [label, original, choice, allowed] of [
  ["defaults", {}, {}, true],
  ["only auto dispatch specified", { autoDispatch: true }, { autoDispatch: true }, true],
  ["explicitly enabled", { autoDispatch: false, peerWake: false }, { autoDispatch: true, peerWake: true }, false],
  ["both off", {}, { autoDispatch: false, peerWake: false }, false],
  ["peer wake off", { autoDispatch: true, peerWake: true }, { peerWake: false }, false],
  ["peer wake on", { autoDispatch: true, peerWake: false }, { autoDispatch: true, peerWake: true }, false],
  ["dispatch off", {}, { autoDispatch: false }, false],
  ["changed depth", { autoDispatch: true }, { autoDispatch: true, maxDepth: 1 }, false],
] as const) {
  test("v0.19.0 default-tail upgrade through the plan and SDK hooks: " + label, async t => {
    const f = await fixture(t);
    const { autoDispatch, peerWake, ...stored } = f.settings.swarmMode;
    const old = computeSwarmGeneration({
      ...stored, ...original, active: true, presetId: f.settings.presets[0].id,
      teamSyncFingerprint: computeTeamSyncFingerprint(f.settings), catalogVersion: "catalog",
    });
    const before = success(await f.store.getOrCreateRun(serverId, f.root.id, old));
    f.settings.swarmMode = parseTeamSettings({ ...f.settings, swarmMode: { ...stored, ...choice } }).swarmMode!;
    await f.restart();
    const result = await f.plan([task("after")]);
    assert.equal(result.runId, before.state.board.runId);
    assert.equal(f.state().configGeneration, old);
    if (allowed) {
      assert.equal(result.results?.[0].state, "queued");
      assert.deepEqual(f.opens, [true]);
      assert.deepEqual([f.creates.length, f.sends.length], [1, 1]);
    } else {
      assert.partialDeepStrictEqual(result.results, [{ state: "manual", errorCode: "MODE_REAPPROVAL_REQUIRED" }]);
      assert.deepEqual([f.creates.length, f.sends.length], [0, 0]);
    }
  });
}

test("a persisted true/true run accepts omitted defaults after restart but fences a real policy change", async t => {
  const f = await fixture(t);
  const { runId } = await f.plan([task("before")]);
  const generation = f.state().configGeneration;
  const { autoDispatch, peerWake, ...stored } = f.settings.swarmMode;
  assert.deepEqual([autoDispatch, peerWake], [true, true]);
  f.settings.swarmMode = parseTeamSettings({ ...f.settings, swarmMode: stored }).swarmMode!;
  await f.restart();
  const resumed = await f.plan([task("after")], { operationId: "resume" });
  assert.equal(resumed.runId, runId);
  assert.equal(resumed.results?.[0].state, "queued");
  assert.equal(f.state().configGeneration, generation);

  f.settings.swarmMode = { ...f.settings.swarmMode, peerWake: false };
  const changed = await f.plan([task("changed")], { operationId: "changed" });
  assert.partialDeepStrictEqual(changed.results, [{ state: "manual", errorCode: "MODE_REAPPROVAL_REQUIRED" }]);
  assert.partialDeepStrictEqual(f.runtime.autoDispatchStatus(serverId), {
    outcome: "manual_fallback", reasonCode: "MODE_REAPPROVAL_REQUIRED",
  });
  assert.deepEqual([f.creates.length, f.sends.length], [2, 2]);
});

test("v0.19 SDK create, pre-consumed open, send, turn, replay and close use one durable attempt", async t => {
  const f = await fixture(t);
  const tasks = [{ ...task("api"), acceptance: ["Pass tests"] }];
  const result = await f.plan(tasks);
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.opens, [true], JSON.stringify(result.results));
  assert.deepEqual(result.dispatches, []);
  assert.equal(result.results?.[0].state, "queued", JSON.stringify(result.results));
  assert.equal(f.sends.length, 1);
  const member = f.agent("api");
  assert.equal(f.sends[0].id, member.id);
  assert.equal(f.sends[0].options.sourceAgentId, f.root.id);
  assert.equal(f.sends[0].options.messageId, f.state().dispatchJobs?.[0].initialMessageId);
  assert.equal((await f.open({ ...member, id: "impostor" })).authorized, false);
  await f.runtime.onAgentTurnBefore(f.paseo, member, "turn");
  assert.equal(f.state().dispatchJobs?.[0].phase, "queued");
  assert.match(JSON.stringify(await f.board({ action: "read" }, member)), /Pass tests/);
  await f.runtime.onAgentTurnAfter(f.paseo, member, "turn", "completed");
  assert.ok((await f.plan(tasks)).replayed);
  assert.equal(f.creates.length, 1);
  assert.equal(f.sends.length, 1);
  member.status = "closed";
  await f.runtime.onAgentEnded(f.paseo, member);
  assert.equal(f.state().reservations[0].status, "released");
});

test("automatic MCP plans restore handoff paths for authorized board readers only", async t => {
  const f = await fixture(t);
  const tool = createSwarmPlanTool(f.runtime);
  const context = {
    agent: { ...f.root, title: null, background: false, parentAgentId: null, metadata: {} },
    notifications, paseo: f.paseo, signal: new AbortController().signal,
  };
  const work = task("upstream-pr-recon");
  const notes = {
    blueprintRefs: ["/Users/local/contract.md", "C:\\private\\contract.md", "file:///tmp/contract.md"],
    forbidden: ["Do NOT edit anything outside /Users/local/worktree"],
    decisions: ["Validate nonce binding"], acceptance: ["Check nonce rotation"],
  };
  const plan = { operationId: "plan", autoDispatch: true, tasks: [{ ...work, ...notes }] };
  for (const forbidden of [["apiKey=private"], Array.from({ length: 65 }, (_, i) => "rule " + i)]) {
    const bad = { ...plan, tasks: [{ ...work, forbidden }] };
    assert.equal(tool.input.safeParse(bad).success, false);
    assert.ok((await tool.execute(bad, context)).isError);
  }
  assert.equal(f.creates.length, 0);
  const result = await tool.execute(plan, context);
  assert.ok(result.text && !result.isError, result.text ?? "missing plan text");
  assert.partialDeepStrictEqual(result.structuredContent, { results: [{ taskId: work.taskId, state: "queued" }] });
  assert.equal(f.sends.length, 1);
  await f.restart();
  const summary = await f.runtime.getWorkspaceBoardSummary(f.paseo, f.root.id);
  assert.ok(summary);
  const { board, journal, handoffs } = f.state();
  assert.deepEqual(handoffs, [{ taskId: work.taskId, attempt: 1, ...notes }]);
  const changes = await f.runtime.changes(f.paseo, {
    rootCommanderId: f.root.id, workspaceId: "main", runId: board.runId, generation: board.generation, afterSeq: 0,
  });
  assert.ok(changes);
  const events = await f.board({ action: "events" });
  const publicData = JSON.stringify([result, board, journal, summary, changes, events, f.updates, f.sends]);
  assert.doesNotMatch(publicData, /handoffs|blueprintRefs|contract\.md|Users|outside|nonce binding|nonce rotation/);
  const read = await createSwarmBoardTool(f.runtime).execute({ action: "read", taskId: work.taskId }, context);
  assert.ok(read.text && !read.isError);
  assert.doesNotMatch(read.text, /handoffs/);
  assert.partialDeepStrictEqual(read.structuredContent, { tasks: [notes] });
  assert.deepEqual(JSON.parse(read.text.split("\n\n")[1]), read.structuredContent);
  const child = f.agent(work.taskId);
  const worker = await createSwarmBoardTool(f.runtime).execute({ action: "read" }, {
    ...context, agent: { ...child, parentAgentId: f.root.id, background: false, title: child.title ?? null,
      metadata: f.creates[0].metadata ?? {} },
  });
  assert.partialDeepStrictEqual(worker.structuredContent, { tasks: [notes] });
});

test("a directed blocker has an independent parent event and survives a board read before delivery", async t => {
  const f = await fixture(t);
  await f.plan([task("api"), task("docs")]);
  const author = f.agent("api");
  const reader = f.agent("docs");
  await f.board({ action: "claim", taskId: "api", operationId: "claim", expectedVersion: 1 }, author);
  await f.runtime.onAgentTurnBefore(f.paseo, f.root, "awaiting");
  await f.runtime.onAgentTurnBefore(f.paseo, reader, "reading");
  await f.board({ action: "post", operationId: "private", taskId: "api", messageKind: "blocker",
    body: "private details", toTaskId: "docs", expectedVersion: f.state().board.revision }, author);
  const source = f.state().journal!.events.findLast(event => event.kind === "message_posted")!;
  const alert = f.state().journal!.events.find(event => event.summary === "TASK_BLOCKED")!;
  assert.ok(alert.seq > source.seq);
  assert.equal(alert.targetAgentId, f.root.id);
  assert.deepEqual(f.state().board.messages.at(-1)?.toAgentIds, [reader.id]);
  await f.board({ action: "read" });
  assert.ok(f.state().pendingNotifications?.some(item => item.fromSeq === alert.seq));
  await f.runtime.onAgentTurnAfter(f.paseo, f.root, "awaiting", "completed");
  const sent = f.sends.find(item => item.id === f.root.id)!;
  assert.match(sent.text, /任务受阻/);
  assert.doesNotMatch(sent.text, /private details/);
});

test("a native Helper blocker falling back to Root keeps its peer gate across restart", async t => {
  const f = await fixture(t);
  const { lead, helper } = await planHelper(f);
  await f.board({ action: "claim", taskId: "helper", operationId: "claim-helper", expectedVersion: 1 }, helper);
  const state = f.state();
  success(await f.store.saveState(state, {
    reservations: state.reservations.map(ticket => ticket.boundAgentId === helper.id
      ? { ...ticket, deliveryOwner: "native" as const } : ticket),
    deliveryState: Object.fromEntries(Object.entries(state.deliveryState!).map(([key, cursor]) =>
      [key, JSON.parse(key)[2] === lead.id ? { ...cursor, pausedReason: "user_canceled" } : cursor])),
  }));
  f.desktop.add(f.root.id);
  await f.board({ action: "post", operationId: "blocker", messageKind: "blocker", taskId: "helper",
    body: "private details", toTaskId: "lead", expectedVersion: 2 }, helper);
  const alert = f.state().parentAlerts?.[0];
  assert.partialDeepStrictEqual(alert, {
    recipientId: f.root.id, escalatedToRoot: true, peerWakeRequired: true, deliveryOwner: "native",
  });
  success(await f.store.saveState(f.state(), { pendingNotifications: [], criticalAlerts: [] }));
  await f.restart();
  f.settings.swarmMode.peerWake = false;
  f.desktop.clear();
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  const bell = f.runtime["bells"].get(serverId)!;
  await bell.flush(f.root.id, f.root.id);
  assert.equal(f.state().parentAlerts![0].status, "pending");
  assert.ok(!f.sends.some(item => item.id === f.root.id));
  f.settings.swarmMode.peerWake = true;
  await bell.flush(f.root.id, f.root.id);
  assert.equal(f.sends.at(-1)?.options.messageId, alert!.messageId);
  assert.equal(f.state().parentAlerts![0].status, "settled");
});

test("the shared Watchdog rechecks a deferred lane without a turn event and QA release can flush it sooner", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("work")]);
  const member = f.agent("work");
  f.desktop.add(member.id);
  await f.post("work", "busy");
  await f.runtime.flush();
  t.mock.timers.tick(8_000);
  await f.runtime.flush();
  assert.equal(f.sends.length, 1);
  f.desktop.clear();
  t.mock.timers.tick(8_000);
  await f.runtime.flush();
  assert.equal(f.sends.length, 2);
  f.desktop.add(member.id);
  await f.post("work", "released");
  t.mock.timers.tick(8_000);
  await f.runtime.flush();
  f.desktop.clear();
  await f.runtime.onDesktopReleased(member.id);
  assert.equal(f.sends.length, 3);
});

test("a registered worker missing the tool receipt cannot be bound by directory scans", async t => {
  const f = await fixture(t, { skipTools: true });
  const result = await f.plan([task("api")]);
  assert.equal(result.results?.[0].errorCode, "SWARM_TOOLS_UNVERIFIED");
  await f.board({ action: "read" });
  assert.equal(f.sends.length, 0);
  assert.equal(f.state().reservations[0].status, "released");
});

test("an unrelated turn before SDK acceptance cannot settle the handoff", async t => {
  const f = await fixture(t, { startDuringSend: true });
  const result = await f.plan([task("api")]);
  assert.equal(result.results?.[0].state, "queued", JSON.stringify(result.results));
  assert.equal(result.results?.[0].errorCode, undefined);
  assert.equal(f.state().dispatchJobs?.[0].phase, "queued");
  assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.inFlightMessageId));
  await f.runtime.onAgentTurnAfter(f.paseo, f.agent("api"), "early", "completed");
  await f.restart();
  await f.board({ action: "read" });
  assert.equal(f.sends.length, 1);
});

test("a rejected SDK creation releases just its reservation and replay keeps the successful sibling", async t => {
  const f = await fixture(t, { refuseTaskId: "blocked" });
  const tasks = [task("blocked"), task("ok")];
  const first = await f.plan(tasks);
  assert.deepEqual(first.results?.map(item => item.state), ["failed", "queued"], JSON.stringify(first.results));
  assert.equal(first.results?.[0].errorCode, "AGENT_CREATE_REJECTED");
  assert.equal(first.dispatches.length, 0);
  assert.deepEqual(f.state().reservations.map(ticket => ticket.status), ["released", "bound"]);
  assert.deepEqual(f.sends.map(item => item.id), [f.agent("ok").id]);
  const replay = await f.plan(tasks);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.results, first.results);
  assert.equal(f.creates.length, 2);
  assert.equal(f.sends.length, 1);
});

test("create.before rejects a settings generation change after SDK authorization", async t => {
  const f = await fixture(t);
  const authorize = f.runtime.authorizeCreateBefore.bind(f.runtime);
  const member = f.settings.presets[0].members.find(member => member.roleId === "backend")!;
  t.mock.method(f.runtime, "authorizeCreateBefore", async (...args: Parameters<typeof authorize>) => {
    member.modeId = "admin";
    try {
      await assert.rejects(authorize(...args));
    } finally {
      member.modeId = "";
    }
    return authorize(...args);
  }, { times: 1 });
  const result = await f.plan([task("api")]);
  assert.equal(result.results?.[0].state, "queued");
  assert.deepEqual(f.opens, [true]);
});

test("v0.19 existingWorkspaceId adopts an empty linked worktree with zero edits", async t => {
  const f = await fixture(t);
  const git = (args: string[]) => execFileSync("git", args, { cwd: f.main, stdio: "pipe" });
  git(["init", "-q", "-b", "main"]);
  git(["worktree", "add", "--orphan", "-b", "feature", f.tree]);
  const before = await readdir(f.tree);
  const result = await f.plan([{ ...task("tree"), isolation: "worktree", existingWorkspaceId: "tree" }]);
  assert.deepEqual(f.failures, []);
  assert.equal(result.results?.[0].state, "queued", JSON.stringify(result.results));
  assert.equal(f.agent("tree").cwd, f.tree);
  assert.equal(f.state().board.tasks[0].workspaceId, "tree");
  assert.deepEqual(await readdir(f.tree), before);
});

for (const [name, error, definitive] of [
  ["exact requested ref", "Base branch not found: refs/heads/missing", true],
  ["different ref", "Base branch not found: refs/heads/another", false],
  ["extra text", "Base branch not found: refs/heads/missing (retry failed)", false],
] as const) {
  test("branch-off failure with " + name + " preserves the host outcome and retry boundary", async t => {
    const f = await fixture(t);
    const git = (args: string[]) => execFileSync("git", args, { cwd: f.main, stdio: "pipe" });
    git(["init", "-q", "-b", "main"]);
    const keys: string[] = [];
    f.paseo.workspaces.create = async input => {
      assert.equal(input.source.kind, "worktree");
      keys.push(input.idempotencyKey!);
      if (input.source.refName === "refs/heads/main") {
        git(["worktree", "add", "--orphan", "-b", "feature", f.tree]);
        return f.paseo.workspaces.ref("tree");
      }
      assert.equal(input.source.refName, "refs/heads/missing");
      input.onEvent?.({ kind: "workspace", idempotencyKey: input.idempotencyKey!, revision: 1,
        phase: "failed", workspaceId: "wks_reserved", agentId: null, failedStage: "workspace",
        error, errorCode: "unknown", outcomeUnknown: true });
      throw new Error(error);
    };
    const spec = { ...task("tree"), isolation: "worktree", branchName: "feature", baseBranch: "missing" };
    const result = await f.plan([spec]);
    const item = result.results?.[0];
    assert.equal(item?.state, definitive ? "failed" : "outcome_unknown");
    assert.equal(item?.errorCode, definitive ? "BASE_BRANCH_NOT_FOUND" : "WORKSPACE_CREATE_UNKNOWN");
    assert.equal(f.state().reservations[0].status, definitive ? "released" : "reserved");
    assert.equal(f.creates.length, 0);
    if (definitive) {
      assert.match(item!.hint!, /基准分支不存在.*baseBranch/);
      const retry = await f.plan([{ ...spec, baseBranch: "main" }], { operationId: "corrected" });
      assert.equal(retry.results?.[0].state, "queued", JSON.stringify(retry.results));
      assert.equal(new Set(keys).size, 2);
    }
  });
}

test("a fresh worktree requires workspace.manage evidence and falls back to the native workspace flow", async t => {
  const f = await fixture(t);
  const result = await f.plan([{ ...task("tree"), isolation: "worktree", branchName: "feature" }]);
  assert.equal(result.fallbackReason, "WORKSPACE_CREATE_UNAUTHORIZED");
  assert.deepEqual(result.results?.map(item => item.state), ["manual"]);
  assert.partialDeepStrictEqual(result.dispatches[0], {
    kind: "worktree", createWorkspaceParams: { branchName: "feature", isolation: "worktree" },
  });
  assert.ok(result.dispatches[0].createAgentParams.labels.ptm_swarm);
  assert.equal(f.creates.length, 0);
});

for (const existing of [false, true]) {
  test("a denied admin mode issues no reservation or ticket for " + (existing ? "existingWorkspaceId" : "inherit"), async t => {
    const f = await fixture(t);
    if (existing) {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: f.main });
      execFileSync("git", ["worktree", "add", "--orphan", "-b", "feature", f.tree], { cwd: f.main, stdio: "pipe" });
    }
    f.settings.presets[0].members.find(member => member.roleId === "backend")!.modeId = "admin";
    const tasks = [{ ...task("denied"), ...(existing && { isolation: "worktree", existingWorkspaceId: "tree" }) }];
    const first = await f.plan(tasks);
    const replay = await f.plan(tasks);
    assert.ok(replay.replayed);
    const manual = await f.plan(tasks, { autoDispatch: false, operationId: "manual-denied" });
    for (const result of [first, replay, manual]) {
      assert.partialDeepStrictEqual(result.results, [{ state: "failed", errorCode: "MODE_CEILING_EXCEEDED" }]);
      assert.deepEqual(result.dispatches, []);
      assert.equal(result.fallbackReason, undefined);
      assert.doesNotMatch(JSON.stringify(result), /ptm_swarm/);
    }
    assert.deepEqual(f.state().reservations, []);
    assert.deepEqual([f.creates.length, f.sends.length], [0, 0]);
  });
}

test("registered dispatch status follows real SDK outcomes per host and clears on success or shutdown", async t => {
  const f = await fixture(t);
  type Handler = (input: unknown, ctx: { paseo: HostPaseoApi }) => Promise<unknown>;
  let read!: Handler;
  const server = { handle(contract: { name: string }, handler: Handler) {
    if (contract.name === getSwarmRuntimeStatusRpc.name) read = handler;
  } } as unknown as Parameters<typeof registerTeamRpcs>[0];
  const services = registerTeamRpcs(server, {
    getSettings: () => f.settings, waitReady: async () => {}, isReady: () => true,
  }, f.main, undefined, undefined, undefined, undefined, undefined, undefined, f.runtime);
  t.after(() => services.dispose());
  const status = async () => getSwarmRuntimeStatusRpc.output.parse(await read({}, { paseo: f.paseo })).autoDispatchStatus;
  assert.equal(await status(), null);
  await f.plan([task("requested")], { autoDispatch: false, operationId: "requested" });
  assert.equal(await status(), null);
  Object.assign(f.root, { currentModeId: null });
  await f.plan([task("manual")]);
  const fallback = await status();
  assert.ok(fallback && fallback.recordedAt > 0);
  assert.deepEqual(fallback, {
    outcome: "manual_fallback", reasonCode: "MODE_CEILING_UNVERIFIED", recordedAt: fallback.recordedAt,
  });
  assert.equal(f.runtime.autoDispatchStatus("foreign"), null);
  f.root.currentModeId = "plan";
  const result = await f.plan([task("ok")], { operationId: "auto" });
  assert.equal(result.results?.[0].state, "queued");
  assert.equal(await status(), null);
  assert.equal((await f.plan([task("manual")])).replayed, true);
  assert.equal(await status(), null);
  assert.deepEqual([...f.runtime.badgeRuns(serverId)[0].boundAgentIds], [f.agent("ok").id]);
  assert.deepEqual(f.runtime.badgeRuns("foreign"), []);
  Object.assign(f.root, { disabledTools: ["create_agent"] });
  const denied = await f.plan([task("denied")], { operationId: "rejected" });
  assert.equal(denied.results?.[0].state, "failed");
  assert.partialDeepStrictEqual(await status(), { outcome: "policy_rejected", reasonCode: "TOOL_DISABLED" });
  const previous = { ...f.settings };
  f.settings.swarmMode = buildSwarmModeTogglePatch(f.settings.swarmMode, false);
  await f.runtime.onSettingsChanged(f.settings, previous);
  f.settings.swarmMode = previous.swarmMode;
  assert.equal(await status(), null);
});

test("four persisted live Roots arriving in sequence finish loading after the three-pass batch yields", async t => {
  const f = await fixture(t);
  const roots = ["one", "two", "three", "four"];
  for (const id of roots) success(await f.store.getOrCreateRun(serverId, id, "generation"));
  await f.restart();
  assert.deepEqual(f.runtime.badgeRuns(serverId), []);
  const batches: string[][] = [];
  const snapshots: { complete: boolean; activeRuns: number }[] = [];
  let add!: (id: string) => void;
  const hub = new WorkspaceBadgeHub({
    serverId, flushMs: 1,
    async list() {
      return {
        entries: [], pageInfo: { hasMore: false },
        subscription: {
          subscribe(observer) {
            add = id => observer.update({ type: "agent_update", payload: { kind: "upsert", agent: { ...f.root, id } } });
            return () => {};
          },
          async release() {},
        },
      };
    },
    async loadRuns(ids, signal) {
      batches.push([...ids]);
      await f.runtime.loadBadgeRuns(serverId, ids, signal);
      if (batches.length < roots.length) add(roots[batches.length]);
    },
    readRuns: () => f.runtime.badgeRuns(serverId),
  });
  t.after(() => hub.dispose());
  hub.subscribe(event => {
    if (event.type === "snapshot") snapshots.push({ complete: event.complete, activeRuns: event.rows[0]?.activeRuns ?? 0 });
  });
  await until(() => hub.snapshot().complete);
  add(roots[0]);
  assert.equal(hub.snapshot().complete, false);
  await until(() => hub.snapshot().complete);
  assert.deepEqual(batches, roots.map(id => [id]));
  assert.deepEqual(snapshots, [
    { complete: true, activeRuns: 0 }, { complete: false, activeRuns: 0 },
    { complete: false, activeRuns: 3 }, { complete: true, activeRuns: 4 },
  ]);
  assert.deepEqual(hub.snapshot().rows[0].swarmRootCommanderIds, [...roots].sort());
});

test("cold workspace badges recover live run bindings and exclude regular siblings", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const worker = f.agent("api");
  worker.status = "running";
  f.rows.set("ordinary", { ...f.root, id: "ordinary", parentAgentId: f.root.id, status: "running",
    labels: { [LABEL_KEYS.role]: "backend" } });
  await f.restart();
  assert.deepEqual(f.runtime.badgeRuns(serverId), []);
  type Handler = (input: unknown, ctx: { paseo: HostPaseoApi }) => Promise<unknown>;
  let read!: Handler;
  const server = { handle(contract: { name: string }, handler: Handler) {
    if (contract.name === getWorkspaceBadgesSnapshotRpc.name) read = handler;
  } } as unknown as Parameters<typeof registerTeamRpcs>[0];
  const services = registerTeamRpcs(server, {
    getSettings: () => f.settings, waitReady: async () => {}, isReady: () => true,
  }, f.main, undefined, undefined, undefined, undefined, undefined, undefined, f.runtime);
  t.after(() => services.dispose());
  const snapshot = async () => getWorkspaceBadgesSnapshotRpc.output.parse(await read({}, { paseo: f.paseo }));
  assert.partialDeepStrictEqual(await snapshot(), { complete: true, rows: [{
    workspaceId: f.root.workspaceId, running: 2, swarmRunning: 1, swarmRootCommanderIds: [f.root.id], activeRuns: 1,
  }] });
  assert.equal(f.state().reconciled, false);
  assert.equal(f.sends.length, 1);
  f.settings.autoApplyToNewTopLevelAgents = false;
  assert.deepEqual((await snapshot()).rows, []);
});

test("an unverifiable mode returns a single-use ticket and persists only its digest", async t => {
  const f = await fixture(t);
  Object.assign(f.root, { currentModeId: null });
  const result = await f.plan([task("manual")]);
  assert.equal(result.fallbackReason, "MODE_CEILING_UNVERIFIED");
  assert.ok(result.hint);
  assert.equal(f.creates.length, 0);
  const { labels } = result.dispatches[0].createAgentParams;
  assert.deepEqual(Object.keys(labels).sort(), [LABEL_KEYS.role, LABEL_KEYS.preset, "ptm_swarm"].sort());
  assert.equal(JSON.stringify(f.state()).includes(labels.ptm_swarm), false);
  const row = { ...f.root, id: "manual", parentAgentId: f.root.id,
    labels: { '"paseo-team-manager.ptm_swarm"': labels.ptm_swarm, [LABEL_KEYS.role]: "backend" } };
  f.rows.set(row.id, row);
  assert.ok((await f.open(row)).authorized);
  assert.equal((await f.open({ ...row, id: "duplicate" })).authorized, false);
  assert.equal(f.state().manualBindings?.[0].agentId, row.id);
  await f.board({ action: "claim", operationId: "claim", expectedVersion: 1, taskId: "manual" }, row);
});

test("busy target coalesces messages at turn end and publishes same-revision RPC events", async t => {
  const f = await fixture(t);
  const { runId, generation } = await f.plan([task("api"), task("other")]);
  const target = f.agent("api");
  const other = f.agent("other");
  assert.deepEqual(f.opens, [true, true]);
  f.sends.length = 0;
  await f.runtime.onAgentTurnBefore(f.paseo, target, "busy");
  await f.post("api", "check-header");
  await f.post("api", "fix-header", "blocker");
  const { board, journal } = f.state();
  assert.equal(f.sends.length, 0);
  assert.ok(f.runtime.getAllProtectedAgentIds().has(target.id));
  assert.equal(f.state().pendingNotifications?.length, 2);
  assert.doesNotMatch(JSON.stringify(await f.board({ action: "read" }, other)), /check-header|fix-header/);
  assert.doesNotMatch(JSON.stringify(await f.board({ action: "events", afterSeq: 0 }, other)), /check-header|fix-header/);
  await f.runtime.onAgentTurnAfter(f.paseo, target, "busy", "completed");
  assert.equal(f.sends.length, 1, JSON.stringify(f.state().journal?.events.slice(-3)));
  assert.equal(f.sends[0].id, target.id);
  assert.equal(f.state().board.revision, board.revision);
  const wake = f.state().journal!.events.findLast(event => event.deliveryStatus === "queued");
  assert.ok(wake && wake.seq > journal!.seq);
  assert.ok(f.updates.some(update => update.revision === board.revision && update.eventSeq === wake.seq));
  const scope = { workspaceId: f.root.workspaceId, rootCommanderId: f.root.id, runId, generation, afterSeq: 0 };
  const events = swarmEventsOutputSchema.parse(await f.runtime.eventPage(f.paseo, { ...scope, kind: "peer_wake" }));
  assert.ok(events.events.some(event => event.seq === wake.seq));
  const changes = swarmChangesOutputSchema.parse(await f.runtime.changes(f.paseo, scope));
  assert.ok(changes.events.some(event => event.seq === wake.seq));
  assert.ok(changes.recentMessages?.some(item => item.kind === "blocker" && item.toTaskId === "api"));
  assert.ok(changes.events.some(event => event.kind === "message_posted" && event.toTaskId === "api"));
  assert.match(JSON.stringify(await f.board({ action: "read" }, target)), /fix-header/);
  assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.lastReadSeq >= wake.seq));
});

for (const outcome of ["failed", "canceled"] as const) {
  test("turn.after " + outcome + " pauses delivery and notifies the parent", async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const target = f.agent("api");
    f.sends.length = 0;
    await f.runtime.onAgentTurnBefore(f.paseo, target, "busy");
    await f.post("api", "revisit");
    await f.runtime.onAgentTurnAfter(f.paseo, target, "busy", outcome);
    const reason = outcome === "failed" ? "turn_failed" : "user_canceled";
    assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === reason));
    await until(() => f.sends.length > 0);
    assert.deepEqual(f.sends.map(item => item.id), [f.root.id]);
    assert.equal(f.state().parentAlerts?.[0].kind, outcome === "failed" ? "turn_failed" : "turn_canceled");
  });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function finish(f: Fixture, taskId: string) {
  const member = f.agent(taskId);
  await f.board({ operationId: "claim-" + taskId, taskId, action: "claim", expectedVersion: 1 }, member);
  await f.board({ operationId: "start-" + taskId, taskId, action: "update", status: "in_progress", expectedVersion: 2 }, member);
  await f.board({ operationId: "done-" + taskId, taskId, action: "update", status: "done", expectedVersion: 3,
    evidence: "tests passed" }, member);
}

test("v0.21.1 Watchdog delivers a review reminder to Root after the last task completes", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  await finish(f, "api");
  t.mock.timers.tick(500);
  await until(() => !!f.state().journal?.events.some(event => event.wakeReason === "completion" && event.deliveryStatus === "queued"));
  await f.runtime.onAgentTurnBefore(f.paseo, f.root, "review");
  await f.runtime.onAgentTurnAfter(f.paseo, f.root, "review", "completed");
  f.sends.length = 0;
  t.mock.timers.tick(180_000);
  await f.runtime.flush();
  const reminder = f.state().journal?.events.find(event => event.wakeReason === "stall");
  assert.partialDeepStrictEqual(reminder, {
    actorAgentId: f.root.id, targetAgentId: f.root.id, summary: "review", deliveryStatus: "deferred",
  });
  t.mock.timers.tick(500);
  await until(() => !!f.state().journal?.events.some(event => event.wakeReason === "stall" && event.deliveryStatus === "queued"));
  assert.deepEqual(f.sends.map(send => [send.id, send.options.sourceAgentId]), [[f.root.id, f.root.id]]);
});

test("v0.21.1 a pending mention refreshes an invalidated catalog outside the lock and retries on recovery", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  f.settings.swarmMode.providers = ["codex"];
  const cache = f.runtime["options"].catalogCache;
  assert.ok(cache && "ensureFreshDetailed" in cache);
  const read = cache.ensureFreshDetailed.bind(cache);
  let epoch = 0;
  let unavailable = false;
  const refreshes: boolean[] = [];
  cache.ensureFreshDetailed = async (...args) => {
    const version = epoch;
    if (version) refreshes.push(f.store.isRootLockHeld());
    if (unavailable) throw new Error("unavailable");
    return { ...await read(...args), get unchanged() { return version === epoch; } };
  };
  await f.plan([task("api")]);
  const worker = f.agent("api");
  f.sends.length = 0;
  await f.post("api", "check");
  epoch++;
  unavailable = true;
  t.mock.timers.tick(500);
  await until(() => !!f.state().capacityDeferrals?.length);
  assert.equal(f.state().capacityDeferrals?.[0]?.reason, "catalog_stale");
  assert.equal(f.sends.length, 0);
  unavailable = false;
  t.mock.timers.tick(8_000);
  await until(() => f.sends.length > 0 && !f.state().capacityDeferrals?.length);
  assert.deepEqual(f.sends.map(send => send.id), [worker.id]);
  assert.deepEqual(refreshes, [false, false]);
});

test("v0.21.1 completed turn with a standalone upstream error pauses the worker and only publishes a code", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  await f.plan([task("api")]);
  const worker = f.agent("api");
  f.sends.length = 0;
  for (const [turnId, text] of [["ordinary", "Consider how to handle code 503."],
    ["error", 'request failed (code 503): {"error":"private-marker"}']]) {
    await f.runtime.onAgentTurnBefore(f.paseo, worker, turnId);
    f.timeline.set(worker.id, [{ turnId, timestamp: new Date().toISOString(), item: { type: "assistant_message", text } }]);
    await f.runtime.onAgentTurnAfter(f.paseo, worker, turnId, "completed");
    if (turnId === "ordinary") assert.equal(f.state().parentAlerts?.length ?? 0, 0);
  }
  await until(() => f.state().parentAlerts?.[0]?.status === "settled");
  assert.deepEqual(f.sends.map(item => item.id), [f.root.id]);
  assert.partialDeepStrictEqual(f.state().parentAlerts?.[0], {
    kind: "turn_error_output", lastErrorCode: "UPSTREAM_5XX", sourceAgentId: worker.id, recipientId: f.root.id,
  });
  assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === "turn_failed"));
  assert.equal(/private-marker|request failed/i.test(JSON.stringify([f.state(), f.sends, f.updates])), false);
});

test("v0.21.1 exiting preclaim workers preserve sibling convergence and replay only outstanding alerts", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  await f.plan([task("left"), task("right")]);
  const workers = [f.agent("left"), f.agent("right")];
  f.sends.length = 0;
  f.desktop.add(f.root.id);
  for (const worker of workers) {
    f.rows.delete(worker.id);
    await f.runtime.onAgentEnded(f.paseo, worker);
    await f.runtime.onAgentEnded(f.paseo, worker, true);
  }
  const records = f.state().parentAlerts!;
  assert.deepEqual(records.map(item => item.kind), ["agent_exited_unsubmitted", "agent_exited_unsubmitted"]);
  assert.deepEqual(records.map(item => item.frozenText?.includes("同级任务中暂时没有其他工人在执行")), [false, true]);
  assert.ok(f.state().reservations.every(ticket => ticket.status === "released"));
  assert.equal(f.sends.length, 0);
  await f.restart();
  f.desktop.clear();
  f.runtime.observePaseo(f.paseo);
  await until(() => f.state()?.parentAlerts?.[0]?.status === "settled");
  assert.deepEqual(f.sends.map(item => [item.id, item.options.messageId]), [[f.root.id, records[0].messageId]]);
});

test("v0.21.1 an exiting Lead with an active Helper sends one consolidated alert", async t => {
  const f = await fixture(t);
  const { lead } = await planHelper(f);
  f.sends.length = 0;
  await f.runtime.onAgentEnded(f.paseo, lead);
  await until(() => f.state().parentAlerts?.[0]?.status === "settled");
  assert.deepEqual(f.sends.map(item => item.id), [f.root.id]);
  assert.deepEqual(f.state().parentAlerts?.map(item => item.kind), ["lead_exited_with_children"]);
  assert.deepEqual(f.state().parentAlerts?.[0].coalescedKinds, ["agent_exited_unsubmitted"]);
  assert.match(f.sends[0].text, /还有 1 个子任务未结束/);
});

for (const paused of [false, true]) {
  test("v0.21.1 Helper exit routes with peer wake off and Lead paused=" + paused, async t => {
    const f = await fixture(t);
    f.settings.swarmMode.peerWake = false;
    const { lead, helper } = await planHelper(f);
    if (paused) {
      await f.runtime.onAgentTurnBefore(f.paseo, lead, "cancel");
      await f.runtime.onAgentTurnAfter(f.paseo, lead, "cancel", "canceled");
    }
    await f.runtime.onAgentEnded(f.paseo, helper);
    const alert = f.state().parentAlerts?.find(item => item.taskId === "helper");
    assert.equal(alert?.kind, "agent_exited_unsubmitted");
    assert.equal(alert?.recipientId, paused ? f.root.id : lead.id);
    assert.equal(!!alert?.escalatedToRoot, paused);
  });
}

test("v0.21.1 a cold Helper close finds its live Lead before releasing the ticket", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  const { lead, helper } = await planHelper(f);
  f.sends.length = 0;
  await f.restart();
  f.rows.delete(helper.id);
  await f.runtime.onAgentEnded(f.paseo, helper);
  const alert = f.state().parentAlerts?.find(item => item.taskId === "helper");
  assert.equal(alert?.recipientId, lead.id);
  assert.equal(f.state().reservations.find(ticket => ticket.taskId === "helper")?.status, "released");
  await until(() => !!f.state().parentAlerts?.some(item => item.status === "settled"));
  assert.deepEqual(f.sends.map(send => send.id), [lead.id]);
});

test("v0.21.1 peer wake off filters mentions and completion summaries while preserving cancellation", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  await f.plan([task("api")]);
  const worker = f.agent("api");
  f.sends.length = 0;
  await f.post("api", "check");
  assert.equal(f.state().pendingNotifications?.length ?? 0, 0);
  await f.runtime.onAgentTurnBefore(f.paseo, worker, "stop");
  await f.runtime.onAgentTurnAfter(f.paseo, worker, "stop", "canceled");
  await until(() => f.state().parentAlerts?.[0]?.status === "settled");
  assert.equal(f.state().parentAlerts?.[0]?.kind, "turn_canceled");
  await finish(f, "api");
  assert.equal(f.state().pendingNotifications?.length ?? 0, 0);
  assert.deepEqual(f.sends.map(send => send.id), [f.root.id]);
});

test("v0.21.1 failed dispatch notifies Root once across plan replay with peer wake off", async t => {
  const f = await fixture(t, { refuseTaskId: "api" });
  f.settings.swarmMode.peerWake = false;
  const tasks = [task("api")];
  await f.plan(tasks);
  assert.equal((await f.plan(tasks)).replayed, true);
  await until(() => f.state().parentAlerts?.[0]?.status === "settled");
  assert.deepEqual(f.state().parentAlerts?.map(item => item.kind), ["dispatch_failed"]);
  assert.deepEqual(f.sends.map(item => item.id), [f.root.id]);
});

test("a bound dependency waits across cold restart, then receives its initial message exactly once", async t => {
  const f = await fixture(t);
  const plan = await f.plan([task("api"), { ...task("docs"), dependsOn: ["api"] }]);
  assert.deepEqual(plan.results?.map(item => item.state), ["queued", "waiting_dependency"]);
  assert.deepEqual(f.sends.map(item => item.id), [f.agent("api").id]);
  const target = f.agent("docs");
  await f.restart();
  await f.board({ action: "read" });
  assert.ok(f.state().reconciled);
  await finish(f, "api");
  assert.equal(f.state().dispatchJobs?.[1].phase, "queued", f.state().dispatchJobs?.[1].errorCode ?? "");
  await f.board({ action: "read" });
  assert.deepEqual(f.sends.filter(item => item.id === target.id).map(item => item.options.messageId),
    [f.state().dispatchJobs?.[1].initialMessageId]);
  assert.equal(f.creates.length, 2);
});

test("restart restores unpublished notifications after authoritative scan without recreating the child", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  f.sends.length = 0;
  await f.post("api", "check-cursor");
  assert.equal(f.state().pendingNotifications?.length, 1);
  await f.restart();
  await f.board({ action: "read" });
  await until(() => !!f.state().journal?.events.some(event => event.deliveryStatus === "queued"));
  assert.deepEqual(f.sends.map(item => item.id), [target.id]);
  assert.equal(f.creates.length, 1);
  assert.equal(f.state().pendingNotifications?.length, 0);
});

test("Watchdog schedules Stall once, respects a Desktop QA owner, and resets after a claim", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("work")]);
  const member = f.agent("work");
  await f.runtime.onAgentTurnBefore(f.paseo, member, "first");
  await f.runtime.onAgentTurnAfter(f.paseo, member, "first", "completed");
  f.desktop.add(member.id);
  t.mock.timers.tick(180_000);
  await f.runtime.flush();
  assert.equal(f.state().stallState?.reminderCount ?? 0, 0);
  assert.equal(f.sends.length, 1);
  f.desktop.clear();
  t.mock.timers.tick(30_000);
  await f.runtime.flush();
  assert.equal(f.state().stallState?.reminderCount, 1);
  assert.partialDeepStrictEqual(f.state().pendingNotifications?.[0], { wakeReason: "stall" });
  t.mock.timers.tick(500);
  await until(() => !!f.state().journal?.events.some(event => event.wakeReason === "stall" && event.deliveryStatus === "queued"));
  assert.deepEqual(f.sends.map(send => send.id), [member.id, member.id]);
  await f.board({ action: "claim", taskId: "work", expectedVersion: 1, operationId: "progress" }, member);
  assert.equal(f.state().stallState?.reminderCount, 0);
});

test("Stall checks eligibility, busyness, Desktop QA protection and progress epochs before reminding", async t => {
  const f = await fixture(t);
  await f.plan([task("work")]);
  const agentId = f.agent("work").id;
  await f.runtime.onAgentTurnBefore(f.paseo, f.agent("work"), "ready");
  await f.runtime.onAgentTurnAfter(f.paseo, f.agent("work"), "ready", "completed");
  const { board, reservations } = f.state();
  const { runId, generation, rootCommanderId } = board;
  const { createNonce, dispatchId } = reservations[0];
  const scope = { runId, generation, rootCommanderId, serverId, bound: true, status: "idle", queue: { held: false, items: [] } };
  const root = { ...scope, roleKind: "commander" as const, agentId: rootCommanderId, roleId: "commander", parentAgentId: null };
  const worker = { ...scope, roleKind: "worker" as const, agentId, roleId: "backend", parentAgentId: rootCommanderId,
    dispatchId, createNonce, attempt: 1, taskId: "work", workspaceId: "main", provider: "codex" };
  const nowMs = board.tasks[0].updatedAtMs + 180_000;
  const input: SwarmStallInput = { board, reservations, members: [root, worker], swarmActive: true, nowMs,
    activeTurnAgentIds: new Set(), pendingWakeupAgentIds: new Set() };
  const ids = new Set([agentId]);
  const vetoes: Partial<SwarmStallInput>[] = [
    { swarmActive: false }, { board: { ...board, status: "draining" } },
    { board: { ...board, briefMode: "required" } }, { board: { ...board, tasks: [] } },
    { members: [root] }, { refreshFailed: true }, { members: [{ ...root, status: "running" }, worker] },
    { activeTurnAgentIds: ids }, { pendingWakeupAgentIds: ids }, { desktopLockAgentIds: ids },
    { desktopQueueAgentIds: ids }, { nowMs: nowMs - 1 }, { pausedAgentIds: new Set([...ids, rootCommanderId]) },
  ];
  for (const busy of [
    { pendingPermissions: ["ask"] }, { backgroundWork: { count: 1 } }, { backgroundWork: { count: 2, runningCount: 1 } },
    { waitingOn: true },
    { nextTurnPending: true }, { queue: { held: true, items: [] } }, { queue: { held: false, items: [{ id: "q" }] } },
  ]) vetoes.push({ members: [root, { ...worker, ...busy }] });
  for (const patch of vetoes) assert.equal(evaluateSwarmStall({ ...input, ...patch }).actor, null, JSON.stringify(patch));
  const monitoring = { ...root, backgroundWork: { count: 1, runningCount: 1 } };
  assert.equal(evaluateSwarmStall({ ...input, members: [monitoring, worker] }).actor?.agentId, agentId);
  for (let count = 1; count <= 3; count++) {
    const result = evaluateSwarmStall(input);
    assert.equal(result.actor?.agentId, agentId);
    assert.equal(result.stallState.reminderCount, count);
    input.stallState = result.stallState;
    input.nowMs += 180_000;
  }
  assert.ok(input.stallState?.paused);
  assert.equal(evaluateSwarmStall(input).actor, null);
  const reset = evaluateSwarmStall({ ...input, lastProgressAtMs: input.nowMs, lastProgressEventSeq: 40 });
  assert.equal(reset.stallState.reminderCount, 0);
  assert.equal(reset.nextDeadlineMs, input.nowMs + 180_000);
});

test("offline projection refuses a live run and strips v0.19 state after completion", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const persisted = () => {
    const { reconciled, corrupted, ...raw } = f.state();
    return raw;
  };
  assert.ok(downgradeSwarmRootV019ToV018(persisted()).issues.includes("ACTIVE_RUN"));
  await f.post("api", "review-contract", "blocker");
  await f.board({ action: "read" }, f.agent("api"));
  await finish(f, "api");
  await f.board({ action: "read", includeCompleted: true });
  await f.board({ action: "complete_run", operationId: "stop", expectedVersion: f.state().board.revision });
  const raw = persisted();
  const result = success(downgradeSwarmRootV019ToV018(raw));
  assert.ok(!("dispatchJobs" in result.snapshot));
  assert.equal(result.snapshot.board.messages[0].kind, "finding");
  assert.ok(!("toTaskId" in result.snapshot.board.messages[0]));
  assert.equal(raw.board.messages[0].kind, "blocker");
  const original = { version: SETTINGS_VERSION, values: f.settings };
  const { autoDispatch, peerWake, fixedExpiresAt, enforceSwarmDispatch, ...legacy } = f.settings.swarmMode;
  assert.equal(autoDispatch, true);
  assert.equal(peerWake, true);
  assert.equal(enforceSwarmDispatch, true);
  const projected = downgradeTeamSettingsV019ToV018(downgradeTeamSettingsV10ToV9(original));
  assert.deepEqual(projected, { version: 9, values: downgradeTeamSettingsV10ToV9({ ...f.settings, swarmMode: legacy }) });
  assert.deepEqual(downgradeTeamSettingsV019ToV018(projected), projected);
});

test("all six MCP tools have portable bidirectional schemas and both Swarm tools fit 4096 B", async t => {
  const f = await fixture(t);
  const getSettings = () => DEFAULT_TEAM_SETTINGS;
  const desktop = new DesktopQaCoordinator();
  t.after(() => desktop.dispose());
  const tools = [
    createRosterTool(getSettings, f.main), createUpdateMemberModelTool(getSettings, f.main),
    createRenameSessionTool(getSettings, f.main, createPaseoCliSessionTitleWriter(), () => "ready"),
    createDesktopQaLockTool(getSettings, f.main, desktop), createSwarmPlanTool(f.runtime), createSwarmBoardTool(f.runtime),
  ];
  assert.equal(new Set(tools.map(tool => tool.name)).size, 6);
  for (const tool of tools) {
    for (const target of ["draft-7", "draft-2020-12"] as const) {
      const bytes = (["input", "output"] as const).map(io => {
        const wire = JSON.stringify(z.toJSONSchema(tool.input, { io, target }));
        assert.doesNotMatch(wire, /\$ref|\$defs|\\[pP]\{/);
        if (tool.name.startsWith("team_swarm_")) assert.ok(Buffer.byteLength(wire) < 4096);
        return Buffer.byteLength(wire);
      });
      t.diagnostic(tool.name + " " + target + " " + bytes.join("/") + " bytes");
    }
  }
});

test("manual MCP wire carries just the one-time ticket, with goals available from the board", async t => {
  const f = await fixture(t);
  const tool = createSwarmPlanTool(f.runtime);
  const goal = "Check the migration ".repeat(40);
  const execute = () => tool.execute({
    operationId: "manual", autoDispatch: false, tasks: [1, 2, 3].map(id => ({ ...task("api" + id), goal })),
  }, { agent: { ...f.root, title: null, background: false, parentAgentId: null, metadata: {} },
    notifications, paseo: f.paseo, signal: new AbortController().signal });
  const response = await execute();
  assert.ok(response.text && !response.isError, response.text ?? "missing plan text");
  assert.doesNotMatch(response.text, /Check the migration|createNonce|ticketDigest/);
  const wire = z.object({
    dispatches: z.array(z.object({ createAgentParams: z.object({ labels: z.object({ ptm_swarm: z.string() }) }) })),
  }).parse(response.structuredContent);
  assert.deepEqual(JSON.parse(response.text.split("\n\n")[1]), response.structuredContent);
  assert.equal(wire.dispatches.length, 3);
  assert.equal(f.creates.length, 0);
  assert.equal(new Set(wire.dispatches.map(item => item.createAgentParams.labels.ptm_swarm)).size, 3);
  const replay = await execute();
  assert.ok(replay.text && !replay.isError);
  assert.doesNotMatch(replay.text, /ptm_swarm|createAgentParams|authoritativeCapacity|"tasks"|Check the migration/);
  assert.partialDeepStrictEqual(replay.structuredContent, { replayed: true, dispatches: [] });
  assert.equal(f.state().reservations.length, 3);
});

test("disabled Swarm and Desktop QA preserve all six v10 golden hashes", () => {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const swarmMode = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, false));
  const settings = parseTeamSettings({});
  const [preset] = createDefaultPresets();
  const options = { preset, hostPlatform: "darwin" as const };
  const commander = buildCommanderPrompt({ ...options, swarmMode });
  const backend = buildSubagentRolePrompt({ ...options, cwd: "/tmp/dev/projects/paseo-team-manager",
    member: preset.members.find(member => member.roleId === "backend")! });
  assert.equal(commander.length, 1956);
  assert.equal(backend.length, 436);
  const bundles = createDefaultPresets().map(preset => JSON.stringify([
    buildCommanderPrompt({ ...options, preset, swarmMode }),
    ...preset.members.map(member => buildSubagentRolePrompt({ ...options, preset, member })),
  ]));
  assert.deepEqual(bundles.map(bundle => Buffer.byteLength(bundle)), [10931, 12319]);
  assert.deepEqual([computeTeamSyncFingerprint(settings), computeMemberConfigFingerprint(settings.presets[0].members[0]),
    commander, backend, ...bundles].map(hash), [
    "bc4cb5cfc5f5f87872e884115d3b82d65d3cfc549a79ea6b7aa442ca735f9391",
    "4cd4b66b2a112c85b65c18c58a0f34680d79c391289c8d08904991ee39c92202",
    "84001f725ff5edaaa767c424a7b1bb81fcc0df5f6faf8680c08d6185949b4bc7",
    "e79f5e0f58ab66e9eada2b575296eff0a1d610b061a1c450106ae00efba10a67",
    "c2559bce0591fe068d870c166843f5d8a5fd7d6dc4198e60a5099c3badf76d1d",
    "b3e4d08f4e6def82cbfe246e596e96f21e151546566d7e58bca657619bbfa774",
  ]);
});

test("manual worktree lease starts after a slow automatic sibling and replay returns no bearer", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = await fixture(t, { async onSend() { t.mock.timers.tick(301_000); } });
  const tasks = [task("api"), { ...task("native"), isolation: "worktree", branchName: "feature" }];
  const result = await f.plan(tasks);
  assert.deepEqual(result.results?.map(item => item.state), ["queued", "manual"]);
  assert.equal(result.dispatches.length, 1);
  assert.equal(result.dispatches[0].expiresAtMs, Date.now() + 300_000);
  assert.equal(f.state().reservations[1].createdAtMs, Date.now());
  assert.equal((await f.plan(tasks)).dispatches.length, 0);
  assert.equal(f.creates.length, 1);
});

test("parent closure retains an unresolved initial send until queue evidence settles the same job", async t => {
  const f = await fixture(t, { async onSend() {
    await f.runtime.onAgentEnded(f.paseo, f.root);
  } });
  await f.plan([task("api")]);
  const job = f.state().dispatchJobs![0];
  assert.equal(job.phase, "outcome_unknown");
  assert.equal(job.errorCode, "PARENT_CLOSED");
  assert.equal(f.state().reservations[0].status, "bound");
  assert.equal(Object.values(f.state().deliveryState!)[0].inFlightMessageId, job.initialMessageId);
  await f.restart();
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === job.preallocatedAgentId) Object.assign(handle.queue, {
      list: async () => ({ held: false, items: [{ id: job.initialMessageId }] }),
    });
    return handle;
  });
  await f.board({ action: "read" });
  assert.equal(f.state().dispatchJobs![0].phase, "queued");
  assert.equal(f.state().dispatchJobs![0].agentIdempotencyKey, job.agentIdempotencyKey);
  assert.equal(f.sends.length, 1);
});

for (const outcome of ["failed", "canceled"] as const) {
  test("cold " + outcome + " fences recovery before and after loading the root", async t => {
    for (const [preloaded, turnId] of [[true, "interrupted"], [false, "interrupted"], [true, null], [false, null]] as const) {
      const f = await fixture(t);
      await f.plan([task("api")]);
      const target = f.agent("api");
      await f.runtime.onAgentTurnBefore(f.paseo, target, "interrupted");
      await f.post("api", "later");
      await f.restart();
      if (preloaded) {
        const loaded = await f.store.ensureLoaded(serverId, f.root.id);
        assert.equal(loaded?.reconciled, false);
      }
      f.sends.length = 0;
      await f.runtime.onAgentTurnAfter(f.paseo, target, turnId, outcome);
      await f.board({ action: "read" });
      const stopped = Object.values(f.state().deliveryState!).find(cursor =>
        cursor.lastOutcomeTurnId === turnId && cursor.pausedReason);
      assert.equal(stopped?.pausedReason, outcome === "failed" ? "turn_failed" : "user_canceled");
      assert.ok(!f.sends.some(send => send.id === target.id));
    }
  });
}

test("only a matched new user turn clears a persisted pause for the same binding", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  const paused = () => Object.values(f.state().deliveryState!).some(item => item.pausedReason === "user_canceled");
  await f.runtime.onAgentTurnBefore(f.paseo, target, "stop");
  await f.runtime.onAgentTurnAfter(f.paseo, target, "stop", "canceled");
  assert.ok(paused());
  for (const [turnId, recorded, type] of [
    ["peer", "peer", "tool_call"], ["late", "old", "user_message"],
    ["stop", "stop", "user_message"], ["new", "new", "user_message"],
  ]) {
    f.timeline.set(target.id, [{ turnId: recorded, item: { type } }]);
    await f.runtime.onAgentTurnBefore(f.paseo, target, turnId);
    assert.ok(paused());
    await f.runtime.onAgentTurnAfter(f.paseo, target, turnId, "completed");
    assert.equal(paused(), turnId !== "new");
  }
});

test("late null turn IDs cannot dismiss a newer turn or pause its recipient", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  await f.runtime.onAgentTurnBefore(f.paseo, target, null);
  await f.runtime.onAgentTurnBefore(f.paseo, target, null);
  await f.post("api", "private");
  await f.runtime.onAgentTurnAfter(f.paseo, target, null, "canceled");
  assert.equal(f.sends.length, 1);
  assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.pausedReason));
  await f.runtime.onAgentTurnBefore(f.paseo, target, "known");
  await f.runtime.onAgentTurnAfter(f.paseo, target, null, "completed");
  assert.equal(f.sends.length, 1);
  await f.runtime.onAgentTurnAfter(f.paseo, target, "known", "completed");
  assert.equal(f.sends.length, 2);
});

test("read and events acknowledge the returned contiguous prefix, including across skipped pages", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  await f.runtime.onAgentTurnBefore(f.paseo, target, "busy");
  await f.board({ action: "read" }, target);
  await f.post("api", "first");
  await f.post("api", "second");
  await f.post("api", "third");
  const [first, second, third] = f.state().pendingNotifications!;
  assert.ok(!first.needsResync);
  const cursor = () => f.state().deliveryState![first.deliveryKey].lastReadSeq;
  for (const page of [
    { action: "read", limit: 1 }, { action: "events", limit: 1 },
    { action: "events", afterSeq: second.throughSeq, limit: 1 },
  ]) {
    await f.board(page, target);
    assert.ok(cursor() < first.fromSeq);
    assert.equal(f.state().pendingNotifications!.length, 3);
  }
  await f.board({ action: "events", afterSeq: first.fromSeq - 1, limit: 1 }, target);
  assert.equal(cursor(), first.throughSeq);
  assert.deepEqual(f.state().pendingNotifications, [second, third]);
  await f.board({ action: "read" }, target);
  assert.equal(f.state().pendingNotifications!.length, 0);
});

test("turn failure and task failure consume one persisted parent escalation per attempt", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const member = f.agent("api");
  await f.runtime.onAgentTurnBefore(f.paseo, f.root, "busy");
  await f.board({ operationId: "take", action: "claim", taskId: "api", expectedVersion: 1 }, member);
  await f.board({ operationId: "start", action: "update", taskId: "api", status: "in_progress", expectedVersion: 2 }, member);
  await f.runtime.onAgentTurnBefore(f.paseo, member, "fail");
  await f.runtime.onAgentTurnAfter(f.paseo, member, "fail", "failed");
  const consumed = f.state().failureKeys;
  assert.equal(consumed?.length, 1);
  await f.restart();
  await f.runtime.onAgentTurnBefore(f.paseo, f.root, "busy");
  await f.board({ operationId: "failure", action: "update", taskId: "api", status: "failed",
    blocker: "needs attention", expectedVersion: 3 }, member);
  assert.deepEqual(f.state().failureKeys, consumed);
  assert.deepEqual(f.state().parentAlerts?.map(item => item.kind), ["turn_failed"]);
  assert.equal(f.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === "blocker") ?? false, false);
});

test("dashboard, changes and board preserve user-authored paths and diagnostics", async t => {
  const f = await fixture(t);
  const { runId, generation } = await f.plan([task("api")]);
  for (const [i, body] of ["/Users/local/private", "providerOptions: debug", "rawError: detail"].entries()) {
    await f.board({ action: "post", operationId: "draft-" + i, messageKind: "finding",
      expectedVersion: f.state().board.revision, body });
  }
  const snapshot = await f.runtime.getWorkspaceBoardSnapshot(f.paseo, f.root.id);
  const changes = await f.runtime.changes(f.paseo, { runId, generation, rootCommanderId: f.root.id, workspaceId: "main", afterSeq: 0 });
  const board = await f.board({ action: "read" });
  assert.ok("messages" in board);
  for (const view of [snapshot?.summary.recentMessages, changes?.recentMessages, board.messages]) {
    assert.deepEqual(view?.map(message => message.body), ["/Users/local/private", "providerOptions: debug", "rawError: detail"]);
  }
  assert.ok(board.messages.every(message => !("summary" in message)));
});

test("caller downgrade after create.before stops the initial open before registration", async t => {
  const f = await fixture(t, { revokeBeforeOpen: true });
  await f.plan([task("api")]);
  assert.deepEqual(f.opens, [false]);
  assert.equal(f.rows.size, 1);
  assert.equal(f.sends.length, 0);
});

test("inherit from a subdirectory pins the SDK workspace root in both hooks and send", async t => {
  const f = await fixture(t);
  f.root.cwd = join(f.main, "subdir");
  await mkdir(f.root.cwd);
  const result = await f.plan([task("api")]);
  assert.equal(result.results?.[0].state, "queued", JSON.stringify(result.results));
  assert.equal(f.agent("api").cwd, f.main);
  assert.equal(f.sends.length, 1);
});

test("inherit without an SDK workspace directory issues only a manual ticket", async t => {
  const f = await fixture(t, { missingDirectory: true });
  const result = await f.plan([task("api")]);
  assert.equal(result.results?.[0].state, "manual");
  assert.ok(result.dispatches[0].createAgentParams.labels.ptm_swarm);
  assert.equal(f.creates.length, 0);
});

test("manual delivery returns while post-issue Watchdog I/O is still pending", async t => {
  const f = await fixture(t);
  const original = SwarmWatchdogScheduler.prototype.notifyRootActivity;
  let release!: () => void;
  let delayed = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(SwarmWatchdogScheduler.prototype, "notifyRootActivity", function (this: SwarmWatchdogScheduler, key: string) {
    if (f.state()?.reservations.some(ticket => ticket.ticketDigest)) {
      delayed = true;
      return gate;
    }
    return original.call(this, key);
  });
  const pending = f.plan([task("api"), { ...task("native"), isolation: "worktree", branchName: "feature" }]);
  try {
    await until(() => delayed);
    const result = await Promise.race([pending, delay(3000).then(() => null)]);
    assert.ok(result?.dispatches[0].createAgentParams.labels.ptm_swarm);
  } finally {
    release();
    await pending;
  }
});

test("two anonymous turns consume two completions and a late cancel cannot stop a running successor", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  const before = () => f.runtime.onAgentTurnBefore(f.paseo, target, null);
  const after = (outcome: "completed" | "canceled") => f.runtime.onAgentTurnAfter(f.paseo, target, null, outcome);
  await before();
  await before();
  await f.post("api", "two-anonymous-turns");
  await after("completed");
  assert.equal(f.sends.length, 1);
  await after("completed");
  assert.equal(f.sends.length, 2);
  target.status = "running";
  await before();
  await after("canceled");
  assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.pausedReason));
  target.status = "idle";
  await after("completed");
  assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.pausedReason));
});

test("anonymous busy uncertainty gets a Watchdog check even without another after", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  await f.runtime.onAgentTurnBefore(f.paseo, target, null);
  await f.runtime.onAgentTurnBefore(f.paseo, target, null);
  await f.post("api", "recover-busy");
  target.status = "running";
  t.mock.timers.tick(8_000);
  await f.runtime.flush();
  assert.equal(f.sends.length, 1);
  target.status = "idle";
  t.mock.timers.tick(8_000);
  await f.runtime.flush();
  assert.equal(f.sends.length, 2);
});

test("Stall rechecks stale running and pending rows after QA release and ignores a foreign turn", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  const cached = { ...target, status: "running", nextTurnPending: true };
  f.rows.set(target.id, cached);
  await f.board({ action: "read" });
  await f.runtime.onAgentTurnBefore(f.paseo, { id: "foreign" }, "unrelated");
  f.desktop.add(target.id);
  let probes = 0;
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    const refresh = handle.refresh.bind(handle);
    if (id === target.id) Object.assign(handle, { refresh: async () => { probes++; return refresh(); } });
    return handle;
  });
  t.mock.timers.tick(180_000);
  await f.runtime.flush();
  f.desktop.clear();
  f.rows.set(target.id, target);
  await f.runtime.onDesktopReleased(target.id);
  await f.runtime.flush();
  assert.ok(probes > 0);
  assert.equal(f.state().stallState?.reminderCount, 1);
  assert.ok(f.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === "stall"));
});

test("peer wake revoked during a Stall queue read preserves the reminder budget", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("work")]);
  const worker = f.agent("work");
  await f.board({ action: "claim", taskId: "work", operationId: "take", expectedVersion: 1 }, worker);
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let inspected = false;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === worker.id) Object.assign(handle.queue, { list: async () => {
      inspected = true;
      f.settings.swarmMode.peerWake = false;
      return { held: false, items: [] };
    } });
    return handle;
  });
  t.mock.timers.tick(180_000);
  await f.runtime.flush();
  assert.ok(inspected);
  assert.equal(f.state().stallState?.reminderCount ?? 0, 0);
  assert.ok(!f.state().journal!.events.some(event => event.wakeReason === "stall"));
  assert.ok(!f.state().pendingNotifications?.some(item => !item.needsResync && item.wakeReason === "stall"));
});

test("Stall waits for an errored member's held, nonempty or unavailable queue", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("error"), task("work")]);
  const failed = f.agent("error");
  await f.board({ action: "claim", taskId: "work", operationId: "take", expectedVersion: 1 }, f.agent("work"));
  failed.status = "error";
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let mode = "held";
  const checked = new Set<string>();
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === failed.id) Object.assign(handle.queue, { list: async () => {
      checked.add(mode);
      if (mode === "offline") throw new Error("offline");
      return { held: mode === "held", items: mode === "queued" ? [{ id: "waiting" }] : [] };
    } });
    return handle;
  });
  for (mode of ["held", "queued", "offline", "clear"]) {
    t.mock.timers.tick(mode === "held" ? 180_000 : 30_000);
    await f.runtime.flush();
    assert.ok(checked.has(mode), mode);
    assert.equal(f.state().stallState?.reminderCount ?? 0, mode === "clear" ? 1 : 0, mode);
  }
  assert.equal(f.state().journal!.events.find(event => event.wakeReason === "stall")?.targetAgentId, f.agent("work").id);
});

async function anonymousSuccessor(t: TestContext, failRefresh: boolean) {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const worker = { ...f.agent("api"), openSeq: 7 };
  await f.runtime.onAgentTurnBefore(f.paseo, worker, null);
  const bell = f.runtime["bells"].get(serverId)!;
  const recheck = () => bell.recheckBusy(f.root.id, bell.busyDeadline(f.root.id)!);
  await recheck();
  assert.equal(f.runtime["evictedAnonymousTurns"].get(worker.id), 1);
  await f.runtime.onAgentTurnBefore(f.paseo, worker, null);
  if (failRefresh) {
    let failed = false;
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === worker.id && !failed) Object.assign(handle, { refresh: async () => {
        failed = true;
        throw new Error("offline");
      } });
      return handle;
    });
  }
  const assertActive = () => {
    assert.ok(bell.getActiveTurnAgentIds().has(worker.id));
    assert.equal(bell.isStopped(worker.id), false);
    assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.pausedReason));
    assert.deepEqual(f.state().parentAlerts ?? [], []);
  };
  return { f, worker, bell, recheck, assertActive };
}

for (const outcome of ["canceled", "failed", "completed"] as const) {
  for (const failRefresh of [true, false]) {
    test("an evicted predecessor cannot mask anonymous " + outcome + ", refresh failed=" + failRefresh, async t => {
      const { f, worker, assertActive } = await anonymousSuccessor(t, failRefresh);
      if (outcome === "completed") f.timeline.set(worker.id, [{
        turnId: "anonymous", timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "request failed (code 503)" },
      }]);
      await f.runtime.onAgentTurnAfter(f.paseo, worker, null, outcome);
      const reason = outcome === "canceled" ? "user_canceled" : "turn_failed";
      const expected = outcome === "completed" ? "turn_error_output" : outcome === "canceled" ? "turn_canceled" : "turn_failed";
      const assertSettled = () => {
        assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === reason));
        assert.deepEqual(f.state().parentAlerts?.map(a => a.kind), [expected]);
      };
      if (failRefresh) {
        assertActive();
        assert.equal(f.runtime["turns"].get(worker.id)?.pendingOutcome?.outcome, outcome === "canceled" ? "canceled" : "failed");
        // Only the first callback can see the error output. The second is a clean completion.
        f.timeline.delete(worker.id);
      } else assertSettled();
      await f.runtime.onAgentTurnAfter(f.paseo, worker, null, "completed");
      assertSettled();
      assert.equal(f.state().parentAlerts?.length, 1);
    });
  }
}

for (const status of ["idle", "running"] as const) {
  test("Watchdog resolves a deferred anonymous cancellation without another after, host " + status, async t => {
    const { f, worker, bell, recheck, assertActive } = await anonymousSuccessor(t, true);
    await f.runtime.onAgentTurnAfter(f.paseo, worker, null, "canceled");
    assertActive();
    const pending = () => f.runtime["turns"].get(worker.id)?.pendingOutcome;
    assert.equal(pending()?.outcome, "canceled");
    f.agent("api").status = status;
    await recheck();
    assert.equal(pending(), undefined);
    if (status === "running") {
      assertActive();
      f.agent("api").status = "idle";
      await recheck();
      assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.pausedReason));
      assert.deepEqual(f.state().parentAlerts ?? [], []);
    } else {
      assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === "user_canceled"));
      assert.deepEqual(f.state().parentAlerts?.map(a => a.kind), ["turn_canceled"]);
    }
    assert.equal(bell.getActiveTurnAgentIds().has(worker.id), false);
  });
}

test("an idle anonymous successor retains its cancellation after Watchdog retirement", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = { ...f.agent("api"), openSeq: 7 };
  await f.runtime.onAgentTurnBefore(f.paseo, target, null);
  await f.post("api", "first-request");
  t.mock.timers.tick(8_000);
  await f.runtime.flush();
  assert.equal(f.sends.length, 2);
  await f.runtime.onAgentTurnBefore(f.paseo, target, null);
  await f.runtime.onAgentTurnAfter(f.paseo, target, null, "canceled");
  const paused = () => Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === "user_canceled");
  assert.equal(paused(), true);
  await f.runtime.onAgentTurnBefore(f.paseo, target, "identified");
  await f.runtime.onAgentTurnAfter(f.paseo, target, "identified", "canceled");
  assert.equal(paused(), true);
});

async function compactAlerts(f: Fixture) {
  const state = f.state();
  const pendingNotifications = [...state.pendingNotifications!];
  const intent = pendingNotifications[0];
  assert.ok(intent && !intent.needsResync);
  const notes = ["x"];
  const patch = { ...swarmPrivateFields(state), pendingNotifications,
    handoffs: [{ taskId: intent.taskId!, attempt: 1, decisions: notes }] };
  const bytes = () => Buffer.byteLength(JSON.stringify(patch));
  const extra = Math.floor((524289 - bytes()) / (Buffer.byteLength(JSON.stringify(intent)) + 1));
  pendingNotifications.push(...Array.from({ length: extra }, () => intent));
  notes[0] += "x".repeat(524289 - bytes());
  assert.equal(bytes(), 524289);
  return success(await f.store.saveState(state, patch)).state;
}

for (const status of ["blocked", "failed"] as const) {
  test("board " + status + " parent alert survives actual 524289-byte compaction", async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const actor = f.agent("api");
    await f.runtime.onAgentTurnBefore(f.paseo, f.root, "busy");
    await f.board({ operationId: "take", action: "claim", taskId: "api", expectedVersion: 1 }, actor);
    await f.board({ operationId: "start", action: "update", taskId: "api", status: "in_progress", expectedVersion: 2 }, actor);
    await f.board({ operationId: "alert", action: "update", taskId: "api", status,
      blocker: "needs attention", expectedVersion: 3 }, actor);
    const summary = status === "blocked" ? "TASK_BLOCKED" : "TASK_FAILED";
    const state = f.state();
    const alert = state.journal!.events.find(event => event.summary === summary)!;
    assert.partialDeepStrictEqual(alert, { kind: "peer_wake", deliveryStatus: "deferred",
      targetAgentId: f.root.id, actorAgentId: actor.id, taskId: "api", attempt: 1 });
    const intent = state.pendingNotifications!.find(item => item.fromSeq === alert.seq)!;
    assert.ok(intent && !intent.needsResync);
    const compacted = await compactAlerts(f);
    assert.deepEqual(compacted.pendingNotifications, [{ fromSeq: alert.seq, throughSeq: alert.seq, needsResync: true }]);
    const indexed = { kind: summary, eventSeq: alert.seq, revision: alert.revision, senderAgentId: actor.id, peerWakeRequired: false,
      recipientAgentId: f.root.id, deliveryKey: intent.deliveryKey, taskId: "api", attempt: 1 };
    assert.deepEqual(compacted.criticalAlerts, [indexed]);
    await floodBoard(f, 513);
    assert.ok(f.state().journal!.evictedThroughSeq >= alert.seq);
    assert.deepEqual(f.state().criticalAlerts, [indexed]);
    await f.runtime.onAgentTurnAfter(f.paseo, f.root, "busy", "completed");
    const messages = f.sends.filter(send => send.id === f.root.id);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].options.sourceAgentId, actor.id);
    assert.match(messages[0].text, status === "failed" ? /任务失败了/ : /任务受阻/);
    assert.match(messages[0].text, /api /);
    assert.deepEqual(f.state().pendingNotifications, []);
    assert.deepEqual(f.state().criticalAlerts, []);
  });
}

async function disableSwarm(f: Fixture) {
  const previous = { ...f.settings };
  f.settings.swarmMode = buildSwarmModeTogglePatch(previous.swarmMode, false);
  await f.runtime.onSettingsChanged(f.settings, previous);
  assert.equal(f.state().board.status, "draining");
}

for (const status of ["done", "blocked", "failed"] as const) {
  test("draining delivers a Helper's " + status + " report to the Lead once", async t => {
    const f = await fixture(t);
    const { lead, helper } = await planHelper(f);
    await f.board({ action: "claim", taskId: "helper", operationId: "claim", expectedVersion: 1 }, helper);
    await f.board({ action: "update", taskId: "helper", operationId: "work", status: "in_progress", expectedVersion: 2 }, helper);
    await disableSwarm(f);
    f.sends.length = 0;
    const input = { action: "update", taskId: "helper", operationId: "report", expectedVersion: 3,
      status, ...(status === "blocked" ? { blocker: "waiting for review" } : { evidence: "checked" }) };
    await f.board(input, helper);
    await until(() => f.sends.length > 0 && !f.state().pendingNotifications?.length);
    await f.board(input, helper);
    await f.runtime.flush();
    assert.deepEqual(f.sends.map(send => [send.id, send.options.sourceAgentId]), [[lead.id, helper.id]]);
    assert.deepEqual(f.withdrawals, []);
    assert.ok(!f.state().criticalAlerts?.length);
    assert.ok(f.state().parentAlerts?.every(alert => alert.status === "settled") ?? true);
  });
}

for (const outcome of ["failed", "canceled", "closed"] as const) {
  test("draining reports a member that stopped during an active turn, " + outcome, async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    await f.runtime.onAgentTurnBefore(f.paseo, child, "busy");
    await disableSwarm(f);
    f.sends.length = 0;
    if (outcome === "closed") {
      f.rows.delete(child.id);
      await f.runtime.onAgentEnded(f.paseo, child);
    } else {
      await f.runtime.onAgentTurnAfter(f.paseo, child, "busy", outcome);
    }
    await until(() => f.state().parentAlerts?.[0]?.status === "settled");
    assert.deepEqual(f.sends.map(send => [send.id, send.options.sourceAgentId]), [[f.root.id, child.id]]);
    assert.equal(f.state().parentAlerts![0].kind, outcome === "closed" ? "agent_exited_unsubmitted" : "turn_" + outcome);
  });
}

for (const reload of [false, true]) {
  test("an undelivered blocker survives draining and a busy parent, reload=" + reload, async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const child = f.agent("api");
    await f.board({ action: "claim", taskId: "api", operationId: "claim", expectedVersion: 1 }, child);
    await f.board({ action: "update", taskId: "api", operationId: "start", status: "in_progress", expectedVersion: 2 }, child);
    Object.assign(f.root, { status: "running" });
    await f.board({ action: "update", taskId: "api", operationId: "report", status: "blocked",
      blocker: "review", expectedVersion: 3 }, child);
    const alert = f.state().parentAlerts![0];
    await disableSwarm(f);
    assert.equal(f.state().parentAlerts![0].digest, alert.digest);
    assert.equal(f.state().criticalAlerts?.length, 1);
    assert.equal(f.state().pendingNotifications?.length, 1);
    f.sends.length = 0;
    if (reload) await f.restart();
    Object.assign(f.root, { status: "idle" });
    if (reload) f.runtime.observePaseo(f.paseo);
    else await f.runtime.onAgentOpened(f.paseo, f.root);
    await until(() => f.state()?.parentAlerts?.[0]?.status === "settled");
    await f.runtime.onAgentOpened(f.paseo, f.root);
    assert.deepEqual(f.sends.map(send => [send.id, send.options.sourceAgentId]), [[f.root.id, child.id]]);
    assert.deepEqual(f.state().pendingNotifications, []);
    assert.deepEqual(f.state().criticalAlerts, []);
  });
}

function queueEvidence(f: Fixture, t: TestContext, target: string, id: string) {
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  t.mock.method(f.paseo.agents, "ref", (agentId: string) => {
    const handle = ref(agentId);
    if (agentId === target) Object.assign(handle.queue, {
      list: async () => {
        if (f.store.isRootLockHeld()) f.failures.push("queue under lock");
        return { held: false, items: [{ id }] };
      },
    });
    return handle;
  });
}

for (const mode of ["confirmed", "unknown"] as const) {
  test("v0.21.1 draining resolves a cold parent alert on first completion, receipt " + mode, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = await fixture(t, { refuseTaskId: "api", async onSend() { throw new Error("private-marker"); } });
    await f.plan([task("api")]);
    await until(() => f.state().parentAlerts?.[0]?.status === "outcome_unknown");
    const id = f.state().parentAlerts![0].messageId;
    await disableSwarm(f);
    const expectedVersion = f.state().board.revision;
    const retryAt = f.state().parentAlerts![0].nextRetryAtMs!;
    await f.restart();
    t.mock.timers.tick(retryAt - Date.now());
    if (mode === "confirmed") queueEvidence(f, t, f.root.id, id);
    await f.board({ action: "complete_run", operationId: "close", expectedVersion });
    assert.equal(f.state().board.status, "completed");
    const alert = f.state().parentAlerts![0];
    assert.equal(alert.status, mode === "confirmed" ? "settled" : "suppressed");
    if (mode === "unknown") assert.equal(alert.lastErrorCode, "DELIVERY_UNKNOWN");
    assert.deepEqual(f.sends.map(send => send.options.messageId), [id]);
  });

  test("draining after parent close settles a cold initial send without dispatch: " + mode, async t => {
    const f = await fixture(t, { async onSend() {
      await f.runtime.onAgentEnded(f.paseo, f.root);
    } });
    await f.plan([task("api")]);
    const job = f.state().dispatchJobs![0];
    assert.equal(job.errorCode, "PARENT_CLOSED");
    // Restart directly after the durable transition, before the settings hook can probe.
    f.settings.swarmMode = buildSwarmModeTogglePatch(f.settings.swarmMode, false);
    success(await f.store.markDraining(serverId, f.root.id));
    const expectedVersion = f.state().board.revision;
    await f.restart();
    if (mode === "confirmed") queueEvidence(f, t, job.preallocatedAgentId, job.initialMessageId);
    await f.board({ action: "read" });
    assert.equal(f.state().dispatchJobs![0].phase, mode === "confirmed" ? "queued" : "failed");
    if (mode === "unknown") assert.equal(f.state().dispatchJobs![0].errorCode, "DELIVERY_UNKNOWN");
    assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.inFlightMessageId));
    await f.board({ action: "complete_run", operationId: "close", expectedVersion });
    assert.equal(f.state().board.status, "completed");
    assert.deepEqual([f.creates.length, f.sends.length], [1, 1]);
  });
}

for (const mode of ["returned", "refused", "queued", "unknown"] as const) {
  test("draining settles the final Root notification without any replay: " + mode, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    const f = await fixture(t, { async onSend() {
      if (f.sends.length === 1) return;
      await blocked;
      if (mode === "refused") throw Object.assign(new Error("refused"), { code: "NOT_ACCEPTED" });
      if (mode !== "returned") throw new Error("TIMEOUT");
    } });
    await f.plan([task("api")]);
    await finish(f, "api");
    await until(() => f.sends.length === 2);
    assert.equal(f.sends[1].id, "root");
    const id = f.sends[1].options.messageId;
    const frozen = () => Object.values(f.state().deliveryState!).some(cursor => cursor.inFlightMessageId === id);
    assert.ok(frozen());
    if (mode === "returned" || mode === "refused") {
      await disableSwarm(f);
      await f.board({ action: "read" });
      assert.ok(frozen());
      release();
      await until(() => !frozen());
    } else {
      release();
      await until(() => f.state().journal!.events.some(event => event.summary === "DELIVERY_UNKNOWN"));
      await disableSwarm(f);
      if (mode === "queued") queueEvidence(f, t, "root", id);
      const retryAt = Object.values(f.state().deliveryState!).find(cursor => cursor.inFlightMessageId === id)!.nextRetryAtMs!;
      await f.restart();
      t.mock.timers.tick(retryAt - Date.now());
      await f.store.ensureLoaded(serverId, "root");
    }
    await f.board({ action: "complete_run", operationId: "close", expectedVersion: f.state().board.revision });
    const wake = f.state().journal!.events.findLast(event => event.kind === "peer_wake");
    const summary = mode === "refused" ? "NOT_ENQUEUED" : mode === "unknown" ? "DELIVERY_UNKNOWN" : "ACCEPTED";
    assert.equal(wake?.summary, summary);
    assert.equal(frozen(), false);
    assert.equal(f.state().board.status, "completed");
    assert.deepEqual([f.creates.length, f.sends.length], [1, 2]);
  });
}

test("an accepted SDK initial send survives parent closure and draining while send is pending", async t => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  const f = await fixture(t, { onSend: () => blocked });
  const plan = f.plan([task("api")]);
  await until(() => f.sends.length === 1);
  await f.runtime.onAgentEnded(f.paseo, f.root);
  await disableSwarm(f);
  await f.board({ action: "read" });
  assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.inFlightMessageId === f.sends[0].options.messageId));
  release();
  await plan;
  assert.equal(f.state().dispatchJobs![0].phase, "queued");
  assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.inFlightMessageId));
  await f.board({ action: "complete_run", operationId: "close", expectedVersion: f.state().board.revision });
  assert.equal(f.state().board.status, "completed");
  assert.deepEqual([f.creates.length, f.sends.length], [1, 1]);
});

test("runtime plan uses the generation floor after a 24-hour sweep", async t => {
  const f = await fixture(t);
  for (const generation of [1, 2]) {
    const planned = await f.plan([task("api")], { autoDispatch: false, operationId: "plan-" + generation });
    assert.equal(planned.generation, generation);
    await f.board({ action: "complete_run", operationId: "close-" + generation, expectedVersion: f.state().board.revision });
  }
  const swept = await f.store.pruneExpiredSnapshots(f.state().updatedAtMs + 86_400_001);
  assert.equal(swept, 1);
  await f.restart();
  const current = await f.plan([task("next")]);
  assert.equal(current.generation, 3);
  assert.equal(f.state().dispatchJobs![0].generation, 3);
  assert.equal(f.state().reservations[0].generation, 3);
  assert.equal(f.sends.length, 1);
});

test("QUEUE_FULL before Worker exit survives cold draining and only the exit alert is delivered", async t => {
  const f = await fixture(t, { async onSend() {
    if (f.sends.length === 1) throw Object.assign(new Error("full"), { code: "QUEUE_FULL" });
  } });
  const result = await f.plan([task("api")]);
  assert.equal(result.results?.[0].errorCode, "SEND_REJECTED");
  const worker = f.agent("api");
  await f.runtime.onAgentEnded(f.paseo, worker);
  f.rows.delete(worker.id);
  assert.partialDeepStrictEqual(f.state().dispatchJobs![0], {
    phase: "outcome_unknown", errorCode: "PARENT_CLOSED", initialSendRefused: true,
  });
  assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.inFlightMessageId));
  await disableSwarm(f);
  const expectedVersion = f.state().board.revision;
  await f.restart();
  f.runtime.observePaseo(f.paseo);
  await until(() => f.state()?.parentAlerts?.some(alert => alert.status === "settled") === true);
  await f.board({ action: "complete_run", operationId: "finish", expectedVersion });
  assert.equal(f.state().board.status, "completed");
  assert.equal(f.state().dispatchJobs![0].phase, "failed");
  assert.deepEqual(f.state().reservations, []);
  assert.equal(f.creates.length, 1);
  assert.deepEqual(f.sends.map(send => send.id), [worker.id, f.root.id]);
  assert.equal(f.state().parentAlerts![0].kind, "agent_exited_unsubmitted");
});

test("draining accepts a matching Root queue receipt before the first complete_run while send is pending", async t => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  const f = await fixture(t, { async onSend() {
    if (f.sends.length === 2) await pending;
  } });
  await f.plan([task("api")]);
  await finish(f, "api");
  await until(() => f.sends.length === 2);
  const { id, options } = f.sends[1];
  assert.equal(id, f.root.id);
  await disableSwarm(f);
  queueEvidence(f, t, id, options.messageId);
  await f.board({ action: "complete_run", operationId: "close", expectedVersion: f.state().board.revision });
  assert.equal(f.state().board.status, "completed");
  const receipts = () => f.state().journal!.events.filter(e => e.kind === "peer_wake" && e.summary === "ACCEPTED");
  assert.equal(receipts().length, 1);
  assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.inFlightMessageId));
  release();
  await f.runtime.flush();
  assert.equal(receipts().length, 1);
  assert.deepEqual([f.creates.length, f.sends.length], [1, 2]);
});

for (const reopen of [true, false]) {
  test("Watchdog retirement preserves an idle successor's cancellation, reopened session = " + reopen, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t);
    await f.plan([task("api")]);
    const session = { ...f.root, openSeq: 7 };
    const pauses = () => Object.values(f.state().deliveryState ?? {}).filter(c => c.pausedReason === "user_canceled");
    await f.runtime.onAgentTurnBefore(f.paseo, session, null);
    t.mock.timers.tick(8_000);
    await f.runtime.flush();
    if (reopen) {
      session.openSeq = 8;
    } else {
      await f.runtime.onAgentTurnAfter(f.paseo, f.root, null, "completed");
      await f.runtime.onAgentTurnBefore(f.paseo, session, "named");
      await f.runtime.onAgentTurnAfter(f.paseo, f.root, "named", "completed");
    }
    await f.runtime.onAgentTurnBefore(f.paseo, session, null);
    await f.runtime.onAgentTurnAfter(f.paseo, f.root, null, "canceled");
    assert.equal(pauses().length, 1);
    if (reopen) {
      await f.runtime.onAgentTurnAfter(f.paseo, f.root, null, "completed");
      assert.equal(pauses().length, 1);
    }
  });
}

for (const worker of [true, false]) {
  test("Watchdog skips a Lead without completed Helpers, working Worker present = " + worker, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t);
    await f.plan([{ ...task("lead"), allowLeadSpawn: true }, ...(worker ? [task("work")] : [])]);
    const taskId = worker ? "work" : "lead";
    const member = f.agent(taskId);
    assert.ok(f.agent("lead"));
    await f.board({ action: "claim", taskId, operationId: "take", expectedVersion: 1 }, member);
    await f.board({ action: "update", status: "in_progress", taskId, operationId: "start", expectedVersion: 2 }, member);
    assert.equal(f.state().board.tasks[0].status, worker ? "pending" : "in_progress");
    t.mock.timers.tick(180_000);
    await f.runtime.flush();
    const reminders = f.state().journal!.events.filter(event => event.wakeReason === "stall");
    assert.deepEqual(reminders.map(e => [e.targetAgentId, e.summary]), worker
      ? [[member.id, "continue_work"]] : [[undefined, "NO_SAFE_ACTOR"]]);
    assert.equal(f.state().stallState!.reminderCount, worker ? 1 : 0);
    assert.equal(f.state().pendingNotifications?.length ?? 0, worker ? 1 : 0);
  });
}

// Use the real Board reducer for each message. Publish groups smaller than
// the board ring so the store derives every message_posted event in order.
async function floodBoard(f: Fixture, count: number, senderTaskId?: string) {
  const sender = senderTaskId ? f.agent(senderTaskId) : f.root;
  const { serverId, runId, generation, rootCommanderId } = f.state().board;
  const actor = { serverId, runId, generation, rootCommanderId, agentId: sender.id,
    roleId: senderTaskId ? "backend" : "commander", bound: true };
  for (let offset = 0; offset < count; offset += 128) {
    const state = f.state();
    const pendingNotifications = [...state.pendingNotifications ?? []];
    let board = state.board;
    for (let i = offset; i < Math.min(count, offset + 128); i++) {
      const body = "progress-" + i;
      const toAgentIds = senderTaskId ? [f.root.id] : [];
      const post = success(postSwarmMessage(board, { actor, operationId: "post-" + i, nowMs: Date.now(),
        taskId: senderTaskId, summary: body, body, kind: senderTaskId ? "mention" : "finding", toAgentIds }));
      board = post.board;
      if (senderTaskId) {
        const seq = state.journal!.seq + i - offset + 1;
        pendingNotifications.push({ fromSeq: seq, throughSeq: seq, deliveryKey: state.criticalAlerts![0].deliveryKey,
          wakeReason: "mention", actorAgentId: actor.agentId, taskId: senderTaskId, attempt: 1 });
      }
    }
    const saved = success(await f.store.saveState(state, { board, pendingNotifications }));
    assert.equal(saved.state.journal!.seq, state.journal!.seq + Math.min(128, count - offset));
  }
}

for (const status of ["blocked", "failed"] as const) {
  test("2400 ordinary directed posts compact and roll past an unacknowledged " + status + " alert", async t => {
    const f = await fixture(t);
    const reporter = "reporting-worker-with-a-long-task-name";
    await f.plan([task("api"), task(reporter)]);
    await f.runtime.onAgentTurnBefore(f.paseo, f.root, "busy");
    const actor = f.agent("api");
    for (const taskId of ["api", reporter]) {
      await f.board({ action: "claim", taskId, operationId: "claim-" + taskId, expectedVersion: 1 }, f.agent(taskId));
    }
    await f.board({ action: "update", taskId: "api", status: "in_progress", operationId: "start", expectedVersion: 2 }, actor);
    await f.board({ action: "update", taskId: "api", status, operationId: "alert",
      blocker: "needs attention", expectedVersion: 3 }, actor);
    const [alert] = f.state().criticalAlerts!;
    await floodBoard(f, 2400, reporter);
    assert.ok(f.state().pendingNotifications?.some(item => item.needsResync));
    assert.ok(f.state().journal!.evictedThroughSeq >= alert.eventSeq);
    assert.deepEqual(f.state().criticalAlerts, [alert]);
    await f.restart();
    await f.runtime.onAgentTurnBefore(f.paseo, f.root, "resume");
    await f.runtime.onAgentTurnAfter(f.paseo, f.root, "resume", "completed");
    const messages = f.sends.filter(send => send.id === f.root.id);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].options.sourceAgentId, actor.id);
    assert.match(messages[0].text, status === "failed" ? /api 任务失败了/ : /api 任务受阻/);
    assert.deepEqual(f.state().criticalAlerts, []);
    assert.deepEqual(f.state().pendingNotifications, []);
  });
}

test("a second blocker on the same attempt has a new notification fingerprint", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  const actor = f.agent("api");
  await f.board({ action: "claim", operationId: "take", taskId: "api", expectedVersion: 1 }, actor);
  for (const [index, blocker] of ["API unavailable", "Interface changed"].entries()) {
    const expectedVersion = 2 + 2 * index;
    await f.runtime.onAgentTurnBefore(f.paseo, f.root, "busy-" + index);
    await f.board({ action: "update", operationId: "work-" + index, taskId: "api",
      status: "in_progress", expectedVersion }, actor);
    await f.board({ action: "update", operationId: "block-" + index, taskId: "api",
      status: "blocked", blocker, expectedVersion: expectedVersion + 1 }, actor);
    await f.runtime.onAgentTurnAfter(f.paseo, f.root, "busy-" + index, "completed");
    assert.equal(f.sends.filter(send => send.id === f.root.id).length, index + 1);
    t.mock.timers.tick(8_001);
    await f.runtime.flush();
  }
  const alerts = f.state().journal!.events.filter(e => e.wakeReason === "blocker");
  assert.equal(alerts.some(e => e.summary === "DUPLICATE"), false);
  assert.deepEqual(alerts.filter(e => e.summary === "ACCEPTED").map(e => e.attempt), [1, 1]);
  assert.equal(new Set(f.sends.map(item => item.options.messageId)).size, 3);
});

test("a permanently missing anonymous after cannot consume later cancellations across Watchdog checks", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  const next = { ...f.root, openSeq: 8 };
  const paused = () => Object.values(f.state().deliveryState ?? {}).filter(c => c.pausedReason === "user_canceled");
  await f.runtime.onAgentTurnBefore(f.paseo, { ...f.root, openSeq: 7 }, null);
  for (let turn = 1; turn <= 3; turn++) {
    t.mock.timers.tick(8_000);
    await f.runtime.flush();
    await f.runtime.onAgentTurnBefore(f.paseo, next, null);
    await f.runtime.onAgentTurnAfter(f.paseo, f.root, null, "canceled");
    assert.equal(paused().length, 1, "cancellation " + turn);
    if (turn === 2) {
      f.timeline.set(f.root.id, [{ turnId: "resume", item: { type: "user_message" } }]);
      await f.runtime.onAgentTurnBefore(f.paseo, next, "resume");
      await f.runtime.onAgentTurnAfter(f.paseo, f.root, "resume", "completed");
      assert.equal(paused().length, 0);
    }
  }
});

test("a running anonymous successor takes its own cancellation after one late callback", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  const target = f.agent("api");
  const paused = () => Object.values(f.state().deliveryState ?? {}).filter(c => c.pausedReason === "user_canceled");
  await f.runtime.onAgentTurnBefore(f.paseo, { ...target, openSeq: 7 }, null);
  t.mock.timers.tick(8_000);
  await f.runtime.flush();
  target.status = "running";
  await f.runtime.onAgentTurnBefore(f.paseo, { ...target, openSeq: 8 }, null);
  await f.runtime.onAgentTurnAfter(f.paseo, target, null, "canceled");
  assert.equal(paused().length, 0);
  target.status = "idle";
  await f.runtime.onAgentTurnAfter(f.paseo, target, null, "canceled");
  assert.equal(paused().length, 1);
});

test("Watchdog chooses the working Worker ahead of a bound pending depth-two Helper", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([{ ...task("lead"), allowLeadSpawn: true }, task("work")]);
  const lead = f.agent("lead");
  const worker = f.agent("work");
  for (const taskId of ["lead", "work"]) {
    await f.board({ action: "claim", taskId, operationId: "take-" + taskId, expectedVersion: 1 }, f.agent(taskId));
    await f.board({ action: "update", status: "in_progress", taskId,
      operationId: "start-" + taskId, expectedVersion: 2 }, f.agent(taskId));
  }
  const plan = success(await f.runtime.planDispatch(f.paseo, lead, { operationId: "delegate", tasks: [task("helper")] }));
  assert.equal(plan.results?.[0].state, "queued", JSON.stringify(plan.results));
  const helper = f.agent("helper");
  assert.partialDeepStrictEqual(f.state().reservations.find(ticket => ticket.boundAgentId === helper.id),
    { status: "bound", depth: 2, parentAgentId: lead.id });
  assert.partialDeepStrictEqual(f.state().board.tasks.find(item => item.taskId === "helper"),
    { status: "pending", parentTaskId: "lead", ownerAgentId: null, waitingOn: [] });
  t.mock.timers.tick(180_000);
  await f.runtime.flush();
  const reminders = f.state().journal!.events.filter(event => event.wakeReason === "stall");
  assert.deepEqual(reminders.map(e => [e.targetAgentId, e.summary]), [[worker.id, "continue_work"]]);
  t.mock.timers.tick(500);
  await until(() => f.state().journal!.events.some(e => e.wakeReason === "stall" && e.deliveryStatus === "queued"));
  assert.equal(f.sends.at(-1)?.id, worker.id);
});

test("seven evicted parent alerts survive 524289-byte compaction and cold delivery in bounded batches", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  const tasks = Array.from({ length: 7 }, (_, index) => task("work-" + index));
  await f.plan(tasks);
  await f.runtime.onAgentTurnBefore(f.paseo, f.root, "busy");
  for (const [index, { taskId }] of tasks.entries()) {
    const actor = f.agent(taskId);
    await f.board({ operationId: "take-" + index, action: "claim", taskId, expectedVersion: 1 }, actor);
    await f.board({ operationId: "start-" + index, action: "update", taskId,
      status: "in_progress", expectedVersion: 2 }, actor);
    await f.board({ operationId: "alert-" + index, action: "update", taskId,
      status: index % 2 ? "failed" : "blocked", blocker: "needs attention", expectedVersion: 3 }, actor);
  }
  const alerts = f.state().criticalAlerts!;
  assert.equal(alerts.length, 7);
  const compacted = await compactAlerts(f);
  assert.deepEqual(compacted.pendingNotifications, [{
    fromSeq: alerts[0].eventSeq, throughSeq: alerts[6].eventSeq, needsResync: true,
  }]);
  await floodBoard(f, 513);
  assert.ok(f.state().journal!.evictedThroughSeq >= alerts[6].eventSeq);
  assert.deepEqual(f.state().criticalAlerts, alerts);
  const messages = () => f.sends.filter(send => send.id === f.root.id);
  assert.equal(messages().length, 0);
  await f.restart();
  await f.runtime.onAgentTurnBefore(f.paseo, f.root, "resume");
  await f.runtime.onAgentTurnAfter(f.paseo, f.root, "resume", "completed");
  assert.equal(messages().length, 1);
  const cursor = () => f.state().deliveryState![alerts[0].deliveryKey];
  const expected = alerts.map(alert => alert.taskId + (alert.kind === "TASK_FAILED" ? " 任务失败了" : " 任务受阻"));
  const received = () => messages().flatMap(({ text }) => {
    assert.ok(Buffer.byteLength(text) <= 1200);
    return text.match(/work-\d+ 任务(?:受阻|失败了)/g) ?? [];
  });
  const first = received().length;
  assert.ok(first >= 1 && first <= 6, messages()[0].text);
  assert.deepEqual(received(), expected.slice(0, first));
  assert.equal(cursor().lastNudgedSeq, alerts[first - 1].eventSeq);
  assert.deepEqual(f.state().criticalAlerts, alerts.slice(first));
  t.mock.timers.tick(8_000);
  await until(() => !f.state().criticalAlerts?.length);
  assert.equal(messages().length, 2);
  assert.deepEqual(received(), expected);
  assert.equal(cursor().lastNudgedSeq, alerts[6].eventSeq);
  assert.deepEqual(f.state().criticalAlerts, []);
  assert.deepEqual(f.state().pendingNotifications, []);
});

test("v0.21.1 stale timeline reads cannot pause a successor, a reopened session or a terminal task", async t => {
  for (const change of ["turn", "session", "terminal", "close"]) {
    let session = 1;
    const f = await fixture(t, { getOpenSeq: () => session });
    await f.plan([task("api")]);
    const actor = f.agent("api");
    const turnId = "old";
    await f.board({ action: "claim", taskId: "api", expectedVersion: 1, operationId: "claim" }, actor);
    await f.runtime.onAgentTurnBefore(f.paseo, { ...actor, openSeq: session }, turnId);
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    let started = false;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (actor.id === id && !started) Object.assign(handle.timeline, { refetch: async () => {
        started = true;
        await wait;
        return { agentId: id, projection: "projected", entries: [
          { turnId, timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "request failed (code 503)" } },
        ] };
      } });
      return handle;
    });
    const reading = f.runtime.onAgentTurnAfter(f.paseo, { ...actor, openSeq: session }, turnId, "completed");
    assert.ok(started);
    if (change === "turn") {
      await f.runtime.onAgentTurnBefore(f.paseo, actor, "next");
      await f.runtime.onAgentTurnAfter(f.paseo, actor, "next", "completed");
    } else if (change === "session") session++;
    else if (change === "close") await f.runtime.onAgentEnded(f.paseo, actor);
    else {
      await f.board({ action: "update", taskId: "api", expectedVersion: 2, status: "in_progress", operationId: "start" }, actor);
      await f.board({ action: "update", taskId: "api", expectedVersion: 3, status: "done", operationId: "finish", evidence: "done" }, actor);
    }
    release();
    await reading;
    assert.ok(!f.state().parentAlerts?.some(alert => alert.kind === "turn_error_output"), change);
    assert.ok(!Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === "turn_failed"), change);
  }
});

test("v0.21.1 anonymous completion without a start never consults the timeline", async t => {
  const f = await fixture(t);
  await f.plan([task("api")]);
  const worker = f.agent("api");
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let probes = 0;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    Object.assign(handle.timeline, { refetch: async () => { probes++; throw new Error("unavailable"); } });
    return handle;
  });
  await f.runtime.onAgentTurnAfter(f.paseo, worker, null, "completed");
  assert.equal(probes, 0);
});

for (const anonymous of [false, true]) {
  test(anonymous ? "a late evicted T1 receipt keeps T2 overlapping T3 until verified"
    : "Watchdog cannot lose a named completion during its timeline probe", async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const worker = f.agent("api");
    const turnId = anonymous ? null : "named";
    const before = () => f.runtime.onAgentTurnBefore(f.paseo, worker, turnId);
    await before();
    const bell = f.runtime["bells"].get(serverId)!;
    const recheck = () => bell.recheckBusy(f.root.id, bell.busyDeadline(f.root.id)!);
    if (anonymous) {
      await recheck();
      assert.equal(f.runtime["evictedAnonymousTurns"].get(worker.id), 1);
      await before();
    }
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    let started = false;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === worker.id && !started) {
        const wait = async () => { started = true; await gate; return null; };
        if (anonymous) Object.assign(handle, { refresh: wait });
        else Object.assign(handle.timeline, { refetch: wait });
      }
      return handle;
    });
    const after = f.runtime.onAgentTurnAfter(f.paseo, worker, turnId, "completed");
    assert.ok(started);
    if (anonymous) await before();
    else await recheck();
    release();
    await after;
    if (anonymous) await f.runtime.onAgentTurnAfter(f.paseo, worker, null, "canceled");
    assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.pausedReason));
    assert.deepEqual(f.state().parentAlerts ?? [], []);
    assert.equal(bell.getActiveTurnAgentIds().has(worker.id), anonymous);
    if (anonymous) {
      await f.runtime.onAgentTurnAfter(f.paseo, worker, null, "canceled");
      assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === "user_canceled"));
    }
  });
}

for (const probe of ["timeline", "refresh"]) {
  test("anonymous cancellation survives a predecessor awaiting " + probe, async t => {
    const f = await fixture(t);
    await f.plan([task("api")]);
    const worker = f.agent("api");
    const before = () => f.runtime.onAgentTurnBefore(f.paseo, worker, null);
    const after = (outcome: "completed" | "canceled") => f.runtime.onAgentTurnAfter(f.paseo, worker, null, outcome);
    if (probe === "refresh") {
      await before();
      await after("completed");
    }
    await before();
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    let started = false;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === worker.id && !started) {
        const wait = async () => { started = true; await gate; return null; };
        if (probe === "refresh") Object.assign(handle, { refresh: wait });
        else Object.assign(handle.timeline, { refetch: wait });
      }
      return handle;
    });
    const old = after("completed");
    assert.ok(started);
    await before();
    release();
    await old;
    await after("canceled");
    assert.ok(Object.values(f.state().deliveryState!).some(cursor => cursor.pausedReason === "user_canceled"));
    assert.deepEqual(f.state().parentAlerts?.map(alert => alert.kind), ["turn_canceled"]);
  });
}

for (const status of ["blocked", "failed"] as const) {
  test("v0.21.1 " + status + " outbox survives worker closure with peer wake off and a corrupt unrelated snapshot", async t => {
    const f = await fixture(t);
    f.settings.swarmMode.peerWake = false;
    await f.plan([task("api")]);
    const actor = f.agent("api");
    f.desktop.add(f.root.id);
    await f.board({ operationId: "take", action: "claim", taskId: "api", expectedVersion: 1 }, actor);
    await f.board({ operationId: "start", action: "update", taskId: "api", status: "in_progress", expectedVersion: 2 }, actor);
    await f.board({ operationId: "alert", action: "update", taskId: "api", status, blocker: "private-marker", expectedVersion: 3 }, actor);
    const record = f.state().parentAlerts![0];
    assert.equal(record.kind, status === "failed" ? "task_failed" : "task_stalled");
    const intent = f.state().pendingNotifications!.find(item => item.fromSeq === record.progressEpoch);
    assert.ok(intent && !intent.needsResync && intent.peerWakeRequired === false);
    assert.equal(f.state().criticalAlerts![0].peerWakeRequired, false);
    f.rows.delete(actor.id);
    await f.runtime.onAgentEnded(f.paseo, actor);
    assert.equal(f.state().criticalAlerts?.[0]?.recipientAgentId, f.root.id);
    await f.restart();
    await writeFile(join(f.directory, "state", "0".repeat(32) + ".json"), "{");
    f.desktop.clear();
    f.runtime.observePaseo(f.paseo);
    await until(() => f.state()?.parentAlerts?.[0]?.status === "settled");
    const messages = f.sends.filter(item => item.id === f.root.id);
    assert.equal(messages.length, 1);
    assert.partialDeepStrictEqual(messages[0].options, {
      sourceAgentId: actor.id, sourceAgentServerId: serverId, messageId: record.messageId,
    });
    assert.match(messages[0].text, status === "failed" ? /任务失败了/ : /任务受阻/);
    assert.doesNotMatch(messages[0].text, /private-marker/);
  });
}

test("v0.21.1 active complete_run drains first and preserves operation identity across queue failure and restart", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t, { refuseTaskId: "api", async onSend() { throw new Error("transport"); } });
  await f.plan([task("api")]);
  await until(() => f.state().parentAlerts?.[0]?.status === "outcome_unknown");
  const messageId = f.state().parentAlerts![0].messageId;
  const complete = { action: "complete_run", operationId: "finish", expectedVersion: f.state().board.revision };
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let available = false;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === f.root.id) Object.assign(handle.queue, { list: async () => {
      if (!available) throw new Error("temporarily unavailable");
      return { held: false, items: [{ id: messageId }] };
    } });
    return handle;
  });
  t.mock.timers.tick(f.state().parentAlerts![0].nextRetryAtMs! - Date.now());
  const first = await f.runtime.executeBoardAction(f.paseo, f.root, complete);
  assert.partialDeepStrictEqual(first, { ok: false, code: "INVALID_TRANSITION" });
  assert.equal(f.state().board.status, "draining");
  assert.partialDeepStrictEqual(f.state().parentAlerts?.[0], { status: "outcome_unknown", messageId,
    lastErrorCode: "RECEIPT_UNAVAILABLE" });
  const retryAt = f.state().parentAlerts![0].nextRetryAtMs!;
  await f.restart();
  t.mock.timers.tick(retryAt - Date.now());
  available = true;
  await writeFile(join(f.directory, "state", "0".repeat(32) + ".json"), "{");
  f.runtime.observePaseo(f.paseo);
  await until(() => f.state()?.parentAlerts?.[0]?.status === "settled");
  await rm(join(f.directory, "state", "0".repeat(32) + ".json"));
  await f.board(complete);
  assert.equal(f.state().board.status, "completed");
  assert.partialDeepStrictEqual(await f.board(complete), { replayed: true });
  assert.equal(f.sends.length, 1);
});

test("v0.21.1 held queue suppresses claimed warnings until Watchdog observes its release", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  await f.plan([task("api")]);
  const worker = f.agent("api");
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let held = true;
  let reads = 0;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === worker.id) Object.assign(handle.queue, { list: async () => {
      if (f.store.isRootLockHeld()) f.failures.push("held probe under lock");
      reads++;
      return { held, items: [] };
    } });
    return handle;
  });
  await f.board({ action: "claim", taskId: "api", operationId: "take", expectedVersion: 1 }, worker);
  await f.runtime.flush();
  const warnings = () => f.runtime["watchdog"].getSummary(JSON.stringify([serverId, f.root.id]))?.warnings ?? [];
  const count = reads;
  t.mock.timers.tick(180_001);
  await f.runtime.flush();
  assert.ok(reads > count);
  assert.ok(!warnings().some(item => item.kind === "claimed_not_started"));
  held = false;
  t.mock.timers.tick(8000);
  await f.runtime.flush();
  assert.ok(warnings().some(item => item.kind === "claimed_not_started"));
});

for (const draining of [false, true]) {
  test("v0.21.1 Watchdog recovers a cold uncertain dispatch without a new host hook, draining=" + draining, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t, { async onSend() { throw new Error("unconfirmed"); } });
    f.desktop.add(f.root.id);
    await f.plan([task("api")]);
    const job = f.state().dispatchJobs![0];
    assert.equal(job.phase, "outcome_unknown");
    if (draining) success(await f.store.markDraining(serverId, f.root.id));
    await f.restart();
    await writeFile(join(f.directory, "state", "0".repeat(32) + ".json"), "{");
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    let available = false;
    let probes = 0;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === job.preallocatedAgentId) Object.assign(handle.queue, { list: async () => {
        probes++;
        if (!available) throw new Error("queue unavailable");
        return { held: false, items: [{ id: job.initialMessageId }] };
      } });
      return handle;
    });
    f.runtime.observePaseo(f.paseo);
    await f.runtime.flush();
    assert.ok(probes);
    const currentJob = () => f.state().dispatchJobs![0];
    assert.equal(currentJob().phase, "outcome_unknown");
    const cursor = () => Object.values(f.state().deliveryState!).find(item => item.inFlightMessageId === job.initialMessageId);
    assert.ok(cursor());
    t.mock.timers.tick(10_000);
    await f.runtime.flush();
    assert.equal(currentJob().recoveryCount, 2);
    assert.ok(cursor());
    available = true;
    t.mock.timers.tick(20_000);
    await f.runtime.flush();
    assert.equal(currentJob().phase, "queued");
    assert.equal(cursor(), undefined);
    assert.equal(f.creates.length, 1);
    assert.equal(f.sends.length, 1);
  });
}

for (const entry of ["startup", "settings"]) {
  test("cold excluded draining receipts settle without directory discovery via " + entry, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = await fixture(t, { async onSend() { throw new Error("TIMEOUT"); } });
    f.desktop.add(f.root.id);
    await f.plan([task("api")]);
    const job = f.state().dispatchJobs![0];
    assert.equal(job.phase, "outcome_unknown");
    const alert = f.state().parentAlerts![0];
    Object.assign(f.agent("api"), { pendingPermissions: [] });
    success(await f.store.markDraining(serverId, f.root.id));
    success(await f.store.saveState(f.state(), {
      parentAlerts: ["frozen", "outcome_unknown"].map((status, index) => ({
        ...alert, status: status as "frozen" | "outcome_unknown", digest: String(index).repeat(64),
        messageId: "receipt-" + index, sendAttempted: true, frozenRecipientId: f.root.id,
        frozenSourceAgentId: alert.sourceAgentId, nextRetryAtMs: undefined,
      })),
      parentAlertOverflows: [{ recipientId: f.root.id, count: 2, updatedAtMs: Date.now() }],
      capacityDeferrals: [{ deliveryKey: Object.keys(f.state().deliveryState!)[0], reason: "unknown",
        firstDeferredAtMs: Date.now(), lastCheckedAtMs: Date.now(), nextRetryAtMs: Date.now() }],
    }));
    await f.restart();
    const prev = { ...f.settings };
    f.settings.excludedDirectories = [f.main];
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    const scans = t.mock.method(f.paseo.agents, "list", async () => { throw new Error("excluded"); });
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      const receipt = id === f.root.id ? "receipt-0" : job.initialMessageId;
      Object.assign(handle.queue, { list: async () => {
        if (f.store.isRootLockHeld()) f.failures.push("queue under lock");
        return { held: false, items: [{ id: receipt }] };
      } });
      return handle;
    });
    if (entry === "settings") {
      await f.store.ensureLoaded(serverId, f.root.id);
      assert.equal(f.state().reconciled, false);
      f.runtime["observedPaseo"] = f.paseo;
      await f.runtime.onSettingsChanged(f.settings, prev);
    } else f.runtime.observePaseo(f.paseo);
    await f.runtime.flush();
    assert.deepEqual(f.state().parentAlerts?.map(a => a.status), ["settled", "suppressed"]);
    assert.equal(f.state().parentAlertOverflows?.[0].count, 2);
    assert.equal(f.state().capacityDeferrals?.length, 1);
    assert.equal(f.state().dispatchJobs![0].phase, "queued");
    assert.ok(Object.values(f.state().deliveryState!).every(cursor => !cursor.inFlightMessageId));
    assert.equal(f.runtime["views"].size, 0);
    assert.equal(scans.mock.callCount(), 0);
    assert.equal(f.runtime["watchdog"].getNextDeadlineMs(), null);
    assert.deepEqual([f.creates.length, f.sends.length], [1, 1]);
  });
}

test("a settings change probes an uncertain handoff immediately and Watchdog confirms it without resending", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t, { async onSend() { throw new Error("TIMEOUT"); } });
  f.desktop.add(f.root.id);
  await f.plan([task("api")]);
  const job = f.state().dispatchJobs![0];
  assert.equal(job.phase, "outcome_unknown");
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let probes = 0;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === job.preallocatedAgentId) Object.assign(handle.queue, { list: async () => {
      if (f.store.isRootLockHeld()) f.failures.push("queue under lock");
      if (++probes < 5) throw new Error("offline");
      return { held: false, items: [{ id: job.initialMessageId }] };
    } });
    return handle;
  });
  await disableSwarm(f);
  await f.runtime.flush();
  assert.equal(probes, 1);
  for (const [index, delay] of [10_000, 20_000, 30_000, 30_000].entries()) {
    assert.equal(f.state().dispatchJobs![0].phase, "outcome_unknown");
    assert.ok(Object.values(f.state().deliveryState!).some(c => c.inFlightMessageId === job.initialMessageId));
    t.mock.timers.tick(delay - 1);
    await f.runtime.flush();
    assert.equal(probes, index + 1);
    t.mock.timers.tick(1);
    await f.runtime.flush();
    assert.equal(probes, index + 2);
  }
  t.mock.timers.tick(30_000);
  await f.runtime.flush();
  assert.equal(probes, 5);
  assert.equal(f.state().dispatchJobs![0].phase, "queued");
  assert.ok(Object.values(f.state().deliveryState!).every(c => !c.inFlightMessageId));
  assert.equal(f.sends.length, 1);
});

test("disabling Swarm starts the first draining probe of a frozen parent and schedules its retry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan([task("api")]);
  f.desktop.add(f.root.id);
  await f.runtime.onAgentEnded(f.paseo, f.agent("api"));
  const alert = f.state().parentAlerts![0];
  success(await f.store.saveState(f.state(), { parentAlerts: [{
    ...alert, status: "frozen", frozenRecipientId: f.root.id, frozenSourceAgentId: alert.sourceAgentId,
    sendAttempted: true, nextRetryAtMs: undefined,
  }] }));
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let probes = 0;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === f.root.id) Object.assign(handle.queue, { list: async () => {
      if (f.store.isRootLockHeld()) f.failures.push("queue under lock");
      if (++probes === 1) throw new Error("offline");
      return { held: false, items: [{ id: alert.messageId }] };
    } });
    return handle;
  });
  await disableSwarm(f);
  await f.runtime.flush();
  assert.equal(probes, 1);
  assert.equal(f.state().parentAlerts![0].nextRetryAtMs, Date.now() + 2_000);
  t.mock.timers.tick(2_000);
  await f.runtime.flush();
  assert.equal(probes, 2);
  assert.equal(f.state().parentAlerts![0].status, "settled");
  assert.equal(f.sends.length, 1);
});

for (const parentAlert of [false, true]) {
  test("v0.21.1 a timeout crossing into draining keeps the frozen receipt until Watchdog confirms it, parent=" + parentAlert, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    const f = await fixture(t, {
      refuseTaskId: parentAlert ? "api" : undefined,
      async onSend() {
        if (!parentAlert && f.sends.length === 1) return;
        await pending;
        throw new Error("TIMEOUT");
      },
    });
    await f.plan([task("api")]);
    if (!parentAlert) await finish(f, "api");
    t.mock.timers.tick(500);
    await until(() => f.sends.some(send => send.id === f.root.id));
    const messageId = f.sends.at(-1)!.options.messageId;
    await disableSwarm(f);
    const ref = f.paseo.agents.ref.bind(f.paseo.agents);
    let available = false;
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = ref(id);
      if (id === f.root.id) Object.assign(handle.queue, { list: async () => {
        if (!available) throw new Error("queue unavailable");
        return { held: false, items: [{ id: messageId }] };
      } });
      return handle;
    });
    release();
    const receipt = () => parentAlert ? f.state().parentAlerts?.find(alert => alert.messageId === messageId)
      : Object.values(f.state().deliveryState!).find(cursor => cursor.inFlightMessageId === messageId);
    await until(() => !!receipt()?.receiptProbes || !receipt() || f.state().parentAlerts?.[0]?.status === "suppressed");
    assert.equal(receipt()?.receiptProbes, 1);
    await f.runtime.flush();
    available = true;
    t.mock.timers.tick(2_000);
    await f.runtime.flush();
    if (parentAlert) assert.equal(f.state().parentAlerts![0].status, "settled");
    else {
      assert.equal(receipt(), undefined);
      assert.equal(f.state().journal!.events.findLast(event => event.kind === "peer_wake")?.summary, "ACCEPTED");
    }
    assert.equal(f.sends.filter(send => send.id === f.root.id).length, 1);
  });
}
