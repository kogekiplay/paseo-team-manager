import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, resolve } from "node:path";
import type { PluginHookRequests } from "@getpaseo/plugin/server";
import { z } from "zod";
import { normalizeLabelKey } from "../shared/policy.ts";
import { LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, PLUGIN_ID } from "../shared/settings.ts";
import { SwarmDispatchIdentifierSchema as id, type SwarmBoard } from "../shared/swarm-board.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import { collectWorkerSlots } from "../shared/swarm-capacity.ts";
import { SWARM_POOL_PROTOCOL_VERSION } from "../shared/swarm-mode.ts";
import { formatSwarmAgentTitle, isSafeSwarmPublicText, sanitizeSwarmReadableMessage } from "../shared/swarm-plan.ts";
import {
  buildSwarmWorkerMarkers, matchesSwarmRunScope, parseSwarmWorkerMarkers, SWARM_LABEL_KEYS,
  type SwarmRunScope, type SwarmScopeAgentRecord,
} from "../shared/swarm-scope.ts";
import {
  isPendingPoolWorker, PoolWorkerSchema, SwarmWorkerPoolSchema, transitionPoolWorker, WorkerLeaseSchema,
  type PoolWorker, type SwarmWorkerPool, type WorkerLease,
} from "../shared/swarm-worker-pool.ts";
import { consistentSwarmMarkers, readSwarmTicket, type SwarmCreateRequest } from "./hooks.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import type { SwarmDispatchContext, SwarmDispatchGenerations } from "./swarm-dispatch.ts";
import {
  currentSwarmWorkerDispatch, digest, DispatchFailure, probeSwarmDispatch, probeSwarmWorkspace, stableId, swarmCreationRefusal,
  swarmSendRefused, SWARM_LAUNCH_DIGEST_KEY, withSwarmReceiptProbe,
  type SwarmDispatchLeases, type SwarmSpawnedAgent,
} from "./swarm-dispatch-recovery.ts";
import {
  computeSwarmLaunchConfigDigest, evaluateSwarmLaunchPolicy, SWARM_LAUNCH_POLICY_VERSION,
  verifySpawnedAgentAgainstPolicy, type SwarmLaunchApproval,
} from "./swarm-launch-policy.ts";
import type { SwarmCrossProviderOptions } from "./swarm-mode-ceiling.ts";
import { boundedRead } from "./swarm-scope.ts";
import type { SwarmRootRuntimeState, SwarmStore } from "./swarm-store.ts";
import { substituteRebootDevice } from "./swarm-workspace.ts";

const epochKey = PLUGIN_ID + ".swarm-worker-epoch";
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const welcome = '先用 team_swarm_board(action:"read") 核实工人绑定、边界与依赖，就绪再领取匹配的任务；跨模块对接优先发黑板 contract 或 mention(@toTaskId/@toRoleId) 直连对端，下游复核/缺口可用 post_tasks。未授权则停止。';
type WorkerIdentity = SwarmRunScope & { workerId: string; workerEpoch: number };

export function formatSwarmWorkerTitle(
  root: SwarmRootRuntimeState, { workerId, roleId }: Pick<PoolWorker, "workerId" | "roleId">, assignedTitle?: string,
) {
  const role = roleId.toLowerCase();
  const seats = (root.workerPool?.workers ?? []).filter(worker =>
    worker.state !== "retired" && worker.roleId.toLowerCase() === role);
  const seatIndex = Math.max(1, seats.findIndex(worker => worker.workerId === workerId) + 1);
  // A newly created worker has no binding yet. Its actual claim supersedes this preview.
  let title = assignedTitle;
  if (title === undefined) {
    const pending = root.board.tasks.filter(task =>
      task.roleId.toLowerCase() === role && task.status === "pending" && !task.dropped);
    title = (pending[seatIndex - 1] ?? pending[0])?.title;
  }
  const readable = sanitizeSwarmReadableMessage(title ?? "", 48).trim();
  if (readable && readable !== "[REDACTED]") {
    // Removing a repeated role prefix can expose a host path at the start of the title.
    const candidate = formatSwarmAgentTitle(roleId, readable, seatIndex);
    if (isSafeSwarmPublicText(candidate) && !/~[\\/]/.test(candidate)) return candidate;
  }
  return formatSwarmAgentTitle(roleId, "蜂群工人", seatIndex);
}

export function swarmWorkerDispatchIdentity(input: WorkerIdentity) {
  const { serverId, rootCommanderId, runId, generation, workerId, workerEpoch } = input;
  const key = "ptm:swarm:worker:v1:" + digest(JSON.stringify([
    serverId, rootCommanderId, runId, generation, workerId, workerEpoch,
  ]));
  return {
    agentIdempotencyKey: key, workspaceIdempotencyKey: key + ":workspace",
    preallocatedAgentId: stableId(key + ":agent"), initialMessageId: stableId(key + ":initial"),
  };
}

// Private durable receipts. Neither the lease nor the host identity is tied to a task attempt.
export const SwarmWorkerDispatchJobSchema = z.strictObject({
  serverId: id, rootCommanderId: id, runId: id, generation: z.int().nonnegative(),
  workerId: id, workerEpoch: z.int().positive(), workerVersion: z.int().positive(), leaseId: id,
  parentAgentId: id, roleId: id, provider: id, model: id, presetId: id,
  callerWorkspaceId: id, targetWorkspaceId: id.nullable(), branchName: id.nullable(), baseBranch: id.optional(),
  completedWorkspaceId: id.optional(),
  agentIdempotencyKey: id, workspaceIdempotencyKey: id, preallocatedAgentId: id, initialMessageId: id,
  policyVersion: z.int().positive(), configDigest: digestSchema.nullable(), provisioningDigest: digestSchema.optional(),
  checkoutDigest: digestSchema.optional(),
  createNonce: z.uuid().nullable(), openedWithSwarmTools: z.boolean(), inFlightMessageId: id.nullable(),
  phase: z.enum(["staged", "provisioning", "creating", "bound", "queued", "outcome_unknown",
    "awaiting_authorization", "failed"]),
  phaseUpdatedAtMs: z.int().nonnegative(), errorCode: z.string().regex(/^[A-Z][A-Z_0-9]{0,79}$/).nullable(),
}).refine(job => {
  const identity = swarmWorkerDispatchIdentity(job);
  return job.agentIdempotencyKey === identity.agentIdempotencyKey &&
    job.workspaceIdempotencyKey === identity.workspaceIdempotencyKey &&
    job.preallocatedAgentId === identity.preallocatedAgentId && job.initialMessageId === identity.initialMessageId &&
    (job.branchName ? job.targetWorkspaceId !== job.callerWorkspaceId : job.targetWorkspaceId === job.callerWorkspaceId) &&
    (!job.createNonce || !!job.configDigest && !!job.checkoutDigest && !!job.targetWorkspaceId) &&
    (!job.openedWithSwarmTools || !!job.createNonce) &&
    (!job.inFlightMessageId || job.inFlightMessageId === job.initialMessageId && job.openedWithSwarmTools &&
      (job.phase === "bound" || job.phase === "outcome_unknown")) &&
    (job.phase !== "staged" || !job.createNonce) && (!job.provisioningDigest || !!job.branchName) &&
    (job.phase !== "provisioning" || !job.targetWorkspaceId && !!job.configDigest) &&
    (job.phase !== "creating" || !!job.createNonce) &&
    (job.phase !== "outcome_unknown" || !!job.createNonce || !job.targetWorkspaceId && !!job.configDigest) &&
    (!["bound", "queued"].includes(job.phase) || job.openedWithSwarmTools);
}, "Invalid worker dispatch identity or receipt");
export type SwarmWorkerDispatchJob = z.infer<typeof SwarmWorkerDispatchJobSchema>;

export interface SwarmWorkerDispatchState {
  workerPool: SwarmWorkerPool;
  workerDispatchJobs: readonly SwarmWorkerDispatchJob[];
}

type WorkerContext = SwarmDispatchContext & SwarmCrossProviderOptions;

export function matchesSwarmDispatchGeneration(context: SwarmDispatchGenerations, stored: string) {
  return context.configGeneration === stored || context.legacyDefaultGeneration === stored ||
    (context.stableGeneration !== undefined && context.stableGeneration === stored);
}

function canRetireFailedWorker(worker: PoolWorker, lease: WorkerLease) {
  return worker.assignment === null && (worker.state === "unknown" || lease.status === "active");
}

function failedWorkerSlot(job: SwarmWorkerDispatchJob, { workerPool, workerDispatchJobs }: Partial<SwarmWorkerDispatchState>) {
  if (job.phase !== "failed" || !workerPool || !workerDispatchJobs) return;
  const slot = currentSwarmWorkerDispatch({ workerPool, workerDispatchJobs }, job);
  if (slot && canRetireFailedWorker(slot.worker, slot.lease)) return slot;
}

export function needsSwarmWorkerRecovery(job: SwarmWorkerDispatchJob, state: Partial<SwarmWorkerDispatchState> = {}) {
  if (job.phase === "failed") return !!failedWorkerSlot(job, state);
  return job.phase !== "queued" && job.phase !== "awaiting_authorization";
}

// Both checkout retirement and worker recovery require an exact host resource identity.
export function isSwarmResourceNotFound(kind: "workspace" | "agent", id: string, error: unknown) {
  if (!error || typeof error !== "object") return false;
  const failure = error as {
    code?: unknown; name?: unknown; message?: unknown; resourceType?: unknown; resourceId?: unknown;
    transient?: boolean; retryable?: boolean; aborted?: boolean; canceled?: boolean; cancelled?: boolean;
  };
  if (failure.transient || failure.retryable || failure.aborted || failure.canceled || failure.cancelled) return false;
  if ((failure.code != null && typeof failure.code !== "string") ||
      (failure.message != null && typeof failure.message !== "string")) return false;
  const code = failure.code ?? "";
  const message = (failure.message ?? "").replace(/^(workspace|agent)\b/i, type => type.toLowerCase());
  if (/abort|cancel|timed?[\s_-]*out|network|connection|transport|socket|transient|retryable/i.test(String(failure.name))) {
    return false;
  }
  // Preserve case in IDs. A missing transport or a different resource is inconclusive.
  const missingCode = kind.toUpperCase() + "_NOT_FOUND";
  if (code && code !== missingCode && code !== "NOT_FOUND") return false;
  if ((failure.resourceType !== undefined && failure.resourceType !== kind) ||
      (failure.resourceId !== undefined && failure.resourceId !== id)) return false;
  if ([kind + " " + id + " not found", kind + " " + id + " was not found", kind + " not found: " + id]
    .includes(message)) return true;
  const scoped = failure.resourceType === kind && failure.resourceId === id;
  const missing = code === missingCode || code === "NOT_FOUND" || /^not found$/i.test(message);
  return scoped && missing && (!message || message === code || /^not found$/i.test(message) || message === kind + " not found");
}

export async function probeFailedSwarmWorker(
  paseo: HostPaseoApi, job: SwarmWorkerDispatchJob, signal?: AbortSignal, timeoutMs?: number,
) {
  const { serverId, preallocatedAgentId: id } = job;
  try {
    const handle = paseo.agents.ref(id);
    if (handle.address.serverId !== serverId || handle.address.agentId !== id) return false;
    const snapshot = await withSwarmReceiptProbe(serverId, () => handle.refresh(), signal, timeoutMs)
      .catch(error => isSwarmResourceNotFound("agent", id, error) ? null : undefined);
    if (signal?.aborted || handle.address.serverId !== serverId || handle.address.agentId !== id) return false;
    const agent = snapshot?.agent;
    return snapshot === null || (agent?.id === id && (agent.archivedAt != null || agent.status === "closed"));
  } catch {
    return false;
  }
}

// Apply only the exact receipts probed outside the lock. A plan can commit these
// retirements with its resize, preserving the caller's original pool CAS.
export function retireFailedSwarmWorkers(
  state: Partial<SwarmWorkerDispatchState>, confirmed: readonly SwarmWorkerDispatchJob[], nowMs: number,
) {
  const { workerPool, workerDispatchJobs } = state;
  if (!workerPool || !workerDispatchJobs || !confirmed.length) return null;
  const retired = new Map<string, PoolWorker>();
  const released = new Set<string>();
  for (const job of confirmed) {
    const slot = failedWorkerSlot(job, state);
    if (!slot) continue;
    const { worker, lease } = slot;
    const time = Math.max(nowMs, worker.updatedAtMs, job.phaseUpdatedAtMs);
    const next = worker.state === "retired" ? worker : advance(advance(worker, "retiring", time), "retired", time);
    retired.set(worker.workerId, next);
    released.add(lease.leaseId);
  }
  if (!retired.size) return null;
  return {
    workerPool: {
      ...workerPool, poolVersion: workerPool.poolVersion + 1,
      workers: workerPool.workers.map(worker => retired.get(worker.workerId) ?? worker),
      leases: workerPool.leases.map(lease => released.has(lease.leaseId) ? { ...lease, status: "released" as const } : lease),
    },
    workerDispatchJobs: workerDispatchJobs.map(job => {
      const worker = retired.get(job.workerId);
      return worker ? { ...job, workerVersion: worker.workerVersion,
        phaseUpdatedAtMs: Math.max(nowMs, worker.updatedAtMs, job.phaseUpdatedAtMs) } : job;
    }),
  };
}

// Authorization may fail after open. No welcome has been delivered or remains in flight.
export function pendingAuthorizationWorkerIds(state: Pick<SwarmRootRuntimeState, "workerPool" | "workerDispatchJobs">) {
  const pending = new Set<string>();
  const jobs = new Map(state.workerDispatchJobs?.filter(job => job.phase === "awaiting_authorization" &&
    !job.inFlightMessageId).map(job => [job.workerId, job]));
  for (const worker of state.workerPool?.workers ?? []) {
    const job = jobs.get(worker.workerId);
    if (job && isPendingPoolWorker(worker, true) && worker.workerVersion === job.workerVersion &&
        worker.agentId === job.preallocatedAgentId && (!job.createNonce || worker.state !== "provisioning")) {
      pending.add(worker.workerId);
    }
  }
  return pending;
}

function workerApprovalReason(code: string) {
  if (code === "SETTINGS_CHANGED") return code;
  if (code === "MODE_CEILING_UNVERIFIED" || code === "MODE_REAPPROVAL_REQUIRED") return "MODE_CEILING_UNVERIFIED";
}

export interface SwarmWorkerDispatchPort {
  /** Immutable projection of the same reconciled Root, including cold Roots for slot accounting. */
  getState(serverId: string, rootCommanderId: string): SwarmWorkerDispatchState | undefined;
  /** Apply under the Root lock. Return true only after pool, lease and job commit together. */
  mutateRoot(serverId: string, rootCommanderId: string,
    update: (state: SwarmWorkerDispatchState) => SwarmWorkerDispatchState | null): Promise<boolean>;
  /** Resolve current settings and the live, authorized Root/Lead chain, as for task dispatch. */
  resolveContext(job: SwarmWorkerDispatchJob, state: SwarmRootRuntimeState, signal: AbortSignal):
    Promise<WorkerContext | "SETTINGS_CHANGED" | null>;
}

export interface SwarmWorkerDispatchStage {
  board: SwarmBoard;
  state: SwarmWorkerDispatchState;
  expectedPoolVersion: number;
  lease: WorkerLease;
  workerEpoch: number;
  provider: string;
  model: string;
  presetId: string;
  callerWorkspaceId: string;
  targetWorkspaceId?: string | null;
  branchName?: string;
  baseBranch?: string;
  nowMs: number;
}

function activeBoard(board: SwarmBoard, scope: SwarmRunScope) {
  return matchesSwarmRunScope(board, scope) && board.poolProtocol === SWARM_POOL_PROTOCOL_VERSION &&
    board.status === "active" && checkSwarmBriefPlan(board.brief, board).ok;
}

/** Stage with the plan's capacity-authorized lease and desiredByRole under one pool CAS. */
export function stageSwarmWorkerDispatch(input: SwarmWorkerDispatchStage) {
  const { board, state, workerEpoch, provider, model, presetId, callerWorkspaceId, nowMs } = input;
  const pool = state.workerPool;
  const lease = WorkerLeaseSchema.parse(input.lease);
  const { workerId, leaseId, parentAgentId, roleId, serverId, rootCommanderId, runId, generation } = lease;
  const scope = { serverId, rootCommanderId, runId, generation };
  const identity = swarmWorkerDispatchIdentity({ ...scope, workerId, workerEpoch });
  if (!activeBoard(board, lease) || !matchesSwarmRunScope(pool, lease) ||
      (lease.agentId && lease.agentId !== identity.preallocatedAgentId)) throw new DispatchFailure("INVALID_DISPATCH");
  const prior = state.workerDispatchJobs.find(job => job.workerId === workerId);
  if (prior?.workerEpoch === workerEpoch) {
    if (prior.leaseId !== leaseId || prior.roleId !== roleId || prior.parentAgentId !== parentAgentId ||
        prior.provider !== provider || prior.model !== model || prior.presetId !== presetId ||
        prior.callerWorkspaceId !== callerWorkspaceId || prior.agentIdempotencyKey !== identity.agentIdempotencyKey ||
        (input.targetWorkspaceId && input.targetWorkspaceId !== prior.targetWorkspaceId) ||
        !!input.branchName !== !!prior.branchName || prior.baseBranch !== input.baseBranch) {
      throw new DispatchFailure("VERSION_CONFLICT");
    }
    return { state, job: prior };
  }
  const existing = pool.workers.find(worker => worker.workerId === workerId);
  const activeLease = pool.leases.find(item => item.workerId === workerId && item.status === "active");
  if (pool.poolVersion !== input.expectedPoolVersion || (existing && (!prior || existing.state !== "retired")) ||
      (prior && (prior.workerEpoch >= workerEpoch || existing?.state !== "retired")) ||
      (activeLease && !isDeepStrictEqual(activeLease, lease)) || lease.status !== "active" ||
      nowMs < lease.createdAtMs || nowMs >= lease.expiresAtMs) throw new DispatchFailure("VERSION_CONFLICT");
  const slots = collectWorkerSlots(pool.workers, pool.leases, nowMs);
  const occupied = [...slots.values()].filter(slot => slot.workerId !== workerId &&
    slot.roleId.toLowerCase() === roleId.toLowerCase()).length;
  if (occupied >= (pool.desiredByRole[roleId.toLowerCase()] ?? 0)) throw new DispatchFailure("CAPACITY_EXCEEDED");
  const branchName = input.branchName ?? null;
  const targetWorkspaceId = input.targetWorkspaceId ?? (branchName ? null : callerWorkspaceId);
  const worker = PoolWorkerSchema.parse({
    ...scope, workerId, roleId, parentAgentId, agentId: identity.preallocatedAgentId, provider, model,
    workspaceId: targetWorkspaceId ?? callerWorkspaceId, workerVersion: (existing?.workerVersion ?? 0) + 1,
    state: "provisioning", assignment: null, createdAtMs: nowMs, updatedAtMs: nowMs, idleSinceMs: null,
  });
  const job = SwarmWorkerDispatchJobSchema.parse({
    ...scope, ...identity, workerId, workerEpoch, workerVersion: worker.workerVersion, leaseId, parentAgentId, roleId,
    provider, model, presetId, callerWorkspaceId, targetWorkspaceId, branchName,
    ...(input.baseBranch && { baseBranch: input.baseBranch }),
    policyVersion: SWARM_LAUNCH_POLICY_VERSION, configDigest: null, createNonce: null, openedWithSwarmTools: false,
    inFlightMessageId: null, phase: "staged", phaseUpdatedAtMs: nowMs, errorCode: null,
  });
  const workerPool = SwarmWorkerPoolSchema.parse({
    ...pool, poolVersion: pool.poolVersion + 1,
    workers: [...pool.workers.filter(row => row !== existing), worker],
    leases: [...pool.leases.filter(row => row !== activeLease), { ...lease, agentId: worker.agentId }],
  });
  return { state: { workerPool, workerDispatchJobs: [...state.workerDispatchJobs.filter(row => row !== prior), job] }, job };
}

export interface SwarmWorkerDispatchResult {
  workerId: string;
  workerEpoch: number;
  roleId: string;
  state: SwarmWorkerDispatchJob["phase"] | "reused";
  agentId?: string;
  errorCode?: string;
}

export function swarmWorkerDispatchResult(job: SwarmWorkerDispatchJob, errorCode = job.errorCode): SwarmWorkerDispatchResult {
  return {
    workerId: job.workerId, workerEpoch: job.workerEpoch, roleId: job.roleId, state: job.phase,
    ...(job.phase === "queued" && !errorCode && { agentId: job.preallocatedAgentId }),
    ...(errorCode && { errorCode }),
  };
}

function markers(job: SwarmWorkerDispatchJob) {
  const resident = buildSwarmWorkerMarkers({
    ...job, depth: job.parentAgentId === job.rootCommanderId ? 1 : 2,
  });
  const labels = { ...resident.labels, [LABEL_KEYS.role]: job.roleId, [LABEL_KEYS.preset]: job.presetId };
  const metadata = {
    ...labels, ...resident.metadata, [METADATA_KEYS.presetId]: job.presetId, [epochKey]: String(job.workerEpoch),
    [SWARM_LAUNCH_DIGEST_KEY]: job.configDigest!,
  };
  return { labels, metadata };
}

function validMarkers(job: SwarmWorkerDispatchJob, actual: Pick<SwarmScopeAgentRecord, "labels" | "metadata">, create = false) {
  const expected = markers(job);
  const parsed = parseSwarmWorkerMarkers(actual.labels, actual.metadata);
  for (const source of [actual.labels, actual.metadata]) {
    for (const [raw, value] of Object.entries(source ?? {})) {
      const key = normalizeLabelKey(raw);
      if (key === SWARM_LABEL_KEYS.lead || (key === epochKey || key === SWARM_LAUNCH_DIGEST_KEY) &&
          (source === actual.labels || raw !== key)) return false;
      if ((key === PARENT_AGENT_ID_LABEL || key === "parentAgentId") && value !== job.parentAgentId) return false;
      if ((key === "paseo.parent-server-id" || key === "parentServerId") && value !== job.serverId) return false;
    }
  }
  return parsed?.createNonce === job.createNonce && !!job.createNonce && consistentSwarmMarkers(actual) &&
    readSwarmTicket(actual) === undefined &&
    (create && !actual.labels || Object.entries(expected.labels).every(([key, value]) => actual.labels?.[key] === value)) &&
    Object.entries(expected.metadata).every(([key, value]) => actual.metadata?.[key] === value);
}

export function validWorkerCreate(job: SwarmWorkerDispatchJob, request: SwarmCreateRequest & {
  agentId?: string; idempotencyKey?: string; parentServerId?: string;
}) {
  return job.phase === "creating" && validMarkers(job, request, true) &&
    (request.agentId === undefined || request.agentId === job.preallocatedAgentId) &&
    (request.idempotencyKey === undefined || request.idempotencyKey === job.agentIdempotencyKey) &&
    (!request.parentAgentId || request.parentAgentId === job.parentAgentId) &&
    (!request.parentServerId || request.parentServerId === job.serverId);
}

export type SwarmWorkerOpenRequest = Pick<PluginHookRequests["agent.open.before"],
  "agentId" | "reason" | "purpose" | "background" | "workspaceId" | "provider" | "cwd" | "labels" | "metadata" | "capabilities">;

export function validWorkerOpen(job: SwarmWorkerDispatchJob, request: SwarmWorkerOpenRequest, approval: SwarmLaunchApproval) {
  return request.reason === "create" && request.purpose === "interactive" && !request.background &&
    request.agentId === job.preallocatedAgentId && request.workspaceId === job.targetWorkspaceId &&
    request.provider === job.provider && isAbsolute(request.cwd) && resolve(request.cwd) === approval.targetCwd &&
    request.capabilities?.tools === true && request.capabilities.disabledTools?.length === 0 && validMarkers(job, request);
}

export interface SwarmWorkerExecution {
  paseo: HostPaseoApi;
  store: Pick<SwarmStore, "getMigratedDeviceAliases">;
  port: SwarmWorkerDispatchPort;
  signal: AbortSignal;
  /** Shared only for concurrent preflight probes, never across open or send boundaries. */
  batchSignal: AbortSignal;
  leases: SwarmDispatchLeases;
  now(): number;
  root(): SwarmRootRuntimeState | null;
  isStopped?(id: string): boolean;
  withSlot<T>(job: SwarmWorkerDispatchJob, run: () => Promise<T>): Promise<T>;
  track<T>(call: Promise<T>): Promise<T>;
  observeSend(request: Promise<void>, confirmed: () => Promise<void>): void;
  grant(job: SwarmWorkerDispatchJob, approval: SwarmLaunchApproval,
    current: () => boolean, recordOpen: () => Promise<boolean>): () => void;
  placement(job: SwarmWorkerDispatchJob, context: WorkerContext, cwd?: string): Promise<{ directory: string; identity: string }>;
  provision(job: SwarmWorkerDispatchJob, context: WorkerContext, duration: number, beforeCreate: () => void):
    Promise<{ ok: true; workspaceId: string; branch: string } | { ok: false; code: string; workspaceId?: string }>;
}

function advance(worker: PoolWorker, state: PoolWorker["state"], nowMs: number) {
  if (worker.state === state) return worker;
  const next = transitionPoolWorker(worker, { state, expectedWorkerVersion: worker.workerVersion, nowMs });
  if (!next.ok) throw new DispatchFailure(next.code);
  return next.worker;
}

type Change = Partial<Pick<SwarmWorkerDispatchJob, "configDigest" | "checkoutDigest" | "targetWorkspaceId" | "branchName" |
  "completedWorkspaceId" | "provisioningDigest" | "createNonce" | "openedWithSwarmTools" | "inFlightMessageId" | "errorCode">>;

// One execution follows one immutable expected job at a time. A sibling's poolVersion
// change is harmless, but a replacement lease, epoch or worker transition fences every continuation.
export async function executeSwarmWorkerDispatch(expected: SwarmWorkerDispatchJob, execution: SwarmWorkerExecution) {
  // Only the approval transaction can restage a waiting worker, even if permissions now verify.
  if (expected.phase === "awaiting_authorization") return swarmWorkerDispatchResult(expected);
  const { port, signal, now, leases, paseo, store } = execution;
  const { serverId, rootCommanderId, parentAgentId, callerWorkspaceId, preallocatedAgentId, initialMessageId } = expected;
  let job = expected;

  function current(state = port.getState(serverId, rootCommanderId)) {
    if (signal.aborted) throw new DispatchFailure("CANCELLED");
    const root = execution.root();
    const slot = state && currentSwarmWorkerDispatch(state, job);
    if (!root || root.corrupted || !root.reconciled || root.runGeneration !== job.generation ||
        !matchesSwarmRunScope(root.board, job) || !slot) throw new DispatchFailure("VERSION_CONFLICT");
    return { root, ...slot };
  }

  function live(state?: SwarmWorkerDispatchState) {
    const value = current(state);
    const { root, lease, worker } = value;
    if (!activeBoard(root.board, job) || root.board.returnedWorktrees?.some(tree =>
      !tree.workspaceId || tree.workspaceId === job.targetWorkspaceId)) throw new DispatchFailure("RUN_DRAINING");
    if (worker.assignment || ["retired", "retiring", "paused"].includes(worker.state) ||
        (job.phase === "queued" && worker.state !== "idle")) throw new DispatchFailure("WORKER_BUSY");
    if (job.phase !== "queued" && (lease.status !== "active" || now() < lease.createdAtMs ||
        (!job.openedWithSwarmTools && now() >= lease.expiresAtMs))) {
      throw new DispatchFailure("LEASE_EXPIRED");
    }
    return value;
  }

  function writeFailure(error: unknown): never {
    if (error instanceof DispatchFailure) throw error;
    throw new DispatchFailure("WRITE_FAILED");
  }

  async function commit(phase: SwarmWorkerDispatchJob["phase"], patch: Change = {}, guard?: () => boolean) {
    const before = job;
    let saved: SwarmWorkerDispatchJob | undefined;
    const ok = await port.mutateRoot(serverId, rootCommanderId, state => {
      if (before !== job || (guard && !guard())) return null;
      const launching = phase === "creating" || phase === "provisioning" || phase === "bound" && !before.inFlightMessageId;
      const { worker, lease, root } = launching ? live(state) : current(state);
      const time = Math.max(now(), before.phaseUpdatedAtMs, worker.updatedAtMs, root.updatedAtMs);
      const pool = state.workerPool;
      let next = worker;
      let status = lease.status;
      if (phase === "creating") next = advance(worker, "opening", time);
      if (phase === "outcome_unknown") next = advance(worker, "unknown", time);
      if ((phase === "bound" || phase === "awaiting_authorization") && worker.state === "unknown") {
        next = advance(worker, "opening", time);
      }
      if (phase === "queued") {
        next = advance(worker, "idle", time);
        status = "released";
      }
      if (phase === "failed") {
        // Only affirmative refusals before a host side effect may release capacity.
        if (before.createNonce && patch.createNonce !== null) next = advance(worker, "unknown", time);
        else {
          next = advance(advance(worker, "retiring", time), "retired", time);
          status = "released";
        }
      }
      if (patch.targetWorkspaceId && patch.targetWorkspaceId !== next.workspaceId) {
        next = { ...next, workspaceId: patch.targetWorkspaceId, updatedAtMs: time, workerVersion: next.workerVersion + 1 };
      }
      const updated = SwarmWorkerDispatchJobSchema.parse({
        ...before, phase, phaseUpdatedAtMs: time, workerVersion: next.workerVersion, errorCode: null, ...patch,
      });
      const workerPool = next === worker && status === lease.status ? pool : SwarmWorkerPoolSchema.parse({
        ...pool, poolVersion: pool.poolVersion + 1,
        workers: pool.workers.map(row => row === worker ? next : row),
        leases: pool.leases.map(row => row === lease ? { ...row, status } : row),
      });
      saved = updated;
      return { workerPool, workerDispatchJobs: state.workerDispatchJobs.map(row => row.workerId === job.workerId ? updated : row) };
    }).catch(writeFailure);
    if (!ok || !saved) throw new DispatchFailure("VERSION_CONFLICT");
    job = saved;
    return swarmWorkerDispatchResult(job);
  }

  function unknown(errorCode: string) {
    if (job.phase === "outcome_unknown" && job.errorCode === errorCode) return swarmWorkerDispatchResult(job);
    return commit("outcome_unknown", { errorCode });
  }

  async function authorize(batch = false) {
    const { root } = live();
    const context = await boundedRead(() => port.resolveContext(job, root, signal), signal, leases.probe).catch(() => null);
    if (context === "SETTINGS_CHANGED" || (context && !matchesSwarmDispatchGeneration(context, root.configGeneration))) {
      throw new DispatchFailure("SETTINGS_CHANGED");
    }
    if (!context || context.member.provider !== job.provider ||
        context.member.model !== job.model || context.presetId !== job.presetId) {
      throw new DispatchFailure("MODE_CEILING_UNVERIFIED");
    }
    const placement = job.targetWorkspaceId ? await execution.placement(job, context) : undefined;
    if (job.checkoutDigest && (!placement || !substituteRebootDevice(placement.identity, store.getMigratedDeviceAliases())
      .some(candidate => digest(candidate) === job.checkoutDigest))) {
      throw new DispatchFailure("CHECKOUT_UNVERIFIED");
    }
    const targetCwd = placement?.directory ?? context.callerCwd;
    const decision = await evaluateSwarmLaunchPolicy(paseo, {
      ...context, serverId, rootCommanderId, callerAgentId: parentAgentId, callerWorkspaceId,
      targetWorkspaceId: job.targetWorkspaceId, targetCwd, signal: batch ? execution.batchSignal : signal,
      deadlineMs: Date.now() + 8000,
    });
    if (!decision.allowed) {
      throw new DispatchFailure(decision.fallbackToManual || decision.code === "CALLER_UNVERIFIED" ||
        decision.code === "PROVIDER_UNAVAILABLE" ? "MODE_CEILING_UNVERIFIED" : decision.code);
    }
    if (!job.targetWorkspaceId && !decision.canCreateWorktree) throw new DispatchFailure("WORKSPACE_CREATE_UNAUTHORIZED");
    if (decision.policyVersion !== job.policyVersion || (job.configDigest && job.configDigest !== decision.configDigest) ||
        (job.provisioningDigest && computeSwarmLaunchConfigDigest(decision.launchConfig, null, job.policyVersion,
          context.callerCwd) !== job.provisioningDigest)) {
      throw new DispatchFailure("MODE_CEILING_UNVERIFIED");
    }
    live();
    return { approval: decision, context, identity: placement?.identity };
  }

  async function refresh() {
    const handle = paseo.agents.ref(preallocatedAgentId);
    if (handle.address.serverId !== serverId || handle.address.agentId !== preallocatedAgentId) {
      throw new DispatchFailure("AGENT_IDENTITY_MISMATCH");
    }
    const snapshot = await withSwarmReceiptProbe(serverId, () => handle.refresh(), signal, leases.probe);
    return { handle, agent: snapshot?.agent };
  }

  function identityMatches(agent: SwarmSpawnedAgent) {
    return agent.id === preallocatedAgentId && agent.workspaceId === job.targetWorkspaceId &&
      agent.provider === job.provider && agent.model === job.model && !agent.background && !agent.archivedAt &&
      agent.status !== "closed" && job.openedWithSwarmTools && validMarkers(job, agent);
  }

  async function verify() {
    const { approval, context, identity } = await authorize();
    const { handle, agent } = await refresh();
    if (!agent) throw new DispatchFailure("AGENT_UNAVAILABLE");
    if (!identityMatches(agent)) throw new DispatchFailure("AGENT_IDENTITY_MISMATCH");
    if (!verifySpawnedAgentAgainstPolicy(agent, approval).ok) throw new DispatchFailure("LAUNCH_POLICY_DRIFT");
    const checked = await execution.placement(job, context, agent.cwd);
    if (checked.identity !== identity) throw new DispatchFailure("CHECKOUT_UNVERIFIED");
    live();
    return handle;
  }

  async function settleSend(refused = false) {
    const probe = await probeSwarmDispatch(paseo, job, signal, leases.probe);
    current();
    if (probe.status === "found" && identityMatches(probe.agent)) {
      if (probe.queued) return commit("queued", { inFlightMessageId: null });
      if (refused) return commit("bound", { inFlightMessageId: null, errorCode: "SEND_REJECTED" });
    }
    return unknown("DELIVERY_UNKNOWN");
  }

  async function bindAndSend() {
    if (job.phase !== "bound") {
      await verify();
      await commit("bound");
    }
    if (execution.isStopped?.(preallocatedAgentId)) return swarmWorkerDispatchResult(job);
    await commit("bound", { inFlightMessageId: initialMessageId });
    // A Root write may wait behind other callers. Check the actual child and
    // principals again after persisting intent and immediately before send.
    let handle: ReturnType<HostPaseoApi["agents"]["ref"]>;
    try {
      handle = await verify();
    } catch (error) {
      if (!signal.aborted) await commit("bound", { inFlightMessageId: null });
      throw error;
    }
    if (execution.isStopped?.(preallocatedAgentId)) return commit("bound", { inFlightMessageId: null });
    let request: Promise<void> | undefined;
    try {
      request = execution.track(handle.send(welcome, {
        sourceAgentId: parentAgentId, sourceAgentServerId: serverId, activeTurnBehavior: "queue", messageId: initialMessageId,
      }));
      const pending = request;
      await boundedRead(() => pending, signal, leases.queueing);
    } catch (error) {
      if (request && !signal.aborted) {
        execution.observeSend(request, async () => {
          if (job.inFlightMessageId === initialMessageId) await commit("queued", { inFlightMessageId: null });
        });
      }
      return settleSend(swarmSendRefused(error));
    }
    return commit("queued", { inFlightMessageId: null });
  }

  async function create(approval: SwarmLaunchApproval, identity: string | undefined) {
    if (!identity) throw new DispatchFailure("CHECKOUT_UNVERIFIED");
    await commit("creating", { createNonce: randomUUID(), configDigest: approval.configDigest, checkoutDigest: digest(identity) });
    const creating = job;
    let revoked = false;
    const duration = Math.min(leases.creating, live().lease.expiresAtMs - now());
    const valid = () => {
      try {
        return !revoked && job === creating && live().lease.status === "active";
      } catch {
        return false;
      }
    };
    const revoke = execution.grant(creating, approval, valid, async () => {
      const fresh = await authorize();
      if (!valid() || identity !== fresh.identity || !isDeepStrictEqual(approval, fresh.approval)) return false;
      await commit("creating", { openedWithSwarmTools: true }, valid);
      return true;
    });
    let refusal: string | undefined;
    let uncertain = false;
    try {
      const handle = await boundedRead(() => execution.track(paseo.workspaces.ref(job.targetWorkspaceId!).agents.create({
        agentId: preallocatedAgentId, idempotencyKey: job.agentIdempotencyKey, parent: parentAgentId,
        title: formatSwarmWorkerTitle(live().root, job), config: approval.launchConfig, ...markers(job),
        onEvent(event) {
          if (event.idempotencyKey !== creating.agentIdempotencyKey) return;
          uncertain ||= !!event.outcomeUnknown;
          if (event.phase === "failed") refusal = swarmCreationRefusal({ code: event.errorCode }) ?? "AGENT_CREATE_FAILED";
        },
      })), signal, duration);
      if (handle.address.serverId !== serverId || handle.address.agentId !== preallocatedAgentId) {
        throw new DispatchFailure("AGENT_IDENTITY_MISMATCH");
      }
    } catch (error) {
      if (signal.aborted || error instanceof DispatchFailure) throw error;
      refusal ??= swarmCreationRefusal(error);
    } finally {
      revoked = true;
      revoke();
    }
    if (!job.openedWithSwarmTools && refusal && !uncertain && !(await refresh()).agent) {
      const reason = workerApprovalReason(refusal);
      if (reason) return commit("awaiting_authorization", { createNonce: null, errorCode: reason });
      return commit("failed", { createNonce: null, errorCode: refusal });
    }
    if (!job.openedWithSwarmTools) return unknown("AGENT_CREATE_UNKNOWN");
    return bindAndSend();
  }

  async function launch() {
    if (job.createNonce) return bindAndSend();
    const initial = await authorize(true);
    if (job.targetWorkspaceId) return create(initial.approval, initial.identity);
    await commit("provisioning", { configDigest: initial.approval.configDigest });
    const duration = Math.min(leases.provisioning, live().lease.expiresAtMs - now());
    const destination = await execution.provision(job, initial.context, duration, live);
    if (!destination.ok) {
      if (destination.code === "WORKSPACE_CREATE_UNKNOWN") {
        return commit("outcome_unknown", { errorCode: destination.code,
          ...(destination.workspaceId && { completedWorkspaceId: destination.workspaceId }) });
      }
      return commit("failed", { errorCode: destination.code });
    }
    await pinWorkspace(destination.workspaceId, destination.branch);
    const approved = await authorize();
    return create(approved.approval, approved.identity);
  }

  async function pinWorkspace(targetWorkspaceId: string, branchName: string) {
    // The workspace and cwd participate in the digest. Re-authorize the concrete checkout
    // before obtaining an agent grant, including after a cold workspace receipt.
    await commit("staged", { targetWorkspaceId, branchName, provisioningDigest: job.configDigest!, configDigest: null });
  }

  try {
    const { worker, lease } = current();
    if (job.phase === "failed") {
      if (!canRetireFailedWorker(worker, lease) || !await probeFailedSwarmWorker(paseo, job, signal, leases.probe)) {
        return swarmWorkerDispatchResult(job);
      }
      const saved = await port.mutateRoot(serverId, rootCommanderId, state => {
        const { root } = current(state);
        return retireFailedSwarmWorkers(state, [job], Math.max(now(), root.updatedAtMs));
      }).catch(writeFailure);
      return swarmWorkerDispatchResult(job, saved ? job.errorCode : "VERSION_CONFLICT");
    }
    if (job.phase === "queued") {
      await verify();
      return { ...swarmWorkerDispatchResult(job), state: "reused" as const };
    }
    if (job.inFlightMessageId) return await settleSend();
    if (job.phase === "provisioning" || job.phase === "outcome_unknown" && !job.targetWorkspaceId) {
      const receipt = await probeSwarmWorkspace(paseo, job, callerWorkspaceId, signal, leases.probe);
      if (!receipt) return await unknown("WORKSPACE_CREATE_UNKNOWN");
      await pinWorkspace(receipt.targetWorkspaceId, receipt.branchName);
    }
    if (job.createNonce) {
      const { agent } = await refresh();
      if (!agent || !job.openedWithSwarmTools) return await unknown("AGENT_CREATE_UNKNOWN");
      if (!identityMatches(agent)) throw new DispatchFailure("AGENT_IDENTITY_MISMATCH");
    }
    return await execution.withSlot(job, launch);
  } catch (error) {
    const code = error instanceof DispatchFailure ? error.message : "DISPATCH_UNAVAILABLE";
    if (job.phase === "failed") return swarmWorkerDispatchResult(job, code);
    if (signal.aborted || code === "VERSION_CONFLICT" || code === "DISPATCH_BUSY" || code === "WRITE_FAILED" ||
        code === "RUN_DRAINING" || code === "WORKER_BUSY") return swarmWorkerDispatchResult(job, code);
    const reason = workerApprovalReason(code);
    if (job.phase === "queued") {
      const state = reason ? "awaiting_authorization" : "failed";
      return swarmWorkerDispatchResult({ ...job, phase: state }, reason ?? code);
    }
    if (job.inFlightMessageId) return unknown("DELIVERY_UNKNOWN");
    if (job.phase === "provisioning") return unknown("WORKSPACE_CREATE_UNKNOWN");
    if (reason) return commit("awaiting_authorization", { errorCode: reason });
    if (job.createNonce && ["DISPATCH_UNAVAILABLE", "AGENT_UNAVAILABLE", "CLAIM_INDEX_UNAVAILABLE"].includes(code)) {
      return unknown("AGENT_CREATE_UNKNOWN");
    }
    return commit("failed", { errorCode: code });
  }
}
