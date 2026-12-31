import { z } from "zod";
import { TeamMemberSchema } from "./settings.ts";
import { DEFAULT_LEAD_MAX_HELPERS, isCommanderSwarmPoolChild, SwarmMaxDepthSchema } from "./swarm-mode.ts";
import type { SwarmDispatchJob } from "./swarm-runtime-state.ts";
import { parseSwarmAgentMarkers } from "./swarm-scope.ts";
import type { PoolWorker, WorkerLease } from "./swarm-worker-pool.ts";

export const DEFAULT_SWARM_RESERVATION_TTL_MS = 90_000;
export const DEFAULT_SWARM_MANUAL_RESERVATION_TTL_MS = 300_000;
export const DEFAULT_SWARM_WORKTREE_RESERVATION_TTL_MS = 300_000;
export const DEFAULT_SWARM_CONSUMED_RECOVERY_GRACE_MS = 15_000;

export function getSwarmReservationEffectiveExpiryMs(
  ticket: Pick<SwarmReservation, "status" | "consumedAtMs" | "expiresAtMs">,
  graceMs = DEFAULT_SWARM_CONSUMED_RECOVERY_GRACE_MS,
): number {
  const { consumedAtMs, expiresAtMs } = ticket;
  return ticket.status === "reserved" && consumedAtMs != null && consumedAtMs <= expiresAtMs
    ? Math.max(expiresAtMs, consumedAtMs + graceMs) : expiresAtMs;
}

// Keep the Unicode flag at runtime and preserve Zod's native regex issue order in error.message.
const swarmIdPattern = /^[^\s\p{Cc}]+$/u;
export function refineSwarmId(value: string, ctx: z.RefinementCtx<string>) {
  if (!swarmIdPattern.test(value)) {
    ctx.addIssue({ origin: "string", code: "invalid_format", format: "regex", pattern: swarmIdPattern.toString(), input: value });
  }
}

const id = z.string().trim().min(1);
const count = z.number().int().nonnegative();
const nonce = z.string().min(1).max(256).superRefine(refineSwarmId);
const releaseReason = z.enum(["timeout", "ended", "reassigned", "completed", "cancelled", "manual"]);
export type SwarmReservationReleaseReason = z.infer<typeof releaseReason>;
export const SwarmReservationStatusSchema = z.enum(["reserved", "bound", "released", "expired"]);
export type SwarmReservationStatus = z.infer<typeof SwarmReservationStatusSchema>;
export const SwarmDeliveryOwnerSchema = z.enum(["doorbell", "native", "legacy_unknown"]);
export type SwarmDeliveryOwner = z.infer<typeof SwarmDeliveryOwnerSchema>;

const requestSchema = z.object({
  dispatchId: id,
  runId: id,
  taskId: id,
  rootCommanderId: id,
  parentAgentId: id,
  roleId: TeamMemberSchema.shape.roleId,
  targetProvider: id,
  workspaceId: id,
  targetWorkspaceId: id.nullish(),
  deliveryOwner: SwarmDeliveryOwnerSchema.optional(),
  autoDispatch: z.boolean().optional(),
  openedWithSwarmTools: z.boolean().optional(),
  ticketDigest: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
  targetBranchName: id.nullish(),
  taskAttempt: z.int().positive().optional(),
  returnedBy: id.max(256).superRefine(refineSwarmId).optional(),
  isReuse: z.boolean(),
  reuseAgentId: id.optional(),
  depth: SwarmMaxDepthSchema,
  generation: count,
});
export type SwarmReservationRequest = Omit<z.infer<typeof requestSchema>, "depth"> & { depth: number };

export const SwarmReservationTicketSchema = requestSchema.extend({
  status: SwarmReservationStatusSchema,
  boundAgentId: id.optional(),
  consumedAtMs: count.nullish(),
  createNonce: nonce.nullish(),
  consumedWorkspaceId: id.nullish(),
  releaseReason: releaseReason.nullish(),
  createdAtMs: count,
  expiresAtMs: count,
  updatedAtMs: count,
}).refine(ticket => ticket.isReuse === (ticket.reuseAgentId !== undefined), "Invalid reuse target")
  .refine(ticket => !ticket.returnedBy || (ticket.returnedBy !== ticket.boundAgentId
    && ticket.returnedBy !== ticket.reuseAgentId), "Returned owner excluded")
  .refine(ticket => ticket.status !== "bound" || !!ticket.boundAgentId, "Missing bound agent")
  .refine(ticket => ticket.status !== "reserved" || !ticket.boundAgentId, "Reservation already bound")
  .refine(ticket => !ticket.isReuse || !ticket.boundAgentId || ticket.boundAgentId === ticket.reuseAgentId,
    "Bound agent differs from reuse target")
  .refine(ticket => ticket.createdAtMs < ticket.expiresAtMs && ticket.createdAtMs <= ticket.updatedAtMs,
    "Invalid reservation timestamps");
export const SwarmReservationSchema = SwarmReservationTicketSchema;
export type SwarmReservation = z.infer<typeof SwarmReservationSchema>;
export type SwarmReservationLedger = readonly SwarmReservation[];

export const SwarmRoleCapacitySnapshotSchema = z.object({
  roleId: TeamMemberSchema.shape.roleId,
  effectiveCap: count,
  running: count,
  reserved: count,
  available: count,
});
export type SwarmRoleCapacitySnapshot = z.infer<typeof SwarmRoleCapacitySnapshotSchema>;

export const SwarmAuthoritativeCapacitySchema = z.object({
  totalCap: count.nullable(),
  totalRunning: count,
  totalStandby: count,
  totalReserved: count,
  totalPendingWakeup: count,
  totalAvailableSlots: count,
  capacityKnown: z.boolean(),
  overSubscribedBy: count,
  byRole: z.record(z.string(), SwarmRoleCapacitySnapshotSchema),
});
export type SwarmAuthoritativeCapacity = z.infer<typeof SwarmAuthoritativeCapacitySchema>;

// The scope resolver verifies ancestry and assigns each row to its own Root.
export interface SwarmCapacityAgent {
  agentId: string;
  rootCommanderId: string;
  parentAgentId: string | null;
  serverId?: string | null;
  parentServerId?: string | null;
  workspaceId?: string | null;
  roleId?: string | null;
  provider?: string | null;
  status: string;
  sessionKind?: string | null;
  isCommander?: boolean;
  background?: boolean;
  archived?: boolean;
  archivedAt?: string | null;
}

export interface SwarmProtectionInput {
  rootCommanderId: string;
  localServerId?: string;
  currentGeneration: number;
  nowMs: number;
  agents: readonly SwarmCapacityAgent[];
  reservations?: SwarmReservationLedger;
  currentRunId?: string;
  poolWorkers?: readonly PoolWorker[];
  workerLeases?: readonly WorkerLease[];
  // Supplied by the Root identity and workspace verifier, independently of pool occupancy.
  liveAgentsById?: ReadonlyMap<string, SwarmLiveAgent>;
  // Confirmed queued work or callbacks for this Root, never inferred from idle alone.
  pendingWakeupAgentIds?: ReadonlySet<string> | readonly string[];
}

export function holdsSwarmDispatchSlot(job: Pick<SwarmDispatchJob, "phase">) {
  return ["provisioning", "creating", "bound", "outcome_unknown"].includes(job.phase);
}

export interface SwarmCapacityInput extends SwarmProtectionInput {
  dispatchJobs?: readonly SwarmDispatchJob[];
  capacityKnown: boolean;
  totalCap: number | null;
  roleCaps: Readonly<Record<string, number>>;
}

function scopedAgents(input: SwarmProtectionInput) {
  const agents = new Map<string, SwarmCapacityAgent>();
  for (const agent of input.agents) {
    if (agent.rootCommanderId !== input.rootCommanderId || agent.agentId === input.rootCommanderId) continue;
    if (agent.serverId != null && agent.serverId !== input.localServerId) continue;
    if (agent.parentServerId != null && agent.parentServerId !== input.localServerId) continue;
    if (agent.archived || agent.archivedAt || agent.isCommander || agent.sessionKind === "nested-commander"
      || agent.sessionKind === "root-commander") {
      agents.delete(agent.agentId);
    } else {
      agents.set(agent.agentId, agent);
    }
  }
  return agents;
}

function activeReservations(input: SwarmProtectionInput, agents: ReadonlyMap<string, SwarmCapacityAgent>) {
  const evidence = indexSwarmBindingEvidence(input.liveAgentsById);
  const active: SwarmReservation[] = [];
  for (const ticket of input.reservations ?? []) {
    if (ticket.rootCommanderId !== input.rootCommanderId) continue;
    if (ticket.status === "bound") {
      if (input.nowMs < ticket.expiresAtMs || (ticket.boundAgentId && agents.has(ticket.boundAgentId))) active.push(ticket);
      continue;
    }
    if (ticket.status !== "reserved" || ticket.generation !== input.currentGeneration) continue;
    const { expired, observedAgentId } = resolveSwarmReservationDeadline(ticket, input.nowMs, evidence);
    if (expired) continue;
    // Project an observed SDK creation exactly like its reconciled binding, without mutating the ledger.
    active.push(observedAgentId ? { ...ticket, status: "bound", boundAgentId: observedAgentId } : ticket);
  }
  return active;
}

function memberRole(agent: SwarmCapacityAgent) {
  return !agent.sessionKind || agent.sessionKind === "team-member" ? agent.roleId : null;
}

// Worker IDs span task attempts. An active lease can supply the preallocated host ID before opening.
export function collectWorkerSlots(
  workers: readonly PoolWorker[], leases: readonly WorkerLease[], nowMs: number,
) {
  const slots = new Map<string, Pick<PoolWorker, "workerId" | "agentId" | "parentAgentId" | "roleId">>();
  for (const lease of leases) {
    if (lease.status !== "active" || nowMs < lease.createdAtMs || nowMs >= lease.expiresAtMs) continue;
    if (lease.agentId || !slots.has(lease.workerId)) slots.set(lease.workerId, lease);
  }
  for (const worker of workers) {
    if (worker.state === "retired") {
      slots.delete(worker.workerId);
      continue;
    }
    const { workerId, parentAgentId, roleId } = worker;
    const agentId = worker.agentId ?? slots.get(workerId)?.agentId ?? null;
    slots.set(workerId, { workerId, parentAgentId, roleId, agentId });
  }
  return slots;
}

function scopedWorkerSlots(input: SwarmProtectionInput) {
  if (!input.poolWorkers?.length && !input.workerLeases?.length) return [];
  function inScope(row: PoolWorker | WorkerLease) {
    return row.serverId === input.localServerId && row.rootCommanderId === input.rootCommanderId &&
      row.generation === input.currentGeneration && (input.currentRunId === undefined || row.runId === input.currentRunId) &&
      row.agentId !== input.rootCommanderId;
  }
  return collectWorkerSlots(
    input.poolWorkers?.filter(inScope) ?? [], input.workerLeases?.filter(inScope) ?? [], input.nowMs,
  ).values();
}

export function measureCapacity(input: SwarmCapacityInput) {
  const { rootCommanderId } = input;
  const parsedCap = SwarmAuthoritativeCapacitySchema.shape.totalCap.safeParse(input.totalCap);
  const totalCap = parsedCap.success ? parsedCap.data : null;
  const capacityKnown = input.capacityKnown && parsedCap.success;
  const agents = scopedAgents(input);
  const active = activeReservations(input, agents);
  const roles = new Map<string, SwarmRoleCapacitySnapshot>();
  for (const [key, cap] of Object.entries(input.roleCaps)) {
    const effectiveCap = count.safeParse(cap).success ? cap : 0;
    const roleId = key.toLowerCase();
    roles.set(roleId, { roleId, effectiveCap, running: 0, reserved: 0, available: 0 });
  }

  const helpersByLead = new Map<string, number>();
  function occupy(parentAgentId: string | null, roleId: string | null | undefined, kind: "running" | "reserved") {
    if (parentAgentId && parentAgentId !== rootCommanderId) {
      helpersByLead.set(parentAgentId, (helpersByLead.get(parentAgentId) ?? 0) + 1);
    }
    const role = roleId && roles.get(roleId.toLowerCase());
    if (role) role[kind]++;
  }

  const occupied = new Set<string>();
  const standby = new Map<string, SwarmCapacityAgent>();
  for (const agent of agents.values()) {
    if (!isCommanderSwarmPoolChild(agent)) continue;
    if (agent.status === "idle") standby.set(agent.agentId, agent);
    if (agent.status !== "running" && agent.status !== "initializing") continue;
    occupied.add(agent.agentId);
    occupy(agent.parentAgentId, memberRole(agent), "running");
  }
  const totalRunning = occupied.size;

  // R takes precedence over P, then W. A binding bridges the gap until the host row appears.
  let totalReserved = 0;
  // A resident idle agent is already allocated to the pool and cannot be reused by a legacy ticket.
  for (const slot of scopedWorkerSlots(input)) {
    if (slot.agentId) {
      if (occupied.has(slot.agentId)) continue;
      standby.delete(slot.agentId);
      occupied.add(slot.agentId);
    }
    totalReserved++;
    occupy(slot.parentAgentId, slot.roleId, "reserved");
  }
  // Authorization leases expire independently from unresolved host effects.
  // Count each dispatch once, including when the host already shows an idle row.
  const heldDispatches = new Set<string>();
  for (const job of input.dispatchJobs ?? []) {
    if (!holdsSwarmDispatchSlot(job) || job.rootCommanderId !== rootCommanderId ||
        job.generation !== input.currentGeneration || job.serverId !== input.localServerId ||
        job.preallocatedAgentId === rootCommanderId) continue;
    heldDispatches.add(job.dispatchId);
    if (occupied.has(job.preallocatedAgentId)) continue;
    standby.delete(job.preallocatedAgentId);
    occupied.add(job.preallocatedAgentId);
    totalReserved++;
    occupy(job.parentAgentId, job.roleId, "reserved");
  }
  for (const ticket of active) {
    if (heldDispatches.has(ticket.dispatchId)) continue;
    if (ticket.boundAgentId === rootCommanderId || ticket.reuseAgentId === rootCommanderId) continue;
    if (ticket.boundAgentId && agents.has(ticket.boundAgentId)) {
      standby.delete(ticket.boundAgentId);
      continue;
    }
    const target = ticket.boundAgentId ?? ticket.reuseAgentId;
    if (target && occupied.has(target)) continue;
    if (target) {
      occupied.add(target);
      standby.delete(target);
    }
    totalReserved++;
    occupy(ticket.parentAgentId, ticket.roleId, "reserved");
  }

  let totalPendingWakeup = 0;
  for (const agentId of input.pendingWakeupAgentIds ?? []) {
    if (occupied.has(agentId) || agentId === rootCommanderId) continue;
    const agent = agents.get(agentId);
    if (agent && (agent.status !== "idle" || !isCommanderSwarmPoolChild(agent))) continue;
    standby.delete(agentId);
    occupied.add(agentId);
    totalPendingWakeup++;
    // A confirmed wakeup also holds its role and, for a Helper, its Lead's budget.
    if (agent) occupy(agent.parentAgentId, memberRole(agent), "reserved");
  }

  const totalAvailableSlots = capacityKnown && totalCap !== null
    ? Math.max(0, totalCap - totalRunning - totalReserved - totalPendingWakeup) : 0;
  for (const role of roles.values()) {
    const remaining = role.effectiveCap - role.running - role.reserved;
    role.available = capacityKnown ? Math.max(0, totalCap === null ? remaining : Math.min(remaining, totalAvailableSlots)) : 0;
  }
  const capacity: SwarmAuthoritativeCapacity = {
    totalCap, totalRunning, totalStandby: standby.size, totalReserved, totalPendingWakeup,
    totalAvailableSlots, capacityKnown,
    overSubscribedBy: capacityKnown && totalCap !== null ? Math.max(0, totalRunning - totalCap) : 0,
    byRole: Object.fromEntries(roles),
  };
  return { capacity, agents, active, occupied, standby, helpersByLead, roles };
}

export function computeSwarmAuthoritativeCapacity(input: SwarmCapacityInput): SwarmAuthoritativeCapacity {
  return measureCapacity(input).capacity;
}

// Creation counts every resident, idle or not. Claims and wakes count only the members at
// work, so a limit below the pool size still means that many at a time.
export function measureSwarmBusyCapacity(input: SwarmCapacityInput) {
  const pending = new Set(input.pendingWakeupAgentIds);
  // Mask the lease as well, or it would hold the slot on behalf of its idle worker.
  const idle = new Set(input.poolWorkers?.filter(worker => !worker.assignment &&
    ["idle", "paused", "retiring"].includes(worker.state) && !(worker.agentId && pending.has(worker.agentId)))
    .map(worker => worker.workerId));
  return measureCapacity({
    ...input,
    poolWorkers: input.poolWorkers?.filter(worker => !idle.has(worker.workerId)),
    workerLeases: input.workerLeases?.filter(lease => !idle.has(lease.workerId)),
  });
}

export function fitsSwarmCapacity(capacity: SwarmAuthoritativeCapacity, roleId: string, extra: number) {
  const role = capacity.byRole[roleId.toLowerCase()];
  const total = capacity.totalRunning + capacity.totalReserved + capacity.totalPendingWakeup;
  return capacity.capacityKnown && (capacity.totalCap === null || total + extra <= capacity.totalCap)
    && !!role && role.effectiveCap > 0 && role.running + role.reserved + extra <= role.effectiveCap;
}

export type SwarmReservationRejection =
  | "total-cap-exhausted" | "role-cap-exhausted" | "lead-helper-cap-exhausted"
  | "capacity-unknown" | "generation-mismatch" | "depth-exceeded"
  | "invalid-request" | "dispatch-id-conflict" | "reuse-target-unavailable";

export interface SwarmReservationBatch {
  ledger: SwarmReservationLedger;
  granted: SwarmReservation[];
  existing: SwarmReservation[];
  rejected: { request: SwarmReservationRequest; reason: SwarmReservationRejection }[];
}

// Serialize at the Root and pass the returned ledger into the next transaction.
export function reserveSwarmSlots(
  ledger: SwarmReservationLedger,
  requests: readonly SwarmReservationRequest[],
  capacityInput: Omit<SwarmCapacityInput, "reservations" | "nowMs">,
  nowMs: number,
  { ttlMs, worktreeTtlMs, maxHelpersPerLead = DEFAULT_LEAD_MAX_HELPERS }: {
    ttlMs?: number;
    worktreeTtlMs?: number;
    maxHelpersPerLead?: number;
  } = {},
): SwarmReservationBatch {
  const baseTtlMs = ttlMs ?? DEFAULT_SWARM_RESERVATION_TTL_MS;
  const effectiveWorktreeTtlMs = worktreeTtlMs ?? ttlMs ?? DEFAULT_SWARM_WORKTREE_RESERVATION_TTL_MS;
  const { capacity, agents, active, standby, helpersByLead, roles } = measureCapacity({
    ...capacityInput, reservations: ledger, nowMs,
  });
  const dispatchIds = new Set(ledger.map(ticket => ticket.dispatchId));
  const granted: SwarmReservation[] = [];
  const existing: SwarmReservation[] = [];
  const rejected: SwarmReservationBatch["rejected"] = [];
  const { rootCommanderId, currentGeneration } = capacityInput;
  let remaining = capacity.totalCap === null ? Infinity : capacity.totalAvailableSlots;

  for (const request of requests) {
    const reject = (reason: SwarmReservationRejection) => rejected.push({ request, reason });
    if (!capacity.capacityKnown) {
      reject("capacity-unknown");
      continue;
    }
    if (request.generation !== currentGeneration) {
      reject("generation-mismatch");
      continue;
    }
    if (request.depth !== 1 && request.depth !== 2) {
      reject("depth-exceeded");
      continue;
    }
    const ticketTtlMs = request.targetBranchName ? effectiveWorktreeTtlMs : baseTtlMs;
    const parsed = SwarmReservationSchema.safeParse({
      ...request, status: "reserved", createdAtMs: nowMs, updatedAtMs: nowMs, expiresAtMs: nowMs + ticketTtlMs,
    });
    if (!parsed.success || parsed.data.rootCommanderId !== rootCommanderId || parsed.data.consumedAtMs != null ||
        parsed.data.createNonce != null || parsed.data.consumedWorkspaceId != null || parsed.data.releaseReason != null) {
      reject("invalid-request");
      continue;
    }
    const ticket = parsed.data;
    const { parentAgentId, depth, reuseAgentId } = ticket;
    const parent = agents.get(parentAgentId);
    const directLead = parent?.parentAgentId === rootCommanderId && isCommanderSwarmPoolChild(parent);
    if (depth === 1 ? parentAgentId !== rootCommanderId : !directLead) {
      reject("depth-exceeded");
      continue;
    }
    const prior = active.find(item => item.runId === ticket.runId && item.taskId === ticket.taskId);
    if (prior) {
      if ((ticket.taskAttempt ?? 1) !== (prior.taskAttempt ?? 1)) reject("invalid-request");
      else existing.push(prior);
      continue;
    }
    if (dispatchIds.has(ticket.dispatchId)) {
      reject("dispatch-id-conflict");
      continue;
    }
    const role = roles.get(ticket.roleId.toLowerCase());
    const helpers = helpersByLead.get(parentAgentId) ?? 0;
    const target = reuseAgentId && standby.get(reuseAgentId);
    if (remaining <= 0) {
      reject("total-cap-exhausted");
    } else if (!role || role.available <= 0) {
      reject("role-cap-exhausted");
    } else if (depth === 2 && (!Number.isSafeInteger(maxHelpersPerLead) || helpers >= maxHelpersPerLead)) {
      reject("lead-helper-cap-exhausted");
    } else if (reuseAgentId && (!target || !memberRole(target) || bindingMismatch(ticket, target))) {
      reject("reuse-target-unavailable");
    } else {
      granted.push(ticket);
      active.push(ticket);
      dispatchIds.add(ticket.dispatchId);
      remaining--;
      role.available--;
      if (depth === 2) helpersByLead.set(parentAgentId, helpers + 1);
      if (reuseAgentId) standby.delete(reuseAgentId);
    }
  }
  return { ledger: [...ledger, ...granted], granted, existing, rejected };
}

export type SwarmBindingError =
  | "not-found" | "already-bound" | "expired" | "released" | "generation-mismatch"
  | "parent-mismatch" | "role-mismatch" | "agent-mismatch" | "attempt-mismatch"
  | "provider-mismatch" | "workspace-mismatch" | "nonce-mismatch";

export type SwarmConsumptionError =
  | "not_found" | "expired" | "already_consumed" | "provider_mismatch" | "workspace_mismatch";

type SwarmReservationSuccess = { ok: true; ledger: SwarmReservationLedger; reservation: SwarmReservation };
export type SwarmReservationUpdate<Reason extends string = SwarmBindingError> =
  | SwarmReservationSuccess
  | { ok: false; ledger: SwarmReservationLedger; reason: Reason };

function replaceReservation(ledger: SwarmReservationLedger, reservation: SwarmReservation): SwarmReservationSuccess {
  return {
    ok: true, reservation,
    ledger: ledger.map(ticket => ticket.dispatchId === reservation.dispatchId ? reservation : ticket),
  };
}

interface SwarmCreationTarget {
  provider?: string | null;
  workspaceId?: string | null;
  branchName?: string | null;
  workspaceProvenanceVerified?: boolean;
}

type BindingTicket = Pick<SwarmReservation, "createdAtMs" | "expiresAtMs" | "dispatchId"> & Partial<SwarmReservation>;

function inLease(ticket: BindingTicket, atMs: number): boolean {
  return Number.isSafeInteger(atMs) && atMs >= ticket.createdAtMs && atMs < ticket.expiresAtMs;
}

function matchesProvider(ticket: Pick<BindingTicket, "targetProvider">, provider: string | null | undefined): boolean {
  return provider == null || provider.trim().toLowerCase() === ticket.targetProvider?.trim().toLowerCase();
}

function matchesWorkspace(ticket: BindingTicket, target: SwarmCreationTarget): boolean {
  const { workspaceId, branchName, workspaceProvenanceVerified } = target;
  // Only legacy inherited reservations can omit workspace data during binding.
  if (workspaceId === undefined) return !ticket.consumedWorkspaceId && !ticket.targetWorkspaceId && !ticket.targetBranchName;
  if (!workspaceId || workspaceId !== workspaceId.trim()) return false;
  if (ticket.consumedWorkspaceId && workspaceId !== ticket.consumedWorkspaceId) return false;
  if (ticket.targetWorkspaceId && workspaceId !== ticket.targetWorkspaceId) return false;
  if (workspaceId === ticket.workspaceId) return !ticket.targetBranchName;
  return workspaceProvenanceVerified === true && !!ticket.targetBranchName && branchName === ticket.targetBranchName;
}

// Called with the server-issued nonce under the Root lock, before the host creates the agent.
export function consumeSwarmReservation(ledger: SwarmReservationLedger, input: SwarmCreationTarget & {
  dispatchId: string;
  createNonce: string;
  workspaceId: string | null;
  nowMs: number;
}): SwarmReservationUpdate<SwarmConsumptionError> {
  const ticket = ledger.find(item => item.dispatchId === input.dispatchId);
  const fail = (reason: SwarmConsumptionError): SwarmReservationUpdate<SwarmConsumptionError> =>
    ({ ok: false, ledger, reason });
  if (!ticket || ticket.isReuse || ticket.status === "released") return fail("not_found");
  if (ticket.status === "expired" || !inLease(ticket, input.nowMs)) return fail("expired");
  if (ticket.status !== "reserved" || ticket.consumedAtMs != null || ticket.createNonce != null) {
    return fail("already_consumed");
  }
  if (!matchesProvider(ticket, input.provider)) return fail("provider_mismatch");
  if (!input.workspaceId || !matchesWorkspace(ticket, input)) return fail("workspace_mismatch");
  if (!nonce.safeParse(input.createNonce).success) return fail("not_found");
  return replaceReservation(ledger, {
    ...ticket, consumedAtMs: input.nowMs, createNonce: input.createNonce,
    consumedWorkspaceId: input.workspaceId, updatedAtMs: input.nowMs,
  });
}

// The caller supplies one verified, local Root directory. dispatchId may already be decoded.
export interface SwarmLiveAgent extends SwarmCreationTarget {
  dispatchId?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  createNonce?: string | null;
  taskAttempt?: number;
  parentAgentId?: string | null;
  roleId?: string | null;
  rootCommanderId?: string;
  status?: string;
}

function bindingMismatch(ticket: BindingTicket, agent: SwarmLiveAgent): SwarmBindingError | null {
  if (ticket.rootCommanderId != null && agent.rootCommanderId !== undefined && agent.rootCommanderId !== ticket.rootCommanderId) return "agent-mismatch";
  if (ticket.parentAgentId != null && agent.parentAgentId !== undefined && agent.parentAgentId !== ticket.parentAgentId) return "parent-mismatch";
  if (ticket.roleId != null && agent.roleId !== undefined && agent.roleId?.toLowerCase() !== ticket.roleId.toLowerCase()) return "role-mismatch";
  if (agent.taskAttempt != null && agent.taskAttempt !== (ticket.taskAttempt ?? 1)) return "attempt-mismatch";
  if (ticket.targetProvider != null && !matchesProvider(ticket, agent.provider)) return "provider-mismatch";
  if (ticket.workspaceId != null && !matchesWorkspace(ticket, agent)) return "workspace-mismatch";
  if (ticket.createNonce != null) {
    const actual = agent.createNonce ?? parseSwarmAgentMarkers(null, agent.metadata).createNonce;
    if (actual !== ticket.createNonce) return "nonce-mismatch";
  }
  return null;
}

export function bindSwarmReservation(ledger: SwarmReservationLedger, input: SwarmLiveAgent & {
  dispatchId: string;
  agentId: string;
  parentAgentId: string;
  roleId: string;
  generation: number;
  nowMs: number;
  liveAgentsById?: ReadonlyMap<string, SwarmLiveAgent>;
}): SwarmReservationUpdate {
  const ticket = ledger.find(item => item.dispatchId === input.dispatchId);
  const fail = (reason: SwarmBindingError): SwarmReservationUpdate => ({ ok: false, ledger, reason });
  if (!ticket) return fail("not-found");
  if (ticket.status === "released") return fail("released");
  const evidence = indexSwarmBindingEvidence(input.liveAgentsById);
  const { expired, observedAgentId } = resolveSwarmReservationDeadline(ticket, input.nowMs, evidence);
  if (ticket.status === "expired" || !Number.isSafeInteger(input.nowMs) || input.nowMs < ticket.createdAtMs || expired ||
      (ticket.consumedAtMs != null && (!ticket.createNonce || ticket.consumedAtMs > input.nowMs ||
        ticket.consumedAtMs < ticket.createdAtMs || ticket.consumedAtMs > ticket.expiresAtMs))) return fail("expired");
  if (observedAgentId && observedAgentId !== input.agentId) return fail("agent-mismatch");
  if (ticket.generation !== input.generation) return fail("generation-mismatch");
  const mismatch = bindingMismatch(ticket, input);
  if (mismatch) return fail(mismatch);
  if (!input.agentId.trim() || ticket.returnedBy === input.agentId
    || (ticket.isReuse && ticket.reuseAgentId !== input.agentId)) return fail("agent-mismatch");
  if (ticket.status === "bound") {
    if (ticket.boundAgentId !== input.agentId) return fail("already-bound");
    return { ok: true, ledger, reservation: ticket };
  }
  return replaceReservation(ledger, {
    ...ticket, status: "bound", boundAgentId: input.agentId, updatedAtMs: input.nowMs,
  });
}

function retire(ticket: SwarmReservation, reason: SwarmReservationReleaseReason, nowMs: number): SwarmReservation {
  return { ...ticket, status: reason === "timeout" ? "expired" : "released", releaseReason: reason, updatedAtMs: nowMs };
}

export function retireSwarmReservationsForTask(ledger: SwarmReservationLedger, input: {
  taskId: string;
  taskAttempt?: number;
  runId?: string;
  rootCommanderId?: string;
  generation?: number;
  nowMs: number;
  reason: SwarmReservationReleaseReason;
}): SwarmReservationLedger {
  return ledger.map(ticket => {
    if (ticket.taskId !== input.taskId || (ticket.status !== "reserved" && ticket.status !== "bound")) return ticket;
    if ((input.runId !== undefined && ticket.runId !== input.runId)
      || (input.rootCommanderId !== undefined && ticket.rootCommanderId !== input.rootCommanderId)
      || (input.generation !== undefined && ticket.generation !== input.generation)) return ticket;
    if (input.taskAttempt != null && (ticket.taskAttempt ?? 1) !== input.taskAttempt) return ticket;
    return retire(ticket, input.reason, input.nowMs);
  });
}

export function releaseSwarmReservation(ledger: SwarmReservationLedger, input: {
  dispatchId: string;
  reason: string;
  nowMs: number;
}): SwarmReservationUpdate {
  const ticket = ledger.find(item => item.dispatchId === input.dispatchId);
  if (!ticket) return { ok: false, ledger, reason: "not-found" };
  if (ticket.status === "expired") return { ok: false, ledger, reason: "expired" };
  if (ticket.status === "released") return { ok: true, ledger, reservation: ticket };
  const reason = releaseReason.safeParse(input.reason === "done" ? "completed" : input.reason);
  return replaceReservation(ledger, retire(ticket, reason.success ? reason.data : "manual", input.nowMs));
}

// Resolve a unique live row for each dispatch. Duplicate labels alone cannot prove a binding.
export function indexSwarmBindingEvidence(liveAgentsById: ReadonlyMap<string, SwarmLiveAgent> = new Map()) {
  const byDispatch = new Map<string, string | null>();
  for (const [agentId, agent] of liveAgentsById) {
    if (!agentId.trim() || agent.status === "closed" || agent.status === "archived" || agent.status === "missing") continue;
    const dispatchId = agent.dispatchId ?? parseSwarmAgentMarkers(agent.labels, agent.metadata).dispatchId;
    if (dispatchId) byDispatch.set(dispatchId, byDispatch.has(dispatchId) ? null : agentId);
  }
  return (ticket: BindingTicket, nowMs: number) => {
    const agentId = byDispatch.get(ticket.dispatchId);
    const agent = agentId && liveAgentsById.get(agentId);
    if (!agent || !agentId || ticket.returnedBy === agentId || (ticket.isReuse && ticket.reuseAgentId !== agentId)) return;
    // A live session attests to an already completed creation. A fresh open
    // without that observation must still meet the effective deadline.
    const consumed = ticket.consumedAtMs;
    if (consumed != null) {
      if (!ticket.createNonce || consumed < ticket.createdAtMs || consumed > ticket.expiresAtMs || consumed > nowMs) return;
    } else if (!inLease(ticket, nowMs)) return;
    if (!bindingMismatch(ticket, agent)) return agentId;
  };
}

// The lease is exclusive. Only a unique live creation attested by an in-lease
// SDK nonce can be recovered at or after the effective deadline.
export function resolveSwarmReservationDeadline(
  ticket: BindingTicket & { status: SwarmReservationStatus }, nowMs: number,
  evidence?: ReturnType<typeof indexSwarmBindingEvidence>,
) {
  const expiry = getSwarmReservationEffectiveExpiryMs(ticket);
  const observedAgentId = ticket.status === "reserved" && ticket.consumedAtMs != null
    ? evidence?.(ticket, nowMs) : undefined;
  return { expiry, observedAgentId, expired: nowMs >= expiry && !observedAgentId };
}

export function reconcileSwarmReservations(ledger: SwarmReservationLedger, {
  liveAgentsById, currentGeneration, nowMs,
}: {
  liveAgentsById: ReadonlyMap<string, SwarmLiveAgent>;
  currentGeneration: number;
  nowMs: number;
}): SwarmReservationLedger {
  const evidence = indexSwarmBindingEvidence(liveAgentsById);
  return ledger.map(ticket => {
    if (ticket.status === "expired" || ticket.status === "released") return ticket;
    if (ticket.status === "bound" && ticket.boundAgentId && liveAgentsById.has(ticket.boundAgentId)) return ticket;
    if (ticket.status === "reserved" && ticket.generation !== currentGeneration) {
      return { ...ticket, status: "expired", releaseReason: "cancelled", updatedAtMs: nowMs };
    }
    const { observedAgentId, expired } = resolveSwarmReservationDeadline(ticket, nowMs, evidence);
    if (expired) return retire(ticket, "timeout", nowMs);
    if (ticket.status === "reserved") {
      const agentId = ticket.consumedAtMs == null ? evidence(ticket, nowMs) : observedAgentId;
      if (agentId) return { ...ticket, status: "bound", boundAgentId: agentId, updatedAtMs: nowMs };
    }
    return ticket;
  });
}

export function computeSwarmProtectedAgentIds(input: SwarmProtectionInput): Set<string> {
  const agents = scopedAgents(input);
  const protectedIds = new Set<string>();
  function protect(agentId: string | null | undefined) {
    while (agentId && !protectedIds.has(agentId)) {
      protectedIds.add(agentId);
      agentId = agents.get(agentId)?.parentAgentId;
    }
  }
  // Background, closed and error descendants still block cascading ancestor cleanup.
  for (const agent of agents.values()) protect(agent.parentAgentId);
  for (const ticket of activeReservations(input, agents)) {
    protect(ticket.parentAgentId);
    protect(ticket.boundAgentId);
    protect(ticket.reuseAgentId);
  }
  for (const slot of scopedWorkerSlots(input)) {
    protect(slot.agentId);
    protect(slot.parentAgentId);
  }
  for (const agentId of input.pendingWakeupAgentIds ?? []) protect(agentId);
  return protectedIds;
}
