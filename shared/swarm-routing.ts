import {
  isSwarmTaskReady, MAX_SWARM_MESSAGE_CHARS, type SwarmBoard, type SwarmMessage, type SwarmMessageKind, type SwarmTask,
} from "./swarm-board.ts";
import type { SwarmReservationLedger } from "./swarm-capacity.ts";
import { SwarmEventSchema, type SwarmEvent, type SwarmWakeReason } from "./swarm-events.ts";
import { isSafeSwarmPublicId, sanitizeSwarmPublicSummary, sanitizeSwarmReadableMessage, swarmUtf8ByteLength } from "./swarm-plan.ts";
import { MAX_SWARM_WAKE_ATTEMPTS, swarmDeliveryKey } from "./swarm-runtime-state.ts";
import { isSwarmRunMember, matchesSwarmRunScope, type SwarmRunMember } from "./swarm-scope.ts";

export const SWARM_DOORBELL_LIMITS = Object.freeze({
  mergeWindowMs: 500,
  minRecipientIntervalMs: 8_000,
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

export interface SwarmRoutingContext {
  board: SwarmBoard;
  reservations: SwarmReservationLedger;
  /** Current host-verified bindings, including the Root and pending bound workers. */
  members: readonly SwarmRunMember[];
}

function directory({ board, reservations, members }: SwarmRoutingContext) {
  const byId = new Map<string, SwarmRunMember>();
  const seen = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const member of members) {
    if (!isSwarmRunMember(board, member, reservations)) continue;
    const keys = ["agent:" + member.agentId];
    if (member.taskId) keys.push("task:" + member.taskId);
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
  return byId;
}

function manages(actor: SwarmRunMember, task: SwarmTask): boolean {
  return actor.roleKind === "commander" || (actor.roleKind === "lead" && task.parentTaskId === actor.taskId);
}

function visibility(context: SwarmRoutingContext, viewerAgentId: string) {
  const viewer = directory(context).get(viewerAgentId);
  if (!viewer) return;
  const root = viewer.roleKind === "commander";
  const visible = context.board.tasks.filter(task => task.taskId === viewer.taskId || manages(viewer, task));
  const tasks = new Set(visible.map(task => task.taskId));
  const contracts = new Set(visible.flatMap(task => task.contractRefs.map(ref => ref.contractKey)));
  function canReadMessage(message: SwarmMessage) {
    if (root || message.authorAgentId === viewerAgentId) return true;
    if (message.toAgentIds.length) return message.toAgentIds.includes(viewerAgentId);
    // Historical role-only messages have no evidence identifying earlier recipients.
    if (message.toRoleIds.length || message.toTaskIds.length || message.toTaskId) return false;
    return !!((message.taskId && tasks.has(message.taskId)) ||
      (message.kind === "contract" && message.contractKey && contracts.has(message.contractKey)));
  }
  return { root, tasks, contracts, canReadMessage };
}

export function projectVisibleSwarmMessages(
  context: SwarmRoutingContext, viewerAgentId: string, audience: "public" | "board" = "public",
) {
  const view = visibility(context, viewerAgentId);
  if (!view) return [];
  // A public dashboard must still recognize and reject a summary synthesized from a private body.
  const sanitize = audience === "board" ? sanitizeSwarmReadableMessage : sanitizeSwarmPublicSummary;
  return context.board.messages.filter(view.canReadMessage).map(({ operationId, fingerprint, ...message }) => ({
    ...message,
    toAgentIds: view.root || message.authorAgentId === viewerAgentId ? [...message.toAgentIds] :
      message.toAgentIds.filter(id => id === viewerAgentId),
    summary: sanitize(message.summary, MAX_SWARM_MESSAGE_CHARS),
    body: sanitize(message.body, MAX_SWARM_MESSAGE_CHARS),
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
  | (SwarmPostTarget & {
    action: "post"; messageKind: SwarmMessageKind; taskId?: string; summary?: string; body?: string;
    contractKey?: string; contractVersion?: number; breaking?: boolean; messageId?: string;
  })
  | { action: "update"; taskId: string; previousBoard: SwarmBoard }
  | { action: "resolve"; resolution: "unblock_task"; taskId: string; previousBoard: SwarmBoard }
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
}

export type SwarmWakeInput = SwarmEndedInput & WakeTrigger & {
  previousBoard?: SwarmBoard;
  replayed?: boolean;
  deduplicated?: boolean;
  lateProposal?: boolean;
};

export interface SwarmWakeRoute {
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
  peerWakeEnabled: boolean, wakeReason: SwarmWakeReason, peerWakeRequired?: boolean,
) {
  return peerWakeEnabled || (wakeReason === "blocker" && peerWakeRequired === false);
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
    cancelAttempt?: { taskId: string; attempt: number };
    cancelAgentId?: string;
    pause?: { agentId: string; reason: "user_canceled" | "turn_failed" };
    flushAgentId?: string;
  };

function actionable(task: SwarmTask) {
  return task.status !== "failed" && task.status !== "done" && !task.awaitingRedispatch;
}

function recipientKey(member: SwarmRunMember) {
  const { runId, generation, agentId, rootCommanderId } = member;
  if (member.roleKind === "commander") return swarmDeliveryKey({ runId, generation, rootCommanderId });
  // isSwarmRunMember has matched all three fields against a bound ticket.
  return swarmDeliveryKey({ runId, generation, agentId, dispatchId: member.dispatchId!, attempt: member.attempt! });
}

function explicitRecipients(
  input: Extract<SwarmWakeInput, { action: "post" }>, actor: SwarmRunMember, members: SwarmRunMember[],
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
  const eligible = committed ? members.filter(member => committed.toAgentIds.includes(member.agentId)) : members;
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

// Capture the bound ledger before releasing tickets. The host may have removed the
// exiting member already, so use the live directory only for recipients and siblings.
export function computeSwarmEndedAlerts(input: SwarmEndedInput): SwarmEndedAlert[] {
  const { board, actorAgentId, reservations } = input;
  if (!input.swarmActive || board.status !== "active" || actorAgentId === board.rootCommanderId) return [];
  const members = directory(input);
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const remaining = [...members.values()].filter(member => member.agentId !== actorAgentId && member.status !== "error");
  const byTask = new Map(remaining.map(member => [member.taskId, member]));
  const root = remaining.find(member => member.agentId === board.rootCommanderId);
  const alerts: SwarmEndedAlert[] = [];
  for (const ticket of reservations) {
    const { taskId, dispatchId, deliveryOwner, parentAgentId } = ticket;
    if (ticket.status !== "bound" || ticket.boundAgentId !== actorAgentId ||
        ticket.rootCommanderId !== board.rootCommanderId || ticket.runId !== board.runId ||
        ticket.generation !== board.generation || (deliveryOwner !== "doorbell" && deliveryOwner !== "native")) continue;
    const peerWakeRequired = deliveryOwner !== "doorbell";
    if (!isSwarmWakeEnabled(input.peerWakeEnabled, "blocker", peerWakeRequired)) continue;
    const task = tasks.get(taskId);
    if (!task || task.dropped || task.awaitingRedispatch || task.attempt !== (ticket.taskAttempt ?? 1) ||
        task.roleId !== ticket.roleId || task.returnedBy === actorAgentId ||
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
    if (!target || input.pausedAgentIds?.has(target.agentId)) continue;
    const kind = children.length ? "lead_exited_with_children" : "agent_exited_unsubmitted";
    alerts.push({
      kind, sourceAgentId: actorAgentId, taskId, attempt: task.attempt, roleId: task.roleId, dispatchId, deliveryOwner,
      targetAgentId: target.agentId, targetRoleId: target.roleId, deliveryKey: recipientKey(target),
      ...(target.agentId !== parentAgentId && { escalatedToRoot: true }),
      ...(children.length > 0 && actionable(task) && { coalescedKinds: ["agent_exited_unsubmitted"] }),
      wakeReason: "blocker", summary: kind.toUpperCase(), peerWakeRequired,
      deduplicationKey: JSON.stringify([kind, taskId, task.attempt, dispatchId]),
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
    const known = actorAgentId === board.rootCommanderId || reservations.some(ticket =>
      ticket.rootCommanderId === board.rootCommanderId && ticket.runId === board.runId &&
      ticket.generation === board.generation && ticket.boundAgentId === actorAgentId);
    return known ? { ...result, cancelAgentId: actorAgentId, routes: computeSwarmEndedAlerts(input) } : unauthorized;
  }
  const byId = directory(input);
  const actor = byId.get(actorAgentId);
  if (!actor) return unauthorized;
  if (actor.status === "error" && input.action !== "turn.after") return unauthorized;
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const task = tasks.get(("taskId" in input ? input.taskId : undefined) ?? actor.taskId ?? "");
  const previous = previousBoard?.tasks.find(item => item.taskId === task?.taskId);
  if (input.action === "send_back") {
    if (!task || !previous || !manages(actor, task)) return unauthorized;
    if (task.attempt !== previous.attempt + 1 || !task.awaitingRedispatch) return result;
    result.cancelAttempt = { taskId: task.taskId, attempt: previous.attempt };
  }
  if (input.action === "turn.after") {
    if (input.currentTurnId && input.currentTurnId !== input.turnId) return result;
    if (input.outcome !== "completed" || input.errorOutputDetected === true) {
      result.pause = { agentId: actorAgentId, reason: input.outcome === "canceled" ? "user_canceled" : "turn_failed" };
    }
  }
  if (!input.swarmActive || board.status !== "active") return result;
  const recipients = [...byId.values()].filter(member => {
    if (member.status === "error") return false;
    if (member.roleKind === "commander") return true;
    return actionable(tasks.get(member.taskId!)!) && byId.has(member.parentAgentId!);
  });
  const byTask = new Map(recipients.map(member => [member.taskId, member]));
  const sent = new Set<string>();
  const owner = reservations.find(ticket => ticket.dispatchId === actor.dispatchId)?.deliveryOwner;
  function notify(
    target: SwarmRunMember | undefined, wakeReason: SwarmWakeReason, source?: SwarmTask,
    summary?: string, deduplicationKey?: string, peerWakeRequired = true,
  ) {
    if (!target || target.status === "error" || target.agentId === actorAgentId || sent.has(target.agentId) ||
        input.pausedAgentIds?.has(target.agentId)) return;
    if (!isSwarmWakeEnabled(input.peerWakeEnabled, wakeReason, peerWakeRequired)) return;
    sent.add(target.agentId);
    result.routes.push({
      targetAgentId: target.agentId, targetRoleId: target.roleId, deliveryKey: recipientKey(target), wakeReason, peerWakeRequired,
      ...(source && { taskId: source.taskId, attempt: source.attempt }),
      ...(summary && { summary: sanitizeSwarmPublicSummary(summary) }),
      ...(deduplicationKey && { deduplicationKey }),
    });
  }
  function parentAlert(source: SwarmTask, summary?: string, deduplicationKey?: string) {
    const parent = recipients.find(member => member.agentId === actor?.parentAgentId &&
      !input.pausedAgentIds?.has(member.agentId));
    notify(parent ?? byId.get(board.rootCommanderId), "blocker", source,
      summary ?? source.blocker ?? undefined, deduplicationKey, owner !== "doorbell");
  }
  function failureAlert(source: SwarmTask) {
    parentAlert(source, "TASK_FAILED", JSON.stringify(["failed", source.taskId, source.attempt]));
  }

  if (input.action === "post") {
    if (input.taskId && !task) return unauthorized;
    if (actor.roleKind !== "commander" && (!task || (task.ownerAgentId !== actorAgentId && !manages(actor, task)))) {
      return unauthorized;
    }
    const message = input.messageId ? board.messages.find(item => item.messageId === input.messageId) : undefined;
    if (input.messageId && (!message || message.authorAgentId !== actorAgentId || message.kind !== input.messageKind ||
        (message.taskId && message.taskId !== task?.taskId))) {
      return unauthorized;
    }
    const addressed = explicitRecipients(input, actor, recipients, message);
    if (typeof addressed === "string") return { ok: false, code: addressed };
    result.toAgentIds = addressed.map(target => target.agentId);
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
        if (item.contractRefs.some(ref => ref.contractKey === key)) notify(byTask.get(item.taskId), "contract", task, note, once);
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
        parentAlert(task, code, JSON.stringify([code, task.taskId, task.attempt, input.turnId ?? null]));
      }
    }
    return result;
  }
  if (input.action === "send_back" && task) {
    if (task.parentTaskId) notify(byTask.get(task.parentTaskId), "blocker", task, "任务已退回，等待重新派发");
    return result;
  }
  if (input.action === "update") {
    if (!task || !previous || task.taskId !== actor.taskId || task.ownerAgentId !== actorAgentId) return unauthorized;
    if (previous.attempt !== task.attempt || previous.status === task.status) return result;
    if (task.status === "failed") failureAlert(task);
    if (task.status === "blocked") parentAlert(task);
    if (task.status !== "done") return result;
    for (const candidate of board.tasks) {
      if (candidate.status !== "pending" || !byTask.has(candidate.taskId)) continue;
      const prior = input.previousBoard.tasks.find(item => item.taskId === candidate.taskId);
      if (prior?.attempt === candidate.attempt && isSwarmTaskReady(board, candidate.taskId) &&
          !isSwarmTaskReady(input.previousBoard, candidate.taskId)) {
        notify(byTask.get(candidate.taskId), "dependency", candidate);
      }
    }
    if (owner === "doorbell" && settledSiblings(board, task, byTask)) {
      notify(recipients.find(member => member.agentId === actor.parentAgentId), "completion", task);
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
        notify(byTask.get(item.taskId), input.resolution === "accept_contract" ? "contract" : "dependency", item,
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

interface DoorbellWakeInput {
  events: readonly SwarmEvent[];
  afterSeq: number;
  needsResync?: boolean;
  targetRoleId?: string;
}

/** Only pass events returned by projectVisibleSwarmEvents for this recipient. */
export function formatDoorbellWakeMessage(input: DoorbellWakeInput): string {
  return renderDoorbellWakeMessage(input).text;
}

/** A pointer can cover retained history, but cannot stand in for an evicted alert. */
export function renderDoorbellWakeMessage(input: DoorbellWakeInput): { text: string; inline: boolean } {
  const { events, afterSeq } = input;
  if (input.needsResync || !Number.isSafeInteger(afterSeq) || afterSeq < 0) {
    return { inline: false, text: '🔔 事件已裁剪，请用 team_swarm_board(action:"read") 核对当前任务。无需回执。' };
  }
  const pointer = 'team_swarm_board(action:"events", afterSeq:' + afterSeq + ')';
  const read = events.some(event => event.messageId) ? '，用 team_swarm_board(action:"read") 查看正文' : "";
  const footer = "使用 " + pointer + " 查看" + read + "，执行前核对当前任务版本。无需回执。";
  const heading = "🔔 " + events.length + " 条更新";
  const compact = { inline: false, text: heading + "\n" + footer };
  if (events.length > SWARM_DOORBELL_LIMITS.maxInlineEvents) return compact;
  const lines = events.map(event => {
    // Validate the original payload before shortening any field. Never copy paths or raw tool inputs.
    const safe = SwarmEventSchema.safeParse(event);
    if (!safe.success) return "[REDACTED]";
    const e = safe.data;
    return [
      publicToken(e.actorRoleId), e.kind, publicToken(e.taskId), e.attempt && "#" + e.attempt,
      publicToken(e.contractKey), e.contractVersion && "v" + e.contractVersion, e.toStatus,
      e.summary && sanitizeSwarmPublicSummary(e.summary),
    ].filter(Boolean).join(" ");
  });
  const text = [heading, publicToken(input.targetRoleId), ...lines, footer].filter(Boolean).join("\n");
  return swarmUtf8ByteLength(text) <= SWARM_DOORBELL_LIMITS.maxInlineBytes ? { inline: true, text } : compact;
}
