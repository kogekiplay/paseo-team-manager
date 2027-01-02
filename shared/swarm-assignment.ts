import { z } from "zod";
import {
  aggregateSwarmPoolTask, compactedReviewError, currentSwarmSubmissions, hasUnsettledHelpers, MAX_SWARM_MESSAGE_CHARS, MAX_SWARM_TASKS,
  SwarmClaimSchema, SwarmDispatchIdentifierSchema, SwarmFeedbackSchema, swarmPoolWriteFields, swarmTaskConflict,
  swarmVersionConflict, writeSwarmPool,
  type SwarmActor, type SwarmBoard, type SwarmBoardError, type SwarmBoardWriteResult, type SwarmClaim,
  type SwarmParticipation, type SwarmTask,
} from "./swarm-board.ts";
import type { SwarmClaimContext } from "./swarm-claims.ts";
import {
  DEFAULT_SWARM_MAX_PARTICIPANTS, MAX_SWARM_PARTICIPATION_SUMMARY_CHARS, MAX_SWARM_SLOT_AUTO_RETRIES,
  resolveSwarmPoolPolicy, type ResolvedSwarmPoolPolicy,
} from "./swarm-mode.ts";
import {
  hasSwarmBatchConflict, matchesSwarmSeatCandidate, rejectSensitiveSwarmText, sanitizeSwarmReadableMessage,
  swarmWritePathsConflict, type SwarmConflictTask,
} from "./swarm-plan.ts";
import { matchesSwarmRunScope } from "./swarm-scope.ts";
import { managedPoolTask, propagateSwarmFailure, rankSwarmPoolTasks, type SwarmPoolCandidate } from "./swarm-task-pool.ts";
import { PoolWorkerSchema, type PoolWorker } from "./swarm-worker-pool.ts";

export { SwarmClaimSchema, type SwarmClaim };
export type Claim = SwarmClaim;

const id = SwarmDispatchIdentifierSchema;
const positive = z.int().positive();
const text = z.string().trim().min(1).max(MAX_SWARM_MESSAGE_CHARS).superRefine(rejectSensitiveSwarmText);
const target = { taskId: id, taskVersion: positive };
const claimTarget = { claimId: id, claimVersion: positive };
const workerKey = { workerId: id, workerEpoch: positive };
const takeInput = z.strictObject({
  ...swarmPoolWriteFields, ...workerKey, taskId: id.optional(), taskVersion: positive.optional(), slotId: id.optional(),
}).refine(input => input.taskId ? !!input.taskVersion : !input.slotId && !input.taskVersion);
const updateInput = z.strictObject({
  ...swarmPoolWriteFields, ...workerKey, ...claimTarget, status: z.enum(["in_progress", "blocked", "done", "submitted", "failed"]),
  progressNote: text.optional(), evidence: text.optional(), blocker: text.optional(), waitingOn: z.array(id).max(MAX_SWARM_TASKS).optional(),
  next: z.boolean().optional(),
}).superRefine((input, ctx) => {
  const done = input.status === "done" || input.status === "submitted";
  if (done && !input.evidence) ctx.addIssue({ code: "custom", path: ["evidence"], message: "done 需要 evidence，请填写验证结果。" });
  if (done && input.waitingOn?.length) ctx.addIssue({ code: "custom", path: ["waitingOn"], message: "完成时请清空 waitingOn。" });
  if (!done && input.next) ctx.addIssue({ code: "custom", path: ["next"], message: "仅 done 时可续领。" });
  if (input.status === "failed" && !input.blocker && !input.evidence) {
    ctx.addIssue({ code: "custom", path: ["blocker"], message: "failed 需要填写 blocker 或 evidence。" });
  }
  if (input.status === "blocked" && !input.blocker && !input.waitingOn?.length) {
    ctx.addIssue({ code: "custom", path: ["blocker"], message: "blocked 需要填写 blocker 或 waitingOn。" });
  }
});
const revokeInput = z.strictObject({ ...swarmPoolWriteFields, ...claimTarget, reason: text });
const settleInput = z.strictObject({
  ...swarmPoolWriteFields, ...target, settledClaimIds: z.array(id).min(1).max(DEFAULT_SWARM_MAX_PARTICIPANTS),
  settlementSummary: text,
});
const sendBackInput = z.strictObject({
  ...swarmPoolWriteFields, ...target, attempt: positive, slotId: id.optional(), feedback: SwarmFeedbackSchema,
});

// All identity, checkout and capability facts are supplied by the live host under
// the same coordinator lock as the board write. They are never worker arguments.
export interface SwarmAssignmentContext extends Omit<SwarmClaimContext, "workspaceId"> {
  worker: PoolWorker;
  workerCandidate?: number;
  workerEpoch: number;
  policy?: ResolvedSwarmPoolPolicy;
  verifiedWorktree?: boolean;
  preferredTaskId?: string;
  allowHandoff?: boolean;
  requiresVerification?: (task: SwarmTask, slot?: SwarmPoolCandidate["slot"]) => boolean;
}

type WorkerKey = z.output<typeof takeInput>;
type Update = z.output<typeof updateInput>;
type Terminal = SwarmClaim & { status: SwarmParticipation["status"] };

function boundWorker(board: SwarmBoard, actor: SwarmActor, context: SwarmAssignmentContext) {
  const { worker } = context;
  return PoolWorkerSchema.safeParse(worker).success && matchesSwarmRunScope(board, worker)
    && worker.agentId === actor.agentId && worker.roleId === actor.roleId
    && Number.isSafeInteger(context.workerEpoch) && context.workerEpoch > 0;
}

export function canUseSwarmWorkspace(board: SwarmBoard, { task }: SwarmPoolCandidate,
  context: Pick<SwarmAssignmentContext, "worker" | "workspaceIdentity" | "taskWorkspaces" | "verifiedWorktree">) {
  const { worker, workspaceIdentity = id => id } = context;
  const same = (id: string) => workspaceIdentity(id) === workspaceIdentity(worker.workspaceId);
  const required = context.taskWorkspaces?.get(task.taskId);
  if ((required && !same(required)) || (task.workspaceId && task.workspaceId !== worker.workspaceId)
    || board.returnedWorktrees?.some(tree => tree.workspaceId && same(tree.workspaceId))) return false;
  if (task.isolation !== "worktree") return true;
  if (!context.verifiedWorktree) return false;
  return !task.slots || (!board.claims?.some(c => c.taskId === task.taskId && same(c.workspaceId))
    && !task.participations?.some(p => same(p.workspaceId)));
}

function locked(board: SwarmBoard, { task, slot }: SwarmPoolCandidate, context: SwarmAssignmentContext) {
  const { worker, workspaceIdentity = id => id, caseInsensitive } = context;
  const workspaceId = workspaceIdentity(worker.workspaceId);
  const writePaths = (slot?.writePaths ?? task.writePaths).map(p => p.normalize("NFC"));
  const overlaps = (held: { workspaceId: string; path: string }) => workspaceIdentity(held.workspaceId) === workspaceId
    && writePaths.some(path => swarmWritePathsConflict(path, held.path.normalize("NFC"), caseInsensitive,
      context.pathTypes?.get(path)));
  if (board.fileClaims?.some(overlaps) || context.externalHolders?.some(h => h.serverId === board.serverId && overlaps(h))) return true;
  const active: SwarmConflictTask[] = [];
  for (const claim of board.claims ?? []) {
    const holder = board.tasks.find(t => t.taskId === claim.taskId)!;
    active.push({
      taskId: claim.taskId, resources: holder.resources, workspaceId: workspaceIdentity(claim.workspaceId),
      writePaths: claim.writePaths.map(p => p.normalize("NFC")),
    });
  }
  for (const other of board.tasks) {
    if (other.claimMode || !other.ownerAgentId || other.status === "done" || other.status === "failed") continue;
    const location = context.taskWorkspaces?.get(other.taskId) ?? other.workspaceId;
    active.push({
      taskId: other.taskId, resources: other.resources, workspaceId: location ? workspaceIdentity(location) : workspaceId,
      writePaths: other.writePaths.map(p => p.normalize("NFC")),
    });
  }
  return hasSwarmBatchConflict(active, [{ taskId: task.taskId, resources: task.resources, workspaceId, writePaths }], caseInsensitive);
}

function eligibility(board: SwarmBoard, candidate: SwarmPoolCandidate, context: SwarmAssignmentContext): SwarmBoardError | undefined {
  const { worker } = context;
  const { task, slot } = candidate;
  if ((slot?.roleId ?? task.roleId) !== worker.roleId ||
      !matchesSwarmSeatCandidate(slot ?? task, worker, context.workerCandidate)) return { ok: false, code: "ROLE_MISMATCH" };
  const parent = task.parentTaskId && board.tasks.find(t => t.taskId === task.parentTaskId);
  if (parent ? !parent.allowLeadSpawn || parent.parentTaskId || parent.cancelRequested ||
      parent.ownerAgentId !== worker.parentAgentId || parent.status === "failed" || parent.status === "done"
    : worker.parentAgentId !== board.rootCommanderId) return { ok: false, code: "UNAUTHORIZED" };
  if (task.returnedBy === worker.agentId || task.participations?.some(p =>
    p.status === "revoked" && p.slotId === slot?.slotId && p.taskAttempt === task.attempt && p.workerId === worker.workerId)) {
    return { ok: false, code: "RETURNED_OWNER_EXCLUDED" };
  }
  if (currentSwarmSubmissions(task).some(p => p.workerId === worker.workerId) ||
    board.claims?.some(c => c.taskId === task.taskId && c.workerId === worker.workerId)) {
    return { ok: false, code: "WORKER_BUSY", hint: "你已参与该任务，请等待其他成员提交，或领取其他任务。" };
  }
  try {
    if (!canUseSwarmWorkspace(board, candidate, context) || context.requiresVerification?.(task, slot)) {
      return { ok: false, code: "VERIFICATION_REQUIRED" };
    }
    if (context.indexAvailable === false && (slot?.writePaths ?? task.writePaths).length) {
      return { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" };
    }
    if (locked(board, candidate, context)) return { ok: false, code: "FILE_CLAIM_CONFLICT" };
  } catch {
    // A host unable to resolve the next checkout must not abort the old submission.
    return { ok: false, code: "VERIFICATION_REQUIRED" };
  }
}

// A fresh context rotates the epoch. Pulls and pool maintenance share the durable counter across restarts.
export function reachedSwarmClaimLimit(board: SwarmBoard, workerId: string, workerEpoch: number, limit: number) {
  let count = 0;
  for (const task of board.tasks) {
    for (const entry of task.participations ?? []) {
      if (entry.workerId === workerId && entry.workerEpoch === workerEpoch) count++;
      if (count >= limit) return true;
    }
  }
  return false;
}

function take(board: SwarmBoard, data: WorkerKey, context: SwarmAssignmentContext, revision: number, handoff = false) {
  const { actor, workerId, workerEpoch, nowMs, taskId, taskVersion, slotId } = data;
  const { worker, policy = resolveSwarmPoolPolicy() } = context;
  if (board.status !== "active") return { ok: false, code: "RUN_DRAINING" } as const;
  if (!policy.poolEnabled || !boundWorker(board, actor, context) || worker.workerId !== workerId || context.workerEpoch !== workerEpoch) {
    return { ok: false, code: "UNAUTHORIZED" } as const;
  }
  if ((!handoff && worker.state !== "idle") || board.claims?.some(c =>
    c.workerId === workerId && c.workerEpoch === workerEpoch || c.agentId === actor.agentId)) {
    return { ok: false, code: "WORKER_BUSY" } as const;
  }
  if (reachedSwarmClaimLimit(board, workerId, workerEpoch, policy.maxConsecutiveClaims)) {
    return { ok: false, code: "CLAIM_LIMIT_EXCEEDED", hint: "当前工人已达连续认领上限，请等待调度器轮换工人。" } as const;
  }
  if (taskId) {
    const current = board.tasks.find(t => t.taskId === taskId);
    if (!current?.claimMode) return { ok: false, code: "TASK_NOT_FOUND" } as const;
    if (current.version !== taskVersion) return { ok: false, code: "VERSION_CONFLICT" } as const;
  }
  let issue: SwarmBoardError | undefined;
  const candidates = rankSwarmPoolTasks(board, nowMs, taskId ? undefined : actor.roleId);
  if (!taskId && !handoff && context.preferredTaskId) {
    const preferred = ({ task }: SwarmPoolCandidate) => Number(task.taskId === context.preferredTaskId);
    candidates.sort((a, b) => preferred(b) - preferred(a));
  }
  for (const candidate of candidates) {
    const { task, slot } = candidate;
    if ((taskId && task.taskId !== taskId) || (slotId && slot?.slotId !== slotId)) continue;
    const error = eligibility(board, candidate, context);
    if (error) {
      if (handoff && (error.code === "VERIFICATION_REQUIRED" || error.code === "CLAIM_INDEX_UNAVAILABLE")) return error;
      issue ??= error;
      continue;
    }
    if (handoff && task.isolation === "worktree" && !task.workspaceId && !context.taskWorkspaces?.has(task.taskId)) {
      return { ok: false, code: "VERIFICATION_REQUIRED" } as const;
    }
    const claim: SwarmClaim = {
      claimId: "claim-" + revision, taskId: task.taskId, taskAttempt: task.attempt,
      slotId: slot?.slotId ?? "exclusive", slotAttempt: slot?.slotAttempt ?? task.attempt,
      workerId, workerEpoch, agentId: actor.agentId, roleId: actor.roleId, version: 1, status: "claimed",
      claimedAtMs: nowMs, lastProgressAtMs: null, workspaceId: worker.workspaceId,
      writePaths: slot?.writePaths ?? task.writePaths, claimScopes: task.claimScopes ?? [],
      progressNote: null, evidence: null, blocker: null,
    };
    const claims = [...board.claims ?? [], claim];
    const updated: SwarmTask = { ...task, version: task.version + 1, updatedAtMs: nowMs };
    if (slot) {
      updated.slots = task.slots!.map(s => s === slot ? { ...s, claimId: claim.claimId } : s);
    } else {
      updated.ownerAgentId = claim.agentId;
      updated.claimedAtMs = nowMs;
    }
    const tasks = board.tasks.map(t => t === task ? aggregateSwarmPoolTask(updated, claims) : t);
    return {
      ok: true as const, patch: { tasks, claims },
      result: { claimId: claim.claimId, claimVersion: 1, taskId: task.taskId, taskVersion: updated.version, attempt: task.attempt },
    };
  }
  if (taskId && issue) return issue;
  return { ok: false, code: "NO_READY_TASK" } as const;
}

type Request<T> = Omit<T, "workerId" | "workerEpoch">;
function binding(context: SwarmAssignmentContext) {
  return { workerId: context.worker.workerId, workerEpoch: context.workerEpoch };
}

export function claimSwarmPoolTask(board: SwarmBoard, input: Request<z.input<typeof takeInput>>, context: SwarmAssignmentContext) {
  const result = writeSwarmPool(board, "claim", takeInput, { ...input, ...binding(context) },
    (data, revision) => take(board, data, context, revision));
  if (!result.ok) return result;
  return { ...result, claim: result.board.claims?.find(c => c.claimId === result.receipt.claimId) ?? null };
}

function participationSummary(text: string) {
  return sanitizeSwarmReadableMessage(text, MAX_SWARM_PARTICIPATION_SUMMARY_CHARS);
}

function archive(task: SwarmTask, claim: Terminal, nowMs: number) {
  const { claimId, taskAttempt, slotId, slotAttempt, workerId, workerEpoch, agentId, roleId, workspaceId, version, status } = claim;
  const summary = participationSummary(claim.evidence ?? claim.blocker ?? status);
  const entry: SwarmParticipation = {
    claimId, taskAttempt, slotId, slotAttempt, workerId, workerEpoch, agentId, roleId, workspaceId,
    version, status, summary, updatedAtMs: nowMs,
  };
  task.participations = [...task.participations ?? [], entry];
}

// Close other seats in the same transaction as settlement. The archived binding
// still authenticates a late result, but can no longer write or count for quorum.
function closeSeats(task: SwarmTask, claims: SwarmClaim[], nowMs: number) {
  const revoked: string[] = [];
  for (const claim of claims) {
    if (claim.taskId !== task.taskId) continue;
    archive(task, { ...claim, status: "revoked", version: claim.version + 1 }, nowMs);
    revoked.push(claim.claimId);
  }
  return revoked;
}

function complete(task: SwarmTask, ids: string[], evidence: string) {
  task.status = "done";
  task.lastProgressAtMs = task.updatedAtMs;
  task.settledClaimIds = ids;
  task.evidence = evidence;
  task.settlementSummary = participationSummary(evidence);
  task.blocker = null;
  task.waitingOn = [];
  task.integrationStatus = task.isolation === "worktree" ? "pending_review" : "none";
}

function finish(task: SwarmTask, terminal: Terminal, remaining: SwarmClaim[]) {
  const active = remaining.filter(c => c.taskId === task.taskId);
  if (task.cancelRequested) {
    if (active.length) return aggregateSwarmPoolTask(task, remaining);
    task.dropped = true;
    task.status = "failed";
    task.waitingOn = [];
    task.blocker ??= "CANCELLED";
    return task;
  }
  if (!task.slots) {
    if (terminal.status === "submitted") complete(task, [terminal.claimId], terminal.evidence!);
    else {
      task.status = "failed";
      task.blocker = terminal.blocker ?? terminal.evidence ?? "CLAIM_FAILED";
      task.evidence = terminal.evidence;
      task.waitingOn = [];
    }
    return task;
  }
  if (terminal.status !== "submitted") {
    task.slots = task.slots.map(slot => {
      if (slot.claimId !== terminal.claimId || slot.retries >= MAX_SWARM_SLOT_AUTO_RETRIES) return slot;
      return { ...slot, claimId: null, slotAttempt: slot.slotAttempt + 1, retries: slot.retries + 1 };
    });
  }
  const valid = currentSwarmSubmissions(task);
  const required = task.settlement === "all" ? task.slots.length : task.quorum ?? 1;
  if (valid.length >= required && task.settlement !== "review") {
    const evidence = valid.map(p => p.summary).join(" | ");
    complete(task, valid.map(p => p.claimId), participationSummary(evidence));
    return task;
  }
  if (valid.length + active.length + task.slots.filter(s => !s.claimId).length < required) {
    task.status = "failed";
    task.blocker = "INSUFFICIENT_PARTICIPANTS";
    task.waitingOn = [];
    return task;
  }
  return aggregateSwarmPoolTask(task, remaining);
}

function changeSet(board: SwarmBoard, task: SwarmTask, active: SwarmClaim[], nowMs: number) {
  const closed = task.status === "done" || task.status === "failed";
  const revokedClaimIds = closed ? closeSeats(task, active, nowMs) : [];
  const claims = closed ? active.filter(c => c.taskId !== task.taskId) : active;
  const tasks = board.tasks.map(t => t.taskId === task.taskId ? task : t);
  if (task.status === "failed") propagateSwarmFailure(tasks, nowMs);
  const fileClaims = board.fileClaims?.filter(item => item.taskId !== task.taskId ||
    claims.some(c => c.taskId === item.taskId && c.agentId === item.ownerAgentId));
  return {
    ok: true as const, patch: { tasks, claims, ...(fileClaims && { fileClaims }) },
    result: { taskId: task.taskId, taskVersion: task.version, attempt: task.attempt, ...(revokedClaimIds.length && { revokedClaimIds }) },
  };
}

function terminate(board: SwarmBoard, current: SwarmTask, terminal: Terminal, nowMs: number) {
  const task = {
    ...current, version: current.version + 1, lastProgressAtMs: nowMs, updatedAtMs: nowMs, progressNote: terminal.progressNote,
  };
  archive(task, terminal, nowMs);
  const remaining = board.claims!.filter(c => c.claimId !== terminal.claimId);
  const changed = changeSet(board, finish(task, terminal, remaining), remaining, nowMs);
  return {
    ...changed, result: { ...changed.result, claimId: terminal.claimId, claimVersion: terminal.version, nextClaimId: null as string | null },
  };
}

function archiveLate(board: SwarmBoard, data: Update, revision: number) {
  const task = board.tasks.find(t => t.participations?.some(p => p.claimId === data.claimId));
  const previous = task?.participations?.find(p => p.claimId === data.claimId);
  if (!previous || !task) return { ok: false, code: "CLAIM_NOT_FOUND" } as const;
  if (previous.agentId !== data.actor.agentId || previous.workerId !== data.workerId || previous.workerEpoch !== data.workerEpoch
    || previous.roleId !== data.actor.roleId) return { ok: false, code: "UNAUTHORIZED" } as const;
  if (data.claimVersion > previous.version) {
    return { ok: false, code: "VERSION_CONFLICT", retry: "read", hint: "该认领已归档。请 read 核对当前认领，补交旧结果时使用原认领版本。" } as const;
  }
  // Once the closing receipt expires, an old terminal CAS could otherwise be
  // accepted again as a late proposal after a send_back or a slot retry.
  const expired = previous.status !== "revoked" && data.claimVersion < previous.version &&
      !Object.values(board.poolOperationDigests ?? {}).some(receipt =>
        receipt.claimId === data.claimId && receipt.claimVersion === previous.version);
  if (expired || task.lateProposals.some(item => item.claimId === data.claimId &&
      item.evidence === (data.evidence ?? null) && item.blocker === (data.blocker ?? null))) {
    return { ok: false, code: "VERSION_CONFLICT", retry: "no", hint: "这次提交已经处理过，不用重发，请 read 核对任务状态" } as const;
  }
  if (!(data.status === "done" || data.status === "submitted" || data.status === "failed") ||
    (previous.status !== "revoked" && previous.taskAttempt === task.attempt &&
      (!task.slots || task.slots.some(s => s.claimId === previous.claimId)))) {
    return { ok: false, code: "INVALID_TRANSITION" } as const;
  }
  const proposal: SwarmTask["lateProposals"][number] = {
    authorAgentId: data.actor.agentId, attempt: previous.taskAttempt, claimId: previous.claimId,
    evidence: data.evidence ?? null, blocker: data.blocker ?? null, status: data.status === "failed" ? "failed" : "done",
    createdAtMs: data.nowMs, revision,
  };
  const updated = { ...task, lateProposals: [...task.lateProposals, proposal] };
  return {
    ok: true as const, patch: { tasks: board.tasks.map(t => t === task ? updated : t) },
    result: { taskId: task.taskId, taskVersion: task.version, claimId: data.claimId, lateProposal: true },
  };
}

function progress(board: SwarmBoard, task: SwarmTask, claim: SwarmClaim, data: Update) {
  if (task.cancelRequested) {
    return { ok: false, code: "INVALID_TRANSITION" } as const;
  }
  const updated: SwarmClaim = {
    ...claim, version: claim.version + 1, lastProgressAtMs: data.nowMs, progressNote: data.progressNote ?? claim.progressNote,
    waitingOn: data.waitingOn ?? [], status: data.status === "blocked" ? "blocked" : "in_progress",
    blocker: data.status === "blocked" ? data.blocker ?? null : null, evidence: data.evidence ?? claim.evidence,
  };
  const claims = board.claims!.map(c => c === claim ? updated : c);
  const next = aggregateSwarmPoolTask({
    ...task, version: task.version + 1, updatedAtMs: data.nowMs, lastProgressAtMs: data.nowMs, progressNote: updated.progressNote,
  }, claims);
  return {
    ok: true as const, patch: { tasks: board.tasks.map(t => t === task ? next : t), claims },
    result: { taskId: task.taskId, taskVersion: next.version, claimId: claim.claimId, claimVersion: updated.version },
  };
}

function update(board: SwarmBoard, data: Update, context: SwarmAssignmentContext, revision: number, allowNext: boolean) {
  if (!boundWorker(board, data.actor, context)) return { ok: false, code: "UNAUTHORIZED" } as const;
  const claim = board.claims?.find(c => c.claimId === data.claimId);
  if (!claim) return archiveLate(board, data, revision);
  const { assignment, state } = context.worker;
  if (!["idle", "assigned", "working", "blocked"].includes(state) ||
    (assignment && (assignment.taskId !== claim.taskId || assignment.attempt !== claim.taskAttempt))) {
    return { ok: false, code: "UNAUTHORIZED" } as const;
  }
  if (claim.agentId !== data.actor.agentId || claim.workerId !== data.workerId || claim.workerEpoch !== data.workerEpoch
    || claim.roleId !== data.actor.roleId || claim.workspaceId !== context.worker.workspaceId) {
    return { ok: false, code: "UNAUTHORIZED" } as const;
  }
  if (claim.version !== data.claimVersion) return swarmVersionConflict("claimVersion", claim.version, claim.status);
  const task = board.tasks.find(t => t.taskId === claim.taskId)!;
  if (data.status === "blocked" || data.status === "in_progress") {
    if (board.status !== "active" && data.status !== "blocked") return { ok: false, code: "RUN_DRAINING" } as const;
    return progress(board, task, claim, data);
  }
  if (data.status !== "failed" && !task.cancelRequested) {
    if (hasUnsettledHelpers(board, task)) return { ok: false, code: "ACTIVE_HELPERS" } as const;
    if (task.needsContractReview || claim.waitingOn?.some(id => board.tasks.some(t => t.taskId === id && t.status !== "done"))) {
      return { ok: false, code: "UNMET_DEPENDENCY" } as const;
    }
  }
  const terminal: Terminal = {
    ...claim, status: task.cancelRequested ? "revoked" : data.status === "failed" ? "failed" : "submitted",
    version: claim.version + 1, lastProgressAtMs: data.nowMs, progressNote: data.progressNote ?? claim.progressNote,
    evidence: data.evidence ?? null, blocker: data.blocker ?? null,
  };
  const changed = terminate(board, task, terminal, data.nowMs);
  if (!allowNext || !data.next || terminal.status !== "submitted" || board.status !== "active") return changed;
  const next = take({ ...board, ...changed.patch }, {
    actor: data.actor, operationId: data.operationId, nowMs: data.nowMs, ...binding(context),
  }, context, revision, true);
  if (!next.ok) return changed;
  return {
    ...changed, patch: { ...changed.patch, ...next.patch }, result: { ...changed.result, nextClaimId: next.result.claimId },
  };
}

export function updateSwarmClaim(board: SwarmBoard, input: Request<z.input<typeof updateInput>>, context: SwarmAssignmentContext) {
  const commit = (allowNext: boolean) => writeSwarmPool(board, "update_claim", updateInput, { ...input, ...binding(context) },
    (data, revision) => update(board, data, context, revision, allowNext));
  const allowNext = context.allowHandoff !== false && !!input.next;
  let result = commit(allowNext);
  // If only the handoff exceeded the byte budget, publish just the original
  // submission under the same operation ID. Neither draft has been committed.
  if (!result.ok && allowNext && result.code === "SNAPSHOT_TOO_LARGE") result = commit(false);
  if (!result.ok) return result;
  return { ...result, next: result.board.claims?.find(c => c.claimId === result.receipt.nextClaimId) ?? null };
}

export function revokeSwarmClaim(board: SwarmBoard, input: z.input<typeof revokeInput>): SwarmBoardWriteResult {
  return writeSwarmPool(board, "revoke_claim", revokeInput, input, data => {
    if (data.actor.agentId !== board.rootCommanderId) return { ok: false, code: "UNAUTHORIZED" };
    const claim = board.claims?.find(c => c.claimId === data.claimId);
    if (!claim) return { ok: false, code: "CLAIM_NOT_FOUND" };
    if (claim.version !== data.claimVersion) return { ok: false, code: "VERSION_CONFLICT" };
    const task = board.tasks.find(t => t.taskId === claim.taskId)!;
    return terminate(board, task, {
      ...claim, status: "revoked", version: claim.version + 1, blocker: data.reason, lastProgressAtMs: data.nowMs,
    }, data.nowMs);
  });
}

export function settleSwarmTask(board: SwarmBoard, input: z.input<typeof settleInput>): SwarmBoardWriteResult {
  return writeSwarmPool(board, "settle_task", settleInput, input, data => {
    const managed = managedPoolTask(board, data);
    if (!managed.ok) return managed;
    const { task } = managed;
    const valid = currentSwarmSubmissions(task);
    const selected = new Set(data.settledClaimIds);
    if (task.settlement !== "review" || task.status === "done" || task.status === "failed" ||
      selected.size !== data.settledClaimIds.length || selected.size < (task.quorum ?? 1)
      || valid.filter(p => selected.has(p.claimId) && p.agentId !== data.actor.agentId).length !== selected.size) {
      return { ok: false, code: "REVIEW_NOT_ALLOWED" };
    }
    if (hasUnsettledHelpers(board, task)) return { ok: false, code: "ACTIVE_HELPERS" };
    if (task.needsContractReview) return { ok: false, code: "UNMET_DEPENDENCY" };
    const updated = { ...task, version: task.version + 1, updatedAtMs: data.nowMs };
    complete(updated, data.settledClaimIds, data.settlementSummary);
    return changeSet(board, updated, board.claims ?? [], data.nowMs);
  });
}

export function sendBackSwarmPoolTask(board: SwarmBoard, input: z.input<typeof sendBackInput>): SwarmBoardWriteResult {
  return writeSwarmPool(board, "send_back", sendBackInput, input, data => {
    const managed = managedPoolTask(board, data);
    if (!managed.ok) return managed;
    const { task } = managed;
    if (task.attempt !== data.attempt) return swarmTaskConflict(task);
    if (task.integrationStatus === "accepted" || task.integrationStatus === "merged") {
      return { ok: false, code: "REVIEW_ALREADY_INTEGRATED" };
    }
    const compacted = compactedReviewError(task);
    if (compacted) return compacted;
    if (hasUnsettledHelpers(board, task)) return { ok: false, code: "ACTIVE_HELPERS" };
    const dependentTaskIds = board.tasks.filter(t => t.dependsOn.includes(task.taskId)
      && (t.status !== "pending" || t.attempt > 1 || t.participations?.length)).map(t => t.taskId);
    if (dependentTaskIds.length) return { ok: false, code: "DEPENDENT_ALREADY_STARTED", dependentTaskIds };
    const { slotId, feedback, nowMs } = data;
    const selected = currentSwarmSubmissions(task).filter(p => !slotId || p.slotId === slotId);
    if (!selected.length || selected.some(p => p.agentId === data.actor.agentId)
      || slotId && !task.slots || !slotId && board.claims?.some(c => c.taskId === task.taskId)) {
      return { ok: false, code: "REVIEW_NOT_ALLOWED" };
    }
    const { settledClaimIds, settlementSummary, claimedAtMs, ...prior } = task;
    const updated: SwarmTask = {
      ...prior, status: "pending", ownerAgentId: null, integrationStatus: "none", version: task.version + 1,
      lastProgressAtMs: null, updatedAtMs: nowMs, waitingOn: [], progressNote: null, evidence: null, blocker: null,
    };
    if (!slotId) {
      updated.previousOwnerAgentIds = [...task.previousOwnerAgentIds, task.ownerAgentId];
      updated.attempt++;
    }
    if (task.slots) {
      updated.slots = task.slots.map(slot => slotId && slotId !== slot.slotId ? slot : {
        ...slot, slotAttempt: slotId ? slot.slotAttempt + 1 : 1, claimId: null, retries: 0, feedback,
      });
    } else {
      const returnedBy = task.ownerAgentId!;
      const reviewedBy = data.actor.agentId;
      updated.returnedBy = returnedBy;
      updated.reviewedBy = reviewedBy;
      updated.feedback = feedback;
      updated.reviewHistory = [...task.reviewHistory ?? [], {
        returnedBy, reviewedBy, attempt: task.attempt, feedback, returnedAtMs: nowMs, previousEvidence: selected[0].summary,
      }].slice(-8);
    }
    const active = board.claims ?? [];
    return changeSet(board, aggregateSwarmPoolTask(updated, active), active, nowMs);
  });
}
