import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { computeTeamSyncFingerprint, DEFAULT_TEAM_SETTINGS, PARENT_AGENT_ID_LABEL, PLUGIN_ID, type TeamSettingsValues } from "../../shared/settings.ts";
import {
  buildSwarmModeTogglePatch, computeSwarmGeneration, computeSwarmPoolPolicyGeneration, resolveSwarmModeState,
} from "../../shared/swarm-mode.ts";
import { enqueueSwarmTasks, reprioritizeSwarmTask } from "../../shared/swarm-task-pool.ts";
import type { SwarmUpdatesEvent } from "../../shared/contracts.ts";
import { MAX_SWARM_EVENTS } from "../../shared/swarm-events.ts";
import { MAX_SWARM_MESSAGES, MAX_SWARM_RECENT_POOL_RECEIPTS, postSwarmMessage, SwarmFailureSchema, type SwarmClaim } from "../../shared/swarm-board.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { resolveSwarmWorkerBinding } from "../hooks.ts";
import { digest, SWARM_WORKSPACE_RECEIPT_KEY } from "../swarm-dispatch-recovery.ts";
import { agentMessageItem, capabilities, notifications } from "./test-helpers.ts";
import { createSwarmBoardTool, createSwarmPlanTool } from "../swarm-tools.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmRuntimeServiceOptions } from "../swarm-runtime.ts";
import { SwarmStore } from "../swarm-store.ts";

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
const roleId = "backend";
const task = (taskId: string) => ({ roleId, taskId, title: "Review " + taskId, goal: "Inspect the changes" });
const pool = (count: number) => [{ roleId, count }];
const scope = { serverId: "local", rootCommanderId: "root", workspaceId: "main" };
const rootKey = JSON.stringify([scope.serverId, scope.rootCommanderId]);
const titleKey = PLUGIN_ID + ".swarm-workspace-title";

function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

async function fixture(t: TestContext, maxWorkerPosts = 16, renameWorkerTitle?: SwarmRuntimeServiceOptions["renameWorkerTitle"],
  runOnSend = false) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-w3a-"));
  const { serverId, workspaceId } = scope;
  const catalog = { version: "0:1", models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }] };
  const root = {
    id: "root", workspaceId, cwd: directory, status: "idle", provider: "codex", model: "main",
    availableModes: modes, currentModeId: "plan", options: { auto_accept: false },
  };
  type Row = typeof root & SwarmCaller;
  const rows = new Map<string, Row>([[root.id, root]]);
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 8,
    }), poolEnabled: true, workerPosting: "scoped" as const, maxWorkerPosts },
  };
  const options: SwarmRuntimeServiceOptions = {
    directory: join(directory, "state"), homeDir: directory, getSettings: () => settings, isReady: () => true,
    renameWorkerTitle,
    getAgentCapabilities: () => ({
      tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true,
      workspaceManage: typeof paseo.workspaces.create === "function",
    }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: catalog.version, providers: [{ provider: "codex", status: "ready" as const, label: "Codex",
        enabled: true, defaultModeId: "plan", modes, controls: [],
        models: catalog.models }],
    }) },
  };
  let store = new SwarmStore(options);
  let runtime = new SwarmRuntimeService({ ...options, store });
  const state = () => store.getState(serverId, root.id)!;
  const queue = new Map<string, { id: string; recipient: string; text: string }>();
  const queuedWorkers = new Set<string>();
  const workerMessages: { agentId: string; messageId: string; text: string }[] = [];
  const afterCreate = t.mock.fn((_request: Parameters<SwarmRuntimeService["authorizeCreateBefore"]>[1]) => {});
  const withdrawals: string[] = [];
  const failures: unknown[] = [];
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
      queue: {
        list: async () => ({ held: false, items: [...queue.values()].filter(item => item.recipient === id) }),
        async withdraw(messageId: string, { timeout }: { timeout: number }) {
          assert.equal(store.isRootLockHeld(), false);
          assert.equal(timeout, 2_000);
          assert.equal(queue.get(messageId)?.recipient, id);
          withdrawals.push(messageId);
          return { withdrawn: queue.delete(messageId) };
        },
      },
      async send(text: string, { messageId }: { messageId: string }) {
        assert.equal(store.isRootLockHeld(), false);
        if (id === root.id || queuedWorkers.has(id)) queue.set(messageId, { id: messageId, recipient: id, text });
        if (id !== root.id) {
          workerMessages.push({ agentId: id, messageId, text });
          if (runOnSend) rows.get(id)!.status = "running";
        }
      },
    };
  }
  const workspace = { id: workspaceId, workspaceDirectory: directory, workspaceKind: "directory",
    projectId: "project", parentWorkspaceId: "", branch: "main", metadata: {} as Record<string, unknown> };
  const workspaces = new Map<string, typeof workspace & { title?: string | null }>([[workspaceId, workspace]]);
  const setMetadata = t.mock.fn(async (id: string, patch: Record<string, unknown>) => {
    Object.assign(workspaces.get(id)!.metadata, patch);
  });
  const setTitle = t.mock.fn(async (id: string, title: string) => {
    workspaces.get(id)!.title = title;
    return { title };
  });
  const paseo = {
    hosts: { list: async () => ({ self: { serverId } }) },
    agents: { ref, list: async () => ({ entries: [...rows.values()].map(agent => ({ agent })), pageInfo: { nextCursor: null } }) },
    providers: {
      waitForReady: async () => ({ entries: [{ provider: "codex", status: "ready", modes, models: catalog.models }] }),
      listControls: async () => ({ provider: "codex", options: root.options, controls: [] }),
    },
    workspaces: {
      list: async () => ({ entries: [...workspaces.values()], pageInfo: { nextCursor: null } }),
      ref: (workspaceId: string) => ({ id: workspaceId, refresh: async () => workspaces.get(workspaceId),
        setMetadata: (patch: Record<string, unknown>) => setMetadata(workspaceId, patch),
        setTitle: (title: string) => setTitle(workspaceId, title), agents: { async create(input: Create) {
        try {
          assert.equal(store.isRootLockHeld(), false);
          const cwd = workspaces.get(workspaceId)!.workspaceDirectory;
          const [provider, model] = input.config!.provider!.split("/");
          const request = { workspaceId, metadata: input.metadata, parentAgentId: root.id, config: {
            cwd, provider, model,
            modeId: input.config?.modeId, providerOptions: input.config?.options,
          } };
          await runtime.authorizeCreateBefore(paseo, request);
          await assert.rejects(runtime.authorizeCreateBefore(paseo, request));
          const opening = { workspaceId, agentId: input.agentId!, provider, cwd,
            labels: input.labels!, metadata: input.metadata!, purpose: "interactive" as const, reason: "create" as const,
            background: false, parentAgentId: root.id,
            capabilities: { tools: true, disabledTools: [], workspaceManage: true, appendSystemPrompt: true, mcpServers: true } };
          const auth = await runtime.authorizeOpenBefore(paseo, opening, { root, parent: root, maxDepth: 2 });
          assert.ok(auth.authorized);
          assert.ok(await auth.recordTools?.());
          assert.equal(await auth.recordTools?.(), false);
          rows.set(opening.agentId, { ...root, provider, model, workspaceId, cwd, id: opening.agentId, parentAgentId: root.id, title: input.title,
            status: workspaceId === scope.workspaceId ? "running" : "idle",
            labels: input.labels, metadata: input.metadata });
          afterCreate(request);
          return ref(opening.agentId);
        } catch (error) {
          failures.push(error);
          throw error;
        }
      } } }),
    },
  } as unknown as HostPaseoApi;
  const plan = async (input: unknown) => success(await runtime.planDispatch(paseo, root, input));
  const board = (input: unknown, caller: SwarmCaller = root) => runtime.executeBoardAction(paseo, caller, input);
  const worker = (index = 0) => state().workerPool!.workers[index];
  const agent = (index = 0) => rows.get(worker(index).agentId!)!;
  let seq = 0;
  const pull = async (index = 0) => {
    const result = success(await board({ action: "claim_next", operationId: "pull-" + ++seq,
      expectedVersion: worker(index).workerVersion }, agent(index)));
    assert.ok("claim" in result && result.claim, JSON.stringify(result));
    return result.claim;
  };
  const done = async (claim: SwarmClaim, next = false) => success(await board({
    action: "update", operationId: "done-" + claim.claimId, taskId: claim.taskId, status: "done", claimId: claim.claimId,
    expectedVersion: claim.version, evidence: "verified " + claim.taskId, next,
  }, rows.get(claim.agentId)!));
  return {
    state, plan, board, worker, agent, pull, done, rows, queue, withdrawals, root, settings, paseo, workspaces, catalog, setTitle, setMetadata,
    workerMessages, queuedWorkers, afterCreate, get runtime() { return runtime; },
    async restart() {
      await runtime.dispose();
      store = new SwarmStore(options);
      runtime = new SwarmRuntimeService({ ...options, store });
    },
  };
}

const cancellationText = '🔔 review 已取消。请停止当前任务，用 team_swarm_board(action:"update", status:"failed", blocker:"CANCELLED") 交回认领以释放工位。';

async function cancellationFixture(t: TestContext, count = 1) {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  const review = { ...task("review"), roleId: "reviewer" };
  await f.plan({ operationId: "start", pool: [{ roleId: review.roleId, count }], tasks: [
    { ...review, ...(count > 1 && { claimMode: "collaborative", maxParticipants: count }) },
  ] });
  for (let index = 0; index < count; index++) {
    await f.pull(index);
    f.queuedWorkers.add(f.agent(index).id);
  }
  f.workerMessages.length = 0;
  const claim = (index = 0) => f.state().board.claims!.find(item => item.agentId === f.agent(index).id)!;
  const report = (status: "blocked" | "failed", index = 0) => f.board({
    action: "update", taskId: review.taskId, operationId: status + index, status,
    blocker: status === "blocked" ? "waiting for review" : "CANCELLED",
    claimId: claim(index).claimId, expectedVersion: claim(index).version,
  }, f.agent(index));
  const cancel = async (dashboard = false) => {
    const target = { taskId: review.taskId, expectedVersion: f.state().board.tasks[0].version, operationId: "cancel" };
    if (dashboard) success(await f.runtime.mutateSwarmPool(f.paseo, f.root, { ...scope, ...target, action: "cancel_task" }));
    else success(await f.board({ ...target, action: "resolve", resolution: "cancel_task" }));
  };
  return { ...f, get runtime() { return f.runtime; }, review, claim, report, cancel };
}

for (const dashboard of [false, true]) {
  test("cancel_task wakes a blocked idle reviewer with peer wakes off and releases the seat via " +
    (dashboard ? "dashboard" : "MCP"), async t => {
    const f = await cancellationFixture(t);
    const agent = f.agent();
    await f.runtime.onAgentTurnBefore(f.paseo, agent, "review");
    success(await f.report("blocked"));
    agent.status = "idle";
    await f.runtime.onAgentTurnAfter(f.paseo, agent, "review", "completed");
    assert.equal(f.worker().state, "blocked");
    await f.cancel(dashboard);
    assert.deepEqual(f.workerMessages.map(item => item.text), [cancellationText]);
    const wake = f.workerMessages[0];
    assert.equal(f.queue.get(wake.messageId)?.recipient, agent.id);
    assert.equal(f.claim().status, "blocked");
    await f.plan({ operationId: "replace", tasks: [{ ...f.review, taskId: "review-v2" }] });
    assert.ok(f.queue.has(wake.messageId));
    success(await f.report("failed"));
    assert.ok(f.withdrawals.includes(wake.messageId));
    assert.equal(f.state().board.tasks[0].participations?.[0].status, "revoked");
    await f.runtime["scheduler"](f.paseo, scope.serverId).flush(rootKey);
    assert.equal(f.claim().taskId, "review-v2");
    assert.equal(f.claim().agentId, agent.id);
    assert.equal(f.state().workerPool!.workers.length, 1);
  });
}

test("cancel_task replaces a queued assignment even when the commit also fails a dependent", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.peerWake = false;
  await f.plan({ operationId: "start", pool: pool(1), tasks: [
    task("review"), { ...task("publish"), dependsOn: ["review"] },
  ] });
  const agent = f.agent();
  f.queuedWorkers.add(agent.id);
  f.workerMessages.length = 0;
  agent.status = "idle";
  await f.runtime["scheduler"](f.paseo, scope.serverId).flush(rootKey);
  await f.runtime["doorbell"](f.paseo, scope.serverId).flush(f.root.id, agent.id);
  const [assignment] = f.workerMessages;
  assert.match(assignment.text, /review 已就绪/);
  assert.ok(f.queue.has(assignment.messageId));
  success(await f.board({ action: "resolve", resolution: "cancel_task", taskId: "review",
    expectedVersion: f.state().board.tasks[0].version, operationId: "stop" }));
  assert.equal(f.state().board.tasks[1].status, "failed");
  assert.deepEqual(f.withdrawals, [assignment.messageId]);
  assert.deepEqual([...f.queue.values()].map(item => item.text), [cancellationText]);
});

test("cancel_task deferred by a permission prompt survives 510 evidence posts and restart", async t => {
  const f = await cancellationFixture(t);
  const agent = f.agent();
  success(await f.report("blocked"));
  Object.assign(agent, { status: "idle", pendingPermission: true, pendingPermissions: [] });
  await f.cancel();
  const intent = f.state().pendingNotifications?.[0];
  assert.ok(intent && !intent.needsResync && intent.wakeReason === "dependency" && intent.peerWakeRequired === false);
  assert.equal(f.state().journal!.events.find(event => event.seq === intent.throughSeq)?.summary, "TASK_CANCELLED");
  await f.plan({ operationId: "replace", tasks: [{ ...f.review, taskId: "review-v2" }] });
  for (let i = 0; i < 510; i++) {
    success(await f.board({ action: "post", messageKind: "evidence", operationId: "evidence-" + i, body: "result " + i }));
  }
  assert.ok(f.state().journal!.evictedThroughSeq >= intent.throughSeq);
  assert.equal(f.workerMessages.length, 0);
  assert.deepEqual(f.state().pendingNotifications, [intent]);
  await f.restart();
  Object.assign(agent, { pendingPermission: false });
  assert.ok(await f.runtime["recoverStartupPermissions"](f.paseo));
  assert.deepEqual(f.workerMessages.map(item => item.text), [cancellationText]);
  const [wake] = f.workerMessages;
  assert.match(wake.messageId, /^swarm-cancel-/);
  assert.equal(f.queue.get(wake.messageId)?.recipient, agent.id);
  success(await f.report("failed"));
  assert.ok(f.withdrawals.includes(wake.messageId));
  await f.runtime["scheduler"](f.paseo, scope.serverId).flush(rootKey);
  assert.equal(f.claim().taskId, "review-v2");
  assert.equal(f.claim().agentId, agent.id);
});

test("cancel_task retires an already evicted assignment before staging the cancellation for the same seat", async t => {
  const f = await cancellationFixture(t);
  const agent = f.agent();
  Object.assign(agent, { status: "idle", pendingPermission: true });
  const worker = f.worker();
  const { claimId } = f.claim();
  const explicitEvents = Array.from({ length: MAX_SWARM_EVENTS + 1 }, (_, i) =>
    ({ kind: "task_updated" as const, taskId: i ? "other-" + i : "review", attempt: 1 }));
  success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, state => ({
    ...f.runtime["assignmentNotification"](state, state.board, worker, claimId),
    context: { explicitEvents },
  })));
  const ready = f.state().pendingNotifications![0];
  assert.ok(!ready.needsResync && ready.throughSeq <= f.state().journal!.evictedThroughSeq);
  await f.cancel();
  const pending = f.state().pendingNotifications!;
  assert.equal(pending.length, 1);
  const [cancellation] = pending;
  assert.ok(!cancellation.needsResync && cancellation.deliveryKey === ready.deliveryKey);
  assert.ok(cancellation.fromSeq > ready.throughSeq);
  assert.equal(f.state().journal!.events.find(event => event.seq === cancellation.throughSeq)?.summary, "TASK_CANCELLED");
  Object.assign(agent, { pendingPermission: false });
  await f.runtime["doorbell"](f.paseo, scope.serverId).flush(f.root.id, agent.id);
  assert.deepEqual(f.workerMessages.map(item => item.text), [cancellationText]);
});

test("cancel_task never infers cancellation from a retained ordinary update for the same claim", async t => {
  const f = await cancellationFixture(t);
  const agent = f.agent();
  Object.assign(agent, { status: "idle", pendingPermission: true });
  await f.cancel();
  const intent = f.state().pendingNotifications![0];
  assert.ok(!intent.needsResync);
  success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, state => {
    const seq = state.journal!.seq + 1;
    return {
      pendingNotifications: [{ ...intent, fromSeq: seq, throughSeq: seq }],
      context: { actorAgentId: f.root.id, explicitEvents: [
        { kind: "task_updated", taskId: intent.taskId, attempt: intent.attempt },
      ] },
    };
  }));
  Object.assign(agent, { pendingPermission: false });
  await f.runtime["doorbell"](f.paseo, scope.serverId).flush(f.root.id, agent.id);
  assert.deepEqual(f.workerMessages, []);
  assert.deepEqual(f.state().pendingNotifications ?? [], []);
});

test("queued cancel_task survives journal eviction until the claim is released", async t => {
  const f = await cancellationFixture(t);
  await f.cancel();
  const [wake] = f.workerMessages;
  const explicitEvents = Array.from({ length: MAX_SWARM_EVENTS }, (_, i) =>
    ({ kind: "task_updated" as const, taskId: "other-" + i, attempt: 1 }));
  success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, () => ({ context: { explicitEvents } })));
  assert.ok(f.state().journal!.events.every(event => event.summary !== "TASK_CANCELLED"));
  await f.runtime["doorbell"](f.paseo, scope.serverId).withdrawStaleQueuedMessages(f.root.id);
  assert.ok(f.queue.has(wake.messageId));
  success(await f.report("failed"));
  assert.deepEqual(f.withdrawals, [wake.messageId]);
});

test("cancel_task queues for each running collaborator and withdraws only the released claim", async t => {
  const f = await cancellationFixture(t, 2);
  await f.runtime.onAgentTurnBefore(f.paseo, f.agent(), "checking");
  Object.assign(f.agent(), { isBusy: true, activeTurn: { turnId: "checking" } });
  await f.cancel();
  assert.deepEqual(f.workerMessages.map(item => item.text), [cancellationText, cancellationText]);
  const ids = [0, 1].map(index => f.workerMessages.find(item => item.agentId === f.agent(index).id)!.messageId);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every(id => f.queue.has(id)));
  await f.done(f.claim());
  assert.deepEqual(f.withdrawals, [ids[0]]);
  assert.ok(f.queue.has(ids[1]));
  assert.equal(f.state().board.claims?.length, 1);
  success(await f.report("failed", 1));
  assert.deepEqual(f.withdrawals, ids);
  assert.equal(f.state().board.claims?.length, 0);
  assert.ok(f.state().board.tasks[0].dropped);
});

for (const compact of [false, true]) {
  test("cancel_task recovers an unsent wake once after restart, compacted=" + compact, async t => {
    const f = await cancellationFixture(t);
    const agent = f.agent();
    agent.status = "idle";
    Object.assign(agent, { pendingPermissions: [] });
    const protectedIds = new Set([agent.id]);
    f.runtime["options"].getDesktopProtectedAgentIds = () => protectedIds;
    await f.cancel();
    assert.equal(f.workerMessages.length, 0);
    const intent = f.state().pendingNotifications?.[0];
    assert.ok(intent && !intent.needsResync && intent.peerWakeRequired === false);
    if (compact) success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, () => ({
      pendingNotifications: [{ needsResync: true, fromSeq: intent.fromSeq, throughSeq: intent.throughSeq }],
    })));
    await f.restart();
    protectedIds.clear();
    assert.ok(await f.runtime["recoverStartupPermissions"](f.paseo));
    await until(() => f.workerMessages.length);
    assert.deepEqual(f.workerMessages.map(item => item.text), [cancellationText]);
    assert.ok(f.queue.has(f.workerMessages[0].messageId));
    success(await f.board({ action: "read", taskId: "review" }, agent));
    assert.deepEqual(f.withdrawals, [f.workerMessages[0].messageId]);
    await f.restart();
    assert.ok(await f.runtime["recoverStartupPermissions"](f.paseo));
    await f.runtime["doorbell"](f.paseo, scope.serverId).flush(f.root.id, agent.id);
    assert.equal(f.workerMessages.length, 1);
  });
}

test("a read across an earlier event gap retires only that collaborator's compacted cancel_task wake", async t => {
  const f = await cancellationFixture(t, 2);
  const protectedIds = new Set([f.agent().id, f.agent(1).id]);
  f.runtime["options"].getDesktopProtectedAgentIds = () => protectedIds;
  await f.cancel();
  const intent = f.state().pendingNotifications![0];
  assert.ok(intent && !intent.needsResync);
  success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, state => ({
    deliveryState: Object.fromEntries(Object.entries(state.deliveryState!).map(([key, cursor]) =>
      [key, { ...cursor, lastReadSeq: 0, lastNudgedSeq: 0 }])),
    pendingNotifications: [{ needsResync: true, fromSeq: 1, throughSeq: intent.throughSeq }],
  })));
  success(await f.board({ action: "events", afterSeq: intent.fromSeq - 1, limit: 1 }, f.agent()));
  protectedIds.clear();
  const bell = f.runtime["doorbell"](f.paseo, scope.serverId);
  await bell.flush(f.root.id, f.agent().id);
  await bell.flush(f.root.id, f.agent(1).id);
  assert.deepEqual(f.workerMessages.map(item => item.agentId), [f.agent(1).id]);
  assert.equal(f.workerMessages[0].text, cancellationText);
  assert.deepEqual(f.state().pendingNotifications ?? [], []);
});

test("cancel_task respects a user-canceled reviewer's delivery pause", async t => {
  const { f, begin, finish, sent, pauses, bell, agent } = await turnFixture(t);
  await begin("welcome");
  const claim = await f.pull();
  await finish("canceled");
  assert.deepEqual(pauses(), ["user_canceled"]);
  success(await f.board({ action: "resolve", resolution: "cancel_task", taskId: claim.taskId,
    expectedVersion: f.state().board.tasks[0].version, operationId: "stop" }));
  await bell().flush(f.root.id, agent.id);
  assert.deepEqual(pauses(), ["user_canceled"]);
  assert.deepEqual(sent, []);
  assert.equal(f.state().board.claims![0].claimId, claim.claimId);
});

async function worktreeFixture(t: TestContext, initialStatus: "running" | "idle" = "idle") {
  const sessions: string[] = [];
  const f = await fixture(t, 16, async (paseo, serverId, agentId, title, previousTitle) => {
    sessions.push(title);
    f.runtime.rememberAgentTitle(paseo, serverId, agentId, title, previousTitle);
  }, initialStatus === "running");
  execFileSync("git", ["init", "-q", "-b", "main", f.root.cwd]);
  const create = t.mock.fn(async (input: Parameters<HostPaseoApi["workspaces"]["create"]>[0]) => {
    assert.ok(input.source.kind === "worktree" && input.source.branchName);
    const branch = input.source.branchName;
    const id = f.workspaces.has("tree") ? "tree-" + f.workspaces.size : "tree";
    const tree = join(f.root.cwd, id);
    execFileSync("git", ["worktree", "add", "--orphan", "-b", branch, tree], { cwd: f.root.cwd, stdio: "pipe" });
    f.workspaces.set(id, { id, workspaceDirectory: tree, workspaceKind: "worktree", projectId: "project",
      parentWorkspaceId: scope.workspaceId, branch, metadata: input.metadata ?? {}, title: null });
    return f.paseo.workspaces.ref(id);
  });
  f.paseo.workspaces.create = create;
  const start = async (taskId = "fix-resume", branchName?: string, extraTasks: string[] = []) => {
    await f.plan({ operationId: "start", pool: pool(1), tasks: [
      { ...task(taskId), priority: 9, isolation: "worktree", branchName },
      { ...task("next"), isolation: "worktree" },
      ...extraTasks.map(id => ({ ...task(id), isolation: "worktree", priority: 1 })),
    ] });
    f.agent().status = "running";
    const first = f.state().board.claims?.[0] ?? await f.pull();
    assert.equal(first.taskId, taskId);
    await setImmediate();
    return first;
  };
  async function handoff(first: SwarmClaim) {
    await f.done(first);
    const next = await f.pull();
    assert.equal(next.taskId, "next");
    await setImmediate();
    return next;
  }
  return Object.assign(f, { start, handoff, create, sessions, tree: () => f.workspaces.get("tree")! });
}

test("a resident starts during setup and reuses a failed-bucket checkout after setup fails", async t => {
  const f = await worktreeFixture(t);
  f.paseo.workspaces.create = async input => {
    const handle = await f.create(input);
    Object.assign(f.tree(), { status: "running", setupStatus: "running" });
    return handle;
  };
  const first = await f.start();
  Object.assign(f.tree(), { status: "failed", setupStatus: "failed" });
  const next = await f.handoff(first);
  assert.equal(next.workerId, first.workerId);
  assert.equal(f.create.mock.callCount(), 1);
  Object.assign(f.tree(), { setupStatus: "blocked" });
  const host = await f.runtime["schedulerHost"](f.paseo, rootKey);
  assert.ok(host && !host.evidence.has(first.workerId));
});

test("blocked workspace reuse reports the required user approval before adding a task", async t => {
  const f = await worktreeFixture(t);
  await f.create({ source: { kind: "worktree", action: "branch-off", branchName: "topic", cwd: f.root.cwd } });
  Object.assign(f.tree(), { status: "done", setupStatus: "blocked" });
  const result = await f.runtime.planDispatch(f.paseo, f.root, { operationId: "reuse", pool: pool(1),
    tasks: [{ ...task("review"), isolation: "worktree", existingWorkspaceId: "tree" }] });
  assert.ok(!result.ok && result.code === "WORKSPACE_SETUP_BLOCKED", JSON.stringify(result));
  assert.match(result.hint!, /用户.*批准/);
  assert.equal(f.rows.size, 1);
});

function rejectMissingBase(t: TestContext, f: Awaited<ReturnType<typeof worktreeFixture>>) {
  const attempts = t.mock.fn(async (input: Parameters<HostPaseoApi["workspaces"]["create"]>[0]) => {
    assert.equal(input.source.kind, "worktree");
    if (input.source.refName === "refs/heads/main") return f.create(input);
    assert.equal(input.source.refName, "refs/heads/missing");
    const error = "Base branch not found: refs/heads/missing";
    input.onEvent?.({ kind: "workspace", idempotencyKey: input.idempotencyKey!, revision: 1,
      phase: "failed", workspaceId: "wks_reserved", agentId: null, failedStage: "workspace",
      error, errorCode: "unknown", outcomeUnknown: true });
    throw new Error(error);
  });
  f.paseo.workspaces.create = attempts;
  return attempts;
}

test("a pre-creation refusal retires a resident seat, alerts the Root and permits an explicit retry", async t => {
  const f = await worktreeFixture(t);
  const attempts = rejectMissingBase(t, f);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [
    { ...task("review"), isolation: "worktree", baseBranch: "missing" },
  ] });
  const state = f.state();
  assert.partialDeepStrictEqual(state.workerDispatchJobs?.[0], { phase: "failed", errorCode: "BASE_BRANCH_NOT_FOUND" });
  assert.equal(f.worker().state, "retired");
  assert.equal(state.workerPool!.leases[0].status, "released");
  assert.partialDeepStrictEqual(state.parentAlerts?.[0], {
    kind: "dispatch_failed", recipientId: f.root.id, taskId: "review", lastErrorCode: "BASE_BRANCH_NOT_FOUND",
  });
  assert.match(state.parentAlerts![0].frozenText!, /基准分支不存在.*baseBranch/);
  await f.runtime["scheduler"](f.paseo, scope.serverId).schedule(rootKey);
  assert.equal(attempts.mock.callCount(), 1);
  success(await f.runtime.mutateSwarmPool(f.paseo, f.root, { ...scope, action: "cancel_task", operationId: "cancel",
    taskId: "review", expectedVersion: f.state().board.tasks[0].version }));
  await f.plan({ operationId: "retry", pool: pool(1), tasks: [
    { ...task("review-main"), isolation: "worktree", baseBranch: "main" },
  ] });
  assert.equal(attempts.mock.callCount(), 2);
  assert.partialDeepStrictEqual(attempts.mock.calls[1].arguments[0].source, { refName: "refs/heads/main" });
  assert.equal(f.state().workerDispatchJobs?.at(-1)?.phase, "queued");
  assert.equal(f.create.mock.callCount(), 1);
});

for (const path of ["scheduler", "claim_next"]) {
  test("worktree first claims match all four branches out of order via " + path, async t => {
    const f = await worktreeFixture(t, "running");
    const ids = ["schema", "service", "api", "docs"];
    await f.plan({ operationId: "start", pool: pool(4), tasks: ids.map((id, i) => ({
      ...task(id), priority: 9 - i, isolation: "worktree",
    })) });
    assert.equal(f.create.mock.callCount(), 4);
    assert.deepEqual(f.state().workerDispatchJobs?.map(job => job.errorCode ?? job.phase), ids.map(() => "queued"));
    assert.equal(f.state().board.claims?.length ?? 0, 0);
    for (const i of [2, 3, 1, 0]) {
      if (path === "claim_next") await f.pull(i);
      else {
        f.agent(i).status = "idle";
        await f.runtime["scheduler"](f.paseo, scope.serverId).schedule(rootKey);
      }
      const claim = f.state().board.claims?.find(c => c.workerId === f.worker(i).workerId);
      assert.ok(claim);
      assert.equal(f.workspaces.get(claim.workspaceId)?.branch, "swarm-" + claim.taskId + "-" + claim.workerId.slice(0, 8));
    }
    assert.equal(f.state().board.claims?.length, 4);
  });
}

test("worktree first claims leave a failed worker's task available to another resident", async t => {
  const f = await worktreeFixture(t, "running");
  rejectMissingBase(t, f);
  await f.plan({ operationId: "start", pool: pool(2), tasks: [
    { ...task("missing"), priority: 9, isolation: "worktree", baseBranch: "missing" },
    { ...task("ready"), priority: 8, isolation: "worktree", baseBranch: "main" },
  ] });
  assert.equal(f.worker(0).state, "retired");
  const first = await f.pull(1);
  assert.equal(first.taskId, "ready");
  await f.done(first);
  const second = await f.pull(1);
  assert.equal(second.taskId, "missing");
  await f.done(second);
  assert.ok(f.state().board.tasks.every(item => item.status === "done"));
});

test("worktree first claims can take another worker's task in the same pass when its worker is busy", async t => {
  const f = await worktreeFixture(t, "running");
  await f.plan({ operationId: "start", pool: pool(3), tasks: [
    { ...task("holder"), priority: 9, isolation: "worktree", resources: ["db"] },
    { ...task("waiting"), priority: 8, isolation: "worktree", resources: ["db"] },
    { ...task("available"), priority: 7, isolation: "worktree" },
  ] });
  f.agent(0).status = "idle";
  f.agent(1).status = "idle";
  await f.runtime["scheduler"](f.paseo, scope.serverId).schedule(rootKey);
  assert.equal(f.worker(0).assignment?.taskId, "holder");
  assert.equal(f.worker(1).assignment?.taskId, "available");
  assert.equal(f.worker(2).assignment, null);
  const holder = f.state().board.claims!.find(claim => claim.taskId === "holder")!;
  f.agent(0).status = "running";
  await f.done(holder);
  assert.equal((await f.pull(2)).taskId, "waiting");
});

test("worktree first claims fall back on a resource conflict and later claims follow priority", async t => {
  const f = await worktreeFixture(t, "running");
  await f.plan({ operationId: "start", pool: pool(2), tasks: [
    { ...task("holder"), priority: 9, isolation: "worktree", resources: ["db"] },
    { ...task("waiting"), priority: 8, isolation: "worktree", resources: ["db"] },
    { ...task("fallback"), priority: 1, isolation: "worktree" },
  ] });
  const holder = await f.pull(0);
  const fallback = await f.pull(1);
  assert.equal(fallback.taskId, "fallback");
  await f.done(holder);
  await f.done(fallback);
  await f.plan({ operationId: "more", pool: [], tasks: [
    { ...task("urgent"), priority: 9, isolation: "worktree" },
  ] });
  assert.equal((await f.pull(1)).taskId, "urgent");
});

for (const existing of [false, true]) {
  test("worktree first claims keep explicit branch and workspace selection, existing=" + existing, async t => {
    const f = await worktreeFixture(t, "running");
    const branchName = "feature/Custom_Name";
    if (existing) await f.create({ source: { kind: "worktree", action: "branch-off", branchName, cwd: f.root.cwd } });
    await f.plan({ operationId: "start", pool: pool(1), tasks: [
      { ...task("planned"), isolation: "worktree", branchName, ...(existing && { existingWorkspaceId: "tree" }) },
    ] });
    await f.plan({ operationId: "more", pool: [], tasks: [
      { ...task("urgent"), priority: 9, isolation: "worktree" },
    ] });
    assert.equal(f.create.mock.callCount(), 1);
    assert.equal(f.tree().branch, branchName);
    const first = await f.pull();
    assert.equal(first.taskId, "urgent");
    await f.done(first);
    assert.partialDeepStrictEqual(await f.pull(), { taskId: "planned", workspaceId: "tree" });
  });
}

test("a resident titles its worktree even when the session already matches, then follows claims and keeps the last idle title", async t => {
  const f = await worktreeFixture(t);
  const first = await f.start();
  assert.equal(first.workspaceId, "tree");
  assert.deepEqual(f.sessions, []);
  assert.equal(f.tree().title, f.agent().title);
  assert.deepEqual(f.tree().metadata[titleKey], [f.agent().title]);
  assert.equal(f.tree().branch, "swarm-fix-resume-" + first.workerId.slice(0, 8));
  assert.equal(Object.hasOwn(f.create.mock.calls[0].arguments[0], "title"), false);
  const next = await f.handoff(first);
  await f.done(next);
  await setImmediate();
  assert.deepEqual(f.sessions, ["[backend] Review next"]);
  assert.deepEqual(f.setTitle.mock.calls.map(call => call.arguments), [
    ["tree", "[backend] Review fix-resume"], ["tree", f.sessions[0]],
  ]);
  assert.equal(f.tree().title, f.sessions[0]);
});

for (const [taskId, slug] of [
  ["a".repeat(80), "a".repeat(35)],
  ["b".repeat(34) + "-end", "b".repeat(34)],
  ["__Fix___API--V2_", "fix-api-v2"],
  ["修复恢复", "backend"],
]) {
  test("resident branch preserves the worker suffix for " + taskId, async t => {
    const f = await worktreeFixture(t);
    const claim = await f.start(taskId);
    assert.equal(f.tree().branch, "swarm-" + slug + "-" + claim.workerId.slice(0, 8));
    assert.ok(f.tree().branch.length <= 50);
  });
}

test("restart recovers the generated branch after losing the create response without creating a second tree", async t => {
  const f = await worktreeFixture(t);
  f.paseo.workspaces.create = async input => {
    await f.create(input);
    throw new Error("response lost");
  };
  await f.plan({ operationId: "start", pool: pool(1), tasks: [{ ...task("fix-resume"), isolation: "worktree" }] });
  const job = f.state().workerDispatchJobs![0];
  assert.equal(job.phase, "outcome_unknown");
  assert.equal(job.branchName, f.tree().branch);
  await f.restart();
  success(await f.board({ action: "read" }));
  await f.runtime["dispatcher"](f.paseo, scope.serverId).recoverWorkers(f.state());
  const recovered = f.state().workerDispatchJobs![0];
  assert.equal(recovered.phase, "queued");
  assert.equal(recovered.branchName, job.branchName);
  assert.equal(recovered.targetWorkspaceId, "tree");
  assert.equal(f.create.mock.callCount(), 1);
});

for (const title of ["[backend] Review next", "[backend] 我的清单", "Personal notes", "[frontend] Other", null]) {
  test("resident skips a matching or protected worktree title " + (title ?? "without a receipt"), async t => {
    const f = await worktreeFixture(t);
    const first = await f.start("one", "feature/Custom_Name");
    assert.equal(f.tree().branch, "feature/Custom_Name");
    f.tree().title = title;
    if (title === null) f.tree().metadata = {};
    f.setTitle.mock.resetCalls();
    f.setMetadata.mock.resetCalls();
    await f.handoff(first);
    assert.deepEqual(f.sessions, ["[backend] Review next"]);
    assert.equal(f.setTitle.mock.callCount(), 0);
    assert.equal(f.setMetadata.mock.callCount(), 0);
  });
}

for (const manual of [true, false]) {
  test("worktree title ownership survives restart, custom title=" + manual, async t => {
    const f = await worktreeFixture(t);
    const first = await f.start("one");
    if (manual) f.tree().title = "[backend] 我的清单";
    await f.restart();
    success(await f.board({ action: "read" }));
    await f.handoff(first);
    assert.equal(f.tree().title, manual ? "[backend] 我的清单" : "[backend] Review next");
    assert.deepEqual(f.tree().metadata[titleKey], [manual ? "[backend] Review one" : "[backend] Review next"]);
    assert.equal(f.setMetadata.mock.callCount(), manual ? 1 : 3);
    assert.equal(f.setTitle.mock.callCount(), manual ? 1 : 2);
  });
}

test("a previous automatic title restored by the user survives restart and another claim", async t => {
  const f = await worktreeFixture(t);
  const first = await f.start("one", undefined, ["last"]);
  const second = await f.handoff(first);
  assert.equal(f.tree().title, "[backend] Review next");
  await f.paseo.workspaces.ref("tree").setTitle("[backend] Review one");
  await f.restart();
  success(await f.board({ action: "read" }));
  await f.done(second);
  await f.pull();
  await setImmediate();
  assert.equal(f.tree().title, "[backend] Review one");
  assert.equal(f.setTitle.mock.callCount(), 3);
});

test("a late pre-restart title remains managed after the next rename fails", async t => {
  const f = await worktreeFixture(t);
  const first = await f.start("one", undefined, ["third", "last"]);
  let queuedTitle!: string;
  f.setTitle.mock.mockImplementationOnce(async (_, title) => {
    queuedTitle = title;
    throw new Error("connection lost after queueing");
  });
  const second = await f.handoff(first);
  assert.equal(queuedTitle, "[backend] Review next");
  await f.restart();
  success(await f.board({ action: "read" }));
  f.setTitle.mock.mockImplementationOnce(async () => {
    f.tree().title = queuedTitle;
    throw new Error("title unavailable");
  });
  await f.done(second);
  const third = await f.pull();
  await setImmediate();
  assert.equal(f.tree().title, queuedTitle);
  assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review one", queuedTitle, "[backend] Review third"]);
  await f.done(third);
  await f.pull();
  await setImmediate();
  assert.equal(f.tree().title, "[backend] Review last");
  assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review last"]);
});

for (const restart of [false, true]) {
  test("a manual rename during the metadata write survives later claims, restart=" + restart, async t => {
    const f = await worktreeFixture(t);
    const first = await f.start("one", undefined, ["last"]);
    if (restart) {
      await f.restart();
      success(await f.board({ action: "read" }));
    }
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    f.setMetadata.mock.mockImplementationOnce(async (_, patch) => {
      Object.assign(f.tree().metadata, patch);
      await pending;
    });
    const second = await f.handoff(first);
    assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review one", "[backend] Review next"]);
    await f.paseo.workspaces.ref("tree").setTitle("[backend] 我的清单");
    release();
    await setImmediate();
    assert.equal(f.tree().title, "[backend] 我的清单");
    await f.done(second);
    await f.pull();
    await setImmediate();
    assert.equal(f.tree().title, "[backend] 我的清单");
    assert.equal(f.setTitle.mock.callCount(), 2);
  });
}

for (const failure of ["throws", "times out"]) {
  test("the next claim retries when the worktree title recheck " + failure, async t => {
    const f = await worktreeFixture(t);
    const first = await f.start("one", undefined, ["last"]);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ref = f.paseo.workspaces.ref;
    f.paseo.workspaces.ref = id => {
      const handle = ref(id);
      const setMetadata = handle.setMetadata;
      handle.setMetadata = async patch => {
        await setMetadata(patch);
        handle.refresh = async () => {
          if (failure === "throws") throw new Error("workspace unavailable");
          return new Promise<never>(() => {});
        };
      };
      return handle;
    };
    const second = await f.handoff(first);
    f.paseo.workspaces.ref = ref;
    t.mock.timers.tick(2_001);
    await setImmediate();
    assert.equal(f.setMetadata.mock.callCount(), 2);
    assert.equal(f.setTitle.mock.callCount(), 1);
    assert.equal(f.tree().title, "[backend] Review one");
    await f.done(second);
    await f.pull();
    await setImmediate();
    assert.equal(f.tree().title, "[backend] Review last");
  });
}

test("clearing a worktree title lets the next claim name it again", async t => {
  const f = await worktreeFixture(t);
  const first = await f.start("one");
  f.tree().title = "";
  await f.handoff(first);
  assert.equal(f.tree().title, "[backend] Review next");
  assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review next"]);
});

test("a failed worktree title record prevents the title write and allows a later claim", async t => {
  const f = await worktreeFixture(t);
  f.setMetadata.mock.mockImplementationOnce(async () => { throw new Error("metadata unavailable"); });
  const first = await f.start();
  assert.equal(f.setTitle.mock.callCount(), 0);
  assert.equal(f.tree().title, null);
  await f.handoff(first);
  assert.equal(f.tree().title, "[backend] Review next");
  assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review next"]);
});

test("a failed worktree rename leaves the previous title eligible for the following claim", async t => {
  const f = await worktreeFixture(t);
  const first = await f.start("one", undefined, ["last"]);
  f.setTitle.mock.mockImplementationOnce(async () => { throw new Error("title unavailable"); });
  const second = await f.handoff(first);
  assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review one", "[backend] Review next"]);
  assert.equal(f.tree().title, "[backend] Review one");
  await f.done(second);
  await f.pull();
  await setImmediate();
  assert.equal(f.tree().title, "[backend] Review last");
  assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review last"]);
});

test("a failed title record cleanup keeps four distinct titles and allows a later rename", async t => {
  const f = await worktreeFixture(t);
  const first = await f.start("one", undefined, ["last"]);
  const one = "[backend] Review one";
  const next = "[backend] Review next";
  const last = "[backend] Review last";
  f.tree().metadata[titleKey] = ["old", one, "queued", last];
  f.setMetadata.mock.mockImplementationOnce(async () => {
    throw new Error("cleanup unavailable");
  }, f.setMetadata.mock.callCount() + 1);
  const second = await f.handoff(first);
  assert.equal(f.tree().title, next);
  assert.deepEqual(f.tree().metadata[titleKey], [one, "queued", last, next]);
  await f.done(second);
  await f.pull();
  await setImmediate();
  assert.deepEqual(f.setMetadata.mock.calls.at(-2)!.arguments[1][titleKey], [one, "queued", next, last]);
  assert.equal(f.tree().title, last);
  assert.deepEqual(f.tree().metadata[titleKey], [last]);
});

test("a delayed worktree rename follows the latest claim even after it finishes", async t => {
  const f = await worktreeFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.setTitle.mock.mockImplementationOnce(async (_, title) => {
    await pending;
    f.tree().title = title;
    return { title };
  });
  const first = await f.start("one");
  t.mock.timers.tick(2_001);
  const second = await f.handoff(first);
  await f.done(second);
  assert.equal(f.tree().title, null);
  release();
  await setImmediate();
  assert.equal(f.tree().title, "[backend] Review next");
  assert.deepEqual(f.tree().metadata[titleKey], ["[backend] Review next"]);
});

for (const stalled of ["setTitle", "setMetadata"]) {
  test("a timed out " + stalled + " holds the worktree queue while claims and session titles advance", async t => {
    const f = await worktreeFixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    if (stalled === "setMetadata") {
      f.setMetadata.mock.mockImplementationOnce(async (_, patch) => {
        await pending;
        Object.assign(f.tree().metadata, patch);
      });
    } else {
      f.setTitle.mock.mockImplementationOnce(async (_, title) => {
        await pending;
        f.tree().title = title;
        return { title };
      });
    }
    const first = await f.start("one", undefined, ["last"]);
    t.mock.timers.tick(2_001);
    await setImmediate();
    const second = await f.handoff(first);
    await f.done(second);
    const last = await f.pull();
    await setImmediate();
    assert.equal(last.taskId, "last");
    assert.deepEqual(f.sessions, ["[backend] Review next", "[backend] Review last"]);
    assert.equal(f.setTitle.mock.callCount(), stalled === "setTitle" ? 1 : 0);
    assert.equal(f.setMetadata.mock.callCount(), 1);
    const ref = t.mock.method(f.paseo.workspaces, "ref");
    release();
    await setImmediate();
    assert.equal(ref.mock.calls.filter(call => call.arguments[0] === "tree").length, 1);
    assert.equal(f.setMetadata.mock.callCount(), 3);
    assert.equal(f.setTitle.mock.callCount(), stalled === "setTitle" ? 2 : 1);
    assert.equal(f.tree().title, "[backend] Review last");
  });
}

test("the main checkout stays untouched even with receipt metadata", async t => {
  const f = await worktreeFixture(t);
  const first = await f.start();
  f.tree().workspaceKind = "directory";
  f.tree().title = null;
  f.setTitle.mock.resetCalls();
  f.runtime["syncWorkerTitle"](f.paseo, scope.serverId, f.root.id, first);
  await setImmediate();
  assert.equal(f.setTitle.mock.callCount(), 0);
});

test("the Root workspace stays untouched even if it is a Swarm worktree", async t => {
  const f = await fixture(t, 16, async () => {});
  Object.assign(f.workspaces.get(scope.workspaceId)!, {
    workspaceKind: "worktree", metadata: { [SWARM_WORKSPACE_RECEIPT_KEY]: "receipt" },
  });
  await f.plan({ operationId: "start", pool: pool(1), tasks: [task("one")] });
  await f.pull();
  await setImmediate();
  assert.equal(f.setTitle.mock.callCount(), 0);
});

for (const failure of ["throws", "never settles"]) {
  test("claim and session rename proceed when worktree setTitle " + failure, async t => {
    const f = await worktreeFixture(t);
    f.setTitle.mock.mockImplementation((_, title) => {
      if (failure === "throws") throw new Error("host unavailable");
      return new Promise<{ title: string }>(resolve => { t.after(() => resolve({ title })); });
    });
    const first = await f.start();
    await f.handoff(first);
    assert.deepEqual(f.sessions, ["[backend] Review next"]);
    assert.ok(f.setTitle.mock.callCount() > 0);
  });
}

for (const poolEnabled of [false, true]) {
  for (const [cause, retry, reason, guidance] of [
    ["busy", "read", "WORKSPACE_BUSY", /还有成员在工作.*空闲后再提交.*去掉 existingWorkspaceId.*空闲的成员接手/],
    ["archived", "no", "WORKSPACE_UNAVAILABLE", /已归档.*换用/],
    ["missing", "no", "WORKSPACE_UNAVAILABLE", /不存在.*existingWorkspaceId/],
    ["parent", "no", "PARENT_MISMATCH", /不属于当前指挥.*选择/],
    ["branch", "no", "BRANCH_MISMATCH", /分支.*不符.*branchName.*baseBranch/],
    ["timeout", "same", "WORKSPACE_UNAVAILABLE", /暂时无法核对.*原样重试.*operationId/],
  ] as const) {
    test("plan identifies the rejected workspace in a batch: " + cause + ", pool=" + poolEnabled, async t => {
      const f = await fixture(t);
      f.settings.swarmMode.poolEnabled = poolEnabled;
      const tree = join(f.root.cwd, "tree");
      const workspace = { id: "ws-review", workspaceDirectory: tree, workspaceKind: "worktree", projectId: "project",
        parentWorkspaceId: cause === "parent" ? "other" : scope.workspaceId, branch: "topic", metadata: {},
        archived: cause === "archived" };
      if (cause !== "missing") f.workspaces.set(workspace.id, workspace);
      if (cause === "busy") {
        execFileSync("git", ["init", "-q", "-b", "main", f.root.cwd]);
        execFileSync("git", ["worktree", "add", "--orphan", "-b", "topic", tree], { cwd: f.root.cwd, stdio: "pipe" });
        f.rows.set("writer", { ...f.root, id: "writer", cwd: tree, workspaceId: workspace.id, status: "running" });
      }
      if (cause === "timeout") {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const ref = f.paseo.workspaces.ref.bind(f.paseo.workspaces);
        t.mock.method(f.paseo.workspaces, "ref", (id: string) => {
          const handle = ref(id);
          if (id === workspace.id) handle.refresh = () => {
            queueMicrotask(() => t.mock.timers.tick(3000));
            return new Promise<never>(() => {});
          };
          return handle;
        });
      }
      const agent = { ...f.root, parentAgentId: null, title: null, background: false, metadata: {} };
      const result = await createSwarmPlanTool(f.runtime).execute({
        operationId: "batch", ...(poolEnabled && { pool: [] }), tasks: [
          task("first"), { ...task("review-docs"), isolation: "worktree", existingWorkspaceId: workspace.id,
            branchName: cause === "branch" ? "unexpected" : "topic" },
        ],
      }, { agent, paseo: f.paseo, notifications, signal: new AbortController().signal });
      assert.ok(result.isError && result.text);
      const error = SwarmFailureSchema.parse(result.structuredContent);
      assert.deepEqual(JSON.parse(result.text.split("\n\n")[1]), error);
      assert.partialDeepStrictEqual(error, { ok: false, code: "INVALID_WORKSPACE", retry });
      assert.equal(error.issues?.[0].field, "tasks.1.existingWorkspaceId");
      assert.ok(error.issues[0].reason.startsWith(reason));
      assert.ok(error.hint);
      assert.match(error.hint, /review-docs.*ws-review/);
      assert.match(error.hint, guidance);
      assert.equal(f.state()?.board.tasks.length ?? 0, 0);
    });
  }
}

test("pool tool errors identify each public CAS source without disclosing another worker's state", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", tasks: [task("one"), task("two")], pool: pool(1) });
  const tool = createSwarmBoardTool(f.runtime);
  const context = { paseo: f.paseo, notifications, signal: new AbortController().signal };
  const root = { ...f.root, parentAgentId: null, title: null, background: false, metadata: {} };
  const worker = { ...f.agent(), parentAgentId: root.id, title: null, background: false, metadata: {} };
  async function error(input: unknown) {
    const result = await tool.execute(input, { ...context, agent: worker });
    assert.ok(result.text);
    assert.ok(result.isError, result.text);
    assert.deepEqual(JSON.parse(result.text.split("\n\n")[1]), result.structuredContent);
    return result.structuredContent;
  }
  const stale = { operationId: "stale", expectedVersion: 999 };
  const planError = await createSwarmPlanTool(f.runtime).execute({ ...stale, pool: pool(2) }, { ...context, agent: root });
  assert.partialDeepStrictEqual(planError.structuredContent, { code: "VERSION_CONFLICT", retry: "read",
    expected: { name: "poolVersion", current: f.state().workerPool!.poolVersion }, currentStatus: "active" });
  assert.partialDeepStrictEqual(await error({ ...stale, action: "claim_next" }), {
    code: "VERSION_CONFLICT", retry: "read", expected: { name: "workerVersion", current: f.worker().workerVersion },
    currentStatus: f.worker().state,
  });
  const claim = await f.pull();
  const { taskId, claimId } = claim;
  const version = f.state().board.tasks[0].version;
  assert.notEqual(claim.version, version);
  const busy = await error({ ...stale, action: "claim_next", expectedVersion: f.worker().workerVersion });
  assert.partialDeepStrictEqual(busy, { code: "WORKER_BUSY", retry: "read" });
  assert.match(JSON.stringify(busy), /claimId/);
  for (const command of [
    { action: "update", status: "in_progress" }, { action: "update", status: "done", next: true, evidence: "ok" },
    { action: "post_tasks", tasks: [{ roleId, title: "test", goal: "verify" }] },
    { action: "propose_tasks", tasks: [{ roleId, title: "test", goal: "verify" }] },
  ]) {
    assert.partialDeepStrictEqual(await error({ ...command, ...stale, taskId, claimId }), {
      code: "VERSION_CONFLICT", retry: "read", expected: { name: "claimVersion", current: claim.version },
      currentStatus: claim.status,
    });
  }
  const post = { ...stale, action: "post", messageKind: "finding", body: "test" };
  assert.partialDeepStrictEqual(await error(post), { code: "VERSION_CONFLICT", retry: "read",
    expected: { name: "taskVersion", current: version }, currentStatus: f.state().board.tasks[0].status });
  const hidden = await error({ ...post, taskId: "two" });
  assert.deepEqual(hidden, await error({ ...post, taskId: "absent" }));
  assert.doesNotMatch(JSON.stringify(hidden), /expected|currentStatus|latestTask/);
  const update = { ...stale, action: "update", status: "in_progress", claimId: "other" };
  assert.deepEqual(await error({ ...update, taskId: "two" }), await error({ ...update, taskId: "absent" }));
  const mention = { ...post, expectedVersion: undefined, messageKind: "mention", toTaskId: "two" };
  const unavailable = await error(mention);
  assert.partialDeepStrictEqual(unavailable, { code: "INVALID_TARGET", retry: "read" });
  assert.match(JSON.stringify(unavailable), /finding.*指挥/);
  assert.deepEqual(unavailable, await error({ ...mention, toTaskId: "absent" }));
  await f.done(claim);
  const ended = await tool.execute({ ...mention, toTaskId: taskId }, { ...context, agent: root });
  assert.partialDeepStrictEqual(ended.structuredContent, { code: "INVALID_TARGET", retry: "read" });
  assert.match(JSON.stringify(ended.structuredContent), /finding/);
});

test("commander read indexes 128 large tasks and fetches one full task on demand", async t => {
  const f = await fixture(t);
  const goal = "g".repeat(2048);
  for (let batch = 0; batch < 4; batch++) {
    const tasks = Array.from({ length: 32 }, (_, i) => ({ ...task("task-" + (batch * 32 + i)), goal }));
    await f.plan({ operationId: "batch-" + batch, tasks, pool: [] });
  }
  const index = success(await f.board({ action: "read", includeCompleted: true }));
  assert.ok("tasks" in index);
  assert.equal(index.tasks.length, 128);
  const chars = JSON.stringify(index).length;
  t.diagnostic("128 tasks, 2048 characters per goal, " + chars + " characters in index response");
  assert.ok(chars < 20_000, String(chars));
  assert.match(index.taskDetailHint!, /taskId/);
  const pending = success(await f.board({ action: "read" }));
  assert.ok("tasks" in pending);
  assert.match(pending.taskDetailHint!, /includeCompleted:true/);
  for (const row of index.tasks) {
    for (const key of ["goal", "evidence", "claims", "participations", "settlementSummary", "writePaths"]) {
      assert.ok(!(key in row), key);
    }
  }
  const detail = success(await f.board({ action: "read", taskId: "task-127" }));
  assert.partialDeepStrictEqual(detail, { tasks: [{ taskId: "task-127", goal, writePaths: [] }] });
});

for (const collaborative of [false, true]) {
  test("worker read exposes only direct dependencies and one claim, collaborative=" + collaborative, async t => {
    const f = await fixture(t);
    await f.plan({ operationId: "deps", pool: pool(2), tasks: [
      task("ancestor"), { ...task("first"), dependsOn: ["ancestor"] }, task("second"),
      { ...task("ship"), dependsOn: ["first", "second"], ...(collaborative && {
        claimMode: "collaborative", settlement: "all", maxParticipants: 2,
      }) },
    ] });
    for (let i = 0; i < 3; i++) {
      const claim = await f.pull();
      const { taskId } = claim;
      const expectedVersion = f.state().board.tasks.find(row => row.taskId === taskId)!.version;
      for (const kind of ["finding", "blocker", "evidence", "contract"]) {
        success(await f.board({ action: "post", messageKind: kind, taskId, expectedVersion,
          operationId: kind + taskId, body: kind + " from " + taskId,
          ...(kind === "contract" && { contractKey: "api-" + taskId }) }, f.agent()));
      }
      await f.done(claim);
    }
    const claim = await f.pull(1);
    assert.equal(claim.taskId, "ship");
    const note = "building artifacts";
    success(await f.board({ action: "update", status: "in_progress", operationId: "start", taskId: "ship",
      expectedVersion: claim.version, claimId: claim.claimId, summary: note }, f.agent(1)));
    for (const input of [{}, { taskId: "ship" }]) {
      const result = success(await f.board({ action: "read", ...input }, f.agent(1)));
      assert.ok("tasks" in result && result.dependencies);
      assert.equal(result.claim?.claimId, claim.claimId);
      assert.ok(!("claims" in result.tasks[0]));
      assert.equal(JSON.stringify(result).split(note).length, 2);
      assert.deepEqual(result.dependencies.map(row => row.taskId), ["first", "second"]);
      for (const row of result.dependencies) {
        assert.equal(row.evidence, "verified " + row.taskId);
        assert.deepEqual(row.messages.map(message => message.body),
          ["finding", "blocker", "evidence", "contract"].map(kind => kind + " from " + row.taskId));
      }
      assert.doesNotMatch(JSON.stringify(result), /from ancestor|verified ancestor/);
    }
    const hidden = success(await f.board({ action: "read", taskId: "ancestor" }, f.agent(1)));
    assert.partialDeepStrictEqual(hidden, { tasks: [], messages: [] });
    assert.ok(!("dependencies" in hidden));
    const upstream = success(await f.board({ action: "read", taskId: "first" }, f.agent(1)));
    assert.ok("tasks" in upstream && !("dependencies" in upstream));
    assert.partialDeepStrictEqual(upstream.tasks[0], { taskId: "first", evidence: "verified first" });
    assert.equal(upstream.messages.length, 4);
    assert.doesNotMatch(JSON.stringify(upstream), /ancestor|verified second/);
    const commander = success(await f.board({ action: "read", taskId: "ship" }));
    assert.ok("tasks" in commander);
    assert.equal(JSON.stringify(commander).split(note).length, 2);
    assert.ok(!("dependencies" in commander));
  });
}

test("both dependency reads enforce the same frozen recipient and claim for each kind", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "deps", pool: pool(2), tasks: [
    task("api"), { ...task("ship"), dependsOn: ["api"] },
  ] });
  const source = await f.pull();
  const post = async (kind: string, body: string, toAgentId?: string) => {
    const row = f.state().board.tasks[0];
    success(await f.board({ action: "post", messageKind: kind, operationId: body,
      taskId: row.taskId, expectedVersion: row.version, body, toAgentId,
      ...(kind === "contract" && { contractKey: "api-spec" }) }, row.status === "done" ? f.root : f.agent()));
  };
  for (const kind of ["finding", "evidence", "blocker", "mention"]) {
    await post(kind, "private-" + kind, f.root.id);
  }
  await post("contract", "private-contract");
  await post("contract", "open-contract");
  await post("finding", "open-finding");
  await f.done(source);
  const next = await f.pull(1);
  await post("evidence", "direct-evidence", f.agent(1).id);
  await post("finding", "previous-claim", f.agent(1).id);
  // Older snapshots can contain addressed contracts. Use two versions of
  // the same key so a matching key alone cannot authorize the private body.
  success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, state => {
    const board = structuredClone(state.board);
    board.messages.find(row => row.body === "private-contract")!.toAgentIds = [f.root.id];
    board.messages.find(row => row.body === "previous-claim")!.recipientBindings![0].claimId = "old";
    return { board };
  }));
  const read = async (taskId: string) => success(await f.board({ action: "read", taskId }, f.agent(1)));
  for (const view of [await read(next.taskId), await read("api")]) {
    const json = JSON.stringify(view);
    assert.doesNotMatch(json, /private-|previous-claim/);
    for (const body of ["open-finding", "open-contract", "direct-evidence"]) {
      assert.equal(json.split(body).length, 2, json);
    }
  }
});

test("a returning worker reads each upstream contract once with its new claim's permissions", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "deps", pool: pool(1), tasks: [
    task("api"), { ...task("ship"), dependsOn: ["api"], contractRefs: ["spec@2"] },
  ] });
  const source = await f.pull();
  const expectedVersion = f.state().board.tasks[0].version;
  success(await f.board({ action: "post", messageKind: "finding", taskId: "api", operationId: "direct",
    body: "private-finding", toAgentId: f.root.id, expectedVersion }, f.agent()));
  const extra = "unique-prefix" + "界".repeat(1800);
  success(await f.board({ action: "post", messageKind: "contract", contractKey: "extra",
    taskId: "api", operationId: "extra", contractValue: extra, expectedVersion }, f.agent()));
  for (const body of ["private-contract", "shared-contract"]) {
    success(await f.board({ action: "post", messageKind: "contract", contractKey: "spec",
      taskId: "api", operationId: body, body, expectedVersion }, f.agent()));
  }
  success(await f.board({ action: "resolve", resolution: "accept_contract", operationId: "accept",
    contractKey: "spec", expectedVersion: 2 }));
  await f.done(source);
  await f.pull();
  success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, state => {
    const board = structuredClone(state.board);
    board.messages.find(row => row.body === "private-contract")!.toAgentIds = [f.root.id];
    return { board };
  }));
  for (const taskId of [undefined, "ship", "api"]) {
    const result = success(await f.board({ action: "read", taskId }, f.agent()));
    const json = JSON.stringify(result);
    assert.doesNotMatch(json, /private-/);
    assert.equal(json.split("shared-contract").length, 2);
    assert.equal(json.split("unique-prefix").length, 2);
    assert.ok(json.includes(extra));
  }
  // The proposal preview is already in the handoff. Charging for it again
  // would force a second page even though all visible rows fit.
  for (let i = 0; i < 3; i++) {
    success(await f.board({ action: "post", messageKind: "finding", taskId: "ship",
      operationId: "note-" + i, body: i + "界".repeat(1350), expectedVersion: f.state().board.tasks[1].version }, f.agent()));
  }
  const all = success(await f.board({ action: "read", limit: 40 }, f.agent()));
  assert.ok("contracts" in all);
  assert.ok(Buffer.byteLength(JSON.stringify({ messages: all.messages, contracts: all.contracts })) <= 16 * 1024);
  const page = success(await f.board({ action: "read" }, f.agent()));
  assert.ok("messages" in page);
  assert.deepEqual(page.messages.map(row => row.messageId), all.messages.map(row => row.messageId));
});

test("dependency reads page retained contracts after both proposals leave the message ring", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "deps", pool: pool(2), tasks: [
    task("api"), { ...task("ship"), dependsOn: ["api"] },
  ] });
  const source = await f.pull();
  const start = f.state().board.revision;
  const older = "older interface " + "旧".repeat(3400);
  const body = "public interface " + "界".repeat(3400);
  success(await f.board({ action: "post", taskId: "api", operationId: "earlier",
    messageKind: "contract", contractKey: "earlier", contractValue: older,
    expectedVersion: f.state().board.tasks[0].version }, f.agent()));
  success(await f.board({ action: "post", taskId: "api", operationId: "contract",
    messageKind: "contract", contractKey: "spec", contractValue: body,
    expectedVersion: f.state().board.tasks[0].version }, f.agent()));
  await f.done(source);
  await f.pull(1);
  const { rootCommanderId, serverId, runId, generation } = f.state().board;
  const actor = { rootCommanderId, serverId, runId, generation, agentId: rootCommanderId, roleId: "commander", bound: true };
  success(await f.runtime["store"].mutateRoot(serverId, rootCommanderId, state => {
    let board = state.board;
    for (let i = 0; i <= MAX_SWARM_MESSAGES; i++) {
      board = success(postSwarmMessage(board, { actor, operationId: "post-" + i, nowMs: Date.now(),
        summary: "progress", body: "progress " + i, kind: "finding" })).board;
    }
    return { board };
  }));
  assert.ok(f.state().board.messages.every(row => row.kind !== "contract"));
  const own = success(await f.board({ action: "read", taskId: "ship" }, f.agent(1)));
  assert.partialDeepStrictEqual(own, { dependencies: [{ taskId: "api", messages: [{ kind: "contract", body }] }] });
  const tool = createSwarmBoardTool(f.runtime);
  const agent = { ...f.agent(1), parentAgentId: f.root.id, title: null, background: false, metadata: {} };
  const query = { action: "read", taskId: "api" };
  const read = (page = {}) => tool.execute({ ...query, ...page }, {
    agent, paseo: f.paseo, notifications, signal: new AbortController().signal,
  });
  const detail = await read();
  assert.partialDeepStrictEqual(detail.structuredContent, {
    contracts: [{ contractKey: "spec", body }], messages: [],
    omittedOlderMessages: 0, omittedOlderContracts: 1, hasOlderMessages: true,
  });
  const hint = detail.text?.split("\n")[0].match(/0 条消息、1 份契约.*beforeRevision:(\d+)/);
  assert.ok(hint);
  const previous = await read({ beforeRevision: Number(hint[1]) });
  assert.partialDeepStrictEqual(previous.structuredContent, {
    contracts: [{ contractKey: "earlier", body: older }], messages: [], hasOlderMessages: false,
  });
  assert.doesNotMatch(previous.text!, /omittedOlderContracts|beforeRevision:/);

  const first = success(await f.board({ ...query, sinceRevision: start }, f.agent(1)));
  assert.ok("contracts" in first);
  assert.deepEqual(first.contracts.map(row => row.body), [older]);
  assert.equal(first.nextRevision, first.contracts[0].revision);
  const next = await read({ sinceRevision: first.nextRevision });
  assert.partialDeepStrictEqual(next.structuredContent, { contracts: [{ body }], nextRevision: f.state().board.revision });

  for (const operationId of ["note-1", "note-2"]) {
    success(await f.board({ action: "post", taskId: "api", operationId, messageKind: "finding", body: operationId,
      expectedVersion: f.state().board.tasks[0].version }));
  }
  const mixed = await read({ limit: 1 });
  assert.partialDeepStrictEqual(mixed.structuredContent, { messages: [{ body: "note-2" }], contracts: [],
    omittedOlderMessages: 1, omittedOlderContracts: 2, hasOlderMessages: true });
  assert.match(mixed.text!.split("\n")[0], /1 条消息、2 份契约.*beforeRevision:\d+/);
});

for (const count of [3, 6]) {
  test("preserve dependency evidence up to 24 KiB and retrieve a full submission by ID, count=" + count, async t => {
    const f = await fixture(t);
    const dependsOn = Array.from({ length: count }, (_, i) => "dep-" + i);
    const evidence = (taskId: string) => taskId + "中".repeat(1490);
    await f.plan({ operationId: "start", pool: pool(1), tasks: [
      ...dependsOn.map(task), { ...task("ship"), dependsOn },
    ] });
    for (const taskId of dependsOn) {
      const claim = await f.pull();
      const version = f.state().board.tasks.find(row => row.taskId === taskId)!.version;
      success(await f.board({ action: "post", messageKind: "finding", operationId: "post-" + taskId,
        taskId, expectedVersion: version, body: "older message" }, f.agent()));
      success(await f.board({ action: "update", status: "done", operationId: "finish-" + taskId,
        taskId, claimId: claim.claimId, expectedVersion: claim.version, evidence: evidence(taskId) }, f.agent()));
    }
    await f.pull();
    const result = success(await f.board({ action: "read", taskId: "ship" }, f.agent()));
    assert.ok("tasks" in result && result.dependencies);
    assert.ok(Buffer.byteLength(result.dependencies.map(row => row.evidence).join("")) <= 24 * 1024);
    assert.deepEqual(result.dependencies.map(row => row.taskId), dependsOn);
    for (const row of result.dependencies) {
      assert.partialDeepStrictEqual(row, { messages: [], omittedOlderMessages: 1, status: "done", title: "Review " + row.taskId });
      if (count === 3) {
        assert.equal(row.evidence, evidence(row.taskId));
        assert.ok(!("evidenceTruncated" in row));
      } else {
        assert.ok(row.evidence?.startsWith(row.taskId));
        assert.ok("evidenceTruncated" in row && row.evidenceTruncated && "evidenceHint" in row && typeof row.evidenceHint === "string");
        assert.match(row.evidenceHint, /taskId/);
      }
    }
    const detail = success(await f.board({ action: "read", taskId: dependsOn[0] }, f.agent()));
    assert.partialDeepStrictEqual(detail, { tasks: [{ taskId: dependsOn[0], evidence: evidence(dependsOn[0]) }] });
  });
}

test("dependency and task reads identify permanently shortened evidence", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "deps", pool: pool(1), tasks: [task("api"), { ...task("ship"), dependsOn: ["api"] }] });
  await f.done(await f.pull());
  await f.pull();
  const state = f.state();
  const tasks = state.board.tasks.map(row => row.taskId === "api" ? { ...row, evidence: "verified\n…[Swarm 已精简]" } : row);
  success(await f.runtime["store"].saveState(state, { board: { ...state.board, tasks } }));
  const notice = { evidenceTruncated: true, evidenceHint: "交付证据原文已缩短。" };
  assert.partialDeepStrictEqual(success(await f.board({ action: "read" }, f.agent())), { dependencies: [notice] });
  assert.partialDeepStrictEqual(success(await f.board({ action: "read", taskId: "api" }, f.agent())), { tasks: [notice] });
  assert.partialDeepStrictEqual(success(await f.board({ action: "read", taskId: "api" })), { tasks: [notice] });
});

test("read keeps independently written contract titles and removes repeated prefixes", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: [], tasks: [task("api")] });
  for (const [contractKey, summary] of [["one", "API"], ["two", "Another title"]]) {
    success(await f.board({ action: "post", operationId: contractKey, taskId: "api", expectedVersion: 1,
      messageKind: "contract", contractKey, body: "API body", summary }));
  }
  const result = success(await f.board({ action: "read", taskId: "api" }));
  assert.ok("contracts" in result);
  assert.ok(!("title" in result.contracts[0]));
  assert.ok(!("summary" in result.messages[0]));
  assert.partialDeepStrictEqual(result.contracts[1], { title: "Another title", body: "API body" });
  assert.partialDeepStrictEqual(result.messages[1], { contractKey: "two", contractVersion: 1 });
  assert.ok(result.messages.every(message => !("body" in message)));
  assert.equal(JSON.stringify(result).split("API body").length, 3);
  assert.equal(JSON.stringify(result).split("Another title").length, 2);
});

test("contract pages count the full serialized content once and advance past an oversized revision", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: [], tasks: [task("api")] });
  const start = f.state().board.revision;
  for (let i = 0; i < 4; i++) {
    success(await f.board({ action: "post", messageKind: "contract", taskId: "api", expectedVersion: 1,
      operationId: "long-" + i, contractKey: "api-" + i, contractValue: i + "界".repeat(4000) }));
  }
  const read = async (input = {}) => {
    const result = success(await f.board({ action: "read", taskId: "api", ...input }));
    assert.ok("contracts" in result);
    return result;
  };
  const latest = await read();
  assert.deepEqual(latest.contracts.map(row => row.contractKey), ["api-3"]);
  assert.equal(latest.omittedOlderMessages, 3);
  assert.ok(Buffer.byteLength(JSON.stringify([latest.messages, latest.contracts])) <= 16 * 1024);
  assert.equal((await read({ beforeRevision: latest.firstReturnedRevision })).contracts[0].contractKey, "api-2");
  assert.equal((await read({ limit: 4 })).contracts.length, 4);
  const first = await read({ sinceRevision: start });
  assert.equal(first.contracts[0].contractKey, "api-0");
  assert.equal(first.nextRevision, start + 1);
  assert.equal((await read({ sinceRevision: first.nextRevision })).contracts[0].contractKey, "api-1");
  const before = f.state().board.revision;
  // Accepting a newer version moves all superseded versions to the same revision.
  for (let i = 0; i < 2; i++) {
    success(await f.board({ action: "post", messageKind: "contract", taskId: "api", expectedVersion: 1,
      operationId: "same-" + i, contractKey: "same", contractValue: i + "合".repeat(4000) }));
  }
  success(await f.board({ action: "resolve", resolution: "accept_contract", operationId: "accept",
    contractKey: "same", expectedVersion: 2 }));
  const oversized = await read({ sinceRevision: before + 2 });
  assert.equal(oversized.contracts.length, 2);
  assert.ok(Buffer.byteLength(JSON.stringify(oversized.contracts)) > 16 * 1024);
  assert.equal(oversized.nextRevision, before + 3);
});

test("sinceRevision advances past a single contract larger than 16 KiB", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: [], tasks: [task("api")] });
  const sinceRevision = f.state().board.revision;
  const title = "题".repeat(1500);
  const body = "合".repeat(4096);
  success(await f.board({ action: "post", messageKind: "contract", taskId: "api", expectedVersion: 1,
    operationId: "large", contractKey: "large", summary: title, contractValue: body }));
  success(await f.board({ action: "post", messageKind: "finding", taskId: "api", expectedVersion: 1,
    operationId: "small", body: "next" }));
  const page = success(await f.board({ action: "read", sinceRevision }));
  assert.ok("contracts" in page);
  assert.partialDeepStrictEqual(page.contracts, [{ title, body }]);
  assert.ok(Buffer.byteLength(JSON.stringify(page.contracts[0])) > 16 * 1024);
  assert.equal(page.nextRevision, sinceRevision + 1);
  const next = success(await f.board({ action: "read", sinceRevision: page.nextRevision }));
  assert.partialDeepStrictEqual(next, { messages: [{ body: "next" }] });
});

test("read budgets whole messages by UTF-8 bytes and preserves both paging directions", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [task("one"), { ...task("two"), dependsOn: ["one"] }] });
  const claim = await f.pull();
  const expectedVersion = f.state().board.tasks[0].version;
  const bodies = Array.from({ length: 8 }, (_, i) => i + "界".repeat(1400));
  for (const [i, body] of bodies.entries()) {
    success(await f.board({ action: "post", messageKind: "finding", taskId: "one", expectedVersion,
      operationId: "msg-" + i, body }, f.agent()));
  }
  const page = async (input = {}) => {
    const view = success(await f.board({ action: "read", taskId: "one", ...input }));
    assert.ok("messages" in view);
    assert.ok(view.messages.every(message => !("summary" in message)));
    return view;
  };
  const recent = await page();
  assert.deepEqual(recent.messages.map(row => row.body), bodies.slice(-3));
  assert.equal(recent.omittedOlderMessages, 5);
  const older = await page({ beforeRevision: recent.firstReturnedRevision });
  assert.deepEqual(older.messages.map(row => row.body), bodies.slice(2, 5));
  const first = await page({ sinceRevision: 0 });
  assert.deepEqual(first.messages.map(row => row.body), bodies.slice(0, 3));
  assert.deepEqual((await page({ sinceRevision: first.nextRevision })).messages.map(row => row.body), bodies.slice(3, 6));
  assert.deepEqual((await page({ limit: 8 })).messages.map(row => row.body), bodies);
  await f.done(claim);
  await f.pull();
  const result = success(await f.board({ action: "read" }, f.agent()));
  assert.ok("tasks" in result && result.dependencies);
  assert.ok(Buffer.byteLength(JSON.stringify(result.dependencies)) <= 12 * 1024);
  assert.deepEqual(result.dependencies[0].messages.map(row => row.body), bodies.slice(-2));
  assert.equal(result.dependencies[0].omittedOlderMessages, 6);
});

test("done+next renames after commit once, even when the title writer throws and the request is replayed", async t => {
  const calls: unknown[] = [];
  const f = await fixture(t, 16, async (paseo, serverId, agentId, title, previousTitle) => {
    calls.push({ sameHost: paseo === f.paseo, serverId, agentId, title, previousTitle, locked: f.runtime["store"].isRootLockHeld() });
    throw new Error("writer unavailable");
  });
  await f.plan({ operationId: "start", tasks: [task("one"), task("two")], pool: pool(1) });
  const first = await f.pull();
  assert.equal(first.taskId, "one");
  assert.deepEqual(calls, []);
  const result = await f.done(first, true);
  assert.ok("next" in result && result.next?.taskId === "two");
  assert.equal(f.state().board.claims?.[0].taskId, "two");
  const replay = await f.done(first, true);
  assert.ok("replayed" in replay && replay.replayed);
  assert.deepEqual(calls, [{ sameHost: true, serverId: scope.serverId, agentId: f.agent().id,
    title: "[backend] Review two", previousTitle: "[backend] Review one", locked: false }]);
});

test("claim_next replaces an old resident title and skips another claim with the same title", async t => {
  const titles: string[] = [];
  const f = await fixture(t, 16, async (paseo, serverId, agentId, title, previousTitle) => {
    titles.push(title);
    f.runtime.rememberAgentTitle(paseo, serverId, agentId, title, previousTitle);
  });
  await f.plan({ operationId: "start", tasks: [task("one"), { ...task("two"), title: "Review one" }], pool: pool(2) });
  f.agent(1).title = "[backend] " + f.worker(1).workerId;
  const first = await f.pull(1);
  assert.equal(first.taskId, "one");
  const next = await f.done(first, true);
  assert.ok("next" in next && next.next?.taskId === "two");
  assert.deepEqual(titles, ["[backend] #2 Review one"]);
});

test("a scheduler handoff rings the doorbell while the session title write is still pending", async t => {
  const titles: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, 16, async (_paseo, _serverId, _agentId, title) => {
    titles.push(title);
    await pending;
  });
  await f.plan({ operationId: "start", tasks: [task("queued")], pool: pool(1) });
  f.agent().title = "[backend] 蜂群工人";
  f.agent().status = "idle";
  const ring = t.mock.method(f.runtime["doorbell"](f.paseo, scope.serverId), "ring");
  await f.runtime["scheduler"](f.paseo, scope.serverId).schedule(rootKey);
  assert.equal(f.state().board.claims?.[0].taskId, "queued");
  assert.deepEqual(titles, ["[backend] Review queued"]);
  assert.ok(ring.mock.calls.some(call => call.arguments[1] === f.agent().id));
  release();
});

function addFrontendModel(settings: TeamSettingsValues) {
  const previous = structuredClone(settings);
  const frontend = settings.presets[0].members.find(member => member.roleId === "frontend")!;
  frontend.additionalModels.push({ provider: "codex", model: "candidate", modeId: "", thinkingOptionId: "", features: {} });
  return previous;
}

function stableGeneration(settings: TeamSettingsValues) {
  return computeSwarmGeneration({
    ...resolveSwarmModeState(settings.swarmMode), catalogVersion: null,
    presetId: settings.presets[0].id, teamSyncFingerprint: computeTeamSyncFingerprint(settings),
  });
}

// The doorbell merges notices for half a second before it sends them.
async function until(check: () => unknown) {
  for (let waited = 0; !check(); waited += 25) {
    assert.ok(waited < 5_000, "timed out");
    await delay(25);
  }
}

async function toggleSwarm(f: Awaited<ReturnType<typeof fixture>>, enabled: boolean, policy = {}) {
  const previous = structuredClone(f.settings);
  // Two toggles in the same millisecond would not open a new window.
  const nowMs = Date.now() + (enabled ? 1_000 : 0);
  Object.assign(f.settings.swarmMode, buildSwarmModeTogglePatch(f.settings.swarmMode, enabled, { nowMs }), policy);
  await f.runtime.onSettingsChanged(f.settings, previous);
}

test("a pool-only commander plan resumes after the last submission and validates the pool version first", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("first")] });
  const first = await f.pull();
  await toggleSwarm(f, false);
  await f.done(first);
  await toggleSwarm(f, true);
  const drained = f.state();
  assert.equal(drained.board.status, "draining");
  const expectedVersion = drained.workerPool!.poolVersion;
  const submit = (version: number) => f.runtime.planSwarm(f.paseo, f.root, {
    operationId: "resize", expectedVersion: version, pool: pool(2),
  });
  assert.partialDeepStrictEqual(await submit(expectedVersion + 1), { ok: false, code: "VERSION_CONFLICT" });
  assert.deepEqual(f.state().board, drained.board);
  assert.deepEqual(f.state().workerPool, drained.workerPool);
  const result = success(await submit(expectedVersion));
  assert.equal(result.runId, drained.board.runId);
  assert.equal(f.state().board.status, "active");
  assert.equal(success(await submit(expectedVersion)).replayed, true);
  assert.equal(f.state().workerPool!.workers.length, 2);
  assert.equal(f.afterCreate.mock.callCount(), 2);
});

for (const status of ["done", "failed", "blocked"] as const) {
  test("a draining resident reports " + status + " to the commander with peer wakes off", async t => {
    const f = await fixture(t);
    f.settings.swarmMode.peerWake = false;
    await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("first")] });
    const claim = await f.pull();
    const agent = f.agent();
    await toggleSwarm(f, false);
    if (status === "done") {
      const result = await f.done(claim, true);
      assert.ok("next" in result && result.next === null);
    } else {
      success(await f.board({ action: "update", operationId: "report", taskId: claim.taskId, claimId: claim.claimId,
        expectedVersion: claim.version, status, ...(status === "blocked" ? { blocker: "review" } : { evidence: "failed" }) }, agent));
    }
    await until(() => f.queue.size === 1 && !f.state().pendingNotifications?.length);
    assert.deepEqual([...f.queue.values()].map(item => item.recipient), [f.root.id]);
    assert.equal(f.state().board.status, "draining");
    assert.equal(f.state().board.tasks[0].status, status);
    assert.equal(f.afterCreate.mock.callCount(), 1);
  });
}

test("a resumed run keeps the claim in progress and its worker goes on to the pending task", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("first"), task("next")] });
  const first = await f.pull();
  const worker = f.worker();
  await toggleSwarm(f, false);
  assert.equal(f.state().board.status, "draining");
  await toggleSwarm(f, true);
  await f.runtime["scheduler"](f.paseo, scope.serverId).flush(rootKey);
  assert.equal(f.state().board.status, "active");
  assert.deepEqual(f.state().board.claims, [first]);
  assert.deepEqual(f.worker(), worker);
  const result = await f.done(first, true);
  assert.ok("next" in result && result.next?.taskId === "next");
  assert.equal(result.next.workerId, first.workerId);
  assert.equal(f.afterCreate.mock.callCount(), 1);
});

for (const reload of [false, true]) {
  test("a worker that finished during the drain is assigned the pending task after the resume, reload=" + reload, async t => {
    const f = await fixture(t);
    await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("first"), task("next")] });
    const first = await f.pull();
    await toggleSwarm(f, false);
    const result = await f.done(first, true);
    assert.ok("next" in result && result.next === null);
    f.agent().status = "idle";
    if (reload) {
      await f.restart();
      f.runtime.observePaseo(f.paseo);
      await f.runtime.flush();
    }
    const messages = f.workerMessages.length;
    await toggleSwarm(f, true);
    await f.runtime.flush();
    await f.runtime["scheduler"](f.paseo, scope.serverId).flush(rootKey);
    assert.equal(f.state().board.status, "active");
    assert.partialDeepStrictEqual(f.state().board.claims, [{ taskId: "next", workerId: first.workerId, agentId: first.agentId }]);
    await until(() => f.workerMessages.length > messages);
    assert.deepEqual(f.workerMessages.slice(messages).map(message => message.agentId), [first.agentId]);
    assert.equal(f.state().workerPool?.workers.length, 1);
    assert.equal(f.afterCreate.mock.callCount(), 1);
  });
}

for (const change of ["window", "pool policy"] as const) {
  test("a resumed run adopts the settings that the user enabled, so another worker needs no approval, " + change, async t => {
    const f = await fixture(t);
    await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("first"), task("second")] });
    await f.pull();
    const { configGeneration, poolPolicyGeneration } = f.state();
    await toggleSwarm(f, false);
    await toggleSwarm(f, true, change === "pool policy" ? { maxParticipants: 5 } : {});
    const resumed = f.state();
    assert.equal(resumed.board.status, "active");
    assert.notEqual(resumed.configGeneration, configGeneration);
    assert.equal(resumed.configGeneration, stableGeneration(f.settings));
    assert.equal(resumed.poolPolicyGeneration, computeSwarmPoolPolicyGeneration(f.settings.swarmMode));
    assert.equal(resumed.poolPolicyGeneration === poolPolicyGeneration, change === "window");
    await f.plan({ operationId: "grow", pool: pool(2), expectedVersion: resumed.workerPool!.poolVersion });
    assert.deepEqual(f.state().workerDispatchJobs?.map(job => [job.phase, job.errorCode]), [["queued", null], ["queued", null]]);
    assert.equal((await f.pull(1)).taskId, "second");
  });
}

test("changing frontend candidates wakes existing backend and reviewer residents without a prior scale failure", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: [...pool(1), { roleId: "reviewer", count: 1 }],
    tasks: [task("implement"), { ...task("verify"), roleId: "reviewer" }] });
  const original = f.state().configGeneration;
  f.agent().status = "idle";
  f.agent(1).status = "idle";
  f.runtime["schedulers"].get(scope.serverId)!.dispose();
  f.runtime["schedulers"].delete(scope.serverId);
  const previous = addFrontendModel(f.settings);
  assert.notEqual(stableGeneration(f.settings), original);
  await f.runtime.onSettingsChanged(f.settings, previous);
  const scheduler = f.runtime["schedulers"].get(scope.serverId);
  assert.ok(scheduler);
  await scheduler.flush(rootKey);
  assert.deepEqual(f.state().board.claims?.map(c => [c.taskId, c.roleId]), [["implement", "backend"], ["verify", "reviewer"]]);
  assert.equal(f.state().configGeneration, original);
  assert.equal(f.state().workerPool?.workers.length, 2);
});

test("cold board reads wake an idle matching slot once per snapshot and authorization version", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [{
    ...task("review"), roleId: "frontend", claimMode: "collaborative", slots: [{ roleId }, { roleId: "frontend" }],
  }] });
  const agent = f.agent();
  agent.status = "idle";
  await f.restart();
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  const dirty = t.mock.method(scheduler, "markDirty", () => {});
  success(await f.board({ action: "read" }));
  success(await f.board({ action: "read" }));
  assert.deepEqual(dirty.mock.calls.map(call => call.arguments), [[rootKey]]);
  dirty.mock.restore();
  addFrontendModel(f.settings);
  success(await f.board({ action: "read" }));
  await scheduler.flush(rootKey);
  assert.equal(f.state().board.claims?.[0]?.agentId, agent.id);
  assert.equal(f.state().board.claims?.[0]?.slotId, "slot-1");
});

test("a resident keeps its assignment eligibility when its model becomes a catalog alias", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [task("review")] });
  Object.assign(f.catalog.models[0], { id: "renamed", aliases: ["main"] });
  assert.equal((await f.pull()).taskId, "review");
  assert.equal(f.rows.size, 2);
});

test("a changed resident model or preset requires verification and a retry can claim after restoration", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [task("review")] });
  const preset = f.settings.presets[0];
  const presetId = preset.id;
  const backend = preset.members.find(member => member.roleId === roleId)!;
  f.catalog.models.push({ id: "other", label: "Other", isDefault: false, thinkingOptions: [] });
  backend.model = "other";
  const input = { action: "claim_next", operationId: "pull", expectedVersion: f.worker().workerVersion };
  const revision = f.state().board.revision;
  const denied = await f.board(input, f.agent());
  assert.ok(!denied.ok && denied.code === "VERIFICATION_REQUIRED");
  backend.model = "main";
  preset.id = "other-preset";
  f.settings.defaultPresetId = preset.id;
  const mismatch = await f.board(input, f.agent());
  assert.ok(!mismatch.ok && mismatch.code === "VERIFICATION_REQUIRED");
  assert.equal(f.state().board.revision, revision);
  preset.id = presetId;
  f.settings.defaultPresetId = presetId;
  addFrontendModel(f.settings);
  const result = success(await f.board(input, f.agent()));
  assert.ok("claim" in result && result.claim?.taskId === "review");
});

for (const projection of ["projected", "canonical"]) {
  test(projection + " welcome consumed before a send timeout lets the resident claim without resending", async t => {
    const f = await fixture(t);
    const ref = f.paseo.agents.ref;
    const sent: string[] = [];
    f.paseo.agents.ref = agentId => {
      const handle = ref(agentId);
      if (agentId === f.root.id) return handle;
      return Object.assign(handle, {
        async send(_text: string, options: { messageId: string }) {
          sent.push(options.messageId);
          throw new Error("reply timed out after delivery");
        },
        timeline: { refetch: async () => ({
          projection, agentId, entries: sent.map(messageId => ({ item: agentMessageItem(messageId, f.root.id) })),
        }) },
      });
    };
    await f.plan({ operationId: "start", pool: pool(1), tasks: [task("review")] });
    const job = f.state().workerDispatchJobs![0];
    assert.equal(job.phase, "queued");
    assert.equal(job.inFlightMessageId, null);
    assert.equal((await f.pull()).taskId, "review");
    assert.deepEqual(sent, [job.initialMessageId]);
  });
}

test("a stable pool survives catalog recovery and restart through worker launch and assignment", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "enqueue", pool: [], tasks: [task("review")] });
  const stable = stableGeneration(f.settings);
  assert.equal(f.state().configGeneration, stable);
  f.catalog.version = "0:2";
  await f.restart();
  await f.plan({ operationId: "start", pool: pool(1) });
  assert.equal(f.state().workerDispatchJobs?.[0].phase, "queued");
  assert.equal(f.state().configGeneration, stable);
  f.agent().status = "idle";
  f.catalog.version = "1:3";
  await f.runtime["scheduler"](f.paseo, scope.serverId).schedule(rootKey);
  assert.equal(f.state().board.claims?.[0].taskId, "review");
});

for (const workspaceId of ["main", "tree"]) {
  test("scheduler reuses the same resident on " + workspaceId + " after the claim volume is renumbered", async t => {
    const f = await fixture(t);
    const directory = join(f.root.cwd, "state");
    f.root.cwd = join(f.root.cwd, "main");
    await mkdir(f.root.cwd);
    f.workspaces.get("main")!.workspaceDirectory = f.root.cwd;
    const worktree = workspaceId === "tree";
    if (worktree) {
      const tree = join(f.root.cwd, "tree");
      execFileSync("git", ["init", "-q", "-b", "main", f.root.cwd]);
      execFileSync("git", ["worktree", "add", "--orphan", "-b", "topic", tree], { cwd: f.root.cwd, stdio: "pipe" });
      f.workspaces.set("tree", { id: "tree", workspaceDirectory: tree, workspaceKind: "worktree", projectId: "project",
        parentWorkspaceId: scope.workspaceId, branch: "topic", metadata: {} });
    }
    const target = worktree ? { isolation: "worktree", existingWorkspaceId: "tree", branchName: "topic" } : {};
    await f.plan({ operationId: "start", pool: pool(1), tasks: [
      { ...task("before"), ...target }, { ...task("after"), isolation: worktree ? "worktree" : "inherit", dependsOn: ["before"] },
    ] });
    const agent = f.agent();
    assert.equal(agent.workspaceId, workspaceId);
    agent.status = "running";
    await f.done(f.state().board.claims?.[0] ?? await f.pull());
    const { dev, ino } = await stat(agent.cwd, { bigint: true });
    const oldDev = String(dev + 1n);
    const key = JSON.stringify([scope.serverId, oldDev, String(ino)]);
    const checkoutDigest = digest(worktree ? oldDev + ":" + ino : JSON.stringify([{ checkoutKey: key, directoryKey: key }]));
    const job = f.state().workerDispatchJobs![0];
    assert.notEqual(job.checkoutDigest, checkoutDigest);
    success(await f.runtime["store"].saveState(f.state(), { workerDispatchJobs: [{ ...job, checkoutDigest }] }));
    const ledger = await stat(directory, { bigint: true });
    const fence = directory + ".claims-v1";
    await f.restart();
    await rename(join(fence, "v1-" + ledger.dev + "-" + ledger.ino), join(fence, "v1-" + oldDev + "-" + ledger.ino));
    success(await f.board({ action: "read" }, agent));
    assert.deepEqual(f.runtime["store"].getMigratedDeviceAliases(), { currentDev: String(dev), priorDevs: [oldDev] });
    await rename(agent.cwd, agent.cwd + "-old");
    await mkdir(agent.cwd);
    const replaced = await f.runtime["schedulerHost"](f.paseo, rootKey);
    assert.ok(replaced && !replaced.evidence.has(job.workerId));
    await rmdir(agent.cwd);
    await rename(agent.cwd + "-old", agent.cwd);
    const host = await f.runtime["schedulerHost"](f.paseo, rootKey);
    assert.ok(host?.evidence.get(job.workerId)?.verifiedTaskIds.has("after"));
    agent.status = "idle";
    await f.runtime["scheduler"](f.paseo, scope.serverId).schedule(rootKey);
    assert.equal(f.state().board.claims?.[0]?.taskId, "after");
    assert.equal(f.state().board.claims?.[0]?.agentId, agent.id);
    assert.equal(f.state().workerPool?.workers.length, 1);
    assert.equal(f.state().workerDispatchJobs?.[0].checkoutDigest, checkoutDigest);
  });
}

test("a closed resident resumes with a parent label across concurrent board writes but rejects stale placement", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", tasks: [task("review")], pool: pool(1) });
  const agent = f.agent();
  delete agent.parentAgentId;
  agent.labels = { ...agent.labels, [PARENT_AGENT_ID_LABEL]: f.root.id };
  assert.ok(resolveSwarmWorkerBinding(f.state(), agent.id, f.rows, 2));
  agent.status = "closed";
  const request = { agentId: agent.id, workspaceId: agent.workspaceId, provider: agent.provider, cwd: agent.cwd,
    labels: agent.labels, metadata: agent.metadata, reason: "resume" as const, purpose: "interactive" as const, capabilities };
  const resume = (cwd = agent.cwd) => f.runtime.authorizeOpenBefore(f.paseo, { ...request, cwd },
    { root: f.root, parent: f.root, maxDepth: 2 });
  await f.restart();
  const store = f.runtime["store"];
  const load = store.ensureLoaded.bind(store);
  t.mock.method(store, "ensureLoaded", async (...args: Parameters<typeof load>) => {
    const previous = await load(...args);
    success(await f.board({ action: "resolve", resolution: "reprioritize", taskId: "review", priority: 7,
      operationId: "concurrent", expectedVersion: 1 }));
    return previous;
  }, { times: 1 });
  assert.equal((await resume()).authorized, true);
  assert.equal(f.state().board.tasks[0].priority, 7);
  assert.equal((await resume(join(agent.cwd, "other"))).authorized, false);
  agent.archivedAt = new Date().toISOString();
  assert.equal((await resume()).authorized, false);
  agent.archivedAt = null;
  success(await f.board({ action: "complete_run", operationId: "close", expectedVersion: f.state().board.revision }));
  assert.equal((await resume()).authorized, false);
});

for (const field of ["waitingOn", "localWaitingOn"] as const) {
  test("the scheduler reuses the same resident when " + field + " clears during grace", async t => {
    const f = await fixture(t);
    await f.plan({ operationId: "start", pool: pool(1), tasks: [task("ready")] });
    const agent = Object.assign(f.agent(), { status: "idle", [field]: 1 });
    const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
    await scheduler.schedule(rootKey);
    assert.equal(f.worker().state, "idle");
    assert.equal(f.state().board.claims?.length, 0);
    const request = { action: "claim_next", operationId: "pull", expectedVersion: f.worker().workerVersion };
    assert.partialDeepStrictEqual(await f.board(request, agent), { ok: false, code: "WORKER_BUSY" });
    Object.assign(agent, { [field]: 0 });
    await scheduler.schedule(rootKey);
    assert.equal(f.state().board.claims?.[0]?.agentId, agent.id);
    assert.equal(f.state().workerPool?.workers.length, 1);
  });
}

test("a persistent local wait releases just the pool seat and the replacement takes the ready task", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1) });
  const agent = Object.assign(f.agent(), { status: "idle", localWaitingOn: 0 });
  t.mock.timers.tick(90_000);
  agent.localWaitingOn = 1;
  await f.plan({ operationId: "enqueue", pool: [], tasks: [task("ready")] });
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  await scheduler.schedule(rootKey);
  assert.equal(f.worker().state, "idle");
  t.mock.timers.tick(59_999);
  await scheduler.schedule(rootKey);
  assert.equal(f.worker().state, "idle");
  assert.equal(f.state().workerPool?.workers.length, 1);
  t.mock.timers.tick(1);
  await scheduler.schedule(rootKey);
  assert.equal(f.worker().state, "retired");
  assert.equal(f.rows.get(agent.id), agent);
  assert.equal(agent.status, "idle");
  assert.equal(agent.archivedAt, undefined);
  assert.equal(f.state().workerDispatchJobs?.[1]?.phase, "queued");
  const replacement = await f.pull(1);
  assert.equal(replacement.taskId, "ready");
  assert.notEqual(replacement.agentId, agent.id);
});

test("a manual turn starting after the wait scan vetoes rotation under the Root lock", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [task("ready")] });
  const agent = Object.assign(f.agent(), { status: "idle", waitingOn: 1 });
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  await scheduler.schedule(rootKey);
  t.mock.timers.tick(60_000);
  const options = scheduler["options"];
  const lock = options.withRootLock;
  const beforeLock = t.mock.method(options, "withRootLock", async (...args: Parameters<typeof lock>) => {
    agent.status = "running";
    agent.waitingOn = 0;
    await f.runtime.onAgentTurnBefore(f.paseo, agent, "manual");
    return lock(...args);
  }, { times: 1 });
  await scheduler.schedule(rootKey);
  assert.equal(beforeLock.mock.callCount(), 1);
  assert.ok(f.runtime["turns"].has(agent.id));
  assert.equal(f.worker().state, "idle");
  assert.equal(f.state().workerPool?.workers.length, 1);
  assert.equal(f.state().board.claims?.length, 0);
  agent.status = "idle";
  await f.runtime.onAgentTurnAfter(f.paseo, agent, "manual", "completed");
  await scheduler.flush(rootKey);
  assert.equal(f.state().board.claims?.[0]?.agentId, agent.id);
});

test("running commands, turns and permissions preclude assignment and wait rotation even after grace", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [task("ready")] });
  const agent = f.agent();
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  const idle = { ...agent, status: "idle" };
  for (const activity of [
    { backgroundWork: { count: 1 } }, { backgroundWork: { count: 2, runningCount: 1 } },
    { waitingOn: 1, backgroundWork: { count: 1 } }, { localWaitingOn: 1, nextTurnPending: true },
    { waitingOn: 1, pendingPermissions: [{}] }, { waitingOn: 1, activeTurn: { turnId: "busy" } },
    { waitingOn: 1, status: "running" },
  ]) {
    f.rows.set(agent.id, { ...idle, ...activity });
    await scheduler.schedule(rootKey);
    t.mock.timers.tick(60_000);
    await scheduler.schedule(rootKey);
    assert.equal(f.worker().state, "idle", JSON.stringify(activity));
    assert.equal(f.state().board.claims?.length, 0);
    assert.equal(f.state().workerPool?.workers.length, 1);
  }
  Object.assign(idle, { backgroundWork: { count: 1, runningCount: 0, heartbeatCount: 1 } });
  f.rows.set(agent.id, idle);
  await scheduler.schedule(rootKey);
  assert.equal(f.state().board.claims?.[0]?.agentId, agent.id);
});

test("an idle turn rotates a resident onto an existing read-only worktree without a file claim", async t => {
  const f = await fixture(t);
  const tree = join(f.root.cwd, "tree");
  execFileSync("git", ["init", "-q", "-b", "main", f.root.cwd]);
  execFileSync("git", ["worktree", "add", "--orphan", "-b", "topic", tree], { cwd: f.root.cwd, stdio: "pipe" });
  f.workspaces.set("tree", { id: "tree", workspaceDirectory: tree, workspaceKind: "worktree", projectId: "project",
    parentWorkspaceId: scope.workspaceId, branch: "topic", metadata: {} });
  await f.plan({ operationId: "start", pool: pool(1) });
  const agent = f.agent();
  await f.runtime.onAgentTurnBefore(f.paseo, agent, "welcome");
  await f.plan({ operationId: "review", pool: [], tasks: [
    { ...task("review"), isolation: "worktree", existingWorkspaceId: "tree", branchName: "topic" },
  ] });
  const host = await f.runtime["schedulerHost"](f.paseo, rootKey);
  assert.ok(host?.workspaceIdentities.has("tree"));
  assert.equal(f.worker().state, "idle");
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  const dirty = t.mock.method(scheduler, "markDirty");
  agent.status = "idle";
  await f.runtime.onAgentTurnAfter(f.paseo, agent, "welcome", "completed");
  assert.ok(dirty.mock.calls.some(call => call.arguments[0] === rootKey));
  await scheduler.flush(rootKey);
  assert.equal(f.worker().state, "retired");
  assert.equal(f.state().workerDispatchJobs?.[1]?.phase, "queued", f.state().workerDispatchJobs?.[1]?.errorCode ?? "");
  assert.equal(f.state().board.claims?.[0]?.workspaceId, "tree");
});

test("resident workers read literal prose for a collaborative slot, including notes after reload", async t => {
  const f = await fixture(t);
  const notes = {
    title: "TypeError: /tmp/trace".padEnd(240, "。"), goal: "diff --git a/file b/file\n\t+process.env.MODE",
    acceptance: ["KeyError: ok"], decisions: ["env: test"], forbidden: ["stack: /tmp/log"], blueprintRefs: ["/tmp/plan"],
  };
  const slots = [{ goal: "DbError: 查看 /tmp/log" }, { goal: "stack: 查看 /tmp/stack" }];
  const spec = { ...task("shared"), ...notes, claimMode: "collaborative", slots };
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [spec] });
  assert.match(f.workerMessages[0].text, /team_swarm_board\(action:"read"\)/);
  assert.doesNotMatch(f.workerMessages[0].text, /\[REDACTED\]/);
  const { taskId, claimId } = await f.pull();
  const agent = { ...f.agent(), parentAgentId: f.root.id, title: null, background: false, metadata: {} };
  await f.restart();
  const tool = createSwarmBoardTool(f.runtime);
  const result = await tool.execute({ action: "read", taskId }, {
    agent, paseo: f.paseo, notifications, signal: new AbortController().signal,
  });
  assert.deepEqual(JSON.parse(result.text!.split("\n\n")[1]), result.structuredContent);
  assert.partialDeepStrictEqual(result.structuredContent, { ok: true, claimId, tasks: [{ ...notes, slots }] });
});

test("pool detail preserves progress and submitted evidence as bounded participant summaries", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [
    { ...task("review"), claimMode: "collaborative", maxParticipants: 2 },
  ] });
  const { taskId, claimId, version } = await f.pull();
  const detail = () => f.runtime.getSwarmPoolDetail(f.paseo, f.root, { ...scope, taskId });
  const update = { action: "update", taskId, claimId };
  const summary = "TypeError: see /tmp/log\n\tprocess.env.MODE".padEnd(320, "字");
  success(await f.board({ ...update, operationId: "progress", expectedVersion: version, status: "in_progress", summary }, f.agent()));
  assert.partialDeepStrictEqual(await detail(), { ok: true, participants: [{ claimId, summary: summary.slice(0, 300) }] });
  const evidence = "diff --git a/file b/file\n+GET /api";
  success(await f.board({ ...update, operationId: "submit", expectedVersion: version + 1, status: "done", evidence }, f.agent()));
  assert.partialDeepStrictEqual(await detail(), { ok: true, participations: [{ claimId, summary: evidence }] });
});

test("send_back replaces a sole worker and automatically assigns the second attempt", async t => {
  const f = await fixture(t);
  const acceptance = ["TypeError: check /tmp/report"];
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [{ ...task("review"), acceptance }] });
  const first = await f.pull();
  await f.done(first);
  f.agent().status = "idle";
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  await scheduler.flush(rootKey);
  const feedback = "Check the missing case /tmp/report\nstack: failure";
  success(await f.board({
    action: "send_back", taskId: first.taskId, attempt: first.taskAttempt, feedback,
    operationId: "return", expectedVersion: f.state().board.tasks[0].version,
  }));
  await scheduler.flush(rootKey);
  assert.equal(f.worker().state, "retired");
  assert.equal(f.state().workerPool?.workers.length, 2);
  assert.equal(f.state().workerDispatchJobs?.[1]?.phase, "queued");

  const replacement = f.agent(1);
  await f.runtime.onAgentTurnBefore(f.paseo, replacement, "welcome");
  replacement.status = "idle";
  await f.runtime.onAgentTurnAfter(f.paseo, replacement, "welcome", "completed");
  await scheduler.flush(rootKey);
  const { claims, tasks } = f.state().board;
  assert.equal(claims?.length, 1);
  const claim = claims![0];
  assert.equal(claim.taskId, first.taskId);
  assert.equal(claim.taskAttempt, 2);
  assert.notEqual(claim.agentId, first.agentId);
  assert.equal(claim.agentId, replacement.id);
  assert.equal(tasks[0].feedback, feedback);
  assert.partialDeepStrictEqual(await f.board({ action: "read" }, replacement), { tasks: [{ feedback, acceptance }] });
});

test("a capped single seat replaces on main while an earlier worktree task waits for its prerequisite", async t => {
  const f = await fixture(t);
  Object.assign(f.settings.swarmMode, { maxConsecutiveClaims: 1 });
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [
    task("first"),
    { ...task("downstream"), priority: 9, isolation: "worktree", dependsOn: ["prerequisite"] },
    { ...task("prerequisite"), isolation: "inherit", dependsOn: ["first"] },
  ] });
  const first = await f.pull();
  assert.equal(first.taskId, "first");
  const result = await f.done(first, true);
  assert.ok("next" in result && result.next === null);
  f.agent().status = "idle";
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  await scheduler.schedule(JSON.stringify([scope.serverId, scope.rootCommanderId]));
  assert.equal(f.worker().state, "retired");
  const replacement = f.state().workerDispatchJobs?.find(job => job.workerId !== first.workerId);
  assert.ok(replacement);
  assert.equal(replacement.branchName, null);
  assert.equal(replacement.targetWorkspaceId, scope.workspaceId);
  assert.equal(replacement.phase, "queued");
  const next = await f.pull(1);
  assert.equal(next.taskId, "prerequisite");
  assert.equal(next.workspaceId, scope.workspaceId);
});

test("32 tasks rotate through 7 resident workers with local CAS, replay and cold recovery", async t => {
  const f = await fixture(t);
  const batch = { operationId: "batch", tasks: Array.from({ length: 32 }, (_, n) => task("part-" + n)), pool: pool(7) };
  const receipt = await f.plan(batch);
  assert.deepEqual(receipt.dispatches, []);
  assert.equal(f.state().board.poolProtocol, 1);
  assert.equal(f.state().workerPool?.workers.length, 7, JSON.stringify(receipt));
  assert.deepEqual(f.state().workerDispatchJobs?.map(job => job.phase), Array(7).fill("queued"),
    JSON.stringify(f.state().workerDispatchJobs?.map(job => job.errorCode)));
  assert.ok((await f.plan(batch)).replayed);
  const workers = await Promise.all(Array.from({ length: 7 }, (_, i) => f.pull(i)));
  assert.equal(new Set(workers.map(c => c.taskId)).size, 7);
  const first = f.agent();
  await f.restart();
  success(await f.board({ action: "read" }, first));
  for (let i = 0; i < 32; i++) {
    const current = workers[i];
    const result = await f.done(current, true);
    if ("next" in result && result.next) workers.push(result.next);
    if (!i) {
      const replay = await f.done(current, true);
      assert.ok("replayed" in replay && replay.replayed);
      assert.ok("next" in replay && "next" in result && replay.next?.claimId === result.next?.claimId);
    }
  }
  assert.equal(f.state().board.tasks.filter(item => item.status === "done").length, 32);
  assert.equal(f.state().board.claims?.length, 0);
  assert.equal(f.state().workerPool?.workers.length, 7);
  const empty = success(await f.board({ action: "claim_next", operationId: "empty",
    expectedVersion: f.worker().workerVersion }, f.agent()));
  assert.equal(empty.status, "EMPTY");
});

for (const settlement of ["all", "quorum", "review"] as const) {
  test("two collaborative seats settle by " + settlement + " with frozen recipients and scoped returns", async t => {
    const f = await fixture(t);
    const spec = { ...task("shared"), claimMode: "collaborative", maxParticipants: 2, settlement,
      ...(settlement === "quorum" && { quorum: 1 }) };
    assert.equal((await f.runtime.planDispatch(f.paseo, f.root, {
      operationId: "unsafe", pool: pool(2), tasks: [{ ...spec, writePaths: ["shared.ts"] }],
    })).ok, false);
    await f.plan({ operationId: "batch", pool: pool(2), tasks: [spec] });
    const first = await f.pull();
    const second = await f.pull(1);
    const target = () => f.state().board.tasks[0];
    const mention = (operationId: string) => f.board({ action: "post", messageKind: "mention", toTaskId: "shared",
      operationId, expectedVersion: f.state().board.revision, body: "Read the contract" });
    success(await mention("message"));
    success(await mention("repeat"));
    assert.equal(f.state().board.messages.length, 1);
    assert.deepEqual(new Set(f.state().board.messages[0].recipientBindings?.map(item => item.claimId)),
      new Set([first.claimId, second.claimId]));
    await f.done(first);
    if (settlement === "quorum") {
      assert.equal(f.state().board.claims?.length, 0);
      assert.equal(f.worker(1).state, "idle");
      await f.done(second);
      assert.equal(target().lateProposals.length, 1);
    } else {
      await f.done(second);
      if (settlement === "review") {
        assert.equal(target().status, "blocked");
        success(await f.board({ action: "resolve", resolution: "settle_task", operationId: "review",
          taskId: "shared", expectedVersion: target().version, evidence: "Both reports checked" }));
      }
    }
    assert.equal(target().status, "done");
    const details = await f.runtime.getSwarmPoolDetail(f.paseo, f.root, {
      ...scope, taskId: "shared", includeLateProposals: true,
    });
    assert.ok(details.ok);
    assert.equal(details.participations.length, 2);
    assert.equal(details.participants.length, 0);
    const returning = { action: "send_back", taskId: "shared", attempt: 1, feedback: "Check again" };
    success(await f.board({ ...returning, operationId: "seat", claimId: first.claimId, expectedVersion: target().version }));
    assert.equal(target().attempt, 1);
    assert.equal(target().slots![0].slotAttempt, 2);
    const next = await f.pull();
    success(await mention("new-generation"));
    assert.deepEqual(f.state().board.messages.at(-1)?.recipientBindings?.map(item => item.claimId), [next.claimId]);
    await f.done(next);
    success(await f.board({ ...returning, operationId: "whole", expectedVersion: target().version }));
    assert.equal(target().attempt, 2);
  });
}

test("scoped worker posting uses claim CAS, proposal review, frozen quotas and RPC management identity", async t => {
  const f = await fixture(t, 3);
  const forbidden = { ...scope, action: "enqueue" as const, operationId: "inject", expectedVersion: 0, tasks: [task("x")] };
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, null, forbidden)).mode, "rejected");
  const applied = await f.runtime.mutateSwarmPool(f.paseo, f.root, {
    ...forbidden, operationId: "start", tasks: [{ ...task("origin"), writePaths: ["src/**"] }], pool: pool(1),
  });
  assert.equal(applied.mode, "applied");
  const claim = await f.pull();
  const post = (action: string, operationId: string, path: string, expectedVersion = 1) => f.board({
    action, operationId, expectedVersion, claimId: claim.claimId,
    tasks: [{ roleId, title: operationId, goal: "Check " + path, writePaths: [path] }],
  }, f.agent());
  assert.equal((await post("post_tasks", "bad-version", "src/a.ts", 2)).ok, false);
  success(await post("post_tasks", "scoped", "src/a.ts"));
  success(await post("post_tasks", "outside", "other/b.ts"));
  success(await post("propose_tasks", "manual", "src/c.ts"));
  const limited = await post("post_tasks", "fourth", "src/d.ts");
  assert.ok(!limited.ok && limited.code === "POSTING_LIMIT_EXCEEDED");
  const [, scoped, outside, proposed] = f.state().board.tasks;
  assert.deepEqual([scoped.approvalState, outside.approvalState, proposed.approvalState],
    ["approved", "proposed", "proposed"]);
  const approval = { ...scope, taskId: outside.taskId, operationId: "allow", expectedVersion: outside.version,
    decision: "approve_task" as const };
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.agent(), approval)).mode, "rejected");
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, approval)).mode, "applied");
  assert.equal((await f.runtime.getSwarmPoolDetail(f.paseo, f.agent(), { ...scope, taskId: "origin" })).ok, false);
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.agent(), forbidden)).mode, "rejected");
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, { ...approval, taskId: proposed.taskId,
    operationId: "reject", decision: "reject_task" })).mode, "applied");
  const progress = f.state().stallState?.lastProgressAtMs;
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.root, { ...scope, taskId: scoped.taskId, priority: 9,
    expectedVersion: scoped.version, operationId: "priority", action: "reprioritize" })).mode, "applied");
  assert.equal(f.state().stallState?.lastProgressAtMs, progress);
});

// Paseo 0.23.2 publishes only the identity to lifecycle hooks. Turn state is
// visible through refresh(), and a replacement reserves its start before cancel.
async function turnFixture(t: TestContext, tasks = [task("first"), task("next")]) {
  const f = await fixture(t);
  await f.plan({ operationId: "launch", pool: pool(1), tasks });
  const agent = Object.assign(f.agent(), {
    activeTurn: null as { turnId: string; startedAt: string } | null,
    lastSettledTurnId: null as string | null,
    nextTurnPending: undefined as true | undefined,
  });
  const { id, metadata, parentAgentId, workspaceId, provider, cwd, title } = agent;
  const hook = { id, metadata, parentAgentId, workspaceId, provider, cwd, title, background: false };
  const sent: string[] = [];
  const timeline: unknown[] = [];
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  t.mock.method(f.paseo.agents, "ref", (recipient: string) => {
    const handle = ref(recipient);
    if (recipient !== id) return handle;
    return Object.assign(handle, {
      send: async (text: string) => { sent.push(text); },
      timeline: { refetch: async () => ({ agentId: id, projection: "projected", epoch: "one", entries: timeline }) },
    });
  });
  const begin = async (turnId: string, user = false) => {
    const timestamp = new Date().toISOString();
    agent.status = "running";
    agent.nextTurnPending = undefined;
    agent.activeTurn = { turnId, startedAt: timestamp };
    await f.runtime.onAgentTurnBefore(f.paseo, hook, turnId);
    timeline.push({ turnId, timestamp, seqStart: timeline.length + 1, seqEnd: timeline.length + 1,
      item: user ? { type: "user_message", text: "Continue" } : agentMessageItem(turnId, f.root.id) });
  };
  const finish = (outcome: "completed" | "canceled" | "failed", replace = false) => {
    const { turnId } = agent.activeTurn!;
    agent.lastSettledTurnId = turnId;
    agent.activeTurn = null;
    agent.status = replace ? "running" : outcome === "failed" ? "error" : "idle";
    if (replace) agent.nextTurnPending = true;
    if (outcome === "completed") timeline.push({ turnId, timestamp: new Date().toISOString(),
      seqStart: timeline.length + 1, seqEnd: timeline.length + 1, item: { type: "assistant_message", text: "Done" } });
    return f.runtime.onAgentTurnAfter(f.paseo, hook, turnId, outcome);
  };
  const failStart = (settledId: string) => {
    agent.status = "error";
    agent.nextTurnPending = undefined;
    agent.lastSettledTurnId = settledId;
    return f.runtime.onAgentTurnAfter(f.paseo, hook, null, "failed");
  };
  const bell = () => f.runtime["bells"].get(scope.serverId)!;
  const pauses = () => Object.values(f.state().deliveryState ?? {}).flatMap(row => row.pausedReason ?? []);
  return { f, agent, hook, sent, begin, finish, failStart, bell, pauses };
}

for (const count of [1, 2]) {
  test("host signals: " + count + " interrupt(s) preserve delivery and the next claim", async t => {
    const { f, agent, sent, begin, finish, bell, pauses } = await turnFixture(t);
    await begin("welcome");
    const claim = await f.pull();
    success(await f.board({ action: "post", messageKind: "mention", toTaskId: claim.taskId,
      operationId: "message", expectedVersion: f.state().board.revision, body: "Read the contract" }));
    for (let n = 0; n < count; n++) {
      await finish("canceled", true);
      assert.deepEqual(pauses(), []);
      assert.deepEqual(f.state().parentAlerts ?? [], []);
      assert.equal(bell().getActiveTurnAgentIds().has(agent.id), false);
      assert.deepEqual(sent, []);
      await begin("interrupt-" + n);
    }
    await finish("completed");
    await bell().flush(f.root.id, agent.id);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /first 在问你「Read the contract」/);
    const done = await f.done(claim, true);
    assert.ok("next" in done && done.next?.taskId === "next");
  });
}

for (const phase of ["active", "settled"] as const) {
  test("host signals: refresh observes a replacement already " + phase, async t => {
    const { f, agent, hook, begin, pauses } = await turnFixture(t);
    await begin("old");
    await f.pull();
    if (phase === "active") {
      agent.activeTurn = { turnId: "new", startedAt: new Date().toISOString() };
      agent.lastSettledTurnId = "old";
    } else {
      agent.status = "idle";
      agent.activeTurn = null;
      agent.lastSettledTurnId = "new";
    }
    await f.runtime.onAgentTurnAfter(f.paseo, hook, "old", "canceled");
    assert.deepEqual(pauses(), []);
    assert.deepEqual(f.state().parentAlerts ?? [], []);
  });
}

test("host signals: an interrupt followed by Stop pauses until the user continues", async t => {
  const { f, begin, finish, pauses } = await turnFixture(t);
  await begin("old");
  await f.pull();
  await finish("canceled", true);
  await begin("replacement");
  await finish("canceled");
  assert.deepEqual(pauses(), ["user_canceled"]);
  assert.deepEqual(f.state().parentAlerts?.map(a => a.kind), ["turn_canceled"]);
  await begin("resume", true);
  await finish("completed");
  assert.deepEqual(pauses(), []);
});

test("host signals: cancel holds delivery through refresh and fails closed if the session is unavailable", async t => {
  const { f, agent, begin, finish, bell, sent, pauses } = await turnFixture(t);
  await begin("old");
  const claim = await f.pull();
  success(await f.board({ action: "post", messageKind: "mention", toTaskId: claim.taskId,
    operationId: "message", expectedVersion: f.state().board.revision, body: "Read the contract" }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let probed = false;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === agent.id && !probed) Object.assign(handle, {
      async refresh() { probed = true; await gate; return null; },
    });
    return handle;
  });
  const stop = finish("canceled");
  try {
    assert.ok(probed);
    await bell().flush(f.root.id, agent.id);
    assert.deepEqual(sent, []);
    assert.deepEqual(pauses(), []);
  } finally {
    release();
    await stop;
  }
  assert.deepEqual(pauses(), ["user_canceled"]);
});

test("host signals: a rejected start after a completed turn alerts once across reload", async t => {
  const { f, agent, hook, begin, finish, failStart, bell, pauses } = await turnFixture(t);
  await begin("old");
  const claim = await f.pull();
  await finish("completed");
  // A delayed callback alone cannot stop an idle session or a newer start.
  await f.runtime.onAgentTurnAfter(f.paseo, hook, null, "failed");
  agent.status = "running";
  agent.nextTurnPending = true;
  await f.runtime.onAgentTurnAfter(f.paseo, hook, null, "failed");
  assert.deepEqual(pauses(), []);
  assert.deepEqual(f.state().parentAlerts ?? [], []);
  const settled = "aa9e2bfa-8669-495f-8a0a-990b9043e996";
  await failStart(settled);
  await failStart(settled);
  await bell().flush(f.root.id, f.root.id);
  assert.deepEqual(pauses(), ["turn_failed"]);
  assert.deepEqual(f.state().parentAlerts?.map(a => [a.claimId, a.lastErrorCode]), [[claim.claimId, "TURN_START_FAILED"]]);
  assert.equal(f.queue.size, 1);
  assert.match([...f.queue.values()][0].text, /回合启动失败.*用户.*发.*消息.*归档/);
  await f.restart();
  await failStart(settled);
  success(await f.board({ action: "read" }));
  assert.equal(f.state().parentAlerts?.length, 1);
  assert.equal(f.queue.size, 1);
  await failStart("3047dc62-1134-4d91-b9b0-69264560b6ba");
  assert.equal(f.state().parentAlerts?.length, 2);
});

test("host signals: a rejected start on a claim requires archive then reassignment before another worker can take it", async t => {
  const { f, agent, begin, finish, failStart, bell } = await turnFixture(t, [task("review")]);
  await begin("welcome");
  const claim = await f.pull();
  await finish("completed");
  await failStart("bf7f4fdf-573a-4881-b88f-0c742eb8332b");
  await bell().flush(f.root.id, f.root.id);
  const [alert] = f.state().parentAlerts!;
  assert.partialDeepStrictEqual(alert, { kind: "turn_failed", lastErrorCode: "TURN_START_FAILED", claimId: claim.claimId });
  assert.match(f.queue.get(alert.messageId)!.text,
    /review 回合启动失败.*队列可能已挂起.*请用户打开该会话发一条消息。要换人，先归档该会话，再用 resolve 的 reassign_task 让任务重新排队。/);

  agent.status = "archived";
  agent.archivedAt = new Date().toISOString();
  await f.runtime.onAgentEnded(f.paseo, agent, true);
  const [archivedTask] = f.state().board.tasks;
  assert.partialDeepStrictEqual(archivedTask, { taskId: claim.taskId, status: "claimed", attempt: 1 });
  success(await f.board({ action: "resolve", resolution: "reassign_task", operationId: "replace",
    taskId: claim.taskId, expectedVersion: archivedTask.version }));
  assert.partialDeepStrictEqual(f.state().board.tasks[0], { status: "pending", attempt: 2 });
  await f.runtime["scheduler"](f.paseo, scope.serverId).flush();
  const replacement = await f.pull(1);
  assert.equal(replacement.taskId, claim.taskId);
  assert.equal(replacement.taskAttempt, 2);
  assert.notEqual(replacement.workerId, claim.workerId);
  assert.notEqual(replacement.agentId, agent.id);
});

test("host signals: a failed replacement start is distinct from its canceled predecessor", async t => {
  const { f, begin, finish, failStart, pauses } = await turnFixture(t);
  await begin("old");
  await f.pull();
  const cancel = finish("canceled", true);
  await Promise.all([cancel, failStart("3bbad495-14a0-482e-a580-cefec7f0f1a2")]);
  assert.deepEqual(pauses(), ["turn_failed"]);
  assert.deepEqual(f.state().parentAlerts?.map(a => a.lastErrorCode), ["TURN_START_FAILED"]);
});

test("host signals: an unassigned worker needs its own welcome in the held queue", async t => {
  const { f, agent, failStart, bell, pauses } = await turnFixture(t);
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  const job = f.state().workerDispatchJobs![0];
  let messageId = "unrelated";
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (agent.id === id) Object.assign(handle.queue, { list: async () => ({ held: true, items: [{ id: messageId }] }) });
    return handle;
  });
  await failStart("44d414f7-13e1-4f54-a627-f051d192c93e");
  assert.deepEqual(f.state().parentAlerts ?? [], []);
  assert.deepEqual(pauses(), []);
  messageId = job.initialMessageId;
  const settled = "7f2bbe4d-ee08-47d8-bce6-89578976cc87";
  await failStart(settled);
  await bell().flush(f.root.id, f.root.id);
  assert.partialDeepStrictEqual(f.state().parentAlerts?.[0], { kind: "dispatch_failed", lastErrorCode: "TURN_START_FAILED" });
  assert.match([...f.queue.values()][0].text, /回合启动失败，队列可能已挂起。请用户打开该会话发一条消息，或归档该会话后换人。$/);
  await f.restart();
  await failStart(settled);
  success(await f.board({ action: "read" }));
  assert.equal(f.state().parentAlerts?.length, 1);
  assert.equal(f.queue.size, 1);
});

test("host signals: a rejected welcome can precede handBack and the send receipt", async t => {
  const f = await fixture(t);
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let initial: string | undefined;
  let held = false;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = ref(id);
    if (id === f.root.id) return handle;
    Object.assign(handle.queue, { list: async () => ({ held, items: initial ? [{ id: initial }] : [] }) });
    return Object.assign(handle, { async send(_text: string, options: { messageId: string }) {
      initial = options.messageId;
      const { metadata, parentAgentId } = Object.assign(f.agent(), {
        status: "error", activeTurn: null, lastSettledTurnId: "b97c5ff4-0c9e-4c4c-be9c-43a8baeef116",
      });
      await f.runtime.onAgentTurnAfter(f.paseo, { id, metadata, parentAgentId }, null, "failed");
      held = true;
    } });
  });
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("first")] });
  assert.ok(held);
  assert.equal(f.state().workerDispatchJobs?.[0].phase, "queued");
  assert.deepEqual(f.state().parentAlerts?.map(a => a.lastErrorCode), ["TURN_START_FAILED"]);
  await f.runtime["bells"].get(scope.serverId)!.flush(f.root.id, f.root.id);
  assert.equal(f.queue.size, 1);
});

test("host signals: a commander receives a turn failure once while a background command runs", async t => {
  const { f, begin, finish, bell } = await turnFixture(t);
  await begin("welcome");
  await f.pull();
  Object.assign(f.root, { backgroundWork: { count: 2, runningCount: 1, heartbeatCount: 1 } });
  await finish("failed");
  await bell().flush(f.root.id, f.root.id);
  assert.equal(f.queue.size, 1);
  f.queue.clear();
  await bell().flush(f.root.id, f.root.id);
  assert.equal(f.queue.size, 0);
});

test("host signals: a pending failure survives plugin reload and turn end without reopening the commander", async t => {
  const { f, begin, finish, bell } = await turnFixture(t);
  const { id } = f.root;
  const turnId = "monitoring";
  Object.assign(f.root, { status: "running", activeTurn: { turnId, startedAt: new Date().toISOString() },
    backgroundWork: { count: 1, runningCount: 1 } });
  await f.runtime.onAgentTurnBefore(f.paseo, { id }, turnId);
  await begin("welcome");
  await f.pull();
  await finish("failed");
  await bell().flush(id, id);
  assert.partialDeepStrictEqual(f.state().parentAlerts, [{ kind: "turn_failed", status: "pending", retryCount: 0 }]);
  assert.equal(f.queue.size, 0);

  await f.restart();
  f.runtime.observePaseo(f.paseo);
  await f.runtime.flush();
  await bell().flush(id, id);
  assert.equal(f.queue.size, 0);
  // Paseo defers the stale session reopen until the command exits. No new open or board read.
  Object.assign(f.root, { status: "idle", activeTurn: null, lastSettledTurnId: turnId });
  await f.runtime.onAgentTurnAfter(f.paseo, { id }, turnId, "completed");
  const due = bell().busyDeadline(id);
  if (due !== undefined) await bell().recheckBusy(id, due);
  assert.deepEqual([...f.queue.keys()], [f.state().parentAlerts![0].messageId]);
  assert.equal(f.state().parentAlerts![0].status, "settled");
  f.queue.clear();
  await bell().flush(id, id);
  assert.equal(f.queue.size, 0);
});

async function enqueueTurnFailure(f: Awaited<ReturnType<typeof fixture>>) {
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("fault")] });
  const agent = f.agent();
  await f.runtime.onAgentTurnBefore(f.paseo, agent, "turn-a");
  const claim = await f.pull();
  await f.runtime.onAgentTurnAfter(f.paseo, agent, "turn-a", "failed");
  const deadline = Date.now() + 3_000;
  while (f.state().parentAlerts?.[0]?.status !== "settled" && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const [queued] = f.queue.values();
  assert.ok(queued, JSON.stringify(f.state().parentAlerts));
  assert.match(queued.text, /这一轮失败了/);
  return { agent, claim, queued };
}

test("TURN_FAILED reaches the host queue and drop_task withdraws the exact message outside the Root lock", async t => {
  const f = await fixture(t);
  const { agent, claim, queued } = await enqueueTurnFailure(f);
  agent.status = "closed";
  success(await f.board({ action: "resolve", resolution: "drop_task", taskId: claim.taskId,
    expectedVersion: f.state().board.tasks[0].version, attempt: 1, operationId: "drop" }));
  assert.equal(f.queue.has(queued.id), false);
  assert.deepEqual(f.withdrawals, [queued.id]);
});

for (const trigger of ["drop_task", "read", "worker-close", "root-archive", "root-delete"]) {
  test("cold restart recovers a queued TURN_FAILED and withdraws it once on " +
    (trigger === "read" ? "its event after read" : trigger), async t => {
    const f = await fixture(t);
    const { agent, claim, queued } = await enqueueTurnFailure(f);
    const expectedVersion = f.state().board.tasks[0].version;
    assert.equal(f.state().parentAlerts?.[0].queuedReceiptPending, true);
    const original = f.runtime["bells"].get(scope.serverId);
    assert.ok(original);
    await f.restart();
    assert.equal(f.runtime["bells"].size, 0);
    assert.equal(f.queue.get(queued.id)?.recipient, f.root.id);
    assert.deepEqual(f.withdrawals, []);
    if (trigger === "drop_task") {
      agent.status = "closed";
      success(await f.board({ action: "resolve", resolution: "drop_task", taskId: claim.taskId,
        expectedVersion, attempt: 1, operationId: "drop-cold" }));
    } else if (trigger === "read") {
      const read = success(await f.board({ action: "read" }));
      const alert = f.state().parentAlerts?.find(item => item.messageId === queued.id);
      assert.ok(alert?.queuedReceiptPending && alert.throughSeq);
      assert.equal(f.queue.has(queued.id), true);
      assert.deepEqual(f.withdrawals, []);
      assert.partialDeepStrictEqual(read, { pausedMembers: [
        { agentId: agent.id, roleId, taskId: claim.taskId, attempt: claim.taskAttempt, reason: "turn_failed" },
      ] });
      success(await f.board({ action: "read", taskId: claim.taskId }));
      assert.equal(f.queue.has(queued.id), true);
      const page = success(await f.board({ action: "events", afterSeq: alert.throughSeq - 1 }));
      assert.ok("events" in page && page.events.some(event => event.seq === alert.throughSeq && event.summary === "TURN_FAILED"));
    } else {
      const closing = trigger === "worker-close" ? agent : f.root;
      closing.status = "closed";
      if (closing === f.root) {
        await f.runtime.onAgentEnded(f.paseo, closing);
        assert.ok(f.queue.has(queued.id));
        assert.deepEqual(f.withdrawals, []);
        if (trigger === "root-delete") f.rows.delete(f.root.id);
      }
      await f.runtime.onAgentEnded(f.paseo, closing, trigger === "root-archive");
    }
    const restored = f.runtime["bells"].get(scope.serverId);
    assert.ok(restored && restored !== original);
    assert.equal(f.queue.has(queued.id), false);
    assert.equal(f.state().parentAlerts?.find(alert => alert.messageId === queued.id)?.queuedReceiptPending, false);
    await restored.withdrawStaleQueuedMessages(f.root.id);
    assert.deepEqual(f.withdrawals, [queued.id]);
  });
}

for (const status of ["frozen", "outcome_unknown"] as const) {
  test("cold worker archive withdraws a host-accepted TURN_FAILED before local settlement: " + status, async t => {
    const f = await fixture(t);
    const { agent, queued } = await enqueueTurnFailure(f);
    // Restore the last durable send marker, leaving the accepted host ID in the queue.
    success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, state => ({
      parentAlerts: state.parentAlerts!.map(alert => ({
        ...alert, status, sendAttempted: true, queuedReceiptPending: undefined,
      })),
    })));
    await f.restart();
    assert.equal(f.queue.has(queued.id), true);
    assert.deepEqual(f.withdrawals, []);
    agent.status = "archived";
    await f.runtime.onAgentEnded(f.paseo, agent, true);
    const restored = f.runtime["bells"].get(scope.serverId)!;
    await restored.flush(f.root.id, f.root.id);
    await restored.withdrawStaleQueuedMessages(f.root.id);
    assert.deepEqual(f.withdrawals, [queued.id]);
    assert.equal(f.queue.has(queued.id), false);
    const alert = f.state().parentAlerts?.find(item => item.messageId === queued.id);
    assert.equal(alert?.status, "suppressed");
    assert.equal(alert.queuedReceiptPending, false);
  });
}

for (const outcome of ["failed", "canceled"] as const) {
  test("an older anonymous " + outcome + " after the successor completed cannot pause its claim", async t => {
    const f = await fixture(t);
    await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("a"), task("b")] });
    const first = await f.pull();
    const agent = f.agent();
    const session = { ...agent, openSeq: 7 };
    await f.runtime.onAgentTurnBefore(f.paseo, session, null);
    const result = await f.done(first, true);
    assert.ok("next" in result && result.next);
    const next = outcome === "failed" ? session : { ...session, openSeq: 8 };
    await f.runtime.onAgentTurnBefore(f.paseo, next, null);
    agent.status = "idle";
    await f.runtime.onAgentTurnAfter(f.paseo, next, null, "completed");
    // The hook supplies the current session sequence even for a late callback.
    await f.runtime.onAgentTurnAfter(f.paseo, next, null, outcome);
    const bell = f.runtime["bells"].get(scope.serverId)!;
    assert.ok(bell.getActiveTurnAgentIds().has(agent.id));
    assert.equal(bell.isStopped(agent.id), false);
    await bell.recheckBusy(f.root.id, bell.busyDeadline(f.root.id)!);
    assert.equal(bell.getActiveTurnAgentIds().has(agent.id), false);
    assert.equal(f.state().board.claims?.[0].claimId, result.next.claimId);
    assert.ok(Object.values(f.state().deliveryState ?? {}).every(cursor => !cursor.pausedReason));
    assert.deepEqual(f.state().parentAlerts ?? [], []);
    assert.equal(f.queue.size, 0);
  });
}

test("an overlapping anonymous failure needs the host's current turn and claim before it can pause", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t);
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("a"), task("b")] });
  const first = await f.pull();
  const agent = f.agent();
  await f.runtime.onAgentTurnBefore(f.paseo, agent, null);
  const result = await f.done(first, true);
  assert.ok("next" in result && result.next);
  const timestamp = new Date().toISOString();
  Object.assign(agent, { activeTurn: { turnId: "current", startedAt: timestamp } });
  await f.runtime.onAgentTurnBefore(f.paseo, agent, null);
  assert.equal(f.runtime["turns"].get(agent.id)?.turnGeneration.hostTurnId, "current");
  Object.assign(agent, { activeTurn: null, status: "idle" });
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  let turnId = "old";
  t.mock.method(f.paseo.agents, "ref", (id: string) => Object.assign(ref(id), {
    timeline: { refetch: async () => ({ agentId: id, projection: "projected",
      entries: [{ turnId, timestamp, item: { type: "assistant_message", text: "API Error: 503" } }] }) },
  }));
  await f.runtime.onAgentTurnAfter(f.paseo, agent, null, "failed");
  assert.deepEqual(f.state().parentAlerts ?? [], []);
  turnId = "current";
  await f.runtime.onAgentTurnAfter(f.paseo, agent, null, "completed");
  assert.deepEqual(f.state().parentAlerts?.map(alert => [alert.kind, alert.claimId]),
    [["turn_error_output", result.next.claimId]]);
});

test("late turn.after cannot pause a resident's next claim and zero desired drains after done", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "launch", pool: pool(1), tasks: [task("a"), task("b")] });
  const first = await f.pull();
  const agent = f.agent();
  await f.runtime.onAgentTurnBefore(f.paseo, agent, "first");
  const result = await f.done(first, true);
  assert.ok("next" in result && result.next);
  await f.runtime.onAgentTurnAfter(f.paseo, agent, "first", "failed");
  assert.ok(!f.state().parentAlerts?.length);
  assert.equal(f.state().board.claims?.[0].claimId, result.next.claimId);
  await f.plan({ operationId: "more", tasks: [task("c")], pool: [] });
  await f.plan({ operationId: "shrink", expectedVersion: f.state().workerPool!.poolVersion, pool: pool(0) });
  assert.equal(f.worker().assignment?.taskId, result.next.taskId);
  const stopped = await f.done(result.next, true);
  assert.ok("next" in stopped && stopped.next === null);
  assert.equal(f.state().board.tasks[2].status, "pending");
});

test("Watchdog refreshes stale resident background work before reminding the Commander about another role", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1), tasks: [{ ...task("review"), roleId: "reviewer", priority: 9 }] });
  const agent = Object.assign(f.agent(), { status: "idle", backgroundWork: { count: 1, runningCount: 1 } });
  success(await f.board({ action: "read" }));
  await f.runtime["scheduler"](f.paseo, scope.serverId).flush(rootKey);
  await f.runtime.flush();
  assert.equal(f.worker().assignment, null);
  const cached = f.runtime["views"].get(rootKey)!.context.agentsById.get(agent.id)!.snapshot;
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  const resident = ref(agent.id);
  const refresh = t.mock.method(resident, "refresh");
  t.mock.method(f.paseo.agents, "ref", (id: string) => id === agent.id ? resident : ref(id));

  // The command exits without a turn or another directory scan.
  agent.backgroundWork = { count: 0, runningCount: 0 };
  assert.equal(cached.backgroundWork?.runningCount, 1);
  t.mock.timers.tick(180_000);
  await f.runtime.flush();
  assert.ok(refresh.mock.callCount() > 0);
  assert.equal(f.state().stallState?.reminderCount, 1);
  assert.ok(f.state().journal?.events.some(event => event.kind === "peer_wake" && event.wakeReason === "stall" &&
    event.targetAgentId === f.root.id && event.taskId === "review" && event.summary === "dispatch_ready"));
});

test("Stall reminds the Commander when both residents are waiting after the limit drops to one", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.targetConcurrency = 2;
  await f.plan({ operationId: "start", pool: pool(2), tasks: [task("ready")] });
  Object.assign(f.agent(0), { status: "idle", waitingOn: 1 });
  Object.assign(f.agent(1), { status: "idle", localWaitingOn: 1 });
  f.settings.swarmMode.targetConcurrency = 1;
  success(await f.board({ action: "read" }));
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  await scheduler.schedule(rootKey);
  const view = f.runtime["views"].get(rootKey)!;
  assert.equal(view.totalCap, 1);
  assert.deepEqual(f.state().workerPool?.workers.map(worker => worker.state), ["idle", "idle"]);
  const dirty = t.mock.method(scheduler, "markDirty");
  await f.runtime["evaluateStall"](f.state(), view, Date.now() + 600_000);
  assert.equal(dirty.mock.callCount(), 0);
  assert.equal(f.state().stallState?.reminderCount, 1);
  assert.ok(f.state().journal?.events.some(event => event.kind === "peer_wake" && event.wakeReason === "stall" &&
    event.targetAgentId === f.root.id && event.taskId === "ready" && event.summary === "dispatch_ready"));
});

test("fanout + pool and Stall trigger scheduling before a Commander reminder", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "fanout", pool: pool(1),
    fanout: { roleId, titlePrefix: "Verify", count: 2, targets: ["a", "b"], goalTemplate: "Check {scope}" } });
  const agent = f.agent();
  agent.status = "idle";
  success(await f.board({ action: "read" }, f.root));
  const key = JSON.stringify([scope.serverId, scope.rootCommanderId]);
  const view = f.runtime["views"].get(key)!;
  const scheduler = f.runtime["scheduler"](f.paseo, scope.serverId);
  const dirty = t.mock.method(scheduler, "markDirty");
  await f.runtime["evaluateStall"](f.state(), view, Date.now() + 600_000);
  assert.ok(dirty.mock.callCount());
  await scheduler.flush(key);
  assert.equal(f.state().board.claims?.length, 1);
  assert.equal(f.queue.size, 0);
});

test("v0.21 snapshots stay on manual dispatch after a cold restart with the pool enabled", async t => {
  const f = await fixture(t);
  f.settings.swarmMode.poolEnabled = false;
  const legacy = await f.plan({ operationId: "old", autoDispatch: false, tasks: [task("first")] });
  assert.equal(legacy.dispatches.length, 1);
  await f.restart();
  f.settings.swarmMode.poolEnabled = true;
  const second = await f.plan({ operationId: "second", autoDispatch: false, tasks: [task("second")] });
  assert.equal(second.dispatches.length, 1);
  assert.equal(f.state().board.poolProtocol, undefined);
  assert.equal(f.state().workerPool, undefined);
});


test("file locks follow the seat and local worker/claim versions survive unrelated writes", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "initial", pool: pool(2), tasks: [
    { ...task("one"), claimScopes: ["src"] }, { ...task("two"), dependsOn: ["one"] },
  ] });
  const first = f.agent();
  const input = { action: "claim_next", operationId: "reserve", expectedVersion: f.worker().workerVersion };
  const stale = await f.board({ ...input, expectedVersion: input.expectedVersion + 1 }, first);
  assert.ok(!stale.ok && stale.code === "VERSION_CONFLICT");
  const claimed = success(await f.board(input, first));
  assert.ok("claim" in claimed && claimed.claim);
  const replayed = success(await f.board(input, first));
  assert.ok("replayed" in replayed && replayed.replayed);
  const waiting = success(await f.board({ ...input, operationId: "wait", expectedVersion: f.worker(1).workerVersion }, f.agent(1)));
  assert.equal(waiting.status, "WAITING_DEPENDENCY");
  const { claimId, taskId } = claimed.claim;
  const files = { action: "claim_files", taskId, claimId, paths: ["src/handler.ts"], attempt: 1,
    expectedVersion: f.state().board.tasks[0].version, operationId: "files" };
  assert.equal((await f.board({ ...files, claimId: "wrong" }, first)).ok, false);
  success(await f.board(files, first));
  assert.partialDeepStrictEqual(f.state().board.fileClaims, [{ claimId, slotAttempt: 1 }]);
  const update = { taskId, claimId, action: "update", status: "in_progress", operationId: "work", expectedVersion: 1 };
  success(await f.board(update, first));
  const conflict = await f.board({ ...update, operationId: "stale" }, first);
  assert.ok(!conflict.ok && conflict.code === "VERSION_CONFLICT");
  await f.done(f.state().board.claims![0], true);
  assert.equal(f.state().board.fileClaims?.length, 0);
  assert.equal(f.state().board.tasks[0].evidence, "verified one");
  assert.equal(f.state().board.claims![0].taskId, "two");
});

test("the MCP plan entry defaults to a pool and preserves prior evidence when the next checkout requires verification", async t => {
  const f = await fixture(t);
  Reflect.deleteProperty(f.settings.swarmMode, "poolEnabled");
  const plan = { operationId: "default", tasks: [task("shared")] };
  const receipt = success(await f.runtime.planSwarm(f.paseo, f.root, plan));
  assert.equal(f.state().board.poolProtocol, 1);
  assert.deepEqual(receipt.dispatches, []);
  const first = await f.pull();
  await f.plan({ operationId: "tree", pool: [], tasks: [{ ...task("tree"), isolation: "worktree" }] });
  const finished = await f.done(first, true);
  assert.ok("next" in finished && finished.next === null);
  assert.deepEqual(f.state().board.tasks.map(row => row.status), ["done", "pending"]);
  assert.equal(f.state().board.tasks[0].evidence, "verified shared");
});

test("a same-cursor capacity update refreshes dashboard worker counts on opening to idle", async t => {
  const f = await fixture(t);
  const updates: { state: string; event: SwarmUpdatesEvent }[] = [];
  const stop = f.runtime.subscribeUpdates(scope, event => {
    const worker = f.state()?.workerPool?.workers[0];
    if (worker && event.reason === "capacity") updates.push({ state: worker.state, event });
  });
  t.after(stop);
  await f.plan({ operationId: "warm", pool: pool(1) });
  const opening = updates.find(update => update.state === "opening")?.event;
  const idle = updates.find(update => update.state === "idle")?.event;
  assert.ok(opening && idle);
  assert.equal(idle.eventSeq, opening.eventSeq);
  assert.equal(idle.revision, opening.revision);
  assert.ok(idle.changedSections?.includes("capacity"));
  const { runId, generation } = f.state().board;
  const page = await f.runtime.changes(f.paseo, {
    workspaceId: scope.workspaceId, rootCommanderId: f.root.id, runId, generation, afterSeq: opening.eventSeq!,
    dashboardVersion: 1, poolProjectionVersion: 1,
  });
  assert.deepEqual(page?.events, []);
  assert.deepEqual(page?.workerSummaries?.map(worker => worker.state), ["idle"]);
});

test("only the commander sees the snapshot warning and expired empty pulls cannot acquire new tasks", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "warm", pool: pool(1) });
  const input = { action: "claim_next", operationId: "empty", expectedVersion: f.worker().workerVersion };
  const empty = success(await f.board(input, f.agent()));
  assert.equal(empty.status, "EMPTY");
  assert.ok(!("snapshotWarning" in success(await f.board({ action: "read" }))));
  const state = f.state();
  const actor = { serverId: scope.serverId, rootCommanderId: f.root.id, runId: state.board.runId, generation: state.board.generation,
    agentId: f.root.id, roleId: "commander", bound: true };
  let board = state.board;
  for (let i = 0; i < 5; i++) {
    board = success(enqueueSwarmTasks(board, {
      actor, operationId: "add-" + i, nowMs: Date.now(),
      tasks: Array.from({ length: 28 }, (_, index) => ({ ...task(i + "-" + index), goal: "验".repeat(4000) })),
    })).board;
  }
  const poolOperationDigests = { ...board.poolOperationDigests };
  delete poolOperationDigests[JSON.stringify([f.agent().id, input.operationId])];
  success(await f.runtime["store"].saveState(state, { board: { ...board, poolOperationDigests } }));
  const read = success(await f.board({ action: "read", taskId: "0-0" }));
  assert.ok("snapshotWarning" in read && read.snapshotWarning?.includes("快满"));
  assert.ok(!("snapshotWarning" in success(await f.board({ action: "read" }, f.agent()))));
  assert.partialDeepStrictEqual(await f.board(input, f.agent()), { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(f.state().board.claims?.length ?? 0, 0);
});

test("scale-only retries require a fresh pool version after receipt eviction, including unchanged targets", async t => {
  const f = await fixture(t);
  const resize = { operationId: "warm", pool: pool(1) };
  await f.plan(resize);
  const noop = { ...resize, operationId: "same", expectedVersion: f.state().workerPool!.poolVersion };
  await f.plan(noop);
  await f.plan({ operationId: "queue", pool: [], tasks: [task("waiting")] });
  const state = f.state();
  let board = state.board;
  const actor = { serverId: scope.serverId, rootCommanderId: f.root.id, runId: board.runId, generation: board.generation,
    agentId: f.root.id, roleId: "commander", bound: true };
  for (let i = 0; i < MAX_SWARM_RECENT_POOL_RECEIPTS; i++) {
    board = success(reprioritizeSwarmTask(board, { actor, operationId: "rank-" + i, nowMs: Date.now(),
      taskId: "waiting", taskVersion: board.tasks[0].version, priority: i % 10 })).board;
  }
  success(await f.runtime["store"].saveState(state, { board }));
  for (const input of [resize, noop]) {
    const result = await f.runtime.planDispatch(f.paseo, f.root, input);
    assert.partialDeepStrictEqual(result, {
      ok: false, code: "VERSION_CONFLICT", retry: "read",
      expected: { name: "poolVersion", current: f.state().workerPool!.poolVersion },
    });
  }
  await f.plan({ ...resize, operationId: "fresh", expectedVersion: f.state().workerPool!.poolVersion });
});

test("an enqueue-only plan and scale-only plan preserve target CAS and operation fingerprints", async t => {
  const f = await fixture(t);
  const batch = { operationId: "enqueue", tasks: [task("task")], pool: [] };
  await f.plan(batch);
  assert.equal(f.state().workerPool!.workers.length, 0);
  const collision = await f.runtime.planDispatch(f.paseo, f.root, { ...batch, pool: pool(1) });
  assert.ok(!collision.ok && collision.code === "OPERATION_ID_CONFLICT");
  const resize = { operationId: "resize", expectedVersion: f.state().workerPool!.poolVersion, pool: pool(1) };
  const stale = await f.runtime.planDispatch(f.paseo, f.root, { ...resize, expectedVersion: resize.expectedVersion + 1 });
  assert.ok(!stale.ok && stale.code === "VERSION_CONFLICT");
  assert.equal((await f.plan(resize)).replayed, false);
  assert.equal((await f.plan(resize)).replayed, true);
  assert.equal(f.state().workerPool!.workers.length, 1);
  const split = { ...scope, action: "split_task" as const, taskId: "task", expectedVersion: 1,
    operationId: "split", tasks: [task("left"), task("right")] };
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.root, split)).mode, "applied");
  assert.deepEqual(f.state().board.tasks[0].dependsOn, ["left", "right"]);
  const cancel = { ...scope, action: "cancel_task" as const, taskId: "left", operationId: "cancel", expectedVersion: 1 };
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.root, cancel)).mode, "applied");
  assert.equal(f.state().board.tasks[1].dropped, true);
});

test("plan explains changed settings, preserves the wait across restart and resumes on approval", async t => {
  const f = await fixture(t);
  const plan = async (operationId: string, count: number) => {
    const response = await createSwarmPlanTool(f.runtime).execute({ operationId, pool: pool(count) }, {
      agent: { ...f.root, title: null, parentAgentId: null, background: false, metadata: {} },
      paseo: f.paseo, notifications, signal: new AbortController().signal,
    });
    assert.ok(response.text && !response.isError);
    const receipt = response.structuredContent;
    assert.deepEqual(JSON.parse(response.text.split("\n\n")[1]), receipt);
    assert.ok(receipt && typeof receipt === "object" && "approvalRequired" in receipt);
    if ("hint" in receipt && typeof receipt.hint === "string") assert.ok(response.text.split("\n")[0].includes(receipt.hint));
    return receipt;
  };
  await f.plan({ operationId: "enqueue", tasks: [task("review")], pool: [] });
  addFrontendModel(f.settings);
  const waiting = await plan("scale", 1);
  assert.equal(waiting.approvalRequired, true);
  assert.ok("hint" in waiting && typeof waiting.hint === "string");
  assert.match(waiting.hint, /后端开发.*设置.*\/team dashboard.*成员.*批准授权.*核对.*通过.*继续.*无需重试/);
  const job = f.state().workerDispatchJobs![0];
  assert.equal(job.errorCode, "SETTINGS_CHANGED");
  assert.equal(job.phase, "awaiting_authorization");
  await f.restart();
  const read = success(await f.board({ action: "read" }));
  assert.partialDeepStrictEqual(read, {
    hint: waiting.hint,
    pendingAuthorizations: [{ workerId: job.workerId, roleId, reason: "SETTINGS_CHANGED" }],
  });
  const snapshot = await f.runtime.changes(f.paseo, {
    workspaceId: scope.workspaceId, rootCommanderId: f.root.id, runId: job.runId, generation: job.generation,
    afterSeq: 0, dashboardVersion: 1, poolProjectionVersion: 1,
  });
  assert.partialDeepStrictEqual(snapshot?.dashboard?.workerSummaries, [
    { workerId: job.workerId, state: "provisioning", pauseReason: "SETTINGS_CHANGED" },
  ]);
  assert.partialDeepStrictEqual(await plan("scale", 1), { replayed: true, hint: waiting.hint });
  assert.equal(f.rows.size, 1);
  success(await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "approve_authorization", authorizationId: job.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion,
  }));
  assert.equal(f.state().workerDispatchJobs![0].phase, "queued");
  assert.equal((await f.pull()).taskId, "review");
  const next = await plan("more", 2);
  assert.equal(next.approvalRequired, false);
  assert.ok(!Object.hasOwn(next, "hint"));
  assert.equal(f.rows.size, 3);
  assert.ok(!("pendingAuthorizations" in success(await f.board({ action: "read" }))));
});

test("only the commander sees outstanding approvals and shrinking clears the settings wait", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: pool(1) });
  addFrontendModel(f.settings);
  const plan = await f.plan({ operationId: "increase", pool: pool(2) });
  const tool = createSwarmBoardTool(f.runtime);
  async function read(row: typeof f.root & SwarmCaller) {
    const response = await tool.execute({ action: "read" }, {
      agent: { ...row, title: null, parentAgentId: row.parentAgentId ?? null, background: false, metadata: {} },
      paseo: f.paseo, notifications, signal: new AbortController().signal,
    });
    assert.ok(!response.isError && response.text);
    const [summary, body] = response.text.split("\n\n");
    const receipt = JSON.parse(body);
    if (receipt.pendingAuthorizations) {
      assert.equal(receipt.hint, plan.hint);
      assert.ok(summary.includes(receipt.hint));
    } else {
      assert.ok(!("hint" in receipt));
      assert.doesNotMatch(summary, /批准授权/);
    }
    return receipt;
  }
  assert.deepEqual((await read(f.root)).pendingAuthorizations, [
    { workerId: f.worker(1).workerId, roleId, reason: "SETTINGS_CHANGED" },
  ]);
  assert.ok(!("pendingAuthorizations" in await read(f.agent())));
  await f.plan({ operationId: "shrink", pool: pool(1) });
  assert.equal(f.state().workerDispatchJobs?.[1].errorCode, "CANCELLED");
  assert.ok(!("pendingAuthorizations" in await read(f.root)));
});

test("approval keeps the queued candidate through catalog loss and recovery", async t => {
  const f = await fixture(t);
  const settings: TeamSettingsValues = f.settings;
  const member = settings.presets[0].members.find(item => item.roleId === roleId)!;
  member.additionalModels = [{ provider: "codex", model: "alternate", modeId: "", thinkingOptionId: "", features: {} }];
  const alternate = { id: "alternate", label: "Alternate", isDefault: false, thinkingOptions: [] };
  f.catalog.models.push(alternate);
  const controls = t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
  await f.plan({ operationId: "wait", tasks: [{ ...task("review"), candidate: 2 }], pool: pool(1) });
  controls.mock.restore();
  const job = f.state().workerDispatchJobs![0];
  assert.partialDeepStrictEqual(job, { phase: "awaiting_authorization", model: "alternate" });
  const approve = () => f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "approve_authorization", authorizationId: job.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion,
  });
  f.catalog.models.pop();
  assert.equal((await approve()).code, "UNRESOLVED_MODEL");
  assert.deepEqual(f.state().workerDispatchJobs![0], job);
  assert.equal(f.rows.size, 1);
  const candidates = member.additionalModels;
  member.additionalModels = [];
  assert.equal((await approve()).code, "UNRESOLVED_MODEL");
  assert.deepEqual(f.state().workerDispatchJobs![0], job);
  member.additionalModels = candidates;
  f.catalog.models.push(alternate);
  success(await approve());
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs![0], { phase: "queued", model: "alternate" });
  assert.equal(f.agent().model, "alternate");
  assert.equal((await f.pull()).taskId, "review");
});

test("approval after reload uses the latest preset and model exactly once", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "enqueue", pool: [], tasks: [task("review")] });
  const original = f.state().configGeneration;
  addFrontendModel(f.settings);
  await f.plan({ operationId: "ordinary", pool: pool(1) });
  const job = f.state().workerDispatchJobs![0];
  assert.equal(job.phase, "awaiting_authorization");
  assert.equal(f.state().configGeneration, original);
  const decision = { ...scope, decision: "approve_authorization" as const, authorizationId: job.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion };
  const preset = f.settings.presets[0];
  const backend = preset.members.find(member => member.roleId === roleId)!;
  f.catalog.models.push({ id: "other", label: "Other", isDefault: false, thinkingOptions: [] });
  backend.model = "other";
  preset.id = "other-preset";
  f.settings.defaultPresetId = preset.id;
  await f.restart();
  success(await f.board({ action: "read" }));
  assert.equal(f.state().configGeneration, original);
  assert.equal(f.state().workerDispatchJobs![0].phase, "awaiting_authorization");
  const dirty = t.mock.method(f.runtime["scheduler"](f.paseo, scope.serverId), "markDirty");
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, decision)).mode, "applied");
  assert.equal(f.state().configGeneration, stableGeneration(f.settings));
  assert.equal(f.state().workerDispatchJobs![0].phase, "queued");
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs![0], {
    workerId: job.workerId, presetId: preset.id, model: "other", provider: backend.provider,
  });
  assert.equal(f.worker().model, "other");
  assert.equal(f.agent().model, "other");
  assert.equal((await f.pull()).taskId, "review");
  assert.ok(dirty.mock.calls.some(call => call.arguments[0] === rootKey));
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, decision)).replayed, true);
  assert.equal(f.rows.size, 2);
});

test("approval after a host refusal keeps the provisioned worktree and rechecks the new model", async t => {
  const f = await worktreeFixture(t);
  const ref = f.paseo.workspaces.ref.bind(f.paseo.workspaces);
  const intents = new Map<string, string>();
  t.mock.method(f.paseo.workspaces, "ref", (id: string) => ({
    ...ref(id), agents: { create: async (input: Create) => {
      const intent = JSON.stringify(input.config);
      const previous = intents.get(input.idempotencyKey!);
      if (previous && previous !== intent) throw { code: "INVALID_ARGUMENT" };
      intents.set(input.idempotencyKey!, intent);
      if (intents.size === 1) throw { code: "MODE_REAPPROVAL_REQUIRED" };
      return ref(id).agents.create(input);
    } },
  }));
  await f.plan({ operationId: "wait", pool: pool(1), tasks: [
    { ...task("tree"), isolation: "worktree", baseBranch: "HEAD" },
  ] });
  const before = f.state().workerDispatchJobs![0];
  assert.equal(before.phase, "awaiting_authorization");
  assert.ok(before.checkoutDigest && before.configDigest && before.provisioningDigest);
  f.catalog.models.push({ id: "other", label: "Other", isDefault: false, thinkingOptions: [] });
  f.settings.presets[0].members.find(item => item.roleId === roleId)!.model = "other";
  await f.restart();
  success(await f.board({ action: "read" }));
  success(await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "approve_authorization", authorizationId: before.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion,
  }));
  const after = f.state().workerDispatchJobs![0];
  assert.equal(after.phase, "queued", JSON.stringify([after.phase, after.errorCode]));
  assert.equal(after.targetWorkspaceId, before.targetWorkspaceId);
  assert.equal(after.checkoutDigest, before.checkoutDigest);
  assert.notEqual(after.configDigest, before.configDigest);
  assert.equal(intents.size, 2);
  assert.equal(f.agent().model, "other");
  assert.equal(f.create.mock.callCount(), 1);
});

const oneAdvisor = [{ roleId: "advisor", count: 1 }];

async function failedAdvisor(t: TestContext) {
  const f = await fixture(t);
  f.afterCreate.mock.mockImplementationOnce(() => { f.agent().currentModeId = "unexpected"; });
  const first = success(await f.runtime.planSwarm(f.paseo, f.root, { operationId: "drift", pool: oneAdvisor }));
  assert.partialDeepStrictEqual(first, { workers: { desired: 1, deferred: 1 } });
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs![0], { phase: "failed", errorCode: "LAUNCH_POLICY_DRIFT" });
  assert.equal(f.worker().state, "unknown");
  assert.equal(f.state().workerPool!.leases[0].status, "active");
  assert.deepEqual(f.workerMessages, []);
  return f;
}

function assertAdvisorRetired(f: Awaited<ReturnType<typeof fixture>>) {
  assert.equal(f.worker().state, "retired");
  assert.equal(f.state().workerPool!.leases[0].status, "released");
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs![0], {
    phase: "failed", errorCode: "LAUNCH_POLICY_DRIFT", workerVersion: f.worker().workerVersion,
  });
}

for (const end of ["closed", "archived", "deleted"]) {
  test("planSwarm replaces a failed advisor in the same resize after " + end, async t => {
    const f = await failedAdvisor(t);
    const old = f.agent();
    const expectedVersion = f.state().workerPool!.poolVersion;
    if (end === "archived") old.archivedAt = new Date().toISOString();
    if (end === "closed") old.status = "closed";
    if (end === "deleted") f.rows.delete(old.id);
    await f.restart();
    const input = { operationId: "replace", expectedVersion, pool: oneAdvisor };
    const result = success(await f.runtime.planSwarm(f.paseo, f.root, input));
    assert.partialDeepStrictEqual(result, { workers: { ready: 1, deferred: 0 } });
    assertAdvisorRetired(f);
    assert.notEqual(f.agent(1).id, old.id);
    assert.equal(f.worker(1).roleId, "advisor");
    assert.equal(f.state().workerDispatchJobs![1].phase, "queued");
    assert.equal(success(await f.runtime.planSwarm(f.paseo, f.root, input)).replayed, true);
    assert.equal(f.afterCreate.mock.callCount(), 2);
    assert.equal(f.workerMessages.length, 1);
    success(await f.board({ action: "complete_run", operationId: "finish", expectedVersion: f.state().board.revision }));
    assert.equal(f.state().board.status, "completed");
  });
}

for (const draining of [false, true]) {
  test("complete_run probes a failed advisor on a cold Root, draining=" + draining, async t => {
    const f = await failedAdvisor(t);
    const old = f.agent();
    if (draining) await toggleSwarm(f, false);
    const input = { action: "complete_run", operationId: "finish", expectedVersion: f.state().board.revision };
    const live = await f.board(input);
    assert.partialDeepStrictEqual(live, { ok: false, code: "INVALID_TRANSITION" });
    assert.equal(f.worker().state, "unknown");
    assert.equal(f.state().workerPool!.leases[0].status, "active");
    await f.restart();
    old.status = "closed";
    success(await f.board(input));
    assertAdvisorRetired(f);
    assert.equal(f.state().board.status, "completed");
  });

  test("startup recovers a failed advisor without other pending work, draining=" + draining, async t => {
    const f = await failedAdvisor(t);
    const old = f.agent();
    if (draining) await toggleSwarm(f, false);
    await f.restart();
    old.archivedAt = new Date().toISOString();
    f.runtime.observePaseo(f.paseo);
    await f.runtime.flush();
    await until(() => f.state()?.workerPool?.workers[0].state === "retired");
    assertAdvisorRetired(f);
    assert.equal(f.afterCreate.mock.callCount(), 1);
  });
}

for (const archived of [false, true]) {
  test("a worker lifecycle event rechecks the failed advisor before retirement, archived=" + archived, async t => {
    const f = await failedAdvisor(t);
    const old = f.agent();
    await f.runtime.onAgentEnded(f.paseo, old, archived);
    assert.equal(f.worker().state, "unknown");
    if (archived) old.archivedAt = new Date().toISOString();
    else old.status = "closed";
    await f.runtime.onAgentEnded(f.paseo, old, archived);
    assertAdvisorRetired(f);
  });
}

for (const action of ["approve_authorization", "reject_authorization", "shrink", "complete", "timeout"] as const) {
  test("authorization after opening but before welcome: " + action, async t => {
    const f = await fixture(t);
    const dispatcher = f.runtime["dispatcher"](f.paseo, scope.serverId);
    f.afterCreate.mock.mockImplementationOnce(() => {
      if (action === "timeout") {
        Object.assign(dispatcher["leases"], { probe: 20 });
        t.mock.method(dispatcher["deps"].workers!, "resolveContext", () => new Promise(() => {}), { times: 1 });
      } else {
        f.settings.swarmMode.idleRetireMs = 60_000;
      }
    });
    const plan = { operationId: "wait", pool: pool(1), tasks: [task("review")] };
    await f.plan(plan);
    const job = f.state().workerDispatchJobs![0];
    const old = f.agent();
    assert.ok(job.createNonce && job.openedWithSwarmTools && old);
    assert.equal(job.phase, "awaiting_authorization");
    assert.equal(job.errorCode, action === "timeout" ? "MODE_CEILING_UNVERIFIED" : "SETTINGS_CHANGED");
    assert.deepEqual(f.workerMessages, []);
    await f.restart();
    success(await f.board({ action: "read" }));
    if (action === "complete") {
      success(await f.board({ action: "complete_run", operationId: action, expectedVersion: f.state().board.revision }));
      assert.equal(f.state().board.status, "completed");
    } else if (action === "shrink") {
      await f.plan({ operationId: action, pool: pool(0), expectedVersion: f.state().workerPool!.poolVersion });
    } else {
      const input = { ...scope, decision: action === "timeout" ? "approve_authorization" as const : action,
        operationId: action, expectedVersion: f.state().workerPool!.poolVersion, authorizationId: job.workerId };
      success(await f.runtime.decideSwarmPool(f.paseo, f.root, input));
      assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, input)).replayed, true);
    }
    const next = f.state().workerDispatchJobs![0];
    const lease = f.state().workerPool!.leases[0];
    assert.equal(lease.status, "released");
    assert.equal(resolveSwarmWorkerBinding(f.state(), old.id, f.rows, 2), undefined);
    await assert.rejects(f.runtime.authorizeCreateBefore(f.paseo, f.afterCreate.mock.calls[0].arguments[0]));
    if (action === "approve_authorization" || action === "timeout") {
      assert.equal(next.phase, "queued");
      assert.equal(next.workerEpoch, job.workerEpoch + 1);
      assert.notEqual(next.agentIdempotencyKey, job.agentIdempotencyKey);
      assert.notEqual(next.initialMessageId, job.initialMessageId);
      assert.notEqual(next.createNonce, job.createNonce);
      assert.notEqual(next.preallocatedAgentId, old.id);
      assert.equal(f.worker().agentId, next.preallocatedAgentId);
      assert.equal(lease.agentId, next.preallocatedAgentId);
      assert.equal(f.workerMessages.length, 1);
      assert.partialDeepStrictEqual(f.workerMessages, [{ agentId: next.preallocatedAgentId, messageId: next.initialMessageId }]);
      assert.equal((await f.board({ action: "claim_next", expectedVersion: f.worker().workerVersion,
        operationId: "obsolete" }, old)).ok, false);
      assert.equal((await f.plan(plan)).authoritativeCapacity?.totalRunning, 1);
      assert.equal((await f.pull()).agentId, next.preallocatedAgentId);
    } else {
      assert.equal(next.phase, "failed");
      assert.equal(f.worker().state, "retired");
      assert.deepEqual(f.workerMessages, []);
      if (action !== "complete") {
        assert.partialDeepStrictEqual((await f.plan(plan)).authoritativeCapacity, { totalRunning: 0, totalReserved: 0 });
      }
    }
  });
}

test("approval after an uncertain workspace receipt handles both opening and legacy unknown workers", async t => {
  const f = await worktreeFixture(t);
  f.paseo.workspaces.create = async input => {
    await f.create(input);
    throw new Error("response lost");
  };
  await f.plan({ operationId: "start", pool: pool(1), tasks: [{ ...task("tree"), isolation: "worktree" }] });
  assert.equal(f.worker().state, "unknown");
  const controls = t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
  await f.restart();
  success(await f.board({ action: "read" }));
  const job = f.state().workerDispatchJobs![0];
  assert.equal(job.phase, "awaiting_authorization");
  assert.equal(f.worker().state, "opening");
  controls.mock.restore();
  // Older snapshots left the worker in unknown even after confirming the workspace.
  success(await f.runtime["store"].mutateRoot(scope.serverId, f.root.id, state => ({
    workerPool: { ...state.workerPool!, workers: [{ ...f.worker(), state: "unknown" }] },
  })));
  await f.restart();
  success(await f.board({ action: "read" }));
  const snapshot = await f.runtime.changes(f.paseo, {
    workspaceId: scope.workspaceId, rootCommanderId: f.root.id, runId: job.runId, generation: job.generation,
    afterSeq: 0, dashboardVersion: 1, poolProjectionVersion: 1,
  });
  assert.partialDeepStrictEqual(snapshot?.dashboard?.workerSummaries, [
    { workerId: job.workerId, state: "opening", pauseReason: "MODE_CEILING_UNVERIFIED" },
  ]);
  assert.equal(f.worker().state, "unknown");
  success(await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "approve_authorization", authorizationId: job.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion,
  }));
  assert.equal(f.state().workerDispatchJobs![0].phase, "queued");
  assert.equal(f.worker().workspaceId, "tree");
  assert.equal(f.create.mock.callCount(), 1);
});

test("an on-demand role can be approved while a removed role can only be rejected", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: [], tasks: [task("check")] });
  addFrontendModel(f.settings);
  await f.plan({ operationId: "wait", pool: [...pool(1), { roleId: "reviewer", count: 1 }] });
  const preset = f.settings.presets[0];
  assert.equal(preset.members.find(item => item.roleId === "reviewer")!.enabled, false);
  preset.members = preset.members.filter(item => item.roleId !== roleId);
  await f.restart();
  success(await f.board({ action: "read" }));
  const decide = (role: string, decision: "approve_authorization" | "reject_authorization") =>
    f.runtime.decideSwarmPool(f.paseo, f.root, {
      ...scope, decision, operationId: role + decision, expectedVersion: f.state().workerPool!.poolVersion,
      authorizationId: f.state().workerDispatchJobs!.find(job => job.roleId === role)!.workerId,
    });
  const before = f.state().workerPool!.poolVersion;
  assert.partialDeepStrictEqual(await decide(roleId, "approve_authorization"), {
    ok: false, mode: "rejected", code: "ROLE_REMOVED",
  });
  assert.equal(f.state().workerPool!.poolVersion, before);
  assert.equal(f.rows.size, 1);
  success(await decide(roleId, "reject_authorization"));
  success(await decide("reviewer", "approve_authorization"));
  assert.equal(f.state().workerDispatchJobs!.find(job => job.roleId === "reviewer")!.phase, "queued");
  assert.equal(f.rows.size, 2);
});

test("approval keeps a missing configured model separate from a removed role", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: [], tasks: [task("check")] });
  addFrontendModel(f.settings);
  await f.plan({ operationId: "wait", pool: pool(1) });
  f.settings.presets[0].members.find(item => item.roleId === roleId)!.model = "missing-model";
  const result = await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "approve_authorization", operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion,
    authorizationId: f.worker().workerId,
  });
  assert.equal(result.code, "UNRESOLVED_MODEL");
  assert.match(result.message!, /backend.*missing-model.*刷新.*更换/);
  assert.equal(f.state().workerDispatchJobs![0].phase, "awaiting_authorization");
  assert.equal(f.rows.size, 1);
});

test("manager scaling refreshes the generation atomically with a fresh resize under the same pool policy", async t => {
  const f = await fixture(t);
  await f.plan({ operationId: "start", pool: [], tasks: [task("review")] });
  const original = f.state().configGeneration;
  addFrontendModel(f.settings);
  const scale = { ...scope, action: "scale_pool" as const, pool: pool(1), operationId: "scale",
    expectedVersion: f.state().workerPool!.poolVersion };
  const stale = await f.runtime.mutateSwarmPool(f.paseo, f.root, { ...scale, expectedVersion: scale.expectedVersion + 1 });
  assert.equal(stale.code, "VERSION_CONFLICT");
  assert.equal(f.state().configGeneration, original);
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.root, scale)).mode, "applied");
  const approved = stableGeneration(f.settings);
  assert.notEqual(approved, original);
  assert.equal(f.state().configGeneration, approved);
  assert.equal(f.state().workerDispatchJobs![0].phase, "queued");
  f.settings.presets[0].members.find(member => member.roleId === "frontend")!.additionalModels = [];
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.root, scale)).replayed, true);
  assert.equal(f.state().configGeneration, approved);
  f.settings.swarmMode.maxWorkerPosts--;
  assert.equal((await f.runtime.mutateSwarmPool(f.paseo, f.root, {
    ...scale, operationId: "shrink", pool: pool(0), expectedVersion: f.state().workerPool!.poolVersion,
  })).mode, "applied");
  assert.equal(f.state().configGeneration, approved);
});

test("pending approval accepts a former catalog ID now published as an alias and dispatches the canonical ID", async t => {
  const f = await fixture(t);
  const backend = f.settings.presets[0].members.find(member => member.roleId === roleId)!;
  backend.model = "legacy";
  f.catalog.models[0].id = backend.model;
  const controls = t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("unavailable"); });
  await f.plan({ operationId: "legacy", tasks: [task("a")], pool: pool(1) });
  const job = f.state().workerDispatchJobs![0];
  assert.equal(job.phase, "awaiting_authorization");
  assert.equal(job.model, "legacy");
  controls.mock.restore();
  Object.assign(f.catalog.models[0], { id: "main", aliases: ["legacy"] });
  const decision = { ...scope, decision: "approve_authorization" as const, authorizationId: job.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion };
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, decision)).mode, "applied");
  assert.partialDeepStrictEqual(f.state().workerDispatchJobs![0], { phase: "queued", model: "main" });
  assert.equal(f.worker().model, "main");
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, decision)).replayed, true);
  assert.equal(f.rows.size, 2);
});

test("restart recovers a staged sibling without creating the worker waiting for approval", async t => {
  const f = await fixture(t);
  const controls = t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
  await f.plan({ operationId: "wait", pool: pool(1) });
  controls.mock.restore();
  // Interrupt the new batch after the scheduler has persisted the second worker.
  t.mock.method(f.runtime["dispatcher"](f.paseo, scope.serverId), "dispatchWorkers", async () => []);
  await f.plan({ operationId: "grow", pool: pool(2) });
  const [waiting, staged] = f.state().workerDispatchJobs!;
  assert.equal(waiting.phase, "awaiting_authorization");
  assert.equal(staged.phase, "staged");
  await f.restart();
  const ref = f.paseo.workspaces.ref.bind(f.paseo.workspaces);
  const create = t.mock.fn(ref(scope.workspaceId).agents.create);
  t.mock.method(f.paseo.workspaces, "ref", (id: string) => ({ ...ref(id), agents: { create } }));
  success(await f.board({ action: "read" }));
  await f.runtime["scheduler"](f.paseo, scope.serverId).schedule(rootKey);
  assert.deepEqual(f.state().workerDispatchJobs![0], waiting);
  assert.equal(f.state().workerDispatchJobs![1].phase, "queued");
  assert.deepEqual(create.mock.calls.map(call => call.arguments[0].agentId), [staged.preallocatedAgentId]);
  success(await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "approve_authorization", authorizationId: waiting.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion,
  }));
  assert.equal(f.state().workerDispatchJobs![0].phase, "queued");
  assert.deepEqual(create.mock.calls.map(call => call.arguments[0].agentId),
    [staged.preallocatedAgentId, f.worker().agentId]);
});

test("a missing launch ceiling preserves scale intent and approval adopts the current pool policy", async t => {
  const f = await fixture(t);
  const controls = t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("not available"); });
  const result = await f.plan({ operationId: "needs-approval", tasks: [task("a")], pool: pool(1) });
  assert.deepEqual(result.dispatches, []);
  assert.ok("approvalRequired" in result && result.approvalRequired);
  assert.match(result.hint!, /后端开发.*权限.*批准授权.*核对.*通过.*继续.*无需重试/);
  assert.doesNotMatch(result.hint!, /设置变过|MODE_CEILING_UNVERIFIED|SETTINGS_CHANGED/);
  const job = f.state().workerDispatchJobs![0];
  assert.equal(job.phase, "awaiting_authorization");
  assert.equal(job.errorCode, "MODE_CEILING_UNVERIFIED");
  await f.restart();
  assert.partialDeepStrictEqual(success(await f.board({ action: "read" })), {
    pendingAuthorizations: [{ workerId: job.workerId, roleId, reason: "MODE_CEILING_UNVERIFIED" }],
  });
  assert.equal(f.rows.size, 1);
  const decision = { ...scope, decision: "approve_authorization" as const, authorizationId: job.workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion };
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, undefined, decision)).mode, "rejected");
  controls.mock.restore();
  f.settings.swarmMode.crossProviderPolicy = "same-provider";
  const policy = computeSwarmPoolPolicyGeneration(f.settings.swarmMode);
  assert.notEqual(f.state().poolPolicyGeneration, policy);
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, decision)).mode, "applied");
  assert.equal(f.state().poolPolicyGeneration, policy);
  assert.equal(f.state().workerDispatchJobs![0].phase, "queued");
  assert.equal((await f.runtime.decideSwarmPool(f.paseo, f.root, decision)).replayed, true);
  assert.equal(f.rows.size, 2);
  assert.equal((await f.pull()).taskId, "a");
});

test("a pool policy change after approval reports changed settings and requires another decision", async t => {
  const f = await fixture(t);
  const controls = t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
  await f.plan({ operationId: "wait", pool: pool(1) });
  controls.mock.restore();
  const dispatcher = f.runtime["dispatcher"](f.paseo, scope.serverId);
  const dispatch = dispatcher.dispatchWorker.bind(dispatcher);
  t.mock.method(dispatcher, "dispatchWorker", (...args: Parameters<typeof dispatch>) => {
    f.settings.swarmMode.idleRetireMs = 60_000;
    return dispatch(...args);
  });
  const workerId = f.worker().workerId;
  const decision = await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "approve_authorization", authorizationId: workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion,
  });
  assert.partialDeepStrictEqual(decision, { ok: true, mode: "applied", code: "SETTINGS_CHANGED" });
  const read = success(await f.board({ action: "read" }));
  assert.partialDeepStrictEqual(read, { pendingAuthorizations: [{ workerId, roleId, reason: "SETTINGS_CHANGED" }] });
  assert.ok("hint" in read && read.hint);
  assert.match(read.hint, /已批准.*设置又有变更/);
  assert.equal(f.rows.size, 1);
});

test("approval rechecks live permissions and reports a persistent wait on replay and read", async t => {
  const f = await fixture(t);
  const controls = t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
  const plan = { operationId: "wait", pool: pool(1) };
  await f.plan(plan);
  const decision = { ...scope, decision: "approve_authorization" as const, authorizationId: f.worker().workerId,
    operationId: "approve", expectedVersion: f.state().workerPool!.poolVersion };
  for (const replayed of [false, true]) {
    assert.partialDeepStrictEqual(await f.runtime.decideSwarmPool(f.paseo, f.root, decision), {
      ok: true, mode: "applied", code: "MODE_CEILING_UNVERIFIED", replayed,
    });
    const read = success(await f.board({ action: "read" }));
    assert.ok("hint" in read && read.hint);
    assert.match(read.hint, /已批准.*仍.*权限/);
    assert.equal((await f.plan(plan)).hint, read.hint);
    assert.equal(f.rows.size, 1);
    if (!replayed) await f.restart();
  }
  controls.mock.restore();
  success(await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...decision, operationId: "retry", expectedVersion: f.state().workerPool!.poolVersion,
  }));
  assert.equal(f.state().workerDispatchJobs![0].phase, "queued");
});

test("an older authorization receipt still supports rejection and scale-down after reload", async t => {
  const f = await fixture(t);
  t.mock.method(f.paseo.providers, "listControls", async () => { throw new Error("offline"); });
  await f.plan({ operationId: "wait", pool: pool(2) });
  assert.deepEqual(f.state().workerDispatchJobs?.map(job => job.errorCode), Array(2).fill("MODE_CEILING_UNVERIFIED"));
  await f.restart();
  success(await f.board({ action: "read" }));
  success(await f.runtime.decideSwarmPool(f.paseo, f.root, {
    ...scope, decision: "reject_authorization", authorizationId: f.worker().workerId, operationId: "reject",
    expectedVersion: f.state().workerPool!.poolVersion,
  }));
  const scaled = await f.plan({ operationId: "zero", pool: pool(0) });
  assert.deepEqual(f.state().workerDispatchJobs?.map(job => job.errorCode), ["AUTHORIZATION_REJECTED", "CANCELLED"]);
  assert.ok(f.state().workerPool!.leases.every(lease => lease.status === "released"));
  assert.ok("approvalRequired" in scaled && !scaled.approvalRequired && !scaled.hint);
});

test("reopening a dropped task with an omitted taskId allocates once across retries and restarts", async t => {
  const spec = { roleId, title: "Review the same change", goal: "Verify the original scope" };
  let reopenedId: string | undefined;
  for (const poolEnabled of [true, false]) {
    const f = await fixture(t);
    f.settings.swarmMode.poolEnabled = poolEnabled;
    const plan = (operationId: string) => poolEnabled
      ? f.runtime.planSwarm(f.paseo, f.root, { operationId, tasks: [spec], pool: [] })
      : f.runtime.planDispatch(f.paseo, f.root, { operationId, tasks: [spec], autoDispatch: false });
    success(await plan("first"));
    const original = f.state().board.tasks[0];
    success(await f.board({ action: "resolve", resolution: "drop_task", operationId: "drop",
      taskId: original.taskId, expectedVersion: original.version, attempt: original.attempt }));
    const reopened = success(await plan("reopen"));
    const [prior, current] = f.state().board.tasks;
    assert.equal(prior.dropped, true);
    assert.equal(current.title, original.title);
    assert.equal(current.status, "pending");
    assert.notEqual(current.taskId, original.taskId);
    if (reopenedId) assert.equal(current.taskId, reopenedId);
    reopenedId = current.taskId;
    if (!poolEnabled) assert.equal(reopened.dispatches[0].taskId, current.taskId);
    await f.restart();
    const replay = success(await plan("reopen"));
    assert.ok(replay.replayed);
    assert.equal(replay.revision, reopened.revision);
    assert.deepEqual(replay.dispatches, []);
    assert.deepEqual(f.state().board.tasks.map(row => row.taskId), [original.taskId, current.taskId]);
  }
});

test("an explicit duplicate taskId retains UNMET_DEPENDENCY with an actionable hint", async t => {
  for (const poolEnabled of [true, false]) {
    const f = await fixture(t);
    f.settings.swarmMode.poolEnabled = poolEnabled;
    const input = { tasks: [task("taken")], ...(poolEnabled ? { pool: [] } : { autoDispatch: false }) };
    await f.plan({ ...input, operationId: "first" });
    const revision = f.state().board.revision;
    const duplicate = await f.runtime.planSwarm(f.paseo, f.root, { ...input, operationId: "duplicate" });
    assert.ok(!duplicate.ok && duplicate.code === "UNMET_DEPENDENCY");
    assert.ok("hint" in duplicate && typeof duplicate.hint === "string");
    assert.match(duplicate.hint, /Duplicate taskId "taken".*omit taskId/);
    assert.equal(f.state().board.revision, revision);
    assert.equal(f.state().board.tasks.length, 1);
  }
});
