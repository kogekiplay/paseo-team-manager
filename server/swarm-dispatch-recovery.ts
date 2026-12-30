import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PLUGIN_ID } from "../shared/settings.ts";
import type { SwarmReservation } from "../shared/swarm-capacity.ts";
import type { SwarmDispatchJob } from "../shared/swarm-runtime-state.ts";
import { matchesSwarmRunScope } from "../shared/swarm-scope.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import { boundedRead } from "./swarm-scope.ts";
import { isActiveSwarmWorkspace } from "./swarm-workspace.ts";
import type { SwarmRootRuntimeState } from "./swarm-store.ts";
import type { SwarmWorkerDispatchJob, SwarmWorkerDispatchState } from "./swarm-worker-dispatch.ts";

export const SWARM_LAUNCH_DIGEST_KEY = PLUGIN_ID + ".swarm-launch-config-digest";
export class DispatchFailure extends Error {}

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// Deterministic UUIDv8, with independent namespaces for the agent and first message.
export function stableId(seed: string) {
  const bytes = Buffer.from(digest(seed).slice(0, 32), "hex");
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.*)$/, "$1-$2-$3-$4-$5");
}

export const SWARM_DISPATCH_LEASES = Object.freeze({
  staged: 90_000, provisioning: 300_000, workspace_ready: 30_000,
  creating: 90_000, queueing: 30_000, probe: 5_000, total: 480_000,
});
export type SwarmDispatchLeases = { [K in keyof typeof SWARM_DISPATCH_LEASES]: number };

/** Watchdog deadline. Dependency waits are not creation leases. */
export function swarmDispatchDeadline(
  job: SwarmDispatchJob, ticket: SwarmReservation, leases: SwarmDispatchLeases = SWARM_DISPATCH_LEASES,
): number | null {
  const phase = job.phase;
  if (phase === "outcome_unknown") {
    // An unresolved receipt retains capacity even when automatic probing ends.
    if (job.recoveryCount >= 3) return null;
    return job.phaseUpdatedAtMs + leases.probe * (2 ** job.recoveryCount);
  }
  if (phase === "bound") return job.phaseUpdatedAtMs + leases.queueing;
  if (phase !== "staged" && phase !== "provisioning" && phase !== "workspace_ready" && phase !== "creating") return null;
  const deadline = phase === "staged" && job.stagedDeadlineMs !== undefined
    ? Math.min(job.stagedDeadlineMs, ticket.expiresAtMs, ticket.createdAtMs + SWARM_DISPATCH_LEASES.provisioning)
    : job.phaseUpdatedAtMs + leases[phase];
  return Math.min(ticket.createdAtMs + leases.total, deadline);
}

/** Exact job CAS, including same-phase queue intent and recovery epochs.
 * Unrelated journal or sibling commits need not invalidate the job. */
export function currentSwarmDispatch(state: SwarmRootRuntimeState | null, expected: SwarmDispatchJob) {
  if (!state || state.corrupted || state.runGeneration !== expected.generation ||
      !matchesSwarmRunScope(state.board, expected)) return;
  const job = state.dispatchJobs?.find(item => item.dispatchId === expected.dispatchId);
  if (!job || !isDeepStrictEqual(job, expected)) return;
  const ticket = state.reservations.find(item => item.dispatchId === job.dispatchId);
  const task = state.board.tasks.find(item => item.taskId === job.taskId);
  if (!ticket || !task || ticket.generation !== job.generation || ticket.rootCommanderId !== job.rootCommanderId ||
      ticket.runId !== job.runId || ticket.taskId !== job.taskId || (ticket.taskAttempt ?? 1) !== job.attempt ||
      task.attempt !== job.attempt || task.roleId !== job.roleId || ticket.roleId !== job.roleId ||
      ticket.parentAgentId !== job.parentAgentId || ticket.targetProvider !== job.provider ||
      ticket.targetWorkspaceId !== job.targetWorkspaceId || (ticket.targetBranchName ?? null) !== job.branchName ||
      (task.workspaceId && task.workspaceId !== job.targetWorkspaceId) || ticket.isReuse || !ticket.autoDispatch ||
      (ticket.depth === 1 ? job.parentAgentId !== job.rootCommanderId || !!task.parentTaskId :
        !state.board.tasks.some(parent => parent.taskId === task.parentTaskId && parent.allowLeadSpawn &&
          parent.ownerAgentId === job.parentAgentId && !parent.parentTaskId)) ||
      (ticket.status !== "reserved" && ticket.status !== "bound") ||
      (ticket.boundAgentId && ticket.boundAgentId !== job.preallocatedAgentId) ||
      (task.ownerAgentId && task.ownerAgentId !== job.preallocatedAgentId)) return;
  return { state, job, task, ticket };
}

/** Match the exact durable lease and receipt. An idle worker can be reused
 * after later task claims have advanced its workerVersion. */
export function currentSwarmWorkerDispatch(state: SwarmWorkerDispatchState, job: SwarmWorkerDispatchJob) {
  const { workerPool: pool, workerDispatchJobs } = state;
  const worker = pool.workers.find(row => row.workerId === job.workerId);
  const lease = pool.leases.find(row => row.leaseId === job.leaseId);
  if (!matchesSwarmRunScope(pool, job) || !worker || !lease ||
      !isDeepStrictEqual(job, workerDispatchJobs.find(row => row.workerId === job.workerId)) ||
      !matchesSwarmRunScope(worker, job) || !matchesSwarmRunScope(lease, job) || lease.workerId !== job.workerId ||
      worker.agentId !== job.preallocatedAgentId || lease.agentId !== worker.agentId ||
      worker.parentAgentId !== job.parentAgentId || lease.parentAgentId !== worker.parentAgentId ||
      worker.roleId !== job.roleId || lease.roleId !== worker.roleId || worker.provider !== job.provider ||
      worker.model !== job.model || worker.workspaceId !== (job.targetWorkspaceId ?? job.callerWorkspaceId) ||
      (job.phase !== "queued" && worker.workerVersion !== job.workerVersion)) return;
  return { worker, lease };
}

// Queue and workspace reads must remain possible even if every write slot
// represents a cold, uncertain operation. Hand slots directly to FIFO waiters.
export const SWARM_RECEIPT_PROBES_PER_HOST = 4;
interface ReadPool {
  running: number;
  waiting: Set<() => void>;
}
const probes = new Map<string, ReadPool>();

// Bound the caller's wait (including queue time), but only release an admitted
// slot when the actual SDK promise has settled. A timeout cannot cancel it.
export async function withSwarmReceiptProbe<T>(
  serverId: string, read: () => Promise<T>, signal?: AbortSignal, timeoutMs: number = SWARM_DISPATCH_LEASES.probe,
): Promise<T> {
  const pool = probes.get(serverId) ?? { running: 0, waiting: new Set<() => void>() };
  let start: (() => void) | undefined;
  try {
    return await boundedRead(() => new Promise<T>(resolve => {
      probes.set(serverId, pool);
      start = () => {
        pool.running++;
        const request = async () => {
          if (signal?.aborted) throw new Error("Host read stopped");
          return read();
        };
        resolve(request().finally(() => {
          pool.running--;
          const next = pool.waiting.values().next().value;
          if (next) {
            pool.waiting.delete(next);
            next();
          } else if (!pool.running) probes.delete(serverId);
        }));
      };
      if (pool.running < SWARM_RECEIPT_PROBES_PER_HOST) start();
      else pool.waiting.add(start);
    }), signal, timeoutMs);
  } finally {
    if (start) pool.waiting.delete(start);
  }
}

export const SWARM_WORKSPACE_RECEIPT_KEY = PLUGIN_ID + ".swarm-workspace-request";
type WorkspaceRequest = Pick<SwarmDispatchJob, "serverId" | "parentAgentId" | "branchName" | "targetWorkspaceId" |
  "workspaceIdempotencyKey" | "agentIdempotencyKey" | "completedWorkspaceId"> & { configDigest?: string | null };

export function workspaceRequestDigest(job: Pick<WorkspaceRequest, "workspaceIdempotencyKey">) {
  return digest(job.workspaceIdempotencyKey);
}

/** Only identify a completed checkout. A listing never authorizes a launch. */
export async function probeSwarmWorkspace(
  paseo: HostPaseoApi, job: WorkspaceRequest, parentId: string, signal: AbortSignal, timeoutMs: number,
) {
  if (!job.branchName || job.workspaceIdempotencyKey !== job.agentIdempotencyKey + ":workspace") return;
  try {
    const expires = Date.now() + timeoutMs;
    const read = <T>(call: () => Promise<T>) => withSwarmReceiptProbe(job.serverId, call, signal, expires - Date.now());
    const parent = await read(() => paseo.workspaces.ref(parentId).refresh());
    if (parent?.id !== parentId || !parent.projectId || paseo.agents.ref(job.parentAgentId).address.serverId !== job.serverId) return;
    const projectId = parent.projectId;
    // Older requests without a launch digest never attached workspace metadata.
    // An exact branch name is evidence only for that legacy format.
    const digest = job.configDigest ? workspaceRequestDigest(job) : undefined;
    const branch = job.branchName!;
    let id = job.completedWorkspaceId ?? job.targetWorkspaceId;
    const matches = (name: string | null | undefined, pinned: boolean) => name === branch ||
      (pinned && name?.startsWith(branch + "-") && /^\d+$/.test(name.slice(branch.length + 1)));
    if (!id) {
      const candidates = new Set<string>();
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = await read(() => paseo.workspaces.list({
          filter: { projectId }, page: { limit: 100, ...(cursor && { cursor }) },
        }));
        for (const item of result.entries) {
          if (item.workspaceKind !== "worktree" || item.parentWorkspaceId !== parentId || item.projectId !== parent.projectId) continue;
          const marker = item.metadata?.[SWARM_WORKSPACE_RECEIPT_KEY];
          if (marker === digest && matches(item.branch, !!digest)) candidates.add(item.id);
        }
        cursor = result.pageInfo.nextCursor ?? undefined;
        if (candidates.size > 1 || (!cursor && result.pageInfo.hasMore)) return;
        if (!cursor) break;
        if (seen.has(cursor) || seen.size >= 20) return;
        seen.add(cursor);
      } while (cursor);
      if (candidates.size !== 1) return;
      id = [...candidates][0];
    }
    const handle = paseo.workspaces.ref(id);
    const workspace = await read(() => handle.refresh());
    const marker = workspace?.metadata?.[SWARM_WORKSPACE_RECEIPT_KEY];
    // An ID pinned by a matching create completion is direct evidence even
    // when the host omits metadata on refresh. A listed candidate needs both.
    const pinned = job.completedWorkspaceId === id && marker === undefined;
    if (!isActiveSwarmWorkspace(workspace, id) || id === parentId || workspace.workspaceKind !== "worktree" ||
        workspace.projectId !== parent.projectId || workspace.parentWorkspaceId !== parentId ||
        (!pinned && marker !== digest) || !workspace.branch || !matches(workspace.branch, !!digest)) return;
    return { targetWorkspaceId: id, branchName: workspace.branch };
  } catch {
    return;
  }
}

type HostHandle = ReturnType<HostPaseoApi["agents"]["ref"]>;
export type SwarmSpawnedAgent = NonNullable<Awaited<ReturnType<HostHandle["refresh"]>>>["agent"];

export type SwarmDispatchProbe =
  | { status: "missing" | "unknown" }
  | { status: "found"; handle: HostHandle; agent: SwarmSpawnedAgent; queued: boolean };

type DispatchReceipt = Pick<SwarmDispatchJob, "serverId" | "parentAgentId" | "preallocatedAgentId" | "initialMessageId">;

type TimelinePage = Awaited<ReturnType<HostHandle["timeline"]["refetch"]>>;

function hasDispatchReceipt(page: TimelinePage, job: DispatchReceipt) {
  const { initialMessageId } = job;
  return page.entries.some(({ item }) => {
    if (item.type === "user_message") {
      return item.clientMessageId === initialMessageId || item.messageId === initialMessageId;
    }
    if (item.type !== "tool_call" || item.status !== "completed" || item.agentMessage?.event !== "message" ||
        (item.name != null && item.name !== "agent_message")) return false;
    const sender = item.agentMessage.sender;
    return sender?.id === job.parentAgentId && (!sender.serverId || sender.serverId === job.serverId) &&
      (item.callId === "paseo-agent-message:" + initialMessageId || (item.messageId ?? item.callId) === initialMessageId);
  });
}

/** A consumed welcome may have left both the queue and the tail by the time recovery runs. */
async function confirmedOnTimeline(handle: HostHandle, job: DispatchReceipt, signal: AbortSignal | undefined, timeoutMs: number) {
  if (!handle.timeline?.refetch) return false;
  const deadline = Date.now() + timeoutMs;
  const valid = (page: TimelinePage) => handle.address.serverId === job.serverId && page.agentId === job.preallocatedAgentId &&
    !page.error && !page.staleCursor && !page.gap && !page.reset;
  const tail = await withSwarmReceiptProbe(job.serverId, () => handle.timeline.refetch({
    direction: "tail", projection: "canonical", limit: 100,
  }), signal, timeoutMs);
  const { projection, epoch } = tail;
  if (!valid(tail) || (projection !== "projected" && projection !== "canonical")) return false;
  if (hasDispatchReceipt(tail, job)) return true;
  if (!tail.hasOlder || !epoch) return false;
  // Jump to the first retained page instead of walking an arbitrarily long session.
  const cursor = { epoch, seq: Math.max(0, (tail.window?.minSeq ?? 1) - 1) };
  const first = await withSwarmReceiptProbe(job.serverId, () => handle.timeline.refetch({
    direction: "after", cursor, projection, limit: 100,
  }), signal, deadline - Date.now());
  return valid(first) && first.projection === projection && first.epoch === epoch && hasDispatchReceipt(first, job);
}

/** A missing queue item does not establish non-delivery: it may already have run. */
export async function probeSwarmDispatch(
  paseo: HostPaseoApi, job: DispatchReceipt, signal?: AbortSignal, timeoutMs: number = SWARM_DISPATCH_LEASES.probe,
): Promise<SwarmDispatchProbe> {
  try {
    const handle = paseo.agents.ref(job.preallocatedAgentId);
    if (handle.address.serverId !== job.serverId) return { status: "unknown" };
    const result = await withSwarmReceiptProbe(job.serverId, () => handle.refresh(), signal, timeoutMs);
    if (result === null) return { status: "missing" };
    if (result.agent?.id !== job.preallocatedAgentId) return { status: "unknown" };
    const queue = await withSwarmReceiptProbe(job.serverId, () => handle.queue.list({ timeout: timeoutMs }), signal, timeoutMs)
      .catch(() => null);
    const queued = (Array.isArray(queue?.items) && queue.items.some(item => item.id === job.initialMessageId)) ||
      await confirmedOnTimeline(handle, job, signal, timeoutMs).catch(() => false);
    if (!queued && !Array.isArray(queue?.items)) return { status: "unknown" };
    return { status: "found", agent: result.agent, handle, queued };
  } catch {
    return { status: "unknown" };
  }
}

// Paseo 0.23.2 marks most workspace failures uncertain, even when resolving
// checkout intent or a source branch failed before worktree creation.
export const workspaceCreationRefusals: ReadonlyMap<string, string> = new Map([
  ["unknown_branch", "UNKNOWN_BRANCH"],
  ["branch_already_checked_out", "BRANCH_ALREADY_CHECKED_OUT"],
  ["missing_checkout_target", "MISSING_CHECKOUT_TARGET"],
  ["directory_not_found", "DIRECTORY_NOT_FOUND"],
  ["source_required", "SOURCE_REQUIRED"],
]);

export function workspaceCreationRefusal(
  event: { failedStage?: string; errorCode?: string; error: string | null; outcomeUnknown?: boolean; workspace?: unknown },
  refName?: string,
) {
  if (event.workspace || event.failedStage !== "workspace" || !event.errorCode) return;
  const { errorCode } = event;
  // For these two codes creation/index.js checks whether the resource already exists.
  if (event.outcomeUnknown && (errorCode === "directory_not_found" || errorCode === "source_required")) return;
  // branch-off resolves the exact ref before provisioning and throws a plain Error.
  if (errorCode === "unknown" && refName && event.error === "Base branch not found: " + refName.trim()) {
    return "BASE_BRANCH_NOT_FOUND";
  }
  return workspaceCreationRefusals.get(errorCode);
}

/** Only an affirmative refusal, never a transport error, permits compensation. */
export function swarmCreationRefusal(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return;
  const failure = error as { code?: unknown; outcomeUnknown?: unknown };
  if (failure.outcomeUnknown || typeof failure.code !== "string") return;
  const code = failure.code.toUpperCase();
  if (["PERMISSION_DENIED", "INVALID_ARGUMENT", "PROVIDER_UNAVAILABLE", "MODE_CEILING_EXCEEDED",
    "MODE_CEILING_UNVERIFIED", "SETTINGS_CHANGED", "LEAD_CEILING_EXCEEDED", "MODE_REAPPROVAL_REQUIRED", "TOOL_DISABLED", "AGENT_CREATE_REJECTED",
    "AGENT_CREATE_FAILED", "WORKSPACE_CREATE_UNAUTHORIZED", "BRANCH_CONFLICT", "BRANCH_ALREADY_EXISTS"].includes(code)) {
    return code;
  }
}

export function swarmSendRefused(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const outcome = error as { code?: unknown; accepted?: unknown; outcomeUnknown?: unknown };
  if (outcome.outcomeUnknown || outcome.accepted === true) return false;
  return outcome.accepted === false || ["NOT_ACCEPTED", "NOT_ENQUEUED", "QUEUE_FULL", "RATE_LIMITED"]
    .includes(String(outcome.code).toUpperCase());
}
