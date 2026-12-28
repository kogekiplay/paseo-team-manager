import { createHash } from "node:crypto";
import {
  readSwarmJournal, SwarmEventIdSchema, type SwarmDeliveryStatus, type SwarmEvent, type SwarmEventDraft,
  type SwarmJournal, type SwarmWakeReason,
} from "../shared/swarm-events.ts";
import {
  computeSwarmWakeRoutes, projectVisibleSwarmEvents, renderDoorbellWakeMessage,
  SWARM_DOORBELL_LIMITS as limits, type SwarmRoutingContext,
} from "../shared/swarm-routing.ts";
import {
  initialSwarmDeliveryState, pruneSwarmRuntimePrivateState, swarmDeliveryKey, type SwarmDeliveryState, type SwarmPendingNotification,
  type SwarmRuntimePrivateState,
} from "../shared/swarm-runtime-state.ts";
import { isSwarmRunMember, type SwarmRunMember } from "../shared/swarm-scope.ts";
import { swarmPrivateFields } from "./swarm-snapshot-compat.ts";
import type { HostAgentQueueState } from "./paseo-types.ts";

export interface SwarmDoorbellAgentState {
  status: string;
  id?: string;
  archived?: boolean;
  archivedAt?: string | null;
  background?: boolean;
  isBusy?: boolean;
  activeTurn?: unknown;
  nextTurnPending?: boolean;
  pendingPermission?: boolean;
  pendingPermissions?: readonly unknown[];
  pendingPermissionsCount?: number;
  waitingOn?: boolean | number;
  localWaitingOn?: number;
  backgroundWork?: { count: number; runningCount?: number; heartbeatCount?: number } | null;
  /** Fresh handle.queue.list() result, including dispatching items. */
  queue: { held: boolean; items: readonly Pick<HostAgentQueueState["items"][number], "id">[] };
}

export function isSwarmAgentBusy(state: SwarmDoorbellAgentState): boolean {
  const work = state.backgroundWork;
  return state.status !== "idle" || !!(state.isBusy || state.activeTurn || state.nextTurnPending ||
    state.pendingPermission || state.pendingPermissions?.length || state.pendingPermissionsCount ||
    state.waitingOn || state.localWaitingOn || work?.count || work?.runningCount || work?.heartbeatCount ||
    state.queue.held || state.queue.items.length);
}

export function swarmMemberDeliveryKey(member: SwarmRunMember): string {
  const { runId, generation, agentId, rootCommanderId } = member;
  return member.roleKind === "commander" ? swarmDeliveryKey({ runId, generation, rootCommanderId })
    : swarmDeliveryKey({ runId, generation, agentId, dispatchId: member.dispatchId!, attempt: member.attempt! });
}

export interface SwarmDoorbellRoot extends SwarmRoutingContext, SwarmRuntimePrivateState {
  journal?: SwarmJournal;
  swarmActive: boolean;
  peerWakeEnabled: boolean;
  /** Optional additional capacity gate, evaluated on the same snapshot as the freeze. */
  canWakeAgent?: (agentId: string) => boolean;
  canAdmitWake?: (agentId: string) => boolean;
}

export interface SwarmDoorbellPatch extends Pick<SwarmRuntimePrivateState, "deliveryState" | "pendingNotifications" | "criticalAlerts" | "wakeAttempts" | "failureKeys"> {
  context?: { explicitEvents: SwarmEventDraft[] };
}

type TimerHandle = number | ReturnType<typeof setTimeout>;
type MaybePromise<T> = T | Promise<T>;

export interface SwarmDoorbellDependencies {
  withRootLock<T>(rootId: string, fn: () => Promise<T>): Promise<T>;
  /** Only local snapshots in the lock. Include the latest verified member directory. */
  readRootState(rootId: string): MaybePromise<SwarmDoorbellRoot | null>;
  /** Commit delivery state and context.explicitEvents atomically. Reject or return {ok:false} on CAS failure. */
  commitRootPatch(rootId: string, patch: SwarmDoorbellPatch, drainingReceipt?: boolean): MaybePromise<void | { ok: boolean }>;
  sendAgentMessage(agentId: string, text: string, options: {
    sourceAgentId: string; activeTurnBehavior: "queue"; messageId: string;
  }): Promise<void>;
  currentRootState?(rootId: string): SwarmDoorbellRoot | null;
  inspectAgentState(agentId: string): Promise<SwarmDoorbellAgentState | null>;
  /** Post-commit observer. The patch already contains the journal draft. */
  appendPeerWakeEvent?(rootId: string, event: SwarmEventDraft): void;
  onPendingWakeupChange?(rootId: string, agentIds: ReadonlySet<string>): void;
  /** Let the host's shared Watchdog schedule status/queue checks across Roots. */
  onBusyDeadline?(rootId: string): MaybePromise<void>;
  onIdleTurn?(agentId: string, openSeq: number): void;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
}

export interface SwarmDoorbellRingOptions {
  turnEnded?: boolean;
  deliveryKey?: string;
}

export interface SwarmDoorbellTurn {
  rootId?: string;
  turnId?: string | null;
  /** Pass the token returned by markTurnStarted for hosts without a turn ID. */
  openSeq?: number;
  deliveryKey?: string;
}

type Intent = Exclude<SwarmPendingNotification, { needsResync: true }> & { revision?: number };
type Outcome = "completed" | "canceled" | "failed";
type Failure = "retryable" | "permanent" | "ambiguous";
type Target = { root: SwarmDoorbellRoot; member: SwarmRunMember; key: string; cursor: SwarmDeliveryState };
interface Lane {
  rootId: string;
  agentId: string;
  key?: string;
  tail?: Promise<void>;
  pending: boolean;
  canceled?: boolean;
  busy?: boolean;
  recheckAt?: number;
  timer?: { handle: TimerHandle; at: number };
  awaitingStart?: string;
}
type Authorizations = NonNullable<NonNullable<SwarmDeliveryState["inFlightPayload"]>["authorizations"]>;
interface Batch {
  authorizations: Authorizations;
  fromSeq: number;
  throughSeq: number;
  count: number;
  reason: SwarmWakeReason;
  actor: SwarmRunMember;
  taskId?: string;
  attempt?: number;
  text: string;
  fingerprints: string[];
  senders: Set<string>;
  mentions: Set<string>;
}
type WakeDetails = Pick<Batch, "fromSeq" | "throughSeq" | "count" | "reason" | "taskId" | "attempt"> &
  Partial<Pick<Batch, "actor" | "fingerprints" | "authorizations">>;
interface Flight {
  prior: SwarmDeliveryState;
  at: number;
  key: string;
  messageId: string;
  payloadHash: string;
  batch: Batch;
}
interface Stamp {
  at: number;
  target: string;
  senders: Set<string>;
  mentions: Set<string>;
  fingerprints: string[];
  progress: number;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const clearFlight = { inFlightMessageId: null, inFlightThroughSeq: null, inFlightPayloadHash: null, inFlightPayload: undefined, receiptProbes: undefined };
const resetRetry = { retryCount: 0, nextRetryAtMs: null };
const closed = new Set(["closed", "archived", "missing", "not_found"]);
const permanent = new Set(["AGENT_CLOSED", "AGENT_ARCHIVED", "AGENT_NOT_FOUND", "NOT_FOUND", "CLOSED", "ARCHIVED"]);
const retryable = new Set(["NOT_ENQUEUED", "NOT_ACCEPTED", "QUEUE_FULL", "RATE_LIMITED", "RETRYABLE", "EAGAIN", "ECONNREFUSED"]);

function failureKind(error: unknown): Failure {
  const detail = error as { code?: unknown; message?: unknown; retryable?: boolean; accepted?: boolean };
  const code = String(detail?.code ?? detail?.message ?? error).toUpperCase();
  if (permanent.has(code) || /\bAGENT (?:IS |WAS )?(?:CLOSED|ARCHIVED|NOT FOUND|DOES NOT EXIST)\b/.test(code)) return "permanent";
  if (/TIME[ _]?OUT|TIMED OUT|UNKNOWN|AMBIGUOUS/.test(code)) return "ambiguous";
  if (detail?.accepted === false || detail?.retryable || retryable.has(code)) return "retryable";
  return "ambiguous";
}

function memberFor(root: SwarmDoorbellRoot, agentId: string): SwarmRunMember | undefined {
  const found = root.members.filter(m => m.agentId === agentId);
  const [member] = found;
  if (found.length !== 1 || !isSwarmRunMember(root.board, member, root.reservations)) return;
  if (member.roleKind !== "commander" && root.members.some(other => other !== member &&
      (other.taskId === member.taskId || (member.createNonce && other.createNonce === member.createNonce)))) return;
  if (member.parentAgentId) {
    const expectedRole = member.roleKind === "helper" ? "lead" : "commander";
    const parent = root.members.find(entry => entry.agentId === member.parentAgentId);
    if (parent?.roleKind !== expectedRole || !memberFor(root, parent.agentId)) return;
  }
  return member;
}

function targetFor(root: SwarmDoorbellRoot | null, agentId: string, expectedKey?: string, pause = false): Target | undefined {
  if (!root) return;
  const member = memberFor(root, agentId);
  if (!member) return;
  const job = root.dispatchJobs?.find(job => job.dispatchId === member.dispatchId);
  if (!pause && job && !["queued", "started", "manual"].includes(job.phase)) return;
  const key = swarmMemberDeliveryKey(member);
  if (expectedKey && expectedKey !== key) return;
  let cursor = root.deliveryState?.[key];
  if (!cursor) {
    // An old snapshot has no backlog. Only explicit, atomically committed intents can predate the head.
    let head = readSwarmJournal(root).seq;
    for (const item of root.pendingNotifications ?? []) {
      if (item.needsResync || item.deliveryKey === key) head = Math.min(head, item.fromSeq - 1);
    }
    for (const alert of root.criticalAlerts ?? []) {
      if (alert.deliveryKey === key) head = Math.min(head, alert.eventSeq - 1);
    }
    cursor = initialSwarmDeliveryState(head);
  }
  return { root, key, member, cursor };
}

function prune(root: SwarmDoorbellRoot, key: string, through: number) {
  const pendingNotifications = (root.pendingNotifications ?? []).filter(item => {
    if (!item.needsResync) return item.deliveryKey !== key || item.throughSeq > through;
    // A range represents only the recoverable directed intents in the
    // retained window. A receipt from one recipient cannot retire another's.
    const events = readSwarmJournal(root).events.filter(event =>
      event.seq >= item.fromSeq && event.seq <= item.throughSeq);
    return root.members.some(member => {
      const target = targetFor(root, member.agentId);
      if (!target || target.cursor.pausedReason === "closed") return false;
      const task = root.board.tasks.find(task => task.taskId === member.taskId);
      if (task?.status === "done" || task?.status === "failed") return false;
      const covered = Math.max(target.cursor.lastReadSeq, target.cursor.lastNudgedSeq,
        target.cursor.retiredThroughSeq ?? 0, target.key === key ? through : 0);
      if (covered >= item.throughSeq) return false;
      return recoverRange(target, events).some(intent => intent.throughSeq > covered &&
        intent.actorAgentId && memberFor(root, intent.actorAgentId));
    });
  });
  const criticalAlerts = root.criticalAlerts?.filter(alert => alert.deliveryKey !== key || alert.eventSeq > through);
  return { pendingNotifications, ...(criticalAlerts && { criticalAlerts }) };
}

function unreadRequests(cursor: SwarmDeliveryState, through: number, items: Authorizations = []) {
  const prior = cursor.unreadRequestSeqs ?? (cursor.firstUnreadRequestSeq ? [cursor.firstUnreadRequestSeq] : []);
  const delivered = items.filter(item => item.reason === "mention").map(item => item.seq);
  const seqs = [...new Set([...prior, ...delivered])].filter(seq => seq > through).sort((a, b) => a - b);
  return { firstUnreadRequestSeq: seqs[0], unreadRequestSeqs: seqs.length ? seqs : undefined };
}

function peerWake(member: { agentId: string; roleId?: string }, batch: WakeDetails, deliveryStatus: SwarmDeliveryStatus, summary: string): SwarmEventDraft {
  const draft: SwarmEventDraft = {
    kind: "peer_wake", targetAgentId: member.agentId, targetRoleId: member.roleId,
    actorAgentId: batch.actor?.agentId, actorRoleId: batch.actor?.roleId, wakeReason: batch.reason,
    deliveryStatus, summary, count: batch.count, fromSeq: batch.fromSeq, throughSeq: batch.throughSeq,
    ...(batch.taskId && { taskId: batch.taskId, attempt: batch.attempt }),
  };
  for (const field of ["targetAgentId", "targetRoleId", "actorAgentId", "actorRoleId", "taskId"] as const) {
    if (!SwarmEventIdSchema.safeParse(draft[field]).success) delete draft[field];
  }
  return draft;
}

// A compacted Root range is not a broadcast. Recover only positive addressing evidence.
function recoverRange(target: Target, events: readonly SwarmEvent[]): Intent[] {
  const { root, member, key } = target;
  const messages = new Map(root.board.messages.map(message => [message.messageId, message]));
  const intents: Intent[] = [];
  for (const event of projectVisibleSwarmEvents(root, member.agentId, events)) {
    if (event.kind === "peer_wake" && event.deliveryStatus === "deferred" && event.targetAgentId === member.agentId &&
        event.wakeReason === "blocker" && (event.summary === "TASK_BLOCKED" || event.summary === "TASK_FAILED")) {
      const source = event.actorAgentId ?? root.members.find(m =>
        m.taskId === event.taskId && m.attempt === event.attempt)?.agentId;
      if (source) intents.push({ deliveryKey: key, actorAgentId: source, wakeReason: "blocker",
        taskId: event.taskId, attempt: event.attempt, fromSeq: event.seq, throughSeq: event.seq,
        escalation: event.summary, revision: event.revision });
      continue;
    }
    const message = event.messageId && messages.get(event.messageId);
    if (!message || !message.toAgentIds.includes(member.agentId)) continue;
    intents.push({ deliveryKey: key, actorAgentId: message.authorAgentId, wakeReason: message.kind === "blocker" ? "blocker" : "mention",
      fromSeq: event.seq, throughSeq: event.seq });
  }
  return intents;
}

function authorization(root: SwarmDoorbellRoot, sender: SwarmRunMember, recipient: SwarmRunMember, reason: SwarmWakeReason) {
  const ticket = root.reservations.find(item => item.dispatchId === sender.dispatchId);
  const parent = sender.parentAgentId === recipient.agentId;
  const managed = ticket?.deliveryOwner === "doorbell";
  if (reason === "completion" && (!managed || !parent)) return;
  const peerWakeRequired = !(managed && (parent || recipient.roleKind === "commander") &&
    (reason === "completion" || reason === "blocker"));
  if (!peerWakeRequired || root.peerWakeEnabled) return { senderAgentId: sender.agentId, reason, peerWakeRequired };
}

function collect(target: Target, history: readonly Stamp[]) {
  const { root, member, key, cursor } = target;
  const journal = readSwarmJournal(root);
  const after = Math.max(cursor.lastNudgedSeq, cursor.retiredThroughSeq ?? 0,
    cursor.inFlightMessageId ? 0 : cursor.lastReadSeq);
  const last = cursor.inFlightThroughSeq ?? journal.seq;
  const intents: Intent[] = [];
  for (const item of root.pendingNotifications ?? []) {
    if (item.throughSeq <= after || item.fromSeq > last) continue;
    if (item.needsResync) {
      intents.push(...recoverRange(target, journal.events.filter(e =>
        e.seq > after && e.seq >= item.fromSeq && e.seq <= Math.min(last, item.throughSeq))));
    } else if (item.deliveryKey === key) {
      intents.push({ ...item, fromSeq: Math.max(after + 1, item.fromSeq), throughSeq: Math.min(last, item.throughSeq) });
    }
  }
  // Overlay the original directed escalation on any surviving journal copy.
  // A resync range may already have been retired for the other recipients.
  const indexed = new Map<number, Intent>();
  for (const alert of root.criticalAlerts ?? []) {
    if (alert.deliveryKey !== key || alert.recipientAgentId !== member.agentId ||
        alert.eventSeq <= after || alert.eventSeq > last) continue;
    indexed.set(alert.eventSeq, {
      actorAgentId: alert.senderAgentId, deliveryKey: key, taskId: alert.taskId, attempt: alert.attempt,
      fromSeq: alert.eventSeq, throughSeq: alert.eventSeq, wakeReason: "blocker", escalation: alert.kind,
      revision: alert.revision,
    });
  }
  const ordered = [...indexed.values(), ...intents.filter(item => !indexed.has(item.fromSeq))];
  ordered.sort((a, b) => a.fromSeq - b.fromSeq);
  const selected = new Map<number, SwarmEvent>();
  const alerts: SwarmEvent[] = [];
  let alertText: string | undefined;
  const authorizations: Authorizations = [];
  const senders = new Set<string>();
  const mentions = new Set<string>();
  const fingerprints = new Set<string>();
  const seen = new Set(history.filter(stamp => stamp.target === member.agentId).flatMap(stamp => stamp.fingerprints));
  let first: Intent | undefined;
  let actor: SwarmRunMember | undefined;
  let throughSeq = 0;
  let needsResync = false;
  let suppressed = "STALE_INTENT";
  const visible = projectVisibleSwarmEvents(root, member.agentId, journal.events.filter(event =>
    event.seq > after && event.seq <= last && event.kind !== "watchdog_flagged"));
  for (const item of ordered) {
    const { wakeReason, taskId, attempt } = item;
    const task = taskId && root.board.tasks.find(t => t.taskId === taskId);
    if (taskId && (!task || (attempt && task.attempt !== attempt))) continue;
    // A private blocker never grants its parent access to the original message.
    const events: SwarmEvent[] = item.escalation ? [{
      seq: item.fromSeq, revision: item.revision ?? root.board.revision, atMs: root.board.updatedAtMs, kind: "peer_wake",
      summary: item.escalation, taskId, attempt, wakeReason, deliveryStatus: "deferred", targetAgentId: member.agentId,
    }] : visible.filter(event => event.seq >= item.fromSeq && event.seq <= item.throughSeq &&
      (event.kind !== "peer_wake" || (event.deliveryStatus === "deferred" && event.targetAgentId === member.agentId &&
        (wakeReason === "stall" || (wakeReason === "blocker" && event.summary === "TASK_FAILED")))));
    const source = item.actorAgentId ?? events[0]?.actorAgentId ??
      root.board.messages.find(message => message.messageId === events[0]?.messageId)?.authorAgentId;
    const sender = source && memberFor(root, source);
    if (!sender || sender.agentId === member.agentId) continue;
    const grant = authorization(root, sender, member, wakeReason);
    if (!grant) {
      suppressed = "DELIVERY_OWNER";
      continue;
    }
    const evicted = item.fromSeq <= journal.evictedThroughSeq;
    if (!events.length && !evicted && wakeReason !== "dependency") continue;
    const content = events.map(event => {
      const message = event.messageId && root.board.messages.find(m => m.messageId === event.messageId);
      return message ? [message.kind, message.summary, message.body] :
        [event.kind, event.taskId, event.attempt, event.toStatus, event.contractKey, event.contractVersion,
          event.summary, event.taskVersion, wakeReason === "stall" || item.escalation ? event.seq : undefined];
    });
    const fingerprint = hash(JSON.stringify([sender.agentId, wakeReason, taskId, attempt, content.length ? content : item.fromSeq]));
    if ((!cursor.inFlightMessageId && seen.has(fingerprint)) || fingerprints.has(fingerprint)) {
      suppressed = "DUPLICATE";
      if (fingerprints.has(fingerprint)) {
        throughSeq = Math.max(throughSeq, item.throughSeq);
        authorizations.push({ ...grant, seq: item.throughSeq, taskId, attempt });
      }
      continue;
    }
    if (item.escalation) {
      // Stop at the first alert that cannot be rendered. Nothing beyond
      // this prefix may enter the frozen grants, rate budget or receipt.
      const candidate = { events: [...alerts, events[0]], afterSeq: (first ?? item).fromSeq - 1 };
      let rendered = renderDoorbellWakeMessage({ ...candidate, targetRoleId: member.roleId });
      if (!rendered.inline && !alerts.length) {
        // A single 256-character task ID always fits without the optional role.
        rendered = renderDoorbellWakeMessage(candidate);
      }
      if (!rendered.inline) break;
      alerts.push(events[0]);
      alertText = rendered.text;
    }
    authorizations.push({ ...grant, seq: item.throughSeq, taskId, attempt });
    if (!first || (item.escalation && !first.escalation)) {
      first = item;
      actor = sender;
    }
    throughSeq = Math.max(throughSeq, item.throughSeq);
    senders.add(sender.agentId);
    if (wakeReason === "mention") mentions.add(sender.agentId);
    fingerprints.add(fingerprint);
    needsResync ||= (evicted && !item.escalation) || !events.length;
    for (const event of events) selected.set(event.seq, event);
  }
  if (!first || !actor) return { suppressed, intents: ordered };
  const events = [...selected.values()].sort((left, right) => left.seq - right.seq);
  const fromSeq = Math.min(first.fromSeq, events[0]?.seq ?? first.fromSeq);
  const rendered = renderDoorbellWakeMessage({ events, afterSeq: fromSeq - 1, needsResync, targetRoleId: member.roleId });
  // Ordinary updates can share a history pointer. Escalations need their own lines.
  const text = !rendered.inline && alertText ? alertText : rendered.text;
  const batch: Batch = { authorizations, actor, senders, mentions, fingerprints: [...fingerprints], fromSeq, throughSeq,
    taskId: first.taskId, attempt: first.attempt, reason: first.wakeReason, text, count: events.length || 1 };
  return { batch, intents: ordered };
}

// Queue evidence settles what was sent, even if the sender or peer-wake
// permission is no longer eligible for a replay.
function frozenReceipt(cursor: SwarmDeliveryState): WakeDetails | undefined {
  const payload = cursor.inFlightPayload;
  const throughSeq = cursor.inFlightThroughSeq;
  if (!payload || throughSeq === null || hash(payload.text) !== cursor.inFlightPayloadHash) return;
  const { fromSeq, count, reason, taskId, attempt } = payload;
  const authorizations = payload.authorizations?.filter(item => item.seq >= fromSeq && item.seq <= throughSeq);
  return { fromSeq, throughSeq, count, reason, taskId, attempt, authorizations };
}

function frozenBatch(target: Target): Batch | undefined {
  const { cursor, root, member } = target;
  const payload = cursor.inFlightPayload;
  if (!payload || hash(payload.text) !== cursor.inFlightPayloadHash) return;
  const actor = memberFor(root, payload.sourceAgentId);
  if (!actor || actor.agentId === member.agentId) return;
  const senders = new Set<string>();
  for (const key of payload.senderKeys) {
    const sender = root.members.find(entry => swarmMemberDeliveryKey(entry) === key);
    if (!sender || !memberFor(root, sender.agentId)) return;
    senders.add(sender.agentId);
  }
  if (!senders.has(actor.agentId) || !payload.authorizations?.length) return;
  for (const item of payload.authorizations) {
    const sender = memberFor(root, item.senderAgentId);
    if (!sender || !senders.has(item.senderAgentId) || (item.peerWakeRequired && !root.peerWakeEnabled) ||
        !authorization(root, sender, member, item.reason) || (item.taskId && !root.board.tasks.some(task =>
          task.taskId === item.taskId && (!item.attempt || task.attempt === item.attempt)))) return;
  }
  return { ...payload, authorizations: payload.authorizations, actor, senders,
    mentions: new Set(payload.mentions), throughSeq: cursor.inFlightThroughSeq!,
    fingerprints: [] };
}

function rateDeadline(batch: Batch, target: Target, history: Stamp[], now: number) {
  const { cursor, member, root } = target;
  let deadline = cursor.lastWakeAtMs === null ? 0 : cursor.lastWakeAtMs + limits.minRecipientIntervalMs;
  const recipient = history.filter(stamp => stamp.target === member.agentId);
  function limit(stamps: Stamp[], max: number) {
    if (stamps.length >= max) deadline = Math.max(deadline, stamps[stamps.length - max].at + limits.rateWindowMs);
  }
  limit(history, limits.runPerMinute);
  limit(recipient, limits.recipientPerMinute);
  for (const sender of batch.senders) {
    limit(recipient.filter(stamp => stamp.senders.has(sender)), limits.pairPerMinute);
    if (!batch.mentions.has(sender)) continue;
    const rootSender = sender === root.board.rootCommanderId && memberFor(root, sender)?.roleKind === "commander";
    limit(history.filter(stamp => stamp.mentions.has(sender)),
      rootSender ? limits.rootSenderMentionsPerMinute : limits.senderMentionsPerMinute);
    // Count only alternating, unsolicited mentions without intervening business progress.
    let previous = sender;
    let rounds = 0;
    for (const stamp of history.slice().reverse()) {
      if (stamp.progress !== (root.stallState?.lastProgressEventSeq ?? 0)) break;
      const reverse = stamp.target === sender && stamp.mentions.has(member.agentId);
      const forward = stamp.target === member.agentId && stamp.mentions.has(sender);
      if (!reverse && !forward) continue;
      if (stamp.target !== previous) break;
      if (++rounds >= limits.maxNoProgressRounds) return { deadline: now + limits.circuitBreakerMs, circuit: true };
      previous = reverse ? member.agentId : sender;
    }
  }
  return { deadline, circuit: false };
}

/** Consumes notification intents committed with the board. One lane per Root/recipient, never per sender. */
export class SwarmDoorbell {
  private readonly deps: SwarmDoorbellDependencies;
  private readonly now: () => number;
  private readonly lanes = new Map<string, Lane>();
  private readonly sending = new Set<string>();
  private readonly active = new Map<string, SwarmDoorbellTurn & { recheckAt?: number }>();
  private readonly stopping = new Map<string, { rootId: string; deliveryKey?: string }>();
  private readonly unscopedStops = new Map<string, { outcome: "canceled" | "failed"; turn: SwarmDoorbellTurn }>();
  private readonly history = new Map<string, Stamp[]>();
  private openSeq = 0;
  private disposed = false;

  constructor(deps: SwarmDoorbellDependencies) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  getActiveTurnAgentIds(rootId?: string): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const [agentId, turn] of this.active) {
      if (!rootId || turn.rootId === rootId) ids.add(agentId);
    }
    return ids;
  }

  getPendingWakeupAgentIds(rootId?: string): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const lane of this.lanes.values()) {
      if (lane.pending && (rootId === undefined || lane.rootId === rootId)) ids.add(lane.agentId);
    }
    return ids;
  }

  busyDeadline(rootId: string) {
    let earliest: number | undefined;
    for (const lane of this.lanes.values()) {
      if (lane.rootId === rootId && lane.recheckAt !== undefined) {
        earliest = Math.min(earliest ?? Infinity, lane.recheckAt);
      }
    }
    for (const turn of this.active.values()) {
      if (turn.rootId === rootId && turn.recheckAt !== undefined) {
        earliest = Math.min(earliest ?? Infinity, turn.recheckAt);
      }
    }
    return earliest;
  }

  bindTurnScope(agentId: string, openSeq: number, scope: { rootId: string; deliveryKey: string }, uncertain: boolean) {
    const turn = this.active.get(agentId);
    if (turn?.openSeq !== openSeq || (turn.deliveryKey && turn.deliveryKey !== scope.deliveryKey)) return;
    turn.rootId = scope.rootId;
    turn.deliveryKey = scope.deliveryKey;
    if (uncertain) {
      turn.recheckAt = this.now() + limits.minRecipientIntervalMs;
      return this.deps.onBusyDeadline?.(scope.rootId);
    }
  }

  async recheckBusy(rootId: string, nowMs: number) {
    for (const [agentId, turn] of this.active) {
      if (turn.rootId !== rootId || !turn.openSeq || (turn.recheckAt ?? Infinity) > nowMs) continue;
      const host = await this.inspect(agentId);
      if (this.active.get(agentId) !== turn) continue;
      if (typeof host === "string" || isSwarmAgentBusy(host)) {
        turn.recheckAt = this.now() + limits.minRecipientIntervalMs;
        continue;
      }
      this.deps.onIdleTurn?.(agentId, turn.openSeq);
      await this.markTurnEnded(agentId, "completed", turn);
    }
    const due = [...this.lanes.values()].filter(lane =>
      lane.rootId === rootId && lane.recheckAt !== undefined && lane.recheckAt <= nowMs);
    await Promise.allSettled(due.map(lane => this.flush(rootId, lane.agentId, { deliveryKey: lane.key })));
  }

  private pending(lane: Lane, value: boolean) {
    if (lane.pending === value || ((this.disposed || lane.canceled) && value)) return;
    lane.pending = value;
    try {
      this.deps.onPendingWakeupChange?.(lane.rootId, this.getPendingWakeupAgentIds(lane.rootId));
    } catch {
      // The live set is still available to capacity calculations and disposal must finish.
    }
  }

  private cancelTimer(lane: Lane) {
    if (!lane.timer) return;
    (this.deps.clearTimeoutFn ?? clearTimeout)(lane.timer.handle);
    lane.timer = undefined;
  }

  private clear(lane: Lane) {
    this.cancelTimer(lane);
    lane.awaitingStart = undefined;
    lane.recheckAt = undefined;
    lane.busy = false;
    this.pending(lane, false);
  }

  private schedule(lane: Lane, at: number) {
    if (this.disposed || lane.canceled || lane.timer?.at === at) return;
    this.cancelTimer(lane);
    const deliveryKey = lane.key;
    const handle = (this.deps.setTimeoutFn ?? setTimeout)(() => {
      if (lane.timer?.handle !== handle || this.disposed) return;
      lane.timer = undefined;
      // Timer failures leave the committed intent/freeze available for recovery on the next activity.
      void this.flush(lane.rootId, lane.agentId, { deliveryKey }).catch(() => {});
    }, Math.max(0, at - this.now()));
    lane.timer = { at, handle };
    if (typeof handle !== "number") handle.unref?.();
  }

  private serial(rootId: string, agentId: string, work: (lane: Lane) => Promise<void>): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const id = JSON.stringify([rootId, agentId]);
    const lane: Lane = this.lanes.get(id) ?? { rootId, agentId, pending: false };
    this.lanes.set(id, lane);
    const next = (lane.tail ?? Promise.resolve()).then(() => {
      if (!this.disposed && !lane.canceled) return work(lane);
    });
    const tail = next.catch(() => {
      if (lane.pending && !this.isStopped(agentId) && !this.active.has(agentId)) {
        this.schedule(lane, this.now() + limits.minRecipientIntervalMs);
      } else this.clear(lane);
    }).finally(() => {
      if (this.lanes.get(id) === lane && lane.tail === tail && !lane.timer && !lane.pending) this.lanes.delete(id);
    });
    lane.tail = tail;
    return next;
  }

  ring(rootId: string, recipientAgentId: string, options: SwarmDoorbellRingOptions = {}): Promise<void> {
    return this.enqueue(rootId, recipientAgentId, options, false);
  }

  flush(rootId: string, recipientAgentId: string, options: SwarmDoorbellRingOptions = {}): Promise<void> {
    return this.enqueue(rootId, recipientAgentId, options, true);
  }

  private enqueue(rootId: string, agentId: string, options: SwarmDoorbellRingOptions, flush: boolean) {
    // Hooks may arrive before the first directed message has established a lane.
    const stop = this.unscopedStops.get(agentId);
    if (stop) {
      if (options.deliveryKey) return this.persistStop(rootId, agentId, options.deliveryKey);
      if (stop.turn.rootId && stop.turn.rootId !== rootId) return Promise.resolve();
      this.unscopedStops.delete(agentId);
      return this.markTurnEnded(agentId, stop.outcome, { ...stop.turn, rootId, openSeq: undefined });
    }
    return this.serial(rootId, agentId, lane => this.deliver(lane, options, flush));
  }

  isStopped(agentId: string) {
    return this.stopping.has(agentId) || this.unscopedStops.has(agentId);
  }

  registerStop(agentId: string, outcome: "failed" | "canceled", turn: SwarmDoorbellTurn) {
    this.unscopedStops.set(agentId, { outcome, turn });
    for (const lane of this.lanes.values()) if (lane.agentId === agentId) this.clear(lane);
  }

  async persistStop(rootId: string, agentId: string, deliveryKey: string) {
    const stop = this.unscopedStops.get(agentId);
    if (!stop || (stop.turn.rootId && stop.turn.rootId !== rootId) ||
        (stop.turn.deliveryKey && stop.turn.deliveryKey !== deliveryKey)) return;
    this.unscopedStops.delete(agentId);
    await this.markTurnEnded(agentId, stop.outcome, { ...stop.turn, rootId, deliveryKey });
  }

  markTurnStarted(agentId: string, turn: SwarmDoorbellTurn = {}): number {
    if (this.disposed) return 0;
    const openSeq = ++this.openSeq;
    const started = { ...turn, openSeq };
    for (const lane of this.lanes.values()) {
      if (lane.agentId !== agentId || (turn.rootId && turn.rootId !== lane.rootId) ||
          (turn.deliveryKey && lane.key && turn.deliveryKey !== lane.key)) continue;
      started.rootId ??= lane.rootId;
      started.deliveryKey ??= lane.key;
      this.clear(lane);
    }
    this.active.set(agentId, started);
    return openSeq;
  }

  async markTurnEnded(agentId: string, outcome: Outcome, turn: SwarmDoorbellTurn = {}): Promise<void> {
    if (this.disposed) return;
    const active = this.active.get(agentId);
    if ((turn.openSeq !== undefined && turn.openSeq !== active?.openSeq) ||
        (active?.turnId && active.turnId !== turn.turnId) ||
        (active?.rootId && turn.rootId && active.rootId !== turn.rootId) ||
        (active?.deliveryKey && turn.deliveryKey && active.deliveryKey !== turn.deliveryKey)) return;
    this.active.delete(agentId);
    const rootId = turn.rootId ?? active?.rootId;
    const roots = rootId ? new Set([rootId]) : new Set([...this.lanes.values()]
      .filter(lane => lane.agentId === agentId).map(lane => lane.rootId));
    const deliveryKey = turn.deliveryKey ?? active?.deliveryKey;
    if (!roots.size && outcome !== "completed") {
      this.unscopedStops.set(agentId, { outcome, turn: { ...turn, deliveryKey } });
      return;
    }
    for (const id of roots) {
      if (outcome === "completed") {
        await this.ring(id, agentId, { turnEnded: true, deliveryKey });
        continue;
      }
      let parent: string | undefined;
      const barrier = { rootId: id, deliveryKey };
      this.stopping.set(agentId, barrier);
      await this.serial(id, agentId, async lane => {
        this.clear(lane);
        parent = await this.deps.withRootLock(id, async () => {
          const target = targetFor(await this.deps.readRootState(id), agentId, deliveryKey ?? lane.key, true);
          if (this.disposed || lane.canceled) return;
          if (!target) {
            this.registerStop(agentId, outcome, { ...turn, rootId: id, deliveryKey, openSeq: undefined });
            return;
          }
          const { root, cursor, key } = target;
          const pausedReason = outcome === "failed" ? "turn_failed" : "user_canceled";
          if (turn.turnId ? cursor.lastOutcomeTurnId === turn.turnId : cursor.pausedReason === pausedReason) return;
          const pausedAgentIds = new Set(root.members.filter(m => isSwarmRunMember(root.board, m, root.reservations) &&
            root.deliveryState?.[swarmMemberDeliveryKey(m)]?.pausedReason).map(m => m.agentId));
          const result = computeSwarmWakeRoutes({ ...root, action: "turn.after", actorAgentId: agentId,
            turnId: turn.turnId, outcome, pausedAgentIds });
          const route = result.ok && result.routes[0];
          const next: SwarmDeliveryState = { ...cursor, ...resetRetry, pausedReason,
            lastOutcomeTurnId: SwarmEventIdSchema.safeParse(turn.turnId).data ?? null };
          const patch: SwarmDoorbellPatch = { deliveryState: { ...root.deliveryState, [key]: next } };
          const pending = root.pendingNotifications ?? [];
          const failureKey = route && route.deduplicationKey && hash(route.deduplicationKey);
          if (!route || (failureKey && root.failureKeys?.includes(failureKey))) {
            await this.commit(id, patch);
            return;
          }
          // Allocate a journal position and a directed intent together. Never re-route ordinary peer_wake events.
          const seq = readSwarmJournal(root).seq + 1;
          const { taskId, attempt, targetAgentId, wakeReason } = route;
          const recipient = memberFor(root, targetAgentId);
          if (!recipient) {
            await this.commit(id, patch);
            return;
          }
          if (failureKey) patch.failureKeys = [...root.failureKeys ?? [], failureKey];
          if (taskId && attempt) {
            patch.criticalAlerts = [...root.criticalAlerts ?? [], { kind: "TASK_FAILED", senderAgentId: agentId,
              recipientAgentId: targetAgentId, deliveryKey: route.deliveryKey, taskId, attempt, eventSeq: seq,
              revision: root.board.revision }];
          }
          patch.pendingNotifications = [...pending, { fromSeq: seq, throughSeq: seq, actorAgentId: agentId,
            deliveryKey: route.deliveryKey, wakeReason, taskId, attempt, escalation: "TASK_FAILED" }];
          await this.commit(id, patch, peerWake(recipient, { actor: target.member, reason: wakeReason,
            taskId, attempt, fromSeq: seq, throughSeq: seq, count: 1 }, "deferred", "TASK_FAILED"));
          return route.targetAgentId;
        });
      }).catch(error => {
        // Cancellation or a replacement turn retires this write's authority.
        if (this.disposed || this.stopping.get(agentId) !== barrier) return;
        // Fail closed until the pause itself can be saved, even on a transient store failure.
        this.unscopedStops.set(agentId, { outcome, turn: { ...turn, rootId: id, deliveryKey, openSeq: undefined } });
        throw error;
      }).finally(() => {
        if (this.stopping.get(agentId) === barrier) this.stopping.delete(agentId);
      });
      if (parent) await this.ring(id, parent);
    }
  }

  async markAgentRead(rootId: string, agentId: string, upToSeq: number, deliveryKey?: string,
    covered?: (event: SwarmEvent) => boolean): Promise<void> {
    if (this.disposed || !Number.isSafeInteger(upToSeq) || upToSeq < 0) return;
    await this.deps.withRootLock(rootId, async () => {
      const target = targetFor(await this.deps.readRootState(rootId), agentId, deliveryKey);
      if (!target || this.disposed) return;
      const { cursor, root, key } = target;
      const journal = readSwarmJournal(root);
      let lastReadSeq = Math.min(upToSeq, journal.seq);
      if (covered) {
        const visible = projectVisibleSwarmEvents(root, agentId, journal.events);
        // An evicted prefix is covered only when the retained window is read
        // from its first visible event. A tail page alone cannot bridge it.
        if (cursor.lastReadSeq < journal.evictedThroughSeq &&
            (lastReadSeq <= journal.evictedThroughSeq || (visible.length &&
              (visible[0].seq > lastReadSeq || !covered(visible[0]))))) return;
        // An evicted escalation is not included on a retained page.
        const hidden = root.criticalAlerts?.find(alert => alert.deliveryKey === key &&
          alert.eventSeq > cursor.lastReadSeq && alert.eventSeq <= journal.evictedThroughSeq);
        if (hidden) lastReadSeq = Math.min(lastReadSeq, hidden.eventSeq - 1);
        const gap = visible.find(event =>
          event.seq > cursor.lastReadSeq && event.seq <= lastReadSeq && !covered(event));
        if (gap) lastReadSeq = gap.seq - 1;
      }
      if (lastReadSeq <= cursor.lastReadSeq) return;
      await this.commit(rootId, {
        deliveryState: { ...root.deliveryState, [key]: { ...cursor, lastReadSeq,
          ...unreadRequests(cursor, lastReadSeq) } },
        ...(!cursor.inFlightMessageId && prune(root, key, lastReadSeq)),
      });
    });
  }

  /** Draining permits one bounded queue check for each frozen Doorbell ID.
   * The durable delivery key still identifies a recipient who has since exited. */
  async settleDraining(rootId: string) {
    const snapshot = await this.deps.readRootState(rootId);
    if (!snapshot || snapshot.board.status !== "draining" || this.disposed) return;
    const { board } = snapshot;
    const initial = new Set(snapshot.dispatchJobs?.map(job => job.initialMessageId));
    for (const [key, cursor] of Object.entries(snapshot.deliveryState ?? {})) {
      const id = cursor.inFlightMessageId;
      if (!id || initial.has(id)) continue;
      const parts = JSON.parse(key);
      const offset = parts.length === 4 ? 1 : 0;
      const agentId = parts[offset + 2];
      if (parts[offset] !== board.runId || parts[offset + 1] !== board.generation ||
          (offset && agentId !== rootId)) continue;
      const host = await this.inspect(agentId);
      const accepted = typeof host !== "string" && host.queue.items.some(item => item.id === id);
      await this.deps.withRootLock(rootId, async () => {
        const root = await this.deps.readRootState(rootId);
        if (!root || root.board.runId !== board.runId || root.board.generation !== board.generation ||
            (!accepted && this.sending.has(id))) return;
        await this.commitDrainingReceipt(root, key, agentId, id, cursor.inFlightThroughSeq!,
          cursor.inFlightPayloadHash!, accepted ? undefined : "ambiguous");
      });
    }
  }

  private async commitDrainingReceipt(
    root: SwarmDoorbellRoot, key: string, agentId: string, id: string, throughSeq: number,
    payloadHash: string, failure?: Failure,
  ) {
    const cursor = root.deliveryState?.[key];
    if (this.disposed || root.board.status !== "draining" || cursor?.inFlightMessageId !== id ||
        cursor.inFlightThroughSeq !== throughSeq || cursor.inFlightPayloadHash !== payloadHash) return;
    const batch = frozenReceipt(cursor) ?? { fromSeq: throughSeq, throughSeq, count: 1, reason: "mention" as const };
    const member = root.members.find(item => item.agentId === agentId && swarmMemberDeliveryKey(item) === key);
    const next = { ...cursor, ...clearFlight, ...resetRetry };
    if (failure) {
      next.retiredThroughSeq = Math.max(next.retiredThroughSeq ?? 0, throughSeq);
    } else {
      next.lastNudgedSeq = Math.max(next.lastNudgedSeq, throughSeq);
      next.lastWakeAtMs = this.now();
      Object.assign(next, unreadRequests(cursor, cursor.lastReadSeq, batch.authorizations));
    }
    const summary = failure === "permanent" ? "UNREACHABLE" : failure === "retryable" ? "NOT_ENQUEUED" :
      failure ? "DELIVERY_UNKNOWN" : "ACCEPTED";
    await this.commit(root.board.rootCommanderId, { deliveryState: { ...root.deliveryState, [key]: next } },
      peerWake(member ?? { agentId }, batch, failure ? "failed" : "queued", summary), true);
  }

  cancelRoot(rootId: string, runId?: string, generation?: number) {
    const matches = (key?: string) => {
      if (!runId || !key) return true;
      const parts = JSON.parse(key);
      const offset = parts.length === 4 ? 1 : 0;
      return parts[offset] === runId && parts[offset + 1] === generation;
    };
    for (const [id, lane] of this.lanes) {
      if (lane.rootId !== rootId || !matches(lane.key)) continue;
      lane.canceled = true;
      this.clear(lane);
      this.lanes.delete(id);
    }
    for (const [id, turn] of this.active) {
      if (turn.rootId === rootId && matches(turn.deliveryKey)) this.active.delete(id);
    }
    for (const [id, stop] of this.stopping) {
      if (stop.rootId === rootId && matches(stop.deliveryKey)) this.stopping.delete(id);
    }
    for (const [id, { turn }] of this.unscopedStops) {
      if (turn.rootId === rootId && matches(turn.deliveryKey)) this.unscopedStops.delete(id);
    }
    for (const key of this.history.keys()) {
      const [, owner, run, gen] = JSON.parse(key);
      if (owner === rootId && (!runId || (run === runId && gen === generation))) this.history.delete(key);
    }
  }

  forgetAgent(rootId: string, agentId: string) {
    const lane = this.lanes.get(JSON.stringify([rootId, agentId]));
    if (lane) this.clear(lane);
    if (this.active.get(agentId)?.rootId === rootId) this.active.delete(agentId);
    this.unscopedStops.delete(agentId);
    this.stopping.delete(agentId);
  }

  dispose(): void {
    this.disposed = true;
    for (const lane of this.lanes.values()) this.clear(lane);
    this.lanes.clear();
    this.active.clear();
    this.stopping.clear();
    this.unscopedStops.clear();
    this.history.clear();
  }

  private async commit(id: string, patch: SwarmDoorbellPatch, event?: SwarmEventDraft, drainingReceipt = false) {
    if (event) patch.context = { explicitEvents: [event] };
    const result = await this.deps.commitRootPatch(id, patch, drainingReceipt);
    if (result && !result.ok) throw new Error("DOORBELL_COMMIT_FAILED");
    if (event) {
      // A downstream observer must not invalidate a durable acceptance.
      try { this.deps.appendPeerWakeEvent?.(id, event); } catch { /* Already in the journal. */ }
    }
  }

  private async inspect(agentId: string) {
    try {
      const host = await this.deps.inspectAgentState(agentId);
      if (!host) return "permanent";
      if (host.id !== undefined && host.id !== agentId) return "ambiguous";
      if (host.archived || host.archivedAt || host.background || closed.has(host.status)) return "permanent";
      if (typeof host.queue?.held !== "boolean" || !Array.isArray(host.queue.items)) return "ambiguous";
      return host;
    } catch (error) {
      return failureKind(error);
    }
  }

  private deferBusy(lane: Lane) {
    this.pending(lane, true);
    const deadline = this.now() + limits.minRecipientIntervalMs;
    if (this.deps.onBusyDeadline) {
      lane.recheckAt = deadline;
      void this.deps.onBusyDeadline(lane.rootId);
    } else this.schedule(lane, deadline);
  }

  private deferCapacity(lane: Lane) {
    this.pending(lane, false);
    this.schedule(lane, this.now() + limits.minRecipientIntervalMs);
  }

  private async deferUnsent(lane: Lane, target: Target, flight: Flight) {
    const { root, key, cursor } = target;
    // The freeze reserved a rate slot to serialize concurrent recipients.
    // Only this recipient's most recent reservation belongs to this flight.
    const history = this.stamps(root);
    const index = history.findLastIndex(item => item.at === flight.at && item.target === lane.agentId);
    if (index >= 0) history.splice(index, 1);
    const wakeAttempts = history.map(({ at, target, senders, mentions, progress }) =>
      ({ at, target, senders: [...senders], mentions: [...mentions], progress }));
    const next = flight.prior.inFlightMessageId ? { ...cursor, nextRetryAtMs: flight.prior.nextRetryAtMs }
      : { ...cursor, ...clearFlight };
    await this.commit(lane.rootId, { deliveryState: { ...root.deliveryState, [key]: next }, wakeAttempts },
      peerWake(target.member, flight.batch, "deferred", "BUSY"));
  }

  private async deliver(lane: Lane, options: SwarmDoorbellRingOptions, flush: boolean) {
    const { rootId, agentId } = lane;
    const changed = options.deliveryKey && lane.key && options.deliveryKey !== lane.key;
    if (!changed && !flush && !options.turnEnded && lane.timer && lane.timer.at > this.now()) return;
    const host = await this.inspect(agentId);
    if (this.disposed || lane.canceled) return;
    const flight = await this.deps.withRootLock(rootId, async () => {
      const target = targetFor(await this.deps.readRootState(rootId), agentId, options.deliveryKey);
      if (changed && !target) return;
      if (this.disposed || lane.canceled || !target || !target.root.swarmActive || target.root.board.status !== "active") {
        this.clear(lane);
        return;
      }
      this.cancelTimer(lane);
      if (lane.key && lane.key !== target.key) this.clear(lane);
      lane.key = target.key;
      lane.recheckAt = undefined;
      return this.prepare(lane, target, host, flush || !!options.turnEnded);
    });
    if (!flight || this.disposed || lane.canceled) return;
    let failure: Failure | undefined;
    // The disk write can outlast a host transition. Inspect outside the lock,
    // then check local gates synchronously, immediately before invoking send.
    const fresh = await this.inspect(agentId);
    if (this.disposed || lane.canceled) return;
    const latest = this.deps.currentRootState ? this.deps.currentRootState(rootId)
      : await this.deps.withRootLock(rootId, async () => this.deps.readRootState(rootId));
    if (this.disposed || lane.canceled) return;
    const current = targetFor(latest, agentId, flight.key);
    const revoked = !current || !current.root.swarmActive ||
      current.root.board.status !== "active" || current.cursor.inFlightMessageId !== flight.messageId ||
      !frozenBatch(current) || current.cursor.lastReadSeq >= flight.batch.throughSeq;
    const accepted = typeof fresh !== "string" && fresh.queue.items.some(item => item.id === flight.messageId);
    const full = !accepted && !revoked && latest?.canAdmitWake?.(agentId) === false;
    const intercepted = !accepted && (revoked || full || typeof fresh === "string" || isSwarmAgentBusy(fresh) ||
      this.active.has(agentId) || this.isStopped(agentId) || latest?.canWakeAgent?.(agentId) === false);
    if (!intercepted && !accepted) {
      this.sending.add(flight.messageId);
      try {
        await this.deps.sendAgentMessage(agentId, flight.batch.text, {
          sourceAgentId: flight.batch.actor.agentId, activeTurnBehavior: "queue", messageId: flight.messageId,
        });
      } catch (error) {
        failure = failureKind(error);
        if (failure === "ambiguous") {
          const observed = await this.inspect(agentId);
          if (observed === "permanent") failure = "permanent";
          else if (typeof observed !== "string" && observed.queue.items.some(i => i.id === flight.messageId)) failure = undefined;
        }
      }
    }
    await this.deps.withRootLock(rootId, async () => {
      const root = await this.deps.readRootState(rootId);
      if (root?.board.status === "draining") {
        return this.commitDrainingReceipt(root, flight.key, agentId, flight.messageId,
          flight.batch.throughSeq, flight.payloadHash, intercepted ? "retryable" : failure);
      }
      const target = targetFor(root, agentId, flight.key);
      const cursor = target?.cursor;
      if (!target || !cursor || cursor.inFlightMessageId !== flight.messageId ||
          cursor.inFlightThroughSeq !== flight.batch.throughSeq || cursor.inFlightPayloadHash !== flight.payloadHash) {
        this.clear(lane);
        return;
      }
      if (intercepted || accepted) {
        await this.deferUnsent(lane, target, flight);
        if (!accepted) {
          if (lane.canceled || this.isStopped(agentId)) return;
          if (full) return this.deferCapacity(lane);
          return this.deferBusy(lane);
        }
        const updated = targetFor(await this.deps.readRootState(rootId), agentId, flight.key);
        if (updated) await this.settle(lane, updated, flight.batch);
        return;
      }
      await this.settle(lane, target, flight.batch, failure);
    }).finally(() => this.sending.delete(flight.messageId));
  }

  private stamps(root: SwarmDoorbellRoot) {
    const { board } = root;
    const id = JSON.stringify([board.serverId, board.rootCommanderId, board.runId, board.generation]);
    const cutoff = this.now() - limits.rateWindowMs;
    for (const [run, entries] of this.history) {
      if (run !== id && (!entries.length || entries.at(-1)!.at <= cutoff)) this.history.delete(run);
    }
    let stamps = this.history.get(id)?.filter(stamp => stamp.at > cutoff);
    if (root.wakeAttempts) {
      stamps = root.wakeAttempts.filter(item => item.at > cutoff).map(item => ({
        ...item, senders: new Set(item.senders), mentions: new Set(item.mentions),
        fingerprints: stamps?.find(stamp => stamp.at === item.at && stamp.target === item.target)?.fingerprints ?? [],
      }));
    }
    if (!stamps) {
      // Recover the recent rate budget after a restart from already accepted deliveries.
      stamps = [];
      for (const event of readSwarmJournal(root).events) {
        if (event.atMs <= cutoff || event.kind !== "peer_wake" || event.deliveryStatus !== "queued" ||
            !event.targetAgentId) continue;
        const senders = new Set(event.actorAgentId ? [event.actorAgentId] : []);
        stamps.push({ at: event.atMs, target: event.targetAgentId, senders, fingerprints: [],
          mentions: event.wakeReason === "mention" ? senders : new Set(),
          progress: event.seq <= (root.stallState?.lastProgressEventSeq ?? 0) ? -1 : root.stallState?.lastProgressEventSeq ?? 0 });
      }
    }
    this.history.set(id, stamps);
    return stamps;
  }

  private async prepare(
    lane: Lane, target: Target, host: SwarmDoorbellAgentState | Failure, flush: boolean,
  ): Promise<Flight | undefined> {
    const { root, key, member, cursor } = target;
    const { rootId, agentId } = lane;
    const now = this.now();
    if (lane.awaitingStart) {
      if (host === "ambiguous" || host === "retryable" ||
          (typeof host !== "string" && host.queue.items.some(item => item.id === lane.awaitingStart))) {
        this.schedule(lane, now + limits.minRecipientIntervalMs);
        return;
      }
      this.clear(lane);
    }
    const history = this.stamps(root);
    const { batch: collected, intents, suppressed } = collect(target, history);
    const batch = cursor.inFlightMessageId ? frozenBatch(target) : collected;
    if (typeof host !== "string" && cursor.inFlightMessageId &&
        host.queue.items.some(item => item.id === cursor.inFlightMessageId)) {
      // Queue acceptance is authoritative even after journal eviction or sender retirement.
      const throughSeq = cursor.inFlightThroughSeq!;
      const details = batch ?? frozenReceipt(cursor) ?? { fromSeq: intents[0]?.fromSeq ?? throughSeq, count: intents.length,
        reason: intents[0]?.wakeReason ?? "mention", throughSeq };
      await this.settle(lane, target, { ...details, throughSeq });
      return;
    }
    if (cursor.inFlightThroughSeq !== null && cursor.lastReadSeq >= cursor.inFlightThroughSeq) {
      // The target has already read the entire uncertain delivery. Retire it without claiming acceptance.
      const next = { ...cursor, ...clearFlight, ...resetRetry };
      if (next.pausedReason === "circuit_breaker") next.pausedReason = null;
      const patch = { deliveryState: { ...root.deliveryState, [key]: next },
        ...prune(root, key, cursor.lastReadSeq) };
      await this.commit(rootId, patch);
      this.clear(lane);
      if (patch.pendingNotifications.length || patch.criticalAlerts?.length) this.schedule(lane, now + limits.mergeWindowMs);
      return;
    }
    if (!batch) {
      this.clear(lane);
      if (cursor.inFlightMessageId) {
        // Revoked peer permission blocks replay immediately. An empty queue
        // may still be lagging the send. Use a separate, persisted probe budget.
        const revoked = !root.peerWakeEnabled && cursor.inFlightPayload?.authorizations?.some(a => a.peerWakeRequired);
        const probes = cursor.receiptProbes ?? 0;
        if (host !== "permanent" && (revoked || typeof host === "string") && probes + 1 < limits.retryBackoffMs.length) {
          const nextRetryAtMs = now + limits.minRecipientIntervalMs;
          this.pending(lane, true);
          await this.commit(rootId, { deliveryState: { ...root.deliveryState, [key]: {
            ...cursor, receiptProbes: probes + 1, nextRetryAtMs,
          } } });
          this.schedule(lane, nextRetryAtMs);
          return;
        }
        const throughSeq = cursor.inFlightThroughSeq!;
        // A shared resync range can survive for other recipients. Retire this
        // member's slice even if their original authorization returns later.
        const next = { ...cursor, ...clearFlight, ...resetRetry, retiredThroughSeq: throughSeq };
        const remaining = prune(root, key, throughSeq);
        await this.commit(rootId, { deliveryState: { ...root.deliveryState, [key]: next }, ...remaining },
          peerWake(member, { fromSeq: intents[0]?.fromSeq ?? throughSeq, throughSeq, count: intents.length,
            reason: intents[0]?.wakeReason ?? "mention" }, "failed", "DELIVERY_UNKNOWN"));
        if (remaining.pendingNotifications.length || remaining.criticalAlerts?.length) this.schedule(lane, now + limits.mergeWindowMs);
        return;
      }
      if (!intents.length) {
        if (root.pendingNotifications?.some(item => item.needsResync)) {
          const remaining = prune(root, key, Math.max(cursor.lastReadSeq, cursor.lastNudgedSeq));
          if (remaining.pendingNotifications.length !== root.pendingNotifications.length) await this.commit(rootId, remaining);
        }
        return;
      }
      const first = intents[0];
      const throughSeq = Math.max(...intents.map(i => i.throughSeq));
      const remaining = prune(root, key, throughSeq);
      const retained = remaining.pendingNotifications.some(item => item.needsResync && item.fromSeq <= throughSeq);
      await this.commit(rootId, { ...remaining,
        ...(retained && { deliveryState: { ...root.deliveryState, [key]: { ...cursor, retiredThroughSeq: throughSeq } } }),
      }, peerWake(member, {
        fromSeq: first.fromSeq, throughSeq, count: intents.length, reason: first.wakeReason,
      }, "suppressed", suppressed ?? "STALE_INTENT"));
      return;
    }
    const emit = (status: SwarmDeliveryStatus, summary: string, patch: SwarmDoorbellPatch = {}) =>
      this.commit(rootId, patch, peerWake(member, batch, status, summary));
    const paused = cursor.pausedReason;
    const task = root.board.tasks.find(item => item.taskId === member.taskId);
    if (this.isStopped(agentId) || (paused && paused !== "circuit_breaker") ||
        member.status === "error" || task?.status === "failed" || task?.status === "done") {
      this.clear(lane);
      await emit("suppressed", paused ?? "INACTIVE");
      return;
    }
    if (cursor.nextRetryAtMs !== null && now < cursor.nextRetryAtMs) {
      this.schedule(lane, cursor.nextRetryAtMs);
      return;
    }
    if (typeof host === "string") {
      // A failed preflight cannot change the certainty of an earlier send.
      const failure = host === "permanent" ? host : cursor.inFlightMessageId ? "ambiguous" : "retryable";
      await this.settle(lane, target, batch, failure);
      return;
    }
    // A frozen ID survives a restart without its in-memory slot. Queue receipts
    // settle above, but every prospective send must pass admission under the lock.
    if (root.canAdmitWake?.(agentId) === false) {
      this.deferCapacity(lane);
      return;
    }
    if (this.active.has(agentId) || isSwarmAgentBusy(host) || root.canWakeAgent?.(agentId) === false) {
      if (this.active.has(agentId)) this.pending(lane, true);
      else this.deferBusy(lane);
      if (!lane.busy) {
        lane.busy = true;
        await emit("deferred", "BUSY", { deliveryState: { ...root.deliveryState, [key]: cursor } });
      }
      return;
    }
    lane.busy = false;
    const { deadline, circuit } = rateDeadline(batch, target, history, now);
    if (deadline > now) {
      const next = circuit ? { ...cursor, pausedReason: "circuit_breaker" as const, nextRetryAtMs: deadline } : cursor;
      this.schedule(lane, deadline);
      await emit("suppressed", circuit ? "CIRCUIT_BREAKER" : "RATE_LIMIT",
        { deliveryState: { ...root.deliveryState, [key]: next } });
      return;
    }
    this.pending(lane, true);
    if (!flush && !cursor.inFlightMessageId && !cursor.retryCount) {
      this.schedule(lane, now + limits.mergeWindowMs);
      return;
    }
    const payloadHash = hash(batch.text);
    const messageId = "swarm-" + hash(JSON.stringify([root.board.serverId, key, batch.actor.agentId,
      batch.fromSeq, batch.throughSeq, payloadHash]));
    if (cursor.inFlightMessageId && (cursor.inFlightMessageId !== messageId ||
        cursor.inFlightPayloadHash !== payloadHash || cursor.inFlightThroughSeq !== batch.throughSeq)) {
      // The journal may have been trimmed or visibility revoked. Never replay a changed body under a frozen ID.
      await this.settle(lane, target, batch, "ambiguous");
      return;
    }
    const inFlightPayload = {
      authorizations: batch.authorizations, text: batch.text, sourceAgentId: batch.actor.agentId, fromSeq: batch.fromSeq, reason: batch.reason,
      taskId: batch.taskId, attempt: batch.attempt, count: batch.count, mentions: [...batch.mentions],
      senderKeys: [...batch.senders].map(sender => swarmMemberDeliveryKey(memberFor(root, sender)!)),
    };
    const frozen: SwarmDeliveryState = { ...cursor, inFlightPayload, inFlightMessageId: messageId, inFlightThroughSeq: batch.throughSeq,
      inFlightPayloadHash: payloadHash, nextRetryAtMs: null, pausedReason: null,
      retryCount: paused === "circuit_breaker" ? 0 : cursor.retryCount };
    const stamp = { at: now, target: agentId, senders: batch.senders, mentions: batch.mentions,
      fingerprints: [] as string[], progress: root.stallState?.lastProgressEventSeq ?? 0 };
    const wakeAttempts = [...history, stamp].map(({ at, target, senders, mentions, progress }) =>
      ({ at, target, senders: [...senders], mentions: [...mentions], progress }));
    // Include all private fields in the budget, even when the storage adapter
    // validates the patch before merging it into the persisted snapshot.
    const deliveryState = { ...root.deliveryState, [key]: frozen };
    let trimmed: SwarmRuntimePrivateState;
    try {
      trimmed = pruneSwarmRuntimePrivateState({ ...swarmPrivateFields(root), deliveryState, wakeAttempts });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      // Irreducible in-flight evidence is never discarded to admit a new send.
      this.deferBusy(lane);
      return;
    }
    await this.commit(rootId, { deliveryState: trimmed.deliveryState, wakeAttempts,
      ...(root.pendingNotifications && { pendingNotifications: trimmed.pendingNotifications ?? [] }) });
    history.push(stamp);
    return { key, messageId, payloadHash, batch, at: now, prior: cursor };
  }

  private async settle(lane: Lane, target: Target, batch: WakeDetails, failure?: Failure) {
    const { root, cursor, key, member } = target;
    const { rootId, agentId } = lane;
    const now = this.now();
    const next = { ...cursor };
    let remaining: SwarmDoorbellPatch = {};
    if (!failure) {
      Object.assign(next, clearFlight, resetRetry);
      if (next.pausedReason === "circuit_breaker") next.pausedReason = null;
      next.lastNudgedSeq = Math.max(next.lastNudgedSeq, batch.throughSeq);
      next.lastWakeAtMs = now;
      Object.assign(next, unreadRequests(cursor, cursor.lastReadSeq, batch.authorizations));
      remaining = prune(root, key, batch.throughSeq);
    } else if (failure === "permanent") {
      Object.assign(next, clearFlight, resetRetry);
      next.pausedReason = "closed";
      remaining = prune(root, key, Infinity);
    } else {
      if (failure === "retryable") Object.assign(next, clearFlight);
      const backoff = limits.retryBackoffMs[next.retryCount++];
      if (backoff === undefined) next.pausedReason = "circuit_breaker";
      next.nextRetryAtMs = now + (backoff ?? limits.circuitBreakerMs);
    }
    if (!failure && batch.fingerprints) {
      const stamp = this.stamps(root).findLast(item => item.target === agentId);
      if (stamp) stamp.fingerprints = batch.fingerprints;
    }
    const code = failure === "permanent" ? "UNREACHABLE" : failure === "retryable" ? "NOT_ENQUEUED" :
      failure === "ambiguous" ? "DELIVERY_UNKNOWN" : "ACCEPTED";
    await this.commit(rootId, { ...remaining, deliveryState: { ...root.deliveryState, [key]: next } },
      peerWake(member, batch, failure ? "failed" : "queued", code));
    if (this.disposed || this.active.has(agentId) || this.isStopped(agentId) ||
        (next.pausedReason && next.pausedReason !== "circuit_breaker")) return this.clear(lane);
    if (failure) {
      this.pending(lane, failure === "ambiguous");
      if (next.nextRetryAtMs !== null) this.schedule(lane, next.nextRetryAtMs);
      return;
    }
    this.pending(lane, true);
    const until = now + limits.minRecipientIntervalMs;
    lane.awaitingStart = cursor.inFlightMessageId!;
    this.schedule(lane, until);
  }
}
