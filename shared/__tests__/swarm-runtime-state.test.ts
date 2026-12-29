import assert from "node:assert/strict";
import { test } from "node:test";
import { swarmUtf8ByteLength } from "../swarm-plan.ts";
import {
  initialSwarmDeliveryState, MAX_SWARM_PARENT_ALERTS, MAX_SWARM_RUNTIME_PRIVATE_BYTES, pruneSwarmRuntimePrivateState,
  swarmDeliveryKey, SwarmCapacityDeferralSchema, SwarmParentAlertRecordSchema, SwarmRuntimePrivateStateSchema,
  type SwarmCapacityDeferral, type SwarmParentAlertRecord, type SwarmRuntimePrivateState,
} from "../swarm-runtime-state.ts";

const digest = (index: number) => index.toString(16).padStart(64, "0");
const bytes = (state: SwarmRuntimePrivateState) => swarmUtf8ByteLength(JSON.stringify(state));
const key = (attempt: number) => swarmDeliveryKey({
  runId: "run", generation: 1, agentId: "worker", dispatchId: "dispatch", attempt,
});
const frozen = { frozenText: "界".repeat(400), frozenRecipientId: "root", frozenSourceAgentId: "worker" };
function alert(index: number, status: SwarmParentAlertRecord["status"]): SwarmParentAlertRecord {
  return {
    digest: digest(index), kind: "turn_failed", taskId: "task", attempt: 1, dispatchId: "dispatch", roleId: "qa",
    sourceAgentId: "worker", recipientId: "root", progressEpoch: 0, deliveryOwner: "doorbell", status,
    messageId: "message-" + index, retryCount: 0, createdAtMs: 1, updatedAtMs: 2,
  };
}
function deferral(attempt: number): SwarmCapacityDeferral {
  return { deliveryKey: key(attempt), reason: "role_cap", firstDeferredAtMs: 1, lastCheckedAtMs: 2, nextRetryAtMs: 3 };
}

test("legacy private snapshots and typed parent alerts round-trip with strict delivery invariants", () => {
  const legacy = { deliveryState: { [key(1)]: initialSwarmDeliveryState(0) } };
  assert.deepEqual(SwarmRuntimePrivateStateSchema.parse(legacy), legacy);
  for (const status of ["frozen", "queued", "outcome_unknown"] as const) {
    const record = { ...alert(1, status), ...frozen, receiptProbes: 3, nextRetryAtMs: 4, lastErrorCode: "RETRY_1" };
    assert.deepEqual(SwarmParentAlertRecordSchema.parse(record), record);
    for (const field of Object.keys(frozen)) {
      assert.equal(SwarmParentAlertRecordSchema.safeParse({ ...record, [field]: undefined }).success, false);
    }
    assert.equal(SwarmParentAlertRecordSchema.safeParse({ ...record, frozenSourceAgentId: "root" }).success, false);
  }
  const base = alert(1, "pending");
  const self = { ...base, sourceAgentId: "root", selfSourceAllowed: true, deliveryOwner: "native",
    escalatedToRoot: true, coalescedKinds: ["task_failed", "turn_canceled"] };
  assert.deepEqual(SwarmParentAlertRecordSchema.parse(self), self);
  for (const patch of [
    { sourceAgentId: "root" }, { selfSourceAllowed: false }, { digest: "abc" }, { kind: "unknown" },
    { deliveryOwner: "legacy_unknown" }, { status: "done" }, { attempt: 0 }, { progressEpoch: -1 },
    { overflowCount: 0 }, { overflowCount: -1 }, { overflowCount: 1.5 }, { overflowCount: "1" },
    { retryCount: 0.5 }, { receiptProbes: 4 }, { nextRetryAtMs: -1 }, { lastErrorCode: "raw error" },
    { lastErrorCode: "A".repeat(81) }, { frozenText: frozen.frozenText + "a" }, { frozenText: "/Users/private" },
    { frozenText: "password=private" }, { rawError: "host diagnostics" }, { coalescedKinds: ["turn_lost", "turn_lost"] },
    { coalescedKinds: ["turn_failed", "turn_error_output", "turn_canceled", "turn_lost", "task_failed",
      "agent_exited_unsubmitted", "lead_exited_with_children", "dispatch_failed", "reservation_timeout"] },
  ]) assert.equal(SwarmParentAlertRecordSchema.safeParse({ ...base, ...patch }).success, false);
});

test("frozen native parent alerts preserve explicit wake and send markers without defaulting legacy records", () => {
  const record = { ...alert(1, "frozen"), ...frozen, deliveryOwner: "native" as const };
  for (const flags of [{}, { peerWakeRequired: true }, { peerWakeRequired: false }, { sendAttempted: true },
    { peerWakeRequired: true, sendAttempted: true }] as const) {
    const state = { parentAlerts: [{ ...record, ...flags }] };
    assert.deepEqual(pruneSwarmRuntimePrivateState(JSON.parse(JSON.stringify(state))), state);
  }
  for (const flags of [{ peerWakeRequired: "false" }, { peerWakeRequired: null }, { sendAttempted: false },
    { sendAttempted: 1 }, { sendAttempted: "true" }]) {
    assert.equal(SwarmParentAlertRecordSchema.safeParse({ ...record, ...flags }).success, false);
  }
});

test("a frozen summary keeps its count separate from later overflows and requires a single line", () => {
  const record = { ...alert(1, "frozen"), ...frozen, frozenText: "TURN_FAILED PARENT_ALERT_OVERFLOW +3" };
  const state = { parentAlerts: [{ ...record, frozenOverflowCount: 3, overflowCount: 2 }] };
  assert.deepEqual(pruneSwarmRuntimePrivateState(JSON.parse(JSON.stringify(state))), state);
  for (const frozenOverflowCount of [0, -1, 1.5, "1", null]) {
    assert.equal(SwarmParentAlertRecordSchema.safeParse({ ...record, frozenOverflowCount }).success, false);
  }
  for (const separator of ["\u2028", "\u2029"]) {
    const legacy = { ...record, frozenText: "task" + separator + "TURN_FAILED" };
    assert.deepEqual(SwarmParentAlertRecordSchema.parse(legacy), legacy);
    for (const summary of [{ overflowCount: 1 }, { frozenOverflowCount: 1 }]) {
      assert.equal(SwarmParentAlertRecordSchema.safeParse({ ...legacy, ...summary }).success, false);
    }
  }
});

test("pending notifications and retained critical alerts preserve explicit wake policy and legacy omissions", () => {
  const notification = {
    deliveryKey: key(1), actorAgentId: "helper", wakeReason: "blocker", escalation: "TASK_BLOCKED",
    taskId: "child", attempt: 1, fromSeq: 2, throughSeq: 2,
  };
  const critical = {
    kind: "TASK_BLOCKED", senderAgentId: "helper", recipientAgentId: "worker", deliveryKey: key(1),
    taskId: "child", attempt: 1, eventSeq: 2, revision: 1,
  };
  for (const policy of [{}, { peerWakeRequired: true }, { peerWakeRequired: false }]) {
    const state = { pendingNotifications: [{ ...notification, ...policy }], criticalAlerts: [{ ...critical, ...policy }] };
    assert.deepEqual(SwarmRuntimePrivateStateSchema.parse(JSON.parse(JSON.stringify(state))), state);
  }
  for (const invalid of [
    { pendingNotifications: [{ ...notification, peerWakeRequired: "false" }] },
    { pendingNotifications: [{ needsResync: true, fromSeq: 1, throughSeq: 2, peerWakeRequired: false }] },
    { criticalAlerts: [{ ...critical, peerWakeRequired: null }] },
  ]) assert.equal(SwarmRuntimePrivateStateSchema.safeParse(invalid).success, false);
});

test("cleared parent and capacity extensions disappear before the size check", () => {
  const state = { parentAlerts: [], parentAlertOverflows: [], parentAlertDedupKeys: [], capacityDeferrals: [], wakeAttempts: [] };
  const before = structuredClone(state);
  const legacy = { wakeAttempts: [] };
  assert.deepEqual(pruneSwarmRuntimePrivateState(state), legacy);
  assert.deepEqual(pruneSwarmRuntimePrivateState(state, bytes(legacy)), legacy);
  assert.deepEqual(state, before);
});

test("parent alert, dedup and capacity lists enforce unique identities and independent bounds", () => {
  const parentAlerts = Array.from({ length: 256 }, (_, index) => alert(index, "pending"));
  const parentAlertDedupKeys = Array.from({ length: 512 }, (_, index) => digest(1000 + index));
  const capacityDeferrals = Array.from({ length: 256 }, (_, index) => deferral(index + 1));
  const full = { parentAlerts, parentAlertDedupKeys, capacityDeferrals };
  assert.deepEqual(SwarmRuntimePrivateStateSchema.parse(full), full);
  for (const invalid of [
    { parentAlerts: [alert(1, "pending"), alert(1, "settled")] }, { parentAlerts: [...parentAlerts, alert(256, "pending")] },
    { parentAlertDedupKeys: [digest(1), digest(1)] }, { parentAlertDedupKeys: [...parentAlertDedupKeys, digest(1)] },
    { capacityDeferrals: [deferral(1), { ...deferral(1), reason: "total_cap" }] },
    { capacityDeferrals: [...capacityDeferrals, deferral(257)] },
  ]) assert.equal(SwarmRuntimePrivateStateSchema.safeParse(invalid).success, false);
  for (const patch of [
    { deliveryKey: "worker" }, { reason: "raw" }, { firstDeferredAtMs: -1 },
    { lastCheckedAtMs: 0.5 }, { nextRetryAtMs: -1 }, { escalated: false }, { message: "unsafe" },
  ]) assert.equal(SwarmCapacityDeferralSchema.safeParse({ ...deferral(1), ...patch }).success, false);
});

test("parent alert overflow buckets separate exemptions and treat legacy rows as gated", () => {
  const legacy = { recipientId: "lead", count: 3, updatedAtMs: 1 };
  const gated = { ...legacy, peerWakeRequired: true, count: 4 };
  const exempt = { ...legacy, peerWakeRequired: false, count: 5 };
  for (const row of [legacy, gated]) {
    const state = { parentAlertOverflows: [row, exempt] };
    const compact = pruneSwarmRuntimePrivateState({ ...state, capacityDeferrals: [deferral(1)] }, bytes(state));
    assert.deepEqual(SwarmRuntimePrivateStateSchema.parse(JSON.parse(JSON.stringify(compact))), state);
    assert.throws(() => pruneSwarmRuntimePrivateState(compact, bytes(state) - 1), /SNAPSHOT_TOO_LARGE/);
  }
  for (const parentAlertOverflows of [[legacy, gated], [gated, legacy], [gated, gated], [exempt, exempt]]) {
    assert.equal(SwarmRuntimePrivateStateSchema.safeParse({ parentAlertOverflows }).success, false);
  }
});

test("parent alert overflow buckets share one bound and require a positive count and a nonnegative timestamp", () => {
  const rows = Array.from({ length: MAX_SWARM_PARENT_ALERTS }, (_, index) => ({
    recipientId: "lead-" + index, count: index + 1, updatedAtMs: index,
  }));
  assert.deepEqual(SwarmRuntimePrivateStateSchema.parse({ parentAlertOverflows: rows }), { parentAlertOverflows: rows });
  for (const parentAlertOverflows of [
    [...rows, { ...rows[0], recipientId: "other" }],
    [...rows, { ...rows[0], peerWakeRequired: false }],
    [rows[0], { ...rows[0], count: 2, updatedAtMs: 3 }],
  ]) assert.equal(SwarmRuntimePrivateStateSchema.safeParse({ parentAlertOverflows }).success, false);
  for (const patch of [
    { recipientId: "" }, { count: 0 }, { count: -1 }, { count: 1.5 }, { count: "1" },
    { updatedAtMs: -1 }, { updatedAtMs: 0.5 }, { updatedAtMs: undefined }, { taskId: "extra" },
    { peerWakeRequired: "false" }, { peerWakeRequired: null }, { peerWakeRequired: 1 },
  ]) {
    const parentAlertOverflows = [{ ...rows[0], ...patch }];
    assert.equal(SwarmRuntimePrivateStateSchema.safeParse({ parentAlertOverflows }).success, false);
  }
});

test("a full outbox retains overflow counts and dedup keys across compaction and restart, even when frozen", () => {
  for (const status of ["pending", "frozen"] as const) {
    const parentAlerts = Array.from({ length: 256 }, (_, index) => ({
      ...alert(index, status), ...(status === "frozen" ? frozen : { frozenText: "TURN_FAILED" }),
    }));
    const aggregate = { ...parentAlerts[0], overflowCount: 1 };
    const parentAlertOverflows = [
      { recipientId: "lead-a", count: 3, updatedAtMs: 4 }, { recipientId: "lead-b", count: 1, updatedAtMs: 5 },
    ];
    const full = { parentAlerts: [aggregate, ...parentAlerts.slice(1)], parentAlertDedupKeys: [digest(256)], parentAlertOverflows };
    const compact = pruneSwarmRuntimePrivateState({ ...full, capacityDeferrals: [deferral(1)] }, bytes(full));
    assert.deepEqual(SwarmRuntimePrivateStateSchema.parse(JSON.parse(JSON.stringify(compact))), full);
    assert.throws(() => pruneSwarmRuntimePrivateState(compact, bytes(full) - 1), /SNAPSHOT_TOO_LARGE/);
    for (const frozenText of ["TURN_FAILED\nOVERFLOW", "TURN_FAILED\u2028OVERFLOW", frozen.frozenText + "a"]) {
      assert.equal(SwarmParentAlertRecordSchema.safeParse({ ...aggregate, frozenText }).success, false);
    }
  }
});

test("compaction retires settled and suppressed alerts first and remembers their digests across reloads", () => {
  const parentAlertDedupKeys = Array.from({ length: 512 }, (_, index) => digest(index));
  const parentAlerts = [alert(0, "settled"), alert(512, "suppressed"), alert(513, "pending")];
  const state = { parentAlerts, parentAlertDedupKeys, capacityDeferrals: [deferral(1)] };
  const before = structuredClone(state);
  assert.deepEqual(pruneSwarmRuntimePrivateState(state), before);
  const retained = {
    ...state, parentAlerts: [parentAlerts[2]], parentAlertDedupKeys: [...parentAlertDedupKeys.slice(2), digest(0), digest(512)],
  };
  const compact = pruneSwarmRuntimePrivateState(state, bytes(retained));
  assert.deepEqual(compact, retained);
  assert.deepEqual(state, before);
  const reloaded = SwarmRuntimePrivateStateSchema.parse(JSON.parse(JSON.stringify(compact)));
  assert.deepEqual(pruneSwarmRuntimePrivateState(reloaded), retained);
  assert.throws(() => pruneSwarmRuntimePrivateState({ parentAlerts: [alert(1, "settled")] }, 2), /SNAPSHOT_TOO_LARGE/);
});

test("budget pressure drops stale capacity rows but preserves queued work, approvals and unresolved deliveries", () => {
  const cursor = initialSwarmDeliveryState(0);
  const closed = { ...cursor, pausedReason: "closed" as const };
  const flight = { ...closed, inFlightMessageId: "flight", inFlightPayloadHash: digest(2), inFlightThroughSeq: 1 };
  const statuses = ["pending", "frozen", "queued", "outcome_unknown", "deferred"] as const;
  const retained: SwarmRuntimePrivateState = {
    parentAlerts: statuses.map((status, index) => ({ ...alert(index, status), ...frozen })),
    permissionDeliveries: [{ digest: digest(9), recipientId: "root", status: "unacked" }],
    deliveryState: { [key(1)]: cursor, [key(2)]: flight, [key(3)]: closed },
    pendingNotifications: [{ deliveryKey: key(4), wakeReason: "mention", fromSeq: 1, throughSeq: 1 }],
    capacityDeferrals: [deferral(1), deferral(2), deferral(4)],
  };
  const state = { ...retained, capacityDeferrals: [1, 2, 3, 4, 5].map(deferral) };
  assert.deepEqual(pruneSwarmRuntimePrivateState(state, bytes(retained)), retained);
  assert.throws(() => pruneSwarmRuntimePrivateState(state, 2), /SNAPSHOT_TOO_LARGE/);
});

test("a resync range protects the original capacity timer across repeated compaction before the first cursor", () => {
  const capacityDeferrals = [{ ...deferral(1), firstDeferredAtMs: 0, escalated: true as const }];
  const expected = { capacityDeferrals, pendingNotifications: [{ needsResync: true as const, fromSeq: 1, throughSeq: 3 }] };
  const pendingNotifications = [1, 3].map(seq => ({
    deliveryKey: key(1), wakeReason: "mention" as const, fromSeq: seq, throughSeq: seq,
  }));
  const compact = pruneSwarmRuntimePrivateState({ capacityDeferrals, pendingNotifications }, bytes(expected));
  assert.deepEqual(compact, expected);
  const reloaded = SwarmRuntimePrivateStateSchema.parse(JSON.parse(JSON.stringify(compact)));
  assert.deepEqual(pruneSwarmRuntimePrivateState({
    ...reloaded, pendingNotifications: [...reloaded.pendingNotifications!, ...expected.pendingNotifications],
  }, bytes(expected)), expected);
  assert.throws(() => pruneSwarmRuntimePrivateState(reloaded, bytes(expected) - 1), /SNAPSHOT_TOO_LARGE/);
});

test("private bytes stay capped at 512 KiB even with a larger requested budget", () => {
  assert.equal(MAX_SWARM_RUNTIME_PRIVATE_BYTES, 512 * 1024);
  const parentAlerts = Array.from({ length: 256 }, (_, index) => ({
    ...alert(index, "queued"), ...frozen, taskId: "任".repeat(200),
  }));
  assert.equal(SwarmRuntimePrivateStateSchema.safeParse({ parentAlerts }).success, false);
  assert.throws(() => pruneSwarmRuntimePrivateState({ parentAlerts }, 1024 * 1024), /SNAPSHOT_TOO_LARGE/);
  const retired = { ...parentAlerts[0], status: "settled" as const };
  const parentAlertOverflows = [true, false].map(peerWakeRequired => ({
    recipientId: "lead", peerWakeRequired, count: 1, updatedAtMs: 1,
  }));
  const compact = pruneSwarmRuntimePrivateState({
    parentAlertOverflows,
    parentAlerts: parentAlerts.map((record, index) => index % 2 ? { ...record, frozenOverflowCount: 1 }
      : { ...retired, digest: record.digest }),
  });
  assert.deepEqual(compact.parentAlertOverflows, parentAlertOverflows);
  assert.ok(compact.parentAlerts?.every(record => record.frozenOverflowCount === 1));
  assert.equal(compact.parentAlertDedupKeys?.length, 128);
  assert.equal(compact.parentAlerts?.length, 128);
  assert.ok(SwarmRuntimePrivateStateSchema.safeParse(compact).success);
});
