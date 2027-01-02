import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createSwarmBoard, MAX_SWARM_TASKS, registerSwarmTasks } from "../../shared/swarm-board.ts";
import { evaluateSwarmStall } from "../swarm-stall.ts";
import { SwarmReservationSchema } from "../../shared/swarm-capacity.ts";
import {
  appendSwarmEvents, readSwarmJournal, SwarmEventSchema, type SwarmEventDraft, type SwarmWakeReason,
} from "../../shared/swarm-events.ts";
import { SWARM_DOORBELL_LIMITS as limits } from "../../shared/swarm-routing.ts";
import { initialSwarmDeliveryState, SwarmParentAlertKindSchema, SwarmRuntimePrivateStateSchema } from "../../shared/swarm-runtime-state.ts";
import type { SwarmRunMember } from "../../shared/swarm-scope.ts";
import {
  retireSwarmTaskWakes, stageSwarmParentAlert, SwarmDoorbell, swarmMemberDeliveryKey,
  type SwarmDoorbellAgentState, type SwarmDoorbellDependencies, type SwarmDoorbellRoot,
} from "../swarm-doorbell.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const commander: SwarmRunMember = {
  ...scope, agentId: "root", roleId: "commander", status: "idle", bound: true, parentAgentId: null, roleKind: "commander",
};

function fixture(size = 2) {
  const empty = createSwarmBoard({ ...scope, nowMs: 1 });
  assert.ok(empty.ok);
  const tasks = Array.from({ length: size }, (_, index) => ({
    taskId: "T" + index, roleId: "backend", title: "Work", goal: "Review output",
  }));
  const registered = registerSwarmTasks(empty.board, {
    actor: { ...scope, agentId: "root", roleId: "commander", bound: true }, nowMs: 2, operationId: "register", tasks,
  });
  assert.ok(registered.ok);
  const board = structuredClone(registered.board);
  const members = [commander];
  const reservations = board.tasks.map((task, index) => {
    const agentId = "w" + index;
    task.ownerAgentId = agentId;
    task.status = "in_progress";
    const binding = { ...scope, taskId: task.taskId, roleId: task.roleId, dispatchId: "d" + index,
      workspaceId: "ws", parentAgentId: "root" };
    members.push({ ...binding, agentId, status: "idle", roleKind: "worker", provider: "codex", bound: true, attempt: 1 });
    return SwarmReservationSchema.parse({ ...binding, status: "bound", boundAgentId: agentId, depth: 1, isReuse: false,
      deliveryOwner: "doorbell", targetProvider: "codex", createdAtMs: 1, updatedAtMs: 2, expiresAtMs: 100 });
  });
  const root: SwarmDoorbellRoot = {
    board, members, reservations, swarmActive: true, peerWakeEnabled: true,
    pendingNotifications: [], deliveryState: Object.fromEntries(members.map(m =>
      [swarmMemberDeliveryKey(m), initialSwarmDeliveryState(0)])),
  };
  const key = (agentId = "w1") => swarmMemberDeliveryKey(members.find(m => m.agentId === agentId)!);
  const cursor = (agentId = "w1") => root.deliveryState![key(agentId)];
  const host: SwarmDoorbellAgentState = { status: "idle", queue: { held: false, items: [] } };
  let now = 10;
  const timers = new Map<number, { at: number; run: () => void }>();
  let timerId = 0;
  async function advance(ms: number) {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.run();
    }
    await setImmediate();
  }
  const sent: { agentId: string; text: string; messageId: string; sourceAgentId: string }[] = [];
  const events: SwarmEventDraft[] = [];
  const capacity: string[][] = [];
  let locked = false;
  let tail = Promise.resolve();
  function append(...drafts: SwarmEventDraft[]) {
    root.journal = appendSwarmEvents(readSwarmJournal(root), drafts, { revision: board.revision, atMs: now });
    return root.journal.seq;
  }
  const deps: SwarmDoorbellDependencies = {
    now: () => now,
    setTimeoutFn(run, delay) {
      timers.set(++timerId, { run, at: now + delay });
      return timerId;
    },
    clearTimeoutFn(handle) { timers.delete(Number(handle)); },
    withRootLock(_, fn) {
      const result = tail.then(async () => {
        assert.equal(locked, false);
        locked = true;
        try { return await fn(); } finally { locked = false; }
      });
      tail = result.then(() => {}, () => {});
      return result;
    },
    readRootState() {
      assert.ok(locked);
      return root;
    },
    commitRootPatch(_, { context, shouldCommit, parentAlertOverflowAdded, ...patch }) {
      assert.ok(locked);
      if (shouldCommit?.() === false) return { ok: false };
      SwarmRuntimePrivateStateSchema.parse(patch);
      if (context) append(...context.explicitEvents);
      Object.assign(root, patch);
    },
    async inspectAgentState() { return host; },
    async sendAgentMessage(agentId, text, options) {
      assert.equal(locked, false);
      assert.equal(options.activeTurnBehavior, "queue");
      assert.equal(options.sourceAgentServerId, scope.serverId);
      const alert = root.parentAlerts?.find(item => item.messageId === options.messageId);
      if (alert) {
        assert.partialDeepStrictEqual(alert, { status: "frozen", frozenRecipientId: agentId,
          frozenSourceAgentId: options.sourceAgentId, frozenText: text });
      } else {
        assert.equal(cursor(agentId).inFlightMessageId, options.messageId);
        assert.match(cursor(agentId).inFlightPayloadHash!, /^[a-f0-9]{64}$/);
      }
      sent.push({ agentId, text, ...options });
    },
    appendPeerWakeEvent(_, draft) {
      SwarmEventSchema.parse({ ...draft, seq: 1, atMs: now, revision: 1 });
      assert.equal(root.journal?.events.at(-1)?.summary, draft.summary);
      events.push(draft);
    },
    onPendingWakeupChange(_, ids) { capacity.push([...ids]); },
  };
  function intent(target = "w1", source = "w0", summary = "update " + readSwarmJournal(root).seq,
    reason: SwarmWakeReason = "mention") {
    const sender = members.find(m => m.agentId === source)!;
    const messageId = "m" + readSwarmJournal(root).seq;
    board.messages.push({ authorAgentId: source, authorRoleId: sender.roleId, kind: "mention", messageId,
      summary, body: summary, revision: 1, createdAtMs: now, toAgentIds: [target], toRoleIds: [], toTaskIds: [] });
    const seq = append({ kind: "message_posted", actorAgentId: source, actorRoleId: sender.roleId, messageId });
    root.pendingNotifications!.push({ fromSeq: seq, throughSeq: seq, deliveryKey: key(target),
      actorAgentId: source, taskId: sender.taskId, attempt: sender.attempt, wakeReason: reason });
    return seq;
  }
  const bell = new SwarmDoorbell(deps);
  return { bell, deps, root, members, key, cursor, host, advance, timers, sent, events, capacity, intent, append,
    locked: () => locked };
}

for (const kind of SwarmParentAlertKindSchema.options) {
  test("parent notice names the task and gives a next step for " + kind, t => {
    const f = fixture();
    t.after(() => f.bell.dispose());
    const alert = stageSwarmParentAlert(f.root, f.root, {
      kind, ticket: f.root.reservations[0], lastErrorCode: "PROVIDER_ERROR",
    }, 10)!;
    assert.match(alert.frozenText!, /T0 .*请/);
    assert.doesNotMatch(alert.frozenText!, /[A-Z]+_[A-Z]+|peer_wake|status_changed/);
    assert.ok(Buffer.byteLength(alert.frozenText!) <= limits.maxInlineBytes);
    SwarmRuntimePrivateStateSchema.parse({ parentAlerts: [alert] });
  });
}

test("a claimed start failure fits the longest task ID, both reassignment prerequisites and the sibling and child notices", t => {
  const { root, bell } = fixture();
  t.after(() => bell.dispose());
  const [lead, child] = root.board.tasks;
  lead.taskId = "审".repeat(256);
  lead.allowLeadSpawn = true;
  lead.slots = ["a", "b"].map(slotId => ({
    slotId, slotAttempt: 1, roleId: lead.roleId, priority: 1, retries: 0, claimId: null,
  }));
  child.parentTaskId = lead.taskId;
  const childCount = MAX_SWARM_TASKS - 1;
  const alert = stageSwarmParentAlert(root, root, {
    kind: "turn_failed", lastErrorCode: "TURN_START_FAILED", ticket: { ...root.reservations[0], taskId: lead.taskId },
    settledSiblings: true, childCount,
  }, 10)!;
  const text = alert.frozenText!;
  assert.ok(text.startsWith(lead.taskId + " 回合启动失败"));
  assert.match(text, /先归档该会话，等其他认领人退出，处理完子任务，再用 resolve 的 reassign_task 让任务重新排队。/);
  assert.ok(text.endsWith(`同级任务中暂时没有其他工人在执行。还有 ${childCount} 个子任务未结束。`));
  assert.ok(Buffer.byteLength(text) <= limits.maxInlineBytes);
  SwarmRuntimePrivateStateSchema.parse({ parentAlerts: [alert] });
});

test("a Root Stall can address itself while ordinary self-mentions stay suppressed", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const seq = f.append({ kind: "peer_wake", deliveryStatus: "deferred", wakeReason: "stall",
    targetAgentId: "root", actorAgentId: "root", summary: "review" });
  f.root.pendingNotifications!.push({ deliveryKey: f.key("root"), actorAgentId: "root",
    wakeReason: "stall", fromSeq: seq, throughSeq: seq });
  await f.bell.flush("root", "root");
  assert.deepEqual(f.sent.map(item => [item.agentId, item.sourceAgentId]), [["root", "root"]]);
  assert.equal(f.cursor("root").lastNudgedSeq, seq);
  await f.advance(limits.minRecipientIntervalMs);
  f.intent("root", "root");
  await f.bell.flush("root", "root");
  assert.equal(f.sent.length, 1);
});

test("only a full commander read acknowledges terminal review, even with an unchanged cursor", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const seq = f.append({ kind: "status_changed", taskId: "T0", toStatus: "failed" });
  f.root.board.tasks[0].status = "failed";
  const prior = { lastProgressAtMs: 2, lastProgressEventSeq: seq, reminderCount: 0, lastReminderAtMs: null, paused: true };
  f.root.stallState = prior;
  const read = (id: string, taskId?: string) =>
    f.bell.markAgentRead("root", id, seq, f.key(id), () => true, taskId, "read");
  await read("root");
  assert.equal(f.cursor("root").lastReadSeq, seq);
  assert.deepEqual(f.root.stallState, prior);
  f.root.board.tasks[1].status = "done";
  await read("w1");
  await read("root", "T0");
  assert.deepEqual(f.root.stallState, prior);
  await read("root");
  assert.deepEqual(f.root.stallState, { ...prior, lastReminderAtMs: 10 });
  const acknowledged = f.root.stallState;
  await f.advance(100);
  await read("root");
  assert.equal(f.root.stallState, acknowledged);
});

test("a full read cannot acknowledge a failure committed before its receipt takes the root lock", async t => {
  const f = fixture(1);
  t.after(() => f.bell.dispose());
  const [task] = f.root.board.tasks;
  task.status = "claimed";
  const snapshot = f.append({ kind: "task_created", taskId: task.taskId }, { kind: "pool_changed" },
    { kind: "claimed", taskId: task.taskId, attempt: task.attempt, ownerAgentId: "w0" });
  const read = (seq: number) =>
    f.bell.markAgentRead("root", "root", seq, f.key("root"), event => event.seq === snapshot, undefined, "read");
  const receipt = read(snapshot);
  task.status = "failed";
  const failed = f.append({ kind: "status_changed", taskId: task.taskId, toStatus: "in_progress" },
    { kind: "task_updated", taskId: task.taskId }, { kind: "status_changed", taskId: task.taskId, toStatus: "failed" });
  f.root.stallState = { lastProgressAtMs: 10, lastProgressEventSeq: failed, reminderCount: 0, lastReminderAtMs: null, paused: false };
  await receipt;
  assert.equal(f.root.stallState.paused, false);
  await read(failed);
  assert.equal(f.cursor("root").lastReadSeq, 0);
  assert.equal(f.root.stallState.paused, true);
});

test("a tail page acknowledges current progress or the latest Stall across a gap, but skips older events", async t => {
  for (const { page, savedSeq } of [
    { page: "progress", savedSeq: true }, { page: "stall", savedSeq: true }, { page: "stall", savedSeq: false },
  ]) {
    const f = fixture(1);
    t.after(() => f.bell.dispose());
    f.root.board.tasks[0].status = "failed";
    const stall: SwarmEventDraft = { kind: "peer_wake", wakeReason: "stall", targetAgentId: "root", summary: "review" };
    f.append({ kind: "task_created", taskId: "T0" });
    const old = f.append(stall);
    const progress = f.append({ kind: "status_changed", taskId: "T0", toStatus: "failed" });
    const latest = f.append(stall);
    const other = f.append({ kind: "pool_changed" });
    const prior = { lastProgressAtMs: 2, lastProgressEventSeq: savedSeq ? progress : 0,
      reminderCount: 1, lastReminderAtMs: 8, paused: false };
    f.root.stallState = prior;
    const read = (seq: number) =>
      f.bell.markAgentRead("root", "root", seq, f.key("root"), event => event.seq === seq, undefined, "events");
    await read(old);
    await read(other);
    assert.deepEqual(f.root.stallState, prior);
    await read(page === "progress" ? progress : latest);
    assert.equal(f.cursor("root").lastReadSeq, 0);
    assert.deepEqual(f.root.stallState, { ...prior, paused: true });
  }
});

test("capacity deferral escalates once per continuous wait and clears on recovery", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.root.canAdmitWake = id => id === "root";
  f.root.capacityReason = () => "role_cap";
  f.intent();
  await f.bell.flush("root", "w1");
  assert.partialDeepStrictEqual(f.root.capacityDeferrals?.[0], { deliveryKey: f.key(), firstDeferredAtMs: 10,
    reason: "role_cap", nextRetryAtMs: 10 + limits.minRecipientIntervalMs });
  await f.advance(limits.stallAfterMs - 1);
  assert.equal(f.root.parentAlerts?.length ?? 0, 0);
  await f.advance(limits.minRecipientIntervalMs);
  assert.equal(f.root.capacityDeferrals?.[0].escalated, true);
  assert.partialDeepStrictEqual(f.root.parentAlerts?.[0], { kind: "capacity_starved", recipientId: "root",
    taskId: "T1", progressEpoch: 10, lastErrorCode: "ROLE_CAP" });
  await f.advance(limits.mergeWindowMs);
  await f.advance(limits.stallAfterMs);
  assert.deepEqual(f.sent.map(item => item.agentId), ["root"]);
  assert.equal(f.root.parentAlerts?.length, 1);
  f.root.canAdmitWake = () => true;
  await f.advance(limits.minRecipientIntervalMs);
  assert.deepEqual(f.sent.map(item => item.agentId), ["root", "w1"]);
  assert.deepEqual(f.root.capacityDeferrals, []);
});

test("capacity deferral leaves the intent available without charging a wake or pending slot", async () => {
  const f = fixture();
  f.root.canAdmitWake = () => false;
  f.intent();
  await f.bell.flush("root", "w1");
  assert.equal(f.sent.length, 0);
  assert.equal(f.bell.getPendingWakeupAgentIds("root").size, 0);
  assert.equal(f.root.pendingNotifications?.length, 1);
  assert.equal(f.root.wakeAttempts?.length ?? 0, 0);
  f.root.canAdmitWake = () => true;
  await f.advance(limits.minRecipientIntervalMs);
  assert.equal(f.sent.length, 1);
  assert.equal(f.root.pendingNotifications?.length, 0);
  assert.equal(f.root.wakeAttempts?.length, 1);
  f.bell.dispose();
});

async function freezeBeforeSend() {
  const f = fixture();
  const commit = f.deps.commitRootPatch;
  f.deps.commitRootPatch = async (id, patch) => {
    const result = await commit(id, patch);
    if (f.cursor().inFlightMessageId) f.bell.dispose();
    return result;
  };
  const seq = f.intent();
  await f.bell.flush("root", "w1");
  const frozen = f.cursor().inFlightMessageId;
  assert.ok(frozen);
  assert.equal(f.sent.length, 0);
  f.deps.commitRootPatch = commit;
  await f.advance(limits.minRecipientIntervalMs);
  return { f, seq, frozen };
}

test("restart after freezing and before send requires capacity unless the queue already accepted the ID", async () => {
  for (const accepted of [false, true]) {
    const { f, seq, frozen } = await freezeBeforeSend();
    f.root.canAdmitWake = () => false;
    if (accepted) f.host.queue.items = [{ id: frozen }];
    const restarted = new SwarmDoorbell(f.deps);
    await restarted.flush("root", "w1");
    assert.equal(f.sent.length, 0);
    assert.equal(f.root.wakeAttempts?.length, 1);
    if (!accepted) {
      assert.equal(f.cursor().inFlightMessageId, frozen);
      assert.equal(restarted.getPendingWakeupAgentIds("root").size, 0);
      f.root.canAdmitWake = () => true;
      await f.advance(limits.minRecipientIntervalMs);
      assert.deepEqual(f.sent.map(item => item.messageId), [frozen]);
    }
    assert.equal(f.cursor().inFlightMessageId, null);
    assert.equal(f.cursor().lastNudgedSeq, seq);
    assert.equal(f.root.pendingNotifications?.length, 0);
    restarted.dispose();
  }
});

test("recovery rechecks capacity after the second host inspection and still settles a late queue receipt", async () => {
  for (const mode of ["full", "full-without-cache", "accepted"]) {
    const { f, seq, frozen } = await freezeBeforeSend();
    f.root.canAdmitWake = () => true;
    let inspections = 0;
    if (mode !== "full-without-cache") f.deps.currentRootState = () => ({ ...f.root, canAdmitWake: () => inspections < 2 });
    f.deps.inspectAgentState = async () => {
      if (++inspections === 2) {
        if (mode === "full-without-cache") f.root.canAdmitWake = () => false;
        if (mode === "accepted") f.host.queue.items = [{ id: frozen }];
      }
      return f.host;
    };
    const restarted = new SwarmDoorbell(f.deps);
    await restarted.flush("root", "w1");
    assert.equal(inspections, 2);
    assert.equal(f.sent.length, 0, mode);
    assert.equal(f.root.wakeAttempts?.length, 1);
    if (mode !== "accepted") {
      assert.equal(f.cursor().inFlightMessageId, frozen);
      assert.equal(f.root.pendingNotifications?.length, 1);
      assert.equal(restarted.getPendingWakeupAgentIds("root").size, 0);
      f.root.canAdmitWake = () => true;
      f.deps.currentRootState = () => f.root;
      await f.advance(limits.minRecipientIntervalMs);
      assert.deepEqual(f.sent.map(item => item.messageId), [frozen]);
    }
    assert.equal(f.cursor().inFlightMessageId, null);
    assert.equal(f.cursor().lastNudgedSeq, seq);
    assert.equal(f.root.pendingNotifications?.length, 0);
    restarted.dispose();
  }
});

test("500 ms coalescence, pending capacity, private text projection and independent read receipts", async () => {
  const f = fixture();
  f.intent("w1", "w0", "password=example /Users/private");
  await f.bell.ring("root", "w1");
  assert.deepEqual([...f.bell.getPendingWakeupAgentIds("root")], ["w1"]);
  assert.equal(f.bell.getPendingWakeupAgentIds("other").size, 0);
  await f.advance(499);
  const last = f.intent();
  await f.bell.ring("root", "w1");
  assert.equal(f.sent.length, 0);
  assert.equal(f.timers.size, 1);
  await f.advance(1);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /2 条更新/);
  assert.match(f.sent[0].text, /action:"events", afterSeq:0/);
  assert.doesNotMatch(JSON.stringify([f.sent, f.events]), /password|private/);
  assert.equal(f.sent[0].sourceAgentId, "w0");
  assert.equal(f.cursor().lastNudgedSeq, last);
  assert.equal(f.cursor().lastReadSeq, 0);
  assert.equal(f.cursor().inFlightMessageId, null);
  assert.equal(f.events[0].deliveryStatus, "queued");
  assert.equal(f.root.pendingNotifications?.length, 0);
  assert.ok(f.bell.getPendingWakeupAgentIds().has("w1"));
  f.bell.markTurnStarted("w1");
  assert.deepEqual(f.capacity, [["w1"], []]);
  await f.bell.markAgentRead("root", "w1", last);
  await f.bell.markAgentRead("root", "w1", last - 1);
  assert.equal(f.cursor().lastReadSeq, last);
  assert.equal(f.cursor().lastNudgedSeq, last);
  assert.equal(f.timers.size, 0);
});

test("100 busy events and concurrent rings flush once on completion with a compact pointer", async () => {
  const f = fixture();
  f.bell.markTurnStarted("w1");
  for (let i = 0; i < 100; i++) f.intent();
  await Promise.all([f.bell.ring("root", "w1"), f.bell.flush("root", "w1")]);
  assert.equal(f.events.at(-1)?.deliveryStatus, "deferred");
  assert.equal(f.sent.length, 0);
  assert.equal(f.cursor().lastNudgedSeq, 0);
  await f.bell.markTurnEnded("w1", "completed");
  assert.equal(f.sent.length, 1);
  assert.equal(f.cursor().lastNudgedSeq, 100);
  assert.match(f.sent[0].text, /100 条更新/);
  assert.match(f.sent[0].text, /afterSeq:0/);
  assert.doesNotMatch(f.sent[0].text, /message_posted/);
  assert.ok(Buffer.byteLength(f.sent[0].text) < limits.maxInlineBytes);
});

test("an idle commander or worker receives a mention once while background commands keep running", async t => {
  for (const id of ["root", "w1"]) {
    const f = fixture();
    t.after(() => f.bell.dispose());
    f.host.backgroundWork = id === "root" ? { count: 2, runningCount: 1, heartbeatCount: 1 } : { count: 1 };
    f.intent(id);
    await f.bell.flush("root", id);
    await f.bell.flush("root", id);
    assert.deepEqual(f.sent.map(item => item.agentId), [id]);
    assert.equal(f.root.pendingNotifications?.length, 0);
  }
});

test("host activity and held queues always defer, including during a turn.after callback", async () => {
  for (const activity of [
    { status: "running" }, { isBusy: true }, { pendingPermissions: [{}] },
    { nextTurnPending: true }, { activeTurn: {} }, { waitingOn: 1 }, { queue: { held: true, items: [] } },
    { queue: { held: false, items: [{ id: "other" }] } },
  ]) {
    const f = fixture();
    f.intent();
    Object.assign(f.host, activity, { backgroundWork: { count: 1 } });
    await f.bell.ring("root", "w1", { turnEnded: true });
    assert.equal(f.sent.length, 0);
    assert.equal(f.events.at(-1)?.deliveryStatus, "deferred");
    assert.equal(f.root.pendingNotifications?.length, 1);
    assert.equal(f.timers.size, 1);
    Object.assign(f.host, { status: "idle", isBusy: false, pendingPermissions: [],
      nextTurnPending: false, activeTurn: null, waitingOn: false, queue: { held: false, items: [] } });
    await f.advance(limits.minRecipientIntervalMs);
    assert.equal(f.sent.length, 1);
  }
});

test("same-recipient calls serialize outside the Root lock, a concurrent read and newer intent survive settlement", async () => {
  const f = fixture();
  const first = f.intent();
  const withdrawn: string[] = [];
  f.deps.withdrawAgentMessage = async (agentId, id) => {
    assert.equal(f.locked(), false);
    withdrawn.push(agentId + "/" + id);
    return { withdrawn: true };
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    await gate;
  };
  const start = f.bell.flush("root", "w1");
  await setImmediate();
  const duplicate = f.bell.flush("root", "w1", { turnEnded: true });
  const newer = f.intent();
  await f.bell.markAgentRead("root", "w1", first);
  assert.equal(f.sent.length, 1);
  assert.equal(f.cursor().inFlightThroughSeq, first);
  release();
  await Promise.all([start, duplicate]);
  assert.deepEqual(withdrawn, ["w1/" + f.sent[0].messageId]);
  assert.equal(f.cursor().lastReadSeq, first);
  assert.equal(f.cursor().lastNudgedSeq, first);
  assert.equal(f.root.pendingNotifications?.[0].throughSeq, newer);
  await f.advance(limits.minRecipientIntervalMs);
  assert.equal(f.sent.length, 2);
  assert.equal(f.cursor().lastNudgedSeq, newer);
});

test("a partial read retains a merged peer wake until the last event is covered", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const ids: string[] = [];
  f.deps.withdrawAgentMessage = async (_, id) => {
    assert.equal(f.locked(), false);
    ids.push(id);
    return { withdrawn: false, reason: "not_found" };
  };
  const first = f.intent();
  const last = f.intent();
  await f.bell.flush("root", "w1");
  await f.bell.onBoardRead("root", "w1", first);
  assert.deepEqual(ids, []);
  await f.bell.onBoardRead("root", "w1", last);
  await f.bell.withdrawStaleQueuedMessages("root");
  assert.deepEqual(ids, [f.sent[0].messageId]);
});

test("draining pauses an unsent peer mention until the run resumes", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.intent();
  await f.bell.ring("root", "w1");
  f.root.board.status = "draining";
  await f.advance(limits.mergeWindowMs);
  assert.equal(f.sent.length, 0);
  assert.equal(f.root.pendingNotifications?.length, 1);
  f.root.board.status = "active";
  await f.bell.flush("root", "w1");
  assert.deepEqual(f.sent.map(send => send.agentId), ["w1"]);
  assert.deepEqual(f.root.pendingNotifications, []);
});

test("a draining parent lane retries a rejected alert and then sends the next alert once", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.root.board.status = "draining";
  const alerts = f.root.reservations.slice(0, 2).map(ticket =>
    stageSwarmParentAlert(f.root, f.root, { ticket, kind: "turn_failed" }, 10)!);
  const send = f.deps.sendAgentMessage;
  f.deps.listReceiptIds = async () => new Set();
  f.deps.sendAgentMessage = async () => {
    f.deps.sendAgentMessage = send;
    throw Object.assign(new Error("full"), { code: "QUEUE_FULL" });
  };
  await f.bell.flush("root", "root");
  assert.equal(f.root.parentAlerts![0].status, "deferred");
  await f.advance(limits.retryBackoffMs[0]);
  await f.advance(limits.minRecipientIntervalMs);
  assert.deepEqual(f.sent.map(item => item.messageId), alerts.map(alert => alert.messageId));
  assert.deepEqual(f.root.parentAlerts?.map(item => item.status), ["settled", "settled"]);
});

for (const change of ["done", "failed", "cancel_task", "reassign_task", "draining", "completed", "dispose"] as const) {
  test("queued peer wakes retire on " + change + " outside the Root lock", async () => {
    const f = fixture();
    const ids: string[] = [];
    f.deps.withdrawAgentMessage = async (_, id) => {
      assert.equal(f.locked(), false);
      ids.push(id);
      return true;
    };
    f.intent();
    await f.bell.flush("root", "w1");
    const task = f.root.board.tasks[0];
    assert.deepEqual(ids, []);
    if (change === "dispose") await f.bell.dispose();
    else if (change === "draining" || change === "completed") {
      f.root.board.status = change;
      f.deps.readRootState = () => f.root;
      await f.bell.settleDraining("root");
    } else {
      if (change === "cancel_task") task.cancelRequested = true;
      else if (change === "reassign_task") task.attempt++;
      else task.status = change;
      await f.bell.withdrawStaleQueuedMessages("root");
    }
    await f.bell.dispose();
    assert.deepEqual(ids, [f.sent[0].messageId]);
  });
}

test("cancel_task retires pending ready, mention, blocker and exit notices before the worker returns", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.intent();
  f.intent("root", "w0", "blocked", "blocker");
  const ready = f.append({ kind: "task_updated", taskId: "T0", attempt: 1, actorAgentId: "root" });
  f.root.pendingNotifications!.push({ fromSeq: ready, throughSeq: ready, deliveryKey: f.key("w0"),
    actorAgentId: "root", taskId: "T0", attempt: 1, wakeReason: "dependency", peerWakeRequired: false });
  const ticket = f.root.reservations[0];
  assert.ok(stageSwarmParentAlert(f.root, f.root, { ticket, kind: "agent_exited_unsubmitted" }, 10));
  const board = structuredClone(f.root.board);
  board.tasks[0].cancelRequested = true;
  const patch = retireSwarmTaskWakes(f.root, board, []);
  assert.deepEqual(patch.pendingNotifications, []);
  assert.equal(patch.parentAlerts?.[0].status, "suppressed");
});

test("a failed withdrawal retries the same host ID, even with concurrent settlement", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const ids: string[] = [];
  f.deps.withdrawAgentMessage = async (_, id) => {
    ids.push(id);
    if (ids.length === 1) throw new Error("temporary host failure");
  };
  f.intent();
  await f.bell.flush("root", "w1");
  await f.bell.onTaskSettled("root", "T0", 1);
  await f.advance(limits.retryBackoffMs[0]);
  await f.bell.withdrawStaleQueuedMessages("root");
  assert.deepEqual(ids, [f.sent[0].messageId, f.sent[0].messageId]);
});

test("retryable errors roll back, keep unread work and retry with a stable ID", async () => {
  const f = fixture();
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    if (f.sent.length === 1) throw { code: "NOT_ENQUEUED", message: "/Users/private" };
  };
  f.intent();
  await f.bell.flush("root", "w1");
  assert.equal(f.cursor().inFlightMessageId, null);
  assert.equal(f.cursor().lastNudgedSeq, 0);
  assert.equal(f.root.pendingNotifications?.length, 1);
  assert.equal(f.events[0].deliveryStatus, "failed");
  assert.equal(f.events[0].summary, "NOT_ENQUEUED");
  await f.advance(1999);
  assert.equal(f.sent.length, 1);
  await f.advance(1);
  assert.deepEqual(f.sent[1], f.sent[0]);
  assert.equal(f.cursor().lastNudgedSeq, 1);
  assert.equal(f.cursor().retryCount, 0);
});

test("permanent send and inspection errors mark unreachable and cancel retries", async () => {
  for (const code of ["AGENT_NOT_FOUND", "AGENT_ARCHIVED", "AGENT_CLOSED", "closed", "null"]) {
    const f = fixture();
    if (code === "closed") f.host.status = "closed";
    else if (code === "null") f.deps.inspectAgentState = async () => null;
    else f.deps.sendAgentMessage = async () => { throw { code }; };
    f.intent();
    await f.bell.flush("root", "w1");
    assert.equal(f.cursor().pausedReason, "closed");
    assert.equal(f.cursor().inFlightMessageId, null);
    assert.equal(f.events[0].summary, "UNREACHABLE");
    assert.equal(f.events[0].deliveryStatus, "failed");
    f.intent();
    await f.bell.ring("root", "w1");
    assert.equal(f.timers.size, 0);
    assert.equal(f.events.at(-1)?.deliveryStatus, "suppressed");
  }
});

test("unknown acceptance verifies queue.list immediately, or after restart, without duplicating send", async () => {
  for (const immediate of [true, false]) {
    const f = fixture();
    const send = f.deps.sendAgentMessage;
    f.deps.sendAgentMessage = async (...args) => {
      await send(...args);
      if (immediate) f.host.queue.items = [{ id: args[2].messageId }];
      throw { code: "ETIMEDOUT", message: "private error" };
    };
    f.intent();
    await f.bell.flush("root", "w1");
    if (!immediate) {
      assert.equal(f.cursor().lastNudgedSeq, 0);
      assert.equal(f.cursor().inFlightMessageId, f.sent[0].messageId);
      f.bell.dispose();
      f.host.queue.items = [{ id: f.sent[0].messageId }];
      await new SwarmDoorbell(f.deps).flush("root", "w1");
    }
    assert.equal(f.sent.length, 1);
    assert.equal(f.cursor().inFlightMessageId, null);
    assert.equal(f.cursor().lastNudgedSeq, 1);
    assert.equal(f.events.at(-1)?.deliveryStatus, "queued");
  }
});

test("ambiguous retry checks the queue before replay and never absorbs a later intent into a frozen body", async () => {
  const f = fixture();
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    if (f.sent.length === 1) throw new Error("unknown response");
  };
  f.intent();
  await f.bell.flush("root", "w1");
  const next = f.intent();
  await f.advance(2000);
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1], f.sent[0]);
  assert.equal(f.cursor().lastNudgedSeq, 1);
  assert.equal(f.root.pendingNotifications?.[0].throughSeq, next);
});

test("a failed CAS before send never calls the host, and a replaced freeze fences stale settlement", async () => {
  const f = fixture();
  const commit = f.deps.commitRootPatch;
  f.intent();
  f.deps.commitRootPatch = () => ({ ok: false });
  await assert.rejects(f.bell.flush("root", "w1"), /DOORBELL_COMMIT_FAILED/);
  assert.equal(f.sent.length, 0);
  f.deps.commitRootPatch = commit;
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    f.cursor().inFlightMessageId = "newer";
  };
  await f.bell.flush("root", "w1");
  assert.equal(f.cursor().lastNudgedSeq, 0);
  assert.equal(f.cursor().inFlightMessageId, "newer");
});

test("retry exhaustion opens a five-minute circuit and admits one probe after cooldown", async () => {
  const f = fixture();
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    throw { accepted: false };
  };
  f.intent();
  await f.bell.flush("root", "w1");
  for (const delay of limits.retryBackoffMs) await f.advance(delay);
  assert.equal(f.sent.length, 3);
  assert.equal(f.root.wakeAttempts?.length, 3);
  await f.advance(limits.rateWindowMs - 42_000);
  assert.equal(f.sent.length, 4);
  assert.equal(f.cursor().pausedReason, "circuit_breaker");
  await f.advance(limits.circuitBreakerMs - 1);
  assert.equal(f.sent.length, 4);
  f.deps.sendAgentMessage = send;
  await f.advance(1);
  assert.equal(f.sent.length, 5);
  assert.equal(f.cursor().pausedReason, null);
});

test("deduplicates same content, rate limits pairs and cuts off no-progress ping-pong", async () => {
  const f = fixture();
  f.intent("w1", "w0", "same content");
  await f.bell.flush("root", "w1");
  await f.advance(8000);
  f.intent("w1", "w0", "same content");
  await f.bell.flush("root", "w1");
  assert.equal(f.events.at(-1)?.summary, "DUPLICATE");
  for (let index = 0; index < 3; index++) {
    f.intent();
    await f.bell.flush("root", "w1");
    await f.advance(8000);
  }
  assert.equal(f.sent.length, 3);
  assert.equal(f.events.at(-1)?.summary, "RATE_LIMIT");
  const other = fixture();
  for (const [source, target] of [["w0", "w1"], ["w1", "w0"], ["w0", "w1"], ["w1", "w0"]]) {
    other.intent(target, source);
    await other.bell.flush("root", target);
    await other.advance(8000);
  }
  assert.equal(other.sent.length, 3);
  assert.equal(other.events.at(-1)?.summary, "CIRCUIT_BREAKER");
});

test("recipient, sender mention and per-run budgets apply across different pairs", async () => {
  const f = fixture(10);
  for (let i = 0; i < 7; i++) {
    f.intent("w9", "w" + i);
    await f.bell.flush("root", "w9");
    await f.advance(8000);
  }
  assert.equal(f.sent.length, limits.recipientPerMinute);
  const g = fixture(10);
  for (let i = 1; i <= 9; i++) {
    g.intent("w" + i);
    await g.bell.flush("root", "w" + i);
  }
  assert.equal(g.sent.length, limits.senderMentionsPerMinute);
  const root = fixture(33);
  for (let i = 0; i < 33; i++) {
    root.intent("w" + i, "root");
    await root.bell.flush("root", "w" + i);
  }
  assert.equal(root.sent.length, limits.rootSenderMentionsPerMinute);
  const h = fixture(18);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 17; j++) {
      const target = "w" + j;
      h.intent(target, "w" + ((j + i + 1) % 18), undefined, "contract");
      await h.bell.flush("root", target);
    }
    await h.advance(8000);
  }
  assert.equal(h.sent.length, limits.runPerMinute);
});

test("late turn.after cannot clear a newer turn, failed/canceled turns pause the recipient and alert the parent", async () => {
  for (const outcome of ["failed", "canceled"] as const) {
    const f = fixture();
    const old = f.bell.markTurnStarted("w1", { rootId: "root" });
    const current = f.bell.markTurnStarted("w1", { rootId: "root" });
    f.intent();
    await f.bell.ring("root", "w1");
    await f.bell.markTurnEnded("w1", "completed", { openSeq: old });
    assert.ok(f.bell.getActiveTurnAgentIds().has("w1"));
    await f.bell.markTurnEnded("w1", outcome, { openSeq: current });
    await f.bell.markTurnEnded("w1", "completed", { rootId: "root" });
    await f.bell.flush("root", "w1");
    await f.advance(limits.mergeWindowMs);
    assert.equal(f.cursor().pausedReason, outcome === "failed" ? "turn_failed" : "user_canceled");
    assert.equal(f.sent.some(send => send.agentId === "w1"), false);
    assert.equal(f.sent[0].agentId, "root");
    assert.equal(f.sent[0].sourceAgentId, "w1");
    assert.match(f.sent[0].text, outcome === "failed" ? /这一轮失败了/ : /这一轮已取消/);
  }
});

function completeBranch(f: ReturnType<typeof fixture>, index: number) {
  const task = f.root.board.tasks[index];
  task.status = "done";
  const source = { actorAgentId: task.ownerAgentId!, taskId: task.taskId, attempt: task.attempt };
  const seq = f.append({ ...source, kind: "status_changed", toStatus: "done" });
  f.root.pendingNotifications!.push({ ...source, deliveryKey: f.key("root"), wakeReason: "completion",
    fromSeq: seq, throughSeq: seq });
  return seq;
}

function queueFailureReview(f: ReturnType<typeof fixture>) {
  f.root.board.tasks[0].status = "failed";
  const source = { actorAgentId: "root", taskId: "T0", attempt: 1, wakeReason: "stall" as const };
  const seq = f.append({ ...source, kind: "peer_wake", targetAgentId: "root", deliveryStatus: "deferred", summary: "review" });
  f.root.pendingNotifications!.push({ ...source, deliveryKey: f.key("root"), fromSeq: seq, throughSeq: seq });
}

test("a previous cycle's unsent Stall is retired and cannot join the next completion", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  queueFailureReview(f);
  const progress = f.append({ kind: "status_changed", taskId: "T1", toStatus: "in_progress" });
  f.root.stallState = { lastProgressAtMs: 10, lastProgressEventSeq: progress, reminderCount: 0, lastReminderAtMs: null, paused: false };
  const before = structuredClone(f.root);
  const done = completeBranch(f, 1);
  const patch = retireSwarmTaskWakes(before, f.root.board, []);
  assert.deepEqual(patch.pendingNotifications, []);

  // A restored outbox can still contain the old intent. Revalidate it at delivery too.
  f.root.stallState.lastProgressEventSeq = done;
  await f.bell.flush("root", "root");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /T1 已完成/);
  assert.doesNotMatch(f.sent[0].text, /T0|有待确认/);
  assert.deepEqual(f.root.pendingNotifications, []);
});

test("older snapshots can supersede a pending Stall before any task retires", async t => {
  for (const compacted of [false, true]) {
    const f = fixture();
    t.after(() => f.bell.dispose());
    queueFailureReview(f);
    f.root.stallState = { lastProgressAtMs: 2, lastProgressEventSeq: 0, reminderCount: 1, lastReminderAtMs: 10, paused: true };
    if (compacted) await f.advance(1);
    const task = f.root.board.tasks[1];
    task.status = "claimed";
    task.createdAtMs = compacted ? 11 : 10;
    task.updatedAtMs = task.createdAtMs;
    const head = f.append({ kind: "task_created", taskId: task.taskId });
    if (compacted) f.root.journal = { seq: head, evictedThroughSeq: head, events: [] };
    assert.deepEqual(retireSwarmTaskWakes(f.root, f.root.board, []).pendingNotifications, []);
    await f.bell.flush("root", "root");
    assert.deepEqual(f.root.pendingNotifications, []);
    assert.deepEqual(f.sent, []);
  }
});

test("completion alone waits five minutes after any Commander wake and coalesces across restart", async t => {
  const f = fixture(4);
  f.intent("root", "w3");
  await f.bell.flush("root", "root");
  assert.equal(f.cursor("root").lastWakeAtMs, 10);
  await f.bell.dispose();
  const restored = new SwarmDoorbell(f.deps);
  t.after(() => restored.dispose());
  await f.advance(10_000);
  completeBranch(f, 0);
  await restored.flush("root", "root");
  assert.equal(f.sent.length, 1);
  await f.advance(200_000);
  completeBranch(f, 1);
  completeBranch(f, 2);
  await restored.ring("root", "root");
  await f.advance(89_999);
  assert.equal(f.sent.length, 1);
  await f.advance(1);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /T0 已完成.*T1 已完成.*T2 已完成/s);
  assert.deepEqual(f.root.pendingNotifications, []);
  await f.advance(300_000);
  assert.equal(f.sent.length, 2);
});

test("reading one completion past a gap keeps only the unread branch", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  completeBranch(f, 0);
  const last = completeBranch(f, 1);
  await f.bell.markAgentRead("root", "root", last, f.key("root"), event => event.seq === last, undefined, "events");
  assert.equal(f.cursor("root").lastReadSeq, 0);
  await f.bell.flush("root", "root");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /T0 已完成/);
  assert.doesNotMatch(f.sent[0].text, /T1/);
});

test("the final completion immediately flushes waiting branches and excludes obsolete attempts", async t => {
  const f = fixture(4);
  t.after(() => f.bell.dispose());
  f.cursor("root").lastWakeAtMs = 10;
  completeBranch(f, 0);
  completeBranch(f, 1);
  completeBranch(f, 2);
  await f.bell.flush("root", "root");
  assert.equal(f.sent.length, 0);
  f.root.board.tasks[1].attempt++;
  f.root.board.tasks[1].status = "failed";
  f.root.board.tasks[2].status = "failed";
  completeBranch(f, 3);
  await f.bell.flush("root", "root");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /T0 已完成.*T3 已完成/s);
  assert.doesNotMatch(f.sent[0].text, /T1|T2/);
});

for (const reason of ["mention", "blocker", "completion"] as const) {
  test("a pending completion timer yields to a new ring for " + reason, async t => {
    const f = fixture();
    t.after(() => f.bell.dispose());
    f.cursor("root").lastWakeAtMs = 10;
    await f.advance(10_000);
    completeBranch(f, 0);
    await f.bell.ring("root", "root");
    await f.advance(5_000);
    assert.equal(f.sent.length, 0);
    if (reason === "completion") completeBranch(f, 1);
    else f.intent("root", "w1", "please review", reason);
    await f.bell.ring("root", "root");
    await f.advance(limits.mergeWindowMs);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /T0 已完成/);
    assert.match(f.sent[0].text, reason === "completion" ? /T1 已完成/ : /please review/);
    assert.deepEqual(f.root.pendingNotifications, []);
    await f.advance(300_000);
    assert.equal(f.sent.length, 1);
  });
}

test("native suppresses generic completion but allows collaboration, doorbell owns managed completion", async () => {
  for (const owner of ["native", "doorbell"] as const) {
    const f = fixture();
    f.root.reservations[0].deliveryOwner = owner;
    f.root.board.tasks[0].status = "done";
    f.intent("root", "w0", "done", "completion");
    await f.bell.flush("root", "root");
    assert.equal(f.sent.length, Number(owner === "doorbell"));
    if (owner === "native") {
      assert.equal(f.events[0].deliveryStatus, "suppressed");
      f.root.board.tasks[0].status = "in_progress";
      f.intent();
      await f.bell.flush("root", "w1");
      assert.equal(f.sent[0].agentId, "w1");
    }
  }
});

test("read before flush, stale binding, compacted history and disabled mode respect recipient visibility", async () => {
  const f = fixture();
  f.intent();
  await f.bell.ring("root", "w1");
  await f.bell.markAgentRead("root", "w1", 1);
  await f.advance(500);
  assert.equal(f.sent.length, 0);
  assert.equal(f.cursor().lastNudgedSeq, 0);
  f.intent();
  await f.bell.flush("root", "w1", { deliveryKey: f.key("w0") });
  assert.equal(f.sent.length, 0);
  f.root.pendingNotifications = [{ needsResync: true, fromSeq: 1, throughSeq: 2 }];
  await f.bell.flush("root", "w0");
  assert.equal(f.sent.length, 0);
  await f.bell.flush("root", "w1");
  assert.equal(f.sent.length, 1);
  const g = fixture();
  g.intent();
  g.root.swarmActive = false;
  await g.bell.flush("root", "w1");
  assert.equal(g.sent.length, 0);
});

test("dispose clears all merge, retry and capacity state and makes queued callbacks inert", async () => {
  const f = fixture();
  f.intent();
  f.intent("root");
  await f.bell.ring("root", "w1");
  f.deps.sendAgentMessage = async () => { throw { accepted: false }; };
  await f.bell.flush("root", "root");
  assert.equal(f.timers.size, 2);
  const stale = [...f.timers.values()];
  f.bell.dispose();
  assert.equal(f.bell.getPendingWakeupAgentIds().size, 0);
  assert.equal(f.timers.size, 0);
  for (const timer of stale) timer.run();
  await f.bell.ring("root", "w1");
  await f.advance(60000);
  assert.equal(f.sent.length, 0);
  assert.equal(f.timers.size, 0);
});

test("host acceptance survives a failed post-send commit, trimmed journal and sender retirement", async () => {
  const f = fixture();
  const commit = f.deps.commitRootPatch;
  f.deps.commitRootPatch = (id, patch) => {
    if (patch.context) throw new Error("disk unavailable");
    return commit(id, patch);
  };
  f.intent();
  await assert.rejects(f.bell.flush("root", "w1"), /disk unavailable/);
  const { messageId } = f.sent[0];
  assert.equal(f.cursor().inFlightMessageId, messageId);
  assert.equal(f.cursor().lastNudgedSeq, 0);
  f.bell.dispose();
  f.root.journal = { seq: 1, evictedThroughSeq: 1, events: [] };
  f.members[1].archived = true;
  f.host.queue.items = [{ id: messageId }];
  f.deps.commitRootPatch = commit;
  const restored = new SwarmDoorbell(f.deps);
  await restored.ring("root", "w1");
  assert.equal(f.sent.length, 1);
  assert.equal(f.cursor().lastNudgedSeq, 1);
  assert.equal(f.cursor().lastReadSeq, 0);
  assert.equal(f.cursor().inFlightMessageId, null);
  restored.dispose();
});

test("an explicit read retires uncertain delivery without replay or a false host receipt", async () => {
  const f = fixture();
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    throw new Error("timeout");
  };
  f.intent();
  await f.bell.flush("root", "w1");
  await f.bell.markAgentRead("root", "w1", 1);
  await f.advance(2000);
  assert.equal(f.sent.length, 1);
  assert.equal(f.cursor().lastReadSeq, 1);
  assert.equal(f.cursor().lastNudgedSeq, 0);
  assert.equal(f.cursor().inFlightMessageId, null);
  assert.equal(f.timers.size, 0);
});

test("a replaced recipient binding cancels the old timer without consuming the new attempt", async () => {
  const f = fixture();
  const old = f.key();
  f.intent();
  await f.bell.ring("root", "w1", { deliveryKey: old });
  const [oldTimer] = f.timers.values();
  f.members[2].dispatchId = "new-dispatch";
  f.root.reservations[1].dispatchId = "new-dispatch";
  const seq = f.intent();
  await f.bell.ring("root", "w1", { deliveryKey: f.key() });
  oldTimer.run();
  await f.bell.ring("root", "w1", { deliveryKey: old });
  await f.advance(500);
  assert.equal(f.sent.length, 1);
  assert.equal(f.cursor().lastNudgedSeq, seq);
  assert.equal(f.root.deliveryState![old].lastNudgedSeq, 0);
  assert.match(f.sent[0].text, /afterSeq:1/);
});

test("orphan stop callbacks cannot allocate a Doorbell entry without a binding or turn", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.bell.registerStop("archived", "failed", {});
  await f.bell.markTurnEnded("another", "failed");
  assert.equal(f.bell["unscopedStops"].size, 0);
});

test("a stop before the first ring and a canceled merge timer both fence later callbacks", async () => {
  for (const before of [true, false]) {
    const f = fixture();
    f.bell.markTurnStarted("w1");
    if (before) await f.bell.markTurnEnded("w1", "canceled");
    else await f.bell.markTurnEnded("w1", "completed");
    f.intent();
    await f.bell.ring("root", "w1");
    const late = [...f.timers.values()];
    if (!before) await f.bell.markTurnEnded("w1", "canceled");
    for (const timer of late) timer.run();
    await f.advance(500);
    await f.bell.flush("root", "w1");
    assert.equal(f.cursor().pausedReason, "user_canceled");
    assert.deepEqual(f.sent.map(send => send.agentId), ["root"]);
    assert.equal(f.bell.getPendingWakeupAgentIds("root").has("w1"), false);
  }
});

test("a failed Helper directs a single sanitized alert to its Lead and ignores duplicate turn.after", async () => {
  const f = fixture();
  f.root.board.tasks[0].allowLeadSpawn = true;
  f.members[1].roleKind = "lead";
  f.root.board.tasks[1].parentTaskId = "T0";
  f.members[2].roleKind = "helper";
  f.members[2].parentAgentId = "w0";
  Object.assign(f.root.reservations[1], { depth: 2, parentAgentId: "w0" });
  const turn = { rootId: "root", turnId: "t" };
  f.bell.markTurnStarted("w1", turn);
  await f.bell.markTurnEnded("w1", "failed", { ...turn, turnId: "old" });
  assert.ok(f.bell.getActiveTurnAgentIds("root").has("w1"));
  assert.equal(f.bell.getActiveTurnAgentIds("other").size, 0);
  await f.bell.markTurnEnded("w1", "failed", turn);
  await f.bell.markTurnEnded("w1", "failed", turn);
  await f.advance(500);
  assert.deepEqual(f.sent.map(send => send.agentId), ["w0"]);
  assert.match(f.sent[0].text, /这一轮失败了/);
  assert.equal(f.events.filter(event => event.summary === "TURN_FAILED" && event.deliveryStatus === "queued").length, 1);
});

test("successive parent alerts respect the recipient interval across a completed Root turn", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  for (const agent of ["w0", "w1"]) {
    await f.bell.markTurnEnded(agent, "canceled", { rootId: "root", turnId: agent });
  }
  await f.advance(limits.mergeWindowMs);
  assert.deepEqual(f.sent.map(item => item.sourceAgentId), ["w0"]);
  f.bell.markTurnStarted("root", { rootId: "root" });
  await f.bell.markTurnEnded("root", "completed", { rootId: "root" });
  await f.advance(limits.minRecipientIntervalMs - 1);
  assert.equal(f.sent.length, 1);
  await f.advance(1);
  assert.deepEqual(f.sent.map(item => item.sourceAgentId), ["w0", "w1"]);
  assert.equal(f.cursor("root").lastReadSeq, 0);
});

test("strictly private payloads and evicted directed ranges use a safe board pointer", async () => {
  const f = fixture();
  f.intent("w1", "w0", "path /Users/private");
  f.root.journal = { seq: 1, evictedThroughSeq: 1, events: [] };
  await f.bell.flush("root", "w1");
  assert.match(f.sent[0].text, /action:"read"/);
  assert.doesNotMatch(f.sent[0].text, /private/);
});

test("consecutive duplicate intents in a batch share a single entry and the full delivery watermark", async () => {
  const f = fixture();
  f.intent("w1", "w0", "repeat");
  const last = f.intent("w1", "w0", "repeat");
  await f.bell.flush("root", "w1");
  assert.equal(f.events[0].count, 1);
  assert.equal(f.cursor().lastNudgedSeq, last);
  assert.equal(f.root.pendingNotifications?.length, 0);
});

test("cold-start restores the pair rate window from committed receipts", async () => {
  const f = fixture();
  for (let i = 0; i < limits.pairPerMinute; i++) {
    f.intent();
    await f.bell.flush("root", "w1");
    await f.advance(8000);
  }
  f.bell.dispose();
  f.intent();
  const restored = new SwarmDoorbell(f.deps);
  await restored.flush("root", "w1");
  assert.equal(f.sent.length, limits.pairPerMinute);
  assert.equal(f.events.at(-1)?.summary, "RATE_LIMIT");
  restored.dispose();
});

test("failure to persist cancellation cannot allow a later automatic send", async () => {
  const f = fixture();
  const commit = f.deps.commitRootPatch;
  f.deps.commitRootPatch = () => ({ ok: false });
  f.bell.markTurnStarted("w1", { rootId: "root" });
  await assert.rejects(f.bell.markTurnEnded("w1", "canceled"), /DOORBELL_COMMIT_FAILED/);
  f.deps.commitRootPatch = commit;
  f.intent();
  await f.bell.flush("root", "w1");
  await f.bell.flush("root", "w1");
  assert.equal(f.sent.length, 0);
  assert.equal(f.cursor().pausedReason, "user_canceled");
});

test("restart replays only the frozen sanitized body after eviction and preserves all senders' budgets", async () => {
  const f = fixture();
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    throw new Error("ambiguous");
  };
  f.intent("w1", "root", "/Users/private/keys");
  f.intent();
  await f.bell.flush("root", "w1");
  assert.equal(f.cursor().inFlightPayload?.text, f.sent[0].text);
  assert.doesNotMatch(f.sent[0].text, /private/);
  assert.deepEqual(f.root.wakeAttempts?.[0].mentions, ["root", "w0"]);
  f.bell.dispose();
  f.root.board.messages = [];
  f.root.journal = { seq: 3, evictedThroughSeq: 3, events: [] };
  const restored = new SwarmDoorbell(f.deps);
  await f.advance(2_000);
  await restored.flush("root", "w1");
  assert.deepEqual(f.sent[1], f.sent[0]);
  await f.advance(10_000);
  assert.equal(f.root.wakeAttempts?.length, 3);
  assert.ok(f.root.wakeAttempts?.every(stamp => stamp.mentions.length === 2));
  restored.dispose();
  await f.advance(30_000);
  const again = new SwarmDoorbell(f.deps);
  await again.flush("root", "w1");
  assert.equal(f.sent.length, 3);
  assert.equal(f.events.at(-1)?.summary, "RATE_LIMIT");
  again.dispose();
});

test("revoked sources and legacy freezes settle as unknown and release later notifications", async () => {
  for (const legacy of [false, true]) {
    const f = fixture();
    const send = f.deps.sendAgentMessage;
    f.deps.sendAgentMessage = async (...args) => {
      await send(...args);
      throw new Error("timeout");
    };
    f.intent();
    await f.bell.flush("root", "w1");
    if (legacy) delete f.cursor().inFlightPayload;
    else f.members[1].archived = true;
    f.deps.sendAgentMessage = send;
    const next = f.intent("w1", "root");
    await f.advance(2000);
    assert.equal(f.cursor().inFlightMessageId, null);
    assert.equal(f.events.at(-1)?.summary, "DELIVERY_UNKNOWN");
    assert.equal(f.root.pendingNotifications?.[0]?.fromSeq, next);
    await f.advance(500);
    assert.equal(f.sent[1]?.sourceAgentId, "root");
    f.bell.dispose();
  }
});

test("busy deferrals recheck on a deadline and a canceled run invalidates its timer immediately", async () => {
  const f = fixture();
  f.intent();
  f.host.queue.held = true;
  await f.bell.ring("root", "w1");
  assert.equal(f.timers.size, 1);
  await f.advance(limits.minRecipientIntervalMs);
  assert.equal(f.sent.length, 0);
  f.host.queue.held = false;
  await f.advance(limits.minRecipientIntervalMs);
  assert.equal(f.sent.length, 1);
  f.intent("root");
  await f.bell.ring("root", "root");
  f.bell.cancelRoot("root", scope.runId, 2);
  assert.ok(f.timers.size);
  const timers = [...f.timers.values()];
  f.bell.cancelRoot("root", scope.runId, scope.generation);
  assert.equal(f.timers.size, 0);
  assert.equal(f.bell.getPendingWakeupAgentIds().size, 0);
  for (const timer of timers) timer.run();
  await f.advance(60_000);
  assert.equal(f.sent.length, 1);
});

test("a separate parent escalation conveys the blocker without exposing the private thread", async () => {
  const f = fixture(3);
  f.root.board.tasks[1].status = "blocked";
  const seq = f.intent("w2", "w1", "private thread", "blocker");
  f.root.pendingNotifications!.push({ fromSeq: seq, throughSeq: seq, deliveryKey: f.key("w0"),
    actorAgentId: "w1", wakeReason: "blocker", taskId: "T1", attempt: 1, escalation: "TASK_BLOCKED" });
  await f.bell.flush("root", "w0");
  assert.equal(f.sent[0]?.agentId, "w0");
  assert.match(f.sent[0].text, /任务受阻/);
  assert.doesNotMatch(f.sent[0].text, /private thread/);
  assert.equal(f.root.pendingNotifications?.length, 1);
  f.bell.dispose();
});

test("a delayed batch drops terminal mentions and blockers without retiring another task's request", async t => {
  const f = fixture(3);
  t.after(() => f.bell.dispose());
  f.intent("root", "w0", "old mention");
  const current = f.intent("root", "w1", "current request");
  f.intent("root", "w2", "old blocker", "blocker");
  f.root.board.tasks[0].status = "done";
  f.root.board.tasks[2].status = "failed";
  await f.bell.flush("root", "root");
  assert.deepEqual(f.sent.map(message => message.sourceAgentId), ["w1"]);
  assert.deepEqual(f.cursor("root").unreadRequestSeqs, [current]);
  assert.deepEqual(f.root.pendingNotifications, []);
});

test("evicted prefix resumes at the first retained event without acknowledging a tail page", async () => {
  const f = fixture();
  f.append(...Array.from({ length: 600 }, () => ({
    kind: "peer_wake" as const, targetAgentId: "w1", wakeReason: "mention" as const, deliveryStatus: "queued" as const,
  })));
  assert.equal(f.root.journal!.evictedThroughSeq, 88);
  await f.bell.markAgentRead("root", "w1", 600, f.key(), event => event.seq === 600);
  assert.equal(f.cursor().lastReadSeq, 0);
  for (let last = 152; last <= 600; last += 64) {
    await f.bell.markAgentRead("root", "w1", 600, f.key(), e => e.seq > last - 64 && e.seq <= last);
    assert.equal(f.cursor().lastReadSeq, last);
  }
  f.bell.dispose();
});

test("a revoked ambiguous freeze with unreadable queue settles within three probes after restart", async () => {
  const f = fixture();
  f.intent();
  f.deps.sendAgentMessage = async () => { throw new Error("TIMEOUT"); };
  await f.bell.flush("root", "w1");
  assert.ok(f.cursor().inFlightMessageId);
  f.bell.dispose();
  f.members[1].archived = true;
  f.deps.inspectAgentState = async () => { throw new Error("offline"); };
  const next = f.intent("w1", "root");
  const restored = new SwarmDoorbell(f.deps);
  await restored.flush("root", "w1");
  for (let i = 0; i < 3 && f.cursor().inFlightMessageId; i++) await f.advance(8000);
  assert.equal(f.cursor().inFlightMessageId, null);
  assert.equal(f.events.at(-1)?.summary, "DELIVERY_UNKNOWN");
  assert.equal(f.root.pendingNotifications?.[0].throughSeq, next);
  restored.dispose();
});

test("a 524267 byte private snapshot fits the freeze after pruning acknowledged intents", async () => {
  const f = fixture();
  f.intent();
  const spare = f.key("root");
  const pending = f.root.pendingNotifications!;
  f.cursor("root").lastReadSeq = 1;
  const duplicate = { fromSeq: 1, throughSeq: 1, deliveryKey: spare, wakeReason: "mention" as const };
  const size = () => Buffer.byteLength(JSON.stringify({ pendingNotifications: pending, deliveryState: f.root.deliveryState }));
  const bytes = Buffer.byteLength(JSON.stringify(duplicate)) + 1;
  const remaining = 524267 - size() - 2 * bytes;
  pending.push(...Array.from({ length: Math.floor(remaining / bytes) }, () => duplicate));
  pending.push(duplicate);
  const extra = 524267 - size() - bytes - ',"actorAgentId":""'.length;
  pending.push({ ...duplicate, actorAgentId: "x".repeat(extra) });
  assert.equal(size(), 524267);
  SwarmRuntimePrivateStateSchema.parse({ pendingNotifications: pending, deliveryState: f.root.deliveryState });
  await f.bell.flush("root", "w1");
  assert.equal(f.sent.length, 1);
  assert.equal(f.root.pendingNotifications?.length, 0);
  f.bell.dispose();
});

test("host running, queue held, QA or turn.before during freeze defer without spending rate budget", async () => {
  for (const gate of ["running", "held", "desktop", "turn"]) {
    const f = fixture();
    const commit = f.deps.commitRootPatch;
    let desktop = false;
    f.root.canWakeAgent = () => !desktop;
    f.deps.commitRootPatch = async (id, patch) => {
      const saved = await commit(id, patch);
      if (!patch.deliveryState?.[f.key()]?.inFlightMessageId) return saved;
      if (gate === "running") f.host.status = "running";
      if (gate === "held") f.host.queue.held = true;
      if (gate === "desktop") desktop = true;
      if (gate === "turn") f.bell.markTurnStarted("w1", { rootId: "root", turnId: "active" });
      return saved;
    };
    f.intent();
    await f.bell.flush("root", "w1");
    assert.equal(f.sent.length, 0, gate);
    assert.equal(f.cursor().inFlightMessageId, null);
    assert.equal(f.root.wakeAttempts?.length ?? 0, 0);
    assert.equal(f.root.pendingNotifications?.length, 1);
    assert.equal([...f.timers.values()][0]?.at, 8010);
    f.bell.dispose();
    desktop = false;
    f.host.status = "idle";
    f.host.queue.held = false;
    f.deps.commitRootPatch = commit;
    const restored = new SwarmDoorbell(f.deps);
    for (let n = 0; n < 3; n++) {
      if (n) {
        await f.advance(8000);
        f.intent();
      }
      await restored.flush("root", "w1");
    }
    assert.equal(f.sent.length, 3);
    assert.equal(f.root.wakeAttempts!.length, 3);
    restored.dispose();
  }
});

test("reading just the first delivered mention keeps the next directed request eligible", async () => {
  const f = fixture();
  const first = f.intent();
  await f.bell.flush("root", "w1");
  await f.advance(8000);
  const second = f.intent();
  const third = f.intent();
  await f.bell.flush("root", "w1");
  assert.deepEqual(f.cursor().unreadRequestSeqs, [first, second, third]);
  await f.bell.markAgentRead("root", "w1", first);
  assert.equal(f.cursor().firstUnreadRequestSeq, second);
  await f.bell.markAgentRead("root", "w1", second);
  assert.equal(f.cursor().firstUnreadRequestSeq, third);
  await f.bell.markAgentRead("root", "w1", third);
  assert.equal(f.cursor().firstUnreadRequestSeq, undefined);
  f.bell.dispose();
});

test("compacted parent blocker survives without messageId and retires after the other recipient reads", async () => {
  const f = fixture(3);
  f.root.board.tasks[1].status = "blocked";
  const direct = f.intent("w2", "w1", "private text", "blocker");
  const alert = f.append({ kind: "peer_wake", targetAgentId: "w0", deliveryStatus: "deferred",
    wakeReason: "blocker", summary: "TASK_BLOCKED", taskId: "T1", attempt: 1 });
  f.root.pendingNotifications = [{ fromSeq: direct, throughSeq: alert, needsResync: true }];
  await f.bell.flush("root", "w0");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /任务受阻/);
  assert.doesNotMatch(f.sent[0].text, /private text/);
  assert.equal(f.root.pendingNotifications.length, 1);
  await f.bell.markAgentRead("root", "w2", direct);
  assert.deepEqual(f.root.pendingNotifications, []);
  const next = f.intent();
  f.root.pendingNotifications = [{ fromSeq: next, throughSeq: next, needsResync: true }];
  f.members[2].archived = true;
  await f.bell.flush("root", "root");
  assert.deepEqual(f.root.pendingNotifications, []);
  f.bell.dispose();
});

test("cancelRoot invalidates a stale failed pause write and stops only matching scoped turns", async () => {
  const f = fixture();
  const foreign = f.bell.markTurnStarted("foreign");
  assert.equal(f.bell.getActiveTurnAgentIds("root").size, 0);
  f.bell.bindTurnScope("foreign", foreign, { rootId: "other", deliveryKey: f.key() }, false);
  assert.equal(f.bell.getActiveTurnAgentIds("other").size, 1);
  const openSeq = f.bell.markTurnStarted("w1", { rootId: "root", deliveryKey: f.key() });
  let fail!: () => void;
  f.deps.commitRootPatch = () => new Promise((_, reject) => { fail = () => reject(new Error("late")); });
  const pause = f.bell.markTurnEnded("w1", "failed", { rootId: "root", deliveryKey: f.key(), openSeq });
  await setImmediate();
  assert.ok(f.bell.isStopped("w1"));
  f.bell.cancelRoot("root", "run", 1);
  assert.equal(f.bell.isStopped("w1"), false);
  fail();
  await pause;
  assert.equal(f.bell.isStopped("w1"), false);
  assert.equal(f.bell.getActiveTurnAgentIds("other").size, 1);
  f.bell.dispose();
});

test("every authorization in a mixed blocker and mention is rechecked on frozen replay", async () => {
  const f = fixture();
  f.intent("root", "w0", "managed", "blocker");
  Object.assign(f.root.pendingNotifications![0], { peerWakeRequired: false });
  f.intent("root", "w0", "ordinary", "mention");
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    throw new Error("TIMEOUT");
  };
  await f.bell.flush("root", "root");
  const items = f.cursor("root").inFlightPayload!.authorizations!;
  assert.deepEqual(items.map(item => item.peerWakeRequired), [false, true]);
  f.bell.dispose();
  f.root.peerWakeEnabled = false;
  const restored = new SwarmDoorbell(f.deps);
  await f.advance(2000);
  await restored.flush("root", "root");
  assert.equal(f.cursor("root").receiptProbes, 1);
  assert.equal(f.cursor("root").inFlightMessageId, f.sent[0].messageId);
  await f.advance(8000);
  assert.equal(f.cursor("root").receiptProbes, 2);
  await f.advance(8000);
  assert.equal(f.sent.length, 1);
  assert.equal(f.events.at(-1)?.summary, "DELIVERY_UNKNOWN");
  assert.equal(f.cursor("root").inFlightMessageId, null);
  assert.deepEqual(f.root.pendingNotifications, []);
  restored.dispose();
});

test("settling one revoked delivery retires only its slice of a shared resync range", async () => {
  const f = fixture(3);
  const first = f.intent("w1", "w0", "earlier");
  const last = f.intent("w2", "w0", "later");
  f.root.pendingNotifications = [{ needsResync: true, fromSeq: first, throughSeq: last }];
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    throw new Error("TIMEOUT");
  };
  await f.bell.flush("root", "w1");
  f.root.peerWakeEnabled = false;
  await f.advance(2000);
  assert.equal(f.cursor().inFlightMessageId, f.sent[0].messageId);
  await f.advance(8000);
  await f.advance(8000);
  assert.equal(f.cursor().inFlightMessageId, null);
  assert.equal(f.events.at(-1)?.summary, "DELIVERY_UNKNOWN");
  assert.equal(f.cursor().lastReadSeq, 0);
  assert.equal(f.cursor().lastNudgedSeq, 0);
  assert.equal(f.root.pendingNotifications.length, 1);
  f.bell.dispose();

  f.root.peerWakeEnabled = true;
  f.deps.sendAgentMessage = send;
  const restored = new SwarmDoorbell(f.deps);
  await restored.flush("root", "w1");
  await restored.flush("root", "w2");
  assert.deepEqual(f.sent.map(item => item.agentId), ["w1", "w2"]);
  assert.deepEqual(f.root.pendingNotifications, []);
  restored.dispose();
});

test("queue-confirmed frozen mentions retain Stall priority across disabling and re-enabling peerWake", async () => {
  const f = fixture();
  const seq = f.intent();
  const send = f.deps.sendAgentMessage;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    throw new Error("TIMEOUT");
  };
  await f.bell.flush("root", "w1");
  const id = f.cursor().inFlightMessageId!;
  assert.ok(id);
  f.root.peerWakeEnabled = false;
  await f.advance(2000);
  assert.equal(f.cursor().inFlightMessageId, id);
  assert.equal(f.cursor().receiptProbes, 1);
  assert.equal(f.sent.length, 1);
  f.bell.dispose();
  const restored = new SwarmDoorbell(f.deps);
  f.host.queue.items = [{ id }];
  await restored.flush("root", "w1");
  assert.equal(f.cursor().receiptProbes, undefined);
  assert.equal(f.cursor().inFlightMessageId, null);
  assert.equal(f.sent.length, 1);
  assert.equal(f.events.at(-1)?.summary, "ACCEPTED");
  assert.equal(f.cursor().lastNudgedSeq, seq);
  assert.deepEqual(f.cursor().unreadRequestSeqs, [seq]);
  f.root.peerWakeEnabled = true;
  const result = evaluateSwarmStall({ ...f.root, nowMs: limits.stallAfterMs + 5000,
    activeTurnAgentIds: new Set(), pendingWakeupAgentIds: new Set(),
    members: f.members.map(m => ({ ...m, queue: { held: false, items: [] } })) });
  assert.deepEqual(result.actor, { agentId: "w1", reason: "directed_request", taskId: "T1" });
  restored.dispose();
});

test("evicted alert batches freeze only the authorized prefix that fits the UTF-8 body", async () => {
  const f = fixture(4);
  const alerts = f.root.board.tasks.map((task, index) => {
    task.status = "blocked";
    const taskId = "任务-" + index + "界".repeat(130);
    task.taskId = taskId;
    f.members[index + 1].taskId = taskId;
    f.root.reservations[index].taskId = taskId;
    return { kind: "TASK_BLOCKED" as const, eventSeq: 3 + 2 * index, revision: 2,
      senderAgentId: "w" + index, recipientAgentId: "root", deliveryKey: f.key("root"), taskId, attempt: 1 };
  });
  f.root.criticalAlerts = [...alerts].reverse();
  f.root.journal = { seq: 10, evictedThroughSeq: 10, events: [] };
  const send = f.deps.sendAgentMessage;
  const grants: number[][] = [];
  f.deps.sendAgentMessage = async (id, text, options) => {
    const { inFlightThroughSeq, inFlightPayload } = f.cursor(id);
    const auth = inFlightPayload!.authorizations!;
    assert.ok(Buffer.byteLength(text) <= limits.maxInlineBytes);
    assert.equal(inFlightThroughSeq, auth.at(-1)!.seq);
    assert.equal(inFlightPayload!.count, auth.length);
    assert.deepEqual(auth.map(a => a.taskId), alerts.filter(alert => text.includes(alert.taskId)).map(alert => alert.taskId));
    grants.push(auth.map(a => a.seq));
    await send(id, text, options);
  };
  await f.bell.flush("root", "root");
  assert.deepEqual(grants, [[3, 5]]);
  assert.equal(f.cursor("root").lastNudgedSeq, 5);
  assert.deepEqual(f.root.criticalAlerts.map(alert => alert.eventSeq), [9, 7]);
  assert.deepEqual(f.root.wakeAttempts?.[0].senders, ["w0", "w1"]);
  await f.advance(limits.minRecipientIntervalMs);
  assert.deepEqual(grants, [[3, 5], [7, 9]]);
  assert.equal(f.cursor("root").lastNudgedSeq, 9);
  assert.deepEqual(f.root.criticalAlerts, []);
  assert.deepEqual(f.sent.map(item => item.sourceAgentId), ["w0", "w2"]);
  f.bell.dispose();
});

test("a maximum-width task ID still fits one alert without the optional role heading", async () => {
  const f = fixture();
  f.members[0] = { ...f.members[0], roleId: "角".repeat(256) };
  const taskId = "界".repeat(256);
  f.root.board.tasks[0].taskId = taskId;
  f.root.reservations[0].taskId = taskId;
  f.members[1].taskId = taskId;
  f.root.journal = { seq: 1, evictedThroughSeq: 1, events: [] };
  f.root.criticalAlerts = [{ kind: "TASK_FAILED", eventSeq: 1, revision: 2, senderAgentId: "w0",
    recipientAgentId: "root", deliveryKey: f.key("root"), taskId, attempt: 1 }];
  await f.bell.flush("root", "root");
  assert.ok(f.sent[0].text.includes(taskId + " 任务失败了"));
  assert.ok(Buffer.byteLength(f.sent[0].text) <= limits.maxInlineBytes);
  assert.deepEqual(f.root.criticalAlerts, []);
  f.bell.dispose();
});

test("a null refresh keeps the anonymous fence until an idle probe confirms its pending stop", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const binding = { rootId: "root", deliveryKey: f.key(), turnId: null };
  const seq = f.bell.markTurnStarted("w1", binding);
  f.bell.bindTurnScope("w1", seq, binding, true);
  const idle = t.mock.fn(() => ({ outcome: "canceled" as const }));
  f.deps.onIdleTurn = idle;
  f.deps.inspectAgentState = async () => null;
  await f.bell.recheckBusy("root", f.bell.busyDeadline("root")!);
  assert.ok(f.bell.getActiveTurnAgentIds().has("w1"));
  assert.equal(f.bell.isStopped("w1"), false);
  assert.equal(idle.mock.callCount(), 0);
  assert.equal(f.cursor().pausedReason, null);
  f.deps.inspectAgentState = async () => f.host;
  await f.bell.recheckBusy("root", f.bell.busyDeadline("root")!);
  assert.equal(idle.mock.callCount(), 1);
  assert.equal(f.bell.getActiveTurnAgentIds().size, 0);
  assert.equal(f.cursor().pausedReason, "user_canceled");
});

test("a lost named turn survives a failed read and active execution, then releases on queue-only or terminal evidence", async t => {
  for (const status of ["idle", "closed", "archived", "error"]) {
    const f = fixture();
    t.after(() => f.bell.dispose());
    const binding = { rootId: "root", deliveryKey: f.key() };
    const seq = f.bell.markTurnStarted("w1", { ...binding, turnId: "lost" });
    f.bell.bindTurnScope("w1", seq, binding, false);
    const recheck = async () => {
      const due = f.bell.busyDeadline("root")!;
      assert.ok(due);
      await f.advance(due - f.deps.now!());
      await f.bell.recheckBusy("root", due);
    };
    f.deps.inspectAgentState = async () => { throw new Error("unavailable"); };
    await recheck();
    assert.ok(f.bell.getActiveTurnAgentIds().has("w1"));
    f.deps.inspectAgentState = async id => id === "w1" ? { ...f.host, status: "running" } : f.host;
    await recheck();
    assert.ok(f.bell.getActiveTurnAgentIds().has("w1"));
    f.deps.inspectAgentState = async id => id === "w1"
      ? { ...f.host, status, nextTurnPending: true, queue: { held: true, items: [{ id: "next" }] } } : f.host;
    await recheck();
    assert.equal(f.bell.getActiveTurnAgentIds().size, 0);
    assert.equal(f.root.parentAlerts?.[0].kind, "turn_lost");
    assert.equal(f.cursor().pausedReason, "turn_failed");
  }
});

test("retiring or reading a deferred intent atomically frees its capacity entry", async t => {
  for (const action of ["read", "empty", "retire", "busy", "receipt"]) {
    const f = fixture();
    t.after(() => f.bell.dispose());
    f.root.canAdmitWake = () => false;
    const seq = f.intent();
    await f.bell.flush("root", "w1");
    assert.equal(f.root.capacityDeferrals?.length, 1);
    f.root.canAdmitWake = () => true;
    if (action === "read") await f.bell.markAgentRead("root", "w1", seq);
    else {
      if (action === "empty") f.root.pendingNotifications = [];
      if (action === "retire") f.root.peerWakeEnabled = false;
      if (action === "busy") f.host.status = "running";
      if (action === "receipt") {
        Object.assign(f.cursor(), { inFlightMessageId: "id", inFlightThroughSeq: seq, inFlightPayloadHash: "0".repeat(64) });
        f.host.queue.items = [{ id: "id" }];
      }
      await f.bell.flush("root", "w1");
    }
    assert.deepEqual(f.root.capacityDeferrals, [], action);
    assert.equal(f.sent.length, 0);
  }
});

test("a compacted blocker requires explicit peer exemption even for a managed parent", async t => {
  for (const peerWakeRequired of [true, undefined, false]) {
    const f = fixture();
    t.after(() => f.bell.dispose());
    f.root.peerWakeEnabled = false;
    f.root.board.tasks[0].status = "blocked";
    const eventSeq = f.append({ kind: "peer_wake", targetAgentId: "root", actorAgentId: "w0", deliveryStatus: "deferred",
      wakeReason: "blocker", summary: "TASK_BLOCKED", taskId: "T0", attempt: 1 });
    f.root.pendingNotifications = [{ fromSeq: eventSeq, throughSeq: eventSeq, needsResync: true }];
    f.root.criticalAlerts = [{ kind: "TASK_BLOCKED", taskId: "T0", attempt: 1, eventSeq, revision: 1,
      deliveryKey: f.key("root"), recipientAgentId: "root", senderAgentId: "w0", peerWakeRequired }];
    await f.bell.flush("root", "root");
    assert.equal(f.sent.length, peerWakeRequired === false ? 1 : 0);
  }
});

function helperFixture() {
  const f = fixture();
  const lead = f.members[1];
  lead.roleKind = "lead";
  f.root.board.tasks[0].allowLeadSpawn = true;
  f.root.board.tasks[1].parentTaskId = "T0";
  Object.assign(f.members[2], { roleKind: "helper", parentAgentId: lead.agentId });
  const ticket = f.root.reservations[1];
  Object.assign(ticket, { depth: 2, parentAgentId: lead.agentId });
  return { ...f, lead, ticket };
}

test("a retired Lead timer probes both legacy frozen and unknown receipts before redirecting", async t => {
  for (const unknown of [false, true]) {
    const f = helperFixture();
    t.after(() => f.bell.dispose());
    const { lead, ticket } = f;
    const first = stageSwarmParentAlert(f.root, f.root, { ticket, kind: "turn_failed" }, 10)!;
    const second = stageSwarmParentAlert(f.root, f.root, { ticket, kind: "turn_canceled" }, 10)!;
    f.host.status = "running";
    await f.bell.flush("root", lead.agentId);
    assert.equal(f.timers.size, 1);
    Object.assign(first, { status: unknown ? "outcome_unknown" : "frozen",
      frozenRecipientId: lead.agentId, frozenSourceAgentId: "w1" });
    const probes: string[] = [];
    f.deps.listReceiptIds = async id => { probes.push(id); return new Set([first.messageId]); };
    lead.status = "closed";
    f.host.status = "idle";
    await f.advance(limits.minRecipientIntervalMs);
    assert.deepEqual(probes, [lead.agentId]);
    const alerts = f.root.parentAlerts!;
    assert.equal(alerts[0].status, "settled");
    const pending = alerts.filter(item => item.status === "pending");
    assert.equal(pending.length, 1);
    assert.ok(pending.every(item => item.escalatedToRoot && item.recipientId === "root" && !item.frozenRecipientId));
    assert.notEqual(alerts[1].messageId, second.messageId);
    await f.advance(limits.mergeWindowMs);
    assert.deepEqual(f.sent.map(item => item.agentId), ["root"]);
    await f.advance(limits.minRecipientIntervalMs);
    assert.deepEqual(f.sent.map(item => item.agentId), ["root"]);
  }
});

for (const phase of ["lock", "commit", "external"]) {
  test("Watchdog fences a lost named turn across " + phase, async t => {
    const f = fixture();
    t.after(() => f.bell.dispose());
    const binding = { rootId: "root", deliveryKey: f.key() };
    let current = true;
    const old = f.bell.markTurnStarted("w1", { ...binding, turnId: "old", isCurrent: () => current });
    f.bell.bindTurnScope("w1", old, binding, false);
    const replace = () => f.bell.markTurnStarted("w1", { ...binding, turnId: "new" });
    if (phase === "commit") {
      const commit = f.deps.commitRootPatch;
      f.deps.commitRootPatch = (id, patch) => {
        replace();
        return commit(id, patch);
      };
    } else {
      const read = f.deps.readRootState;
      f.deps.readRootState = id => {
        if (phase === "external") current = false;
        else replace();
        return read(id);
      };
    }
    await f.bell.recheckBusy("root", f.bell.busyDeadline("root")!);
    assert.equal(f.cursor().pausedReason, null);
    assert.equal(f.root.parentAlerts, undefined);
    assert.equal(f.events.length, 0);
    if (phase !== "external") assert.ok(f.bell.getActiveTurnAgentIds().has("w1"));
  });
}

test("a named after arriving inside the Watchdog commit retains its active token", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const binding = { rootId: "root", deliveryKey: f.key(), turnId: "turn" };
  const openSeq = f.bell.markTurnStarted("w1", binding);
  f.bell.bindTurnScope("w1", openSeq, binding, false);
  const idle: number[] = [];
  f.deps.onIdleTurn = (_, seq) => { idle.push(seq); };
  const commit = f.deps.commitRootPatch;
  let release: (() => void) | undefined;
  f.deps.commitRootPatch = (id, patch) => {
    release = f.bell.beginTurnSettlement("w1", "turn", openSeq);
    return commit(id, patch);
  };
  await f.bell.recheckBusy("root", f.bell.busyDeadline("root")!);
  assert.ok(release);
  assert.deepEqual(idle, []);
  assert.equal(f.cursor().pausedReason, null);
  assert.ok(f.bell.getActiveTurnAgentIds().has("w1"));
  await f.bell.markTurnEnded("w1", "completed", { ...binding, openSeq });
  release();
  assert.equal(f.bell.getActiveTurnAgentIds().size, 0);
});

test("forgetting a turn releases its fence and reuse cannot revive an old commit", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const binding = { rootId: "root", deliveryKey: f.key(), turnId: "turn" };
  const openSeq = f.bell.markTurnStarted("w1", binding);
  f.bell.bindTurnScope("w1", openSeq, binding, false);
  const commit = f.deps.commitRootPatch;
  let retained = -1;
  f.deps.commitRootPatch = (id, patch) => {
    f.bell.forgetAgent("root", "w1");
    retained = f.bell["turnFences"].size;
    f.bell.markTurnStarted("w1", binding);
    return commit(id, patch);
  };
  await f.bell.recheckBusy("root", f.bell.busyDeadline("root")!);
  assert.equal(retained, 0);
  assert.equal(f.cursor().pausedReason, null);
  assert.ok(f.bell.getActiveTurnAgentIds().has("w1"));
});

test("ordinary transient queue failure keeps the original capacity starvation deadline", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.root.canAdmitWake = () => false;
  f.intent();
  await f.bell.flush("root", "w1");
  const deferred = f.root.capacityDeferrals![0];
  f.deps.inspectAgentState = async () => { throw new Error("offline"); };
  await f.advance(limits.minRecipientIntervalMs);
  assert.equal(f.root.capacityDeferrals?.[0]?.firstDeferredAtMs, deferred.firstDeferredAtMs);
  f.deps.inspectAgentState = async () => f.host;
  await f.advance(limits.stallAfterMs - limits.minRecipientIntervalMs);
  assert.equal(f.root.capacityDeferrals![0].escalated, true);
});

for (const wait of ["merge", "rate", "retry", "ordinary retry"]) {
  test("capacity recovery clears deferral before " + wait, async t => {
    const f = helperFixture();
    t.after(() => f.bell.dispose());
    const id = f.lead.agentId;
    f.root.canAdmitWake = () => false;
    if (wait === "ordinary retry") f.intent(id, "w1");
    else stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10);
    await f.bell.flush("root", id);
    assert.equal(f.root.capacityDeferrals?.length, 1);
    f.root.canAdmitWake = () => true;
    if (wait === "rate") f.cursor(id).lastWakeAtMs = 10;
    if (wait === "retry") f.root.parentAlerts![0].nextRetryAtMs = 1_000;
    if (wait === "ordinary retry") f.cursor(id).nextRetryAtMs = 1_000;
    if (wait === "merge") {
      f.bell.dispose();
      const restored = new SwarmDoorbell(f.deps);
      t.after(() => restored.dispose());
      await restored.ring("root", id);
    } else await f.bell.flush("root", id);
    assert.deepEqual(f.root.capacityDeferrals, []);
    assert.equal(f.sent.length, 0);
    assert.equal(f.timers.size, 1);
  });
}

test("only a synchronous pre-send interception skips the retired Lead's queue", async t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10);
  let inspections = 0;
  f.deps.inspectAgentState = async id => id === f.lead.agentId && ++inspections === 2 ? null : f.host;
  let reads = 0;
  f.deps.listReceiptIds = async () => { reads++; throw new Error("offline"); };
  await f.bell.flush("root", f.lead.agentId);
  assert.equal(reads, 0);
  assert.partialDeepStrictEqual(f.root.parentAlerts?.[0], { status: "pending", recipientId: "root", escalatedToRoot: true });
  await setImmediate();
  await f.advance(limits.mergeWindowMs);
  assert.deepEqual(f.sent.map(send => send.agentId), ["root"]);
});

for (const draining of [true, false]) {
  for (const legacy of [true, false]) {
    test("cold frozen receipt retries a failed queue read, draining=" + draining + " legacy=" + legacy, async t => {
      const f = helperFixture();
      t.after(() => f.bell.dispose());
      const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10)!;
      Object.assign(alert, { status: "frozen", frozenRecipientId: f.lead.agentId, frozenSourceAgentId: "w1",
        ...(!legacy && { sendAttempted: true }) });
      f.lead.status = "closed";
      if (draining) f.root.board.status = "draining";
      f.deps.readRootState = () => f.root;
      let probes = 0;
      f.deps.listReceiptIds = async id => {
        assert.equal(id, f.lead.agentId);
        if (++probes === 1) throw new Error("offline");
        return new Set([alert.messageId]);
      };
      const check = () => draining ? f.bell.settleDraining("root") : f.bell.flush("root", f.lead.agentId);
      await check();
      assert.partialDeepStrictEqual(f.root.parentAlerts?.[0], {
        recipientId: f.lead.agentId, frozenRecipientId: f.lead.agentId, messageId: alert.messageId,
        nextRetryAtMs: 10 + limits.retryBackoffMs[0], receiptProbes: 1, lastErrorCode: "RECEIPT_UNAVAILABLE",
      });
      await f.advance(limits.retryBackoffMs[0]);
      if (draining) await check();
      assert.equal(f.root.parentAlerts![0].status, "settled");
      assert.equal(probes, 2);
      assert.deepEqual(f.sent, []);
    });
  }
}

test("draining coalesces concurrent probes and skips future parent and ordinary receipt deadlines", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.root.reservations[0], kind: "turn_failed" }, 10)!;
  Object.assign(alert, { status: "frozen", frozenRecipientId: "root", frozenSourceAgentId: "w0",
    sendAttempted: true, frozenOverflowCount: 3 });
  Object.assign(f.cursor(), { inFlightMessageId: "ordinary", inFlightPayloadHash: "0".repeat(64),
    inFlightThroughSeq: 1, nextRetryAtMs: 10 + limits.retryBackoffMs[0], receiptProbes: 1 });
  f.root.board.status = "draining";
  f.deps.readRootState = () => f.root;
  const probes: string[] = [];
  f.deps.listReceiptIds = async id => {
    probes.push(id);
    if (probes.length === 1) throw new Error("offline");
    return new Set([alert.messageId, "ordinary"]);
  };
  const check = () => Promise.all(Array.from({ length: 4 }, () => f.bell.settleDraining("root")));
  await check();
  await check();
  assert.deepEqual(probes, ["root"]);
  assert.equal(f.root.parentAlerts![0].frozenOverflowCount, 3);
  await f.advance(limits.retryBackoffMs[0]);
  await check();
  assert.deepEqual(probes, ["root", "root", "w1"]);
  assert.equal(f.root.parentAlerts![0].status, "settled");
  assert.equal(f.root.parentAlerts![0].frozenOverflowCount, undefined);
  assert.equal(f.cursor().inFlightMessageId, null);
});

for (const error of ["AGENT_CLOSED", "TIMEOUT"]) {
  test("active Root keeps its unconfirmed ID and frozen count after " + error, async t => {
    const f = fixture();
    t.after(() => f.bell.dispose());
    const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.root.reservations[0], kind: "turn_failed" }, 10)!;
    alert.overflowCount = 3;
    let sends = 0;
    f.deps.sendAgentMessage = async () => {
      sends++;
      f.root.parentAlerts![0].overflowCount = 2;
      throw new Error(error);
    };
    f.deps.listReceiptIds = async () => { throw new Error("offline"); };
    await f.bell.flush("root", "root");
    assert.partialDeepStrictEqual(f.root.parentAlerts![0], {
      status: "outcome_unknown", sendAttempted: true, messageId: alert.messageId, lastErrorCode: "RECEIPT_UNAVAILABLE",
      frozenOverflowCount: 3, overflowCount: 2, receiptProbes: 1, nextRetryAtMs: 10 + limits.retryBackoffMs[0],
    });
    f.host.queue.items = [{ id: alert.messageId }];
    await f.advance(limits.retryBackoffMs[0]);
    assert.equal(sends, 1);
    assert.equal(f.root.parentAlerts![0].overflowCount, 2);
    assert.equal(f.root.parentAlerts![0].frozenOverflowCount, undefined);
    assert.notEqual(f.root.parentAlerts![0].messageId, alert.messageId);
  });
}

test("a Lead closing during send and drain keeps an attempted ID while its queue is unavailable", async t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10)!;
  f.deps.readRootState = () => f.root;
  f.deps.sendAgentMessage = async () => {
    f.root.board.status = "draining";
    throw new Error("AGENT_CLOSED");
  };
  f.deps.listReceiptIds = async () => { throw new Error("offline"); };
  await f.bell.flush("root", f.lead.agentId);
  assert.partialDeepStrictEqual(f.root.parentAlerts![0], {
    sendAttempted: true, messageId: alert.messageId, lastErrorCode: "RECEIPT_UNAVAILABLE", receiptProbes: 1,
  });
  f.deps.listReceiptIds = async () => new Set([alert.messageId]);
  await f.advance(limits.retryBackoffMs[0]);
  await f.bell.settleDraining("root");
  assert.equal(f.root.parentAlerts![0].status, "settled");
});

test("retired Lead without a receipt returns its frozen and later counts to the same gated Root delivery", async t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed", peerWakeRequired: true }, 10)!;
  Object.assign(alert, { status: "frozen", frozenRecipientId: f.lead.agentId, frozenSourceAgentId: "w1",
    frozenOverflowCount: 3, overflowCount: 2, frozenText: alert.frozenText + " PARENT_ALERT_OVERFLOW +3" });
  f.lead.status = "closed";
  f.deps.listReceiptIds = async () => new Set();
  await f.bell.flush("root", f.lead.agentId);
  const next = f.root.parentAlerts![0];
  assert.partialDeepStrictEqual(next, { recipientId: "root", peerWakeRequired: true, overflowCount: 5 });
  assert.equal(next.frozenOverflowCount, undefined);
  await setImmediate();
  await f.advance(limits.mergeWindowMs);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].text.match(/另有 \d+ 条告警待处理/g), ["另有 5 条告警待处理"]);
});

test("new alert text collapses all Unicode line breaks and legacy frozen bodies use separate overflow rows", t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const ticket = f.root.reservations[0];
  ticket.taskId = f.root.board.tasks[0].taskId = "A\u2028B\u2029C";
  const first = stageSwarmParentAlert(f.root, f.root, { ticket, kind: "turn_failed" }, 10)!;
  assert.match(first.frozenText!, /^A B C .*这一轮失败了/);
  f.root.parentAlerts = Array.from({ length: 256 }, (_, index) => ({
    ...first, digest: index.toString(16).padStart(64, "0"), messageId: "legacy-" + index,
    status: "frozen", frozenRecipientId: "root", frozenSourceAgentId: "w0", frozenText: "A\u2028B\u2029C",
  }));
  const original = structuredClone(f.root.parentAlerts);
  stageSwarmParentAlert(f.root, f.root, { ticket, kind: "turn_canceled" }, 11);
  assert.ok(f.root.parentAlerts.every(item => !item.overflowCount));
  assert.deepEqual(f.root.parentAlerts, original);
  assert.deepEqual(f.root.parentAlertOverflows, [{ recipientId: "root", peerWakeRequired: false, count: 1, updatedAtMs: 11 }]);
  SwarmRuntimePrivateStateSchema.parse({ parentAlerts: f.root.parentAlerts, parentAlertOverflows: f.root.parentAlertOverflows });
});

test("a legacy multiline Lead bucket keeps its overflow identity even with an available Root fallback", t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  const first = stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10)!;
  f.root.parentAlerts = Array.from({ length: 256 }, (_, index) => ({
    ...first, digest: index.toString(16).padStart(64, "0"), messageId: "legacy-" + index,
    recipientId: index ? "root" : f.lead.agentId, status: "frozen",
    frozenRecipientId: index ? "root" : f.lead.agentId, frozenSourceAgentId: "w1",
    frozenText: index ? "fallback" : "legacy\u2029body",
  }));
  stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_canceled" }, 11);
  assert.deepEqual(f.root.parentAlertOverflows, [{ recipientId: f.lead.agentId, peerWakeRequired: false, count: 1, updatedAtMs: 11 }]);
  assert.ok(f.root.parentAlerts.every(item => !item.overflowCount));
});

test("a confirmed retired Lead receipt redirects only its post-freeze overflow", async t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10)!;
  Object.assign(alert, { status: "outcome_unknown", frozenRecipientId: f.lead.agentId, frozenSourceAgentId: "w1",
    sendAttempted: true, overflowCount: 4, frozenOverflowCount: 7 });
  f.lead.status = "closed";
  // The overflow also covers other tasks. Completing the original one cannot retire it.
  f.root.board.tasks.find(task => task.taskId === f.ticket.taskId)!.status = "done";
  f.deps.listReceiptIds = async () => new Set([alert.messageId]);
  await f.bell.flush("root", f.lead.agentId);
  const next = f.root.parentAlerts![0];
  assert.partialDeepStrictEqual(next, { recipientId: "root", escalatedToRoot: true, status: "pending", overflowCount: 4 });
  assert.notEqual(next.messageId, alert.messageId);
  assert.equal(next.sendAttempted, undefined);
  assert.ok(f.root.parentAlertDedupKeys?.includes(alert.digest));
  await setImmediate();
  await f.advance(limits.mergeWindowMs);
  assert.deepEqual(f.sent.map(send => send.agentId), ["root"]);
  assert.match(f.sent[0].text, /另有 4 条告警待处理/);
  assert.doesNotMatch(f.sent[0].text, /这一轮失败了/);
});

test("an empty retired Lead queue authorizes a single new Root ID after backoff and peer re-enable", async t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  const first = stageSwarmParentAlert(f.root, f.root, {
    ticket: f.ticket, kind: "task_stalled", peerWakeRequired: true,
  }, 10)!;
  Object.assign(first, { status: "frozen", frozenRecipientId: f.lead.agentId, frozenSourceAgentId: "w1", sendAttempted: true });
  f.lead.status = "closed";
  f.root.peerWakeEnabled = false;
  let available = false;
  f.deps.listReceiptIds = async () => {
    if (!available) throw new Error("offline");
    return new Set();
  };
  await f.bell.flush("root", f.lead.agentId);
  for (const ms of limits.retryBackoffMs) await f.advance(ms);
  assert.equal(f.root.parentAlerts![0].nextRetryAtMs, f.deps.now!() + limits.retryBackoffMs.at(-1)!);
  available = true;
  await f.advance(limits.retryBackoffMs.at(-1)!);
  assert.equal(f.root.parentAlerts![0].messageId, first.messageId);
  assert.equal(f.sent.length, 0);
  f.bell.dispose();
  const restored = new SwarmDoorbell(f.deps);
  t.after(() => restored.dispose());
  f.root.peerWakeEnabled = true;
  await restored.flush("root", f.lead.agentId);
  const redirected = f.root.parentAlerts![0];
  assert.partialDeepStrictEqual(redirected, { recipientId: "root", peerWakeRequired: true, escalatedToRoot: true });
  assert.equal(redirected.sendAttempted, undefined);
  assert.notEqual(redirected.messageId, first.messageId);
  await setImmediate();
  await f.advance(limits.mergeWindowMs);
  assert.deepEqual(f.sent.map(send => send.messageId), [redirected.messageId]);
});

test("an unavailable retired handle is not evidence of an empty receipt queue", async t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  const first = stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10)!;
  Object.assign(first, { status: "frozen", frozenRecipientId: f.lead.agentId, frozenSourceAgentId: "w1" });
  f.lead.status = "closed";
  f.deps.inspectAgentState = async () => null;
  await f.bell.flush("root", f.lead.agentId);
  assert.partialDeepStrictEqual(f.root.parentAlerts![0], {
    status: "frozen", messageId: first.messageId, lastErrorCode: "RECEIPT_UNAVAILABLE",
  });
});

test("a legacy native blocker still reaches its parent when only its batch index requires peer wake", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.root.peerWakeEnabled = false;
  const ticket = f.root.reservations[0];
  ticket.deliveryOwner = "native";
  f.root.board.tasks[0].status = "blocked";
  const eventSeq = f.append({ kind: "peer_wake", targetAgentId: "root", actorAgentId: "w0",
    deliveryStatus: "deferred", wakeReason: "blocker", summary: "TASK_BLOCKED", taskId: "T0", attempt: 1 });
  f.root.criticalAlerts = [{ kind: "TASK_BLOCKED", taskId: "T0", attempt: 1, eventSeq, revision: 1,
    deliveryKey: f.key("root"), recipientAgentId: "root", senderAgentId: "w0", peerWakeRequired: true }];
  const first = stageSwarmParentAlert(f.root, f.root, { ticket, kind: "task_stalled", progressEpoch: eventSeq }, 10)!;
  await f.bell.flush("root", "root");
  assert.deepEqual(f.sent.map(send => send.messageId), [first.messageId]);
  assert.equal(f.root.parentAlerts![0].status, "settled");
});

test("settling a live Lead refills a full frozen outbox in recipient order and rings Root", async t => {
  const f = helperFixture();
  t.after(() => f.bell.dispose());
  const first = stageSwarmParentAlert(f.root, f.root, { ticket: f.ticket, kind: "turn_failed" }, 10)!;
  f.root.parentAlerts = Array.from({ length: 256 }, (_, index) => ({
    ...first, digest: index.toString(16).padStart(64, "0"), messageId: "lead-" + index,
    status: "frozen", frozenRecipientId: f.lead.agentId, frozenSourceAgentId: "w1",
  }));
  const second = { recipientId: "root", count: 2, updatedAtMs: 9 };
  f.root.parentAlertOverflows = [{ recipientId: "gone", count: 3, updatedAtMs: 8 }, second];
  f.deps.inspectAgentState = async id => id === f.lead.agentId
    ? { ...f.host, queue: { held: false, items: [{ id: "lead-0" }] } } : f.host;
  await f.bell.flush("root", f.lead.agentId);
  assert.deepEqual(f.root.parentAlertOverflows, [second]);
  assert.equal(f.root.parentAlerts.length, 256);
  assert.ok(f.root.parentAlertDedupKeys?.includes("0".repeat(64)));
  assert.partialDeepStrictEqual(f.root.parentAlerts.find(item => item.recipientId === "root"),
    { status: "pending", escalatedToRoot: true, overflowCount: 3 });
  await setImmediate();
  await f.advance(limits.mergeWindowMs);
  assert.match(f.sent[0].text, /另有 3 条告警待处理/);
  assert.deepEqual(f.root.parentAlertOverflows, []);
  await f.advance(limits.minRecipientIntervalMs);
  assert.match(f.sent[1].text, /另有 2 条告警待处理/);
});

for (const completion of ["batch", "read"]) {
  test("a " + completion + " receipt preserves overflow added after the original blocker", async t => {
    const f = fixture();
    t.after(() => f.bell.dispose());
    f.root.board.tasks[0].status = "blocked";
    const eventSeq = f.append({ kind: "peer_wake", targetAgentId: "root", actorAgentId: "w0",
      deliveryStatus: "deferred", wakeReason: "blocker", summary: "TASK_BLOCKED", taskId: "T0", attempt: 1 });
    f.root.criticalAlerts = [{ kind: "TASK_BLOCKED", taskId: "T0", attempt: 1, eventSeq, revision: 1,
      deliveryKey: f.key("root"), recipientAgentId: "root", senderAgentId: "w0", peerWakeRequired: false }];
    const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.root.reservations[0],
      progressEpoch: eventSeq, kind: "task_stalled" }, 10)!;
    if (completion === "batch") {
      const send = f.deps.sendAgentMessage;
      f.deps.sendAgentMessage = async (...args) => {
        await send(...args);
        alert.overflowCount = 2;
      };
      await f.bell.flush("root", "root");
    } else {
      alert.overflowCount = 2;
      await f.bell.markAgentRead("root", "root", eventSeq);
    }
    const next = f.root.parentAlerts![0];
    assert.equal(next.status, "pending");
    assert.equal(next.overflowCount, 2);
    assert.notEqual(next.messageId, alert.messageId);
    await setImmediate();
    await f.advance(limits.minRecipientIntervalMs);
    assert.match(f.sent.at(-1)!.text, /另有 2 条告警待处理/);
    assert.equal(f.root.parentAlerts![0].status, "settled");
  });
}

for (const gated of [true, false]) {
  for (const layout of ["existing", "missing", "opposite"]) {
    test("a full overflow table folds into the Root without crossing wake gates: " + gated + " " + layout, t => {
      const f = fixture();
      t.after(() => f.bell.dispose());
      const ticket = f.root.reservations[0];
      const first = stageSwarmParentAlert(f.root, f.root, { ticket, kind: "turn_failed", recipientId: "other" }, 10)!;
      f.root.parentAlerts = Array.from({ length: 256 }, (_, index) => ({
        ...first, digest: index.toString(16).padStart(64, "0"), messageId: "old-" + index,
        status: "frozen", frozenRecipientId: "other", frozenSourceAgentId: first.sourceAgentId,
      }));
      f.root.parentAlertOverflows = Array.from({ length: 256 }, (_, index) => ({
        recipientId: index === 1 && layout === "existing" ? "root" : "lead-" + index,
        peerWakeRequired: layout === "opposite" || index % 2 === 0 ? !gated : gated,
        count: 2, updatedAtMs: 256 - index,
      }));
      const total = (gate: boolean) => f.root.parentAlertOverflows!
        .filter(row => (row.peerWakeRequired !== false) === gate).reduce((sum, row) => sum + row.count, 0);
      const prior = total(gated);
      const opposite = total(!gated);
      const stage = () => stageSwarmParentAlert(f.root, f.root, {
        ticket, kind: "task_stalled", recipientId: "new-lead", peerWakeRequired: gated, progressEpoch: 42,
      }, 300);
      stage();
      stage();
      assert.equal(f.root.parentAlertOverflows.length, 256);
      assert.equal(total(gated), prior + 1);
      assert.equal(total(!gated), opposite);
      assert.equal(f.root.parentAlertOverflows.find(row => row.recipientId === "root" &&
        row.peerWakeRequired === gated)?.count, layout === "opposite" ? 1 : 3);
      if (layout === "missing") assert.ok(!f.root.parentAlertOverflows.some(row => row.recipientId === "lead-255"));
      SwarmRuntimePrivateStateSchema.parse({ parentAlerts: f.root.parentAlerts, parentAlertOverflows: f.root.parentAlertOverflows });
    });
  }
}

test("reading the indexed blocker during an accepted send keeps the attempted frozen summary ID", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.root.board.tasks[0].status = "blocked";
  const eventSeq = f.append({ kind: "peer_wake", targetAgentId: "root", actorAgentId: "w0",
    deliveryStatus: "deferred", wakeReason: "blocker", summary: "TASK_BLOCKED", taskId: "T0", attempt: 1 });
  f.root.criticalAlerts = [{ kind: "TASK_BLOCKED", taskId: "T0", attempt: 1, eventSeq, revision: 1,
    deliveryKey: f.key("root"), recipientAgentId: "root", senderAgentId: "w0", peerWakeRequired: false }];
  const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.root.reservations[0],
    progressEpoch: eventSeq, kind: "task_stalled" }, 10)!;
  alert.overflowCount = 3;
  const send = f.deps.sendAgentMessage;
  let during;
  f.deps.sendAgentMessage = async (...args) => {
    await send(...args);
    await f.bell.markAgentRead("root", "root", eventSeq);
    during = f.root.parentAlerts![0];
  };
  await f.bell.flush("root", "root");
  assert.partialDeepStrictEqual(during, {
    status: "frozen", messageId: alert.messageId, sendAttempted: true, frozenOverflowCount: 3,
  });
  await f.advance(limits.minRecipientIntervalMs);
  await f.bell.flush("root", "root");
  assert.deepEqual(f.sent.map(s => s.messageId), [alert.messageId]);
  assert.equal(f.root.parentAlerts![0].status, "settled");
  assert.equal(f.root.parentAlerts![0].frozenOverflowCount, undefined);
});

for (const accepted of [true, false]) {
  test("draining during a parent send delivers the remaining overflow once, accepted=" + accepted, async t => {
    const f = fixture();
    t.after(() => f.bell.dispose());
    const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.root.reservations[0], kind: "turn_failed" }, 10)!;
    alert.overflowCount = 3;
    const send = f.deps.sendAgentMessage;
    f.deps.readRootState = () => f.root;
    f.deps.sendAgentMessage = async (...args) => {
      await send(...args);
      f.root.parentAlerts![0].overflowCount = 2;
      f.root.board.status = "draining";
      if (!accepted) throw Object.assign(new Error("refused"), { code: "NOT_ACCEPTED" });
    };
    await f.bell.flush("root", "root");
    f.deps.sendAgentMessage = send;
    await f.bell.settleDraining("root");
    assert.match(f.sent[0].text, /另有 3 条告警待处理/);
    assert.equal(f.root.parentAlerts![0].overflowCount, accepted ? 2 : 5);
    await f.advance(limits.minRecipientIntervalMs);
    await f.bell.flush("root", "root");
    assert.equal(f.sent.length, 2);
    assert.notEqual(f.sent[0].messageId, f.sent[1].messageId);
    assert.equal(f.root.parentAlerts![0].status, "settled");
    assert.equal(f.root.parentAlerts![0].overflowCount, undefined);
    assert.equal(f.root.parentAlerts![0].frozenOverflowCount, undefined);
  });
}

test("reading between freeze and send returns both overflow counts and retires the unsent marker", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  f.root.board.tasks[0].status = "blocked";
  const eventSeq = f.append({ kind: "peer_wake", targetAgentId: "root", actorAgentId: "w0",
    deliveryStatus: "deferred", wakeReason: "blocker", summary: "TASK_BLOCKED", taskId: "T0", attempt: 1 });
  f.root.criticalAlerts = [{ kind: "TASK_BLOCKED", taskId: "T0", attempt: 1, eventSeq, revision: 1,
    deliveryKey: f.key("root"), recipientAgentId: "root", senderAgentId: "w0", peerWakeRequired: true }];
  const alert = stageSwarmParentAlert(f.root, f.root, { ticket: f.root.reservations[0],
    progressEpoch: eventSeq, kind: "task_stalled", peerWakeRequired: true }, 10)!;
  alert.overflowCount = 3;
  let inspections = 0;
  let frozenCount: number | undefined;
  f.deps.inspectAgentState = async () => {
    if (++inspections === 2) {
      const record = f.root.parentAlerts![0];
      frozenCount = record.frozenOverflowCount;
      record.overflowCount = 2;
      f.root.peerWakeEnabled = false;
      await f.bell.markAgentRead("root", "root", eventSeq);
    }
    return f.host;
  };
  await f.bell.flush("root", "root");
  assert.equal(f.bell["unsentFrozen"].size, 0);
  assert.equal(frozenCount, 3);
  assert.partialDeepStrictEqual(f.root.parentAlerts![0], { status: "pending", overflowCount: 5, peerWakeRequired: true });
  assert.equal(f.root.parentAlerts![0].frozenOverflowCount, undefined);
  assert.equal(f.sent.length, 0);
  f.root.peerWakeEnabled = true;
  await f.advance(limits.minRecipientIntervalMs);
  await f.bell.flush("root", "root");
  assert.match(f.sent[0].text, /另有 5 条告警待处理/);
  assert.equal(f.root.parentAlerts![0].frozenOverflowCount, undefined);
});

test("a gated parent alert survives revocation at freeze and never blocks a critical legacy alert", async t => {
  const f = fixture();
  t.after(() => f.bell.dispose());
  const ticket = f.root.reservations[0];
  const gated = stageSwarmParentAlert(f.root, f.root, { ticket, kind: "task_stalled" }, 10)!;
  gated.peerWakeRequired = true;
  const commit = f.deps.commitRootPatch;
  f.deps.commitRootPatch = (id, patch) => {
    if (patch.parentAlerts?.some(item => item.status === "frozen")) f.root.peerWakeEnabled = false;
    return commit(id, patch);
  };
  await f.bell.flush("root", "root");
  assert.equal(f.sent.length, 0);
  f.deps.commitRootPatch = commit;
  ticket.deliveryOwner = "native";
  const critical = stageSwarmParentAlert(f.root, f.root, { ticket, kind: "turn_failed" }, 10)!;
  await f.bell.flush("root", "root");
  assert.deepEqual(f.sent.map(send => send.messageId), [critical.messageId]);
  ticket.deliveryOwner = "doorbell";
  f.root.peerWakeEnabled = true;
  await f.advance(limits.minRecipientIntervalMs);
  assert.deepEqual(f.sent.map(send => send.messageId), [critical.messageId, gated.messageId]);
});
