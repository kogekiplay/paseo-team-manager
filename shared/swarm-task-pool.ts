import { z } from "zod";
import {
  buildPendingSwarmTask, hasUnsettledHelpers, MAX_SWARM_TASKS, mayManage,
  readySwarmPoolTask, revokeSwarmTaskClaims, SwarmDispatchIdentifierSchema, SwarmFeedbackSchema, swarmPoolWriteFields,
  SwarmTaskInputSchema, swarmTaskConflict, swarmVersionConflict, writeSwarmPool, type SwarmActor, type SwarmBoard, type SwarmBoardError,
  type SwarmClaim, type SwarmSlot, type SwarmTask,
} from "./swarm-board.ts";
import { checkSwarmBriefPlan, withinSwarmBriefScope } from "./swarm-brief.ts";
import {
  DEFAULT_SWARM_MAX_POSTING_DEPTH, DEFAULT_SWARM_MAX_WORKER_POSTS, DEFAULT_SWARM_TASK_PRIORITY,
  MAX_SWARM_ORIGIN_TASK_POSTS, MAX_SWARM_PENDING_PROPOSALS, MAX_SWARM_PLAN_BATCH, MAX_SWARM_RUN_WORKER_POSTS,
  MAX_SWARM_TASK_PRIORITY, MAX_SWARM_WORKER_POST_BATCH, MIN_SWARM_TASK_PRIORITY, resolveSwarmPoolPolicy,
  type ResolvedSwarmPoolPolicy,
} from "./swarm-mode.ts";
import { expandSwarmPlanInput, SwarmPlanTaskSchema, type ExpandedSwarmTask, type SwarmPlanTaskSpec } from "./swarm-plan.ts";

const id = SwarmDispatchIdentifierSchema;
const taskTarget = { taskId: id, taskVersion: z.int().positive() };
const specSchema = z.preprocess(value => {
  if (value && typeof value === "object" && "parentTaskId" in value && value.parentTaskId === null) {
    const { parentTaskId, ...root } = value;
    return root;
  }
  return value;
}, SwarmPlanTaskSchema.safeExtend({ baseRef: id.optional(), workspaceId: id.nullish() }));
const batch = z.array(specSchema).min(1).max(MAX_SWARM_PLAN_BATCH);
const enqueueInput = z.strictObject({ ...swarmPoolWriteFields, tasks: batch });
const postInput = z.strictObject({
  ...swarmPoolWriteFields, claimId: id, claimVersion: z.int().positive(),
  tasks: batch.max(MAX_SWARM_WORKER_POST_BATCH), waitForTasks: z.boolean().optional(),
});
const splitInput = z.strictObject({ ...swarmPoolWriteFields, ...taskTarget, tasks: batch.min(2) });
const priorityInput = z.strictObject({
  ...swarmPoolWriteFields, ...taskTarget, slotId: id.optional(),
  priority: z.int().min(MIN_SWARM_TASK_PRIORITY).max(MAX_SWARM_TASK_PRIORITY),
});
const decisionInput = z.strictObject({ ...swarmPoolWriteFields, ...taskTarget, reason: SwarmFeedbackSchema.optional() });
// Host exit evidence can change on replay and is excluded from the command fingerprint.
const cancelInput = decisionInput.extend({ ownerExited: z.boolean().optional() })
  .transform(({ ownerExited, ...data }) => ({ ...data, confirmedOwnerExited: ownerExited }));
type PoolTaskInput = SwarmPlanTaskSpec & { parentTaskId?: string | null; workspaceId?: string | null; baseBranch?: string };
type WithTasks<T> = Omit<T, "tasks"> & { tasks: readonly PoolTaskInput[] };
type Batch = z.output<typeof enqueueInput>;
type Policy = ResolvedSwarmPoolPolicy;
type CandidateModelResolver = (roleId: string, candidate: number) => SwarmTask["candidateModel"];

export const SWARM_AGING_INTERVAL_MS = 60_000;

export interface SwarmPoolCandidate {
  task: SwarmTask;
  slot?: SwarmSlot;
  effectivePriority: number;
}

// A blocked participant keeps its own seat. Other participants can still join.
export function rankSwarmPoolTasks(board: SwarmBoard, nowMs: number, roleId?: string): SwarmPoolCandidate[] {
  if (board.status !== "active") return [];
  const candidates: SwarmPoolCandidate[] = [];
  for (const task of board.tasks) {
    if (!readySwarmPoolTask(board, task)) continue;
    const age = Math.floor(Math.max(0, nowMs - task.createdAtMs) / SWARM_AGING_INTERVAL_MS);
    for (const slot of task.slots ?? [undefined]) {
      if (slot?.claimId || (roleId && (slot?.roleId ?? task.roleId) !== roleId)) continue;
      const effectivePriority = Math.min(MAX_SWARM_TASK_PRIORITY, (slot?.priority ?? task.priority!) + age);
      candidates.push({ task, slot, effectivePriority });
    }
  }
  return candidates.sort((a, b) => b.effectivePriority - a.effectivePriority || a.task.enqueueSeq! - b.task.enqueueSeq!);
}

function makeTask(board: SwarmBoard, spec: ExpandedSwarmTask, input: Batch["tasks"][number],
  nowMs: number, enqueueSeq: number, policy: Policy): SwarmTask | undefined {
  const { priority = DEFAULT_SWARM_TASK_PRIORITY, claimMode = "exclusive",
    maxParticipants, slots, settlement, quorum, candidate, ...fields } = spec;
  const parsed = SwarmTaskInputSchema.safeParse({
    ...fields, ...(claimMode === "exclusive" && { candidate }), workspaceId: input.workspaceId, parentTaskId: input.parentTaskId,
  });
  if (!parsed.success || (spec.existingWorkspaceId && input.workspaceId && input.workspaceId !== spec.existingWorkspaceId)) return;
  const task: SwarmTask = {
    ...buildPendingSwarmTask(board, parsed.data, nowMs), claimMode, priority, enqueueSeq,
    approvalState: "approved", postingDepth: 0,
  };
  if (claimMode === "collaborative") {
    const count = maxParticipants ?? slots?.length ?? policy.maxParticipants;
    if (count > policy.maxParticipants || (quorum ?? 1) > count || task.isolation === "worktree" && task.workspaceId) return;
    task.maxParticipants = count;
    task.settlement = settlement ?? "all";
    if (quorum !== undefined) task.quorum = quorum;
    task.slots = Array.from({ length: count }, (_, index) => {
      const slot = slots?.[index];
      const slotCandidate = slot?.candidate ?? candidate ?? 1;
      return {
        slotId: "slot-" + (index + 1), slotAttempt: 1, roleId: slot?.roleId ?? task.roleId, retries: 0,
        ...(slotCandidate > 1 && { candidate: slotCandidate }),
        priority, claimId: null, ...(slot?.goal && { goal: slot.goal }),
        ...(slot?.writePaths && { writePaths: [...slot.writePaths] }),
      };
    });
  }
  return task;
}

function safeTransfer(task: SwarmTask, claim: SwarmClaim) {
  if (task.isolation === "worktree" || task.branchName || task.baseRef || task.resources.length
    || task.parentTaskId || task.allowLeadSpawn || task.workspaceId && task.workspaceId !== claim.workspaceId) return false;
  const paths = [...task.writePaths, ...task.claimScopes ?? []];
  if (!paths.length) return true;
  // Literal scopes and whole-subtree globs prove containment. Arbitrary
  // intersecting globs do not. No ambient permission follows from an empty list.
  const scopes = [...claim.claimScopes, ...claim.writePaths.map(path => path.replace(/\/\*\*$/, ""))
    .filter(path => !/[*?[\]{}]/.test(path))];
  return !!scopes.length && withinSwarmBriefScope({ writePaths: scopes }, task, false);
}

interface Posting {
  origin: SwarmTask;
  claim: SwarmClaim;
  propose: boolean;
  wait: boolean;
}

// Every accepted post leaves a task, including rejected proposals and cancelled
// work. This durable ledger survives receipt eviction, worker rotation and retry.
function withinQuotas(board: SwarmBoard, incoming: SwarmTask[], { origin, claim }: Posting, policy: Policy) {
  const posts = [...board.tasks.filter(t => t.originClaimId), ...incoming];
  return posts.length <= MAX_SWARM_RUN_WORKER_POSTS
    && posts.filter(t => t.postedByWorkerId === claim.workerId).length <= Math.min(policy.maxWorkerPosts, DEFAULT_SWARM_MAX_WORKER_POSTS)
    && posts.filter(t => t.originTaskId === origin.taskId).length <= MAX_SWARM_ORIGIN_TASK_POSTS
    && posts.filter(t => t.approvalState === "proposed" && t.status === "pending").length <= MAX_SWARM_PENDING_PROPOSALS
    && (origin.postingDepth ?? 0) + 1 <= Math.min(policy.maxPostingDepth, DEFAULT_SWARM_MAX_POSTING_DEPTH);
}

function admittedBatch(board: SwarmBoard, data: Batch, policy: Policy, options: {
  posting?: Posting; split?: SwarmTask; resolveCandidateModel?: CandidateModelResolver;
}) {
  const { posting, split, resolveCandidateModel } = options;
  const { actor, nowMs } = data;
  if (board.status !== "active") return { ok: false, code: "RUN_DRAINING" } as const;
  if (!policy.poolEnabled) return { ok: false, code: "UNAUTHORIZED" } as const;
  const gate = checkSwarmBriefPlan(board.brief, board);
  if (!gate.ok) return gate;
  if (board.tasks.length + data.tasks.length > MAX_SWARM_TASKS) return { ok: false, code: "TASK_LIMIT_EXCEEDED" } as const;
  let expanded: ExpandedSwarmTask[];
  try {
    expanded = expandSwarmPlanInput({ tasks: data.tasks.map(spec => ({
      ...spec, baseRef: spec.baseRef ?? spec.baseBranch,
      candidate: spec.candidate ?? (split?.roleId === spec.roleId ? split.candidate : undefined),
    })) });
  } catch {
    return { ok: false, code: "INVALID_TRANSITION", hint: "请核对 tasks 内任务是否重复，并检查写入范围和协作配置。" } as const;
  }
  let sequence = Math.max(0, ...board.tasks.map(task => task.enqueueSeq ?? 0));
  const incoming: SwarmTask[] = [];
  for (const [i, spec] of expanded.entries()) {
    const task = makeTask(board, spec, data.tasks[i], nowMs, ++sequence, policy);
    if (!task) return {
      ok: false, code: "INVALID_TRANSITION",
      hint: `请核对 tasks 第 ${i + 1} 项的工作区和协作配置，参与人数上限为 ${policy.maxParticipants}。`,
    } as const;
    for (const [index, seat] of (task.slots ?? [task]).entries()) {
      if (!seat.candidate || seat.candidate === 1) continue;
      const inherited = split?.roleId === seat.roleId && data.tasks[i].candidate === undefined &&
        spec.slots?.[index]?.candidate === undefined;
      if (inherited && split.candidateModel) {
        seat.candidateModel = split.candidateModel;
      } else if (resolveCandidateModel) {
        const model = resolveCandidateModel(seat.roleId, seat.candidate);
        if (!model) return { ok: false, code: "INVALID_TRANSITION" } as const;
        seat.candidateModel = { provider: model.provider, model: model.model };
      }
    }
    if (!withinSwarmBriefScope(board.brief, task)
      || task.slots?.some(slot => !withinSwarmBriefScope(board.brief, slot))) {
      return { ok: false, code: "BRIEF_SCOPE_VIOLATION" } as const;
    }
    if (split) task.dependsOn = [...new Set([...split.dependsOn, ...task.dependsOn])];
    if (posting) {
      const { claim, origin, propose } = posting;
      task.originTaskId = origin.taskId;
      task.originClaimId = claim.claimId;
      task.postedByAgentId = claim.agentId;
      task.postedByWorkerId = claim.workerId;
      task.postingDepth = (origin.postingDepth ?? 0) + 1;
      if (propose || !safeTransfer(task, claim)) task.approvalState = "proposed";
      if (task.isolation === "inherit") task.workspaceId ??= claim.workspaceId;
    } else if (actor.agentId !== board.rootCommanderId && (task.allowLeadSpawn || !mayManage(board, actor, task))) {
      return { ok: false, code: "UNAUTHORIZED" } as const;
    }
    incoming.push(task);
  }
  if (posting && !withinQuotas(board, incoming, posting, policy)) return { ok: false, code: "POSTING_LIMIT_EXCEEDED" } as const;
  const taskIds = incoming.map(task => task.taskId);
  const tasks = [...board.tasks, ...incoming];
  let claims = board.claims ?? [];
  if (split) {
    // The original ID remains the final aggregation task for every downstream dependency.
    tasks[tasks.indexOf(split)] = {
      ...split, dependsOn: taskIds, version: split.version + 1, updatedAtMs: nowMs,
    };
  }
  if (posting?.wait) {
    const { origin, claim } = posting;
    const waitingOn = [...new Set([...claim.waitingOn ?? [], ...taskIds])];
    claims = claims.map(c => c.claimId === claim.claimId
      ? { ...c, waitingOn, status: "blocked", version: c.version + 1, lastProgressAtMs: nowMs } : c);
    tasks[tasks.indexOf(origin)] = {
      ...origin, version: origin.version + 1, updatedAtMs: nowMs, lastProgressAtMs: nowMs,
      status: claims.some(c => c.taskId === origin.taskId && c.status !== "blocked") ? "in_progress" : "blocked",
      waitingOn: [...new Set([...origin.waitingOn, ...taskIds])],
    };
  }
  if (incoming.some(t => t.dependsOn.length)) propagateSwarmFailure(tasks, nowMs);
  return {
    ok: true as const, patch: { tasks, claims }, result: {
      taskIds, ...(split && { taskId: split.taskId, taskVersion: split.version + 1 }),
      ...(posting?.wait && { claimId: posting.claim.claimId, claimVersion: posting.claim.version + 1 }),
    },
  };
}

export function enqueueSwarmTasks(board: SwarmBoard, input: WithTasks<z.input<typeof enqueueInput>>,
  policy = resolveSwarmPoolPolicy(), resolveCandidateModel?: CandidateModelResolver) {
  return writeSwarmPool(board, "enqueue", enqueueInput, input,
    data => admittedBatch(board, data, policy, { resolveCandidateModel }));
}

function post(board: SwarmBoard, input: WithTasks<z.input<typeof postInput>>, policy: Policy, propose: boolean) {
  return writeSwarmPool(board, propose ? "propose_tasks" : "post_tasks", postInput, input, data => {
    const claim = board.claims?.find(c => c.claimId === data.claimId);
    const origin = board.tasks.find(t => t.taskId === claim?.taskId);
    if (!claim || !origin || origin.cancelRequested || claim.agentId !== data.actor.agentId
      || claim.roleId !== data.actor.roleId || policy.workerPosting === "off") return { ok: false, code: "UNAUTHORIZED" };
    if (claim.version !== data.claimVersion) return swarmVersionConflict("claimVersion", claim.version, claim.status);
    const posting = { origin, claim, propose: propose || policy.workerPosting === "propose", wait: !!data.waitForTasks };
    return admittedBatch(board, data, policy, { posting });
  });
}

export function postSwarmTasks(board: SwarmBoard, input: WithTasks<z.input<typeof postInput>>, policy = resolveSwarmPoolPolicy()) {
  return post(board, input, policy, false);
}

export function proposeSwarmTasks(board: SwarmBoard, input: WithTasks<z.input<typeof postInput>>, policy = resolveSwarmPoolPolicy()) {
  return post(board, input, policy, true);
}

export function managedPoolTask(
  board: SwarmBoard, data: { actor: SwarmActor; taskId: string; taskVersion: number },
  finishingCancellation = false,
): { ok: true; task: SwarmTask } | SwarmBoardError {
  if (board.status !== "active") return { ok: false, code: "RUN_DRAINING" };
  const task = board.tasks.find(t => t.taskId === data.taskId);
  if (!task?.claimMode) return { ok: false, code: "TASK_NOT_FOUND" };
  if (!mayManage(board, data.actor, task)) return { ok: false, code: "UNAUTHORIZED" };
  if (task.version !== data.taskVersion) return swarmTaskConflict(task);
  if (task.dropped || (task.cancelRequested && !finishingCancellation)) return { ok: false, code: "INVALID_TRANSITION" };
  return { ok: true, task };
}

export function splitSwarmTask(board: SwarmBoard, input: WithTasks<z.input<typeof splitInput>>,
  policy = resolveSwarmPoolPolicy(), resolveCandidateModel?: CandidateModelResolver) {
  return writeSwarmPool(board, "split_task", splitInput, input, data => {
    const managed = managedPoolTask(board, data);
    if (!managed.ok) return managed;
    const { task } = managed;
    if (task.status !== "pending" || task.approvalState !== "approved" || task.participations?.length || task.attempt > 1) {
      return { ok: false, code: "INVALID_TRANSITION", hint: "仅可拆分已批准、首次排队且无人参与的 pending 任务。" };
    }
    return admittedBatch(board, data, policy, { split: task, resolveCandidateModel });
  });
}

function edited(board: SwarmBoard, task: SwarmTask, nowMs: number) {
  const updated = { ...task, version: task.version + 1, updatedAtMs: nowMs };
  return {
    ok: true as const, patch: { tasks: board.tasks.map(t => t.taskId === task.taskId ? updated : t) },
    result: { taskId: task.taskId, taskVersion: updated.version },
  };
}

export function reprioritizeSwarmTask(board: SwarmBoard, input: z.input<typeof priorityInput>) {
  return writeSwarmPool(board, "reprioritize", priorityInput, input, data => {
    const managed = managedPoolTask(board, data);
    if (!managed.ok) return managed;
    const { task } = managed;
    const { slotId, priority, nowMs } = data;
    if (task.status === "failed" || task.status === "done") {
      return { ok: false, code: "INVALID_TRANSITION", hint: "任务已结束，请选择仍在排队的任务调整优先级。" };
    }
    if (!task.slots) {
      if (task.status !== "pending" || slotId) {
        return { ok: false, code: "INVALID_TRANSITION", hint: "独占任务仅在 pending 时可调整优先级。" };
      }
      return edited(board, { ...task, priority }, nowMs);
    }
    const eligible = (slot: SwarmSlot) => !slot.claimId && (!slotId || slot.slotId === slotId);
    if (!task.slots.some(eligible)) {
      return { ok: false, code: "INVALID_TRANSITION", hint: "协作任务只能调整尚未认领的席位，请 read 核对 slots。" };
    }
    const slots = task.slots.map(slot => eligible(slot) ? { ...slot, priority } : slot);
    return edited(board, { ...task, ...(!slotId && { priority }), slots }, nowMs);
  });
}

// Explicit dependencies fail transitively. A business wait by itself conveys
// neither cancellation nor ownership of the waiting task.
export function propagateSwarmFailure(tasks: SwarmTask[], nowMs: number) {
  const failed = new Set(tasks.filter(t => t.status === "failed" || t.cancelRequested).map(t => t.taskId));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [i, task] of tasks.entries()) {
      if (!task.claimMode || task.status !== "pending" || !task.dependsOn.some(id => failed.has(id))) continue;
      tasks[i] = {
        ...task, status: "failed", dropped: true, blocker: "DEPENDENCY_FAILED", waitingOn: [],
        version: task.version + 1, updatedAtMs: nowMs,
      };
      failed.add(task.taskId);
      changed = true;
    }
  }
  return tasks;
}

type TaskDecision = z.input<typeof decisionInput>;

function decide(board: SwarmBoard, input: TaskDecision, action: "approve_task" | "reject_task" | "cancel_task") {
  const schema = action === "cancel_task" ? cancelInput : decisionInput;
  return writeSwarmPool(board, action, schema, input, data => {
    const ownerExited = "confirmedOwnerExited" in data && data.confirmedOwnerExited === true;
    const managed = managedPoolTask(board, data, ownerExited);
    if (!managed.ok) return managed;
    const { task } = managed;
    if (task.status === "done" || task.status === "failed") return { ok: false, code: "INVALID_TRANSITION" };
    const next = { ...task };
    if (action !== "cancel_task") {
      if (task.approvalState !== "proposed" || task.postedByAgentId === data.actor.agentId) {
        return { ok: false, code: "REVIEW_NOT_ALLOWED" };
      }
      next.approvalState = action === "approve_task" ? "approved" : "rejected";
      if (action === "approve_task") return edited(board, next, data.nowMs);
    } else {
      if (hasUnsettledHelpers(board, task)) return { ok: false, code: "ACTIVE_HELPERS" };
      next.cancelRequested = true;
    }
    next.blocker = data.reason ?? (next.cancelRequested ? "CANCELLED" : "REJECTED");
    const claimed = board.claims?.some(c => c.taskId === task.taskId);
    if (!claimed || ownerExited) {
      next.status = "failed";
      next.dropped = true;
      next.waitingOn = [];
    }
    const change = claimed && ownerExited
      ? revokeSwarmTaskClaims(board, {
        ...next, ownerAgentId: null, claimedAtMs: null, version: task.version + 1, updatedAtMs: data.nowMs,
      }, "CANCELLED")
      : edited(board, next, data.nowMs);
    propagateSwarmFailure(change.patch.tasks!, data.nowMs);
    return action === "cancel_task" ? { ...change, result: { revokedClaimIds: [], ...change.result } } : change;
  });
}

export function cancelSwarmTask(board: SwarmBoard, input: z.input<typeof cancelInput>) {
  const result = decide(board, input, "cancel_task");
  return result.ok ? { ...result, revokedClaimIds: result.receipt.revokedClaimIds ?? [] } : result;
}

export function approveSwarmTask(board: SwarmBoard, input: TaskDecision) {
  return decide(board, input, "approve_task");
}

export function rejectSwarmTask(board: SwarmBoard, input: TaskDecision) {
  return decide(board, input, "reject_task");
}
