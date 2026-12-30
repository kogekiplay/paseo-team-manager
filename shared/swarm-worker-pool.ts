import { z } from "zod";
import { MemberModelSpecSchema, TeamMemberSchema } from "./settings.ts";
import { collectWorkerSlots } from "./swarm-capacity.ts";
import { DEFAULT_SWARM_IDLE_RETIRE_MS } from "./swarm-mode.ts";
import { isSafeSwarmPublicId, SwarmPlanRequestSchema, SwarmPoolTargetSchema, type SwarmPoolTarget } from "./swarm-plan.ts";
import { matchesSwarmRunScope } from "./swarm-scope.ts";

const id = z.string().min(1).max(256).regex(/^\S+$/).refine(isSafeSwarmPublicId);
const count = z.int().nonnegative();
const scope = { serverId: id, rootCommanderId: id, runId: id, generation: count };
const slot = {
  ...scope, workerId: id, agentId: id.nullable(), parentAgentId: id, roleId: TeamMemberSchema.shape.roleId,
};
const assignment = z.strictObject({ taskId: id, attempt: z.int().positive() });

export const PoolWorkerStateSchema = z.enum([
  "provisioning", "opening", "idle", "assigned", "working", "blocked", "paused", "retiring", "retired", "unknown",
]);
export type PoolWorkerState = z.infer<typeof PoolWorkerStateSchema>;

function validAgent(row: { agentId: string | null; parentAgentId: string; rootCommanderId: string }) {
  return row.agentId !== row.parentAgentId && row.agentId !== row.rootCommanderId;
}

export const PoolWorkerSchema = z.strictObject({
  ...slot,
  provider: MemberModelSpecSchema.shape.provider,
  model: MemberModelSpecSchema.shape.model,
  workspaceId: id,
  state: PoolWorkerStateSchema,
  workerVersion: z.int().positive(),
  assignment: assignment.nullable(),
  createdAtMs: count,
  updatedAtMs: count,
  idleSinceMs: count.nullable(),
}).refine(validAgent, "Invalid worker agent")
  .refine(worker => worker.agentId !== null || (worker.assignment === null &&
    ["provisioning", "retiring", "retired", "unknown"].includes(worker.state)), "Missing worker agent")
  .refine(worker => worker.state === "paused" || worker.state === "unknown" ||
    (worker.assignment !== null) === ["assigned", "working", "blocked"].includes(worker.state), "Invalid worker assignment")
  .refine(worker => worker.createdAtMs <= worker.updatedAtMs && (worker.state === "idle"
    ? worker.idleSinceMs !== null && worker.createdAtMs <= worker.idleSinceMs && worker.idleSinceMs <= worker.updatedAtMs
    : worker.idleSinceMs === null), "Invalid worker timestamps");
export type PoolWorker = z.infer<typeof PoolWorkerSchema>;

// A lease holds a slot even before a host agent exists. Its lifetime is independent of any task attempt.
export const WorkerLeaseSchema = z.strictObject({
  ...slot, leaseId: id, status: z.enum(["active", "released", "expired"]), createdAtMs: count, expiresAtMs: count,
}).refine(validAgent, "Invalid lease agent")
  .refine(lease => lease.createdAtMs < lease.expiresAtMs, "Invalid worker lease lifetime");
export type WorkerLease = z.infer<typeof WorkerLeaseSchema>;

export const SwarmWorkerPoolSchema = z.strictObject({
  ...scope, poolVersion: count,
  desiredByRole: z.record(TeamMemberSchema.shape.roleId.refine(roleId => roleId === roleId.toLowerCase()),
    SwarmPoolTargetSchema.shape.count),
  workers: z.array(PoolWorkerSchema), leases: z.array(WorkerLeaseSchema),
}).refine(pool => {
  if (new Set(pool.workers.map(worker => worker.workerId)).size !== pool.workers.length ||
      new Set(pool.leases.map(lease => lease.leaseId)).size !== pool.leases.length) return false;
  const byWorker = new Map<string, PoolWorker | WorkerLease>();
  const byAgent = new Map<string, string>();
  for (const row of [...pool.workers, ...pool.leases]) {
    if (!matchesSwarmRunScope(pool, row)) return false;
    if ("status" in row && row.status !== "active") continue;
    const prior = byWorker.get(row.workerId);
    if (prior && (prior.parentAgentId !== row.parentAgentId || prior.roleId.toLowerCase() !== row.roleId.toLowerCase() ||
        (prior.agentId && row.agentId && prior.agentId !== row.agentId))) return false;
    if (!prior || row.agentId) byWorker.set(row.workerId, row);
    if (!row.agentId || ("state" in row && row.state === "retired")) continue;
    if (byAgent.has(row.agentId) && byAgent.get(row.agentId) !== row.workerId) return false;
    byAgent.set(row.agentId, row.workerId);
  }
  return true;
}, "Conflicting worker pool identities");
export type SwarmWorkerPool = z.infer<typeof SwarmWorkerPoolSchema>;

const transitions: Record<PoolWorkerState, readonly PoolWorkerState[]> = {
  provisioning: ["opening", "retiring", "unknown"],
  opening: ["idle", "retiring", "unknown"],
  idle: ["assigned", "paused", "retiring", "unknown"],
  assigned: ["working", "blocked", "paused", "idle", "unknown"],
  working: ["blocked", "paused", "idle", "unknown"],
  blocked: ["working", "paused", "idle", "unknown"],
  paused: ["idle", "assigned", "working", "blocked", "retiring", "unknown"],
  retiring: ["retired", "unknown"],
  retired: [],
  unknown: ["opening", "idle", "assigned", "working", "blocked", "paused", "retiring", "retired"],
};

export interface PoolWorkerTransition {
  expectedWorkerVersion: number;
  state: PoolWorkerState;
  nowMs: number;
  agentId?: string;
  assignment?: NonNullable<PoolWorker["assignment"]>;
}

export function transitionPoolWorker(worker: PoolWorker, input: PoolWorkerTransition) {
  if (input.expectedWorkerVersion !== worker.workerVersion) {
    return { ok: false, code: "VERSION_CONFLICT", worker } as const;
  }
  const assigning = worker.state === "idle" && input.state === "assigned";
  if (!transitions[worker.state].includes(input.state) || input.nowMs < worker.updatedAtMs ||
      (input.agentId !== undefined && worker.agentId !== null && input.agentId !== worker.agentId) ||
      (!assigning && input.assignment !== undefined)) {
    return { ok: false, code: "INVALID_TRANSITION", worker } as const;
  }
  // Pausing or losing contact retains the exact attempt. Only returning to idle releases it.
  const nextAssignment = assigning ? input.assignment : worker.assignment;
  const parsed = PoolWorkerSchema.safeParse({
    ...worker, state: input.state, workerVersion: worker.workerVersion + 1, updatedAtMs: input.nowMs,
    agentId: input.agentId ?? worker.agentId,
    assignment: input.state === "idle" ? null : nextAssignment,
    idleSinceMs: input.state === "idle" ? input.nowMs : null,
  });
  if (!parsed.success) return { ok: false, code: "INVALID_TRANSITION", worker } as const;
  return { ok: true, worker: parsed.data } as const;
}

const timing = z.strictObject({
  nowMs: count, idleRetireMs: count.default(DEFAULT_SWARM_IDLE_RETIRE_MS), rotateWorkerIds: z.array(id).optional(),
  releasePendingWorkerIds: z.array(id).readonly().optional(),
});
const resize = timing.extend({ targets: SwarmPlanRequestSchema.shape.pool });

// Legacy worktree recovery could leave an authorization wait in unknown.
// Only a confirmed authorization record can distinguish it from an unresolved host effect.
export function isPendingPoolWorker(worker: PoolWorker, awaitingAuthorization = false) {
  return !worker.assignment && (worker.state === "provisioning" || worker.state === "opening" ||
    (awaitingAuthorization && worker.state === "unknown"));
}

function planResize(pool: SwarmWorkerPool, input: z.output<typeof resize>) {
  const { nowMs, idleRetireMs, rotateWorkerIds, releasePendingWorkerIds, targets } = input;
  const targetedRoles = new Set(targets?.map(target => target.roleId.toLowerCase()));
  const needed = new Map(Object.entries(pool.desiredByRole));
  for (const slot of collectWorkerSlots(pool.workers, pool.leases, nowMs).values()) {
    const role = slot.roleId.toLowerCase();
    needed.set(role, (needed.get(role) ?? 0) - 1);
  }
  const provision: SwarmPoolTarget[] = [];
  for (const [roleId, count] of needed) {
    if (count > 0) provision.push({ roleId, count });
  }

  // Departing workers still hold capacity, but their departure already covers part of any surplus.
  for (const worker of pool.workers) {
    if (worker.state !== "retiring") continue;
    const role = worker.roleId.toLowerCase();
    needed.set(role, (needed.get(role) ?? 0) + 1);
  }
  const pending = new Set(releasePendingWorkerIds);
  const retire: PoolWorker[] = [];
  for (const worker of pool.workers) {
    if (!pending.has(worker.workerId) || !isPendingPoolWorker(worker, true)) continue;
    const role = worker.roleId.toLowerCase();
    const remaining = needed.get(role) ?? 0;
    if (!targetedRoles.has(role) || remaining >= 0) continue;
    retire.push(worker);
    needed.set(role, remaining + 1);
  }
  // A worker that cannot serve the queue can rotate even at the desired count.
  // Count its departure before retiring any additional surplus seats.
  const rotate = new Set(rotateWorkerIds);
  const idle = pool.workers
    .filter(worker => worker.state === "idle" && !worker.assignment && worker.idleSinceMs !== null &&
      (rotate.has(worker.workerId) || targetedRoles.has(worker.roleId.toLowerCase()) ||
        nowMs - worker.idleSinceMs >= idleRetireMs))
    .sort((a, b) => {
      if (rotate.has(a.workerId) !== rotate.has(b.workerId)) return rotate.has(a.workerId) ? -1 : 1;
      if (a.idleSinceMs !== b.idleSinceMs) return a.idleSinceMs! - b.idleSinceMs!;
      return a.workerId < b.workerId ? -1 : a.workerId > b.workerId ? 1 : 0;
    });
  for (const worker of idle) {
    const role = worker.roleId.toLowerCase();
    const remaining = needed.get(role) ?? 0;
    if (remaining >= 0 && !rotate.has(worker.workerId)) continue;
    retire.push(worker);
    needed.set(role, remaining + 1);
  }
  return { provision, retire };
}

export function planIdleWorkerRetirement(pool: SwarmWorkerPool, input: z.input<typeof timing>) {
  return planResize(pool, timing.parse(input)).retire;
}

// Pool CAS governs resizing. Per-worker transitions need only that worker's local version.
export function reconcileSwarmWorkerPool(pool: SwarmWorkerPool, input: z.input<typeof timing> & {
  expectedPoolVersion: number;
  targets?: readonly SwarmPoolTarget[];
}) {
  const { expectedPoolVersion, ...plan } = input;
  if (expectedPoolVersion !== pool.poolVersion) return { ok: false, code: "VERSION_CONFLICT", pool } as const;
  const parsed = resize.safeParse(plan);
  if (!parsed.success) return { ok: false, code: "INVALID_REQUEST", pool } as const;
  const { nowMs, targets } = parsed.data;
  const desiredByRole = { ...pool.desiredByRole };
  let changed = false;
  for (const target of targets ?? []) {
    const roleId = target.roleId.toLowerCase();
    if (desiredByRole[roleId] === target.count) continue;
    desiredByRole[roleId] = target.count;
    changed = true;
  }
  const { provision, retire } = planResize({ ...pool, desiredByRole }, parsed.data);
  const updated = new Map<string, PoolWorker>();
  const retiringWorkerIds: string[] = [];
  const released = new Set<string>();
  for (const worker of retire) {
    let result = transitionPoolWorker(worker, {
      expectedWorkerVersion: worker.workerVersion, state: "retiring", nowMs,
    });
    if (!result.ok) return { ok: false, code: result.code, pool } as const;
    if (isPendingPoolWorker(worker, true)) {
      result = transitionPoolWorker(result.worker, {
        expectedWorkerVersion: result.worker.workerVersion, state: "retired", nowMs,
      });
      if (!result.ok) return { ok: false, code: result.code, pool } as const;
      released.add(worker.workerId);
    } else {
      retiringWorkerIds.push(worker.workerId);
    }
    updated.set(worker.workerId, result.worker);
  }
  let next = pool;
  if (changed || updated.size) {
    if (!Number.isSafeInteger(pool.poolVersion + 1)) return { ok: false, code: "INVALID_REQUEST", pool } as const;
    next = {
      ...pool, desiredByRole, poolVersion: pool.poolVersion + 1,
      workers: pool.workers.map(worker => updated.get(worker.workerId) ?? worker),
      leases: released.size ? pool.leases.map(lease => lease.status === "active" && released.has(lease.workerId)
        ? { ...lease, status: "released" } : lease) : pool.leases,
    };
  }
  return { ok: true, pool: next, provision, retiringWorkerIds, releasedPendingWorkerIds: Array.from(released) } as const;
}
