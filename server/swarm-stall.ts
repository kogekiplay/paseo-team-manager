import { isSwarmTaskReady, type SwarmBoard, type SwarmTask } from "../shared/swarm-board.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import { getSwarmReservationEffectiveExpiryMs, type SwarmReservationLedger } from "../shared/swarm-capacity.ts";
import { SWARM_DOORBELL_LIMITS as limits } from "../shared/swarm-routing.ts";
import { isSwarmParentAlertUnsettled, type SwarmRuntimePrivateState, type SwarmStallState } from "../shared/swarm-runtime-state.ts";
import { isSwarmRunMember, matchesSwarmRunScope, type SwarmRunMember } from "../shared/swarm-scope.ts";
import { isSwarmAgentBusy, swarmMemberDeliveryKey, type SwarmDoorbellAgentState } from "./swarm-doorbell.ts";

export interface SwarmStallInput extends Pick<SwarmRuntimePrivateState,
  "stallState" | "deliveryState" | "dispatchJobs" | "pendingNotifications" | "criticalAlerts" |
  "parentAlerts" | "parentAlertOverflows" | "capacityDeferrals"> {
  board: SwarmBoard;
  reservations: SwarmReservationLedger;
  /** Fresh, host-verified directory including the Commander. A failed refresh vetoes this evaluation. */
  members: readonly (SwarmRunMember & SwarmDoorbellAgentState)[];
  refreshFailed?: boolean;
  swarmActive: boolean;
  nowMs: number;
  activeTurnAgentIds: ReadonlySet<string>;
  pendingWakeupAgentIds: ReadonlySet<string>;
  desktopLockAgentIds?: ReadonlySet<string>;
  desktopQueueAgentIds?: ReadonlySet<string>;
  pausedAgentIds?: ReadonlySet<string>;
  /** Business progress only. Do not pass the journal head or the snapshot write time. */
  lastProgressAtMs?: number;
  lastProgressEventSeq?: number;
}

export interface SwarmStallActor {
  agentId: string;
  reason: "directed_request" | "continue_work" | "dispatch_ready" | "unblock_task" | "review" | "stalled_lead" | "orphan_task";
  taskId?: string;
  contractKey?: string;
}

export interface SwarmStallResult {
  actor: SwarmStallActor | null;
  uiOnly?: boolean;
  stallState: SwarmStallState;
  nextDeadlineMs: number | null;
}

const dispatching = new Set(["staged", "provisioning", "workspace_ready", "creating", "bound", "queued", "outcome_unknown"]);
const terminal = (task: SwarmTask) => task.status === "done" || task.status === "failed";

function progress(input: SwarmStallInput): SwarmStallState {
  const { board, stallState: prior } = input;
  // Messages, read receipts and peer_wake commits can update the Root independently of the work.
  let at = Math.max(board.createdAtMs, board.brief?.updatedAtMs ?? 0, input.lastProgressAtMs ?? 0);
  for (const task of board.tasks) at = Math.max(at, task.updatedAtMs, task.lastProgressAtMs ?? 0);
  for (const contract of board.contracts) at = Math.max(at, contract.updatedAtMs);
  const seq = Math.max(input.lastProgressEventSeq ?? 0, prior?.lastProgressEventSeq ?? 0);
  if (prior && seq > prior.lastProgressEventSeq && input.lastProgressAtMs === undefined && at <= prior.lastProgressAtMs) {
    at = input.nowMs;
  }
  if (prior && at <= prior.lastProgressAtMs && seq === prior.lastProgressEventSeq) return { ...prior };
  return {
    lastProgressAtMs: Math.max(at, prior?.lastProgressAtMs ?? 0), lastProgressEventSeq: seq,
    reminderCount: 0, lastReminderAtMs: null, paused: false,
  };
}

function chooseActor(
  input: SwarmStallInput, members: readonly SwarmRunMember[], deferred: ReadonlySet<string>,
): SwarmStallActor | null {
  const { board, reservations, deliveryState, pausedAgentIds } = input;
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const eligible = members.filter(member => {
    const task = member.taskId && tasks.get(member.taskId);
    return member.status === "idle" && !deferred.has(swarmMemberDeliveryKey(member)) && !pausedAgentIds?.has(member.agentId) &&
      !deliveryState?.[swarmMemberDeliveryKey(member)]?.pausedReason && !(task && terminal(task));
  });
  const root = eligible.find(member => member.roleKind === "commander");
  const byTask = new Map(eligible.map(member => [member.taskId, member]));
  const live = board.tasks.filter(task => !terminal(task) && !task.dropped);
  const requests = eligible.flatMap(member => {
    const cursor = deliveryState?.[swarmMemberDeliveryKey(member)];
    const seq = cursor?.unreadRequestSeqs?.find(seq => seq > cursor.lastReadSeq) ?? cursor?.firstUnreadRequestSeq;
    return seq && cursor && seq > cursor.lastReadSeq && seq <= cursor.lastNudgedSeq ? [{ member, seq }] : [];
  }).sort((a, b) => a.seq - b.seq);
  if (requests.length) {
    const { agentId, taskId } = requests[0].member;
    return { agentId, reason: "directed_request", ...(taskId && { taskId }) };
  }
  const ready = live.filter(task => task.status === "pending" && !task.awaitingRedispatch &&
    !task.waitingOn.length && !task.blocker && isSwarmTaskReady(board, task.taskId));
  const bound = new Set(reservations.filter(ticket => ticket.rootCommanderId === board.rootCommanderId &&
    ticket.runId === board.runId && ticket.generation === board.generation && ticket.status === "bound" &&
    tasks.get(ticket.taskId)?.attempt === (ticket.taskAttempt ?? 1)).map(ticket => ticket.taskId));
  for (const task of ready) {
    const actor = byTask.get(task.taskId);
    if (actor?.roleKind === "worker" && !task.ownerAgentId && bound.has(task.taskId)) {
      return { agentId: actor.agentId, reason: "dispatch_ready", taskId: task.taskId };
    }
  }
  for (const task of live) {
    if ((task.status !== "claimed" && task.status !== "in_progress") ||
        task.waitingOn.length || task.blocker || task.needsContractReview || task.awaitingRedispatch) continue;
    const actor = byTask.get(task.taskId);
    if (actor?.roleKind === "worker" && actor.agentId === task.ownerAgentId) {
      return { agentId: actor.agentId, reason: "continue_work", taskId: task.taskId };
    }
  }
  for (const task of live) {
    const lead = byTask.get(task.taskId);
    if (lead?.roleKind === "lead" && lead.agentId === task.ownerAgentId &&
        board.tasks.some(child => child.parentTaskId === task.taskId && child.status === "done") &&
        !task.needsContractReview && !task.awaitingRedispatch && (task.status === "claimed" || task.status === "in_progress") &&
        !task.waitingOn.length && !task.blocker && !live.some(child => child.parentTaskId === task.taskId)) {
      return { agentId: lead.agentId, reason: "stalled_lead", taskId: task.taskId };
    }
  }
  if (!root) return null;
  if (board.brief?.status === "pending") return { agentId: root.agentId, reason: "review" };
  const proposal = board.contracts.find(contract => contract.status === "proposed");
  if (proposal) return { agentId: root.agentId, reason: "review", contractKey: proposal.contractKey };
  const failed = board.tasks.find(task => task.status === "failed");
  if (failed) return { agentId: root.agentId, reason: "review", taskId: failed.taskId };
  for (const task of board.tasks) {
    if (!task.needsContractReview && !task.awaitingRedispatch && task.integrationStatus !== "pending_review") continue;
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
  const orphan = live.find(task => (task.ownerAgentId && !byTask.has(task.taskId)) ||
    (task.parentTaskId && !byTask.has(task.parentTaskId)) ||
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
  if (stallState.paused) return skip();
  const members = input.members.filter(member => isSwarmRunMember(board, member, reservations));
  const ids = new Set(members.map(member => member.agentId));
  const deferred = new Set(input.capacityDeferrals?.map(item => item.deliveryKey));
  const due = Math.max(stallState.lastProgressAtMs, stallState.lastReminderAtMs ?? 0) + limits.stallAfterMs;
  const retry = () => skip(Math.max(due, nowMs + limits.retryBackoffMs.at(-1)!));
  if (members.some(member => input.activeTurnAgentIds.has(member.agentId) || input.pendingWakeupAgentIds.has(member.agentId))) return retry();
  if (input.refreshFailed || !ids.has(board.rootCommanderId) || ids.size !== members.length ||
      reservations.some(ticket => ticket.status === "bound" && ticket.generation === board.generation &&
        ticket.runId === board.runId && ticket.boundAgentId && !ids.has(ticket.boundAgentId) &&
        board.tasks.some(task => task.taskId === ticket.taskId && task.status === "pending" &&
          task.attempt === (ticket.taskAttempt ?? 1)))) {
    return skip(Math.max(due, nowMs + limits.retryBackoffMs.at(-1)!));
  }
  for (const member of members) {
    const { agentId } = member;
    // An errored member cannot act, but its queue and outstanding permissions still veto a reminder.
    const host = member.status === "error" ? { ...member, status: "idle" } : member;
    if (input.desktopLockAgentIds?.has(agentId) || input.desktopQueueAgentIds?.has(agentId) ||
        isSwarmAgentBusy(host)) return retry();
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
  const actor = chooseActor(input, members, deferred);
  if (!actor) return { ...skip(nowMs + limits.stallAfterMs), uiOnly: true };
  stallState.reminderCount++;
  stallState.lastReminderAtMs = nowMs;
  stallState.paused = stallState.reminderCount >= limits.maxStallReminders;
  return { actor, stallState, nextDeadlineMs: stallState.paused ? null : nowMs + limits.stallAfterMs };
}

export function nextStallDeadlineMs(input: SwarmStallInput): number | null {
  return evaluateSwarmStall(input).nextDeadlineMs;
}
