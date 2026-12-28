import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createSwarmBoard, registerSwarmTasks } from "../../shared/swarm-board.ts";
import { evaluateSwarmStall } from "../swarm-stall.ts";
import { SwarmReservationSchema } from "../../shared/swarm-capacity.ts";
import {
  appendSwarmEvents, readSwarmJournal, SwarmEventSchema, type SwarmEventDraft, type SwarmWakeReason,
} from "../../shared/swarm-events.ts";
import { SWARM_DOORBELL_LIMITS as limits } from "../../shared/swarm-routing.ts";
import { initialSwarmDeliveryState, SwarmRuntimePrivateStateSchema } from "../../shared/swarm-runtime-state.ts";
import type { SwarmRunMember } from "../../shared/swarm-scope.ts";
import {
  SwarmDoorbell, swarmMemberDeliveryKey, type SwarmDoorbellAgentState, type SwarmDoorbellDependencies,
  type SwarmDoorbellRoot,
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
    commitRootPatch(_, { context, ...patch }) {
      assert.ok(locked);
      SwarmRuntimePrivateStateSchema.parse(patch);
      if (context) append(...context.explicitEvents);
      Object.assign(root, patch);
    },
    async inspectAgentState() { return host; },
    async sendAgentMessage(agentId, text, options) {
      assert.equal(locked, false);
      assert.equal(options.activeTurnBehavior, "queue");
      assert.equal(cursor(agentId).inFlightMessageId, options.messageId);
      assert.match(cursor(agentId).inFlightPayloadHash!, /^[a-f0-9]{64}$/);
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
  return { bell, deps, root, members, key, cursor, host, advance, timers, sent, events, capacity, intent, append };
}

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

test("host activity and held queues always defer, including during a turn.after callback", async () => {
  for (const activity of [
    { status: "running" }, { isBusy: true }, { pendingPermissions: [{}] }, { backgroundWork: { count: 1 } },
    { nextTurnPending: true }, { activeTurn: {} }, { waitingOn: 1 }, { queue: { held: true, items: [] } },
    { queue: { held: false, items: [{ id: "other" }] } },
  ]) {
    const f = fixture();
    f.intent();
    Object.assign(f.host, activity);
    await f.bell.ring("root", "w1", { turnEnded: true });
    assert.equal(f.sent.length, 0);
    assert.equal(f.events.at(-1)?.deliveryStatus, "deferred");
    assert.equal(f.root.pendingNotifications?.length, 1);
    assert.equal(f.timers.size, 1);
    Object.assign(f.host, { status: "idle", isBusy: false, pendingPermissions: [], backgroundWork: null,
      nextTurnPending: false, activeTurn: null, waitingOn: false, queue: { held: false, items: [] } });
    await f.advance(limits.minRecipientIntervalMs);
    assert.equal(f.sent.length, 1);
  }
});

test("same-recipient calls serialize outside the Root lock, a concurrent read and newer intent survive settlement", async () => {
  const f = fixture();
  const first = f.intent();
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
  assert.equal(f.cursor().lastReadSeq, first);
  assert.equal(f.cursor().lastNudgedSeq, first);
  assert.equal(f.root.pendingNotifications?.[0].throughSeq, newer);
  await f.advance(limits.minRecipientIntervalMs);
  assert.equal(f.sent.length, 2);
  assert.equal(f.cursor().lastNudgedSeq, newer);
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

test("late turn.after cannot clear a newer turn, failed/canceled turns pause the recipient and only failure alerts the parent", async () => {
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
    if (outcome === "failed") {
      assert.equal(f.sent[0].agentId, "root");
      assert.equal(f.sent[0].sourceAgentId, "w1");
      assert.match(f.sent[0].text, /TASK_FAILED/);
    } else assert.equal(f.sent.length, 0);
  }
});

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
    assert.equal(f.sent.length, 0);
    assert.equal(f.timers.size, 0);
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
  assert.match(f.sent[0].text, /TASK_FAILED/);
  assert.equal(f.events.filter(event => event.summary === "TASK_FAILED").length, 1);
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
  const seq = f.intent("w2", "w1", "private thread", "blocker");
  f.root.pendingNotifications!.push({ fromSeq: seq, throughSeq: seq, deliveryKey: f.key("w0"),
    actorAgentId: "w1", wakeReason: "blocker", taskId: "T1", attempt: 1, escalation: "TASK_BLOCKED" });
  await f.bell.flush("root", "w0");
  assert.equal(f.sent[0]?.agentId, "w0");
  assert.match(f.sent[0].text, /TASK_BLOCKED/);
  assert.doesNotMatch(f.sent[0].text, /private thread/);
  assert.equal(f.root.pendingNotifications?.length, 1);
  f.bell.dispose();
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
  const direct = f.intent("w2", "w1", "private text", "blocker");
  const alert = f.append({ kind: "peer_wake", targetAgentId: "w0", deliveryStatus: "deferred",
    wakeReason: "blocker", summary: "TASK_BLOCKED", taskId: "T1", attempt: 1 });
  f.root.pendingNotifications = [{ fromSeq: direct, throughSeq: alert, needsResync: true }];
  await f.bell.flush("root", "w0");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /TASK_BLOCKED/);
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
  assert.ok(f.sent[0].text.includes(taskId + " #1 TASK_FAILED"));
  assert.ok(Buffer.byteLength(f.sent[0].text) <= limits.maxInlineBytes);
  assert.deepEqual(f.root.criticalAlerts, []);
  f.bell.dispose();
});
