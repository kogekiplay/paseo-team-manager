import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeSwarmAuthoritativeCapacity, computeSwarmProtectedAgentIds, fitsSwarmCapacity, measureCapacity,
  measureSwarmBusyCapacity, reserveSwarmSlots, SwarmReservationSchema, type SwarmCapacityInput,
} from "../swarm-capacity.ts";
import {
  buildSwarmWorkerMarkers, parseSwarmAgentMarkers, parseSwarmWorkerMarkers,
  SWARM_LABEL_KEYS, SWARM_METADATA_KEYS, SWARM_WORKER_LABEL_KEYS,
} from "../swarm-scope.ts";
import { DEFAULT_SWARM_IDLE_RETIRE_MS } from "../swarm-mode.ts";
import {
  planIdleWorkerRetirement, PoolWorkerSchema, reconcileSwarmWorkerPool, SwarmWorkerPoolSchema,
  transitionPoolWorker, WorkerLeaseSchema, type PoolWorker, type PoolWorkerState, type PoolWorkerTransition, type WorkerLease,
} from "../swarm-worker-pool.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 3 };
const nowMs = 1_000;
const assignment = { taskId: "review", attempt: 2 };

function worker(workerId: string, patch: Partial<PoolWorker> = {}): PoolWorker {
  return PoolWorkerSchema.parse({
    ...scope, workerId, agentId: "agent-" + workerId, parentAgentId: "root", roleId: "backend",
    provider: "codex", model: "model", workspaceId: "ws", state: "idle", workerVersion: 1,
    assignment: null, createdAtMs: 10, updatedAtMs: 100, idleSinceMs: 100, ...patch,
  });
}

function lease(workerId: string, patch: Partial<WorkerLease> = {}): WorkerLease {
  return WorkerLeaseSchema.parse({
    ...scope, workerId, agentId: null, parentAgentId: "root", roleId: "backend",
    leaseId: "lease-" + workerId, status: "active", createdAtMs: 10, expiresAtMs: nowMs + 1, ...patch,
  });
}

function move(current: PoolWorker, state: PoolWorkerState, patch: Pick<PoolWorkerTransition, "agentId" | "assignment"> = {}) {
  const result = transitionPoolWorker(current, {
    expectedWorkerVersion: current.workerVersion, nowMs: current.updatedAtMs + 1, state, ...patch,
  });
  assert.ok(result.ok);
  assert.equal(result.worker.workerVersion, current.workerVersion + 1);
  return result.worker;
}

test("a resident worker retains its attempt through interruption and serves another task after release", () => {
  const initial = worker("a", { state: "provisioning", agentId: null, idleSinceMs: null });
  const opening = move(initial, "opening", { agentId: "agent-a" });
  const available = move(opening, "idle");
  let current = move(available, "assigned", { assignment });
  for (const state of ["working", "blocked", "paused", "unknown", "working"] as const) {
    current = move(current, state);
    assert.deepEqual(current.assignment, assignment);
    assert.equal(current.idleSinceMs, null);
  }
  const released = move(current, "idle");
  assert.equal(released.assignment, null);
  assert.equal(released.idleSinceMs, released.updatedAtMs);
  const next = move(released, "assigned", { assignment: { taskId: "second", attempt: 1 } });
  assert.equal(next.assignment?.taskId, "second");
  assert.equal(next.workerId, initial.workerId);
  assert.equal(next.agentId, opening.agentId);
  assert.equal(initial.agentId, null);
});

test("local CAS rejects stale, out-of-order and illegal worker transitions without replacing the binding", () => {
  const idle = worker("a");
  const assigned = move(idle, "assigned", { assignment });
  const stale = transitionPoolWorker(assigned, { expectedWorkerVersion: 1, nowMs, state: "working" });
  assert.deepEqual(stale, { ok: false, code: "VERSION_CONFLICT", worker: assigned });
  for (const input of [
    { state: "assigned", assignment }, { state: "working", agentId: "other" }, { state: "retiring" },
    { state: "working", nowMs: 1 }, { state: "working", assignment: { ...assignment, attempt: 3 } },
  ] as const) {
    const result = transitionPoolWorker(assigned, { expectedWorkerVersion: assigned.workerVersion, nowMs, ...input });
    assert.deepEqual(result, { ok: false, code: "INVALID_TRANSITION", worker: assigned });
  }
  assert.equal(transitionPoolWorker(idle, { expectedWorkerVersion: 1, nowMs, state: "assigned" }).ok, false);
  const retired = move(move(idle, "retiring"), "retired");
  assert.equal(transitionPoolWorker(retired, { expectedWorkerVersion: 3, nowMs, state: "idle" }).ok, false);
});

test("pool snapshots reject cross-run, duplicate, inconsistent or malformed records", () => {
  const idle = worker("a");
  for (const patch of [
    { agentId: "root" }, { workerId: "bad id" }, { provider: "auto" }, { workerVersion: 0 }, { idleSinceMs: null },
    { idleSinceMs: 101 }, { assignment }, { state: "working", idleSinceMs: null }, { agentId: null },
    { state: "unknown", agentId: null, idleSinceMs: null, assignment },
  ]) assert.equal(PoolWorkerSchema.safeParse({ ...idle, ...patch }).success, false);
  const active = lease("a");
  assert.equal(WorkerLeaseSchema.safeParse({ ...active, expiresAtMs: active.createdAtMs }).success, false);
  const pool = { ...scope, poolVersion: 0, desiredByRole: { backend: 1 }, workers: [idle], leases: [active] };
  assert.deepEqual(SwarmWorkerPoolSchema.parse(pool), pool);
  for (const patch of [
    { workers: [idle, idle] }, { workers: [idle, worker("b", { agentId: idle.agentId })] },
    { workers: [worker("b", { generation: 2 })] }, { leases: [lease("a", { runId: "old" })] },
    { leases: [active, active] }, { leases: [lease("a", { roleId: "qa" })] },
    { leases: [lease("a", { agentId: "other" })] }, { leases: [lease("other", { agentId: idle.agentId })] },
    { desiredByRole: { backend: -1 } }, { desiredByRole: { backend: 129 } },
  ]) assert.equal(SwarmWorkerPoolSchema.safeParse({ ...pool, ...patch }).success, false);
});

test("desired count includes provisioning and unexpired leases exactly once, even without an agent", () => {
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 0, desiredByRole: { qa: 1 },
    workers: [worker("a", { state: "provisioning", agentId: null, idleSinceMs: null })],
    leases: [lease("a"), lease("b"), lease("c", { expiresAtMs: nowMs })],
  });
  const request = { expectedPoolVersion: 0, targets: [{ roleId: "Backend", count: 4 }], nowMs };
  const result = reconcileSwarmWorkerPool(pool, request);
  assert.ok(result.ok);
  assert.deepEqual(result.provision, [{ roleId: "qa", count: 1 }, { roleId: "backend", count: 2 }]);
  assert.deepEqual(result.pool, { ...pool, poolVersion: 1, desiredByRole: { qa: 1, backend: 4 } });
  assert.deepEqual(reconcileSwarmWorkerPool(result.pool, request), {
    ok: false, code: "VERSION_CONFLICT", pool: result.pool,
  });
  for (const targets of [
    [{ roleId: "qa", count: 1.5 }], [{ roleId: "qa", count: 1 }, { roleId: "QA", count: 0 }],
  ]) assert.deepEqual(reconcileSwarmWorkerPool(pool, { ...request, targets }), { ok: false, code: "INVALID_REQUEST", pool });
});

test("periodic idle retirement waits for the deadline and ignores pending releases without a role target", () => {
  const deadline = 100 + DEFAULT_SWARM_IDLE_RETIRE_MS;
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 1, desiredByRole: { backend: 0 }, leases: [lease("pending", { expiresAtMs: deadline + 1 })],
    workers: [worker("a"), worker("pending", { state: "provisioning", agentId: null, idleSinceMs: null })],
  });
  const request = { expectedPoolVersion: 1, releasePendingWorkerIds: ["pending"] as const };
  assert.deepEqual(planIdleWorkerRetirement(pool, { nowMs: deadline - 1 }), []);
  assert.deepEqual(planIdleWorkerRetirement(pool, { nowMs: deadline }), [pool.workers[0]]);
  const early = reconcileSwarmWorkerPool(pool, { ...request, nowMs: deadline - 1 });
  assert.ok(early.ok);
  assert.equal(early.pool, pool);
  const ready = reconcileSwarmWorkerPool(pool, { ...request, nowMs: deadline });
  assert.ok(ready.ok);
  assert.deepEqual(ready.retiringWorkerIds, ["a"]);
  assert.deepEqual(ready.releasedPendingWorkerIds, []);
  assert.equal(ready.pool.workers[1].state, "provisioning");
  assert.equal(ready.pool.leases[0].status, "active");
});

test("explicit scale down drains only the targeted role immediately, oldest first with stable ties", () => {
  const busy = move(worker("busy"), "assigned", { assignment });
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 7, desiredByRole: { backend: 6, qa: 0 }, leases: [],
    workers: [
      worker("0-young", { idleSinceMs: 999, updatedAtMs: 999 }), worker("b"), worker("a"),
      move(worker("paused"), "paused"), move(worker("lost"), "unknown"), busy, worker("qa", { roleId: "QA" }),
    ],
  });
  const plan = { targets: [{ roleId: "Backend", count: 4 }], nowMs };
  const result = reconcileSwarmWorkerPool(pool, { ...plan, expectedPoolVersion: 7 });
  assert.ok(result.ok);
  assert.equal(result.pool.poolVersion, 8);
  assert.deepEqual(result.retiringWorkerIds, ["a", "b"]);
  assert.deepEqual(result.releasedPendingWorkerIds, []);
  assert.deepEqual(result.pool.workers.map(row => row.state),
    ["idle", "retiring", "retiring", "paused", "unknown", "assigned", "idle"]);
  assert.deepEqual(result.pool.workers.map(row => row.workerVersion), [1, 2, 2, 2, 2, 2, 1]);
  assert.equal(pool.workers[1].state, "idle");
  const retry = reconcileSwarmWorkerPool(result.pool, { ...plan, nowMs: 2_000, expectedPoolVersion: 8 });
  assert.ok(retry.ok);
  assert.equal(retry.pool, result.pool);
  assert.deepEqual(retry.retiringWorkerIds, []);
  assert.deepEqual(planIdleWorkerRetirement(result.pool, { nowMs, idleRetireMs: 0 }), [pool.workers[6]]);
});

test("explicit targets release surplus pending workers before idle workers and free all their active leases", () => {
  const pending = { state: "provisioning", idleSinceMs: null } as const;
  const busy = move(worker("busy"), "assigned", { assignment });
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 2, desiredByRole: { backend: 5, qa: 0 },
    workers: [
      worker("idle"), worker("first", pending), worker("second", { ...pending, agentId: null }),
      worker("creating", pending), busy, worker("qa", { ...pending, roleId: "QA" }),
    ],
    leases: [
      lease("first"), lease("first", { leaseId: "retry" }), lease("first", { leaseId: "old", status: "expired" }),
      lease("second"), lease("creating"), lease("qa", { roleId: "qa" }),
    ],
  });
  const request = {
    nowMs, expectedPoolVersion: 2, targets: [{ roleId: "BACKEND", count: 4 }],
    releasePendingWorkerIds: ["first", "first", "second", "idle", "busy", "qa", "missing"] as const,
  };
  const one = reconcileSwarmWorkerPool(pool, request);
  assert.ok(one.ok);
  assert.deepEqual(one.releasedPendingWorkerIds, ["first"]);
  assert.deepEqual(one.retiringWorkerIds, []);
  assert.deepEqual(one.pool.leases.map(l => l.status), ["released", "released", "expired", "active", "active", "active"]);
  assert.deepEqual(one.pool.workers[1], { ...pool.workers[1], state: "retired", workerVersion: 3, updatedAtMs: nowMs });
  assert.equal(one.pool.poolVersion, 3);
  assert.equal(pool.leases[0].status, "active");
  assert.equal(pool.workers[1].state, "provisioning");
  const zero = { ...request, expectedPoolVersion: 3, targets: [{ roleId: "backend", count: 0 }] };
  const result = reconcileSwarmWorkerPool(one.pool, zero);
  assert.ok(result.ok);
  assert.deepEqual(result.releasedPendingWorkerIds, ["second"]);
  assert.deepEqual(result.retiringWorkerIds, ["idle"]);
  assert.deepEqual(result.pool.workers.map(w => w.state),
    ["retiring", "retired", "retired", "provisioning", "assigned", "provisioning"]);
  assert.deepEqual(result.pool.leases.map(l => l.status), ["released", "released", "expired", "released", "active", "active"]);
  assert.deepEqual(SwarmWorkerPoolSchema.parse(result.pool), result.pool);
  const retry = reconcileSwarmWorkerPool(result.pool, { ...zero, expectedPoolVersion: 4 });
  assert.ok(retry.ok);
  assert.deepEqual(retry.releasedPendingWorkerIds, []);
  assert.deepEqual(retry.retiringWorkerIds, []);
  assert.equal(retry.pool, result.pool);
});

test("scale down releases only opening workers confirmed to be awaiting authorization before creation", () => {
  const opening = { state: "opening", idleSinceMs: null, workerVersion: 2 } as const;
  const pending = worker("pending", opening);
  const creating = worker("creating", opening);
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 3, desiredByRole: { backend: 2 }, workers: [pending, creating],
    leases: [lease("pending"), lease("creating")],
  });
  const result = reconcileSwarmWorkerPool(pool, {
    nowMs, expectedPoolVersion: 3, targets: [{ roleId: "backend", count: 0 }], releasePendingWorkerIds: ["pending"],
  });
  assert.ok(result.ok);
  assert.deepEqual(result.releasedPendingWorkerIds, ["pending"]);
  assert.deepEqual(result.retiringWorkerIds, []);
  assert.deepEqual(result.pool.workers, [{ ...pending, state: "retired", workerVersion: 4, updatedAtMs: nowMs }, creating]);
  assert.deepEqual(result.pool.leases.map(row => row.status), ["released", "active"]);
  assert.equal(result.pool.poolVersion, 4);
});

test("repeated explicit targets release late surplus and roll back a failed second transition", () => {
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 0, desiredByRole: { backend: 0 }, leases: [lease("pending")],
    workers: [worker("pending", { state: "provisioning", idleSinceMs: null, workerVersion: Number.MAX_SAFE_INTEGER - 1 })],
  });
  const request = { nowMs, expectedPoolVersion: 0, targets: [{ roleId: "backend", count: 0 }] };
  assert.deepEqual(reconcileSwarmWorkerPool(pool, { ...request, releasePendingWorkerIds: ["bad id"] }),
    { ok: false, code: "INVALID_REQUEST", pool });
  assert.deepEqual(reconcileSwarmWorkerPool(pool, { ...request, releasePendingWorkerIds: ["pending"] }),
    { ok: false, code: "INVALID_TRANSITION", pool });
  assert.equal(pool.workers[0].state, "provisioning");
  assert.equal(pool.leases[0].status, "active");
  const late = reconcileSwarmWorkerPool({ ...pool, workers: [worker("idle")], leases: [] }, request);
  assert.ok(late.ok);
  assert.deepEqual(late.retiringWorkerIds, ["idle"]);
});

test("targeted rotation drains only idle seats, counts toward surplus and refills after retirement", () => {
  const busy = move(worker("busy"), "assigned", { assignment });
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 2, desiredByRole: { backend: 3 }, leases: [],
    workers: [worker("old"), worker("capped", { idleSinceMs: 999, updatedAtMs: 999 }), busy],
  });
  const request = { expectedPoolVersion: 2, nowMs, idleRetireMs: 900, rotateWorkerIds: ["capped", "busy"] };
  const result = reconcileSwarmWorkerPool(pool, request);
  assert.ok(result.ok);
  assert.deepEqual(result.retiringWorkerIds, ["capped"]);
  assert.deepEqual(result.provision, []);
  assert.equal(result.pool.poolVersion, 3);
  assert.deepEqual(result.pool.workers.map(w => w.state), ["idle", "retiring", "assigned"]);
  assert.deepEqual(result.pool.workers[2], busy);
  const workers = result.pool.workers.map(w => w.state === "retiring" ? move(w, "retired") : w);
  const refill = reconcileSwarmWorkerPool({ ...result.pool, workers }, { ...request, expectedPoolVersion: 3, nowMs: nowMs + 1 });
  assert.ok(refill.ok);
  assert.deepEqual(refill.provision, [{ roleId: "backend", count: 1 }]);
  assert.deepEqual(refill.retiringWorkerIds, []);
  const smaller = reconcileSwarmWorkerPool(pool, { ...request, targets: [{ roleId: "backend", count: 2 }] });
  assert.ok(smaller.ok);
  assert.deepEqual(smaller.retiringWorkerIds, ["capped"]);
});

test("failed retirement rolls back the whole resize, including earlier workers and role targets", () => {
  const pool = SwarmWorkerPoolSchema.parse({
    ...scope, poolVersion: 2, desiredByRole: { backend: 2 }, leases: [],
    workers: [worker("a"), worker("b", { workerVersion: Number.MAX_SAFE_INTEGER })],
  });
  const result = reconcileSwarmWorkerPool(pool, {
    expectedPoolVersion: 2, nowMs, idleRetireMs: 0, targets: [{ roleId: "backend", count: 0 }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.pool, pool);
  assert.equal(pool.workers[0].state, "idle");
  assert.equal(pool.desiredByRole.backend, 2);
});

const capacityInput: SwarmCapacityInput = {
  localServerId: scope.serverId, rootCommanderId: scope.rootCommanderId, currentGeneration: scope.generation,
  currentRunId: scope.runId, agents: [], nowMs, totalCap: 8, roleCaps: { backend: 7 }, capacityKnown: true,
};

test("worker slots deduplicate leases, host rows, reuse tickets and wakeups independently of task identity", () => {
  const active = move(worker("a"), "assigned", { assignment });
  const collaborator = move(worker("b"), "assigned", { assignment });
  const idle = worker("idle", { parentAgentId: "lead" });
  const ticket = SwarmReservationSchema.parse({
    ...scope, taskId: "old", dispatchId: "dispatch", roleId: "backend", parentAgentId: "root", depth: 1,
    targetProvider: "codex", workspaceId: "ws", isReuse: true, reuseAgentId: "agent-b",
    status: "reserved", createdAtMs: 1, updatedAtMs: 1, expiresAtMs: nowMs + 1,
  });
  const input: SwarmCapacityInput = {
    ...capacityInput, poolWorkers: [active, collaborator, idle],
    workerLeases: [lease("a"), lease("b"), lease("c"), lease("c", { leaseId: "retry" })],
    agents: [
      { ...active, agentId: "agent-a", status: "running" }, { ...idle, agentId: "agent-idle", status: "idle" },
      { ...idle, agentId: "free", status: "idle" },
    ],
    reservations: [ticket], pendingWakeupAgentIds: ["agent-a", "agent-b", "agent-idle"],
  };
  const { capacity, helpersByLead, standby } = measureCapacity(input);
  assert.deepEqual(capacity, {
    totalCap: 8, totalRunning: 1, totalReserved: 3, totalStandby: 1, totalPendingWakeup: 0,
    capacityKnown: true, totalAvailableSlots: 4, overSubscribedBy: 0,
    byRole: { backend: { roleId: "backend", effectiveCap: 7, running: 1, reserved: 3, available: 3 } },
  });
  assert.equal(helpersByLead.get("lead"), 1);
  assert.deepEqual([...standby.keys()], ["free"]);
  assert.deepEqual(computeSwarmAuthoritativeCapacity({ ...input, poolWorkers: [move(active, "idle"), collaborator, idle] }), capacity);
  const batch = reserveSwarmSlots([], [{ ...ticket, taskId: "other", reuseAgentId: "agent-idle" }], input, nowMs);
  assert.equal(batch.rejected[0].reason, "reuse-target-unavailable");
});

test("only members at work count toward the limit on claims and wakes", () => {
  const poolWorkers = [
    worker("idle"), worker("pulling"), worker("waking", { parentAgentId: "lead" }), move(worker("leaving"), "retiring"),
    move(worker("claimed"), "assigned", { assignment }), move(worker("stopped"), "paused"),
    move(move(worker("held"), "assigned", { assignment }), "paused"), move(worker("lost"), "unknown"),
    worker("opening", { state: "opening", idleSinceMs: null }), move(move(worker("gone"), "retiring"), "retired"),
  ];
  const input: SwarmCapacityInput = {
    ...capacityInput, poolWorkers, workerLeases: [...poolWorkers.map(row => lease(row.workerId)), lease("new", { agentId: "agent-new" })],
    agents: [
      { ...worker("pulling"), agentId: "agent-pulling", status: "running" },
      { agentId: "direct", rootCommanderId: "root", parentAgentId: "root", roleId: "backend", status: "running" },
      { agentId: "standby", rootCommanderId: "root", parentAgentId: "root", roleId: "backend", status: "idle" },
    ],
    pendingWakeupAgentIds: ["agent-waking", "agent-claimed"],
  };
  const { capacity, helpersByLead, occupied } = measureSwarmBusyCapacity(input);
  assert.deepEqual([...occupied].sort(), [
    "agent-claimed", "agent-held", "agent-lost", "agent-new", "agent-opening", "agent-pulling", "agent-waking", "direct",
  ]);
  assert.deepEqual([capacity.totalRunning, capacity.totalReserved, capacity.totalPendingWakeup], [2, 6, 0]);
  assert.deepEqual([capacity.byRole.backend.running, capacity.byRole.backend.reserved], [2, 6]);
  assert.equal(helpersByLead.get("lead"), 1);
  // Creation still sees a slot behind every resident that has not retired.
  const allocated = computeSwarmAuthoritativeCapacity(input);
  assert.deepEqual([allocated.totalRunning, allocated.totalReserved], [2, 9]);

  const fits = (totalCap: number | null, role: number, extra: number, capacityKnown = true) => fitsSwarmCapacity(
    measureSwarmBusyCapacity({ ...input, totalCap, roleCaps: { backend: role }, capacityKnown }).capacity, "Backend", extra);
  assert.deepEqual([fits(8, 9, 0), fits(8, 9, 1), fits(9, 8, 1), fits(9, 9, 1), fits(null, 9, 1)], [true, false, false, true, true]);
  assert.deepEqual([fits(9, 9, 1, false), fitsSwarmCapacity(capacity, "qa", 0)], [false, false]);
});

test("capacity and cleanup use the same run, lease deadline and host identity filters", () => {
  const input: SwarmCapacityInput = {
    ...capacityInput, poolWorkers: [
      worker("old", { runId: "other" }), worker("remote", { serverId: "remote" }),
      move(move(worker("done"), "retiring"), "retired"), move(worker("lost"), "unknown"),
      worker("new", { state: "provisioning", idleSinceMs: null, agentId: null }),
    ],
    workerLeases: [
      lease("other", { rootCommanderId: "other" }), lease("stale", { generation: 2 }),
      lease("released", { status: "released" }), lease("expired", { expiresAtMs: nowMs }),
      lease("future", { createdAtMs: nowMs + 1, expiresAtMs: nowMs + 2 }),
      lease("done"), lease("new", { agentId: "new-host" }), lease("helper", { parentAgentId: "lead", agentId: "helper" }),
    ],
    agents: [{ agentId: "new-host", rootCommanderId: "root", parentAgentId: "root", status: "initializing" }],
  };
  const capacity = computeSwarmAuthoritativeCapacity(input);
  assert.deepEqual([capacity.totalRunning, capacity.totalReserved, capacity.totalAvailableSlots], [1, 2, 5]);
  assert.deepEqual(computeSwarmProtectedAgentIds(input), new Set(["root", "agent-lost", "new-host", "lead", "helper"]));
});

test("worker markers round-trip independently of legacy ticket markers and reject ambiguous identity", () => {
  const binding = {
    rootCommanderId: "root", runId: "run", generation: 3, workerId: "a", depth: 1, createNonce: "issued",
  } as const;
  const { labels, metadata } = buildSwarmWorkerMarkers(binding);
  assert.deepEqual(parseSwarmWorkerMarkers(labels, metadata), binding);
  assert.deepEqual(parseSwarmWorkerMarkers(labels), { ...binding, createNonce: null });
  assert.deepEqual(parseSwarmAgentMarkers(labels, metadata), {
    runId: "run", taskId: null, dispatchId: null, declaredDepth: 1, leadFlag: false, createNonce: "issued",
  });
  const keys = SWARM_WORKER_LABEL_KEYS;
  assert.deepEqual(parseSwarmWorkerMarkers(null, { ...metadata, [keys.generation]: 3, [keys.depth]: 1 }), binding);
  const legacy = { [SWARM_LABEL_KEYS.taskId]: "task", [SWARM_LABEL_KEYS.dispatchId]: "dispatch" };
  assert.equal(parseSwarmWorkerMarkers(legacy), null);
  assert.equal(parseSwarmAgentMarkers(legacy).taskId, "task");
  const invalidMarkers: Record<string, string>[] = [
    legacy, { [keys.generation]: "03" }, { [keys.depth]: "0" }, { [keys.workerId]: "invalid id" },
    { ['"' + keys.workerId + '"']: "other" }, { [SWARM_METADATA_KEYS.createNonce]: "issued" },
  ];
  for (const patch of invalidMarkers) assert.equal(parseSwarmWorkerMarkers({ ...labels, ...patch }), null);
  assert.equal(parseSwarmWorkerMarkers(labels, { ...metadata, [keys.workerId]: "other" }), null);
  assert.throws(() => buildSwarmWorkerMarkers({ ...binding, workerId: " " }), TypeError);
});
