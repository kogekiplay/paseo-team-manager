import {
  currentSwarmSubmissions, isActiveSwarmClaim, isSwarmTaskReady, type SwarmBoard, type SwarmTask,
} from "../shared/swarm-board.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import {
  fitsSwarmCapacity, getSwarmReservationEffectiveExpiryMs, type SwarmAuthoritativeCapacity, type SwarmReservationLedger,
} from "../shared/swarm-capacity.ts";
import {
  SWARM_DOORBELL_LIMITS as limits, swarmMemberDeliveryKey, swarmRoutingDirectory, type SwarmRoutingMember,
} from "../shared/swarm-routing.ts";
import {
  isSwarmParentAlertUnsettled, isUnsettledAssignment, type SwarmRuntimePrivateState, type SwarmStallState,
} from "../shared/swarm-runtime-state.ts";
import { matchesSwarmRunScope } from "../shared/swarm-scope.ts";
import { rankSwarmPoolTasks } from "../shared/swarm-task-pool.ts";
import type { PoolWorker } from "../shared/swarm-worker-pool.ts";
import type { SwarmDoorbellAgentState } from "./swarm-doorbell.ts";
import { hasUnsettledParentAlerts, hasUnsettledPoolWorkers, hasUnsettledSwarmDispatch } from "./swarm-snapshot-compat.ts";

type StallMember = SwarmRoutingMember & SwarmDoorbellAgentState;

export interface SwarmStallInput extends Pick<SwarmRuntimePrivateState,
  "stallState" | "deliveryState" | "dispatchJobs" | "pendingNotifications" | "criticalAlerts" |
  "parentAlerts" | "parentAlertOverflows" | "capacityDeferrals" | "workerPool" | "assignmentOutbox" | "executionLeases"> {
  board: SwarmBoard;
  reservations: SwarmReservationLedger;
  busyCapacity?: SwarmAuthoritativeCapacity;
  /** Fresh, host-verified directory including the Commander. A failed refresh vetoes this evaluation. */
  members: readonly StallMember[];
  refreshFailed?: boolean;
  swarmActive: boolean;
  nowMs: number;
  activeTurnAgentIds: ReadonlySet<string>;
  pendingWakeupAgentIds: ReadonlySet<string>;
  desktopLockAgentIds?: ReadonlySet<string>;
  desktopQueueAgentIds?: ReadonlySet<string>;
  pausedAgentIds?: ReadonlySet<string>;
  /** The startup grace window and the dedicated exit notice own these interruptions. */
  exitingOwners?: ReadonlySet<string>;
  /** Business progress only. Do not pass the journal head or the snapshot write time. */
  lastProgressAtMs?: number;
  lastProgressEventSeq?: number;
}

export interface SwarmStallActor {
  agentId: string;
  reason: "directed_request" | "continue_work" | "dispatch_ready" | "unblock_task" | "review" | "stalled_lead" | "orphan_task";
  taskId?: string;
  claimId?: string;
  contractKey?: string;
}

export interface SwarmStallResult {
  actor: SwarmStallActor | null;
  triggerScheduler?: true;
  uiOnly?: boolean;
  stallState: SwarmStallState;
  nextDeadlineMs: number | null;
}

const dispatching = new Set(["staged", "provisioning", "workspace_ready", "creating", "bound", "queued", "outcome_unknown"]);
const terminal = (task: SwarmTask) => task.status === "done" || task.status === "failed";

export function isSwarmAgentBusy(state: SwarmDoorbellAgentState): boolean {
  return state.status !== "idle" || !!(state.isBusy || state.activeTurn || state.nextTurnPending ||
    state.pendingPermission || state.pendingPermissions?.length || state.pendingPermissionsCount ||
    state.waitingOn || state.localWaitingOn || state.queue.held || state.queue.items.length);
}

export function isAllSwarmTasksTerminal(board: SwarmBoard): boolean {
  return board.tasks.length > 0 && board.brief?.status !== "pending" && board.tasks.every(task =>
    (terminal(task) || !!task.dropped) && task.approvalState !== "proposed" &&
    !task.awaitingRedispatch && !task.needsContractReview);
}

export function isSwarmStallPauseConfirmed(state?: SwarmStallState): boolean {
  return !!state?.paused && (state.lastReminderAtMs !== null || state.reminderCount >= limits.maxStallReminders);
}

export function pauseSwarmReview(board: SwarmBoard, prior: SwarmStallState | undefined, nowMs: number): SwarmStallState {
  const state = prior ?? progress({ board, nowMs });
  return { ...state, paused: true, lastReminderAtMs: state.lastReminderAtMs ?? nowMs };
}

function progress(input: Pick<SwarmStallInput,
  "board" | "stallState" | "nowMs" | "lastProgressAtMs" | "lastProgressEventSeq">): SwarmStallState {
  const { board, stallState: prior } = input;
  // Messages, read receipts and peer_wake commits can update the Root independently of the work.
  let at = Math.max(board.createdAtMs, board.brief?.updatedAtMs ?? 0, input.lastProgressAtMs ?? 0);
  for (const task of board.tasks) {
    // Pool priority edits bump updatedAtMs without moving any seat's work clock.
    const changed = task.claimMode && !terminal(task) ? task.createdAtMs : task.updatedAtMs;
    at = Math.max(at, changed, task.claimedAtMs ?? 0, task.lastProgressAtMs ?? 0);
  }
  for (const claim of board.claims ?? []) at = Math.max(at, claim.lastProgressAtMs ?? claim.claimedAtMs);
  for (const contract of board.contracts) at = Math.max(at, contract.updatedAtMs);
  const seq = Math.max(input.lastProgressEventSeq ?? 0, prior?.lastProgressEventSeq ?? 0);
  if (prior && !board.poolProtocol && seq > prior.lastProgressEventSeq && input.lastProgressAtMs === undefined && at <= prior.lastProgressAtMs) {
    at = input.nowMs;
  }
  if (prior && at <= prior.lastProgressAtMs && (seq === prior.lastProgressEventSeq || board.poolProtocol)) {
    return { ...prior, lastProgressEventSeq: seq };
  }
  return {
    lastProgressAtMs: Math.max(at, prior?.lastProgressAtMs ?? 0), lastProgressEventSeq: seq,
    reminderCount: 0, lastReminderAtMs: null, paused: false,
  };
}

function canSchedule(input: SwarmStallInput, workers: readonly PoolWorker[]) {
  const { board, busyCapacity } = input;
  if (!workers.length || board.brief?.status === "pending") return false;
  for (const { task, slot } of rankSwarmPoolTasks(board, input.nowMs)) {
    const roleId = slot?.roleId ?? task.roleId;
    // A full pool needs its current owners to resume before an idle worker can take a seat.
    if (busyCapacity?.capacityKnown && !fitsSwarmCapacity(busyCapacity, roleId, 1)) continue;
    const parent = task.parentTaskId ? board.tasks.find(item => item.taskId === task.parentTaskId) : undefined;
    if (task.parentTaskId && (!parent?.allowLeadSpawn || parent.cancelRequested || terminal(parent))) continue;
    const submitted = currentSwarmSubmissions(task);
    if (task.settlement === "review" && submitted.length >= (task.quorum ?? 1)) continue;
    for (const worker of workers) {
      if (roleId !== worker.roleId || worker.parentAgentId !== (parent?.ownerAgentId ?? board.rootCommanderId)
        || task.returnedBy === worker.agentId || (task.workspaceId && task.workspaceId !== worker.workspaceId)
        || submitted.some(entry => entry.workerId === worker.workerId)
        || task.participations?.some(entry => entry.status === "revoked" && entry.workerId === worker.workerId &&
          entry.taskAttempt === task.attempt && entry.slotId === slot?.slotId)) continue;
      if (task.isolation === "worktree" && slot && (task.participations?.some(p => p.workspaceId === worker.workspaceId)
        || board.claims?.some(c => c.taskId === task.taskId && c.workspaceId === worker.workspaceId))) continue;
      // The scheduler revalidates capacity, physical checkout locks and live capabilities before assigning.
      return true;
    }
  }
  return false;
}

function chooseActor(
  input: SwarmStallInput, eligible: readonly StallMember[], stallState: SwarmStallState,
): SwarmStallActor | null {
  const { board, reservations, deliveryState } = input;
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const root = eligible.find(member => member.roleKind === "commander");
  const byAgent = new Map(eligible.map(member => [member.agentId, member]));
  const live = board.tasks.filter(task => !terminal(task) && !task.dropped);
  const requests = eligible.flatMap(member => {
    // A recovered cursor can outlive every task that generated its mentions.
    if (!live.length) return [];
    const cursor = deliveryState?.[swarmMemberDeliveryKey(member)];
    if (!cursor) return [];
    const seq = cursor.unreadRequestSeqs?.find(seq => seq > cursor.lastReadSeq) ?? cursor.firstUnreadRequestSeq;
    return seq && seq > cursor.lastReadSeq && seq <= cursor.lastNudgedSeq ? [{ member, seq }] : [];
  }).sort((a, b) => a.seq - b.seq);
  if (requests.length) {
    const { agentId, taskId } = requests[0].member;
    return { agentId, reason: "directed_request", ...(taskId && { taskId }) };
  }
  const ready = live.filter(task => task.status === "pending" && !task.awaitingRedispatch &&
    !task.waitingOn.length && !task.blocker && isSwarmTaskReady(board, task.taskId));
  const bound = new Map(reservations.filter(ticket => ticket.rootCommanderId === board.rootCommanderId &&
    ticket.runId === board.runId && ticket.generation === board.generation && ticket.status === "bound" &&
    tasks.get(ticket.taskId)?.attempt === (ticket.taskAttempt ?? 1)).map(ticket => [ticket.taskId, ticket.boundAgentId]));
  for (const task of ready) {
    const agentId = bound.get(task.taskId);
    const actor = agentId ? byAgent.get(agentId) : undefined;
    if (actor?.roleKind === "worker" && !task.ownerAgentId && actor.taskId === task.taskId) {
      return { agentId: actor.agentId, reason: "dispatch_ready", taskId: task.taskId };
    }
  }
  const claims = (board.claims ?? []).filter(isActiveSwarmClaim).sort((a, b) =>
    (a.lastProgressAtMs ?? a.claimedAtMs) - (b.lastProgressAtMs ?? b.claimedAtMs));
  for (const claim of claims) {
    const task = tasks.get(claim.taskId);
    const member = byAgent.get(claim.agentId);
    if (!task || task.needsContractReview || claim.waitingOn?.length || claim.blocker || claim.status === "blocked" ||
        member?.roleKind !== "worker" || member.claimId !== claim.claimId) continue;
    return { agentId: claim.agentId, reason: "continue_work", taskId: claim.taskId, claimId: claim.claimId };
  }
  for (const task of live) {
    if (task.claimMode || (task.status !== "claimed" && task.status !== "in_progress") ||
        task.waitingOn.length || task.blocker || task.needsContractReview || task.awaitingRedispatch) continue;
    const actor = task.ownerAgentId && byAgent.get(task.ownerAgentId);
    if (actor && actor.roleKind === "worker" && actor.taskId === task.taskId) {
      return { agentId: actor.agentId, reason: "continue_work", taskId: task.taskId };
    }
  }
  for (const task of live) {
    const lead = task.ownerAgentId && byAgent.get(task.ownerAgentId);
    if (lead && lead.roleKind === "lead" && lead.taskId === task.taskId &&
        board.tasks.some(child => child.parentTaskId === task.taskId && child.status === "done") &&
        !task.needsContractReview && !task.awaitingRedispatch && (task.status === "claimed" || task.status === "in_progress") &&
        !task.waitingOn.length && !task.blocker && !live.some(child => child.parentTaskId === task.taskId)) {
      return { agentId: lead.agentId, reason: "stalled_lead", taskId: task.taskId };
    }
  }
  if (!root) return null;
  if (isAllSwarmTasksTerminal(board)) {
    const review = { agentId: root.agentId, reason: "review" as const };
    // Preserve the usual review priority on timestamp ties. Older work belongs to a previous cycle.
    const candidates = [
      ...board.contracts.filter(contract => contract.status === "proposed"),
      ...board.tasks.filter(task => task.status === "failed" && !task.dropped),
      ...board.tasks.filter(task => task.integrationStatus === "pending_review"),
    ];
    const latest = candidates.filter(item => item.updatedAtMs >= stallState.lastProgressAtMs)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)[0];
    if (!latest) return review;
    return "contractKey" in latest ? { ...review, contractKey: latest.contractKey } : { ...review, taskId: latest.taskId };
  }
  if (board.brief?.status === "pending") return { agentId: root.agentId, reason: "review" };
  const proposal = board.contracts.find(contract => contract.status === "proposed");
  if (proposal) return { agentId: root.agentId, reason: "review", contractKey: proposal.contractKey };
  const failed = board.tasks.find(task => task.status === "failed" && !task.dropped);
  if (failed) return { agentId: root.agentId, reason: "review", taskId: failed.taskId };
  for (const task of board.tasks) {
    if (!task.needsContractReview && !task.awaitingRedispatch && task.integrationStatus !== "pending_review" &&
        task.approvalState !== "proposed" && !(task.settlement === "review" && !terminal(task) &&
          currentSwarmSubmissions(task).length >= (task.quorum ?? 1))) continue;
    return { agentId: root.agentId, reason: "review", taskId: task.taskId };
  }
  for (const task of ready) {
    if (bound.has(task.taskId)) continue;
    return { agentId: root.agentId, reason: "dispatch_ready", taskId: task.taskId };
  }
  const accepted = new Map(board.contracts.filter(c => c.status === "accepted").map(c => [c.contractKey, c.version]));
  for (const task of live) {
    if (task.status !== "blocked" || task.needsContractReview ||
        !task.dependsOn.every(id => tasks.get(id)?.status === "done") ||
        !task.contractRefs.every(ref => accepted.get(ref.contractKey) === ref.version) ||
        task.waitingOn.some(id => tasks.get(id)?.status !== "done" && !accepted.has(id))) continue;
    return { agentId: root.agentId, reason: "unblock_task", taskId: task.taskId };
  }
  const missingOwner = (id: string) => !byAgent.has(id) && !input.exitingOwners?.has(id);
  const orphan = live.find(task => (task.ownerAgentId && missingOwner(task.ownerAgentId)) ||
    claims.some(claim => claim.taskId === task.taskId && missingOwner(claim.agentId)) ||
    (task.parentTaskId && !eligible.some(member => member.taskId === task.parentTaskId)) ||
    task.dependsOn.some(id => tasks.get(id)?.status === "failed"));
  if (orphan) return { agentId: root.agentId, reason: "orphan_task", taskId: orphan.taskId };
  if (!live.length || live.some(task => task.status === "blocked")) return { agentId: root.agentId, reason: "review" };
  return null;
}

/** Return only future deadlines, as required by SwarmWatchdogScheduler. */
export function evaluateSwarmStall(input: SwarmStallInput): SwarmStallResult {
  const { board, nowMs, reservations } = input;
  const stallState = progress(input);
  const skip = (nextDeadlineMs: number | null = null): SwarmStallResult => ({ actor: null, stallState, nextDeadlineMs });
  if (!input.swarmActive || board.status !== "active") return skip();
  if (board.brief?.status !== "pending" &&
      (!board.tasks.length || !checkSwarmBriefPlan(board.brief, board).ok)) return skip();
  if (stallState.reminderCount >= limits.maxStallReminders) stallState.paused = true;
  // A pause without a reminder timestamp records NO_SAFE_ACTOR. Keep checking
  // for a recovered actor without spending a reminder or relying on journal retention.
  if (isSwarmStallPauseConfirmed(stallState)) return skip();
  // Older snapshots can already have sent a terminal review without pausing.
  if (stallState.reminderCount > 0 && isAllSwarmTasksTerminal(board)) {
    return { ...skip(), stallState: pauseSwarmReview(board, stallState, nowMs) };
  }
  const directory = swarmRoutingDirectory(input);
  const members = input.members.flatMap(host => {
    const binding = directory.get(host.agentId);
    return binding ? [{ ...host, ...binding }] : [];
  });
  const ids = new Set(members.map(member => member.agentId));
  const deferred = new Set(input.capacityDeferrals?.map(item => item.deliveryKey));
  const due = Math.max(stallState.lastProgressAtMs, stallState.lastReminderAtMs ?? 0) + limits.stallAfterMs;
  const retry = () => skip(Math.max(due, nowMs + limits.retryBackoffMs.at(-1)!));
  if (members.some(member => input.activeTurnAgentIds.has(member.agentId) || input.pendingWakeupAgentIds.has(member.agentId))) return retry();
  if (input.refreshFailed || (input.workerPool && !matchesSwarmRunScope(board, input.workerPool)) ||
      !ids.has(board.rootCommanderId) || ids.size !== members.length ||
      reservations.some(ticket => ticket.status === "bound" && ticket.generation === board.generation &&
        ticket.runId === board.runId && ticket.boundAgentId && !ids.has(ticket.boundAgentId) &&
        board.tasks.some(task => task.taskId === ticket.taskId && task.status === "pending" &&
          task.attempt === (ticket.taskAttempt ?? 1)))) {
    return skip(Math.max(due, nowMs + limits.retryBackoffMs.at(-1)!));
  }
  const eligible: StallMember[] = [];
  const idle: PoolWorker[] = [];
  for (const member of members) {
    const { agentId } = member;
    // An errored member cannot act, but its queue and outstanding permissions still veto a reminder.
    const host = member.status === "error" ? { ...member, status: "idle" } : member;
    // A worker may be waiting on a test run. The commander's own monitor can outlive the entire run.
    const work = member.backgroundWork;
    if (member.roleKind !== "commander" && (work?.runningCount ?? work?.count)) return retry();
    // A residual wait on an unassigned resident only disqualifies that worker.
    const waitingResident = member.status === "idle" && member.workerId && !member.claimId &&
      (member.waitingOn || member.localWaitingOn);
    if (input.desktopLockAgentIds?.has(agentId) || input.desktopQueueAgentIds?.has(agentId) ||
        isSwarmAgentBusy(waitingResident ? { ...host, waitingOn: 0, localWaitingOn: 0 } : host)) return retry();
    const key = swarmMemberDeliveryKey(member);
    const cursor = input.deliveryState?.[key];
    if (cursor?.inFlightMessageId || input.parentAlerts?.some(alert => alert.recipientId === agentId &&
        ["frozen", "queued", "outcome_unknown"].includes(alert.status))) return retry();
    if (deferred.has(key) || cursor?.pausedReason) continue;
    if (input.parentAlertOverflows?.some(row => row.recipientId === agentId) ||
        input.parentAlerts?.some(alert => alert.recipientId === agentId && isSwarmParentAlertUnsettled(alert)) ||
        input.criticalAlerts?.some(alert => alert.deliveryKey === key) ||
        input.pendingNotifications?.some(item => !item.needsResync && item.deliveryKey === key &&
          item.throughSeq > Math.max(cursor?.lastReadSeq ?? 0, cursor?.lastNudgedSeq ?? 0))) return retry();
    if (waitingResident || member.status !== "idle" || input.pausedAgentIds?.has(agentId) ||
        input.exitingOwners?.has(agentId)) continue;
    if (member.workerId && !member.claimId) {
      const worker = input.workerPool?.workers.find(item => item.workerId === member.workerId);
      if (worker && !input.assignmentOutbox?.some(record =>
        record.workerId === worker.workerId && isUnsettledAssignment(record))) idle.push(worker);
      continue;
    }
    if (member.taskId && board.tasks.some(task => task.taskId === member.taskId && terminal(task))) continue;
    eligible.push(member);
  }
  if (input.dispatchJobs?.some(job => matchesSwarmRunScope(board, job) && dispatching.has(job.phase) &&
      !(job.phase === "queued" && members.some(m => m.dispatchId === job.dispatchId && m.agentId === job.preallocatedAgentId)) &&
      board.tasks.some(t => t.taskId === job.taskId && t.attempt === job.attempt && !terminal(t)))) return retry();
  const outstanding = reservations.filter(ticket => ticket.rootCommanderId === board.rootCommanderId &&
    ticket.runId === board.runId && ticket.generation === board.generation && ticket.status === "reserved" &&
    board.tasks.some(t => t.taskId === ticket.taskId && t.attempt === (ticket.taskAttempt ?? 1) && !terminal(t)))
    .map(ticket => getSwarmReservationEffectiveExpiryMs(ticket)).filter(expiry => expiry > nowMs);
  if (outstanding.length) return skip(Math.max(due, Math.min(...outstanding)));
  if (nowMs < due) return skip(due);
  if (canSchedule(input, idle)) return { ...skip(nowMs + limits.stallAfterMs), triggerScheduler: true };
  if (input.assignmentOutbox?.some(isUnsettledAssignment)) return retry();
  const settled = board.tasks.length > 0 && board.tasks.every(task => (task.status === "done" || task.dropped) &&
    !task.needsContractReview && task.integrationStatus !== "pending_review") &&
    !board.contracts.some(contract => contract.status === "proposed") && board.brief?.status !== "pending";
  if (settled && (board.claims?.length || board.fileClaims?.length || board.returnedWorktrees?.length ||
      input.executionLeases?.some(lease => lease.status === "active") || input.workerPool?.leases.some(lease => lease.status === "active") ||
      hasUnsettledPoolWorkers(input) || hasUnsettledParentAlerts(input) || hasUnsettledSwarmDispatch(input))) return retry();
  const actor = chooseActor(input, eligible, stallState);
  if (!actor) {
    const next = skip(nowMs + limits.stallAfterMs);
    if (stallState.paused) return next;
    stallState.paused = true;
    stallState.lastReminderAtMs = null;
    return { ...next, uiOnly: true };
  }
  stallState.reminderCount++;
  stallState.lastReminderAtMs = nowMs;
  stallState.paused = (actor.reason === "review" && isAllSwarmTasksTerminal(board)) ||
    stallState.reminderCount >= limits.maxStallReminders;
  return { actor, stallState, nextDeadlineMs: stallState.paused ? null : nowMs + limits.stallAfterMs };
}

export function nextStallDeadlineMs(input: SwarmStallInput): number | null {
  return evaluateSwarmStall(input).nextDeadlineMs;
}
