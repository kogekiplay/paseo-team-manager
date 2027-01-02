import assert from "node:assert/strict";
import { test } from "node:test";
import { LABEL_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { swarmDeliveryKey } from "../../shared/swarm-runtime-state.ts";
import { createSwarmBoardTool } from "../swarm-tools.ts";
import { success, swarmHost } from "./helpers/swarm-host.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";

type Host = Awaited<ReturnType<typeof swarmHost>>;
const hour = 60 * 60_000;

function scope(host: Host) {
  const { workspaceId, id: rootCommanderId } = host.root;
  const { runId, generation } = host.state().board;
  return { workspaceId, rootCommanderId, runId, generation };
}

type Claim = Awaited<ReturnType<Host["start"]>>[number];
function finish({ taskId, claimId, version }: Claim, patch: { operationId?: string; next?: boolean } = {}) {
  return { action: "update", operationId: "finish", taskId, claimId, expectedVersion: version, status: "done", evidence: "verified", ...patch };
}

async function settle(host: Host) {
  for (let i = 0; i < 20; i++) await host.advance(500);
}

async function pendingAssignment(host: Host) {
  success(await host.submit({ operationId: "pool", pool: [{ roleId: "backend", count: 1 }] }));
  const worker = host.agent();
  await host.complete(worker);
  success(await host.enqueue(0, 1));
  await host.flushScheduler();
  // Stop before the Doorbell merge window expires. No turn has started for this assignment.
  const claim = host.state().board.claims?.[0];
  assert.ok(claim && claim.agentId === worker.id);
  assert.ok(host.state().pendingNotifications?.some(item => !item.needsResync &&
    item.taskId === claim.taskId && item.wakeReason === "dependency" && !item.peerWakeRequired));
  return { worker, claim };
}

test("startup delivers a pending assignment once while its commander sleeps until the worker reads", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const { worker, claim } = await pendingAssignment(host);
  await host.close(worker);
  await host.close(host.root);
  const prior = host.notifications.length;
  host.settings.swarmMode.peerWake = false;
  await host.restart(true);
  await settle(host);
  assert.deepEqual(host.opens, [{ id: worker.id, trigger: "message" }]);
  assert.equal(host.root.status, "closed");
  assert.deepEqual(host.notifications.slice(prior).map(item => item.recipient), [worker.id]);
  assert.ok(host.state().journal?.events.some(event => event.kind === "peer_wake" &&
    event.targetAgentId === worker.id && event.deliveryStatus === "queued" && event.taskId === claim.taskId));
  assert.deepEqual(host.state().pendingNotifications, []);
  assert.equal(host.runtime["views"].size, 0);
  const snapshot = await host.runtime.getWorkspaceBoardSnapshot(host.paseo, host.root.id, {
    workspaceId: host.root.workspaceId, dashboardVersion: 1, allowClosedRootRead: true,
  });
  assert.equal(snapshot?.state?.board.claims?.[0].claimId, claim.claimId);
  assert.equal(host.root.status, "closed");

  await host.before(worker, "assignment", true);
  assert.equal(host.root.status, "closed");
  const tool = createSwarmBoardTool(host.runtime);
  const agent = { ...commanderSnapshot(worker.id, worker.cwd, worker.workspaceId), parentAgentId: host.root.id,
    labels: worker.labels ?? {}, metadata: host.creates[0].metadata ?? {} };
  const context = { agent, paseo: host.paseo, signal: new AbortController().signal, notifications };
  const read = await tool.execute({ action: "read" }, context);
  assert.partialDeepStrictEqual(read.structuredContent, { ok: true, claimId: claim.claimId });
  const done = await tool.execute(finish(claim) as Parameters<typeof tool.execute>[0], context);
  assert.partialDeepStrictEqual(done.structuredContent, { ok: true });
  await host.after(worker, "assignment", "completed");
  await settle(host);
  assert.deepEqual(host.opens, [{ id: worker.id, trigger: "message" }, { id: host.root.id, trigger: "reload" }]);
  assert.equal(host.notifications.slice(prior).filter(item => item.recipient === worker.id).length, 1);
  assert.equal(host.sent.length, 1);
  assert.match(host.sent[0], /job-0 已完成/);
});

test("startup retries a frozen worker message with its original ID after the backoff", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const { worker, claim } = await pendingAssignment(host);
  const { serverId, board } = host.state();
  const key = swarmDeliveryKey({ ...board, agentId: worker.id, dispatchId: claim.claimId, attempt: claim.workerEpoch });
  host.timeoutNext("agents.send");
  await host.runtime["bells"].get(serverId)!.flush(host.root.id, worker.id);
  const cursor = host.state().deliveryState?.[key];
  assert.ok(cursor?.inFlightMessageId && cursor.nextRetryAtMs);
  // Only the frozen payload survived compaction.
  success(await host.runtime["store"].mutateRoot(serverId, host.root.id, () => ({ pendingNotifications: [] })));
  await host.close(worker);
  await host.close(host.root);
  const prior = host.notifications.length;
  await host.reload();
  host.runtime.observePaseo(host.paseo);
  await host.runtime.flush();
  assert.deepEqual(host.opens, []);
  await settle(host);
  assert.deepEqual(host.opens, [{ id: worker.id, trigger: "message" }]);
  assert.deepEqual(host.notifications.slice(prior), [{ id: cursor.inFlightMessageId, recipient: worker.id }]);
  assert.equal(host.state().deliveryState?.[key].inFlightMessageId, null);
  await host.reload();
  await settle(host);
  assert.equal(host.notifications.length, prior + 1);
});

test("startup rechecks the sleeping commander after the worker queue probe", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const { worker } = await pendingAssignment(host);
  await host.close(worker);
  await host.close(host.root);
  const { ref } = host.paseo.agents;
  let archived = false;
  t.mock.method(host.paseo.agents, "ref", (id: string) => {
    const agent = ref(id);
    if (id !== worker.id) return agent;
    return { ...agent, queue: { ...agent.queue, async list() {
      const queue = await agent.queue.list();
      Object.assign(host.root, { archivedAt: new Date().toISOString() });
      archived = true;
      return queue;
    } } };
  });
  const prior = host.notifications.length;
  await host.reload();
  assert.ok(archived);
  assert.deepEqual(host.opens, []);
  assert.equal(host.notifications.length, prior);
});

for (const peerWake of [true, false]) {
  test("startup preserves commander alerts alongside a worker mention, peerWake=" + peerWake, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    const [owner, other] = await host.start(2);
    await host.complete(host.agent());
    await host.complete(host.agent(1));
    success(await host.board({ action: "post", operationId: "follow-up", messageKind: "mention",
      toTaskId: owner.taskId, body: "Continue review" }));
    success(await host.board({ action: "post", operationId: "blocked", messageKind: "blocker",
      taskId: other.taskId, body: "Missing input" }, host.agent(1)));
    await host.close(host.agent());
    await host.close(host.agent(1));
    await host.close(host.root);
    const { board, pendingNotifications, criticalAlerts, parentAlerts, deliveryState } = host.state();
    const rootKey = swarmDeliveryKey(board);
    const forRoot = pendingNotifications?.filter(item => !item.needsResync && item.deliveryKey === rootKey);
    assert.ok(forRoot?.length && criticalAlerts?.length && parentAlerts?.length);
    assert.ok(pendingNotifications?.some(item => !item.needsResync && item.wakeReason === "mention"));
    const prior = host.notifications.length;
    host.settings.swarmMode.peerWake = peerWake;
    await host.reload();
    await settle(host);
    assert.deepEqual(host.opens, peerWake ? [{ id: owner.agentId, trigger: "message" }] : []);
    assert.deepEqual(host.notifications.slice(prior).map(item => item.recipient), peerWake ? [owner.agentId] : []);
    assert.deepEqual(host.state().pendingNotifications, peerWake ? forRoot : pendingNotifications);
    assert.deepEqual(host.state().deliveryState?.[rootKey], deliveryState?.[rootKey]);
    assert.deepEqual(host.state().criticalAlerts, criticalAlerts);
    assert.deepEqual(host.state().parentAlerts, parentAlerts);
    await host.reload();
    await settle(host);
    assert.equal(host.root.status, "closed");
    assert.deepEqual(host.sent, []);
  });
}

for (const reason of ["canceled", "failed", "commander canceled", "commander failed",
  "archived", "disabled", "excluded", "unbound", "swarm off"] as const) {
  test("startup leaves the assignment asleep when " + reason, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    const { worker } = await pendingAssignment(host);
    if (reason === "canceled" || reason === "failed") await host.pause(worker, "stop", reason);
    if (reason === "commander canceled") await host.pause(host.root, "stop", "canceled");
    if (reason === "commander failed") await host.pause(host.root, "stop", "failed");
    await host.close(worker);
    await host.close(host.root);
    if (reason === "archived") Object.assign(host.root, { archivedAt: new Date().toISOString() });
    if (reason === "disabled") host.settings.enabled = false;
    if (reason === "swarm off") host.settings.swarmMode.enabled = false;
    if (reason === "excluded") host.settings.excludedDirectories = [host.root.cwd];
    if (reason === "unbound") worker.model = "other";
    const prior = host.notifications.length;
    assert.ok(host.state().pendingNotifications?.length);
    await host.reload();
    await settle(host);
    assert.deepEqual(host.opens, []);
    assert.equal(host.notifications.length, prior);
    if (reason === "canceled" || reason === "failed") {
      assert.ok(host.pauses().includes(reason === "failed" ? "turn_failed" : "user_canceled"));
    }
  });
}

test("a worker reopened by the user delivers to a sleeping commander once and takes the next task", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start(1, 2);
  const worker = host.agent();
  await host.close(worker);
  await host.close(host.root);
  await host.reload();
  await host.paseo.agents.ref(worker.id).reload();
  assert.deepEqual(host.opens, [{ id: worker.id, trigger: "reload" }]);

  await host.before(worker, "continue");
  const read = success(await host.board({ action: "read" }, worker));
  assert.partialDeepStrictEqual(read, { claimId: claim.claimId, tasks: [{ taskId: claim.taskId }] });
  const done = finish(claim, { next: true });
  const first = success(await host.board(done, worker));
  assert.ok("next" in first && first.next);
  assert.equal(first.next.taskId, "job-1");
  assert.partialDeepStrictEqual(await host.board(done, worker), { ok: true, replayed: true });
  await host.after(worker, "continue", "completed");
  await settle(host);
  // This independent result can wake the commander once, even after a replay.
  assert.equal(host.sent.length, 1);
  assert.match(host.sent[0], /job-0 已完成/);
  await host.consumeWake();
  await settle(host);
  assert.equal(host.sent.length, 1);

  await host.close(host.root);
  await host.before(worker, "second");
  success(await host.board(finish(first.next, { operationId: "finish-second" }), worker));
  await host.after(worker, "second", "completed");
  await settle(host);
  const wakes = host.opens.filter(open => open.id === host.root.id);
  assert.deepEqual(wakes, Array(2).fill({ id: host.root.id, trigger: "reload" }));
  // The final task bypasses the five-minute interval for intermediate results.
  assert.equal(host.sent.length, 2);
  assert.match(host.sent[1], /job-1 已完成/);
  assert.doesNotMatch(host.sent[1], /job-0 已完成/);
  await host.consumeWake();
  await settle(host);
  assert.equal(host.sent.length, 2);
});

test("a sleeping commander changes no board action's result for its worker", async t => {
  const results: unknown[][] = [];
  for (const asleep of [false, true]) {
    const host = await swarmHost(t);
    success(await host.plan(3, 1));
    const worker = host.agent();
    const replies: unknown[] = [];
    const task = () => host.state().board.tasks[0];
    const act = async (action: string, input: Record<string, unknown> = {}) => {
      if (asleep) await host.close(host.root);
      const { workerPool, board } = host.state();
      const claim = board.claims?.find(item => item.agentId === worker.id && item.taskId === task().taskId);
      const result = await host.board({ action, ...(action !== "read" && action !== "events" && { operationId: "op-" + replies.length }),
        ...(action === "claim_next" && { expectedVersion: workerPool!.workers[0].workerVersion }),
        ...(["update", "post_tasks", "propose_tasks"].includes(action) && { claimId: claim?.claimId, expectedVersion: claim?.version }),
        ...(["claim_files", "release_files", "send_back"].includes(action) && {
          taskId: task().taskId, attempt: 1, expectedVersion: task().version }), ...input }, worker);
      replies.push([action, result.ok, "code" in result && result.code, Object.keys(result).sort()]);
      assert.notEqual("code" in result && result.code, "INVALID_INPUT", action + JSON.stringify(result));
      return result;
    };
    const { taskId } = task();
    const tasks = [{ title: "Check", roleId: "backend", goal: "Check the change" }];
    success(await act("claim_next"));
    success(await act("read"));
    success(await act("read", { taskId }));
    success(await act("events"));
    success(await act("update", { taskId, status: "in_progress", summary: "half" }));
    success(await act("post", { taskId, messageKind: "finding", body: "seen" }));
    success(await act("post", { messageKind: "mention", toAgentId: host.root.id, body: "please look" }));
    success(await act("post_tasks", { tasks }));
    success(await act("propose_tasks", { tasks: [{ ...tasks[0], title: "Follow up" }] }));
    await act("claim_files", { paths: ["a.ts"] });
    success(await act("release_files", { paths: ["a.ts"] }));
    await act("send_back", { feedback: "again" });
    await act("set_brief", { brief: "goal", expectedVersion: host.state().board.revision });
    await act("complete_run", { expectedVersion: host.state().board.revision });
    await act("reset_corrupted", { expectedVersion: 0 });
    await act("resolve", { resolution: "cancel_task", taskId, expectedVersion: task().version });
    success(await act("update", { taskId, status: "done", evidence: "verified", next: true }));
    if (asleep) {
      assert.equal(host.calls.get("agents.reload"), replies.length);
      await host.close(host.root);
    }
    const plan = await host.runtime.planSwarm(host.paseo, worker, { operationId: "plan", tasks, pool: [] });
    replies.push(["plan", plan.ok, "code" in plan && plan.code]);
    results.push(replies);
  }
  assert.deepEqual(results[1], results[0]);
});

test("two workers and a dashboard write share the same commander reload", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, faults: { "agents.reload": { delayMs: 30 } } });
  const claims = await host.start(2);
  await host.close(host.root);
  const [first, second, manager] = await Promise.all([
    host.board(finish(claims[0]), host.agent()),
    host.board({ action: "read" }, host.agent(1)),
    host.runtime.mutateSwarmPool(host.paseo, host.root, { ...scope(host), action: "scale_pool",
      operationId: "scale", pool: [{ roleId: "backend", count: 2 }], expectedVersion: host.state().workerPool!.poolVersion }),
  ]);
  success(first);
  success(second);
  success(manager);
  assert.equal(host.calls.get("agents.reload"), 1);
  assert.equal(host.opens.length, 1);
});

test("an unsuccessful wake is retryable through team_swarm_board before any write", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  const worker = host.agent();
  await host.close(host.root);
  const tool = createSwarmBoardTool(host.runtime);
  const agent = { ...commanderSnapshot(worker.id, worker.cwd, worker.workspaceId), parentAgentId: host.root.id };
  const update = () => tool.execute(finish(claim) as Parameters<typeof tool.execute>[0],
    { agent, paseo: host.paseo, signal: new AbortController().signal, notifications });
  host.timeoutNext("agents.reload");
  assert.partialDeepStrictEqual((await update()).structuredContent, { ok: false, code: "COMMANDER_WAKE_FAILED", retry: "same" });
  assert.equal(host.state().board.tasks[0].status, "claimed");
  assert.partialDeepStrictEqual((await update()).structuredContent, { ok: true });
  assert.equal(host.state().board.tasks[0].status, "done");
});

test("a member continues when the commander opened but its reload reply was lost", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, firstReload: "lostReply" });
  const [claim] = await host.start();
  await host.close(host.root);
  success(await host.board(finish(claim), host.agent()));
  assert.equal(host.calls.get("agents.reload"), 1);
});

test("a member joins an outstanding commander load and stops waiting before the host RPC expires", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  await host.start();
  await host.close(host.root);
  const { ref } = host.paseo.agents;
  let release!: () => void;
  const loading = new Promise<void>(resolve => { release = resolve; });
  let reloads = 0;
  t.mock.method(host.paseo.agents, "ref", (id: string) => {
    const agent = ref(id);
    return id !== host.root.id ? agent : { ...agent, async reload() {
      reloads++;
      await loading;
      return agent.reload();
    } };
  });
  const read = () => host.board({ action: "read" }, host.agent());
  async function expire(request: ReturnType<typeof read>) {
    let settled = false;
    void request.finally(() => { settled = true; });
    const flush = async () => { for (let i = 0; i < 50; i++) await new Promise(setImmediate); };
    await flush();
    t.mock.timers.tick(11_999);
    await flush();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    assert.partialDeepStrictEqual(await request, { ok: false, code: "COMMANDER_WAKE_FAILED" });
  }
  await expire(read());
  await expire(read());
  const joined = read();
  release();
  success(await joined);
  assert.equal(reloads, 1);
});

test("another member's write while the commander is checked does not reject the caller", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const claims = await host.start(2);
  await host.close(host.root);
  const { ref } = host.paseo.agents;
  let written: ReturnType<Host["board"]> | undefined;
  t.mock.method(host.paseo.agents, "ref", (id: string) => {
    const agent = ref(id);
    return id !== host.agent().id ? agent : { ...agent, async refresh() {
      const row = await agent.refresh();
      // The second worker commits between the first worker's proof and its reload.
      written ??= host.board(finish(claims[1], { operationId: "finish-other" }), host.agent(1));
      await written;
      return row;
    } };
  });
  success(await host.board(finish(claims[0]), host.agent()));
  success(await written!);
  assert.equal(host.calls.get("agents.reload"), 1);
  assert.ok(host.state().board.tasks.every(task => task.status === "done"));
});

test("a host listing that still shows the commander awake cannot reject its worker", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  await host.start();
  await host.close(host.root);
  const { list } = host.paseo.agents;
  let stale = 1;
  t.mock.method(host.paseo.agents, "list", async (...args: Parameters<typeof list>) => {
    const page = await list(...args);
    if (stale-- > 0) for (const { agent } of page.entries) if (agent.id === host.root.id) agent.status = "idle";
    return page;
  });
  success(await host.board({ action: "read" }, host.agent()));
  assert.equal(host.calls.get("agents.reload"), 1);
});

test("a worker settles its task with a sleeping commander after swarm is turned off", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start(1, 2);
  await host.close(host.root);
  host.settings.swarmMode.enabled = false;
  const pull = { action: "claim_next", operationId: "pull", expectedVersion: host.state().workerPool!.workers[0].workerVersion };
  assert.partialDeepStrictEqual(await host.board(pull, host.agent()), { ok: false, code: "SWARM_INACTIVE" });
  assert.equal(host.calls.get("agents.reload") ?? 0, 0);
  success(await host.board(finish(claim), host.agent()));
  assert.equal(host.state().board.tasks[0].status, "done");
  assert.equal(host.calls.get("agents.reload"), 1);
});

test("a worker resumed by a daemon restart delivers to the commander the restart left asleep", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  const worker = host.agent();
  await host.before(worker, "working");
  host.root.status = "closed";
  await host.restart(true);
  success(await host.board(finish(claim), worker));
  await host.after(worker, "startup-1", "completed");
  await settle(host);
  assert.deepEqual(host.opens, [{ id: worker.id, trigger: "startup" }, { id: host.root.id, trigger: "reload" }]);
  assert.equal(host.sent.length, 1);
  assert.match(host.sent[0], /job-0 已完成/);
});

test("a nested commander is loaded for its own worker while its parent stays asleep", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const parent = { ...host.root, id: "parent" };
  host.rows.set(parent.id, parent);
  Object.assign(host.root, { parentAgentId: parent.id,
    labels: { [PARENT_AGENT_ID_LABEL]: parent.id, [LABEL_KEYS.kind]: "commander" } });
  const [claim] = await host.start();
  await host.close(host.root);
  await host.close(parent);
  success(await host.board(finish(claim), host.agent()));
  assert.deepEqual(host.opens, [{ id: host.root.id, trigger: "reload" }]);
  assert.equal(parent.status, "closed");
});

for (const reason of ["archive", "delete", "unbound", "moved", "asleep"] as const) {
  test("worker tools reject " + reason + " without loading a session", async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    await host.start();
    const worker = host.agent();
    if (reason === "asleep") await host.close(worker);
    await host.close(host.root, reason === "archive" || reason === "delete" ? reason : undefined);
    if (reason === "unbound") worker.model = "other";
    if (reason === "moved") worker.parentAgentId = "other";
    assert.partialDeepStrictEqual(await host.board({ action: "read" }, worker), { ok: false, code: "FORBIDDEN_ROLE" });
    assert.equal(host.calls.get("agents.reload") ?? 0, 0);
  });
}

for (const reason of ["archive", "delete", "model change", "workspace change"] as const) {
  test("the binding is rechecked before reload after a directory change: " + reason, async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    await host.start();
    const worker = host.agent();
    await host.close(host.root);
    const { list } = host.paseo.agents;
    t.mock.method(host.paseo.agents, "list", async (...args: Parameters<typeof list>) => {
      const page = await list(...args);
      if (reason === "archive") host.rows.get(host.root.id)!.archivedAt = new Date().toISOString();
      if (reason === "delete") host.rows.delete(host.root.id);
      if (reason === "model change") worker.model = "other";
      if (reason === "workspace change") worker.workspaceId = "other";
      return page;
    }, { times: 1 });
    assert.partialDeepStrictEqual(await host.board({ action: "read" }, worker), { ok: false, code: "FORBIDDEN_ROLE" });
    assert.equal(host.calls.get("agents.reload") ?? 0, 0);
  });
}

for (const outcome of ["canceled", "failed"] as const) {
  test("worker delivery preserves a sleeping commander's " + outcome + " pause", async t => {
    const host = await swarmHost(t, { timers: t.mock.timers });
    const [claim] = await host.start();
    await host.pause(host.root, "stop", outcome);
    await host.close(host.root);
    await host.reload();
    success(await host.board(finish(claim), host.agent()));
    await settle(host);
    assert.deepEqual(host.sent, []);
    assert.ok(host.pauses().includes(outcome === "failed" ? "turn_failed" : "user_canceled"));
    await host.complete(host.root);
    await settle(host);
    assert.equal(host.sent.length, 1);
  });
}

async function propose(host: Host) {
  const [claim] = await host.start();
  const actor = host.agent();
  success(await host.board({
    action: "propose_tasks", operationId: "post", claimId: claim.claimId, expectedVersion: claim.version,
    tasks: [{ title: "Review", roleId: "backend", goal: "Review the change" }],
  }, actor));
  success(await host.board({ action: "update", operationId: "finish", claimId: claim.claimId, taskId: claim.taskId,
    expectedVersion: claim.version, status: "done", evidence: "checked" }, actor));
  await host.complete(actor);
  const task = host.state().board.tasks[1];
  assert.equal(task.approvalState, "proposed");
  return { ...scope(host), taskId: task.taskId, expectedVersion: task.version, operationId: "approve",
    decision: "approve_task" as const };
}

test("after an hour idle, approval wakes the commander and only the needed resident", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
  const request = await propose(host);
  await host.advance(hour);
  assert.equal(host.agent().status, "closed");
  await host.close(host.root);
  await host.reload();
  const { runtime, paseo, root } = host;
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, root.id, {
    workspaceId: root.workspaceId, dashboardVersion: 1, allowClosedRootRead: true,
  });
  assert.equal(snapshot?.state?.board.runId, request.runId);
  assert.deepEqual(host.opens, []);
  success(await runtime.decideSwarmPool(paseo, root, request));
  await host.flushScheduler();
  assert.deepEqual(host.opens, [{ id: root.id, trigger: "reload" }, { id: host.agent().id, trigger: "reload" }]);
  assert.equal(host.state().board.claims?.find(row => row.taskId === request.taskId)?.agentId, host.agent().id);
});

test("brief confirmation and pool scaling load a closed commander", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const { runtime, paseo, root } = host;
  success(await host.board({ action: "set_brief", operationId: "brief", brief: "Review", briefApproval: "required",
    expectedVersion: 0 }));
  await host.close(root);
  success(await runtime.decideBrief(paseo, { ...scope(host), operationId: "confirm", decision: "confirm",
    expectedVersion: host.state().board.revision, briefVersion: host.state().board.brief!.version }));
  assert.equal(host.state().board.brief?.status, "confirmed");
  success(await host.enqueue(0, 1));
  await host.close(root);
  success(await runtime.mutateSwarmPool(paseo, root, { ...scope(host), action: "scale_pool",
    operationId: "scale", pool: [{ roleId: "backend", count: 1 }], expectedVersion: host.state().workerPool!.poolVersion }));
  assert.equal(host.creates.length, 1);
  assert.equal(host.calls.get("agents.reload"), 2);
});

test("approval of a changed worker configuration dispatches from a sleeping commander", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  success(await host.enqueue(0, 1));
  const frontend = host.settings.presets[0].members.find(member => member.roleId === "frontend")!;
  frontend.model = "candidate";
  success(await host.submit({ operationId: "scale", pool: [{ roleId: "backend", count: 1 }] }));
  const job = host.state().workerDispatchJobs![0];
  assert.equal(job.phase, "awaiting_authorization");
  await host.close(host.root);
  success(await host.runtime.decideSwarmPool(host.paseo, host.root, { ...scope(host), operationId: "authorize",
    decision: "approve_authorization", authorizationId: job.workerId, expectedVersion: host.state().workerPool!.poolVersion }));
  assert.equal(host.state().workerDispatchJobs![0].phase, "queued");
  assert.equal(host.calls.get("agents.reload"), 1);
});

test("concurrent decisions share one reload and replay the same operation", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, faults: { "agents.reload": { delayMs: 25 } } });
  const input = await propose(host);
  await host.close(host.root);
  const reject = () => host.runtime.decideSwarmPool(host.paseo, host.root, { ...input, decision: "reject_task" });
  const responses = await Promise.all([reject(), reject()]);
  assert.equal(host.calls.get("agents.reload"), 1);
  assert.deepEqual(responses.map(item => item.replayed).sort(), [false, true], JSON.stringify(responses));
});

test("a failed commander reload is retryable and makes no decision", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const input = await propose(host);
  await host.close(host.root);
  const decide = () => host.runtime.decideSwarmPool(host.paseo, host.root, input);
  host.timeoutNext("agents.reload");
  assert.partialDeepStrictEqual(await decide(), { ok: false, code: "COMMANDER_WAKE_FAILED" });
  assert.equal(host.state().board.tasks[1].approvalState, "proposed");
  success(await decide());
  assert.equal(host.calls.get("agents.reload"), 2);
});

test("commander reload times out before the host RPC and keeps the outstanding load shared", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const input = await propose(host);
  await host.close(host.root);
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const loading = new Promise<void>(resolve => { finish = resolve; });
  const ref = host.paseo.agents.ref;
  const reload = t.mock.fn(async () => {
    start();
    await loading;
    await host.reopen(host.root);
  });
  t.mock.method(host.paseo.agents, "ref", (id: string) => ({ ...ref(id), reload }));
  const decide = () => host.runtime.decideSwarmPool(host.paseo, host.root, input);
  const first = decide();
  await started;
  await host.advance(15_000);
  assert.partialDeepStrictEqual(await first, { ok: false, code: "COMMANDER_WAKE_FAILED" });
  assert.equal(host.state().board.tasks[1].approvalState, "proposed");
  const retry = decide();
  finish();
  success(await retry);
  assert.equal(reload.mock.callCount(), 1);
});

test("a sleeping commander still sees a reported worker exit across restart", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const [claim] = await host.start();
  await host.before(host.agent(), "work");
  await host.close(host.agent());
  for (let i = 0; i < 20; i++) await host.advance(500);
  assert.equal(host.state().parentAlerts?.[0].status, "settled");
  await host.close(host.root);
  await host.reload();
  const snapshot = await host.runtime.getWorkspaceBoardSnapshot(host.paseo, host.root.id, {
    workspaceId: host.root.workspaceId, dashboardVersion: 1, allowClosedRootRead: true,
  });
  assert.ok(snapshot?.summary?.watchdog.warnings.some(warning =>
    warning.kind === "agent_exited_unsubmitted" && warning.claimId === claim.claimId));
  assert.deepEqual(host.opens, []);
});

test("a sleeping commander between queue inspection and the close hook keeps its alert", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  await host.start();
  await host.pause(host.agent(), "failed");
  const alert = host.state().parentAlerts![0];
  assert.equal(alert.status, "pending");
  host.root.status = "closed";
  for (let i = 0; i < 10; i++) await host.advance(500);
  assert.equal(host.state().parentAlerts![0].status, "pending");
  await host.close(host.root);
  await host.reload();
  assert.deepEqual(host.opens, []);
  await host.reopen(host.root);
  for (let i = 0; i < 20; i++) await host.advance(500);
  assert.equal(host.notifications.filter(item => item.id === alert.messageId).length, 1);
});

for (const outcome of ["canceled", "failed"] as const) {
  test("completion survives " + outcome + ", idle cleanup and plugin reload until a clean user turn", async t => {
    const host = await swarmHost(t, { timers: t.mock.timers, idleRuntimeCleanup: true });
    const [claim] = await host.start();
    await host.pause(host.root, "stop", outcome);
    success(await host.board({ action: "update", operationId: "deliver", taskId: claim.taskId, claimId: claim.claimId,
      expectedVersion: claim.version, status: "done", evidence: "reviewed" }, host.agent()));
    await host.complete(host.agent());
    await host.advance(hour);
    const { pendingNotifications, deliveryState, criticalAlerts, capacityDeferrals } = host.state();
    assert.ok(pendingNotifications?.length || criticalAlerts?.length);
    await host.close(host.root);
    await host.reload();
    assert.deepEqual(host.state().deliveryState, deliveryState);
    assert.deepEqual(host.state().pendingNotifications, pendingNotifications);
    assert.deepEqual(host.state().criticalAlerts, criticalAlerts);
    assert.deepEqual(host.state().capacityDeferrals, capacityDeferrals);
    assert.deepEqual(host.opens, []);
    await host.reopen(host.root);
    await host.advance(10000);
    assert.deepEqual(host.sent, []);
    await host.complete(host.root);
    for (let i = 0; i < 20; i++) await host.advance(500);
    assert.equal(host.sent.length, 1);
    assert.deepEqual(host.pauses(), []);
  });
}
