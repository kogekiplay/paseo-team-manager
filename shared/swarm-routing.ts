import {
  currentSwarmSubmissions, isActiveSwarmClaim, isSwarmTaskReady, MAX_SWARM_MESSAGE_CHARS,
  type SwarmBoard, type SwarmClaim, type SwarmMessage, type SwarmMessageKind, type SwarmTask,
} from "./swarm-board.ts";
import { MAX_SWARM_SLOT_AUTO_RETRIES } from "./swarm-mode.ts";
import type { SwarmWorkerPool } from "./swarm-worker-pool.ts";
import type { SwarmReservationLedger } from "./swarm-capacity.ts";
import { isSwarmCancellation, SwarmEventSchema, TASK_CANCELLED, type SwarmEvent, type SwarmWakeReason } from "./swarm-events.ts";
import { isSafeSwarmPublicId, sanitizeSwarmPublicSummary, sanitizeSwarmReadableMessage, swarmUtf8ByteLength } from "./swarm-plan.ts";
import { MAX_SWARM_WAKE_ATTEMPTS, swarmDeliveryKey, type SwarmDeliveryState, type SwarmParentAlertKind } from "./swarm-runtime-state.ts";
import { isSwarmRunMember, matchesSwarmRunScope, type SwarmRunMember } from "./swarm-scope.ts";

export const SWARM_DOORBELL_LIMITS = Object.freeze({
  mergeWindowMs: 500,
  minRecipientIntervalMs: 8_000,
  commanderCompletionIntervalMs: 300_000,
  recipientPerMinute: 6,
  senderMentionsPerMinute: 8,
  rootSenderMentionsPerMinute: 32,
  pairPerMinute: 3,
  rateWindowMs: 60_000,
  runPerMinute: MAX_SWARM_WAKE_ATTEMPTS,
  maxInlineEvents: 6,
  maxInlineBytes: 1_200,
  retryBackoffMs: Object.freeze([2_000, 10_000, 30_000] as const),
  maxNoProgressRounds: 3,
  circuitBreakerMs: 300_000,
  stallAfterMs: 180_000,
  maxStallReminders: 3,
  memberFanout: 8,
  rootFanout: 32,
});

export interface SwarmRoutingMember extends SwarmRunMember {
  claimId?: string;
  slotAttempt?: number;
  workerId?: string;
  workerEpoch?: number;
}

export interface SwarmRecipientBinding {
  agentId: string;
  taskId: string;
  attempt: number;
  claimId?: string;
  slotAttempt?: number;
  workerEpoch?: number;
}

export interface SwarmRoutingContext {
  board: SwarmBoard;
  reservations: SwarmReservationLedger;
  /** Current host-verified bindings, including the Root and pending bound workers. */
  members: readonly SwarmRoutingMember[];
  workerPool?: SwarmWorkerPool;
}

/** Resolve a resident's authoritative assignment without creating a second capacity reservation. */
export function swarmClaimTicket({ board, workerPool }: Pick<SwarmRoutingContext, "board" | "workerPool">, claim?: SwarmClaim) {
  if (!claim || !workerPool || !matchesSwarmRunScope(board, workerPool) || !isActiveSwarmClaim(claim)) return;
  const worker = workerPool.workers.find(item => item.workerId === claim.workerId && item.agentId === claim.agentId);
  const task = board.tasks.find(item => item.taskId === claim.taskId);
  if (!worker || !matchesSwarmRunScope(board, worker) || !task || !canHoldClaim(task) || task.attempt !== claim.taskAttempt ||
      worker.roleId !== claim.roleId || worker.workspaceId !== claim.workspaceId ||
      worker.assignment?.taskId !== task.taskId || worker.assignment.attempt !== claim.taskAttempt) return;
  const { rootCommanderId, generation, runId, parentAgentId } = worker;
  const parent = board.tasks.find(item => item.taskId === task.parentTaskId);
  if (task.parentTaskId ? !parent?.allowLeadSpawn || parent.ownerAgentId !== parentAgentId
    : parentAgentId !== rootCommanderId) return;
  return {
    rootCommanderId, generation, runId, parentAgentId, dispatchId: claim.claimId, deliveryOwner: "doorbell",
    roleId: claim.roleId, taskId: claim.taskId, taskAttempt: claim.taskAttempt, boundAgentId: claim.agentId,
    claimId: claim.claimId, slotAttempt: claim.slotAttempt, workerId: claim.workerId, workerEpoch: claim.workerEpoch,
    depth: task.parentTaskId ? 2 : 1, status: "bound", returnedBy: task.returnedBy ?? undefined,
  } as const;
}

function verifiedMember(context: SwarmRoutingContext, member: SwarmRoutingMember): SwarmRoutingMember | undefined {
  const { board, reservations, workerPool } = context;
  const task = board.tasks.find(item => item.taskId === member.taskId);
  const worker = workerPool?.workers.find(row => row.agentId === member.agentId && row.state !== "retired");
  const claim = board.claims?.find(row => row.agentId === member.agentId && isActiveSwarmClaim(row));
  if (!worker && !claim && !task?.claimMode && !member.workerId && !member.claimId) {
    return isSwarmRunMember(board, member, reservations) ? member : undefined;
  }
  if (claim && (claim.taskId !== task?.taskId || claim.taskAttempt !== task.attempt ||
      member.attempt !== task.attempt || claim.workspaceId !== member.workspaceId || claim.roleId !== member.roleId ||
      !canHoldClaim(task) || (member.claimId !== undefined && member.claimId !== claim.claimId) ||
      (member.workerId !== undefined && member.workerId !== claim.workerId) ||
      (member.workerEpoch !== undefined && member.workerEpoch !== claim.workerEpoch) ||
      (member.slotAttempt !== undefined && member.slotAttempt !== claim.slotAttempt) ||
      (task.slots && !task.slots.some(slot => slot.claimId === claim.claimId && slot.slotAttempt === claim.slotAttempt)))) return;
  if (!worker) {
    if (!claim || !task) return;
    // A bound task ticket can also back a collaborative seat whose role differs from the task's default.
    const scoped = task.roleId === member.roleId ? board : {
      ...board, tasks: board.tasks.map(item => item === task ? { ...item, roleId: claim.roleId } : item),
    };
    if (!isSwarmRunMember(scoped, member, reservations)) return;
  } else {
    if (!member.bound || !matchesSwarmRunScope(board, member) || !matchesSwarmRunScope(board, worker) ||
        member.archived || member.archivedAt || member.background || member.agentId === board.rootCommanderId ||
        !["initializing", "idle", "running", "error"].includes(member.status) ||
        (member.parentServerId && member.parentServerId !== board.serverId) ||
        worker.workerId !== (member.workerId ?? claim?.workerId) || worker.roleId !== member.roleId ||
        worker.workspaceId !== member.workspaceId || worker.provider.toLowerCase() !== member.provider?.trim().toLowerCase() ||
        worker.parentAgentId !== member.parentAgentId || board.returnedWorktrees?.some(t => t.workspaceId === member.workspaceId)) return;
    if (!claim) {
      if (worker.state !== "idle" || worker.assignment || member.taskId || member.claimId || !member.workerEpoch ||
          !Number.isSafeInteger(member.workerEpoch) || member.workerEpoch < 1) return;
      const kind = worker.parentAgentId === board.rootCommanderId ? "worker" : "helper";
      return member.roleKind === kind ? member : undefined;
    }
    if (!task || !["assigned", "working", "blocked"].includes(worker.state) || !swarmClaimTicket(context, claim)) return;
    if (member.roleKind !== (task.parentTaskId ? "helper" : task.allowLeadSpawn ? "lead" : "worker")) return;
  }
  const { claimId, slotAttempt, workerId, workerEpoch } = claim;
  return { ...member, claimId, slotAttempt, workerId, workerEpoch };
}

export function swarmRoutingDirectory(context: SwarmRoutingContext, claimId?: string) {
  const { board, members } = context;
  const byId = new Map<string, SwarmRoutingMember>();
  const seen = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const candidate of members) {
    const member = verifiedMember(context, candidate);
    if (!member) continue;
    const keys = ["agent:" + member.agentId];
    if (member.claimId) keys.push("claim:" + member.claimId);
    else if (member.taskId) keys.push("task:" + member.taskId);
    if (member.workerId) keys.push("worker:" + member.workerId);
    if (member.createNonce) keys.push("nonce:" + member.createNonce);
    for (const key of keys) {
      const prior = seen.get(key);
      if (prior) {
        ambiguous.add(prior);
        ambiguous.add(member.agentId);
      }
      seen.set(key, member.agentId);
    }
    byId.set(member.agentId, member);
  }
  for (const id of ambiguous) byId.delete(id);
  if (!byId.has(board.rootCommanderId)) byId.clear();
  for (const member of byId.values()) {
    if (member.roleKind === "helper" && byId.get(member.parentAgentId!)?.roleKind !== "lead") {
      byId.delete(member.agentId);
    }
  }
  if (claimId !== undefined) {
    for (const [id, member] of byId) if (member.claimId !== claimId) byId.delete(id);
  }
  return byId;
}

export function memberFor(context: SwarmRoutingContext, agentId: string, claimId?: string) {
  return swarmRoutingDirectory(context, claimId).get(agentId);
}

// A verified resident keeps its delivery owner after releasing a seat. A new
// assignment can already be visible in the transaction that closed the old one.
export function isSwarmResident(context: SwarmRoutingContext, member: SwarmRoutingMember) {
  const { board, workerPool } = context;
  return !!member.workerId && !!workerPool && matchesSwarmRunScope(board, workerPool) &&
    workerPool.workers.some(worker => worker.workerId === member.workerId && worker.agentId === member.agentId &&
      worker.state !== "retired" && worker.parentAgentId === member.parentAgentId && matchesSwarmRunScope(board, worker));
}

export function submittedSwarmTask(task: SwarmTask, member: SwarmRoutingMember) {
  return task.status === "done" && currentSwarmSubmissions(task).some(entry =>
    entry.workerId === member.workerId && entry.workerEpoch === member.workerEpoch &&
    entry.agentId === member.agentId && task.settledClaimIds?.includes(entry.claimId));
}

function manages(actor: SwarmRunMember, task: SwarmTask): boolean {
  return actor.roleKind === "commander" || (actor.roleKind === "lead" && task.parentTaskId === actor.taskId);
}

type AddressedMessage = SwarmMessage & { recipientBindings?: SwarmRecipientBinding[] };

function addressedTo(board: SwarmBoard, message: AddressedMessage, member: SwarmRoutingMember) {
  if (!message.toAgentIds.includes(member.agentId)) return false;
  if (message.toTaskId && message.toTaskId !== member.taskId) return false;
  if (message.recipientBindings && member.taskId) {
    const binding = message.recipientBindings.find(item => item.agentId === member.agentId);
    return binding?.taskId === member.taskId && binding.attempt === member.attempt && binding.claimId === member.claimId &&
      binding.slotAttempt === member.slotAttempt && binding.workerEpoch === member.workerEpoch;
  }
  if (!member.workerId) return true;
  // Snapshots with just the frozen agent IDs still retain each assignment's immutable receipt.
  // A current claim can cover the old address only if it already existed at the post revision.
  if (!member.claimId) return false;
  return Object.values(board.poolOperationDigests ?? {}).some(receipt =>
    receipt.agentId === member.agentId && receipt.revision < message.revision &&
    (receipt.nextClaimId === member.claimId || (receipt.claimId === member.claimId &&
      receipt.taskId === member.taskId && receipt.attempt === member.attempt)));
}

function readableDelivery(board: SwarmBoard, message: SwarmMessage, member: SwarmRoutingMember) {
  if (message.toAgentIds.length) return addressedTo(board, message, member);
  // A historical role or task selector alone cannot prove a current binding.
  return !message.toTaskId && !message.toTaskIds.length && !message.toRoleIds.length;
}

/** Both the inline handoff and a dependency read use the original audience.
 * Contract acceptance can change the revision, so match the proposal by version. */
export function projectSwarmDependencies(context: SwarmRoutingContext, viewerAgentId: string) {
  const { board } = context;
  const member = memberFor(context, viewerAgentId);
  const own = member && board.tasks.find(task => task.taskId === member.taskId);
  if (!member || !own || (member.workerId && !member.claimId)) return { messages: [], contracts: [] };
  const ids = new Set(own.dependsOn);
  const messages = board.messages.filter(message => message.taskId && ids.has(message.taskId) &&
    message.kind !== "mention" && readableDelivery(board, message, member));
  const contracts = board.contracts.filter(contract => {
    if (!contract.taskId || !ids.has(contract.taskId)) return false;
    const proposal = board.messages.find(message => message.kind === "contract" &&
      message.contractKey === contract.contractKey && message.contractVersion === contract.version);
    // The contract outlives its message. Current proposals cannot be addressed.
    return !proposal || readableDelivery(board, proposal, member);
  });
  return { messages: readableMessages(messages, viewerAgentId, false, "board"), contracts };
}

function visibility(context: SwarmRoutingContext, viewerAgentId: string) {
  const viewer = memberFor(context, viewerAgentId);
  if (!viewer || (viewer.workerId && !viewer.claimId)) return;
  const root = viewer.roleKind === "commander";
  const visible = context.board.tasks.filter(task => task.taskId === viewer.taskId || manages(viewer, task));
  const tasks = new Set(visible.map(task => task.taskId));
  const contracts = new Set(visible.flatMap(task => task.contractRefs.map(ref => ref.contractKey)));
  const canReadMessage = (message: SwarmMessage) => {
    if (root || message.authorAgentId === viewerAgentId) return true;
    if (!readableDelivery(context.board, message, viewer)) return false;
    if (message.toAgentIds.length) return true;
    return !!((message.taskId && tasks.has(message.taskId)) ||
      (message.kind === "contract" && message.contractKey && contracts.has(message.contractKey)));
  };
  return { root, tasks, contracts, canReadMessage };
}

export function projectVisibleSwarmMessages(
  context: SwarmRoutingContext, viewerAgentId: string, audience: "public" | "board" = "public",
  dependencyId?: string,
) {
  const view = visibility(context, viewerAgentId);
  if (!view) return [];
  if (dependencyId && audience === "board") {
    return projectSwarmDependencies(context, viewerAgentId).messages.filter(message => message.taskId === dependencyId);
  }
  return readableMessages(context.board.messages.filter(view.canReadMessage), viewerAgentId, view.root, audience);
}

function readableMessages(messages: SwarmMessage[], viewerAgentId: string, root: boolean, audience: "public" | "board") {
  // The dashboard and the reader tool both request board prose after the visibility check.
  const sanitize = audience === "board" ? sanitizeSwarmReadableMessage : sanitizeSwarmPublicSummary;
  return messages.map(({ operationId, fingerprint, recipientBindings, ruling,
    ...message }: AddressedMessage) => ({
    ...message,
    toAgentIds: root || message.authorAgentId === viewerAgentId ? [...message.toAgentIds] :
      message.toAgentIds.filter(id => id === viewerAgentId),
    summary: sanitize(message.summary, MAX_SWARM_MESSAGE_CHARS),
    body: sanitize(message.body, MAX_SWARM_MESSAGE_CHARS),
    ...(ruling && { ruling: {
      ...ruling, reason: sanitize(ruling.reason, MAX_SWARM_MESSAGE_CHARS) || "[REDACTED]",
      decidedByAgentId: isSafeSwarmPublicId(ruling.decidedByAgentId) ? ruling.decidedByAgentId : "[REDACTED]",
      decidedByRoleId: isSafeSwarmPublicId(ruling.decidedByRoleId) ? ruling.decidedByRoleId : "[REDACTED]",
    } }),
  }));
}

export function projectVisibleSwarmEvents(
  context: SwarmRoutingContext, viewerAgentId: string, events: readonly SwarmEvent[],
): SwarmEvent[] {
  const view = visibility(context, viewerAgentId);
  if (!view) return [];
  const messages = new Map(context.board.messages.map(message => [message.messageId, message]));
  return events.filter(event => {
    if (!SwarmEventSchema.safeParse(event).success) return false;
    if (view.root) return true;
    if (event.kind === "peer_wake") return event.targetAgentId === viewerAgentId || event.actorAgentId === viewerAgentId;
    if (event.messageId) {
      const message = messages.get(event.messageId);
      return !!message && view.canReadMessage(message);
    }
    return !!((event.taskId && view.tasks.has(event.taskId)) ||
      (event.kind === "contract_updated" && event.contractKey && view.contracts.has(event.contractKey)));
  });
}

export interface SwarmPostTarget {
  toAgentId?: string;
  toTaskId?: string;
  toRoleId?: string;
}

type WakeTrigger =
  | { action: "assignment"; workerId: string; workerEpoch: number; claimId?: string }
  | (SwarmPostTarget & {
    action: "post"; messageKind: SwarmMessageKind; taskId?: string; summary?: string; body?: string;
    contractKey?: string; contractVersion?: number; breaking?: boolean; messageId?: string;
  })
  | { action: "update"; taskId: string; previousBoard: SwarmBoard }
  | { action: "resolve"; resolution: "unblock_task"; taskId: string; previousBoard: SwarmBoard }
  | { action: "resolve"; resolution: "cancel_task"; taskId: string; previousBoard: SwarmBoard }
  | { action: "resolve"; resolution: "accept_contract"; contractKey: string; previousBoard: SwarmBoard }
  | { action: "send_back"; taskId: string; previousBoard: SwarmBoard }
  | {
    action: "turn.after"; outcome: "failed" | "completed" | "canceled"; errorOutputDetected?: boolean;
    turnId?: string | null; currentTurnId?: string | null;
  }
  | { action: "close" | "archive" | "agent.ended" | "peer_wake" | "watchdog" | "read" | "events" | "receipt" };

export interface SwarmEndedInput extends SwarmRoutingContext {
  actorAgentId: string;
  swarmActive: boolean;
  peerWakeEnabled: boolean;
  pausedAgentIds?: ReadonlySet<string>;
  rootPauseReason?: SwarmDeliveryState["pausedReason"];
}

export function isSwarmTurnPaused(reason: SwarmDeliveryState["pausedReason"] | undefined) {
  return reason === "turn_failed" || reason === "user_canceled";
}

export type SwarmWakeInput = SwarmEndedInput & WakeTrigger & {
  previousBoard?: SwarmBoard;
  replayed?: boolean;
  deduplicated?: boolean;
  lateProposal?: boolean;
};

export type SwarmWakeChannel = "assignment" | "peer" | "critical";

export interface SwarmWakeRoute {
  channel: SwarmWakeChannel;
  claimId?: string;
  slotAttempt?: number;
  workerEpoch?: number;
  targetAgentId: string;
  targetRoleId: string;
  deliveryKey: string;
  wakeReason: SwarmWakeReason;
  peerWakeRequired: boolean;
  taskId?: string;
  attempt?: number;
  summary?: string;
  deduplicationKey?: string;
}

// Check the switch after verifying the sender and parent binding. Legacy intents carry no exemption.
export function isSwarmWakeEnabled(
  peerWakeEnabled: boolean, wakeReason: SwarmWakeReason, peerWakeRequired?: boolean, channel?: SwarmWakeChannel,
) {
  return peerWakeEnabled || (peerWakeRequired === false &&
    (wakeReason === "blocker" || (wakeReason === "dependency" && channel === "assignment") ||
      (wakeReason === "completion" && channel === "critical")));
}

export interface SwarmEndedAlert extends SwarmWakeRoute {
  kind: "agent_exited_unsubmitted" | "lead_exited_with_children";
  coalescedKinds?: ["agent_exited_unsubmitted"];
  sourceAgentId: string;
  taskId: string;
  attempt: number;
  roleId: string;
  dispatchId: string;
  deliveryOwner: "doorbell" | "native";
  escalatedToRoot?: true;
  settledSiblings: boolean;
  activeChildTaskIds: string[];
}

export type SwarmWakeResult =
  | { ok: false; code: "INVALID_TARGET" | "UNAUTHORIZED" | "FANOUT_LIMIT" }
  | {
    ok: true;
    routes: SwarmWakeRoute[];
    /** Only explicit addressees are frozen into the board message. */
    toAgentIds: string[];
    recipientBindings?: SwarmRecipientBinding[];
    cancelAttempt?: { taskId: string; attempt: number };
    cancelAgentId?: string;
    pause?: { agentId: string; reason: "user_canceled" | "turn_failed" };
    flushAgentId?: string;
  };

export function isUnfinishedSwarmTask(task: SwarmTask) {
  return task.status !== "failed" && task.status !== "done" && !task.dropped;
}

// Cooperative cancellation keeps the seat addressable until the worker returns it.
function canHoldClaim(task: SwarmTask) {
  return isUnfinishedSwarmTask(task) && !task.awaitingRedispatch;
}

function actionable(task: SwarmTask) {
  return canHoldClaim(task) && !task.cancelRequested;
}

export function swarmMemberDeliveryKey(member: SwarmRoutingMember) {
  const { runId, generation, agentId, rootCommanderId } = member;
  if (member.roleKind === "commander") return swarmDeliveryKey({ runId, generation, rootCommanderId });
  // A resident may keep the same host agent and dispatch across several claims.
  if (member.workerId && member.workerEpoch) {
    return swarmDeliveryKey({ runId, generation, agentId, dispatchId: member.claimId ?? member.workerId, attempt: member.workerEpoch });
  }
  return swarmDeliveryKey({ runId, generation, agentId, dispatchId: member.dispatchId!, attempt: member.attempt! });
}

function explicitRecipients(
  input: Extract<SwarmWakeInput, { action: "post" }>, actor: SwarmRunMember, members: SwarmRoutingMember[],
  committed?: SwarmMessage,
) {
  const { toAgentId, toTaskId, toRoleId, messageKind } = input;
  const selectors = [toAgentId, toTaskId, toRoleId].filter(value => value !== undefined);
  if (selectors.some(value => !value || !isSafeSwarmPublicId(value))) return "INVALID_TARGET";
  const count = selectors.length;
  if (count > 1 || (!count && messageKind === "mention") || (count && messageKind === "contract")) {
    return "INVALID_TARGET";
  }
  if (!count) return [];
  // Revalidate only the frozen recipients left after mention deduplication.
  const eligible = committed ? members.filter(member => addressedTo(input.board, committed, member)) : members;
  const targets = eligible.filter(member => member.agentId !== actor.agentId && (
    member.agentId === toAgentId || (toTaskId !== undefined && member.taskId === toTaskId) || member.roleId === toRoleId
  ));
  const max = actor.roleKind === "commander" ? SWARM_DOORBELL_LIMITS.rootFanout : SWARM_DOORBELL_LIMITS.memberFanout;
  if (targets.length > max) return "FANOUT_LIMIT";
  if (!targets.length && !committed) return "INVALID_TARGET";
  return targets;
}

function settledSiblings(board: SwarmBoard, task: SwarmTask, members: ReadonlyMap<string | undefined, SwarmRunMember>) {
  return !board.tasks.some(item => item.parentTaskId === task.parentTaskId &&
    !item.dropped && actionable(item) && members.has(item.taskId));
}

/** Count the exiting seat only if it can be filled again. A held write must be reconciled first. */
export function requiresSwarmParentAlert(board: SwarmBoard, task: SwarmTask, claim: SwarmClaim) {
  if (!task.slots || task.blocker === "INSUFFICIENT_PARTICIPANTS" || claim.writePaths.length ||
      board.fileClaims?.some(file => file.taskId === task.taskId && file.ownerAgentId === claim.agentId &&
        (!file.claimId || file.claimId === claim.claimId))) return true;
  const required = task.settlement === "all" ? task.slots.length : task.quorum ?? 1;
  const possible = task.slots.filter(slot => !slot.claimId ||
    (slot.claimId === claim.claimId ? slot.retries < MAX_SWARM_SLOT_AUTO_RETRIES :
      board.claims?.some(other => other.claimId === slot.claimId && isActiveSwarmClaim(other)))).length;
  return currentSwarmSubmissions(task).length + possible < required;
}

// Capture the bound ledger before releasing tickets. The host may have removed the
// exiting member already, so use the live directory only for recipients and siblings.
export function computeSwarmEndedAlerts(input: SwarmEndedInput): SwarmEndedAlert[] {
  const { board, actorAgentId, reservations } = input;
  if (board.status === "completed" || (board.status === "active" && !input.swarmActive) ||
      actorAgentId === board.rootCommanderId) return [];
  const members = swarmRoutingDirectory(input);
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const remaining = [...members.values()].filter(member => member.agentId !== actorAgentId && member.status !== "error");
  const byTask = new Map(remaining.map(member => [member.taskId, member]));
  const deferRoot = isSwarmTurnPaused(input.rootPauseReason);
  const root = deferRoot ? members.get(board.rootCommanderId) : remaining.find(member => member.agentId === board.rootCommanderId);
  const alerts: SwarmEndedAlert[] = [];
  const resident = swarmClaimTicket(input, board.claims?.find(item => item.agentId === actorAgentId));
  const tickets = resident && !reservations.some(t => t.boundAgentId === actorAgentId && t.status === "bound")
    ? [...reservations, resident] : reservations;
  for (const ticket of tickets) {
    const { taskId, dispatchId, deliveryOwner, parentAgentId } = ticket;
    if (ticket.status !== "bound" || ticket.boundAgentId !== actorAgentId ||
        ticket.rootCommanderId !== board.rootCommanderId || ticket.runId !== board.runId ||
        ticket.generation !== board.generation || (deliveryOwner !== "doorbell" && deliveryOwner !== "native")) continue;
    const peerWakeRequired = deliveryOwner !== "doorbell";
    if (!isSwarmWakeEnabled(input.peerWakeEnabled, "blocker", peerWakeRequired)) continue;
    const task = tasks.get(taskId);
    const claim = board.claims?.find(item => item.taskId === taskId && item.agentId === actorAgentId);
    if (!task || task.dropped || task.cancelRequested || task.awaitingRedispatch || task.attempt !== (ticket.taskAttempt ?? 1) ||
        (claim?.roleId ?? task.roleId) !== ticket.roleId || task.returnedBy === actorAgentId ||
        (task.claimMode && (!claim || claim.taskAttempt !== task.attempt || !requiresSwarmParentAlert(board, task, claim))) ||
        (task.ownerAgentId && task.ownerAgentId !== actorAgentId)) continue;
    const parentTask = task.parentTaskId ? tasks.get(task.parentTaskId) : undefined;
    if (task.parentTaskId) {
      if (ticket.depth !== 2 || !parentTask?.allowLeadSpawn || parentTask.parentTaskId ||
          parentAgentId === board.rootCommanderId || parentAgentId === actorAgentId) continue;
    } else if (ticket.depth !== 1 || parentAgentId !== board.rootCommanderId) continue;
    const children = task.allowLeadSpawn ? board.tasks.filter(child =>
      child.parentTaskId === taskId && !child.dropped && actionable(child)).map(child => child.taskId) : [];
    if (!actionable(task) && !children.length) continue;
    const lead = parentTask && actionable(parentTask) && byTask.get(parentTask.taskId);
    const target = lead && lead.agentId === parentAgentId && !input.pausedAgentIds?.has(parentAgentId) ? lead : root;
    if (!target || (input.pausedAgentIds?.has(target.agentId) && !(target === root && deferRoot))) continue;
    const kind = children.length ? "lead_exited_with_children" : "agent_exited_unsubmitted";
    alerts.push({
      channel: "critical", kind, sourceAgentId: actorAgentId, taskId, attempt: task.attempt, roleId: ticket.roleId, dispatchId, deliveryOwner,
      ...(claim && { claimId: claim.claimId, slotAttempt: claim.slotAttempt, workerEpoch: claim.workerEpoch }),
      targetAgentId: target.agentId, targetRoleId: target.roleId, deliveryKey: swarmMemberDeliveryKey(target),
      ...(target.agentId !== parentAgentId && { escalatedToRoot: true }),
      ...(children.length > 0 && actionable(task) && { coalescedKinds: ["agent_exited_unsubmitted"] }),
      wakeReason: "blocker", summary: kind.toUpperCase(), peerWakeRequired,
      deduplicationKey: JSON.stringify([kind, taskId, task.attempt, dispatchId, ...(claim ? [claim.claimId, claim.slotAttempt] : [])]),
      settledSiblings: settledSiblings(board, task, byTask), activeChildTaskIds: children,
    });
  }
  return alerts;
}

// Compute from a single Root transaction. For posts use toAgentIds to freeze
// the recipients, then enqueue only routes that survived the board receipt.
export function computeSwarmWakeRoutes(input: SwarmWakeInput): SwarmWakeResult {
  const { board, previousBoard, actorAgentId, reservations } = input;
  const result: Extract<SwarmWakeResult, { ok: true }> = { ok: true, routes: [], toAgentIds: [] };
  const unauthorized = { ok: false, code: "UNAUTHORIZED" } as const;
  if (input.replayed || input.deduplicated || input.lateProposal ||
      ["peer_wake", "watchdog", "read", "events", "receipt"].includes(input.action)) return result;
  if (previousBoard && !matchesSwarmRunScope(board, previousBoard)) return unauthorized;
  if (input.action === "close" || input.action === "archive" || input.action === "agent.ended") {
    // The host may have already removed the live row by the time the close hook runs.
    const known = actorAgentId === board.rootCommanderId ||
      !!swarmClaimTicket(input, board.claims?.find(item => item.agentId === actorAgentId)) || reservations.some(ticket =>
      ticket.rootCommanderId === board.rootCommanderId && ticket.runId === board.runId &&
      ticket.generation === board.generation && ticket.boundAgentId === actorAgentId);
    return known ? { ...result, cancelAgentId: actorAgentId, routes: computeSwarmEndedAlerts(input) } : unauthorized;
  }
  const byId = swarmRoutingDirectory(input);
  const actor = byId.get(actorAgentId);
  if (!actor) return unauthorized;
  if (actor.status === "error" && input.action !== "turn.after") return unauthorized;
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const task = tasks.get(("taskId" in input ? input.taskId : undefined) ?? actor.taskId ?? "");
  const previous = previousBoard?.tasks.find(item => item.taskId === task?.taskId);
  if (input.action === "send_back") {
    if (!task || !previous || !manages(actor, task)) return unauthorized;
    if (task.attempt !== previous.attempt + 1 || (!task.awaitingRedispatch && !task.claimMode)) return result;
    result.cancelAttempt = { taskId: task.taskId, attempt: previous.attempt };
  }
  if (input.action === "turn.after") {
    if (input.currentTurnId && input.currentTurnId !== input.turnId) return result;
    if (input.outcome !== "completed" || input.errorOutputDetected === true) {
      result.pause = { agentId: actorAgentId, reason: input.outcome === "canceled" ? "user_canceled" : "turn_failed" };
    }
  }
  if (board.status === "draining") {
    if (input.action !== "update" && input.action !== "turn.after") return result;
  } else if (!input.swarmActive || board.status !== "active") return result;
  function notifyAssignment(target: SwarmRoutingMember, summary?: string) {
    if (target.agentId === actorAgentId || target.status === "error" || input.pausedAgentIds?.has(target.agentId)) return;
    result.routes.push({
      channel: "assignment", targetAgentId: target.agentId, targetRoleId: target.roleId,
      deliveryKey: swarmMemberDeliveryKey(target), wakeReason: "dependency", peerWakeRequired: false,
      workerEpoch: target.workerEpoch, claimId: target.claimId, slotAttempt: target.slotAttempt,
      taskId: target.taskId, attempt: target.attempt, ...(summary && { summary }),
    });
  }
  if (input.action === "resolve" && input.resolution === "cancel_task") {
    if (!task || !previous || !manages(actor, task)) return unauthorized;
    if (previous.attempt !== task.attempt || previous.cancelRequested || !task.cancelRequested || !canHoldClaim(task)) return result;
    for (const claim of board.claims ?? []) {
      if (claim.taskId !== task.taskId || claim.taskAttempt !== task.attempt || !isActiveSwarmClaim(claim)) continue;
      const target = byId.get(claim.agentId);
      if (target?.claimId === claim.claimId) notifyAssignment(target, TASK_CANCELLED);
    }
    return result;
  }
  if (input.action === "assignment") {
    const target = [...byId.values()].find(member => member.workerId === input.workerId &&
      member.workerEpoch === input.workerEpoch && member.claimId === input.claimId);
    if (!target || target.parentAgentId !== actorAgentId || target.status === "error" ||
        !input.workerPool?.workers.some(worker => worker.agentId === target.agentId && worker.workerId === input.workerId) ||
        (actor.roleKind !== "commander" && actor.roleKind !== "lead")) return unauthorized;
    if (!target.taskId || !tasks.get(target.taskId)?.cancelRequested) notifyAssignment(target);
    return result;
  }
  const deferRoot = isSwarmTurnPaused(input.rootPauseReason);
  const recipients = [...byId.values()].filter(member => {
    if (member.roleKind === "commander") return deferRoot || member.status !== "error";
    if (member.status === "error") return false;
    return !!member.taskId && actionable(tasks.get(member.taskId)!) && byId.has(member.parentAgentId!);
  });
  const byTask = new Map(recipients.map(member => [member.taskId, member]));
  const sent = new Set<string>();
  const resident = isSwarmResident(input, actor);
  const owner = reservations.find(ticket => ticket.dispatchId === actor.dispatchId)?.deliveryOwner ??
    (actor.claimId || resident ? "doorbell" : undefined);
  const seat = actor.claimId ? [actor.claimId, actor.slotAttempt] : [];
  function notify(
    target: SwarmRoutingMember | undefined, wakeReason: SwarmWakeReason, source?: SwarmTask,
    summary?: string, deduplicationKey?: string, peerWakeRequired = true,
  ) {
    if (!target || target.agentId === actorAgentId || sent.has(target.agentId)) return;
    if (board.status === "draining" && wakeReason !== "completion" && wakeReason !== "blocker") return;
    // A temporary Root pause prevents delivery, but the durable intent must still be staged.
    if (!(deferRoot && target.agentId === board.rootCommanderId) &&
        (target.status === "error" || input.pausedAgentIds?.has(target.agentId))) return;
    const channel = peerWakeRequired ? "peer" : "critical";
    if (!isSwarmWakeEnabled(input.peerWakeEnabled, wakeReason, peerWakeRequired, channel)) return;
    sent.add(target.agentId);
    result.routes.push({
      channel,
      targetAgentId: target.agentId, targetRoleId: target.roleId, deliveryKey: swarmMemberDeliveryKey(target), wakeReason, peerWakeRequired,
      ...(target.claimId && { claimId: target.claimId, slotAttempt: target.slotAttempt, workerEpoch: target.workerEpoch }),
      ...(source && { taskId: source.taskId, attempt: source.attempt }),
      ...(summary && { summary: sanitizeSwarmPublicSummary(summary) }),
      ...(deduplicationKey && { deduplicationKey }),
    });
  }
  function notifyTask(taskId: string, reason: SwarmWakeReason, source?: SwarmTask, summary?: string, once?: string) {
    for (const member of recipients) {
      if (member.taskId === taskId) notify(member, reason, source, summary, once);
    }
  }
  function parentAlert(source: SwarmTask, summary?: string, deduplicationKey?: string) {
    const parent = recipients.find(member => member.agentId === actor?.parentAgentId &&
      !input.pausedAgentIds?.has(member.agentId));
    notify(parent ?? byId.get(board.rootCommanderId), "blocker", source,
      summary ?? source.blocker ?? undefined, deduplicationKey, owner !== "doorbell");
  }
  function failureAlert(source: SwarmTask) {
    parentAlert(source, "TASK_FAILED", JSON.stringify(["failed", source.taskId, source.attempt, ...seat]));
  }

  if (input.action === "post") {
    if (input.taskId && !task) return unauthorized;
    if (actor.taskId && tasks.get(actor.taskId)?.cancelRequested) return unauthorized;
    if (actor.roleKind !== "commander" && (!task || (task.ownerAgentId !== actorAgentId &&
        !(actor.claimId && task.taskId === actor.taskId) && !manages(actor, task)))) {
      return unauthorized;
    }
    const message = input.messageId ? board.messages.find(item => item.messageId === input.messageId) : undefined;
    if (input.messageId && (!message || message.authorAgentId !== actorAgentId || message.kind !== input.messageKind ||
        (message.taskId && message.taskId !== task?.taskId))) {
      return unauthorized;
    }
    const addressed = explicitRecipients(input, actor, recipients, message);
    if (typeof addressed === "string") return { ok: false, code: addressed };
    if (task?.cancelRequested) return result;
    result.toAgentIds = addressed.map(target => target.agentId);
    const bindings = addressed.flatMap(({ agentId, taskId, attempt, claimId, slotAttempt, workerEpoch }) =>
      taskId && attempt ? [{ agentId, taskId, attempt, ...(claimId && { claimId, slotAttempt, workerEpoch }) }] : []);
    if (bindings.length) result.recipientBindings = bindings;
    const summary = message?.summary ?? input.summary ?? input.body;
    if (input.messageKind === "contract") {
      const key = message?.contractKey ?? input.contractKey;
      const version = message?.contractVersion ?? input.contractVersion;
      if (!key || !isSafeSwarmPublicId(key) || !version || !Number.isSafeInteger(version) || version < 1) {
        return { ok: false, code: "INVALID_TARGET" };
      }
      const matches = (value: SwarmBoard["contracts"][number]) => value.contractKey === key && value.version === version;
      if (previousBoard?.contracts.some(matches)) return result;
      const contract = board.contracts.find(matches);
      if (contract && contract.proposedByAgentId !== actorAgentId) return unauthorized;
      const breaking = contract?.breaking ?? input.breaking;
      const note = breaking ? "破坏性变更待审，暂勿执行新版本" : "契约待审";
      const once = JSON.stringify(["contract", key, version]);
      for (const item of board.tasks) {
        if (item.contractRefs.some(ref => ref.contractKey === key)) notifyTask(item.taskId, "contract", task, note, once);
      }
      if (breaking) notify(byId.get(board.rootCommanderId), "contract", task, note, once);
      return result;
    }
    if (/^(?:收到|已阅|已收到|明白|ok|ack|noted)[.!。！\s]*$/i.test((message?.body ?? input.body ?? summary ?? "").trim())) return result;
    if (input.messageKind === "blocker" && task) parentAlert(task,
      addressed.length && !addressed.some(member => member.agentId === actor.parentAgentId) ? "TASK_BLOCKED" : summary);
    for (const target of addressed) {
      notify(target, input.messageKind === "blocker" ? "blocker" : "mention", task, summary);
    }
    return result;
  }

  if (input.action === "turn.after") {
    if (!result.pause) {
      if (!input.pausedAgentIds?.has(actorAgentId)) result.flushAgentId = actorAgentId;
    } else if (task && actionable(task)) {
      if (input.outcome === "failed") failureAlert(task);
      else {
        const code = input.outcome === "canceled" ? "TURN_CANCELED" : "TURN_ERROR_OUTPUT";
        parentAlert(task, code, JSON.stringify([code, task.taskId, task.attempt, ...seat, input.turnId ?? null]));
      }
    }
    return result;
  }
  if (input.action === "send_back" && task) {
    if (task.parentTaskId) notifyTask(task.parentTaskId, "blocker", task, "任务已退回，等待重新派发");
    return result;
  }
  if (input.action === "update") {
    if (!task || !previous) return unauthorized;
    if (task.cancelRequested || previous.cancelRequested) return result;
    const priorClaim = resident && input.previousBoard.claims?.find(claim =>
      claim.taskId === task.taskId && claim.taskAttempt === task.attempt && claim.agentId === actorAgentId &&
      claim.workerId === actor.workerId && claim.workerEpoch === actor.workerEpoch && isActiveSwarmClaim(claim));
    if (resident && task.status === "failed") {
      // The worker is idle after submission. Match the archived failure to the
      // exact seat it held before the commit, including collaborative retries.
      if (!priorClaim || task.dropped || task.cancelRequested || previous.attempt !== task.attempt ||
          !task.participations?.some(entry => entry.status === "failed" && entry.claimId === priorClaim.claimId &&
            entry.taskAttempt === task.attempt && entry.agentId === actorAgentId && entry.workerId === actor.workerId &&
            entry.workerEpoch === actor.workerEpoch && entry.slotId === priorClaim.slotId && entry.slotAttempt === priorClaim.slotAttempt)) {
        return unauthorized;
      }
      if (previous.status !== "failed") {
        notify(byId.get(board.rootCommanderId), "blocker", task, "TASK_FAILED",
          JSON.stringify(["task_failed", task.taskId, task.attempt]), false);
      }
      return result;
    }
    const completedByResident = priorClaim && submittedSwarmTask(task, actor) && task.settledClaimIds?.includes(priorClaim.claimId);
    if (!completedByResident && (task.taskId !== actor.taskId || (!actor.claimId && task.ownerAgentId !== actorAgentId))) {
      return unauthorized;
    }
    if (previous.attempt !== task.attempt || previous.status === task.status) return result;
    if (task.status === "failed") failureAlert(task);
    if (task.status === "blocked") parentAlert(task);
    if (task.status !== "done") return result;
    // Explicit waits belong to an individual seat, even on a collaborative task.
    for (const claim of board.claims ?? []) {
      if (!claim.waitingOn?.includes(task.taskId) || !isActiveSwarmClaim(claim) ||
          !claim.waitingOn.every(id => tasks.get(id)?.status === "done")) continue;
      const target = recipients.find(member => member.claimId === claim.claimId);
      notify(target, "dependency", tasks.get(claim.taskId));
    }
    for (const candidate of board.tasks) {
      if (candidate.status !== "pending" || !byTask.has(candidate.taskId)) continue;
      const prior = input.previousBoard.tasks.find(item => item.taskId === candidate.taskId);
      if (prior?.attempt === candidate.attempt && isSwarmTaskReady(board, candidate.taskId) &&
          !isSwarmTaskReady(input.previousBoard, candidate.taskId)) {
        notifyTask(candidate.taskId, "dependency", candidate);
      }
    }
    // The Commander reviews independent results. A Lead still waits for its
    // whole group, including pending pool tasks without a bound worker.
    const parent = recipients.find(member => member.agentId === actor.parentAgentId);
    if (owner !== "doorbell" || !parent) return result;
    let settled: boolean;
    if (parent.roleKind === "commander") {
      settled = !board.tasks.some(item => isUnfinishedSwarmTask(item) &&
        (item.dependsOn.includes(task.taskId) || item.waitingOn.includes(task.taskId)));
    } else {
      settled = completedByResident
        ? !board.tasks.some(item => item.parentTaskId === task.parentTaskId && actionable(item))
        : settledSiblings(board, task, byTask);
    }
    if (settled) {
      notify(parent, "completion", task, undefined, undefined, !completedByResident);
    }
    return result;
  }
  if (input.action === "resolve") {
    if (actor.roleKind !== "commander" && actor.roleKind !== "lead") return unauthorized;
    for (const item of board.tasks) {
      if (input.resolution === "unblock_task" ? item.taskId !== input.taskId :
        !item.contractRefs.some(ref => ref.contractKey === input.contractKey)) continue;
      if (!manages(actor, item)) return unauthorized;
      const before = input.previousBoard.tasks.find(old => old.taskId === item.taskId);
      if (!before || before.attempt !== item.attempt || !actionable(item)) continue;
      const ready = isSwarmTaskReady(board, item.taskId) && !isSwarmTaskReady(input.previousBoard, item.taskId);
      const resumed = (before.status === "blocked" || before.needsContractReview) && !item.needsContractReview &&
        (item.status === "claimed" || item.status === "in_progress");
      const review = !before.needsContractReview && item.needsContractReview;
      if (ready || resumed || review) {
        notifyTask(item.taskId, input.resolution === "accept_contract" ? "contract" : "dependency", item,
          review ? "契约变更需复核，暂勿执行" : undefined);
      }
    }
  }
  return result;
}

function publicToken(text: string | undefined) {
  return text && text.length <= 256 && sanitizeSwarmPublicSummary(text, 256) === text &&
    !/[\s"'\x60\\]/.test(text) ? text : "";
}

type WakeMessage = Pick<SwarmMessage, "messageId" | "kind" | "body">;

interface DoorbellWakeInput {
  events: readonly SwarmEvent[];
  afterSeq: number;
  needsResync?: boolean;
  targetRoleId?: string;
  taskId?: string;
  wakeReason?: SwarmWakeReason;
  messages?: readonly WakeMessage[];
}

const blockedNotice = "任务受阻，请查看阻塞原因并协助解决。";
const startFailureNotice = "回合启动失败，队列可能已挂起。请用户打开该会话发一条消息";

export function containsBlockedNotice(text?: string) {
  return !!text && (text.includes(blockedNotice) || /(?:^|\s)TASK_BLOCKED(?:\s|$)/.test(text));
}

const alertNotices: Record<SwarmParentAlertKind, string> = {
  turn_failed: "的工人这一轮失败了",
  turn_error_output: "的工人返回了错误",
  turn_canceled: "的工人这一轮已取消",
  turn_lost: "的工人这一轮没传回结果",
  task_failed: "任务失败了，请带上 taskId 读取任务详情，核对失败原因。",
  agent_exited_unsubmitted: "的工人已退出，尚未提交结果，请核对任务进度。",
  lead_exited_with_children: "的组长已退出，请接手检查未完成的子任务。",
  dispatch_failed: "派发失败，请先核对工人状态和派发权限。",
  dispatch_outcome_unknown: "的派发结果尚未确认，请先核对工人是否已创建。",
  reservation_timeout: "的工人预留已超时，请先核对工人状态。",
  task_stalled: "长时间没有进展，请联系负责人核实进度。",
  capacity_starved: "一直在等待可用名额，请检查并发上限和正在运行的任务。",
  orphan_task: "暂时无法推进，请检查负责人和前置任务的状态。",
};

export function swarmAlertNotice(kind: SwarmParentAlertKind, code?: string,
  recovery: { userCanceled?: boolean; collaborative?: boolean; activeHelpers?: boolean } = {}) {
  if (code === "TURN_START_FAILED" && kind !== "turn_failed") {
    return startFailureNotice + "，或归档该会话后换人。";
  }
  if (kind === "task_stalled" && code === "TASK_BLOCKED") return blockedNotice;
  if (kind.startsWith("turn_")) {
    const others = recovery.collaborative ? "等其他认领人退出，" : "";
    const children = recovery.activeHelpers ? "处理完子任务，" : "";
    const reassign = "。要换人，先归档该会话，" + others + children +
      "再用 resolve 的 reassign_task 让任务重新排队。";
    if (code === "TURN_START_FAILED") return startFailureNotice + reassign;
    const outcome = kind === "turn_error_output" && code === "UPSTREAM_TIMEOUT"
      ? "的工人等待模型响应超时" : alertNotices[kind];
    const resume = kind === "turn_canceled" || recovery.userCanceled
      ? "请用户亲自在该会话发消息，新回合成功后才会恢复"
      : "请先发消息让它继续";
    return outcome + "，" + resume + reassign;
  }
  if (kind === "dispatch_failed") {
    if (code === "PROVIDER_UNAVAILABLE") return "派发失败，模型提供商不可用。请检查提供商设置。";
    if (code === "PERMISSION_DENIED") return "派发失败，宿主拒绝了创建工人的权限请求。";
    if (code === "INVALID_ARGUMENT") return "派发失败，宿主无法接受工人的启动参数。";
    if (code === "AGENT_CREATE_REJECTED") return "派发失败，宿主拒绝创建工人。";
    if (code === "AGENT_CREATE_FAILED") return "派发失败，宿主创建工人会话失败。";
    if (code === "WORKSPACE_CREATE_UNAUTHORIZED") return "派发失败，缺少创建工作区的权限。请用户检查工作区授权。";
    if (code === "TOOL_DISABLED") return "派发失败，创建工人的工具已停用。请用户检查工具设置。";
  }
  return alertNotices[kind];
}

const stallNotices = new Map([
  ["directed_request", "还有未读消息，请查看黑板。"],
  ["continue_work", "正在等待你继续，请检查任务并更新进度。"],
  ["dispatch_ready", "已就绪，请核对任务的认领情况。"],
  ["unblock_task", blockedNotice],
  ["review", "有待确认的事项，请用 read 加 includeCompleted:true 查看黑板。"],
  ["stalled_lead", "的子任务已结束，请汇总交付结果。"],
  ["orphan_task", alertNotices.orphan_task],
]);

function wakeNotice(event: SwarmEvent, message: WakeMessage | undefined, previewChars: number) {
  if (event.kind === "message_posted") {
    const type = message?.kind;
    const label = type === "mention" ? "在问你" : type === "contract" ? "提交了契约" :
      type === "blocker" ? "需要协助" : type === "evidence" ? "提交了交付证据" : "有新消息";
    // Check the full body before shortening it. A private path or a diagnostic
    // at the end must suppress the entire preview.
    const preview = message && previewChars ? sanitizeSwarmPublicSummary(message.body, previewChars) : "";
    if (!preview || preview === "[REDACTED]") return label + "。";
    const suffix = message && message.body.length > previewChars ? "…" : "";
    return label + "「" + preview + suffix + "」";
  }
  if (event.kind === "peer_wake") {
    const code = event.summary ?? "";
    if (code === "TASK_BLOCKED") return blockedNotice;
    const kind = code.toLowerCase();
    if (Object.hasOwn(alertNotices, kind)) return swarmAlertNotice(kind as SwarmParentAlertKind);
    if (event.wakeReason === "stall") return stallNotices.get(code) ?? alertNotices.task_stalled;
    if (event.wakeReason === "completion") return "已完成，请复核交付结果。";
    if (event.wakeReason === "dependency") return "已就绪，请核对任务和依赖。";
    if (event.wakeReason === "contract") return "的契约已更新，请核对接口约定。";
    if (event.wakeReason === "blocker") return blockedNotice;
    return "有消息等你查看。";
  }
  switch (event.kind) {
    case "status_changed":
      switch (event.toStatus) {
        case "done": return "已完成，请复核交付结果。";
        case "failed": return alertNotices.task_failed;
        case "blocked": return blockedNotice;
        case "in_progress": return "已开始执行。";
        case "claimed": return "已被认领。";
        default: return "正在等待认领。";
      }
    case "blocked": return blockedNotice;
    case "contract_updated": return "的契约 " + publicToken(event.contractKey) + " 已更新，请核对约定。";
    case "claimed": return "已被认领，请核对任务和依赖。";
    case "reassigned": return "已改派，请核对最新负责人。";
    case "review_rejected": return "已退回，请查看复核意见和派发状态。";
    case "verified": return "已通过复核。";
    case "merged": return "已合并，请检查后续任务。";
    case "task_created": return "已创建，请核对任务要求。";
    case "file_claimed": return "已认领文件。";
    case "file_released": return "已释放文件。";
    case "file_conflict": return "存在文件冲突，请与持有人协调。";
    case "reserved": return "已预留工人。";
    case "bound": return "已绑定工人。";
    case "binding_reverted": return "的工人绑定已撤回。";
    case "reservation_released": return "已释放工人名额。";
    case "brief": return "的任务说明已更新。";
    case "watchdog_flagged": return "需要你检查运行状态。";
    case "run_status_changed": return "的运行状态已变更。";
    case "worker_changed": return "的工人状态已变更。";
    case "participant_changed": return "的参与情况已变更。";
    case "pool_changed": return "的工人池已更新。";
    case "task_updated": return isSwarmCancellation(event) ? "已取消，请停止并交回认领。" : "的任务信息已更新。";
  }
}

/** Only pass events returned by projectVisibleSwarmEvents for this recipient. */
export function formatDoorbellWakeMessage(input: DoorbellWakeInput): string {
  return renderDoorbellWakeMessage(input).text;
}

/** A pointer can cover retained history, but cannot stand in for an evicted alert. */
export function renderDoorbellWakeMessage(input: DoorbellWakeInput): { text: string; inline: boolean } {
  const { events, afterSeq } = input;
  const taskId = publicToken(input.taskId ?? events[0]?.taskId ?? events[0]?.toTaskId);
  if (events.length === 1 && taskId && events[0].taskId === taskId && isSwarmCancellation(events[0]) &&
      SwarmEventSchema.safeParse(events[0]).success) {
    return { inline: true, text: '🔔 ' + taskId + ' 已取消。请停止当前任务，用 team_swarm_board(action:"update", status:"failed", blocker:"CANCELLED") 交回认领以释放工位。' };
  }
  if (input.wakeReason === "dependency" && taskId && events.length <= 1) {
    return { inline: true, text: '🔔 ' + taskId + ' 已就绪。请用 team_swarm_board(action:"read") 核对认领和依赖后继续。' };
  }
  if (input.needsResync || !Number.isSafeInteger(afterSeq) || afterSeq < 0) {
    return { inline: false, text: '🔔 ' + (taskId || "黑板") + ' 的早期记录已归档，请用 team_swarm_board(action:"read") 核对当前任务。无需回执。' };
  }
  const pointer = 'team_swarm_board(action:"events", afterSeq:' + afterSeq + ')';
  const read = events.some(event => event.messageId) ? ' 用 team_swarm_board(action:"read") 查看正文。' : "";
  const footer = "请用 " + pointer + " 查看详情。" + read + "执行前核对任务版本，无需回执。";
  const heading = "🔔 " + events.length + " 条更新";
  const compact = { inline: false, text: heading + (taskId ? "，涉及 " + taskId : "") + "\n" + footer };
  if (events.length > SWARM_DOORBELL_LIMITS.maxInlineEvents) return compact;
  const rows = events.map(event => {
    const parsed = SwarmEventSchema.safeParse(event);
    if (!parsed.success) return;
    const e = parsed.data;
    const message = e.messageId ? input.messages?.find(item => item.messageId === e.messageId) : undefined;
    const label = publicToken(e.taskId ?? e.toTaskId) || taskId || publicToken(e.actorRoleId) || "团队";
    return { event: e, label, message };
  });
  const completed = rows.find(row => row?.event.toStatus === "done");
  const id = publicToken(completed?.event.taskId);
  const delivery = id ? '查看交付请用 team_swarm_board(action:"read", taskId:"' + id + '")。' : "";
  for (const previewChars of [160, 64, 20, 0]) {
    const lines = rows.map(row => row
      ? row.label + " " + wakeNotice(row.event, row.message, previewChars) : "有一条更新，请查看黑板。");
    const text = [heading, ...lines, delivery, footer].filter(Boolean).join("\n");
    if (swarmUtf8ByteLength(text) <= SWARM_DOORBELL_LIMITS.maxInlineBytes) return { inline: true, text };
    if (delivery && (!previewChars || !rows.some(row => row?.message))) {
      const shorter = [heading, ...lines, footer].join("\n");
      if (swarmUtf8ByteLength(shorter) <= SWARM_DOORBELL_LIMITS.maxInlineBytes) return { inline: true, text: shorter };
    }
    if (!rows.some(row => row?.message)) break;
  }
  return compact;
}
