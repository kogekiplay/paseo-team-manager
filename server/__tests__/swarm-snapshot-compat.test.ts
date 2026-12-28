import assert from "node:assert/strict";
import { test } from "node:test";
import { initialSwarmDeliveryState } from "../../shared/swarm-runtime-state.ts";
import {
  downgradeSwarmRootV018ToV017, downgradeSwarmRootV019ToV018, preflightSwarmRootV021ToV020,
  validateSwarmRootV017, validateSwarmRootV018,
} from "../swarm-snapshot-compat.ts";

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
