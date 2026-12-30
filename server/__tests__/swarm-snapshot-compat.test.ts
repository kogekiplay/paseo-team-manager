import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  initialSwarmDeliveryState, pruneSwarmRuntimePrivateState, type SwarmRuntimePrivateState,
} from "../../shared/swarm-runtime-state.ts";
import {
  downgradeSwarmRootV018ToV017, downgradeSwarmRootV019ToV018, hasUnsettledParentAlerts, preflightSwarmRootV021ToV020,
  downgradeSwarmRootV022ToV021, preflightSwarmRootV022ToV021, SwarmRootSnapshotSchema,
  SwarmRootV0210Schema, SwarmRootV021Schema, validateSwarmRootV017, validateSwarmRootV018,
} from "../swarm-snapshot-compat.ts";
import { fileName, SwarmStore } from "../swarm-store.ts";
import { stageSwarmWorkerDispatch } from "../swarm-worker-dispatch.ts";

function legacy() {
  const identity = { serverId: "local", rootCommanderId: "root" };
  const ticket = {
    dispatchId: "dispatch", runId: "run", taskId: "t", rootCommanderId: "root", parentAgentId: "root",
    roleId: "backend", targetProvider: "codex", workspaceId: "work", taskAttempt: 1, isReuse: false,
    depth: 1, generation: 1, status: "bound", boundAgentId: "worker", createNonce: "nonce",
    createdAtMs: 1, expiresAtMs: 9001, updatedAtMs: 2,
  };
  const task = {
    taskId: "t", parentTaskId: null, roleId: "backend", title: "work", goal: "deliver",
    dependsOn: [], writePaths: [], resources: [], isolation: "inherit", workspaceId: null, baseRef: null,
    allowLeadSpawn: false, contractRefs: [], ownerAgentId: "worker", attempt: 1, status: "done",
    integrationStatus: "none", version: 3, needsContractReview: false, waitingOn: [], progressNote: null,
    createdAtMs: 1, updatedAtMs: 3, lastProgressAtMs: 3, evidence: "tests passed", blocker: null,
    previousOwnerAgentIds: [], lateProposals: [],
  };
  const receipt = {
    agentId: "worker", operationId: "op", fingerprint: "1:2:3", revision: 3, taskId: "t", taskVersion: 3, attempt: 1,
  };
  return {
    version: 1, ...identity, runGeneration: 1, configGeneration: "cfg", updatedAtMs: 3, reservations: [ticket],
    board: {
      version: 1, ...identity, runId: "run", generation: 1, status: "active", revision: 3, oldestAvailableRevision: 0,
      createdAtMs: 1, updatedAtMs: 3, tasks: [task], messages: [], contracts: [],
      operationReceipts: [receipt], postOperationDigests: [], planOperationDigests: {},
    },
  };
}

test("v0.21.1 downgrade checks all new private fields and outstanding receipts", () => {
  for (const field of ["parentAlerts", "parentAlertOverflows", "parentAlertDedupKeys", "capacityDeferrals"]) {
    assert.deepEqual(preflightSwarmRootV021ToV020({ ...legacy(), [field]: [] }),
      { ok: false, issues: ["V0211_PRIVATE_FIELDS"] });
  }
  const cleared = pruneSwarmRuntimePrivateState({
    parentAlerts: [], parentAlertOverflows: [], parentAlertDedupKeys: [], capacityDeferrals: [],
  });
  assert.deepEqual(preflightSwarmRootV021ToV020({ ...legacy(), ...cleared }), { ok: true, issues: [] });
  const record = {
    digest: "1".repeat(64), messageId: "alert", kind: "turn_failed", taskId: "t", sourceAgentId: "worker",
    recipientId: "root", progressEpoch: 1, deliveryOwner: "doorbell", retryCount: 0, createdAtMs: 1, updatedAtMs: 2,
    frozenText: "TURN_FAILED", frozenRecipientId: "root", frozenSourceAgentId: "worker",
  };
  for (const status of ["pending", "deferred", "frozen", "outcome_unknown", "queued", "settled", "suppressed"]) {
    const parentAlerts = [{ ...record, status, overflowCount: 1 }];
    const raw = { ...legacy(), parentAlerts };
    const result = preflightSwarmRootV021ToV020(raw);
    const pending = status !== "settled" && status !== "suppressed";
    assert.deepEqual(result, {
      ok: false, issues: pending ? ["UNSETTLED_PARENT_ALERTS", "V0211_PRIVATE_FIELDS"] : ["V0211_PRIVATE_FIELDS"],
    });
    const projection = downgradeSwarmRootV019ToV018({ ...modern(), parentAlerts });
    if (pending) assert.deepEqual(projection, { ok: false, issues: ["PENDING_PARENT_ALERTS"] });
    else assert.deepEqual(projection, downgradeSwarmRootV019ToV018(modern()));
  }
});

function assertPendingParentAlerts(state: SwarmRuntimePrivateState) {
  assert.equal(hasUnsettledParentAlerts(state), true);
  assert.deepEqual(preflightSwarmRootV021ToV020({ ...legacy(), ...state }), {
    ok: false, issues: ["UNSETTLED_PARENT_ALERTS", "V0211_PRIVATE_FIELDS"],
  });
  assert.deepEqual(downgradeSwarmRootV019ToV018({ ...modern(), ...state }), {
    ok: false, issues: ["PENDING_PARENT_ALERTS"],
  });
}

test("outstanding recipient overflows alone block both parent alert downgrade paths", () => {
  const row = { recipientId: "lead", count: 2, updatedAtMs: 0 };
  const exempt = { ...row, peerWakeRequired: false };
  const gated = { ...row, peerWakeRequired: true };
  for (const parentAlertOverflows of [[row], [exempt], [gated], [row, exempt], [gated, exempt]]) {
    assertPendingParentAlerts({ parentAlertOverflows });
  }
  assert.equal(hasUnsettledParentAlerts({ parentAlertOverflows: [] }), false);
  assert.deepEqual(downgradeSwarmRootV019ToV018({ ...modern(), parentAlertOverflows: [] }),
    downgradeSwarmRootV019ToV018(modern()));
});

test("unconsumed frozen counts survive compaction and block downgrade until reconciled", () => {
  const record = {
    digest: "a".repeat(64), messageId: "alert", kind: "turn_failed", taskId: "t", sourceAgentId: "worker",
    recipientId: "root", progressEpoch: 1, deliveryOwner: "doorbell", retryCount: 0, createdAtMs: 1, updatedAtMs: 2,
    frozenText: "TURN_FAILED PARENT_ALERT_OVERFLOW +2", frozenRecipientId: "root", frozenSourceAgentId: "worker",
  } as const;
  for (const status of ["frozen", "outcome_unknown", "settled", "suppressed"] as const) {
    const state = { parentAlerts: [{ ...record, status, frozenOverflowCount: 2 }] };
    assertPendingParentAlerts(state);
    assert.throws(() => pruneSwarmRuntimePrivateState(state, 128), /SNAPSHOT_TOO_LARGE/);
  }
  const accepted = { parentAlerts: [{ ...record, status: "settled" as const }] };
  assert.equal(hasUnsettledParentAlerts(accepted), false);
  assert.deepEqual(preflightSwarmRootV021ToV020({ ...legacy(), ...accepted }), {
    ok: false, issues: ["V0211_PRIVATE_FIELDS"],
  });
  assert.deepEqual(downgradeSwarmRootV019ToV018({ ...modern(), ...accepted }), downgradeSwarmRootV019ToV018(modern()));
});

test("v0.20 preflight detects explicit wake policies even after an intent collapses into a range", () => {
  const deliveryKey = '["root","run",1,"root"]';
  const notification = { deliveryKey, wakeReason: "blocker", fromSeq: 1, throughSeq: 1 };
  const critical = {
    deliveryKey, kind: "TASK_FAILED", senderAgentId: "worker", recipientAgentId: "root",
    taskId: "t", attempt: 1, eventSeq: 1, revision: 1,
  };
  const raw = { ...legacy(), pendingNotifications: [notification], criticalAlerts: [critical] };
  assert.deepEqual(preflightSwarmRootV021ToV020(raw), { ok: true, issues: [] });
  for (const peerWakeRequired of [false, true]) {
    const expected = { ok: false, issues: ["V0211_PRIVATE_FIELDS"] };
    assert.deepEqual(preflightSwarmRootV021ToV020({
      ...raw, pendingNotifications: [{ ...notification, peerWakeRequired }],
    }), expected);
    assert.deepEqual(preflightSwarmRootV021ToV020({
      ...raw, pendingNotifications: [{ needsResync: true, fromSeq: 1, throughSeq: 1 }],
      criticalAlerts: [{ ...critical, peerWakeRequired }],
    }), expected);
  }
});

test("v0.17 snapshots preserve object identity, bytes, tickets, nonce, digests and replay fields", () => {
  const raw = legacy();
  const bytes = JSON.stringify(raw);
  const result = validateSwarmRootV017(raw);
  assert.ok(result.ok);
  assert.equal(result.snapshot, raw);
  assert.equal(JSON.stringify(result.snapshot), bytes);
  assert.deepEqual(downgradeSwarmRootV018ToV017(raw), result);
});

test("strip only recognized extensions, preserve source and allow repeated offline downgrade", () => {
  const old = legacy();
  const raw = {
    ...old, journal: { seq: 2, events: [], evictedThroughSeq: 2 },
    reservations: [{ ...old.reservations[0], returnedBy: "prior" }],
    board: {
      ...old.board, fileClaims: [], brief: { status: "confirmed" }, returnedWorktrees: [],
      tasks: [{ ...old.board.tasks[0], claimScopes: ["src"], claimedAtMs: 2, reviewHistory: [], feedback: null }],
      operationReceipts: [{ ...old.board.operationReceipts[0], releasedPaths: ["src/test"], briefVersion: 1 }],
    },
  };
  const bytes = JSON.stringify(raw);
  assert.equal(validateSwarmRootV017(raw).ok, false);
  const result = downgradeSwarmRootV018ToV017(raw);
  assert.ok(result.ok);
  assert.deepEqual(result.snapshot, old);
  assert.deepEqual(downgradeSwarmRootV018ToV017(result.snapshot), result);
  assert.equal(JSON.stringify(raw), bytes);
});

test("downgrade refuses each unsettled collaboration state without partial output", () => {
  const old = legacy();
  const pending = { ...old.board.tasks[0], status: "pending", returnedBy: "worker", awaitingRedispatch: true };
  for (const [patch, reason] of [
    [{ fileClaims: [{ path: "src/a" }] }, "ACTIVE_FILE_CLAIMS"],
    [{ brief: { status: "pending" } }, "PENDING_BRIEF"],
    [{ tasks: [pending] }, "PENDING_REWORK"],
    [{ tasks: [{ ...pending, awaitingRedispatch: false, returnedBy: null, claimScopes: ["src"] }] }, "ACTIVE_CLAIM_SCOPES"],
    [{ tasks: [{ ...pending, awaitingRedispatch: false, status: "failed", ownerAgentId: null, dropped: true }] },
      "UNOWNED_DROPPED_TASK"],
    [{ returnedWorktrees: [{ taskId: "t", workspaceId: "work" }] }, "UNRESOLVED_WORKTREES"],
  ] as const) {
    assert.deepEqual(downgradeSwarmRootV018ToV017({ ...old, board: { ...old.board, ...patch } }),
      { ok: false, issues: [reason] });
  }
});

test("strict old schema rejects unknown fields, mismatched generation and duplicate tickets", () => {
  const old = legacy();
  for (const patch of [
    { unknown: 1 }, { version: 2 }, { runGeneration: 2 }, { serverId: "another" },
    { reservations: [...old.reservations, ...old.reservations] }, { board: { ...old.board, unknown: true } },
    { board: { ...old.board, tasks: [{ ...old.board.tasks[0], unexpected: true }] } },
    { board: { ...old.board, operationReceipts: [{ ...old.board.operationReceipts[0], unknown: "x" }] } },
    { board: { ...old.board, fileClaims: {} } },
  ]) {
    assert.equal(downgradeSwarmRootV018ToV017({ ...old, ...patch }).ok, false);
  }
  assert.equal(downgradeSwarmRootV018ToV017(null).ok, false);
});

function modern() {
  const old = legacy();
  const assignment = {
    serverId: "local", rootCommanderId: "root", runId: "run", generation: 1, taskId: "t", attempt: 1,
    dispatchId: "dispatch", roleId: "backend", provider: "codex", parentAgentId: "root",
  };
  const dispatch = {
    ...assignment, phase: "started", operationId: "op", model: "default", targetWorkspaceId: "work",
    branchName: null, preallocatedAgentId: "worker", workspaceIdempotencyKey: "workspace",
    agentIdempotencyKey: "agent", initialMessageId: "message", configDigest: "a".repeat(64),
    policyVersion: 1, deliveryOwner: "doorbell", errorCode: null, phaseUpdatedAtMs: 3, recoveryCount: 0,
  };
  const binding = { ...assignment, agentId: "worker", presetId: "fullstack", workspaceId: "work", depth: 1, leadFlag: false };
  const event = { revision: 3, atMs: 3 };
  const message = { messageId: "message-3", authorAgentId: "worker", authorRoleId: "backend", createdAtMs: 3,
    kind: "blocker", taskId: "t", toTaskId: "t", toAgentIds: ["root"], toTaskIds: [], toRoleIds: [],
    revision: 3, summary: "blocked", body: "needs review" };
  return {
    ...old, board: { ...old.board, status: "completed", messages: [message] },
    reservations: [{ ...old.reservations[0], status: "released", targetWorkspaceId: "work",
      autoDispatch: false, deliveryOwner: "native", ticketDigest: "a".repeat(64) }],
    dispatchJobs: [dispatch], manualBindings: [binding], deliveryState: {}, pendingNotifications: [],
    stallState: { lastProgressAtMs: 3, lastProgressEventSeq: 3, reminderCount: 0, lastReminderAtMs: null, paused: false },
    handoffs: [{ taskId: "t", attempt: 1, decisions: ["review"] }],
    journal: { seq: 4, evictedThroughSeq: 1, events: [
      { ...event, seq: 2, kind: "brief" },
      { ...event, seq: 3, kind: "peer_wake", deliveryStatus: "queued", wakeReason: "blocker" },
      { ...event, seq: 4, kind: "message_posted", messageId: "message-3", toTaskId: "t" },
    ] },
  };
}

test("v0.19 offline projection retains message visibility and cursor continuity under frozen v0.18.1 validation", () => {
  const raw = modern();
  const bytes = JSON.stringify(raw);
  assert.equal(validateSwarmRootV018(raw).ok, false);
  const result = downgradeSwarmRootV019ToV018(raw);
  assert.ok(result.ok, JSON.stringify(result));
  const { snapshot } = result;
  assert.equal(snapshot.board.messages[0].kind, "finding");
  assert.equal(snapshot.board.messages[0].body, "needs review");
  assert.deepEqual(snapshot.board.messages[0].toAgentIds, ["root"]);
  assert.deepEqual(snapshot.journal, { seq: 4, evictedThroughSeq: 3, events: [
    { revision: 3, atMs: 3, seq: 4, kind: "message_posted", messageId: "message-3" },
  ] });
  assert.doesNotMatch(JSON.stringify(snapshot),
    /dispatchJobs|deliveryState|manualBindings|pendingNotifications|stallState|handoffs|targetWorkspaceId|ticketDigest|autoDispatch|deliveryOwner|toTaskId"|peer_wake/);
  assert.deepEqual(validateSwarmRootV018(snapshot), result);
  assert.deepEqual(downgradeSwarmRootV019ToV018(snapshot), result);
  assert.equal(JSON.stringify(raw), bytes);
  for (const patch of [{ unexpected: true }, { journal: raw.journal }, { board: raw.board },
    { reservations: raw.reservations }, { board: { ...snapshot.board, messages: [{ ...snapshot.board.messages[0], toAgentIds: undefined }] } }]) {
    assert.equal(validateSwarmRootV018({ ...snapshot, ...patch }).ok, false);
  }
});

test("offline downgrade fails closed on unfinished jobs, critical deliveries, active tickets and returned worktrees", () => {
  const raw = modern();
  const issues = (patch: object) => {
    const result = downgradeSwarmRootV019ToV018({ ...raw, ...patch });
    assert.equal(result.ok, false);
    assert.ok(!("snapshot" in result));
    return result.issues;
  };
  for (const phase of ["staged", "provisioning", "workspace_ready", "creating", "bound", "queued", "waiting_dependency"]) {
    assert.deepEqual(issues({ dispatchJobs: [{ ...raw.dispatchJobs[0], phase }] }), ["UNSETTLED_DISPATCH"]);
  }
  assert.deepEqual(issues({ dispatchJobs: [{ ...raw.dispatchJobs[0], phase: "outcome_unknown" }] }), ["OUTCOME_UNKNOWN"]);
  for (const status of ["active", "draining"]) {
    assert.deepEqual(issues({ board: { ...raw.board, status } }), ["ACTIVE_RUN"]);
  }
  assert.deepEqual(issues({ unsettled: true }), ["UNSETTLED"]);
  assert.deepEqual(issues({ pendingNotifications: [{ fromSeq: 1, throughSeq: 3, needsResync: true }] }), ["PENDING_NOTIFICATIONS"]);
  assert.deepEqual(issues({ deliveryState: { '["root","run",1,"root"]': {
    ...initialSwarmDeliveryState(1), inFlightMessageId: "id", inFlightThroughSeq: 2, inFlightPayloadHash: "b".repeat(64),
  } } }), ["UNSETTLED_DELIVERY"]);
  assert.deepEqual(issues({ reservations: [{ ...raw.reservations[0], status: "bound" }] }), ["UNSETTLED_MANUAL_BINDINGS"]);
  const task = { ...raw.board.tasks[0], attempt: 2, previousOwnerAgentIds: ["prior"] };
  assert.deepEqual(issues({ board: { ...raw.board, tasks: [task], returnedWorktrees: [
    { taskId: "t", attempt: 1, ownerAgentId: "prior", workspaceId: "old" },
  ] } }), ["UNRESOLVED_WORKTREES"]);
  assert.deepEqual(issues({ unexpected: true }), ["INVALID_SNAPSHOT"]);
});

test("v0.20 preflight reports frozen deliveries, pending dispatches and live reservations independently", () => {
  const raw = modern();
  const deliveryState = { '["root","run",1,"root"]': {
    ...initialSwarmDeliveryState(1), inFlightMessageId: "frozen", inFlightThroughSeq: 2, inFlightPayloadHash: "b".repeat(64),
  } };
  const { boundAgentId, createNonce, ...ticket } = raw.reservations[0];
  const reservations = [{ ...ticket, status: "reserved" }];
  const inspect = (patch: object, nowMs = ticket.expiresAtMs - 1) => preflightSwarmRootV021ToV020({ ...raw, ...patch }, nowMs);
  assert.deepEqual(inspect({ deliveryState }), { ok: false, issues: ["UNSETTLED_DELIVERY"] });
  assert.deepEqual(inspect({ reservations }), { ok: false, issues: ["UNSETTLED_RESERVATION"] });
  assert.deepEqual(inspect({ reservations }, ticket.expiresAtMs), { ok: true, issues: [] });
  for (const phase of ["staged", "provisioning", "workspace_ready", "creating", "bound", "queued", "waiting_dependency", "outcome_unknown"]) {
    const dispatchJobs = [{ ...raw.dispatchJobs[0], phase }];
    assert.deepEqual(inspect({ dispatchJobs }), { ok: false, issues: ["UNSETTLED_DISPATCH"] }, phase);
    assert.deepEqual(inspect({ deliveryState, dispatchJobs, reservations }), {
      ok: false, issues: ["UNSETTLED_DELIVERY", "UNSETTLED_DISPATCH", "UNSETTLED_RESERVATION"],
    });
  }
  for (const phase of ["failed", "cancelled", "manual", "started"]) {
    assert.deepEqual(inspect({ dispatchJobs: [{ ...raw.dispatchJobs[0], phase }] }), { ok: true, issues: [] });
  }
});

test("v0.20 preflight reports private size, wake and staged lease incompatibilities without modifying input", () => {
  const raw = modern();
  const wake = { at: 1, target: "recipient", senders: ["root"], mentions: ["root"], progress: -1 };
  const wakeAttempts = Array.from({ length: 32 }, () => wake);
  assert.deepEqual(preflightSwarmRootV021ToV020({ ...raw, wakeAttempts }), { ok: true, issues: [] });
  const oversized = {
    ...raw, wakeAttempts: [...wakeAttempts, wake], failureKeys: Array(2100).fill("a".repeat(64)),
    dispatchJobs: [{ ...raw.dispatchJobs[0], stagedDeadlineMs: 300_000 }],
  };
  const original = JSON.stringify(oversized);
  assert.deepEqual(preflightSwarmRootV021ToV020(oversized), {
    ok: false, issues: ["PRIVATE_STATE_TOO_LARGE", "TOO_MANY_WAKE_ATTEMPTS", "STAGED_DEADLINE"],
  });
  assert.equal(JSON.stringify(oversized), original);
  assert.equal(preflightSwarmRootV021ToV020(null).ok, false);
});

function collaborativeRoot() {
  const old = modern();
  const participation = {
    claimId: "c1", taskAttempt: 1, slotId: "s1", slotAttempt: 1, workerId: "w1", workerEpoch: 1,
    agentId: "first", roleId: "backend", workspaceId: "main", version: 2, status: "submitted",
    summary: "tested API", updatedAtMs: 3,
  };
  const slot = { slotId: "s1", slotAttempt: 1, roleId: "backend", priority: 5, retries: 0, claimId: "c1" };
  const task = {
    ...old.board.tasks[0], ownerAgentId: null, claimMode: "collaborative", approvalState: "approved", claimScopes: [],
    priority: 5, enqueueSeq: 1, postingDepth: 0, maxParticipants: 2, settlement: "review", quorum: 1,
    slots: [slot, { ...slot, slotId: "s2", claimId: "c2" }], settlementSummary: "review accepted",
    settledClaimIds: ["c2"], participations: [participation, {
      ...participation, claimId: "c2", workerId: "w2", slotId: "s2", agentId: "second", summary: "tested recovery",
    }],
  };
  const receipt = { ...old.board.operationReceipts[0], taskIds: ["t"], claimId: "c2", claimVersion: 2,
    nextClaimId: null, revokedClaimIds: [] };
  return {
    ...old, board: { ...old.board, poolProtocol: 1, claims: [], tasks: [task], operationReceipts: [receipt], poolOperationDigests: {} },
    workerPool: { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1, poolVersion: 4,
      desiredByRole: {}, workers: [], leases: [] },
    poolPolicyGeneration: "0123456789abcdef", executionLeases: [], assignmentOutbox: [],
    postingBudgets: { runPosts: 0, byWorker: {}, byOriginTask: {}, retriesBySlot: {} },
  };
}

test("frozen 0.21 readers reject every 0.22 extension and distinguish the 0.21.0 wire shape", () => {
  const old = modern();
  const current = collaborativeRoot();
  assert.ok(SwarmRootSnapshotSchema.safeParse(current).success);
  assert.ok(SwarmRootV0210Schema.safeParse(old).success);
  assert.ok(SwarmRootV021Schema.safeParse(old).success);
  for (const patch of [
    { workerPool: current.workerPool }, { poolPolicyGeneration: current.poolPolicyGeneration },
    { executionLeases: [] }, { assignmentOutbox: [] }, { postingBudgets: current.postingBudgets },
    { board: { ...old.board, poolProtocol: 1 } },
    { board: { ...old.board, tasks: [{ ...old.board.tasks[0], priority: 1 }] } },
    { board: { ...old.board, operationReceipts: current.board.operationReceipts } },
    { board: current.board },
  ]) {
    const raw = { ...old, ...patch };
    assert.equal(SwarmRootV021Schema.safeParse(raw).success, false);
    assert.equal(preflightSwarmRootV021ToV020(raw).ok, false);
    assert.equal(downgradeSwarmRootV019ToV018(raw).ok, false);
  }
  for (const field of ["parentAlerts", "parentAlertOverflows", "capacityDeferrals", "parentAlertDedupKeys"]) {
    const raw = { ...old, [field]: [] };
    assert.equal(SwarmRootV0210Schema.safeParse(raw).success, false);
    assert.deepEqual(preflightSwarmRootV022ToV021(raw, "0.21.0"), { ok: false, issues: ["V0211_PRIVATE_FIELDS"] });
    for (const target of ["0.21.1", "0.21.2"] as const) {
      assert.deepEqual(downgradeSwarmRootV022ToV021(raw, target), { ok: true, snapshot: raw, issues: [] });
    }
  }
  const pending = { ...old, pendingNotifications: [{ fromSeq: 1, throughSeq: 1, deliveryKey: '["root","run",1,"root"]',
    wakeReason: "blocker", peerWakeRequired: false }] };
  assert.ok(SwarmRootV021Schema.safeParse(pending).success);
  assert.equal(SwarmRootV0210Schema.safeParse(pending).success, false);
});

test("offline projection chooses the reviewed contributor, preserves summaries and evicts through the final pool event", () => {
  const raw = collaborativeRoot();
  const event = { atMs: 3, revision: 3 };
  const journal = { seq: 6, evictedThroughSeq: 1, events: [
    raw.journal.events[0], { ...event, seq: 3, kind: "worker_created", workerId: "w1" },
    raw.journal.events[2], { ...event, seq: 5, kind: "claim_submitted", claimId: "c2" },
    { ...event, seq: 6, kind: "run_status_changed", runStatus: "completed" },
  ] };
  const source = { ...raw, journal };
  const before = JSON.stringify(source);
  for (const target of ["0.21.0", "0.21.1", "0.21.2"] as const) {
    assert.deepEqual(preflightSwarmRootV022ToV021(source, target), { ok: true, issues: [] });
    const result = downgradeSwarmRootV022ToV021(source, target);
    assert.ok(result.ok, JSON.stringify(result));
    const { snapshot } = result;
    const task = snapshot.board.tasks[0];
    assert.equal(task.ownerAgentId, "second");
    assert.match(task.evidence!, /tests passed.*review accepted.*tested recovery/);
    assert.deepEqual(snapshot.journal, { seq: 6, evictedThroughSeq: 5, events: [journal.events.at(-1)] });
    assert.deepEqual(snapshot.board.operationReceipts, modern().board.operationReceipts);
    assert.deepEqual(snapshot.reservations, raw.reservations);
    assert.deepEqual(snapshot.board.messages, raw.board.messages);
    assert.deepEqual(SwarmRootV021Schema.parse(JSON.parse(JSON.stringify(snapshot))), snapshot);
    assert.deepEqual(downgradeSwarmRootV022ToV021(snapshot, target), result);
  }
  assert.equal(JSON.stringify(source), before);
  assert.deepEqual(preflightSwarmRootV022ToV021({ ...source, journal: { ...journal, evictedThroughSeq: 0 } }),
    { ok: false, issues: ["INVALID_SNAPSHOT"] });
  const last = downgradeSwarmRootV022ToV021({ ...source, journal: { ...journal, seq: 5, events: journal.events.slice(0, -1) } });
  assert.ok(last.ok);
  assert.deepEqual(last.snapshot.journal, { seq: 5, evictedThroughSeq: 5, events: [] });
});

test("0.21.2 and 0.21.0 read file_released after the final pool event and after journal eviction", () => {
  const old = modern();
  const binding = { claimId: "c1", workerId: "w1", slotId: "exclusive" };
  const participation = {
    ...binding, taskAttempt: 1, slotAttempt: 1, workerEpoch: 1, agentId: "worker", roleId: "backend",
    workspaceId: "main", version: 2, status: "submitted", summary: "tests passed", updatedAtMs: 3,
  };
  const task = {
    ...old.board.tasks[0], claimScopes: ["src"], claimMode: "exclusive", priority: 5, enqueueSeq: 1,
    approvalState: "approved", participations: [participation], settledClaimIds: ["c1"],
  };
  const board = { ...old.board, tasks: [task], poolProtocol: 1, claims: [], fileClaims: [] };
  const context = { atMs: 3, revision: 3, taskId: "t", attempt: 1, ownerAgentId: "worker" };
  const participant = { ...context, ...binding, seq: 5, kind: "participant_changed" };
  const release = { ...context, seq: 6, kind: "file_released", path: "src/main.ts" };
  const completed = { seq: 7, atMs: 3, revision: 3, kind: "run_status_changed", runStatus: "completed" };
  const expected = { seq: 7, evictedThroughSeq: 5, events: [release, completed], watchdogSignature: "a".repeat(64) };
  const retained = [{ ...release, claimId: binding.claimId }, { ...completed, workerId: "w1", slotId: "exclusive" }];
  for (const [target, reader] of [["0.21.2", SwarmRootV021Schema], ["0.21.0", SwarmRootV0210Schema]] as const) {
    const journalReader = reader.shape.journal.unwrap();
    for (const field of ["claimId", "workerId", "slotId"]) {
      const journal = { ...expected, events: [{ ...release, [field]: "extra" }, completed] };
      assert.equal(journalReader.safeParse(journal).success, false, field);
    }
    for (const journal of [
      { ...expected, evictedThroughSeq: 4, events: [participant, ...retained] },
      { ...expected, events: retained },
    ]) {
      const source = { ...old, board, journal };
      const before = JSON.stringify(source);
      assert.ok(SwarmRootSnapshotSchema.safeParse(source).success);
      const result = downgradeSwarmRootV022ToV021(source, target);
      assert.ok(result.ok, JSON.stringify(result));
      const snapshot = JSON.parse(JSON.stringify(result.snapshot));
      assert.deepEqual(journalReader.parse(snapshot.journal), expected);
      assert.deepEqual(reader.parse(snapshot), snapshot);
      assert.deepEqual(downgradeSwarmRootV022ToV021(snapshot, target), result);
      assert.equal(JSON.stringify(source), before);
    }
  }
});

test("0.21 downgrade blocks outstanding withdrawals and preserves acknowledged delivery history", () => {
  const old = modern();
  const alert = {
    digest: "b".repeat(64), messageId: "alert", kind: "turn_failed", taskId: "t", sourceAgentId: "worker",
    recipientId: "root", progressEpoch: 1, deliveryOwner: "doorbell", retryCount: 0, createdAtMs: 1, updatedAtMs: 2,
    status: "settled", peerWakeRequired: false, sendAttempted: true,
  };
  const key = '["root","run",1,"root"]';
  const cursor = { ...initialSwarmDeliveryState(4), retiredThroughSeq: 3, unreadRequestSeqs: [4] };
  const binding = { claimId: "c1", workerEpoch: 1, slotAttempt: 1 };
  const queuedWithdrawals = [{
    messageId: "queued", enqueuedAtMs: 2, throughSeq: 4, tasks: [{ ...binding, taskId: "t", attempt: 1 }],
  }];
  const deliveryState = { [key]: { ...cursor, queuedWithdrawals } };
  const parentAlerts = [{
    ...alert, ...binding, throughSeq: 4, queuedReceiptPending: true, queuedDeliveryKey: key,
  }];
  const source = { ...old, parentAlerts, deliveryState };
  assert.ok(SwarmRootSnapshotSchema.safeParse(source).success);
  assert.equal(SwarmRootV021Schema.safeParse({ ...old, parentAlerts }).success, false);
  assert.equal(SwarmRootV021Schema.safeParse({ ...old, deliveryState }).success, false);
  for (const target of ["0.21.2", "0.21.0"] as const) {
    const reject = (patch: object, issue: string) => {
      const input = { ...old, ...patch };
      const original = structuredClone(input);
      const result = preflightSwarmRootV022ToV021(input, target);
      assert.equal(result.ok, false);
      assert.ok(result.issues.includes(issue), JSON.stringify(result));
      assert.deepEqual(downgradeSwarmRootV022ToV021(input, target), result);
      assert.deepEqual(input, original);
    };
    reject({ deliveryState }, "UNSETTLED_DELIVERY");
    reject({ parentAlerts }, "UNSETTLED_PARENT_ALERTS");
    for (const status of ["frozen", "outcome_unknown"]) {
      reject({ parentAlerts: [{ ...alert, status, frozenText: "TURN_FAILED",
        frozenRecipientId: "root", frozenSourceAgentId: "worker" }] }, "UNSETTLED_PARENT_ALERTS");
    }
  }
  const acknowledged = { ...old, deliveryState: { [key]: { ...cursor, queuedWithdrawals: [] } } };
  const cleared = { ...acknowledged, parentAlerts: [{ ...parentAlerts[0], queuedReceiptPending: false }] };
  assert.deepEqual(downgradeSwarmRootV022ToV021(cleared, "0.21.2"), {
    ok: true, snapshot: { ...old, parentAlerts: [alert], deliveryState: { [key]: cursor } }, issues: [],
  });
  assert.deepEqual(downgradeSwarmRootV022ToV021(cleared, "0.21.0"), { ok: false, issues: ["V0211_PRIVATE_FIELDS"] });
  assert.deepEqual(downgradeSwarmRootV022ToV021(acknowledged, "0.21.0"), {
    ok: true, snapshot: { ...old, deliveryState: { [key]: cursor } }, issues: [],
  });
});

test("a failed or redacted collaboration cannot fabricate a representative from a revoked or unselected seat", () => {
  const raw = collaborativeRoot();
  const task = raw.board.tasks[0];
  const missing = { ...raw, board: { ...raw.board, tasks: [{ ...task, participations: [] }] } };
  assert.deepEqual(downgradeSwarmRootV022ToV021(missing), { ok: false, issues: ["UNREPRESENTABLE_COLLABORATION"] });
  for (const patch of [
    { status: "failed", evidence: null, settledClaimIds: [], participations: task.participations.map(p => ({ ...p, status: "revoked" })) },
    { participations: task.participations.map(p => p.claimId === "c2" ? { ...p, summary: "[REDACTED]" } : p) },
  ]) {
    const source = { ...raw, board: { ...raw.board, tasks: [{ ...task, ...patch }] } };
    assert.ok(SwarmRootSnapshotSchema.safeParse(source).success);
    const expected = { ok: false, issues: ["UNREPRESENTABLE_COLLABORATION"] };
    assert.deepEqual(preflightSwarmRootV022ToV021(source), expected);
    assert.deepEqual(downgradeSwarmRootV022ToV021(source), expected);
  }
});

test("the projection preserves full evidence and carries the selected participant's summary across the old field limit", () => {
  const raw = collaborativeRoot();
  raw.board.tasks[0].evidence = "界".repeat(1500);
  const projected = downgradeSwarmRootV022ToV021(raw);
  assert.ok(projected.ok);
  assert.equal(projected.snapshot.board.tasks[0].evidence, raw.board.tasks[0].evidence);
  assert.equal(projected.snapshot.board.tasks[0].progressNote, "review accepted | tested recovery");
});

test("offline downgrade requires the store to settle an uncreated worker, lease and authorization together", async t => {
  const temp = await mkdtemp(join(tmpdir(), "swarm-compat-"));
  const directory = join(temp, "snapshots");
  const store = new SwarmStore({ directory, now: () => 10 });
  t.after(async () => {
    await store.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const disk = async () => JSON.parse(await readFile(join(directory, fileName("local", "root")), "utf8"));
  const initial = await store.getOrCreateRun("local", "root", "config");
  assert.ok(initial.ok);
  const board = { ...initial.state.board, poolProtocol: 1 as const };
  const { serverId, rootCommanderId, runId, generation } = board;
  const scope = { serverId, rootCommanderId, runId, generation };
  const { state, job } = stageSwarmWorkerDispatch({
    board, state: {
      workerPool: { ...scope, poolVersion: 0, desiredByRole: { backend: 1 }, workers: [], leases: [] },
      workerDispatchJobs: [],
    },
    expectedPoolVersion: 0, workerEpoch: 1, provider: "codex", model: "main", presetId: "preset",
    callerWorkspaceId: "main", nowMs: 10,
    lease: { ...scope, leaseId: "lease", workerId: "worker", parentAgentId: rootCommanderId, roleId: "backend",
      agentId: null, status: "active", createdAtMs: 10, expiresAtMs: 600_010 },
  });
  const saved = await store.saveState(initial.state, {
    board, workerPool: state.workerPool,
    workerDispatchJobs: [{ ...job, phase: "awaiting_authorization", errorCode: "MODE_CEILING_UNVERIFIED" }],
  });
  assert.ok(saved.ok);
  const pending = await disk();
  const blocked = { ok: false, issues: ["ACTIVE_RUN", "ACTIVE_WORKER_LEASE", "UNSETTLED_WORKERS"] };
  assert.deepEqual(preflightSwarmRootV022ToV021(pending), blocked);
  assert.deepEqual(downgradeSwarmRootV022ToV021(pending), blocked);
  assert.deepEqual(await disk(), pending);
  const done = await store.completeRun(serverId, rootCommanderId, { operationId: "complete", fingerprint: "0:2:0" });
  assert.ok(done.ok);
  const settled = await disk();
  for (const patch of [
    { workerDispatchJobs: pending.workerDispatchJobs },
    { workerPool: { ...settled.workerPool, workers: pending.workerPool.workers } },
  ]) assert.deepEqual(preflightSwarmRootV022ToV021({ ...settled, ...patch }), { ok: false, issues: ["UNSETTLED_WORKERS"] });
  assert.deepEqual(preflightSwarmRootV022ToV021(settled), { ok: true, issues: [] });
  const result = downgradeSwarmRootV022ToV021(settled);
  assert.ok(result.ok);
  assert.equal(result.snapshot.board.status, "completed");
  assert.equal(Object.hasOwn(result.snapshot, "workerPool"), false);
  assert.equal(Object.hasOwn(result.snapshot, "workerDispatchJobs"), false);
  assert.ok(SwarmRootV021Schema.safeParse(result.snapshot).success);
});

test("preflight and downgrade block unresolved authority, creation, delivery and collaboration without partial output", () => {
  const raw = collaborativeRoot();
  const task = raw.board.tasks[0];
  const { board, workerPool } = raw;
  const lease = {
    serverId: "local", rootCommanderId: "root", runId: "run", generation: 1, leaseId: "l", workerId: "w1",
    agentId: null, parentAgentId: "root", roleId: "backend", createdAtMs: 1, expiresAtMs: 2, status: "active",
  };
  const binding = { claimId: "c1", workerId: "w1", workerEpoch: 1 };
  const execution = {
    ...binding, taskId: "t", taskAttempt: 1, slotId: "s1", slotAttempt: 1, workspaceId: "main",
    checkoutIdentity: "checkout", writePaths: [], claimScopes: [], resources: [], grantedAtMs: 1, expiresAtMs: 2, status: "active",
  };
  const pending = { ...task, status: "pending", settledClaimIds: [], participations: [], evidence: null,
    slots: task.slots.map(slot => ({ ...slot, claimId: null })) };
  const alert = {
    digest: "b".repeat(64), messageId: "alert", kind: "turn_failed", taskId: "t", sourceAgentId: "worker",
    recipientId: "root", progressEpoch: 1, deliveryOwner: "doorbell", retryCount: 0, createdAtMs: 1, updatedAtMs: 2,
    frozenText: "TURN_FAILED", frozenRecipientId: "root", frozenSourceAgentId: "worker", status: "frozen",
  };
  const old = modern();
  const verify = (patch: object, issue: string) => {
    const source = { ...raw, ...patch };
    const result = downgradeSwarmRootV022ToV021(source);
    assert.equal(result.ok, false, issue);
    assert.ok(!("snapshot" in result));
    assert.ok(result.issues.includes(issue), JSON.stringify(result));
    assert.deepEqual(preflightSwarmRootV022ToV021(source), result);
  };
  verify({ board: { ...board, status: "draining" } }, "ACTIVE_RUN");
  verify({ workerPool: { ...workerPool, leases: [lease] } }, "ACTIVE_WORKER_LEASE");
  verify({ executionLeases: [execution] }, "ACTIVE_EXECUTION_LEASE");
  for (const status of ["pending", "frozen", "sent", "outcome_unknown"]) {
    verify({ assignmentOutbox: [{ ...binding, messageId: "out", retryCount: 0, nextRetryAtMs: null, status }] },
      "UNSETTLED_ASSIGNMENT_OUTBOX");
  }
  for (const phase of ["creating", "queued", "outcome_unknown"]) {
    verify({ dispatchJobs: [{ ...raw.dispatchJobs[0], phase }] }, "UNSETTLED_DISPATCH");
  }
  verify({ reservations: legacy().reservations }, "UNSETTLED_RESERVATION");
  verify({ deliveryState: { '["root","run",1,"root"]': { ...initialSwarmDeliveryState(0),
    inFlightMessageId: "out", inFlightPayloadHash: "b".repeat(64), inFlightThroughSeq: 2 } } }, "UNSETTLED_DELIVERY");
  verify({ pendingNotifications: [{ fromSeq: 1, throughSeq: 2, needsResync: true }] }, "PENDING_NOTIFICATIONS");
  for (const status of ["unacked", "retract", "pending", "settled"]) {
    verify({ permissionDeliveries: [{ digest: "a".repeat(64), recipientId: "root", status }] }, "UNSETTLED_PERMISSIONS");
  }
  verify({ parentAlerts: [alert] }, "UNSETTLED_PARENT_ALERTS");
  verify({ parentAlerts: [{ ...alert, status: "settled", frozenOverflowCount: 1 }] }, "UNSETTLED_PARENT_ALERTS");
  verify({ parentAlertOverflows: [{ recipientId: "root", count: 1, updatedAtMs: 3 }] }, "UNSETTLED_PARENT_ALERTS");
  verify({ board: { ...board, tasks: [pending] } }, "UNSETTLED_COLLABORATION");
  verify({ board: { ...board, tasks: [{ ...pending, approvalState: "proposed" }] } }, "PENDING_PROPOSALS");
  verify({ board: { ...old.board, tasks: [{ ...old.board.tasks[0], isolation: "worktree", integrationStatus: "pending_review" }] } },
    "UNRESOLVED_WORKTREES");
  verify({ board: { ...old.board, tasks: [{ ...old.board.tasks[0], attempt: 2, previousOwnerAgentIds: ["prior"] }],
    returnedWorktrees: [{ taskId: "t", attempt: 1, ownerAgentId: "prior", workspaceId: "old" }] } }, "UNRESOLVED_WORKTREES");
  verify({ board: { ...old.board, status: "active", tasks: [{ ...old.board.tasks[0], status: "claimed", claimScopes: ["src"] }],
    fileClaims: [{ path: "src/a", taskId: "t", workspaceId: "main", attempt: 1, ownerAgentId: "worker", roleId: "backend",
      claimedAtMs: 2, revision: 2 }] } }, "ACTIVE_FILE_CLAIMS");
  verify({ unexpected: 1 }, "INVALID_SNAPSHOT");
  verify({ configGeneration: "界".repeat(700_000) }, "SNAPSHOT_TOO_LARGE");
});
