import assert from "node:assert/strict";
import { test } from "node:test";
import { selectSubagentsToArchive } from "../subagent-hygiene.ts";
import { SWARM_METADATA_KEYS } from "../swarm-scope.ts";
import {
  bindSwarmReservation, computeSwarmAuthoritativeCapacity, computeSwarmProtectedAgentIds, consumeSwarmReservation,
  DEFAULT_SWARM_CONSUMED_RECOVERY_GRACE_MS, getSwarmReservationEffectiveExpiryMs,
  DEFAULT_SWARM_RESERVATION_TTL_MS, DEFAULT_SWARM_MANUAL_RESERVATION_TTL_MS, DEFAULT_SWARM_WORKTREE_RESERVATION_TTL_MS,
  reconcileSwarmReservations, releaseSwarmReservation, reserveSwarmSlots,
  retireSwarmReservationsForTask, SwarmAuthoritativeCapacitySchema, SwarmReservationSchema,
  SwarmReservationStatusSchema, SwarmReservationTicketSchema, SwarmRoleCapacitySnapshotSchema,
  type SwarmCapacityAgent, type SwarmCapacityInput, type SwarmReservation, type SwarmReservationLedger,
  type SwarmReservationRequest,
} from "../swarm-capacity.ts";

const nowMs = 1_800_000_000_000;
const expiresAtMs = nowMs + 90_000;
const rootCommanderId = "root";
const currentGeneration = 4;

function agent(agentId: string, patch: Partial<SwarmCapacityAgent> = {}): SwarmCapacityAgent {
  return {
    agentId, rootCommanderId, parentAgentId: rootCommanderId,
    status: "running", roleId: "backend", sessionKind: "team-member", ...patch,
  };
}

function request(taskId: string, patch: Partial<SwarmReservationRequest> = {}): SwarmReservationRequest {
  return {
    dispatchId: "dispatch-" + taskId, runId: "run", taskId, rootCommanderId, parentAgentId: rootCommanderId,
    roleId: "backend", targetProvider: "codex", workspaceId: "ws", isReuse: false,
    depth: 1, generation: currentGeneration, ...patch,
  };
}

function reservation(taskId: string, patch: Partial<SwarmReservation> = {}): SwarmReservation {
  return SwarmReservationSchema.parse({
    ...request(taskId), status: "reserved", createdAtMs: nowMs, expiresAtMs, updatedAtMs: nowMs, ...patch,
  });
}

function input(patch: Partial<SwarmCapacityInput> = {}): SwarmCapacityInput {
  return {
    nowMs, rootCommanderId, localServerId: "local", currentGeneration, capacityKnown: true, totalCap: 128,
    roleCaps: { backend: 128, qa: 1 }, agents: [], ...patch,
  };
}

test("reservation and capacity wire schemas validate identities, lifetimes and nonnegative integer counts", () => {
  assert.equal(DEFAULT_SWARM_RESERVATION_TTL_MS, 90_000);
  assert.equal(DEFAULT_SWARM_MANUAL_RESERVATION_TTL_MS, 300_000);
  assert.equal(DEFAULT_SWARM_WORKTREE_RESERVATION_TTL_MS, 300_000);
  assert.deepEqual(SwarmReservationStatusSchema.options, ["reserved", "bound", "released", "expired"]);
  for (const patch of [
    { depth: 3 }, { status: "active" }, { generation: -1 }, { roleId: " " }, { dispatchId: "" },
    { expiresAtMs: nowMs }, { updatedAtMs: nowMs - 1 }, { status: "bound" },
    { boundAgentId: "agent" }, { isReuse: true }, { reuseAgentId: "without-reuse" },
    { consumedAtMs: -1 }, { createNonce: " padded " }, { targetWorkspaceId: "" }, { targetBranchName: " " },
    { consumedWorkspaceId: 1 }, { taskAttempt: 0 }, { taskAttempt: 1.1 }, { releaseReason: "unknown" },
  ]) {
    assert.equal(SwarmReservationSchema.safeParse({ ...reservation("wire"), ...patch }).success, false);
  }
  const legacy = reservation("old");
  assert.deepEqual(SwarmReservationTicketSchema.strict().parse(legacy), legacy);
  const nullable = {
    ...legacy, consumedAtMs: null, createNonce: null, targetWorkspaceId: null,
    targetBranchName: null, consumedWorkspaceId: null, releaseReason: null,
  };
  assert.deepEqual(SwarmReservationTicketSchema.strict().parse(nullable), nullable);
  const capacity = computeSwarmAuthoritativeCapacity(input());
  assert.deepEqual(SwarmAuthoritativeCapacitySchema.parse(capacity), capacity);
  assert.equal(SwarmRoleCapacitySnapshotSchema.safeParse({ ...capacity.byRole.qa, running: 0.5 }).success, false);
  assert.equal(SwarmAuthoritativeCapacitySchema.safeParse({ ...capacity, totalReserved: -1 }).success, false);
});

test("A01: eight Leads, 103 cross-worktree Helpers, 14 Workers and two reservations leave exactly one slot", () => {
  const leads = Array.from({ length: 8 }, (_, i) => agent("lead-" + i));
  const helpers = Array.from({ length: 103 }, (_, i) => agent("helper-" + i, {
    parentAgentId: leads[i % leads.length].agentId, workspaceId: "worktree-" + i,
  }));
  const workers = Array.from({ length: 14 }, (_, i) => agent("worker-" + i));
  const snapshot = input({
    agents: [agent(rootCommanderId), ...leads, ...helpers, ...workers, helpers[0]],
    reservations: [reservation("a"), reservation("b")],
  });
  assert.deepEqual(computeSwarmAuthoritativeCapacity(snapshot), {
    totalCap: 128, totalRunning: 125, totalStandby: 0, totalReserved: 2, totalPendingWakeup: 0,
    totalAvailableSlots: 1, capacityKnown: true, overSubscribedBy: 0,
    byRole: {
      backend: { roleId: "backend", effectiveCap: 128, running: 125, reserved: 2, available: 1 },
      qa: { roleId: "qa", effectiveCap: 1, running: 0, reserved: 0, available: 1 },
    },
  });
});

test("A02: ten serialized Lead transactions sharing a stale host snapshot issue at most two new tickets", () => {
  const leads = Array.from({ length: 10 }, (_, i) => agent("lead-" + i));
  const snapshot = input({ totalCap: 12, agents: leads });
  let ledger: SwarmReservationLedger = [];
  const reasons: string[] = [];
  for (const lead of leads) {
    const task = request("task-" + lead.agentId, { parentAgentId: lead.agentId, depth: 2 });
    const result = reserveSwarmSlots(ledger, [task], snapshot, nowMs);
    ledger = result.ledger;
    reasons.push(...result.rejected.map(item => item.reason));
  }
  assert.deepEqual(ledger.map(ticket => ticket.parentAgentId), ["lead-0", "lead-1"]);
  assert.deepEqual(reasons, Array(8).fill("total-cap-exhausted"));
  assert.equal(computeSwarmAuthoritativeCapacity({ ...snapshot, reservations: ledger }).totalAvailableSlots, 0);
});

test("A03: 128 running and initializing Agents across worktrees exhaust every role", () => {
  const agents = Array.from({ length: 128 }, (_, i) => agent("worker-" + i, {
    workspaceId: "ws-" + i, status: i % 2 ? "running" : "initializing",
  }));
  const capacity = computeSwarmAuthoritativeCapacity(input({ agents }));
  assert.equal(capacity.totalRunning, 128);
  assert.equal(capacity.totalAvailableSlots, 0);
  assert.deepEqual(Object.values(capacity.byRole).map(role => role.available), [0, 0]);
});

test("A04/A05: an independent nested Commander owns its Lead, Helper and reservations", () => {
  const agents = [
    agent("direct"), agent("nested", { sessionKind: "nested-commander", isCommander: true }),
    agent("lead", { rootCommanderId: "nested", parentAgentId: "nested" }),
    agent("helper", { rootCommanderId: "nested", parentAgentId: "lead", workspaceId: "wt" }),
  ];
  const reservations = [reservation("nested-task", { rootCommanderId: "nested", parentAgentId: "nested" })];
  const outer = computeSwarmAuthoritativeCapacity(input({ agents, reservations }));
  assert.deepEqual([outer.totalRunning, outer.totalReserved], [1, 0]);
  const nested = input({ agents, rootCommanderId: "nested", reservations, totalCap: 4 });
  const inner = computeSwarmAuthoritativeCapacity(nested);
  assert.deepEqual([inner.totalRunning, inner.totalReserved, inner.totalAvailableSlots], [2, 1, 1]);
  const nextLead = request("new-lead", { rootCommanderId: "nested", parentAgentId: "nested" });
  assert.equal(reserveSwarmSlots(reservations, [nextLead], nested, nowMs).granted.length, 1);
  assert.equal(reserveSwarmSlots([], [nextLead], input({ agents }), nowMs).granted.length, 0);
});

test("A06: a Helper cannot delegate even by claiming depth one or two", () => {
  const snapshot = input({ agents: [agent("lead"), agent("helper", { parentAgentId: "lead" })] });
  const tasks = [3, 2, 1].map(depth => request("task-" + depth, { parentAgentId: "helper", depth }));
  const result = reserveSwarmSlots([], tasks, snapshot, nowMs);
  assert.deepEqual(result.rejected.map(item => item.reason), Array(3).fill("depth-exceeded"));
  assert.deepEqual(result.ledger, []);
});

test("A07: count unmanaged, conflicting and old-preset foreground Agents only against applicable budgets", () => {
  const agents = [
    agent("unmarked", { roleId: null, sessionKind: "unmanaged-child" }),
    agent("conflict", { sessionKind: "conflict" }), agent("legacy", { roleId: "removed" }),
    agent("busy", { roleId: "Backend" }), agent("worker", { background: true }),
    agent("done", { status: "closed" }), agent("error", { status: "error" }),
    agent("archived"), agent("archived", { archivedAt: "2026-01-01" }),
  ];
  const capacity = computeSwarmAuthoritativeCapacity(input({ agents }));
  assert.equal(capacity.totalRunning, 4);
  assert.equal(capacity.byRole.backend.running, 1);
  assert.equal(capacity.totalAvailableSlots, 124);
});

test("A08: foreign addresses and same-ID rows cannot consume or authorize local capacity", () => {
  const agents = [
    agent("same", { serverId: "local", status: "idle" }), agent("same", { serverId: "remote" }),
    agent("foreign", { parentServerId: "remote" }),
  ];
  const snapshot = input({ agents });
  const capacity = computeSwarmAuthoritativeCapacity(snapshot);
  assert.deepEqual([capacity.totalRunning, capacity.totalStandby], [0, 1]);
  assert.equal(reserveSwarmSlots([], [request("h", { depth: 2, parentAgentId: "foreign" })], snapshot, nowMs).granted.length, 0);
});

test("A09: incomplete scans close admission and every role even with no total pool", () => {
  for (const totalCap of [null, 1, 128]) {
    const snapshot = input({ totalCap, capacityKnown: false, agents: [agent("a"), agent("b")] });
    const capacity = computeSwarmAuthoritativeCapacity(snapshot);
    assert.equal(capacity.capacityKnown, false);
    assert.deepEqual([capacity.totalAvailableSlots, capacity.overSubscribedBy], [0, 0]);
    assert.ok(Object.values(capacity.byRole).every(role => role.available === 0));
    const result = reserveSwarmSlots([], [request("task")], snapshot, nowMs);
    assert.deepEqual(result.rejected.map(item => item.reason), ["capacity-unknown"]);
    assert.equal(result.ledger.length, 0);
  }
});

test("A10: binding holds one slot before visibility and hands it to a deduplicated running Agent", () => {
  const reservations = [reservation("task", { status: "bound", boundAgentId: "new" })];
  const snapshot = input({ reservations, totalCap: 2 });
  const absent = computeSwarmAuthoritativeCapacity(snapshot);
  assert.deepEqual([absent.totalRunning, absent.totalReserved, absent.totalAvailableSlots], [0, 1, 1]);
  for (const status of ["initializing", "running"]) {
    const member = agent("new", { status });
    const capacity = computeSwarmAuthoritativeCapacity({ ...snapshot, agents: [member, member], pendingWakeupAgentIds: ["new"] });
    assert.deepEqual([capacity.totalRunning, capacity.totalReserved, capacity.totalPendingWakeup, capacity.totalAvailableSlots],
      [1, 0, 0, 1]);
    assert.deepEqual([capacity.byRole.backend.running, capacity.byRole.backend.reserved], [1, 0]);
  }
});

test("A11: queued reuse and callback wakeups are counted once while ordinary idle stays free", () => {
  const snapshot = input({
    totalCap: 5, agents: [
      agent("lead", { status: "idle" }), agent("helper", { parentAgentId: "lead" }),
      agent("reuse", { status: "idle" }), agent("free", { status: "idle" }),
    ],
    reservations: [reservation("queued", { isReuse: true, reuseAgentId: "reuse" })],
    pendingWakeupAgentIds: ["lead", "lead", "reuse", "helper"],
  });
  const capacity = computeSwarmAuthoritativeCapacity(snapshot);
  assert.deepEqual([capacity.totalRunning, capacity.totalReserved, capacity.totalPendingWakeup, capacity.totalStandby],
    [1, 1, 1, 1]);
  assert.equal(capacity.totalAvailableSlots, 2);
  assert.equal(capacity.byRole.backend.reserved, 2);
  const reuse = request("other", { isReuse: true, reuseAgentId: "lead" });
  assert.equal(reserveSwarmSlots(snapshot.reservations!, [reuse], snapshot, nowMs).rejected[0].reason, "reuse-target-unavailable");
  assert.ok(computeSwarmProtectedAgentIds(snapshot).has("lead"));
});

test("A12: lowering the cap freezes dispatch, counts only running excess and permits natural drain", () => {
  const agents = [agent("a"), agent("b"), agent("c")];
  const ledger = Object.freeze([Object.freeze(reservation("pending"))]);
  const snapshot = input({ agents, totalCap: 2, reservations: ledger });
  const capacity = computeSwarmAuthoritativeCapacity(snapshot);
  assert.deepEqual([capacity.totalAvailableSlots, capacity.overSubscribedBy], [0, 1]);
  const denied = reserveSwarmSlots(ledger, [request("new")], snapshot, nowMs);
  assert.equal(denied.rejected[0].reason, "total-cap-exhausted");
  assert.deepEqual(denied.ledger, ledger);
  const drained = { ...snapshot, agents: [agent("a"), agent("b", { status: "idle" })] };
  assert.equal(reserveSwarmSlots(ledger, [request("new")], drained, nowMs).granted.length, 0);
  assert.equal(reserveSwarmSlots(ledger, [request("new")], drained, expiresAtMs).granted.length, 1);
});

test("batch admission debits the Lead, role and Root in order, including existing Helpers and prior tickets", () => {
  const snapshot = input({
    agents: [agent("lead"), agent("other"), agent("running", { parentAgentId: "lead" })],
    roleCaps: { backend: 6, qa: 1 }, totalCap: 7,
  });
  const helper = { depth: 2, parentAgentId: "lead" } as const;
  const ledger = [reservation("pending", helper)];
  const batch = reserveSwarmSlots(ledger, [
    request("third", helper),
    request("fourth", { ...helper, roleId: "qa" }),
    request("other-lead", { depth: 2, parentAgentId: "other" }),
    request("excess-backend", { roleId: "Backend" }),
    request("qa", { roleId: "qa" }),
    request("last"),
  ], snapshot, nowMs, { maxHelpersPerLead: 3 });
  assert.deepEqual(batch.granted.map(ticket => ticket.taskId), ["third", "other-lead", "qa"]);
  assert.deepEqual(batch.rejected.map(item => item.reason),
    ["lead-helper-cap-exhausted", "role-cap-exhausted", "total-cap-exhausted"]);
  assert.equal(batch.ledger.length, 4);
  assert.equal(ledger.length, 1);
  assert.equal(computeSwarmAuthoritativeCapacity({ ...snapshot, reservations: batch.ledger }).totalAvailableSlots, 0);
  const limited = reserveSwarmSlots([], [request("more", helper)], snapshot, nowMs, { maxHelpersPerLead: 1 });
  assert.equal(limited.rejected[0].reason, "lead-helper-cap-exhausted");
});

test("without a total pool only effective role budgets and the configured Helper limit apply", () => {
  const snapshot = input({ totalCap: null, roleCaps: { backend: 2 }, agents: [agent("idle", { status: "idle" })] });
  const capacity = computeSwarmAuthoritativeCapacity(snapshot);
  assert.equal(capacity.totalAvailableSlots, 0);
  assert.equal(capacity.byRole.backend.available, 2);
  const batch = reserveSwarmSlots([], [
    request("first"), request("second"), request("third"), request("unknown", { roleId: "missing" }),
  ], snapshot, nowMs);
  assert.equal(batch.granted.length, 2);
  assert.deepEqual(batch.rejected.map(item => item.reason), ["role-cap-exhausted", "role-cap-exhausted"]);
});

test("reuse requires a matching local standby Agent and cannot assign one Agent to two tasks", () => {
  const snapshot = input({
    agents: [
      agent("idle", { status: "idle", workspaceId: "ws" }),
      agent("moved", { status: "idle", workspaceId: "another" }),
      agent("remote", { status: "idle", serverId: "remote" }),
      agent("busy"),
    ],
  });
  const tasks = ["idle", "idle", "moved", "remote", "busy"].map((reuseAgentId, index) =>
    request("reuse-" + index, { isReuse: true, reuseAgentId }));
  const batch = reserveSwarmSlots([], tasks, snapshot, nowMs);
  assert.deepEqual(batch.granted.map(ticket => ticket.reuseAgentId), ["idle"]);
  assert.deepEqual(batch.rejected.map(item => item.reason), Array(4).fill("reuse-target-unavailable"));
  const bound = bindSwarmReservation(batch.ledger, {
    dispatchId: tasks[0].dispatchId, agentId: "idle", parentAgentId: rootCommanderId,
    roleId: "backend", generation: currentGeneration, nowMs,
  });
  assert.ok(bound.ok);
  const capacity = computeSwarmAuthoritativeCapacity({
    ...snapshot, reservations: bound.ledger, pendingWakeupAgentIds: ["idle", "idle"],
  });
  assert.deepEqual([capacity.totalRunning, capacity.totalReserved, capacity.totalPendingWakeup], [1, 0, 1]);
  assert.equal(reserveSwarmSlots(bound.ledger, [tasks[1]], snapshot, nowMs).rejected[0].reason, "reuse-target-unavailable");
});

test("confirmed wakeups retain a slot through a missing row and debit a visible Helper's role and Lead", () => {
  const snapshot = input({
    agents: [agent("lead"), agent("waiting", { parentAgentId: "lead", roleId: "qa", status: "idle" })],
    pendingWakeupAgentIds: ["waiting", "missing", "missing"], totalCap: 4,
  });
  const capacity = computeSwarmAuthoritativeCapacity(snapshot);
  assert.deepEqual([capacity.totalPendingWakeup, capacity.totalAvailableSlots], [2, 1]);
  assert.equal(capacity.byRole.qa.available, 0);
  const task = request("next", { parentAgentId: "lead", depth: 2 });
  const result = reserveSwarmSlots([], [task], snapshot, nowMs, { maxHelpersPerLead: 1 });
  assert.equal(result.rejected[0].reason, "lead-helper-cap-exhausted");
});

test("retries by run and task return existing tickets without consuming capacity or recycling dispatch IDs", () => {
  const first = request("task");
  const retry = request("task", { dispatchId: "retry" });
  const batch = reserveSwarmSlots([], [first, retry], input({ totalCap: 1 }), nowMs, { ttlMs: 50 });
  assert.equal(batch.granted.length, 1);
  assert.deepEqual(batch.existing, batch.granted);
  assert.equal(batch.ledger[0].expiresAtMs, nowMs + 50);
  const repeated = reserveSwarmSlots(batch.ledger, [retry], input({ totalCap: 1 }), nowMs + 1);
  assert.deepEqual(repeated.existing, batch.granted);
  assert.deepEqual(repeated.ledger, batch.ledger);
  const next = reserveSwarmSlots(batch.ledger, [
    request("task", { dispatchId: "new-run", runId: "other" }), request("collision", { dispatchId: first.dispatchId }),
    request("outdated", { generation: 3 }), request("bad", { isReuse: true }),
  ], input(), nowMs);
  assert.deepEqual(next.granted.map(ticket => ticket.dispatchId), ["new-run"]);
  assert.deepEqual(next.rejected.map(item => item.reason), ["dispatch-id-conflict", "generation-mismatch", "invalid-request"]);
  const expired = reserveSwarmSlots(batch.ledger, [first, retry], input({ totalCap: 1 }), nowMs + 50);
  assert.equal(expired.rejected[0].reason, "dispatch-id-conflict");
  assert.deepEqual(expired.granted.map(ticket => ticket.dispatchId), ["retry"]);
});

test("binding is single-use, validates identity and generation, and treats the deadline as expired", () => {
  const ticket = Object.freeze(reservation("task"));
  const ledger = Object.freeze([ticket]);
  const bind = {
    dispatchId: ticket.dispatchId, agentId: "agent", parentAgentId: rootCommanderId,
    roleId: "backend", generation: currentGeneration, nowMs: nowMs + 1,
  };
  for (const [patch, reason] of [
    [{ dispatchId: "missing" }, "not-found"], [{ nowMs: expiresAtMs }, "expired"],
    [{ parentAgentId: "other" }, "parent-mismatch"], [{ roleId: "qa" }, "role-mismatch"],
    [{ generation: 3 }, "generation-mismatch"], [{ agentId: "" }, "agent-mismatch"],
  ] as const) {
    assert.deepEqual(bindSwarmReservation(ledger, { ...bind, ...patch }), { ok: false, ledger, reason });
  }
  const bound = bindSwarmReservation(ledger, bind);
  assert.ok(bound.ok);
  assert.deepEqual(bound.reservation, { ...ticket, status: "bound", boundAgentId: "agent", updatedAtMs: nowMs + 1 });
  assert.equal(ticket.status, "reserved");
  assert.deepEqual(bindSwarmReservation(bound.ledger, { ...bind, nowMs: nowMs + 2 }), bound);
  assert.deepEqual(bindSwarmReservation(bound.ledger, { ...bind, agentId: "other" }),
    { ok: false, ledger: bound.ledger, reason: "already-bound" });
  const reuse = [reservation("task", { isReuse: true, reuseAgentId: "another" })];
  assert.deepEqual(bindSwarmReservation(reuse, bind), { ok: false, ledger: reuse, reason: "agent-mismatch" });
  const release = { dispatchId: ticket.dispatchId, nowMs: nowMs + 3, reason: "done" };
  const released = releaseSwarmReservation(bound.ledger, release);
  assert.ok(released.ok);
  assert.equal(released.reservation.status, "released");
  assert.deepEqual(releaseSwarmReservation(released.ledger, { ...release, nowMs: nowMs + 4 }), released);
  assert.deepEqual(bindSwarmReservation(released.ledger, bind), { ok: false, ledger: released.ledger, reason: "released" });
  assert.equal(computeSwarmAuthoritativeCapacity(input({ reservations: released.ledger })).totalReserved, 0);
});

test("a server-issued nonce consumes a reservation only once and keeps its slot pending host confirmation", () => {
  const ledger = Object.freeze([Object.freeze(reservation("task"))]);
  const create = { dispatchId: ledger[0].dispatchId, nowMs, provider: " Codex ", workspaceId: "ws", createNonce: "issued" };
  for (const [patch, reason] of [
    [{ dispatchId: "missing" }, "not_found"], [{ nowMs: expiresAtMs }, "expired"],
    [{ provider: "other" }, "provider_mismatch"], [{ workspaceId: "other" }, "workspace_mismatch"],
    [{ workspaceId: null }, "workspace_mismatch"], [{ workspaceId: " " }, "workspace_mismatch"],
  ] as const) {
    assert.deepEqual(consumeSwarmReservation(ledger, { ...create, ...patch }), { ok: false, ledger, reason });
  }
  const issued = consumeSwarmReservation(ledger, create);
  assert.ok(issued.ok);
  assert.deepEqual(issued.reservation, {
    ...ledger[0], consumedAtMs: nowMs, createNonce: "issued", consumedWorkspaceId: "ws",
  });
  assert.equal(computeSwarmAuthoritativeCapacity(input({ reservations: issued.ledger })).totalReserved, 1);
  for (const ticket of [
    issued.reservation, reservation("task", { status: "bound", boundAgentId: "agent" }),
    reservation("task", { createdAtMs: 0, consumedAtMs: 0 }),
  ]) {
    const retry = consumeSwarmReservation([ticket], { ...create, createNonce: "again" });
    assert.deepEqual(retry, { ok: false, ledger: [ticket], reason: "already_consumed" });
  }
  for (const status of ["released", "expired"] as const) {
    assert.equal(consumeSwarmReservation([reservation("task", { status })], create).ok, false);
  }
  const forged = { ...request("task"), consumedAtMs: nowMs, createNonce: "forged" };
  assert.equal(reserveSwarmSlots([], [forged], input(), nowMs).rejected[0].reason, "invalid-request");
});

test("mixed batches give worktrees five minutes and inherited workspaces 90 seconds, with independent overrides", () => {
  const requests = [request("local"), request("tree", { targetBranchName: "work/tree" })];
  for (const [options, localMs, treeMs] of [
    [{}, 90_000, 300_000],
    [{ ttlMs: 50 }, 50, 50],
    [{ worktreeTtlMs: 80 }, 90_000, 80],
    [{ ttlMs: 50, worktreeTtlMs: 80 }, 50, 80],
  ] as const) {
    const batch = reserveSwarmSlots([], requests, input(), nowMs, options);
    assert.deepEqual(batch.granted.map(ticket => ticket.expiresAtMs), [nowMs + localMs, nowMs + treeMs]);
  }
});

test("an unconsumed worktree ticket can bind until the exclusive five-minute deadline", () => {
  const tree = request("tree", { targetBranchName: "work/tree" });
  const { ledger } = reserveSwarmSlots([], [tree], input(), nowMs);
  for (const elapsed of [92_700, 299_900, 299_999, 300_000, 300_001]) {
    const target = {
      dispatchId: tree.dispatchId, nowMs: nowMs + elapsed, workspaceId: "tree",
      workspaceProvenanceVerified: true, branchName: tree.targetBranchName, provider: "codex",
    };
    const active = elapsed < 300_000;
    assert.equal(consumeSwarmReservation(ledger, { ...target, createNonce: "issued" }).ok, active);
    assert.equal(bindSwarmReservation(ledger, {
      ...target, agentId: "worker", parentAgentId: rootCommanderId, roleId: tree.roleId, generation: currentGeneration,
    }).ok, active);
    const [ticket] = reconcileSwarmReservations(ledger, { nowMs: target.nowMs, currentGeneration, liveAgentsById: new Map() });
    assert.equal(ticket.status, active ? "reserved" : "expired");
  }
});

test("worktree consumption and binding require verified parent provenance and branch even on a pinned workspace", () => {
  const task = request("task", { targetBranchName: "work/task", taskAttempt: 2 });
  const { ledger } = reserveSwarmSlots([], [task], input(), nowMs);
  const create = {
    workspaceProvenanceVerified: true, dispatchId: task.dispatchId, nowMs: nowMs + 1, workspaceId: "new-wt", branchName: "work/task", createNonce: "issued",
  };
  for (const patch of [{ workspaceProvenanceVerified: undefined }, { workspaceProvenanceVerified: false },
    { branchName: "unrelated" }, { branchName: null }, { workspaceId: "ws" }, { workspaceId: "" }]) {
    assert.deepEqual(consumeSwarmReservation(ledger, { ...create, ...patch }),
      { ok: false, ledger, reason: "workspace_mismatch" });
  }
  const issued = consumeSwarmReservation(ledger, create);
  assert.ok(issued.ok);
  assert.equal(issued.reservation.consumedWorkspaceId, "new-wt");
  assert.equal(issued.reservation.taskAttempt, 2);
  assert.deepEqual(SwarmReservationTicketSchema.strict().parse(issued.reservation), issued.reservation);
  const pinned = [reservation("task", { targetWorkspaceId: "fixed", targetBranchName: "work/task" })];
  assert.deepEqual(consumeSwarmReservation(pinned, create), { ok: false, ledger: pinned, reason: "workspace_mismatch" });
  assert.ok(!consumeSwarmReservation(pinned, { ...create, workspaceId: "fixed", branchName: undefined }).ok);
  assert.ok(consumeSwarmReservation(pinned, { ...create, workspaceId: "fixed" }).ok);

  const bind = {
    agentId: "agent", dispatchId: task.dispatchId, parentAgentId: rootCommanderId, roleId: "backend",
    nowMs: nowMs + 2, generation: currentGeneration, taskAttempt: 2,
    workspaceId: "new-wt", provider: " CODEX ", createNonce: "issued",
    workspaceProvenanceVerified: true, branchName: "work/task",
  };
  for (const tickets of [issued.ledger, [{ ...issued.reservation, targetWorkspaceId: "new-wt" }]]) {
    for (const [patch, reason] of [
      [{ provider: "other" }, "provider-mismatch"], [{ createNonce: "other" }, "nonce-mismatch"],
      [{ createNonce: undefined, labels: { [SWARM_METADATA_KEYS.createNonce]: "issued" } }, "nonce-mismatch"],
      [{ taskAttempt: 1 }, "attempt-mismatch"], [{ workspaceId: "ws" }, "workspace-mismatch"],
      [{ workspaceId: undefined }, "workspace-mismatch"], [{ workspaceId: "" }, "workspace-mismatch"],
      [{ branchName: "wrong" }, "workspace-mismatch"], [{ workspaceProvenanceVerified: false }, "workspace-mismatch"],
    ] as const) {
      const agent = { ...bind, ...patch };
      assert.deepEqual(bindSwarmReservation(tickets, agent), { ok: false, reason, ledger: tickets });
      assert.deepEqual(reconcileSwarmReservations(tickets, {
        liveAgentsById: new Map([[agent.agentId, agent]]), currentGeneration, nowMs: agent.nowMs,
      }), tickets);
    }
    const result = bindSwarmReservation(tickets, bind);
    assert.ok(result.ok);
    assert.deepEqual(reconcileSwarmReservations(tickets, {
      liveAgentsById: new Map([[bind.agentId, bind]]), currentGeneration, nowMs: bind.nowMs,
    }), result.ledger);
  }
});

test("reassigning a task retires pending and bound attempts, preserving unrelated and terminal tickets", () => {
  const ledger = Object.freeze([
    reservation("task", { dispatchId: "pending", taskAttempt: 1 }),
    reservation("task", { dispatchId: "bound", taskAttempt: 1, status: "bound", boundAgentId: "worker" }),
    reservation("task", { dispatchId: "old", status: "expired", releaseReason: "timeout" }),
    reservation("task", { dispatchId: "current", taskAttempt: 2 }), reservation("other"),
  ]);
  const retire = { taskId: "task", reason: "reassigned", taskAttempt: 1, nowMs: nowMs + 1 } as const;
  const retired = retireSwarmReservationsForTask(ledger, retire);
  for (const index of [0, 1]) {
    assert.deepEqual(retired[index], { ...ledger[index], status: "released", releaseReason: "reassigned", updatedAtMs: retire.nowMs });
  }
  assert.deepEqual(retired.slice(2), ledger.slice(2));
  assert.deepEqual(retireSwarmReservationsForTask(retired, { ...retire, nowMs: nowMs + 2 }), retired);
  const replay = bindSwarmReservation(retired, {
    dispatchId: "bound", agentId: "worker", parentAgentId: rootCommanderId, roleId: "backend",
    nowMs: nowMs + 2, generation: currentGeneration,
  });
  assert.deepEqual(replay, { ok: false, ledger: retired, reason: "released" });
  const all = retireSwarmReservationsForTask(retired, { taskId: "task", reason: "completed", nowMs: nowMs + 2 });
  assert.equal(all[3].releaseReason, "completed");
  assert.equal(all[4], ledger[4]);
  const next = request("task", { dispatchId: "replacement", taskAttempt: 3 });
  assert.equal(reserveSwarmSlots(retired, [next], input(), nowMs + 3).existing.length, 0);
  assert.equal(reserveSwarmSlots(all, [next], input(), nowMs + 3).granted.length, 1);
});

test("an unconsumed or late-consumed ticket cannot bind at or beyond the lease boundary", () => {
  const live = {
    dispatchId: "dispatch-late", agentId: "worker", parentAgentId: rootCommanderId, roleId: "backend",
    workspaceId: "ws", generation: currentGeneration,
  };
  const liveAgentsById = new Map([[live.agentId, live]]);
  for (const at of [expiresAtMs, expiresAtMs + 1]) {
    for (const consumedAtMs of [undefined, null, expiresAtMs + 1]) {
      const ledger = [reservation("late", { consumedAtMs })];
      assert.deepEqual(bindSwarmReservation(ledger, { ...live, nowMs: at }), { ok: false, ledger, reason: "expired" });
      const [expired] = reconcileSwarmReservations(ledger, { liveAgentsById, currentGeneration, nowMs: at });
      assert.deepEqual(expired, { ...ledger[0], status: "expired", releaseReason: "timeout", updatedAtMs: at });
    }
  }
});

test("C07: a late directory scan recovers only a matching creation attested before expiry", () => {
  const consumed = consumeSwarmReservation([reservation("lost"), reservation("missing")], {
    dispatchId: "dispatch-lost", nowMs: expiresAtMs - 1, createNonce: "issued", workspaceId: "ws",
  });
  assert.ok(consumed.ok);
  const { ledger } = consumed;
  const live = {
    ...agent("arrived", { status: "initializing", workspaceId: "ws" }),
    labels: { "paseo-team-manager.swarm-dispatch-id": ledger[0].dispatchId },
    metadata: { [SWARM_METADATA_KEYS.createNonce]: "issued" },
  };
  const scan = { currentGeneration, nowMs: expiresAtMs + 1, liveAgentsById: new Map([[live.agentId, live]]) };
  const explicit = bindSwarmReservation(ledger, {
    dispatchId: ledger[0].dispatchId, agentId: live.agentId, parentAgentId: rootCommanderId,
    roleId: "backend", generation: currentGeneration, nowMs: expiresAtMs, workspaceId: "ws", createNonce: "issued",
  });
  assert.ok(explicit.ok);
  assert.equal(reconcileSwarmReservations(ledger, { ...scan, nowMs: expiresAtMs })[0].status, "bound");
  assert.equal(reconcileSwarmReservations(ledger, {
    ...scan, liveAgentsById: new Map([[live.agentId, { ...live, metadata: {} }]]),
  })[0].status, "reserved");
  const reconciled = reconcileSwarmReservations(ledger, scan);
  assert.deepEqual(reconciled[0], { ...ledger[0], status: "bound", boundAgentId: live.agentId, updatedAtMs: scan.nowMs });
  assert.equal(reconciled[1].status, "expired");
  assert.deepEqual(reconcileSwarmReservations(reconciled, scan), reconciled);
  assert.equal(ledger[0].status, "reserved");
  const snapshot = input({ agents: [live], reservations: reconciled, nowMs: scan.nowMs });
  const capacity = computeSwarmAuthoritativeCapacity(snapshot);
  assert.deepEqual([capacity.totalRunning, capacity.totalReserved], [1, 0]);
  const retry = reserveSwarmSlots(reconciled, [request("lost", { dispatchId: "retry" })], snapshot, scan.nowMs);
  assert.deepEqual(retry.existing, [reconciled[0]]);
  assert.equal(retry.granted.length, 0);
});

test("reconciliation expires stale unbound tickets but preserves live bindings through generation and TTL changes", () => {
  const ledger = [
    reservation("old", { generation: 3 }), reservation("live", { status: "bound", boundAgentId: "live", generation: 3 }),
    reservation("absent", { status: "bound", boundAgentId: "absent" }), reservation("freed", { status: "released" }),
    reservation("new"), reservation("mismatch"), reservation("ambiguous"),
  ];
  const liveAgentsById = new Map([
    ["old", { dispatchId: "dispatch-old" }], ["live", { status: "running" }], ["new", { dispatchId: "dispatch-new" }],
    ["wrong", { dispatchId: "dispatch-mismatch", parentAgentId: "other" }],
    ["dupe1", { dispatchId: "dispatch-ambiguous" }], ["dupe2", { dispatchId: "dispatch-ambiguous" }],
  ]);
  const first = reconcileSwarmReservations(ledger, { liveAgentsById, currentGeneration, nowMs });
  assert.deepEqual(first.map(ticket => ticket.status), ["expired", "bound", "bound", "released", "bound", "reserved", "reserved"]);
  const second = reconcileSwarmReservations(first, { liveAgentsById, currentGeneration, nowMs: expiresAtMs });
  assert.deepEqual(second.map(ticket => ticket.status), ["expired", "bound", "expired", "released", "bound", "expired", "expired"]);
  const snapshot = input({ reservations: ledger, agents: [agent("live"), agent("new")] });
  assert.equal(computeSwarmAuthoritativeCapacity({ ...snapshot, reservations: first }).totalReserved, 3);
  assert.equal(computeSwarmAuthoritativeCapacity({ ...snapshot, reservations: second }).totalReserved, 0);
});

test("D01/D02: idle and closed Leads stay protected through running, background and error descendants", () => {
  for (const [status, child] of [
    ["idle", { status: "running" }], ["closed", { background: true }], ["closed", { status: "error" }],
  ] as const) {
    const lead = agent("lead", { status });
    const helper = agent("helper", { parentAgentId: "lead", ...child });
    const protectedAgentIds = computeSwarmProtectedAgentIds(input({ agents: [lead, helper] }));
    assert.deepEqual(protectedAgentIds, new Set(["root", "lead"]));
    for (const mode of ["auto", "manual"] as const) {
      const result = selectSubagentsToArchive({
        agents: [{ agentId: "lead", status, roleId: "backend" }], mode, nowMs, keepWarmPerRole: 0, protectedAgentIds,
      });
      assert.deepEqual(result.skippedProtectedIds, ["lead"]);
      assert.deepEqual(result.archiveCandidates, []);
    }
  }
});

test("D03: dynamic protection covers the create gap, bound workers, reuse and callback targets", () => {
  const agents = ["lead", "reuse", "wake"].map(name => agent(name, { status: "idle" }));
  const snapshot = input({ agents, pendingWakeupAgentIds: new Set(["wake"]) });
  assert.equal(computeSwarmProtectedAgentIds(snapshot).has("lead"), false);
  const reservations = [
    reservation("helper", { parentAgentId: "lead", depth: 2 }),
    reservation("worker", { status: "bound", boundAgentId: "starting" }),
    reservation("queued", { isReuse: true, reuseAgentId: "reuse" }),
    reservation("stale", { parentAgentId: "stale", depth: 2, generation: 3 }),
    reservation("done", { status: "released", boundAgentId: "done" }),
  ];
  const protectedIds = computeSwarmProtectedAgentIds({ ...snapshot, reservations });
  assert.deepEqual(protectedIds, new Set(["root", "lead", "reuse", "wake", "starting"]));
  const expired = computeSwarmProtectedAgentIds({ ...snapshot, reservations, nowMs: expiresAtMs });
  assert.deepEqual(expired, new Set(["root", "wake"]));
});

test("D04/D05: protect intermediate ancestors until leaf cleanup and compose with the current desktop lock", () => {
  const agents = [
    agent("lead", { status: "idle" }), agent("helper", { parentAgentId: "lead", status: "idle" }),
    agent("leaf", { parentAgentId: "helper", status: "closed" }),
  ];
  const before = computeSwarmProtectedAgentIds(input({ agents }));
  assert.deepEqual(before, new Set(["root", "lead", "helper"]));
  const after = computeSwarmProtectedAgentIds(input({ agents: agents.slice(0, 2) }));
  const desktop = new Set(["desktop", "lead"]);
  assert.deepEqual(new Set([...desktop, ...after]), new Set(["root", "lead", "desktop"]));
  assert.equal(computeSwarmProtectedAgentIds(input({ agents: agents.slice(0, 1) })).has("lead"), false);
});

test("consumption reserves capacity through the shared recovery window and no later", () => {
  assert.equal(DEFAULT_SWARM_CONSUMED_RECOVERY_GRACE_MS, 15_000);
  const consumedAtMs = expiresAtMs - 1;
  const ticket = reservation("sdk", { consumedAtMs, createNonce: "issued", consumedWorkspaceId: "ws" });
  const end = consumedAtMs + 15_000;
  assert.equal(getSwarmReservationEffectiveExpiryMs(ticket), end);
  assert.equal(getSwarmReservationEffectiveExpiryMs(ticket, 2), expiresAtMs + 1);
  assert.equal(getSwarmReservationEffectiveExpiryMs({ ...ticket, consumedAtMs: expiresAtMs }), expiresAtMs + 15_000);
  for (const change of [{ consumedAtMs: nowMs }, { consumedAtMs: expiresAtMs + 1 }, { status: "released" as const }]) {
    assert.equal(getSwarmReservationEffectiveExpiryMs({ ...ticket, ...change }), expiresAtMs);
  }
  for (const at of [expiresAtMs, end - 1, end, end + 1]) {
    const batch = input({ nowMs: at, totalCap: 1, reservations: [ticket] });
    const capacity = computeSwarmAuthoritativeCapacity(batch);
    const active = at < end;
    assert.equal(capacity.totalReserved, Number(active));
    assert.equal(capacity.totalAvailableSlots, Number(!active));
    assert.equal(reserveSwarmSlots([ticket], [request("next")], batch, at).granted.length, Number(!active));
    const [result] = reconcileSwarmReservations([ticket], { currentGeneration, liveAgentsById: new Map(), nowMs: at });
    assert.equal(result.status, active ? "reserved" : "expired");
    const bound = bindSwarmReservation([ticket], {
      dispatchId: ticket.dispatchId, agentId: "agent", parentAgentId: rootCommanderId, roleId: "backend",
      generation: currentGeneration, nowMs: at, workspaceId: "ws", createNonce: "issued",
    });
    assert.equal(bound.ok, active);
    if (!bound.ok) assert.equal(bound.reason, "expired");
  }
});

test("one verified SDK creation occupies the same single slot before and after reconciliation at the deadline", () => {
  const ticket = reservation("sdk", {
    consumedAtMs: expiresAtMs - 1, createNonce: "issued", consumedWorkspaceId: "ws", taskAttempt: 2,
  });
  const deadline = getSwarmReservationEffectiveExpiryMs(ticket);
  const live = {
    ...agent("worker"), dispatchId: ticket.dispatchId, createNonce: ticket.createNonce, provider: "codex",
    workspaceId: "ws", roleId: "backend", parentAgentId: rootCommanderId, taskAttempt: 2, generation: currentGeneration,
  };
  for (const at of [deadline - 1, deadline, deadline + 1]) {
    for (const status of ["running", "initializing", "idle"]) {
      const row = { ...live, status };
      const liveAgentsById = new Map([[row.agentId, row]]);
      const before = input({
        nowMs: at, totalCap: 2, agents: [row], reservations: [ticket], liveAgentsById,
        pendingWakeupAgentIds: [row.agentId],
      });
      const reconciled = reconcileSwarmReservations([ticket], { currentGeneration, nowMs: at, liveAgentsById });
      const bound = bindSwarmReservation([ticket], { ...row, nowMs: at, liveAgentsById });
      assert.ok(bound.ok);
      assert.deepEqual(bound.ledger, reconciled);
      assert.equal(reconciled[0].boundAgentId, row.agentId);
      const capacity = computeSwarmAuthoritativeCapacity(before);
      assert.deepEqual(capacity, computeSwarmAuthoritativeCapacity({ ...before, reservations: reconciled }));
      assert.partialDeepStrictEqual(capacity, {
        totalRunning: Number(status !== "idle"), totalReserved: 0, totalPendingWakeup: Number(status === "idle"),
        totalAvailableSlots: 1, byRole: { backend: { available: 1 } },
      });
      assert.equal(reserveSwarmSlots([ticket], [request("next")], before, at).granted.length, 1);
      assert.equal(bindSwarmReservation([ticket], { ...row, agentId: "copy", nowMs: at, liveAgentsById }).ok, false);
    }
  }
  for (const invalid of [{ taskAttempt: 1 }, { createNonce: "other" }, { provider: "other" }, { workspaceId: "other" }]) {
    const liveAgentsById = new Map([[live.agentId, { ...live, ...invalid }]]);
    const batch = input({ agents: [live], nowMs: deadline - 1, totalCap: 2, reservations: [ticket], liveAgentsById });
    assert.equal(computeSwarmAuthoritativeCapacity(batch).totalReserved, 1);
    assert.equal(computeSwarmAuthoritativeCapacity({ ...batch, nowMs: deadline }).totalReserved, 0);
    assert.equal(bindSwarmReservation([ticket], { ...live, nowMs: deadline, liveAgentsById }).ok, false);
    assert.equal(reconcileSwarmReservations([ticket], { currentGeneration, nowMs: deadline, liveAgentsById })[0].status, "expired");
  }
});
