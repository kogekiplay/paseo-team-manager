import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  canUseSwarmWorkspace, claimSwarmPoolTask, reachedSwarmClaimLimit, updateSwarmClaim, type SwarmAssignmentContext,
} from "../shared/swarm-assignment.ts";
import {
  currentSwarmSubmissions, findSwarmOperation, SwarmDispatchIdentifierSchema, swarmPoolWriteFields,
  swarmPrerequisitesMet, swarmVersionConflict, writeSwarmPool,
  type SwarmActor, type SwarmBoard, type SwarmBoardError, type SwarmClaim, type SwarmOperationReceipt, type SwarmTask,
} from "../shared/swarm-board.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import {
  computeSwarmAuthoritativeCapacity, fitsSwarmCapacity, measureSwarmBusyCapacity,
  type SwarmAuthoritativeCapacity, type SwarmCapacityInput,
} from "../shared/swarm-capacity.ts";
import type { SwarmCommitContext } from "../shared/swarm-events.ts";
import { MAX_SWARM_TASK_PRIORITY, type ResolvedSwarmPoolPolicy } from "../shared/swarm-mode.ts";
import { matchesSwarmSeatCandidate, type SwarmPoolTarget } from "../shared/swarm-plan.ts";
import { matchesSwarmRunScope } from "../shared/swarm-scope.ts";
import { rankSwarmPoolTasks, SWARM_AGING_INTERVAL_MS, type SwarmPoolCandidate } from "../shared/swarm-task-pool.ts";
import {
  isPendingPoolWorker, reconcileSwarmWorkerPool, transitionPoolWorker, type PoolWorker, type SwarmWorkerPool,
} from "../shared/swarm-worker-pool.ts";
import type { WorkspaceClaimCoordinator, WorkspaceClaimLease, WorkspaceClaimRoot } from "./workspace-claim-coordinator.ts";

const STUCK_WAITING_ROTATE_GRACE_MS = 60_000;

export interface SwarmSchedulerRoot extends Pick<WorkspaceClaimRoot, "workspaceId" | "reservations" | "dispatchJobs"> {
  board: SwarmBoard;
  workerPool: SwarmWorkerPool;
  workerEpochs: ReadonlyMap<string, number>;
  /** The pool itself is measured from workerPool, which changes with every grant. */
  capacityInput: Omit<SwarmCapacityInput, "poolWorkers" | "workerLeases">;
  policy: ResolvedSwarmPoolPolicy;
  /** Invalidated by a change in live membership, policy or capability evidence. */
  authorizationVersion: string;
}

export interface SwarmWorkerEvidence {
  actor: SwarmActor;
  workerCandidate?: number;
  /** The host verified retirement eligibility only. This resident cannot take new work. */
  obsoleteModel?: boolean;
  idle: boolean;
  /** An unassigned resident whose only obstacle is a host wait with no active children. */
  blockedWaiting?: boolean;
  reload?: (expected: SwarmSchedulerRoot) => Promise<"rescan" | "failed" | "stale">;
  verifiedTaskIds: ReadonlySet<string>;
  verifiedWorktree?: boolean;
  preferredTaskId?: string;
}

export interface SwarmSchedulerHost extends SwarmSchedulerRoot {
  reloadRetryAtMs?: number;
  /** Recheck missing models after serving the other roles. Returns the next catalog retry deadline. */
  recoverMissingModels?: () => Promise<number>;
  evidence: ReadonlyMap<string, SwarmWorkerEvidence>;
  /** Includes workers still provisioning or opening, which have no live evidence yet. */
  workerCandidates?: ReadonlyMap<string, number>;
  canProvisionSeat?(candidate: Pick<SwarmPoolCandidate, "task" | "slot">): boolean;
  /** All relevant checkouts and aliases, using coordinator physical keys. */
  workspaceIdentities: ReadonlyMap<string, string>;
  taskWorkspaces?: ReadonlyMap<string, string>;
  caseInsensitive?: boolean;
}

export interface SwarmSchedulerPatch {
  board: SwarmBoard;
  workerPool: SwarmWorkerPool;
  context: SwarmCommitContext;
}

const pullInput = z.strictObject({
  actor: swarmPoolWriteFields.actor, operationId: swarmPoolWriteFields.operationId,
  workerId: SwarmDispatchIdentifierSchema, workerEpoch: z.int().positive(),
});
const doneInput = pullInput.extend({
  claimId: SwarmDispatchIdentifierSchema, claimVersion: z.int().positive(),
  evidence: z.string(), progressNote: z.string().optional(),
});
const waitInput = pullInput.extend({ nowMs: swarmPoolWriteFields.nowMs });
export type SwarmClaimNextRequest = z.infer<typeof pullInput>;
export type SwarmDoneNextRequest = z.infer<typeof doneInput>;

const waiting = ["EMPTY", "WAITING_DEPENDENCY", "WAITING_RESOURCE", "WAITING_APPROVAL", "NO_MATCH", "DRAINING"] as const;
type Waiting = typeof waiting[number];
type Failure = SwarmBoardError | { ok: false; code: string; committedOnDisk?: boolean };
type Persist = (patch: SwarmSchedulerPatch) => Promise<{ ok: true } | Failure>;
type TimerHandle = number | { unref?(): void };
type Request = SwarmClaimNextRequest | SwarmDoneNextRequest;

export interface SwarmRotationSeat extends Pick<SwarmBoard, "runId" | "generation" | "revision"> {
  taskId: string;
  slotId?: string;
}

export interface SwarmPoolSchedulerOptions {
  readHost(rootKey: string): Promise<SwarmSchedulerHost | null>;
  coordinator: Pick<WorkspaceClaimCoordinator, "withWorkspaceLocks">;
  /** Supply the latest local projection. Persist the patch and its journal in one Root write. */
  withRootLock<T>(rootKey: string, operation: (root: SwarmSchedulerRoot, persist: Persist) => Promise<T>): Promise<T>;
  /** Synchronous activity check under the Root lock. */
  canRotateWorker?(rootCommanderId: string, agentId: string): boolean;
  onHandoff?(rootKey: string, claim: SwarmClaim): void | Promise<void>;
  onScaleUp?(rootKey: string, targets: readonly SwarmPoolTarget[], replacement?: SwarmRotationSeat): void | Promise<void>;
  onRetireIdle?(rootKey: string, workers: readonly PoolWorker[]): void | Promise<void>;
  onError?(rootKey: string, error: unknown): void;
  now?: () => number;
  debounceMs?: number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeoutFn?(handle: TimerHandle): void;
}

export type SwarmSchedulerResult = Failure | {
  ok: true;
  status: Waiting | "CLAIMED" | "DONE";
  /** For DONE this is the next assignment, if any. The receipt survives its eventual completion. */
  claim: SwarmClaim | null;
  receipt: SwarmOperationReceipt | null;
  replayed: boolean;
};

type Draft = Extract<SwarmSchedulerResult, { ok: true }> & { board: SwarmBoard };
type Transaction = Failure | (Draft & { workerPool: SwarmWorkerPool });
interface WaitingResident {
  worker: PoolWorker;
  epoch: number;
  sinceMs: number;
}

interface RootState {
  dirty: boolean;
  deadline: number;
  pending?: Promise<void>;
  replacement?: SwarmRotationSeat;
  waiting?: Map<string, WaitingResident>;
  reloadAttempts?: Map<string, { epoch: number; idleSinceMs: number | null }>;
}

type ScaleScope = Pick<SwarmSchedulerRoot, "board" | "workerPool" | "authorizationVersion">;
interface ScaleFailure {
  runId: string;
  boardRevision: number;
  poolVersion: number;
  desired: number;
  authorizationVersion: string;
  errorCode: string;
}

function failure(code: string): Failure {
  return { ok: false, code };
}

function occupancy({ capacityInput, workerPool }: SwarmSchedulerRoot): SwarmCapacityInput {
  return { ...capacityInput, poolWorkers: workerPool.workers, workerLeases: workerPool.leases };
}

// A worker which is already running or holds a claim keeps its slot for the next task.
function hasRoom({ capacity, occupied }: ReturnType<typeof measureSwarmBusyCapacity>, worker: PoolWorker) {
  return fitsSwarmCapacity(capacity, worker.roleId, occupied.has(worker.agentId!) ? 0 : 1);
}

function canAssign({ board, policy }: SwarmSchedulerRoot) {
  return board.status === "active" && policy.poolEnabled && checkSwarmBriefPlan(board.brief, board).ok;
}

function workerCandidate(host: SwarmSchedulerHost, worker: PoolWorker) {
  return host.evidence.get(worker.workerId)?.workerCandidate ?? host.workerCandidates?.get(worker.workerId) ?? 1;
}

function waitingReason(board: SwarmBoard, worker: PoolWorker, candidate: number): Waiting {
  let reason: Waiting = "EMPTY";
  for (const task of board.tasks) {
    if (!task.claimMode || task.cancelRequested || task.status === "done" || task.status === "failed") continue;
    const slots = task.slots?.filter(slot => !slot.claimId);
    if (slots ? !slots.length : task.status !== "pending") continue;
    if (reason === "EMPTY") reason = "NO_MATCH";
    if (!(slots ?? [task]).some(seat => seat.roleId === worker.roleId && matchesSwarmSeatCandidate(seat, worker, candidate))) continue;
    if (task.returnedBy === worker.agentId) continue;
    if (task.approvalState !== "approved") {
      if (reason === "NO_MATCH") reason = "WAITING_APPROVAL";
    } else if (!swarmPrerequisitesMet(board, task)) {
      reason = "WAITING_DEPENDENCY";
    } else {
      return "WAITING_RESOURCE";
    }
  }
  return reason;
}

// Use the pool's durable operation namespace for a negative pull as well. The action
// fingerprint identifies the outcome without adding fields to the frozen receipt schema.
function recordWait(board: SwarmBoard, input: SwarmClaimNextRequest, nowMs: number, status: Waiting): Draft | Failure {
  if (board.status === "completed" && !findSwarmOperation(board, input.actor.agentId, input.operationId)) {
    return { ok: true, board, status: "DRAINING", claim: null, receipt: null, replayed: false };
  }
  const result = writeSwarmPool(board, "claim_next." + status, waitInput, { ...input, nowMs },
    () => ({ ok: true, patch: {} }));
  return result.ok ? { ...result, status, claim: null } : result;
}

function sameTarget(before: SwarmTask | undefined, current: SwarmTask) {
  return before?.version === current.version && before.attempt === current.attempt
    && before.ownerAgentId === current.ownerAgentId && before.slots?.length === current.slots?.length
    && !current.slots?.some((slot, index) => {
      const old = before.slots?.[index];
      return old?.slotId !== slot.slotId || old.slotAttempt !== slot.slotAttempt || old.claimId !== slot.claimId;
    });
}

function workerWorkspace(host: SwarmSchedulerHost, worker: PoolWorker) {
  return {
    worker, verifiedWorktree: host.evidence.get(worker.workerId)?.verifiedWorktree, taskWorkspaces: host.taskWorkspaces,
    workspaceIdentity(id: string) {
      const key = host.workspaceIdentities.get(id);
      if (!key) throw new Error("VERIFICATION_REQUIRED");
      return key;
    },
  };
}

// Rotation and provisioning both need the open slot's role, which may differ
// from the task default. Rebuild this ordering from the board at each commit.
export function rankSwarmWorkerSeats(board: SwarmBoard, nowMs: number, replacement?: SwarmRotationSeat) {
  const owners = new Map(board.tasks.map(task => [task.taskId, task.ownerAgentId]));
  const ready = rankSwarmPoolTasks(board, nowMs);
  // A higher-ranked seat can be waiting for a file lock. Keep the seat that
  // actually triggered rotation only while the same board still offers it.
  if (replacement && replacement.runId === board.runId && replacement.generation === board.generation &&
      replacement.revision === board.revision) {
    const index = ready.findIndex(({ task, slot }) =>
      task.taskId === replacement.taskId && slot?.slotId === replacement.slotId);
    if (index > 0) {
      const [selected] = ready.splice(index, 1);
      ready.unshift(selected);
    }
  }
  return ready.map(candidate => ({
    ...candidate,
    roleId: candidate.slot?.roleId ?? candidate.task.roleId,
    parentAgentId: candidate.task.parentTaskId ? owners.get(candidate.task.parentTaskId) : board.rootCommanderId,
  }));
}

interface Rotation {
  worker: PoolWorker;
  candidate?: SwarmPoolCandidate;
  /** It can take no further task, so it leaves even if the pool has no room for a successor. */
  spent?: boolean;
}

// Dispatch marks the worker idle when its welcome is queued. During that
// first turn it can still pull a seat before the next scheduler pass.
export function pendingSwarmWorkers(board: SwarmBoard, workers: readonly PoolWorker[], agents: SwarmCapacityInput["agents"]) {
  const running = new Set(agents.filter(agent => agent.status === "running").map(agent => agent.agentId));
  const participated = new Set(board.tasks.flatMap(task => task.participations?.map(item => item.workerId) ?? []));
  return workers.filter(worker => isPendingPoolWorker(worker) ||
    (worker.state === "idle" && worker.agentId && running.has(worker.agentId) && !participated.has(worker.workerId)));
}

// Assignment already tried every idle worker. A file lock can clear without
// rotation, so only replace a worker when none can serve the seat once unlocked.
function planRotation(
  host: SwarmSchedulerHost, capacity: SwarmAuthoritativeCapacity, idle: PoolWorker[], blockedWaiting: WaitingResident[],
  ready: ReturnType<typeof rankSwarmWorkerSeats>, nowMs: number,
): { rotation?: Rotation; deadline: number } {
  const { board, workerEpochs, policy } = host;
  let deadline = Infinity;
  const capped = new Set<PoolWorker>();
  for (const worker of idle) {
    if (host.evidence.get(worker.workerId)?.obsoleteModel) continue;
    const epoch = workerEpochs.get(worker.workerId);
    if (!epoch || !reachedSwarmClaimLimit(board, worker.workerId, epoch, policy.maxConsecutiveClaims)) continue;
    if (nowMs - worker.idleSinceMs! >= policy.idleRetireMs) return { rotation: { worker, spent: true }, deadline };
    capped.add(worker);
  }
  const pending = pendingSwarmWorkers(board, host.workerPool.workers, host.capacityInput.agents);
  const residents = new Map<string, number>();
  for (const worker of host.workerPool.workers) {
    if (worker.state === "retired" || worker.state === "retiring") continue;
    residents.set(worker.roleId, (residents.get(worker.roleId) ?? 0) + 1);
  }
  for (const candidate of ready) {
    const { task, roleId, parentAgentId } = candidate;
    if (host.canProvisionSeat?.(candidate) === false) continue;
    const sameCandidate = (worker: PoolWorker) =>
      matchesSwarmSeatCandidate(candidate.slot ?? task, worker, workerCandidate(host, worker));
    const samePool = (worker: PoolWorker) => worker.roleId === roleId && worker.parentAgentId === parentAgentId;
    if (pending.some(worker => samePool(worker) && sameCandidate(worker))) continue;
    const desired = host.workerPool.desiredByRole[roleId] ?? 0;
    const full = desired > 0 && (residents.get(roleId) ?? 0) >= desired;
    const obsolete = full ? idle.find(worker => samePool(worker) && host.evidence.get(worker.workerId)?.obsoleteModel) : undefined;
    const verified = idle.filter(worker => samePool(worker) && host.evidence.get(worker.workerId)?.verifiedTaskIds.has(task.taskId));
    if (!obsolete && !verified.length && !blockedWaiting.length) continue;
    const matching = verified.filter(sameCandidate);
    const submissions = currentSwarmSubmissions(task);
    const excludedFromCandidate = (worker: PoolWorker) => task.returnedBy === worker.agentId ||
      task.participations?.some(p => p.status === "revoked" && p.slotId === candidate.slot?.slotId &&
        p.taskAttempt === task.attempt && p.workerId === worker.workerId) ||
      submissions.some(p => p.workerId === worker.workerId);
    try {
      if (matching.some(worker => !excludedFromCandidate(worker) && !capped.has(worker) &&
          canUseSwarmWorkspace(board, candidate, workerWorkspace(host, worker)))) continue;
    } catch {
      // An unresolved checkout may still belong to an eligible worker.
      continue;
    }
    const fits = fitsSwarmCapacity(capacity, roleId, 0);
    if (fits && full) {
      const excess = obsolete ?? verified.find(worker => !sameCandidate(worker));
      if (excess) return { rotation: { worker: excess, candidate, spent: capped.has(excess) }, deadline };
    }
    const replaceable = fits ? matching : matching.filter(worker => capped.has(worker));
    const worker = replaceable.find(excludedFromCandidate) ?? replaceable[0];
    if (worker) return { rotation: { worker, candidate, spent: capped.has(worker) }, deadline };
    if (!blockedWaiting.length || pending.some(worker => worker.roleId === roleId && sameCandidate(worker))) continue;
    for (const { worker: resident, sinceMs } of blockedWaiting) {
      if (!samePool(resident)) continue;
      const proof = host.evidence.get(resident.workerId);
      if (!full && !sameCandidate(resident)) continue;
      if (!proof?.verifiedTaskIds.has(task.taskId) && !(full && proof?.obsoleteModel)) continue;
      const due = sinceMs + STUCK_WAITING_ROTATE_GRACE_MS;
      if (nowMs < due) deadline = Math.min(deadline, due);
      else if (fits) return { rotation: { worker: resident, candidate, spent: false }, deadline };
    }
  }
  return { deadline };
}

function prepare(
  host: SwarmSchedulerHost, root: SwarmSchedulerRoot, input: Request, nowMs: number,
  lease?: WorkspaceClaimLease, target?: SwarmPoolCandidate, busy = measureSwarmBusyCapacity(occupancy(root)),
): Draft | Failure {
  const { actor, workerId, workerEpoch, operationId } = input;
  const { board, workerPool, policy } = root;
  const worker = workerPool.workers.find(w => w.workerId === workerId);
  const before = host.workerPool.workers.find(w => w.workerId === workerId);
  const proof = host.evidence.get(workerId);
  if (!worker || !before || !proof?.actor.bound || !actor.bound || proof.actor.agentId !== actor.agentId
    || proof.actor.roleId !== actor.roleId || worker.agentId !== actor.agentId || worker.roleId !== actor.roleId
    || !matchesSwarmRunScope(board, actor) || !matchesSwarmRunScope(board, proof.actor)
    || !matchesSwarmRunScope(board, workerPool) || !matchesSwarmRunScope(board, worker)
    || !matchesSwarmRunScope(board, host.board) || host.authorizationVersion !== root.authorizationVersion
    || host.workerEpochs.get(workerId) !== workerEpoch || root.workerEpochs.get(workerId) !== workerEpoch) {
    return failure("UNAUTHORIZED");
  }
  const prior = findSwarmOperation(board, actor.agentId, operationId);
  if (!prior && (before.workerVersion !== worker.workerVersion || before.state !== worker.state
    || before.workspaceId !== worker.workspaceId || before.parentAgentId !== worker.parentAgentId)) {
    if (!target && !("claimId" in input) && before.workerVersion !== worker.workerVersion) {
      return swarmVersionConflict("workerVersion", worker.workerVersion, worker.state);
    }
    return failure("VERSION_CONFLICT");
  }
  const physical = host.workspaceIdentities.get(worker.workspaceId);
  const locked = lease?.claimContext(worker.workspaceId);
  const finishOnly = !lease && "claimId" in input;
  if (!finishOnly && (!physical || (locked && locked.workspaceIdentity(worker.workspaceId) !== physical))) {
    return failure("VERIFICATION_REQUIRED");
  }
  const context: SwarmAssignmentContext = {
    ...workerWorkspace(host, worker), workerEpoch, policy, caseInsensitive: host.caseInsensitive,
    ...locked,
    workerCandidate: workerCandidate(host, worker),
    preferredTaskId: proof.preferredTaskId,
    requiresVerification: (task, slot) => !proof.verifiedTaskIds.has(task.taskId)
      || (!!(slot ?? task).candidateModel && host.canProvisionSeat?.({ task, slot }) === false)
      || !sameTarget(target?.task ?? host.board.tasks.find(t => t.taskId === task.taskId), task),
  };
  const command = { actor, nowMs, operationId };
  if ("claimId" in input) {
    const { claimId, claimVersion, evidence, progressNote } = input;
    context.allowHandoff = !!locked?.indexAvailable && canAssign(root) && hasRoom(busy, worker);
    const result = updateSwarmClaim(board, {
      ...command, claimId, claimVersion, status: "done", evidence, progressNote, next: true,
    }, context);
    return result.ok ? { ...result, status: "DONE", claim: result.next } : result;
  }
  if (prior && !prior.claimId) {
    for (const reason of waiting) {
      const replay = recordWait(board, input, nowMs, reason);
      if (replay.ok || replay.code !== "OPERATION_ID_CONFLICT") return replay;
    }
    return failure("OPERATION_ID_CONFLICT");
  }
  if (!prior) {
    if (board.status !== "active" || !policy.poolEnabled) return recordWait(board, input, nowMs, "DRAINING");
    // A sleeping worker may preview a specific seat, never commit it or pull.
    const previewReload = proof.reload && target && !lease;
    if ((!proof.idle && !previewReload) || worker.state !== "idle" || worker.assignment) return failure("WORKER_BUSY");
    if (!checkSwarmBriefPlan(board.brief, board).ok) return recordWait(board, input, nowMs, "WAITING_APPROVAL");
    if (!hasRoom(busy, worker)) {
      // Only a pull has a caller waiting for a durable receipt. A push rescans the pool.
      return target ? failure("VERSION_CONFLICT") : recordWait(board, input, nowMs, "WAITING_RESOURCE");
    }
  }
  const result = claimSwarmPoolTask(board, {
    ...command, ...(target && { taskId: target.task.taskId, taskVersion: target.task.version, slotId: target.slot?.slotId }),
  }, context);
  if (result.ok) return { ...result, status: "CLAIMED" };
  if (target || result.code !== "NO_READY_TASK") return result;
  const candidate = workerCandidate(host, worker);
  const reason = waitingReason(board, worker, candidate);
  if (reason === "WAITING_RESOURCE") {
    const ready = rankSwarmPoolTasks(board, nowMs, worker.roleId).filter(({ task, slot }) =>
      task.returnedBy !== worker.agentId && matchesSwarmSeatCandidate(slot ?? task, worker, candidate));
    // Missing host verification is transient. A durable wait would mask a later grant on retry.
    if (ready.length && ready.every(({ task }) => !proof.verifiedTaskIds.has(task.taskId))) {
      return failure("VERIFICATION_REQUIRED");
    }
  }
  return recordWait(board, input, nowMs, reason);
}

function applyWorkers(root: SwarmSchedulerRoot, draft: Draft, input: Request) {
  const { workerPool, board } = root;
  const released = new Set(draft.receipt?.revokedClaimIds);
  if ("claimId" in input && !draft.receipt?.lateProposal) released.add(input.claimId);
  const workers = [...workerPool.workers];
  // A negative pull also consumes its CAS token. After receipt eviction it must
  // not silently claim work which appeared later.
  if (!("claimId" in input) && !draft.claim) {
    const index = workers.findIndex(worker => worker.workerId === input.workerId);
    const worker = workers[index];
    workers[index] = { ...worker, workerVersion: worker.workerVersion + 1 };
  }
  for (const claim of board.claims ?? []) {
    if (!released.has(claim.claimId)) continue;
    const index = workers.findIndex(w => w.workerId === claim.workerId);
    const worker = workers[index];
    if (!worker || root.workerEpochs.get(worker.workerId) !== claim.workerEpoch
      || worker.agentId !== claim.agentId || worker.assignment?.taskId !== claim.taskId
      || worker.assignment.attempt !== claim.taskAttempt) return;
    const result = transitionPoolWorker(worker, {
      expectedWorkerVersion: worker.workerVersion, state: "idle", nowMs: draft.board.updatedAtMs,
    });
    if (!result.ok) return;
    workers[index] = result.worker;
  }
  const claim = draft.claim;
  if (claim) {
    const index = workers.findIndex(w => w.workerId === claim.workerId);
    const worker = workers[index];
    const result = transitionPoolWorker(worker, {
      expectedWorkerVersion: worker.workerVersion, state: "assigned", nowMs: draft.board.updatedAtMs,
      assignment: { taskId: claim.taskId, attempt: claim.taskAttempt },
    });
    if (!result.ok) return;
    workers[index] = result.worker;
  }
  return { ...workerPool, workers };
}

function commitContext(input: Request, { board, claim }: Draft): SwarmCommitContext {
  // An additional collaborative seat can leave the aggregate status unchanged.
  const task = claim && board.tasks.find(t => t.taskId === claim.taskId);
  return {
    actorAgentId: input.actor.agentId, actorRoleId: input.actor.roleId, operationId: input.operationId,
    action: "claimId" in input ? "update_claim" : "claim_next", atMs: board.updatedAtMs,
    explicitEvents: claim && task ? [{
      kind: "claimed", taskId: claim.taskId, attempt: claim.taskAttempt, taskVersion: task.version,
      ownerAgentId: claim.agentId, toStatus: task.status,
    }] : [],
  };
}

export class SwarmPoolScheduler {
  private readonly options: SwarmPoolSchedulerOptions;
  private readonly now: () => number;
  private readonly roots = new Map<string, RootState>();
  private readonly scaleFailures = new Map<string, Map<string, ScaleFailure>>();
  private timer?: { handle: TimerHandle; deadline: number };
  private disposed = false;

  constructor(options: SwarmPoolSchedulerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  private async transact(rootKey: string, host: SwarmSchedulerHost, input: Request, target?: SwarmPoolCandidate) {
    const { serverId, rootCommanderId } = host.board;
    const workspaceIds = [...host.workspaceIdentities].sort(([a, left], [b, right]) =>
      left === right ? a.localeCompare(b) : left < right ? -1 : 1).map(([id]) => id);
    const publish = (lease?: WorkspaceClaimLease) =>
      this.options.withRootLock<Transaction>(rootKey, async (root, persist) => {
        if (this.disposed) return failure("RUN_DRAINING");
        const draft = prepare(host, root, input, this.now(), lease, target);
        if (!draft.ok) return draft;
        if (draft.replayed || !draft.receipt) return { ...draft, workerPool: root.workerPool };
        if (!lease && (draft.status !== "DONE" || draft.claim)) return failure("CLAIM_INDEX_UNAVAILABLE");
        if (target && !draft.claim) return failure("NO_READY_TASK");
        const workerPool = applyWorkers(root, draft, input);
        if (!workerPool) return failure("INVALID_TRANSITION");
        const { board } = draft;
        const patch = { board, workerPool, context: commitContext(input, draft) };
        const candidate = { ...root, board, workerPool, serverId, rootCommanderId };
        const saved = lease
          ? await lease.commit(candidate, () => persist(patch))
          : await persist(patch);
        return saved.ok ? { ...draft, workerPool } : saved;
      });
    let result = await this.options.coordinator.withWorkspaceLocks<Transaction>(
      { serverId, rootCommanderId, workspaceIds }, publish);
    // Acquisition can fail before a lease exists. A Root-only write can release the
    // old claim without a new grant. Recheck CAS with the original next:true fingerprint.
    if (!result.ok && "claimId" in input && !("committedOnDisk" in result && result.committedOnDisk)
      && ["FILE_CLAIM_CONFLICT", "CLAIM_INDEX_UNAVAILABLE", "INVALID_CLAIM_PATH", "VERIFICATION_REQUIRED",
        "SNAPSHOT_TOO_LARGE"].includes(result.code)) {
      result = await publish();
    }
    if (result.ok && !result.replayed && result.claim && !this.disposed) {
      const claim = result.claim;
      const state = this.roots.get(rootKey);
      state?.reloadAttempts?.delete(claim.workerId);
      state?.waiting?.delete(claim.workerId);
      await this.notify(rootKey, () => this.options.onHandoff?.(rootKey, claim));
    }
    return result;
  }

  async claimNextForWorker(rootKey: string, input: SwarmClaimNextRequest) {
    const parsed = pullInput.safeParse(input);
    return parsed.success ? this.pull(rootKey, parsed.data) : failure("INVALID_TRANSITION");
  }

  async doneAndClaimNext(rootKey: string, input: SwarmDoneNextRequest) {
    const parsed = doneInput.safeParse(input);
    return parsed.success ? this.pull(rootKey, parsed.data) : failure("INVALID_TRANSITION");
  }

  private async pull(rootKey: string, input: Request): Promise<SwarmSchedulerResult> {
    if (this.disposed) return failure("RUN_DRAINING");
    const host = await this.options.readHost(rootKey);
    if (!host || this.disposed) return failure("UNAUTHORIZED");
    const preview = prepare(host, host, input, this.now());
    const result = preview.ok ? await this.transact(rootKey, host, input) : preview;
    // NO_READY_TASK is normally persisted as a waiting receipt by prepare().
    const retry = result.ok ? !result.replayed && (result.status === "WAITING_RESOURCE" || result.status === "NO_MATCH")
      : result.code === "NO_READY_TASK" || result.code === "FILE_CLAIM_CONFLICT";
    if (!("claimId" in input) && retry && rankSwarmPoolTasks(host.board, this.now()).length) this.markDirty(rootKey);
    if (!result.ok) return result;
    const { status, claim, receipt, replayed } = result;
    if (status === "DONE" && !replayed) this.markDirty(rootKey);
    return { ok: true, status, claim, receipt, replayed };
  }

  private async notify(rootKey: string, send: () => void | Promise<void>) {
    try {
      await send();
    } catch (error) {
      // Delivery is downstream of publication. A failed send cannot undo a Root commit.
      this.options.onError?.(rootKey, error);
    }
  }

  private async evaluate(rootKey: string, refresh?: "contention" | "scale"): Promise<number> {
    const host = await this.options.readHost(rootKey);
    const root = this.roots.get(rootKey);
    if (host && root?.reloadAttempts?.size) {
      for (const id of root.reloadAttempts.keys()) {
        const worker = host.workerPool.workers.find(item => item.workerId === id);
        if (host.board.status !== "active" || worker?.state !== "idle") root.reloadAttempts.delete(id);
      }
    }
    if (this.disposed || !root || !host || !canAssign(host)) {
      root?.waiting?.clear();
      return Infinity;
    }
    let busy = measureSwarmBusyCapacity(occupancy(host));
    // A resident can be idle long before it starts waiting. Only consecutive
    // observations of the same worker incarnation share a grace period.
    const observedAtMs = this.now();
    const blockedWaiting = new Map<string, WaitingResident>();
    let idle: PoolWorker[] = [];
    for (const worker of host.workerPool.workers) {
      const proof = host.evidence.get(worker.workerId);
      const epoch = host.workerEpochs.get(worker.workerId);
      if (worker.state !== "idle" || worker.assignment || !proof?.actor.bound || proof.actor.agentId !== worker.agentId ||
          proof.actor.roleId !== worker.roleId || !epoch) continue;
      if (proof.blockedWaiting && worker.idleSinceMs !== null) {
        const prior = root.waiting?.get(worker.workerId);
        const sinceMs = prior?.epoch === epoch && prior.worker.workerVersion === worker.workerVersion &&
          matchesSwarmRunScope(host.board, prior.worker) ? prior.sinceMs : observedAtMs;
        blockedWaiting.set(worker.workerId, { worker, epoch, sinceMs });
      } else if ((proof.idle || proof.reload) && hasRoom(busy, worker)) idle.push(worker);
    }
    root.waiting = blockedWaiting;
    idle.sort((a, b) => Number(host.evidence.get(b.workerId)!.idle) - Number(host.evidence.get(a.workerId)!.idle)
      || a.idleSinceMs! - b.idleSinceMs! || a.workerId.localeCompare(b.workerId));
    let snapshot = host;
    // Only a seat filled by this pass can advance the task version covered by its proof.
    // Changes to other tasks/workers in a concurrent commit still require a new host read.
    const assigned = new Map<string, SwarmTask>();
    const ready = rankSwarmPoolTasks(host.board, this.now());
    const preferredIds = new Set(idle.map(worker => host.evidence.get(worker.workerId)!.preferredTaskId));
    const preferred = ready.filter(({ task }) => preferredIds.has(task.taskId));
    // Try matching worktrees first. Every unfilled seat stays in the ordinary priority pass.
    for (const [index, candidate] of [...preferred, ...ready].entries()) {
      if (this.disposed || !idle.length) break;
      const preferredOnly = index < preferred.length;
      const task = assigned.get(candidate.task.taskId) ?? candidate.task;
      const slot = task.slots?.find(s => s.slotId === candidate.slot?.slotId);
      if (slot?.claimId || (!slot && assigned.has(task.taskId))) continue;
      const target = { ...candidate, task, slot };
      for (const worker of idle) {
        if ((slot?.roleId ?? task.roleId) !== worker.roleId) continue;
        if (!matchesSwarmSeatCandidate(slot ?? task, worker, workerCandidate(host, worker))) continue;
        const proof = host.evidence.get(worker.workerId)!;
        if ((proof.preferredTaskId === task.taskId) !== preferredOnly) continue;
        const workerEpoch = host.workerEpochs.get(worker.workerId);
        if (!workerEpoch || !proof.verifiedTaskIds.has(task.taskId)) continue;
        const input = { actor: proof.actor, workerId: worker.workerId, workerEpoch, operationId: "assign-" + randomUUID() };
        const preview = prepare(host, snapshot, input, this.now(), undefined, target, busy);
        if (!preview.ok && preview.code !== "VERSION_CONFLICT") continue;
        if (preview.ok && proof.reload) {
          // Reload outside all locks. The serialized Root drain takes a fresh
          // directory and seat snapshot before any grant or further reload.
          // Only sleeping workers consume the one-shot wake attempt. An
          // already live session may need new tools after each team toggle.
          const attempt = proof.idle ? undefined : root.reloadAttempts?.get(worker.workerId);
          const outcome = attempt?.epoch === workerEpoch && attempt.idleSinceMs === worker.idleSinceMs
            ? "failed" : await proof.reload(snapshot);
          if (this.disposed) return Infinity;
          if (outcome === "stale") return this.now() + 2_000;
          // Even a successful reload can close again before the scan. Only
          // another assignment (or a new worker epoch) starts a fresh wait.
          if (!proof.idle) {
            root.reloadAttempts ??= new Map();
            root.reloadAttempts.set(worker.workerId, { epoch: workerEpoch, idleSinceMs: worker.idleSinceMs });
          }
          if (outcome === "failed") await this.rotateIdle(rootKey, snapshot, { worker, candidate: target, spent: true });
          else this.markDirty(rootKey);
          return this.now() + (this.options.debounceMs ?? 10);
        }
        const result = preview.ok ? await this.transact(rootKey, host, input, target) : preview;
        if (this.disposed) return Infinity;
        if (!result.ok) {
          if (result.code === "VERSION_CONFLICT" || result.code === "WORKER_BUSY") {
            // Refresh once immediately after a competing pull. Persistent contention
            // yields to the timer instead of spinning inside the Root's drain loop.
            return refresh ? this.now() + (this.options.debounceMs ?? 10) : this.evaluate(rootKey, "contention");
          }
          if (result.code === "FILE_CLAIM_CONFLICT" || result.code === "VERIFICATION_REQUIRED") continue;
          throw new Error(result.code);
        }
        snapshot = { ...snapshot, board: result.board, workerPool: result.workerPool };
        if (slot || preferredOnly) assigned.set(task.taskId, result.board.tasks.find(t => t.taskId === task.taskId)!);
        busy = measureSwarmBusyCapacity(occupancy(snapshot));
        idle = idle.filter(row => row !== worker && hasRoom(busy, row));
        break;
      }
    }
    return this.maintenance(rootKey, snapshot, idle, [...blockedWaiting.values()], refresh === "scale");
  }

  private async rotateIdle(rootKey: string, host: SwarmSchedulerHost, { worker, candidate, spent }: Rotation) {
    const { workerId } = worker;
    const saved = await this.options.withRootLock(rootKey, async (root, persist) => {
      const { board, workerPool } = root;
      const current = workerPool.workers.find(w => w.workerId === workerId);
      if (this.disposed || !matchesSwarmRunScope(board, host.board) || board.revision !== host.board.revision ||
          root.authorizationVersion !== host.authorizationVersion || !current?.agentId || current.state !== "idle" ||
          current.assignment || current.agentId !== worker.agentId || current.workerVersion !== worker.workerVersion ||
          current.workspaceId !== worker.workspaceId || current.parentAgentId !== worker.parentAgentId ||
          root.workerEpochs.get(workerId) !== host.workerEpochs.get(workerId) || !canAssign(root) ||
          (!spent && !fitsSwarmCapacity(computeSwarmAuthoritativeCapacity(occupancy(root)), current.roleId, 0)) ||
          board.claims?.some(c => c.workerId === workerId)) return false;
      if (this.options.canRotateWorker?.(board.rootCommanderId, current.agentId) === false) {
        this.roots.get(rootKey)?.waiting?.delete(workerId);
        return false;
      }
      const nowMs = this.now();
      const plan = reconcileSwarmWorkerPool(workerPool, {
        expectedPoolVersion: host.workerPool.poolVersion, nowMs, idleRetireMs: root.policy.idleRetireMs, rotateWorkerIds: [workerId],
      });
      if (!plan.ok) {
        if (plan.code === "VERSION_CONFLICT") return false;
        throw new Error(plan.code);
      }
      const retiring = plan.pool.workers.find(w => w.workerId === workerId)!;
      const retired = transitionPoolWorker(retiring, {
        expectedWorkerVersion: retiring.workerVersion, state: "retired", nowMs,
      });
      if (!retired.ok) throw new Error(retired.code);
      // Commit just this replacement. The host separately reconciles surplus workers.
      const workers = workerPool.workers.map(w => w === current ? retired.worker : w);
      const result = await persist({
        board, workerPool: { ...workerPool, poolVersion: plan.pool.poolVersion, workers },
        context: { actorAgentId: current.agentId, actorRoleId: current.roleId, action: "retire_worker", atMs: nowMs },
      });
      if (!result.ok && result.code === "VERSION_CONFLICT") return false;
      if (!result.ok) throw new Error(result.code);
      return true;
    });
    if (saved && !this.disposed) {
      const state = this.roots.get(rootKey);
      state?.reloadAttempts?.delete(workerId);
      state?.waiting?.delete(workerId);
      if (state && candidate) {
        const { runId, generation, revision } = host.board;
        state.replacement = { runId, generation, revision, taskId: candidate.task.taskId, slotId: candidate.slot?.slotId };
      }
      await this.notify(rootKey, () => this.options.onRetireIdle?.(rootKey, [worker]));
      this.markDirty(rootKey);
    }
  }

  recordScaleFailure(rootKey: string, root: ScaleScope, roleId: string, errorCode: string) {
    if (this.disposed) return;
    const failures = this.scaleFailures.get(rootKey) ?? new Map<string, ScaleFailure>();
    failures.set(roleId, {
      runId: root.board.runId, boardRevision: root.board.revision, poolVersion: root.workerPool.poolVersion,
      desired: root.workerPool.desiredByRole[roleId] ?? 0, authorizationVersion: root.authorizationVersion, errorCode,
    });
    this.scaleFailures.set(rootKey, failures);
  }

  scaleBlocked(rootKey: string, root: ScaleScope, roleId: string) {
    const failure = this.scaleFailures.get(rootKey)?.get(roleId);
    // Retiring a sibling advances poolVersion without changing the rejected request.
    return !!failure && failure.runId === root.board.runId && failure.boardRevision === root.board.revision &&
      failure.authorizationVersion === root.authorizationVersion && failure.desired === (root.workerPool.desiredByRole[roleId] ?? 0);
  }

  clearScaleFailures(rootKey: string) {
    return this.scaleFailures.delete(rootKey);
  }

  private async maintenance(
    rootKey: string, root: SwarmSchedulerHost, idle: PoolWorker[], blockedWaiting: WaitingResident[], afterScale: boolean,
  ): Promise<number> {
    const nowMs = this.now();
    const { workerPool, policy } = root;
    // Creation keeps counting idle residents. Only assignment looks at who is working.
    const capacity = computeSwarmAuthoritativeCapacity(occupancy(root));
    let deadline = root.reloadRetryAtMs ?? Infinity;
    const ready = rankSwarmWorkerSeats(root.board, nowMs);
    for (const { task, effectivePriority } of ready) {
      if (effectivePriority >= MAX_SWARM_TASK_PRIORITY) continue;
      const age = Math.floor(Math.max(0, nowMs - task.createdAtMs) / SWARM_AGING_INTERVAL_MS);
      deadline = Math.min(deadline, task.createdAtMs + (age + 1) * SWARM_AGING_INTERVAL_MS);
    }
    const plan = reconcileSwarmWorkerPool(workerPool, {
      expectedPoolVersion: workerPool.poolVersion, nowMs, idleRetireMs: policy.idleRetireMs,
    });
    if (!plan.ok) throw new Error(plan.code);
    const targets: SwarmPoolTarget[] = [];
    if (!afterScale && this.options.onScaleUp && capacity.capacityKnown) {
      let available = capacity.totalCap === null ? Infinity : capacity.totalAvailableSlots;
      for (const target of plan.provision) {
        if (this.scaleBlocked(rootKey, root, target.roleId)) continue;
        const count = Math.min(target.count, capacity.byRole[target.roleId]?.available ?? 0, available);
        if (count > 0) targets.push({ roleId: target.roleId, count });
        available -= count;
      }
    }
    if ((this.options.onRetireIdle || this.options.onScaleUp) && (idle.length || blockedWaiting.length)) {
      const canRotate = (worker: PoolWorker) => !this.scaleBlocked(rootKey, root, worker.roleId);
      const { rotation, deadline: rotateAt } = planRotation(root, capacity,
        idle.filter(canRotate), blockedWaiting.filter(({ worker }) => canRotate(worker)), ready, nowMs);
      deadline = Math.min(deadline, rotateAt);
      if (!afterScale && rotation && !targets.some(target => target.roleId === rotation.worker.roleId.toLowerCase())) {
        await this.rotateIdle(rootKey, root, rotation);
        return nowMs + (this.options.debounceMs ?? 10);
      }
    }
    if (targets.length) {
      const state = this.roots.get(rootKey)!;
      const replacement = state.replacement;
      state.replacement = undefined;
      await this.notify(rootKey, () => this.options.onScaleUp?.(rootKey, targets, replacement));
      // A replacement can already be idle. Refresh once without repeating the scale request.
      if (ready.length && !this.disposed) return this.evaluate(rootKey, "scale");
    }
    if (!this.disposed && this.options.onRetireIdle) {
      const retire = workerPool.workers.filter(w => plan.retiringWorkerIds.includes(w.workerId));
      if (retire.length) await this.notify(rootKey, () => this.options.onRetireIdle?.(rootKey, retire));
      for (const worker of workerPool.workers) {
        if (worker.idleSinceMs === null) continue;
        const due = worker.idleSinceMs + policy.idleRetireMs;
        if (due > nowMs) deadline = Math.min(deadline, due);
      }
    }
    if (!this.disposed && root.recoverMissingModels) deadline = Math.min(deadline, await root.recoverMissingModels());
    return deadline;
  }

  markDirty(rootKey: string) {
    if (this.disposed) return;
    const root = this.roots.get(rootKey) ?? { dirty: false, deadline: Infinity };
    this.roots.set(rootKey, root);
    root.dirty = true;
    if (root.pending) return;
    root.deadline = Math.min(root.deadline, this.now() + (this.options.debounceMs ?? 10));
    this.arm();
  }

  schedule(rootKey: string): Promise<void> {
    this.markDirty(rootKey);
    const root = this.roots.get(rootKey);
    return root ? this.start(rootKey, root) : Promise.resolve();
  }

  async flush(rootKey?: string) {
    const pending = [];
    for (const [key, root] of this.roots) {
      if (rootKey !== undefined && key !== rootKey) continue;
      if (root.dirty || root.deadline <= this.now()) pending.push(this.start(key, root));
      else if (root.pending) pending.push(root.pending);
    }
    await Promise.all(pending);
  }

  private start(key: string, root: RootState) {
    if (root.pending) return root.pending;
    root.deadline = Infinity;
    root.dirty = true;
    root.pending = Promise.resolve().then(async () => {
      try {
        while (root.dirty && !this.disposed) {
          root.dirty = false;
          root.deadline = await this.evaluate(key);
        }
      } catch (error) {
        root.deadline = this.now() + 2_000;
        this.options.onError?.(key, error);
      } finally {
        root.pending = undefined;
        // Keep one-shot reloads and observed waits across scans even when no seat is ready.
        if (root.deadline === Infinity && !root.reloadAttempts?.size && !root.waiting?.size) this.roots.delete(key);
        this.arm();
      }
    });
    this.arm();
    return root.pending;
  }

  private arm() {
    let deadline = Infinity;
    for (const root of this.roots.values()) {
      if (!root.pending) deadline = Math.min(deadline, root.deadline);
    }
    if (this.timer?.deadline === deadline) return;
    this.cancel();
    if (deadline === Infinity || this.disposed) return;
    const handle = (this.options.setTimeoutFn ?? setTimeout)(() => {
      if (this.timer?.handle !== handle) return;
      this.timer = undefined;
      const now = this.now();
      for (const [key, root] of this.roots) {
        if (!root.pending && root.deadline <= now) void this.start(key, root);
      }
      this.arm();
    }, Math.max(0, Math.min(deadline - this.now(), 2_147_483_647)));
    this.timer = { handle, deadline };
    if (typeof handle !== "number") handle.unref?.();
  }

  private cancel() {
    if (this.timer) (this.options.clearTimeoutFn ?? clearTimeout)(this.timer.handle);
    this.timer = undefined;
  }

  dispose() {
    this.disposed = true;
    this.cancel();
    this.roots.clear();
    this.scaleFailures.clear();
  }
}
