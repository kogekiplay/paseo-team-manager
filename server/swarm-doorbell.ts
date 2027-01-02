import { createHash } from "node:crypto";
import {
  currentSwarmSubmissions, hasUnsettledHelpers, isActiveSwarmClaim, readySwarmPoolTask, SWARM_SNAPSHOT_RETENTION_MS,
  type SwarmBoard, type SwarmClaim, type SwarmTask,
} from "../shared/swarm-board.ts";
import type { SwarmReservation } from "../shared/swarm-capacity.ts";
import { isSafeSwarmPublicText, swarmUtf8ByteLength } from "../shared/swarm-plan.ts";
import { matchesSwarmRunScope } from "../shared/swarm-scope.ts";
import {
  isSwarmCancellation, readSwarmJournal, SwarmEventIdSchema, TASK_CANCELLED,
  type SwarmDeliveryStatus, type SwarmEvent, type SwarmEventDraft, type SwarmJournal, type SwarmWakeReason,
} from "../shared/swarm-events.ts";
import {
  computeSwarmWakeRoutes, containsBlockedNotice, isSwarmTurnPaused, projectVisibleSwarmEvents, renderDoorbellWakeMessage, swarmAlertNotice,
  isSwarmResident, isUnfinishedSwarmTask, memberFor, requiresSwarmParentAlert, submittedSwarmTask,
  swarmClaimTicket, swarmMemberDeliveryKey, swarmRoutingDirectory,
  SWARM_DOORBELL_LIMITS as limits, type SwarmRoutingContext, type SwarmRoutingMember as SwarmRunMember,
} from "../shared/swarm-routing.ts";
import {
  initialSwarmDeliveryState, pruneSwarmRuntimePrivateState, swarmDeliveryKey, type SwarmDeliveryState, type SwarmPendingNotification,
  MAX_SWARM_QUEUED_WITHDRAWALS, type SwarmQueuedWithdrawal,
  MAX_SWARM_PARENT_ALERTS, MAX_SWARM_PARENT_ALERT_DEDUP_KEYS, MAX_SWARM_CAPACITY_DEFERRALS,
  isSwarmParentAlertUnsettled, swarmParentAlertOverflowKey,
  type SwarmRuntimePrivateState, type SwarmParentAlertRecord, type SwarmParentAlertOverflow, type SwarmCapacityDeferral,
} from "../shared/swarm-runtime-state.ts";
import { hasPendingParentReceipt, swarmPrivateFields } from "./swarm-snapshot-compat.ts";
import { isAllSwarmTasksTerminal, isSwarmAgentBusy, isSwarmStallPauseConfirmed, pauseSwarmReview } from "./swarm-stall.ts";
import type { HostAgentQueueState } from "./paseo-types.ts";
import type { SwarmTurnErrorCode } from "./swarm-turn-error.ts";

export { isSwarmAgentBusy, swarmMemberDeliveryKey };

export interface SwarmDoorbellAgentState {
  status: string;
  sleepingCommander?: boolean;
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

export interface SwarmDoorbellRoot extends SwarmRoutingContext, SwarmRuntimePrivateState {
  journal?: SwarmJournal;
  sleepingCommander?: boolean;
  resumingOwners?: ReadonlySet<string>;
  isLiveOwner?: (agentId: string) => boolean;
  swarmActive: boolean;
  peerWakeEnabled: boolean;
  isModelMissing?: (roleId: string, dispatchId: string) => boolean;
  /** Optional additional capacity gate, evaluated on the same snapshot as the freeze. */
  canWakeAgent?: (agentId: string) => boolean;
  canAdmitWake?: (agentId: string) => boolean;
  capacityReason?: (agentId: string) => SwarmCapacityDeferral["reason"] | undefined;
}

export interface SwarmDoorbellPatch extends Pick<SwarmRuntimePrivateState,
  "deliveryState" | "stallState" | "pendingNotifications" | "criticalAlerts" | "wakeAttempts" | "failureKeys" |
  "parentAlerts" | "parentAlertOverflows" | "parentAlertDedupKeys" | "capacityDeferrals"> {
  context?: { explicitEvents: SwarmEventDraft[] };
  parentAlertOverflowAdded?: number;
  shouldCommit?: () => boolean;
}

type TimerHandle = number | ReturnType<typeof setTimeout>;
type MaybePromise<T> = T | Promise<T>;

export interface SwarmDoorbellDependencies {
  withRootLock<T>(rootId: string, fn: () => Promise<T>): Promise<T>;
  /** Only local snapshots in the lock. Include the latest verified member directory. */
  readRootState(rootId: string, withdrawalsOnly?: boolean): MaybePromise<SwarmDoorbellRoot | null>;
  /** Commit delivery state and context.explicitEvents atomically. Reject or return {ok:false} on CAS failure. */
  commitRootPatch(rootId: string, patch: SwarmDoorbellPatch, receipt?: boolean | "withdrawal"): MaybePromise<void | { ok: boolean }>;
  sendAgentMessage(agentId: string, text: string, options: {
    sourceAgentId: string; sourceAgentServerId: string; activeTurnBehavior: "queue"; messageId: string;
  }): Promise<void>;
  withdrawAgentMessage?(agentId: string, messageId: string): Promise<{ withdrawn: boolean; reason?: string } | boolean | void>;
  currentRootState?(rootId: string): SwarmDoorbellRoot | null;
  refreshCapacity?(rootId: string): Promise<void>;
  restoreWorkerBoard?(rootId: string, agentId: string): Promise<void>;
  inspectAgentState(agentId: string): Promise<SwarmDoorbellAgentState | null>;
  listReceiptIds?(agentId: string): Promise<ReadonlySet<string>>;
  /** Post-commit observer. The patch already contains the journal draft. */
  appendPeerWakeEvent?(rootId: string, event: SwarmEventDraft): void;
  onPendingWakeupChange?(rootId: string, agentIds: ReadonlySet<string>): void;
  /** Let the host's shared Watchdog schedule status/queue checks across Roots. */
  onBusyDeadline?(rootId: string): MaybePromise<void>;
  onIdleTurn?(agentId: string, openSeq: number): void | { outcome: Outcome; errorOutputCode?: SwarmTurnErrorCode };
  onRunningTurn?(agentId: string, openSeq: number): void;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
}

export interface SwarmDoorbellRingOptions {
  turnEnded?: boolean;
  deliveryKey?: string;
}

type DeliverySource = Pick<SwarmDoorbellDependencies,
  "readRootState" | "currentRootState" | "inspectAgentState" | "refreshCapacity" | "restoreWorkerBoard">;

export interface SwarmDoorbellTurn {
  claimId?: string;
  workerEpoch?: number;
  rootId?: string;
  turnId?: string | null;
  /** Pass the token returned by markTurnStarted for hosts without a turn ID. */
  openSeq?: number;
  deliveryKey?: string;
  errorOutputCode?: SwarmTurnErrorCode;
  startFailed?: boolean;
  startedByUser?: boolean;
  priorCancellation?: boolean;
  /** A stronger anonymous outcome for the same, already retired turn fence. */
  upgrade?: boolean;
  lost?: boolean;
  isCurrent?: () => boolean;
}

interface ActiveTurn extends SwarmDoorbellTurn {
  openSeq: number;
  fence: number;
  settlements: number;
  recheckAt?: number;
}

type Intent = Exclude<SwarmPendingNotification, { needsResync: true }> & { revision?: number };
type WakeScope = Pick<Intent, "taskId" | "attempt" | "escalation" | "revision">;

function stillBlocked(board: SwarmBoard, task: SwarmTask) {
  return task.status === "blocked" || (task.claimMode === "collaborative" && board.claims?.some(claim =>
    claim.taskId === task.taskId && claim.taskAttempt === task.attempt && claim.status === "blocked"));
}

// An assignment and its cancellation share the same private delivery key.
function cancelingClaim(board: SwarmBoard, key: string) {
  if (!board.claims?.length) return;
  const [runId, generation, agentId, claimId, epoch] = JSON.parse(key);
  if (runId !== board.runId || generation !== board.generation) return;
  const claim = board.claims.find(item => item.claimId === claimId && item.agentId === agentId &&
    item.workerEpoch === epoch && isActiveSwarmClaim(item));
  if (!claim) return;
  const task = board.tasks.find(item => item.taskId === claim.taskId);
  if (task?.cancelRequested && isUnfinishedSwarmTask(task) && !task.awaitingRedispatch &&
      task.attempt === claim.taskAttempt) return claim;
}

function staleTaskWake(board: SwarmBoard, scope: WakeScope, reason: SwarmWakeReason, deliveryKey?: string) {
  if (reason === "blocker" && scope.revision !== undefined &&
      (scope.escalation === "TASK_BLOCKED" || deliveryKey === swarmDeliveryKey(board)) &&
      board.messages.some(message => message.revision === scope.revision && message.kind === "blocker" && message.ruling)) {
    return true;
  }
  if (!scope.taskId) return false;
  const task = board.tasks.find(item => item.taskId === scope.taskId);
  if (!task || task.cancelRequested || (scope.attempt && task.attempt !== scope.attempt)) return true;
  if (reason === "completion") return task.status !== "done" || !!task.dropped;
  const rootContract = reason === "contract" && deliveryKey === swarmDeliveryKey(board);
  if (reason !== "blocker" && reason !== "mention" && !rootContract) return false;
  if (task.dropped || task.status === "done") return true;
  if (scope.escalation === "TASK_FAILED") return false;
  if (task.status === "failed") return true;
  if (scope.escalation !== "TASK_BLOCKED" || stillBlocked(board, task)) return false;
  // A worker can post a directed blocker before starting work. Its separate
  // parent escalation describes the post, not a prior blocked status.
  return !(task.status === "claimed" && board.messages.some(message =>
    message.taskId === task.taskId && message.kind === "blocker" && message.revision === scope.revision));
}

function staleCriticalAlert(board: SwarmBoard, alert: NonNullable<SwarmRuntimePrivateState["criticalAlerts"]>[number]) {
  return staleTaskWake(board, { ...alert, escalation: alert.kind }, "blocker");
}

function staleIntent(root: Pick<SwarmDoorbellRoot, "board" | "journal" | "stallState">, intent: Intent) {
  const claim = cancelingClaim(root.board, intent.deliveryKey);
  if (intent.wakeReason === "dependency" && intent.peerWakeRequired === false && intent.fromSeq === intent.throughSeq) {
    const event = root.journal?.events.find(item => item.seq === intent.throughSeq);
    if (claim || isSwarmCancellation(event)) {
      if (!claim || intent.taskId !== claim.taskId || intent.attempt !== claim.taskAttempt) return true;
      // The cancellation commit retired earlier assignments before staging this intent.
      // Only an evicted sequence may rely on the durable address alone.
      if (!event) return intent.throughSeq > (root.journal?.evictedThroughSeq ?? 0);
      return !isSwarmCancellation(event) || event.taskId !== claim.taskId || event.attempt !== claim.taskAttempt ||
        event.actorAgentId !== intent.actorAgentId;
    }
  }
  if (claim) return true;
  // Returning a collaborative seat can reopen and settle the same task attempt.
  if (intent.wakeReason === "completion") {
    const latest = root.journal?.events.findLast(event => event.taskId === intent.taskId &&
      event.kind === "status_changed" && event.toStatus === "done");
    if (latest && (latest.seq > intent.throughSeq || (latest.actorAgentId && intent.actorAgentId &&
        latest.actorAgentId !== intent.actorAgentId))) return true;
  }
  if (intent.wakeReason === "stall") {
    if ((root.stallState?.lastProgressEventSeq ?? 0) > intent.throughSeq) return true;
    // Older pool snapshots did not advance the clock on enqueue. The journal orders same-ms
    // writes, and task creation times survive eviction of the original events.
    if (root.journal?.events.some(event => event.seq > intent.throughSeq && event.kind === "task_created")) return true;
    const stall = root.journal?.events.find(event => event.seq === intent.throughSeq);
    const atMs = stall?.atMs ?? root.stallState?.lastReminderAtMs;
    if (atMs != null && root.board.tasks.some(task => task.createdAtMs > atMs)) return true;
    if (stall?.summary === "directed_request") {
      return !root.board.tasks.some(isUnfinishedSwarmTask);
    }
  }
  const revision = intent.revision ?? (intent.wakeReason === "blocker"
    ? root.journal?.events.find(event => event.seq === intent.fromSeq)?.revision : undefined);
  return staleTaskWake(root.board, { ...intent, revision }, intent.wakeReason, intent.deliveryKey);
}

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
  timer?: { handle: TimerHandle; at: number; waitingForCompletion: boolean };
  awaitingStart?: string;
  lastSuppressed?: { reason: string; throughSeq: number };
  redirect?: string;
}
type Authorizations = NonNullable<NonNullable<SwarmDeliveryState["inFlightPayload"]>["authorizations"]>;
interface Batch {
  authorizations: Authorizations;
  fromSeq: number;
  throughSeq: number;
  count: number;
  reason: SwarmWakeReason;
  actor: Pick<SwarmRunMember, "agentId" | "roleId">;
  senderKeys: string[];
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
type QueuedTask = SwarmQueuedWithdrawal["tasks"][number];

interface QueuedMessage extends SwarmQueuedWithdrawal {
  rootId: string;
  recipientId: string;
  deliveryKey: string;
  authorizations?: Authorizations;
  withdrawing?: Promise<void>;
  retry?: TimerHandle;
  retries: number;
  stale?: boolean;
  confirmed?: boolean;
  carriesOverflow?: boolean;
}

const MAX_QUEUED_MESSAGES = MAX_SWARM_PARENT_ALERT_DEDUP_KEYS;
// The host receipt can outlive the journal. Preserve its purpose in the
// deterministic ID so an evicted ready notice never looks like a cancellation.
const cancellationMessagePrefix = "swarm-cancel-";

function queuedTask(board: SwarmBoard, taskId?: string, attempt?: number, agentId?: string): QueuedTask[] {
  if (!taskId) return [];
  const task = board.tasks.find(item => item.taskId === taskId);
  const claim = board.claims?.find(item => item.taskId === taskId && item.agentId === agentId);
  return [{
    taskId, attempt: attempt ?? task?.attempt ?? 1,
    ...(agentId && { sourceAgentId: agentId }),
    ...(task?.ownerAgentId && { ownerAgentId: task.ownerAgentId }),
    ...(claim && { claimId: claim.claimId, slotAttempt: claim.slotAttempt, workerEpoch: claim.workerEpoch }),
    ...(task && (task.status === "done" || task.status === "failed") && { terminal: task.status }),
  }];
}

const overflowPattern = /(?:另有 \d+ 条告警待处理。|PARENT_ALERT_OVERFLOW \+\d+)/;
const overflowPointer = '请用 team_swarm_board(action:"read", includeCompleted:true) 核对任务状态。';

function carriesOverflow(alert: SwarmParentAlertRecord) {
  // Acceptance consumes the count, but the frozen host payload still covers
  // other alerts that cannot be acknowledged by reading the anchor event.
  return !!alert.frozenOverflowCount || overflowPattern.test(alert.frozenText ?? "");
}

function* persistedQueuedMessages(root: SwarmDoorbellRoot): Generator<QueuedMessage> {
  const { rootCommanderId: rootId, runId, generation } = root.board;
  for (const alert of root.parentAlerts ?? []) {
    if (!hasPendingParentReceipt(alert)) continue;
    const recipientId = alert.frozenRecipientId ?? alert.recipientId;
    const key = alert.queuedDeliveryKey ?? (recipientId === rootId
      ? swarmDeliveryKey({ rootCommanderId: rootId, runId, generation }) : targetFor(root, recipientId)?.key);
    if (!key) continue;
    const { taskId, attempt, sourceAgentId, slotAttempt, workerEpoch } = alert;
    const task = root.board.tasks.find(item => item.taskId === taskId);
    const claimId = alert.claimId ?? (task?.claimMode && !isPoolDispatchFailure(root.board, alert.kind)
      ? alert.dispatchId : undefined);
    yield {
      rootId, recipientId, deliveryKey: key, messageId: alert.messageId, retries: 0,
      carriesOverflow: carriesOverflow(alert),
      stale: alert.status === "suppressed",
      enqueuedAtMs: alert.updatedAtMs, throughSeq: alert.throughSeq ?? parentThroughSeq(root, alert),
      tasks: isOverflowSummary(alert) ? [] : [{
        taskId, attempt: attempt ?? 1, sourceAgentId, claimId, slotAttempt, workerEpoch,
        ...(alert.kind === "task_failed" && { terminal: "failed" }),
      }],
    };
  }
  for (const [key, cursor] of Object.entries(root.deliveryState ?? {})) {
    if (!cursor.queuedWithdrawals?.length) continue;
    const parts = JSON.parse(key);
    const recipientId = parts[parts.length === 4 ? 3 : 2];
    for (const receipt of cursor.queuedWithdrawals) {
      yield { ...receipt, rootId, recipientId, deliveryKey: key, retries: 0 };
    }
  }
}

const exitKinds = ["agent_exited_unsubmitted", "lead_exited_with_children"] as const;

export function residentExit({ claimId, kind }: Pick<SwarmParentAlertRecord, "claimId" | "kind">) {
  return !!claimId && exitKinds.some(item => item === kind);
}

function staleBlockerBatch(root: SwarmDoorbellRoot, message: QueuedMessage) {
  const { recipientId, deliveryKey, throughSeq } = message;
  const cursor = root.deliveryState?.[deliveryKey];
  if (cursor && message.authorizations?.length) {
    const target = { root, cursor, key: deliveryKey };
    return message.authorizations.every(item => item.seq <= cursor.lastReadSeq || staleGrant(target, item));
  }
  // After restart, the journal range can include alerts retired before enqueue.
  // Only a single-event receipt identifies the stale blocker unambiguously.
  const receipt = root.journal?.events.findLast(event => event.kind === "peer_wake" && event.deliveryStatus === "queued" &&
    event.targetAgentId === recipientId && event.throughSeq === throughSeq);
  return receipt?.count === 1 && receipt.fromSeq === throughSeq;
}

function staleQueuedMessage(root: SwarmDoorbellRoot, message: QueuedMessage, alert?: SwarmParentAlertRecord) {
  const { board } = root;
  const parts = JSON.parse(message.deliveryKey);
  const offset = parts.length === 4 ? 1 : 0;
  if (parts[offset] !== board.runId || parts[offset + 1] !== board.generation) return true;
  if (alert && residentExit(alert)) return !currentParentAlert(root, alert);
  if (!message.carriesOverflow && (root.deliveryState?.[message.deliveryKey]?.lastReadSeq ?? 0) >=
      (alert?.throughSeq ?? message.throughSeq)) return true;
  // A cold close may have the local snapshot before the first verified directory.
  if (message.recipientId !== message.rootId && root.members.length) {
    const recipient = memberFor(root, message.recipientId);
    if (!recipient || swarmMemberDeliveryKey(recipient) !== message.deliveryKey) return true;
  }
  // A dispatch failure has no claim and a failed pool task has released its seat.
  // Recheck the job or the archived participation even after host acceptance.
  if (alert && board.poolProtocol === 1 && (alert.kind === "dispatch_failed" || alert.kind === "task_failed")) {
    return !currentParentAlert(root, alert);
  }
  if (alert && pendingParentAlert(alert) && staleParentReceipt(root, alert)) return true;
  const event = root.journal?.events.find(event => event.seq === message.throughSeq);
  if (isSwarmCancellation(event) || (!event && message.messageId.startsWith(cancellationMessagePrefix))) {
    if ((root.deliveryState?.[message.deliveryKey]?.retiredThroughSeq ?? 0) >= message.throughSeq) return true;
    const claim = cancelingClaim(board, message.deliveryKey);
    if (!claim || claim.agentId !== message.recipientId) return true;
    if (event && (event.taskId !== claim.taskId || event.attempt !== claim.taskAttempt)) return true;
    return !message.tasks.some(scope => scope.taskId === claim.taskId && scope.attempt === claim.taskAttempt &&
      scope.claimId === claim.claimId && seatMatches(scope, claim));
  }
  if (event?.kind === "peer_wake" && event.summary === "TASK_BLOCKED" && event.targetAgentId === message.recipientId &&
      staleTaskWake(board, { ...event, escalation: "TASK_BLOCKED" }, "blocker")) {
    return alert ? !message.carriesOverflow : staleBlockerBatch(root, message);
  }
  return message.tasks.some(scope => {
    const task = board.tasks.find(item => item.taskId === scope.taskId);
    if (!task || task.attempt !== scope.attempt || task.dropped || task.cancelRequested || task.awaitingRedispatch) return true;
    if (scope.ownerAgentId && task.ownerAgentId !== scope.ownerAgentId) return true;
    if (scope.terminal === "done" && task.status !== "done") return true;
    if ((task.status === "done" || task.status === "failed") && task.status !== scope.terminal) return true;
    return !!scope.claimId && !board.claims?.some(claim => claim.taskId === scope.taskId &&
      claim.taskAttempt === scope.attempt && seatMatches(scope, claim));
  });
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

export function pendingParentAlert(alert: SwarmParentAlertRecord) {
  return alert.status !== "settled" && alert.status !== "suppressed";
}

function drainingProbeRetry(probes = 0, now: number) {
  const delay = limits.retryBackoffMs[probes];
  if (delay !== undefined) return { receiptProbes: probes + 1, nextRetryAtMs: now + delay };
}

function parentProbeRetry(alert: SwarmParentAlertRecord, now: number) {
  const step = Math.min(alert.receiptProbes ?? 0, limits.retryBackoffMs.length - 1);
  return { lastErrorCode: "RECEIPT_UNAVAILABLE", receiptProbes: step + 1,
    nextRetryAtMs: now + limits.retryBackoffMs[step], updatedAtMs: now };
}

function peerGateClosed(root: SwarmDoorbellRoot, alert: SwarmParentAlertRecord) {
  return alert.peerWakeRequired === true && !root.peerWakeEnabled;
}

function needsParentReceipt(alert: SwarmParentAlertRecord, unsentFrozen?: ReadonlySet<string>) {
  return alert.status === "outcome_unknown" || !!alert.sendAttempted ||
    (!!alert.frozenRecipientId && !unsentFrozen?.has(alert.messageId));
}

export function needsDrainingProbe(alert: SwarmParentAlertRecord, unsentFrozen?: ReadonlySet<string>) {
  if (alert.status === "deferred" && alert.lastErrorCode === "NOT_ENQUEUED") return false;
  return pendingParentAlert(alert) && (alert.status === "queued" || needsParentReceipt(alert, unsentFrozen));
}

function drainingParentReceipt(accepted: boolean, attempted: boolean) {
  if (accepted) return { status: "settled" as const, nextRetryAtMs: undefined };
  return { status: "suppressed" as const, nextRetryAtMs: undefined,
    lastErrorCode: attempted ? "DELIVERY_UNKNOWN" : "RUN_DRAINING" };
}

function parentAlertEvent(alert: SwarmParentAlertRecord): SwarmEventDraft {
  if (isOverflowSummary(alert)) {
    return {
      kind: "peer_wake", actorAgentId: alert.sourceAgentId, targetAgentId: alert.recipientId, wakeReason: "blocker",
      deliveryStatus: alert.status === "settled" ? "queued" : "suppressed", summary: "PARENT_ALERT_SUMMARY",
    };
  }
  return {
    kind: "peer_wake", actorAgentId: alert.sourceAgentId, targetAgentId: alert.recipientId,
    wakeReason: "blocker", taskId: alert.taskId, attempt: alert.attempt, count: 1,
    deliveryStatus: alert.status === "settled" ? "queued" : "suppressed",
    summary: alert.lastErrorCode === "STALE_INTENT" ? "STALE_INTENT" : alert.kind.toUpperCase(),
  };
}

type ParentAlertPatch = Pick<SwarmDoorbellPatch,
  "parentAlerts" | "parentAlertOverflows" | "parentAlertDedupKeys" | "parentAlertOverflowAdded">;

type SeatContext = Partial<Pick<SwarmClaim, "claimId" | "slotAttempt" | "workerEpoch">>;
type ParentTicket = SeatContext & Pick<SwarmReservation, "taskId" | "dispatchId" | "roleId" | "deliveryOwner" |
  "parentAgentId" | "taskAttempt" | "boundAgentId" | "runId" | "generation" | "rootCommanderId">;

type ParentAlertInput = SeatContext & Pick<SwarmParentAlertRecord,
  "kind" | "coalescedKinds" | "lastErrorCode" | "peerWakeRequired" | "throughSeq"> & {
  ticket: ParentTicket;
  recipientId?: string;
  progressEpoch?: number;
  settledSiblings?: boolean;
  userCanceled?: boolean;
  childCount?: number;
  dispatchHint?: string;
};

function seatMatches(seat: SeatContext, claim?: Required<SeatContext>) {
  return (seat.claimId === undefined || claim?.claimId === seat.claimId) &&
    (seat.slotAttempt === undefined || claim?.slotAttempt === seat.slotAttempt) &&
    (seat.workerEpoch === undefined || claim?.workerEpoch === seat.workerEpoch);
}

function parentDigest(board: SwarmBoard, ticket: Pick<ParentTicket, "taskId" | "taskAttempt" | "dispatchId">,
  kind: SwarmParentAlertRecord["kind"], progressEpoch: number, claim?: Required<SeatContext>) {
  const seat = claim ? [claim.claimId, claim.slotAttempt, claim.workerEpoch] : [];
  return hash(JSON.stringify([board.serverId, board.rootCommanderId, board.runId, board.generation,
    ticket.taskId, ticket.taskAttempt ?? 1, ticket.dispatchId, kind, progressEpoch, ...seat]));
}

// Marks share the bounded digest list, so they also cover a compacted alert.
// "reopened" ends an exit for good and gives the claim's next exit a new digest.
// "confirmed" keeps an unsent exit reported once its startup window has passed.
const exitMark = (digest: string, mark: "reopened" | "confirmed") => hash(JSON.stringify([digest, mark]));

/** The claim's exit that no verified reopen has ended. */
export function currentSwarmExit(state: SwarmRuntimePrivateState, claimId: string) {
  return state.parentAlerts?.findLast(alert => alert.claimId === claimId && residentExit(alert) &&
    !state.parentAlertDedupKeys?.includes(exitMark(alert.digest, "reopened")));
}

export function swarmExitReported(state: SwarmRuntimePrivateState, alert: SwarmParentAlertRecord) {
  return alert.status === "settled" || alert.status === "queued" ||
    !!state.parentAlertDedupKeys?.includes(exitMark(alert.digest, "confirmed"));
}

function nextExit(
  root: SwarmRuntimePrivateState & { board: SwarmBoard }, claim: Required<SeatContext>,
  ticket: Pick<ParentTicket, "taskId" | "taskAttempt" | "dispatchId">, progressEpoch: number,
) {
  const keys = new Set(root.parentAlertDedupKeys);
  for (;;) {
    // A Lead's children can settle after it exits. Both kinds report the same exit.
    const digests = exitKinds.map(kind => parentDigest(root.board, ticket, kind, progressEpoch, claim));
    if (!digests.some(digest => keys.has(exitMark(digest, "reopened")))) {
      return { progressEpoch, compacted: digests.find(digest => keys.has(digest)) };
    }
    // Repeated interruptions can share an unchanged progress clock.
    progressEpoch = progressEpoch === Number.MAX_SAFE_INTEGER ? 0 : progressEpoch + 1;
  }
}

function isPoolDispatchFailure(board: SwarmBoard, kind: SwarmParentAlertRecord["kind"]) {
  return board.poolProtocol === 1 && kind === "dispatch_failed";
}

function readyForRole(board: SwarmBoard, roleId: string) {
  // Validate an existing missing-model alert against the work it still blocks.
  const work = board.status === "draining" ? { ...board, status: "active" as const } : board;
  return board.tasks.find(row => readySwarmPoolTask(work, row) && (row.slots
    ? row.slots.some(slot => !slot.claimId && slot.roleId === roleId) : row.roleId === roleId));
}

function validWorkerFailure(
  root: Pick<SwarmDoorbellRoot, "board" | "workerPool" | "workerDispatchJobs" | "isModelMissing">, task: SwarmTask | undefined,
  alert: Pick<SwarmParentAlertRecord,
    "kind" | "lastErrorCode" | "taskId" | "attempt" | "dispatchId" | "roleId" | "sourceAgentId" | "recipientId" | "deliveryOwner">,
) {
  const { board } = root;
  // A missing model prevents provisioning before any worker or job exists.
  if (alert.kind === "dispatch_failed" && alert.lastErrorCode === "UNRESOLVED_MODEL") {
    const { roleId, dispatchId } = alert;
    const pool = root.workerPool;
    if (!roleId || !pool || board.status === "completed" || !matchesSwarmRunScope(board, pool) ||
        alert.sourceAgentId !== board.rootCommanderId || alert.recipientId !== board.rootCommanderId ||
        alert.deliveryOwner !== "doorbell" || !dispatchId || alert.taskId !== dispatchId ||
        !/^missing-model-[a-f0-9]{64}$/.test(dispatchId) || root.isModelMissing?.(roleId, dispatchId) === false) return false;
    const existing = pool.workers.filter(worker => worker.roleId === roleId && worker.state !== "retired").length;
    return (pool.desiredByRole[roleId] ?? 0) > existing && !!readyForRole(board, roleId);
  }
  // A rejected welcome stays in the host queue. The dispatch itself succeeded,
  // so identify this alert by its initial message, independent of retry codes.
  const welcome = root.workerDispatchJobs?.find(item => item.initialMessageId === alert.dispatchId);
  if (welcome) {
    const worker = root.workerPool?.workers.find(item => item.workerId === welcome.workerId);
    return board.status !== "completed" && matchesSwarmRunScope(board, welcome) && welcome.openedWithSwarmTools &&
      (welcome.phase === "queued" || welcome.inFlightMessageId === welcome.initialMessageId) &&
      worker?.agentId === welcome.preallocatedAgentId && !worker.assignment && !["retired", "retiring"].includes(worker.state) &&
      alert.taskId === welcome.workerId && alert.roleId === welcome.roleId && alert.attempt === 1 &&
      alert.deliveryOwner === "doorbell" && alert.sourceAgentId === board.rootCommanderId && alert.recipientId === board.rootCommanderId;
  }
  const job = root.workerDispatchJobs?.find(item => item.workerId === alert.dispatchId && item.phase === "failed");
  if (!job || !matchesSwarmRunScope(board, job) || board.status === "completed" || job.roleId !== alert.roleId ||
      alert.deliveryOwner !== "doorbell" || alert.sourceAgentId !== board.rootCommanderId ||
      (alert.recipientId !== board.rootCommanderId && alert.recipientId !== job.parentAgentId)) return false;
  const desired = root.workerPool?.desiredByRole[job.roleId];
  if (!task) return alert.taskId === job.workerId && alert.attempt === 1 && (desired ?? 0) > 0;
  return desired !== 0 && task.roleId === job.roleId && task.attempt === alert.attempt && !task.dropped &&
    !task.cancelRequested && !task.awaitingRedispatch && task.status !== "done" && task.status !== "failed";
}

function rememberParentAlerts(root: SwarmRuntimePrivateState, patch: ParentAlertPatch, digests: string[]) {
  const keys = new Set(patch.parentAlertDedupKeys ?? root.parentAlertDedupKeys);
  for (const digest of digests) {
    keys.delete(digest);
    keys.add(digest);
  }
  patch.parentAlertDedupKeys = [...keys].slice(-MAX_SWARM_PARENT_ALERT_DEDUP_KEYS);
}

function singleLine(text: string) {
  return text.replace(/[\r\n\u2028\u2029]+/gu, " ");
}

function acceptsOverflow(record: SwarmParentAlertRecord) {
  return pendingParentAlert(record) && !/[\r\n\u2028\u2029]/u.test(record.frozenText ?? "");
}

function addOverflowCount(left = 0, right = 0) {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

function addOverflowRow(
  rows: SwarmParentAlertOverflow[], rootId: string, recipientId: string, peerWakeRequired: boolean, now: number,
) {
  const key = swarmParentAlertOverflowKey({ recipientId, peerWakeRequired });
  const exact = rows.find(row => swarmParentAlertOverflowKey(row) === key);
  const increment = (row: SwarmParentAlertOverflow) => rows.map(item => item === row
    ? { ...row, peerWakeRequired, count: addOverflowCount(row.count, 1), updatedAtMs: now } : item);
  if (exact) return increment(exact);
  const next = { recipientId, peerWakeRequired, count: 1, updatedAtMs: now };
  if (rows.length < MAX_SWARM_PARENT_ALERTS) return [...rows, next];

  const sameGate = rows.filter(row => (row.peerWakeRequired !== false) === peerWakeRequired);
  const root = sameGate.find(row => row.recipientId === rootId);
  if (root) return increment(root);
  const oldest = (items: SwarmParentAlertOverflow[]) =>
    items.reduce((first, row) => row.updatedAtMs < first.updatedAtMs ? row : first);
  if (sameGate.length) {
    const retired = oldest(sameGate);
    return rows.map(row => row === retired
      ? { ...next, recipientId: rootId, count: addOverflowCount(retired.count, 1) } : row);
  }
  // All slots have the opposite gate. Fold two of those into their own Root
  // bucket to make one slot without changing any recipient's wake authority.
  const retired = oldest(rows.filter(row => row.recipientId !== rootId));
  const remaining = rows.filter(row => row !== retired);
  const keep = remaining.find(row => row.recipientId === rootId) ?? oldest(remaining);
  const folded = remaining.map(row => row === keep ? {
    recipientId: rootId, peerWakeRequired: !peerWakeRequired,
    count: addOverflowCount(keep.count, retired.count), updatedAtMs: now,
  } : row);
  return [...folded, { ...next, recipientId: rootId }];
}

function mergeableParentAlerts(records: SwarmParentAlertRecord[]) {
  const byRecipient = new Map<string, SwarmParentAlertRecord>();
  for (const record of records) {
    if (record.frozenRecipientId || !acceptsOverflow(record)) continue;
    const key = swarmParentAlertOverflowKey({ recipientId: record.recipientId, peerWakeRequired: record.peerWakeRequired === true });
    const first = byRecipient.get(key);
    if (first) return { first, extra: record };
    byRecipient.set(key, record);
  }
}

// Called inside the same transaction as the stop, dispatch transition or ticket release.
// Use only public identifiers and controlled instructions in the outbox.
export function stageSwarmParentAlert(
  root: SwarmRuntimePrivateState & { board: SwarmBoard },
  patch: ParentAlertPatch,
  input: ParentAlertInput, now: number,
) {
  const { board } = root;
  const { kind, ticket, coalescedKinds, lastErrorCode } = input;
  const { taskId, dispatchId, deliveryOwner, roleId, parentAgentId } = ticket;
  const attempt = ticket.taskAttempt ?? 1;
  const task = board.tasks.find(item => item.taskId === taskId);
  if (board.status === "completed" || board.runId !== ticket.runId || board.generation !== ticket.generation ||
      board.rootCommanderId !== ticket.rootCommanderId ||
      (deliveryOwner !== "doorbell" && deliveryOwner !== "native")) return;
  // Probing an old dispatch while draining cannot initiate another dispatch alert.
  if (board.status === "draining" && (kind === "reservation_timeout" || kind === "capacity_starved" ||
      (kind.startsWith("dispatch_") && lastErrorCode !== "TURN_START_FAILED"))) return;
  const recipientId = input.recipientId ?? parentAgentId;
  const { peerWakeRequired } = input;
  const sourceAgentId = ticket.boundAgentId ?? board.rootCommanderId;
  const route = { taskId, attempt, dispatchId, roleId, sourceAgentId, recipientId, deliveryOwner };
  const workerFailure = isPoolDispatchFailure(board, kind);
  let claim: SwarmClaim | undefined;
  let progressEpoch: number;
  if (workerFailure) {
    if (!validWorkerFailure(root, task, { ...route, kind, lastErrorCode })) return;
    progressEpoch = input.progressEpoch ?? board.revision;
  } else {
    claim = board.claims?.find(item => item.taskId === taskId && item.agentId === ticket.boundAgentId &&
      item.taskAttempt === attempt);
    if (!task || task.attempt !== attempt || (claim?.roleId ?? task.roleId) !== roleId ||
        task.dropped || task.awaitingRedispatch || task.cancelRequested ||
        !seatMatches(input, claim) || !seatMatches(ticket, claim)) return;
    if (task.slots && kind === "agent_exited_unsubmitted" &&
        (!claim || !requiresSwarmParentAlert(board, task, claim))) return;
    progressEpoch = input.progressEpoch ?? claim?.lastProgressAtMs ?? claim?.claimedAtMs ?? task.lastProgressAtMs ?? task.updatedAtMs;
    if (claim && residentExit({ claimId: claim.claimId, kind })) {
      const state = { ...root, ...patch };
      // The Commander can advance a claim while its owner stays closed.
      if (currentSwarmExit(state, claim.claimId)) return;
      const exit = nextExit(state, claim, ticket, progressEpoch);
      if (exit.compacted) return;
      progressEpoch = exit.progressEpoch;
    }
  }
  const digest = parentDigest(board, ticket, kind, progressEpoch, claim);
  const records = patch.parentAlerts ?? root.parentAlerts ?? [];
  const keys = patch.parentAlertDedupKeys ?? root.parentAlertDedupKeys ?? [];
  if (keys.includes(digest) || records.some(item => item.digest === digest)) return;
  let retained = records;
  if (records.length >= MAX_SWARM_PARENT_ALERTS) {
    retained = records.filter(item => isSwarmParentAlertUnsettled(item) || item.queuedReceiptPending);
    if (retained.length === records.length) {
      // Count ingress once, independent of any moves or settlements in this transaction.
      patch.parentAlertOverflowAdded = addOverflowCount(patch.parentAlertOverflowAdded, 1);
      const bucket = { recipientId, peerWakeRequired: peerWakeRequired === true };
      const compatible = records.filter(item => (item.peerWakeRequired === true) === bucket.peerWakeRequired && pendingParentAlert(item));
      const matching = compatible.filter(item => item.recipientId === recipientId);
      const candidates = matching.length ? matching : compatible.filter(item => item.recipientId === board.rootCommanderId);
      const singleLineCandidates = candidates.filter(acceptsOverflow);
      const entry = singleLineCandidates.find(item => !item.frozenRecipientId) ?? singleLineCandidates[0];
      if (entry) {
        const aggregate = { ...entry, overflowCount: addOverflowCount(entry.overflowCount, 1), updatedAtMs: now };
        patch.parentAlerts = records.map(item => item === entry ? aggregate : item);
        rememberParentAlerts(root, patch, [digest]);
        return aggregate;
      }
      // A legacy multiline bucket cannot accept counts. Preserve its recipient
      // in the separate table even if an unrelated slot could be reclaimed.
      const pair = candidates.length ? undefined : mergeableParentAlerts(records);
      if (!pair) {
        // All remaining slots are frozen or belong to distinct recipients.
        const rows = patch.parentAlertOverflows ?? root.parentAlertOverflows ?? [];
        patch.parentAlertOverflows = addOverflowRow(rows, board.rootCommanderId, recipientId, bucket.peerWakeRequired, now);
        rememberParentAlerts(root, patch, [digest]);
        return;
      }
      const { first, extra } = pair;
      const merged = { ...first, updatedAtMs: now,
        overflowCount: addOverflowCount(addOverflowCount(first.overflowCount, extra.overflowCount), 1) };
      retained = records.filter(item => item !== extra).map(item => item === first ? merged : item);
      rememberParentAlerts(root, patch, [extra.digest]);
    } else {
      rememberParentAlerts(root, patch, records.filter(item => !isSwarmParentAlertUnsettled(item) &&
        !item.queuedReceiptPending).map(item => item.digest));
    }
  }
  const subject = task ?? (workerFailure ? readyForRole(board, roleId) : undefined);
  const anchor = singleLine(subject?.taskId ?? roleId + " 工人");
  const notice = swarmAlertNotice(kind, lastErrorCode, {
    userCanceled: input.userCanceled, collaborative: !!task?.slots,
    activeHelpers: !!task?.allowLeadSpawn && hasUnsettledHelpers(board, task),
  });
  const description = input.dispatchHint
    ? "派发失败，任务仍在排队。" + input.dispatchHint : notice;
  const siblings = input.settledSiblings ? "同级任务中暂时没有其他工人在执行。" : "";
  const children = input.childCount ? "还有 " + input.childCount + " 个子任务未结束。" : "";
  const text = singleLine(anchor + " " + description + siblings + children);
  const frozenText = isSafeSwarmPublicText(text) && swarmUtf8ByteLength(text) <= limits.maxInlineBytes
    ? text : (isSafeSwarmPublicText(anchor) ? anchor : "当前任务") + " " + notice;
  const record: SwarmParentAlertRecord = {
    digest, kind, ...route, progressEpoch,
    ...(input.throughSeq !== undefined && { throughSeq: input.throughSeq }),
    ...(claim && { claimId: claim.claimId, workerEpoch: claim.workerEpoch, slotAttempt: claim.slotAttempt }),
    ...(peerWakeRequired !== undefined && { peerWakeRequired }),
    ...(sourceAgentId === recipientId && { selfSourceAllowed: true }),
    ...(recipientId !== parentAgentId && { escalatedToRoot: true }),
    ...(coalescedKinds && { coalescedKinds }), ...(lastErrorCode && { lastErrorCode }),
    status: "pending", messageId: "swarm-parent-" + digest, frozenText,
    retryCount: 0, createdAtMs: now, updatedAtMs: now,
  };
  patch.parentAlerts = [...retained, record];
  return record;
}

function parentAlertText(alert: SwarmParentAlertRecord) {
  const anchor = isSafeSwarmPublicText(alert.taskId) ? alert.taskId : "当前任务";
  const body = alert.frozenText ?? (isOverflowSummary(alert) ? overflowPointer
    : anchor + " " + swarmAlertNotice(alert.kind, alert.lastErrorCode));
  if (alert.frozenRecipientId) return body;
  const text = singleLine(body);
  if (!alert.overflowCount) return text;
  const summary = "另有 " + alert.overflowCount + " 条告警待处理。";
  return swarmUtf8ByteLength(text + " " + summary) <= limits.maxInlineBytes
    ? text + " " + summary : summary + overflowPointer;
}

function isOverflowSummary(alert: SwarmParentAlertRecord) {
  return !alert.dispatchId && alert.taskId === "PARENT_ALERT_OVERFLOW" && alert.kind === "task_stalled";
}

// A read of the original task, a suppression or a redirect cannot acknowledge
// other tasks that shared this frozen message.
function releaseOverflow(alert: SwarmParentAlertRecord, enqueued: boolean) {
  const remaining = addOverflowCount(alert.overflowCount, enqueued ? 0 : alert.frozenOverflowCount);
  return { frozenOverflowCount: undefined, overflowCount: remaining || undefined };
}

function redirectedText(alert: SwarmParentAlertRecord) {
  if (!alert.frozenText) return;
  const text = alert.frozenOverflowCount ? alert.frozenText.replace(overflowPattern, "").trim() : alert.frozenText;
  const redirected = "组长暂时无法接收，已转给你处理。" + (text || overflowPointer);
  return swarmUtf8ByteLength(redirected) <= limits.maxInlineBytes ? redirected : text;
}

function currentParentAlert(root: SwarmDoorbellRoot, alert: SwarmParentAlertRecord) {
  const { board, reservations } = root;
  if (isOverflowSummary(alert)) {
    return alert.sourceAgentId === board.rootCommanderId &&
      (alert.recipientId === board.rootCommanderId || memberFor(root, alert.recipientId)?.roleKind === "lead");
  }
  if ((alert.sourceAgentId === alert.recipientId &&
        (alert.selfSourceAllowed !== true || alert.sourceAgentId !== board.rootCommanderId)) ||
      (alert.frozenRecipientId && alert.frozenRecipientId !== alert.recipientId) ||
      (alert.frozenSourceAgentId && alert.frozenSourceAgentId !== alert.sourceAgentId)) return false;
  const task = board.tasks.find(item => item.taskId === alert.taskId);
  if (isPoolDispatchFailure(board, alert.kind)) {
    if (!alert.dispatchId || !validWorkerFailure(root, task, alert)) return false;
    const ticket = { taskId: alert.taskId, taskAttempt: alert.attempt, dispatchId: alert.dispatchId };
    return parentDigest(board, ticket, alert.kind, alert.progressEpoch) === alert.digest;
  }
  if (board.poolProtocol === 1 && alert.kind === "task_failed") {
    if (!task?.claimMode || task.status !== "failed" || task.attempt !== alert.attempt || task.dropped ||
        task.cancelRequested || task.awaitingRedispatch || alert.recipientId !== board.rootCommanderId ||
        alert.deliveryOwner !== "doorbell" || alert.claimId !== alert.dispatchId) return false;
    const seat = task.participations?.find(entry => entry.claimId === alert.claimId && entry.status === "failed" &&
      entry.taskAttempt === task.attempt && entry.agentId === alert.sourceAgentId && entry.roleId === alert.roleId);
    if (!seat || !seatMatches(alert, seat)) return false;
    const ticket = { taskId: task.taskId, taskAttempt: task.attempt, dispatchId: seat.claimId };
    return parentDigest(board, ticket, alert.kind, alert.progressEpoch, seat) === alert.digest;
  }
  const job = root.dispatchJobs?.find(item => item.dispatchId === alert.dispatchId);
  const claim = board.claims?.find(item => item.taskId === alert.taskId && item.agentId === alert.sourceAgentId &&
    item.taskAttempt === alert.attempt);
  const ticket = reservations.find(item => item.dispatchId === alert.dispatchId) ?? swarmClaimTicket(root, claim) ??
    (job?.phase === "failed" ? { ...job, taskAttempt: job.attempt, boundAgentId: undefined } : undefined);
  if (!task || !ticket || task.dropped || task.cancelRequested || task.awaitingRedispatch || task.attempt !== alert.attempt ||
      ticket.dispatchId !== alert.dispatchId ||
      (task.claimMode && parentDigest(board, ticket, alert.kind, alert.progressEpoch, claim) !== alert.digest) ||
      ticket.runId !== board.runId || ticket.generation !== board.generation || ticket.rootCommanderId !== board.rootCommanderId ||
      ticket.taskId !== task.taskId || (ticket.taskAttempt ?? 1) !== task.attempt || ticket.roleId !== (claim?.roleId ?? task.roleId) ||
      ticket.deliveryOwner !== alert.deliveryOwner ||
      (ticket.boundAgentId ?? board.rootCommanderId) !== alert.sourceAgentId ||
      (alert.recipientId !== board.rootCommanderId && alert.recipientId !== ticket.parentAgentId)) return false;
  const superseded = reservations.some((other: SwarmReservation & SeatContext) => {
    if (other.dispatchId === ticket.dispatchId || other.taskId !== ticket.taskId ||
        other.runId !== board.runId || other.generation !== board.generation || other.rootCommanderId !== board.rootCommanderId ||
        (other.taskAttempt ?? 1) !== task.attempt || (other.status !== "reserved" && other.status !== "bound")) return false;
    if (!task.slots) return true;
    if (!claim || !seatMatches(other, claim)) return false;
    return other.claimId === claim.claimId || other.boundAgentId === claim.agentId;
  });
  if (superseded) return false;
  if (residentExit(alert) && (root.parentAlertDedupKeys?.includes(exitMark(alert.digest, "reopened")) ||
      root.isLiveOwner?.(alert.sourceAgentId))) return false;
  if (alert.kind === "lead_exited_with_children") {
    return board.tasks.some(child => child.parentTaskId === task.taskId && !child.dropped && !child.awaitingRedispatch &&
      child.status !== "done" && child.status !== "failed");
  }
  if (task.status === "done" || (task.status === "failed" && alert.kind !== "task_failed")) return false;
  if (alert.kind === "task_stalled") {
    const indexed = indexedParentAlert(root, alert);
    if (indexed?.kind === "TASK_BLOCKED" || alert.lastErrorCode === "TASK_BLOCKED" || containsBlockedNotice(alert.frozenText)) {
      const revision = indexed?.revision ?? root.journal?.events.find(event => event.seq === alert.progressEpoch)?.revision;
      if (staleTaskWake(board, { ...alert, revision, escalation: "TASK_BLOCKED" }, "blocker")) return false;
    }
  }
  if (alert.kind === "dispatch_outcome_unknown" || alert.kind === "dispatch_failed") {
    return job?.phase === (alert.kind === "dispatch_failed" ? "failed" : "outcome_unknown");
  }
  if (alert.kind === "capacity_starved") {
    return !!root.capacityDeferrals?.some(entry => entry.escalated && entry.firstDeferredAtMs === alert.progressEpoch &&
      JSON.parse(entry.deliveryKey)[3] === alert.dispatchId);
  }
  return true;
}

function staleParentReceipt(root: SwarmDoorbellRoot, alert: SwarmParentAlertRecord) {
  // Draining can retire the directory and dispatch tickets before the probe.
  // Only an explicit close in the remaining directory invalidates a live binding.
  if (root.board.status === "draining") {
    return root.members.some(member => (member.archived || member.archivedAt || closed.has(member.status)) &&
      (member.agentId === root.board.rootCommanderId ||
        (alert.kind.startsWith("turn_") && member.agentId === alert.sourceAgentId)));
  }
  // A turn receipt belongs to the original worker. Exit alerts intentionally outlive it.
  return !currentParentAlert(root, alert) || (alert.kind.startsWith("turn_") && root.members.length > 0 &&
    !memberFor(root, alert.sourceAgentId, alert.claimId));
}

// Suppression fences replay. Keep the host ID until clearReceipt records the
// withdrawal, even if the process stops between those two writes.
function parentWithdrawal(root: SwarmDoorbellRoot, alert: SwarmParentAlertRecord, deliveryKey?: string) {
  return {
    status: "suppressed" as const, lastErrorCode: "STALE_INTENT", nextRetryAtMs: undefined,
    queuedReceiptPending: true, queuedDeliveryKey: alert.queuedDeliveryKey ?? deliveryKey,
    throughSeq: alert.throughSeq ?? parentThroughSeq(root, alert),
  };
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
    for (const alert of root.parentAlerts ?? []) {
      if (alert.recipientId === agentId && pendingParentAlert(alert)) head = Math.min(head, parentThroughSeq(root, alert) - 1);
    }
    cursor = initialSwarmDeliveryState(head);
  }
  return { root, key, member, cursor };
}

function parentThroughSeq(root: SwarmDoorbellRoot, alert: SwarmParentAlertRecord) {
  if (alert.kind.startsWith("turn_") && alert.throughSeq !== undefined) return alert.throughSeq;
  const indexed = indexedParentAlert(root, alert);
  if (indexed) return indexed.eventSeq;
  const journal = readSwarmJournal(root);
  const deferred = journal.events.findLast(event => event.kind === "peer_wake" && event.deliveryStatus === "deferred" &&
    event.taskId === alert.taskId && event.attempt === alert.attempt && event.actorAgentId === alert.sourceAgentId &&
    event.targetAgentId === alert.recipientId && event.summary === alert.kind.toUpperCase());
  // Standalone alerts have no source event. Their acceptance appends the first readable event.
  return deferred?.seq ?? journal.seq + 1;
}

function indexedParentAlert(root: Pick<SwarmRuntimePrivateState, "criticalAlerts">, alert: SwarmParentAlertRecord) {
  if (alert.kind !== "task_failed" && alert.kind !== "task_stalled") return;
  return root.criticalAlerts?.find(item => item.eventSeq === alert.progressEpoch && item.taskId === alert.taskId &&
    item.attempt === alert.attempt && item.senderAgentId === alert.sourceAgentId);
}

// A parent outbox record and its batched fallback share one directed event.
function retireIndexedAlert(root: SwarmDoorbellRoot, patch: SwarmDoorbellPatch, alert: SwarmParentAlertRecord) {
  const indexed = indexedParentAlert(root, alert);
  if (!indexed) return;
  patch.criticalAlerts = (patch.criticalAlerts ?? root.criticalAlerts)?.filter(item => item !== indexed);
  patch.pendingNotifications = (patch.pendingNotifications ?? root.pendingNotifications)?.filter(item => item.needsResync ||
    item.deliveryKey !== indexed.deliveryKey || item.fromSeq !== indexed.eventSeq);
}

// A summary covers multiple tasks. It must survive retirement of the particular task
// whose slot or receipt released it, while still honoring the original wake policy.
function overflowSummary(
  rootId: string, recipientId: string, digest: string, count: number, now: number,
  escalated: boolean, peerWakeRequired?: boolean,
): SwarmParentAlertRecord {
  return {
    digest, messageId: "swarm-parent-" + digest, kind: "task_stalled", taskId: "PARENT_ALERT_OVERFLOW",
    sourceAgentId: rootId, recipientId, deliveryOwner: "doorbell", progressEpoch: now,
    ...(recipientId === rootId && { selfSourceAllowed: true }),
    ...(escalated && { escalatedToRoot: true }),
    ...(peerWakeRequired !== undefined && { peerWakeRequired }),
    status: "pending", retryCount: 0, overflowCount: count, frozenText: overflowPointer,
    createdAtMs: now, updatedAtMs: now,
  };
}

function refillParentAlerts(root: SwarmDoorbellRoot, patch: ParentAlertPatch, now: number, retiredRecipient?: string) {
  const recipients = new Set<string>();
  if (root.sleepingCommander || root.board.status === "completed") return recipients;
  const { rootCommanderId, generation, runId, serverId } = root.board;
  const retired: string[] = [];
  const records = patch.parentAlerts ?? root.parentAlerts ?? [];
  const pending = new Set(root.parentAlerts?.filter(alert => isSwarmParentAlertUnsettled(alert) ||
    (alert.status === "suppressed" && alert.queuedReceiptPending)).map(alert => alert.digest));
  // An ordinary batch and an already frozen parent ID both exclude later additions.
  let next = records.map((alert): SwarmParentAlertRecord => {
    if (pendingParentAlert(alert) || !pending.has(alert.digest) || (alert.status === "suppressed" && alert.queuedReceiptPending) ||
        (alert.status === "suppressed" && !alert.frozenRecipientId && isOverflowSummary(alert))) return alert;
    const { overflowCount } = releaseOverflow(alert, false);
    if (!overflowCount) return alert;
    const digest = hash(JSON.stringify([alert.messageId, "overflow", overflowCount]));
    const recipientId = alert.recipientId === retiredRecipient ? rootCommanderId : alert.recipientId;
    recipients.add(recipientId);
    retired.push(alert.digest);
    return overflowSummary(rootCommanderId, recipientId, digest, overflowCount, now,
      !!alert.escalatedToRoot || recipientId !== alert.recipientId, alert.peerWakeRequired);
  });
  // A cold receipt probe has no verified Lead directory for rerouting.
  const rows = root.members.length ? root.parentAlertOverflows ?? [] : [];
  if (rows.length) {
    const retain = (alert: SwarmParentAlertRecord) => pendingParentAlert(alert) || alert.queuedReceiptPending;
    const available = MAX_SWARM_PARENT_ALERTS - next.filter(retain).length;
    const refill = rows.slice(0, available);
    if (refill.length) {
      retired.push(...next.filter(item => !retain(item)).map(item => item.digest));
      next = next.filter(retain);
      for (const row of refill) {
        const target = targetFor(root, row.recipientId);
        const task = root.board.tasks.find(item => item.taskId === target?.member.taskId);
        const liveLead = target?.member.roleKind === "lead" && target.member.status !== "error" &&
          !target.cursor.pausedReason && task?.status !== "done" && task?.status !== "failed";
        const recipientId = liveLead && row.recipientId !== retiredRecipient ? row.recipientId : rootCommanderId;
        const digest = hash(JSON.stringify([serverId, rootCommanderId, runId, generation, "overflow",
          swarmParentAlertOverflowKey(row), row.updatedAtMs, row.count, readSwarmJournal(root).seq]));
        recipients.add(recipientId);
        next.push(overflowSummary(rootCommanderId, recipientId, digest, row.count, now, recipientId !== row.recipientId,
          row.peerWakeRequired !== false));
      }
      patch.parentAlertOverflows = rows.slice(refill.length);
    }
  }
  if (retired.length) rememberParentAlerts(root, patch, retired);
  if (recipients.size) patch.parentAlerts = next;
  return recipients;
}

function clearDeferral(root: SwarmDoorbellRoot, key: string) {
  if (!root.capacityDeferrals?.some(item => item.deliveryKey === key)) return {};
  return { capacityDeferrals: root.capacityDeferrals.filter(item => item.deliveryKey !== key) };
}

function prune(
  root: SwarmDoorbellRoot, key: string, through: number, delivered?: Authorizations | "read",
  unsentFrozen?: ReadonlySet<string>, readSeqs?: ReadonlySet<number>,
) {
  const coveredSeq = (seq: number) => seq <= through || readSeqs?.has(seq);
  const pendingNotifications = (root.pendingNotifications ?? []).filter(item => {
    if (!item.needsResync) return item.deliveryKey !== key ||
      (!coveredSeq(item.throughSeq) && !staleIntent(root, item));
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
        !(target.key === key && readSeqs?.has(intent.throughSeq)) && !staleIntent(root, intent) &&
        intent.actorAgentId && memberFor(root, intent.actorAgentId));
    });
  });
  const criticalAlerts = root.criticalAlerts?.filter(alert => alert.deliveryKey !== key ||
    (!coveredSeq(alert.eventSeq) && !staleCriticalAlert(root.board, alert)));
  const parentAlerts = delivered && root.parentAlerts?.map(alert => {
    // A board read or a batched wake covers the indexed event only. The
    // separate frozen message keeps its ID until its own receipt is known.
    if (!pendingParentAlert(alert) || needsParentReceipt(alert, unsentFrozen)) return alert;
    const index = indexedParentAlert(root, alert);
    if (index?.deliveryKey !== key || index.recipientAgentId !== alert.recipientId || !coveredSeq(index.eventSeq) ||
        (delivered !== "read" && !delivered.some(item => item.seq === index.eventSeq &&
          item.senderAgentId === alert.sourceAgentId))) return alert;
    return { ...alert, status: "settled" as const, nextRetryAtMs: undefined };
  });
  const remaining = pendingNotifications.some(item => item.needsResync || item.deliveryKey === key) ||
    criticalAlerts?.some(item => item.deliveryKey === key);
  return { pendingNotifications, ...(criticalAlerts && { criticalAlerts }), ...(parentAlerts && { parentAlerts }),
    ...(!remaining && clearDeferral(root, key)) };
}

function unreadRequests(cursor: SwarmDeliveryState, through: number, items: Authorizations = [], retired?: ReadonlySet<number>) {
  const prior = cursor.unreadRequestSeqs ?? (cursor.firstUnreadRequestSeq ? [cursor.firstUnreadRequestSeq] : []);
  const delivered = items.filter(item => item.reason === "mention").map(item => item.seq);
  const seqs = [...new Set([...prior, ...delivered])].filter(seq => seq > through && !retired?.has(seq)).sort((a, b) => a - b);
  return { firstUnreadRequestSeq: seqs[0], unreadRequestSeqs: seqs.length ? seqs : undefined };
}

function readCurrentReview(root: SwarmDoorbellRoot, lastReadSeq: number, readSeqs: ReadonlySet<number>) {
  const journal = readSwarmJournal(root);
  const covered = (seq: number) => lastReadSeq >= seq || readSeqs.has(seq);
  // A clock reconstructed from the board can lack a progress sequence. Pool edits and receipts
  // at the journal head do not represent task or contract progress.
  const progressSeq = root.stallState?.lastProgressEventSeq || journal.events.findLast(event =>
    event.kind === "status_changed" || event.kind === "contract_updated" || event.taskVersion !== undefined)?.seq;
  if (progressSeq && covered(progressSeq)) return true;
  // A tail page can cover the latest reminder even when a gap pins the contiguous cursor.
  const stall = journal.events.findLast(event => event.kind === "peer_wake" && event.wakeReason === "stall");
  if (stall && stall.seq > (progressSeq ?? 0)) return covered(stall.seq);
  return !progressSeq && journal.seq > 0 && lastReadSeq >= journal.seq;
}

// Task transitions and their notification receipts must be committed together,
// including a resident's atomic done + next assignment.
export function retireSwarmTaskWakes(
  state: SwarmRuntimePrivateState & { board: SwarmBoard; journal?: SwarmJournal },
  board: SwarmBoard, events: SwarmEventDraft[],
) {
  const patch: SwarmRuntimePrivateState = {};
  const retired = new Set<string>();
  const newlyCanceled = new Set<string>();
  const before = new Map(state.board.tasks.map(task => [task.taskId, task]));
  for (const task of board.tasks) {
    const prior = before.get(task.taskId);
    if (!prior) continue;
    const canceled = task.cancelRequested && !prior.cancelRequested;
    if (canceled) newlyCanceled.add(task.taskId);
    if (canceled || task.attempt !== prior.attempt || (task.dropped && !prior.dropped) ||
        (task.status !== prior.status && (prior.status === "done" || task.status === "done" || task.status === "failed")) ||
        (stillBlocked(state.board, prior) && !stillBlocked(board, task))) retired.add(task.taskId);
  }
  const retiredSeqs = new Set<number>();
  // A ruling retires only the parent escalation for this post. The same task
  // can still have another open blocker or an independent blocked status.
  const ruled = board.messages.find(message => message.kind === "blocker" && message.ruling &&
    message.ruling.revision > state.board.revision);
  const stale = new Set<number>();
  let ruledPostSeq: number | undefined;
  if (ruled) {
    for (const alert of state.criticalAlerts ?? []) {
      if (alert.kind === "TASK_BLOCKED" && alert.revision === ruled.revision) stale.add(alert.eventSeq);
    }
    for (const event of state.journal?.events ?? []) {
      if (event.revision !== ruled.revision) continue;
      if (event.kind === "message_posted" && event.messageId === ruled.messageId) ruledPostSeq = event.seq;
      if (event.kind === "peer_wake" && event.summary === "TASK_BLOCKED") stale.add(event.seq);
    }
  }
  // A new plan can supersede a Stall before any of its tasks have finished.
  if (state.pendingNotifications?.length) {
    const root = { board, journal: state.journal, stallState: state.stallState };
    const remaining = state.pendingNotifications.filter(item => {
      if (item.needsResync) return true;
      const ruledWake = item.wakeReason === "blocker" && (stale.has(item.throughSeq) ||
        (item.fromSeq === ruledPostSeq && item.deliveryKey === swarmDeliveryKey(board)));
      if (!ruledWake && !retired.size && item.wakeReason !== "stall") return true;
      // At this edge every existing intent for the task predates cancellation,
      // even if its single assignment event has already fallen out of the journal.
      const resolved = item.taskId && (newlyCanceled.has(item.taskId) ||
        (retired.has(item.taskId) && item.wakeReason === "mention"));
      if (!ruledWake && !resolved && !staleIntent(root, item)) return true;
      retiredSeqs.add(item.throughSeq);
      return false;
    });
    if (retiredSeqs.size) patch.pendingNotifications = remaining;
  }
  if (!retired.size && !stale.size) return patch;
  if (state.criticalAlerts) {
    patch.criticalAlerts = state.criticalAlerts.filter(alert => {
      if (!stale.has(alert.eventSeq) && (!retired.size || !staleCriticalAlert(board, alert))) return true;
      stale.add(alert.eventSeq);
      retiredSeqs.add(alert.eventSeq);
      events.push(peerWake({ agentId: alert.recipientAgentId }, {
        fromSeq: alert.eventSeq, throughSeq: alert.eventSeq, count: 1, reason: "blocker",
        taskId: alert.taskId, attempt: alert.attempt,
      }, "suppressed", "STALE_INTENT"));
      return false;
    });
  }
  if (state.parentAlerts?.some(alert => (retired.has(alert.taskId) || stale.has(alert.progressEpoch)) && pendingParentAlert(alert))) {
    patch.parentAlerts = state.parentAlerts.map(alert => {
      // Frozen receipts and overflow counts have their own settlement path.
      if (!pendingParentAlert(alert) || needsParentReceipt(alert) || alert.overflowCount || alert.frozenOverflowCount) return alert;
      // A paused parent may never enter a delivery lane before completing the
      // run. Retire superseded turn and exit alerts along with the task itself.
      const task = board.tasks.find(item => item.taskId === alert.taskId);
      const obsolete = task && retired.has(task.taskId) && (task.dropped || task.cancelRequested || task.attempt !== alert.attempt ||
        task.status === "done" || (task.status === "failed" && alert.kind !== "task_failed"));
      const resolved = alert.kind === "task_stalled" && stale.has(alert.progressEpoch) &&
        (indexedParentAlert(state, alert) || (alert.taskId === ruled?.taskId && alert.lastErrorCode === "TASK_BLOCKED"));
      if (!obsolete && !resolved) return alert;
      return { ...alert, status: "suppressed", lastErrorCode: "STALE_INTENT", nextRetryAtMs: undefined };
    });
  }
  if (!retired.size) return patch;
  const allEnded = !board.tasks.some(isUnfinishedSwarmTask);
  for (const event of readSwarmJournal(state).events) {
    if ((event.taskId && retired.has(event.taskId)) || (event.toTaskId && retired.has(event.toTaskId))) retiredSeqs.add(event.seq);
  }
  for (const [key, cursor] of Object.entries(state.deliveryState ?? {})) {
    if (!cursor.firstUnreadRequestSeq && !cursor.unreadRequestSeqs?.length) continue;
    const unread = unreadRequests(cursor, allEnded ? Infinity : cursor.lastReadSeq, [], retiredSeqs);
    (patch.deliveryState ??= { ...state.deliveryState })[key] = { ...cursor, ...unread };
  }
  return patch;
}

/** Keeps an unsent exit reported across plugin reloads. */
export function confirmSwarmExit(state: SwarmRuntimePrivateState, patch: ParentAlertPatch, claimId: string) {
  const current = { ...state, ...patch };
  const alert = currentSwarmExit(current, claimId);
  if (alert && !swarmExitReported(current, alert)) rememberParentAlerts(state, patch, [exitMark(alert.digest, "confirmed")]);
}

/** A verified reopen ends this claim's exit for good, even if a stopped Commander never received it. */
export function retireSwarmExitAlerts(
  root: SwarmRuntimePrivateState & { board: SwarmBoard }, patch: ParentAlertPatch, claim: SwarmClaim, now: number,
) {
  const { claimId, taskId, taskAttempt } = claim;
  const state = { ...root, ...patch };
  const records = state.parentAlerts ?? [];
  const exits = records.filter(alert => residentExit(alert) && alert.claimId === claimId);
  if (!exits.length && !state.parentAlertDedupKeys?.length) return;
  const { compacted } = nextExit(state, claim, { taskId, taskAttempt, dispatchId: claimId }, claim.lastProgressAtMs ?? claim.claimedAtMs);
  const digests = new Set(exits.map(alert => alert.digest));
  if (compacted) digests.add(compacted);
  const reopened = [...digests].map(digest => exitMark(digest, "reopened"))
    .filter(key => !state.parentAlertDedupKeys?.includes(key));
  if (!reopened.length) return;
  rememberParentAlerts(root, patch, reopened);
  // Possible host receipts and overflow counts keep their own settlement path.
  // The marker makes those alerts stale there as well.
  const unsent = exits.filter(alert => pendingParentAlert(alert) && !needsParentReceipt(alert) &&
    !alert.overflowCount && !alert.frozenOverflowCount);
  if (!unsent.length) return;
  patch.parentAlerts = records.map((alert): SwarmParentAlertRecord => unsent.includes(alert)
    ? { ...alert, status: "suppressed", lastErrorCode: "STALE_INTENT", nextRetryAtMs: undefined, updatedAtMs: now } : alert);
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

function recordedSuppression(root: SwarmDoorbellRoot, lane: Lane, reason: string, throughSeq: number) {
  const events = readSwarmJournal(root).events;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind !== "peer_wake" || event.targetAgentId !== lane.agentId) continue;
    if (event.deliveryStatus === "queued" || event.deliveryStatus === "failed") return;
    if (event.deliveryStatus === "suppressed" && event.summary === reason &&
        (event.throughSeq ?? 0) >= throughSeq) return event.throughSeq;
  }
  // The journal can roll over while the recipient is still paused.
  const last = lane.lastSuppressed;
  if (last?.reason === reason && last.throughSeq >= throughSeq) return last.throughSeq;
}

// A compacted Root range is not a broadcast. Recover only positive addressing evidence.
function recoverRange(target: Target, events: readonly SwarmEvent[]): Intent[] {
  const { root, member, key } = target;
  const messages = new Map(root.board.messages.map(message => [message.messageId, message]));
  const intents: Intent[] = [];
  for (const event of projectVisibleSwarmEvents(root, member.agentId, events)) {
    if (isSwarmCancellation(event) && member.claimId && member.taskId === event.taskId && member.attempt === event.attempt &&
        event.actorAgentId && event.actorAgentId !== member.agentId &&
        (event.actorAgentId === root.board.rootCommanderId || event.actorAgentId === member.parentAgentId)) {
      intents.push({ deliveryKey: key, actorAgentId: event.actorAgentId, wakeReason: "dependency", peerWakeRequired: false,
        taskId: event.taskId, attempt: event.attempt, fromSeq: event.seq, throughSeq: event.seq });
      continue;
    }
    if (event.kind === "peer_wake" && event.deliveryStatus === "deferred" && event.targetAgentId === member.agentId &&
        event.wakeReason === "blocker" && (event.summary === "TASK_BLOCKED" || event.summary === "TASK_FAILED")) {
      const source = event.actorAgentId ?? root.members.find(m =>
        m.taskId === event.taskId && m.attempt === event.attempt)?.agentId;
      if (source) intents.push({ deliveryKey: key, actorAgentId: source, wakeReason: "blocker",
        taskId: event.taskId, attempt: event.attempt, fromSeq: event.seq, throughSeq: event.seq,
        escalation: event.summary, revision: event.revision });
      continue;
    }
    if (event.kind !== "message_posted") continue;
    const message = event.messageId && messages.get(event.messageId);
    if (!message || !message.toAgentIds.includes(member.agentId)) continue;
    intents.push({ deliveryKey: key, actorAgentId: message.authorAgentId, taskId: message.taskId ?? event.taskId,
      attempt: event.attempt, wakeReason: message.kind === "blocker" ? "blocker" : "mention",
      fromSeq: event.seq, throughSeq: event.seq });
  }
  return intents;
}

function authorization(
  root: SwarmDoorbellRoot, sender: SwarmRunMember, recipient: SwarmRunMember, reason: SwarmWakeReason,
  required = true, taskId?: string, attempt?: number,
) {
  if (sender.agentId === recipient.agentId && !(reason === "stall" && sender.roleKind === "commander")) return;
  const ticket = root.reservations.find(item => item.dispatchId === sender.dispatchId);
  const parent = sender.parentAgentId === recipient.agentId;
  if (root.board.status === "draining") {
    if (!parent && recipient.roleKind !== "commander") return;
    if (reason !== "completion" && reason !== "blocker" && !(reason === "mention" && recipient.roleKind === "commander")) return;
  }
  const resident = isSwarmResident(root, sender);
  const managed = ticket?.deliveryOwner === "doorbell" || (!ticket && (!!sender.claimId || resident));
  // The existing journal encodes pool handoffs as exempt dependency intents.
  // Only a verified parent may assign a resident. The Commander can also cancel a helper's seat.
  if (reason === "dependency" && required === false) {
    const commanderCancel = sender.roleKind === "commander" && recipient.claimId &&
      root.board.tasks.some(task => task.taskId === taskId && task.cancelRequested);
    if (!recipient.workerId || recipient.taskId !== taskId || recipient.attempt !== attempt ||
        (!commanderCancel && recipient.parentAgentId !== sender.agentId) || (sender.roleKind !== "commander" && sender.roleKind !== "lead") ||
        !root.workerPool?.workers.some(worker => worker.agentId === recipient.agentId && worker.workerId === recipient.workerId)) return;
    return { senderAgentId: sender.agentId, reason, peerWakeRequired: false };
  }
  if (recipient.workerId && !recipient.claimId) return;
  if (reason === "completion") {
    if (!managed || !parent) return;
    if (resident) {
      const task = root.board.tasks.find(item => item.taskId === taskId);
      if (!task || task.attempt !== attempt || !submittedSwarmTask(task, sender)) return;
      if (!required) return { senderAgentId: sender.agentId, reason, peerWakeRequired: false };
    }
  }
  const peerWakeRequired = required || !(managed && (parent || recipient.roleKind === "commander") && reason === "blocker");
  if (!peerWakeRequired || root.peerWakeEnabled) return { senderAgentId: sender.agentId, reason, peerWakeRequired };
}

function authorizeWake(
  target: Target, directory: ReadonlyMap<string, SwarmRunMember>,
  senderAgentId: string, reason: SwarmWakeReason, required: boolean | undefined, taskId?: string, attempt?: number,
) {
  const { root, member } = target;
  // A pool completion belongs to the settled submission, not the worker's
  // next seat. The same proof is available when replaying after retirement.
  if (reason === "completion" && required === false && member.roleKind === "commander") {
    const task = root.board.tasks.find(item => item.taskId === taskId);
    if (!task?.claimMode || task.parentTaskId || task.attempt !== attempt || task.status !== "done") return;
    const actor = currentSwarmSubmissions(task).find(entry => entry.agentId === senderAgentId &&
      task.settledClaimIds?.includes(entry.claimId));
    if (!actor) return;
    const senderKey = swarmDeliveryKey({ ...root.board, agentId: senderAgentId,
      dispatchId: actor.workerId, attempt: actor.workerEpoch });
    return { actor, senderKey, grant: { senderAgentId, reason, peerWakeRequired: false } };
  }
  const actor = directory.get(senderAgentId);
  if (!actor) return;
  const grant = authorization(root, actor, member, reason, required, taskId, attempt);
  if (grant) return { actor, senderKey: swarmMemberDeliveryKey(actor), grant };
}

function collect(target: Target, history: readonly Stamp[]) {
  const { root, member, key, cursor } = target;
  const journal = readSwarmJournal(root);
  const after = Math.max(cursor.lastNudgedSeq, cursor.retiredThroughSeq ?? 0,
    cursor.inFlightMessageId ? 0 : cursor.lastReadSeq);
  const last = cursor.inFlightThroughSeq ?? journal.seq;
  const canceling = cancelingClaim(root.board, key);
  const intents: Intent[] = [];
  for (const item of root.pendingNotifications ?? []) {
    if (item.throughSeq <= after || item.fromSeq > last) continue;
    if (item.needsResync) {
      intents.push(...recoverRange(target, journal.events.filter(e =>
        e.seq > after && e.seq >= item.fromSeq && e.seq <= Math.min(last, item.throughSeq))));
    } else if (item.deliveryKey === key) {
      // Clipping a range to the unread window must not turn it into a single cancellation intent.
      intents.push(canceling ? item : {
        ...item, fromSeq: Math.max(after + 1, item.fromSeq), throughSeq: Math.min(last, item.throughSeq),
      });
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
      revision: alert.revision, peerWakeRequired: alert.peerWakeRequired,
    });
  }
  const ordered = [...indexed.values(), ...intents.filter(item => !indexed.has(item.fromSeq))];
  ordered.sort((a, b) => a.fromSeq - b.fromSeq);
  const selected = new Map<number, SwarmEvent>();
  const alerts: SwarmEvent[] = [];
  let alertText: string | undefined;
  const authorizations: Authorizations = [];
  const directory = swarmRoutingDirectory(root);
  const senderKeys = new Set<string>();
  const senders = new Set<string>();
  const mentions = new Set<string>();
  const fingerprints = new Set<string>();
  const seen = new Set(history.filter(stamp => stamp.target === member.agentId).flatMap(stamp => stamp.fingerprints));
  let first: Intent | undefined;
  let actor: Batch["actor"] | undefined;
  let throughSeq = 0;
  let needsResync = false;
  let suppressed = "STALE_INTENT";
  const visible = projectVisibleSwarmEvents(root, member.agentId, journal.events.filter(event =>
    event.seq > after && event.seq <= last && event.kind !== "watchdog_flagged"));
  for (const item of ordered) {
    const { wakeReason, taskId, attempt } = item;
    if (staleIntent(root, item)) continue;
    // A private blocker never grants its parent access to the original message.
    const events: SwarmEvent[] = item.escalation ? [{
      seq: item.fromSeq, revision: item.revision ?? root.board.revision, atMs: root.board.updatedAtMs, kind: "peer_wake",
      summary: item.escalation, taskId, attempt, wakeReason, deliveryStatus: "deferred", targetAgentId: member.agentId,
    }] : visible.filter(event => event.seq >= item.fromSeq && event.seq <= item.throughSeq &&
      (event.kind !== "peer_wake" || (event.deliveryStatus === "deferred" && event.targetAgentId === member.agentId &&
        (wakeReason === "stall" || (wakeReason === "blocker" && event.summary === "TASK_FAILED")))));
    const source = item.actorAgentId ?? events[0]?.actorAgentId ??
      root.board.messages.find(message => message.messageId === events[0]?.messageId)?.authorAgentId;
    if (!source) continue;
    const authorized = authorizeWake(target, directory, source, wakeReason, item.peerWakeRequired, taskId, attempt);
    if (!authorized) {
      if (!directory.has(source)) continue;
      suppressed = "DELIVERY_OWNER";
      continue;
    }
    const { actor: sender, senderKey, grant } = authorized;
    const evicted = item.fromSeq <= journal.evictedThroughSeq;
    if (canceling && evicted && !events.length) {
      // Project the validated, addressed intent for this delivery only. A bare
      // resync range carries no claim identity and cannot recreate an evicted event.
      events.push({ kind: "task_updated", summary: TASK_CANCELLED, taskId, attempt, actorAgentId: source,
        seq: item.throughSeq, revision: root.board.revision, atMs: root.board.updatedAtMs });
    }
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
      const rendered = renderDoorbellWakeMessage(candidate);
      if (!rendered.inline) break;
      alerts.push(events[0]);
      alertText = rendered.text;
    }
    authorizations.push({ ...grant, seq: item.throughSeq, taskId, attempt });
    if (!first || (item.escalation && !first.escalation) || (first.wakeReason === "completion" && wakeReason !== "completion")) {
      first = item;
      actor = sender;
    }
    throughSeq = Math.max(throughSeq, item.throughSeq);
    senderKeys.add(senderKey);
    senders.add(sender.agentId);
    if (wakeReason === "mention") mentions.add(sender.agentId);
    fingerprints.add(fingerprint);
    needsResync ||= (evicted && !item.escalation) || !events.length;
    for (const event of events) selected.set(event.seq, event);
  }
  if (!first || !actor) return { suppressed, intents: ordered };
  const events = [...selected.values()].sort((left, right) => left.seq - right.seq);
  const fromSeq = Math.min(first.fromSeq, events[0]?.seq ?? first.fromSeq);
  const rendered = renderDoorbellWakeMessage({
    events, afterSeq: fromSeq - 1, needsResync, taskId: first.taskId, wakeReason: first.wakeReason, messages: root.board.messages,
  });
  // Ordinary updates can share a history pointer. Escalations need their own lines.
  const text = !rendered.inline && alertText ? alertText : rendered.text;
  const batch: Batch = { authorizations, actor, senders, senderKeys: [...senderKeys], mentions,
    fingerprints: [...fingerprints], fromSeq, throughSeq,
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

function staleGrant(target: Pick<Target, "root" | "cursor" | "key">, item: Authorizations[number]) {
  const { root, cursor, key } = target;
  if (item.reason === "dependency" && item.seq <= (cursor.retiredThroughSeq ?? 0)) return true;
  // An unresolved host receipt can retain the pre-cancel assignment after its intent was retired.
  if (item.reason === "dependency" && cursor.inFlightMessageId &&
      !cursor.inFlightMessageId.startsWith(cancellationMessagePrefix) && cancelingClaim(root.board, key)) return true;
  if (item.reason !== "blocker" && item.reason !== "stall") {
    return staleIntent(root, { ...item, deliveryKey: key, fromSeq: item.seq, throughSeq: item.seq,
      actorAgentId: item.senderAgentId, wakeReason: item.reason });
  }
  const alert = root.criticalAlerts?.find(alert => alert.eventSeq === item.seq && alert.deliveryKey === key);
  if (alert) return staleCriticalAlert(root.board, alert);
  const pending = root.pendingNotifications?.find(intent =>
    !intent.needsResync && intent.deliveryKey === key && intent.throughSeq === item.seq);
  if (pending && !pending.needsResync) return staleIntent(root, pending);
  const event = root.journal?.events.find(event => event.seq === item.seq);
  // A transition may have already removed the index while the frozen ID
  // was being probed. Never replay that payload after the blocker cleared.
  const summary = event?.kind === "peer_wake" ? event.summary : undefined;
  const escalation = summary === "TASK_BLOCKED" || summary === "TASK_FAILED" ? summary : undefined;
  if (!event && containsBlockedNotice(cursor.inFlightPayload?.text) && item.reason === "blocker") {
    return staleTaskWake(root.board, { ...item, escalation: "TASK_BLOCKED" }, item.reason);
  }
  return staleIntent(root, { ...item, deliveryKey: key, fromSeq: item.seq, throughSeq: item.seq,
    wakeReason: item.reason, escalation, revision: event?.revision });
}

function frozenBatch(target: Target): Batch | undefined {
  const { cursor, root } = target;
  const payload = cursor.inFlightPayload;
  if (!payload || hash(payload.text) !== cursor.inFlightPayloadHash) return;
  const directory = swarmRoutingDirectory(root);
  if (!payload.authorizations?.length) return;
  let actor: Batch["actor"] | undefined;
  const senders = new Set<string>();
  const senderKeys = new Set(payload.senderKeys);
  for (const item of payload.authorizations) {
    if ((item.peerWakeRequired && !root.peerWakeEnabled) || staleGrant(target, item)) return;
    const sender = authorizeWake(target, directory, item.senderAgentId, item.reason, item.peerWakeRequired, item.taskId, item.attempt);
    if (!sender || !senderKeys.has(sender.senderKey)) return;
    senders.add(item.senderAgentId);
    if (item.senderAgentId === payload.sourceAgentId && item.reason === payload.reason) actor = sender.actor;
  }
  if (!actor) return;
  return { ...payload, authorizations: payload.authorizations, actor, senders,
    mentions: new Set(payload.mentions), throughSeq: cursor.inFlightThroughSeq!,
    fingerprints: [] };
}

function cancellationBatch(target: Target, batch: Batch) {
  // Both collect and frozenBatch verified the grant against the journal or its eviction boundary.
  return batch.reason === "dependency" && batch.fromSeq === batch.throughSeq &&
    !!cancelingClaim(target.root.board, target.key);
}

function busyForWake(host: SwarmDoorbellAgentState, active: boolean, cancellation: boolean) {
  if (!cancellation) return active || isSwarmAgentBusy(host);
  // A stop request can queue behind the worker's current turn. Still respect
  // held queues, permission prompts and any work already waiting to start.
  if (host.status !== "running" && host.status !== "idle") return true;
  return isSwarmAgentBusy({ ...host, status: "idle", activeTurn: undefined, isBusy: false });
}

function rateDeadline(
  batch: Pick<Batch, "senders" | "mentions"> & { authorizations?: Authorizations },
  target: Target, history: Stamp[], now: number, cancellation = false,
) {
  const { cursor, member, root } = target;
  const completionOnly = member.roleKind === "commander" && !!batch.authorizations?.length &&
    batch.authorizations.every(item => item.reason === "completion");
  let interval: number = cancellation ? 0 : limits.minRecipientIntervalMs;
  if (completionOnly) interval = root.board.tasks.some(isUnfinishedSwarmTask) ? limits.commanderCompletionIntervalMs : 0;
  let deadline = cursor.lastWakeAtMs === null ? 0 : cursor.lastWakeAtMs + interval;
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
  return { deadline, circuit: false, completionOnly };
}

/** Consumes notification intents committed with the board. One lane per Root/recipient, never per sender. */
export class SwarmDoorbell {
  private readonly deps: SwarmDoorbellDependencies;
  private readonly now: () => number;
  private readonly lanes = new Map<string, Lane>();
  private readonly sending = new Set<string>();
  private readonly queued = new Map<string, QueuedMessage>();
  private readonly drainingProbes = new Map<string, Promise<void>>();
  private readonly unsentFrozen = new Set<string>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly turnFences = new Map<string, number>();
  private readonly stopping = new Map<string, { rootId: string; deliveryKey?: string; checking?: boolean }>();
  private readonly unscopedStops = new Map<string, { outcome: "canceled" | "failed"; turn: SwarmDoorbellTurn }>();
  private readonly history = new Map<string, Stamp[]>();
  private openSeq = 0;
  private disposed = false;

  constructor(deps: SwarmDoorbellDependencies) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private trackQueued(lane: Lane, messageId: string, throughSeq: number, tasks: QueuedTask[], source: SwarmParentAlertRecord | WakeDetails) {
    if (!this.deps.withdrawAgentMessage || !lane.key || this.queued.has(messageId)) return;
    if (this.queued.size >= MAX_QUEUED_MESSAGES) {
      const oldest = this.queued.values().next().value;
      if (oldest) this.forgetQueued(oldest);
    }
    this.queued.set(messageId, {
      rootId: lane.rootId, recipientId: lane.agentId, deliveryKey: lane.key, messageId,
      ...("kind" in source ? { carriesOverflow: carriesOverflow(source) } : { authorizations: source.authorizations }),
      tasks, throughSeq, enqueuedAtMs: this.now(), retries: 0, stale: this.disposed || lane.canceled,
    });
  }

  private batchTasks(target: Target, batch: WakeDetails) {
    const { board } = target.root;
    const { member } = target;
    const tasks = queuedTask(board, member.taskId, member.attempt, member.agentId);
    for (const item of batch.authorizations ?? []) {
      tasks.push(...queuedTask(board, item.taskId, item.attempt, item.senderAgentId));
    }
    if (!batch.authorizations?.length) tasks.push(...queuedTask(board, batch.taskId, batch.attempt, batch.actor?.agentId));
    return tasks;
  }

  private forgetQueued(message: QueuedMessage) {
    if (this.queued.get(message.messageId) !== message) return;
    if (message.retry !== undefined) (this.deps.clearTimeoutFn ?? clearTimeout)(message.retry);
    this.queued.delete(message.messageId);
  }

  private saveQueuedWake(cursor: SwarmDeliveryState, messageId: string | null) {
    const message = messageId && this.queued.get(messageId);
    if (!message) return;
    const { tasks, throughSeq, enqueuedAtMs } = message;
    const previous = cursor.queuedWithdrawals?.filter(item => item.messageId !== messageId) ?? [];
    cursor.queuedWithdrawals = [...previous, { messageId: message.messageId, tasks, throughSeq, enqueuedAtMs }]
      .slice(-MAX_SWARM_QUEUED_WITHDRAWALS);
  }

  private async clearReceipt(root: SwarmDoorbellRoot, message: QueuedMessage) {
    const { messageId, deliveryKey, recipientId, rootId } = message;
    const patch: SwarmDoorbellPatch = {};
    const alert = root.parentAlerts?.find(item => item.messageId === messageId && !pendingParentAlert(item) &&
      item.recipientId === recipientId && hasPendingParentReceipt(item));
    if (alert) {
      patch.parentAlerts = root.parentAlerts!.map(item => item === alert
        ? { ...item, queuedReceiptPending: false, queuedDeliveryKey: undefined } : item);
    }
    const cursor = root.deliveryState?.[deliveryKey];
    if (cursor?.queuedWithdrawals?.some(item => item.messageId === messageId)) {
      const remaining = cursor.queuedWithdrawals.filter(item => item.messageId !== messageId);
      patch.deliveryState = { ...root.deliveryState, [deliveryKey]: {
        ...cursor, queuedWithdrawals: remaining.length ? remaining : undefined,
      } };
    }
    if (alert?.status === "suppressed" && alert.overflowCount && root.board.status !== "completed") {
      await this.commitParentChanges(root, patch);
    } else if (patch.parentAlerts || patch.deliveryState) {
      await this.commit(rootId, patch, undefined, "withdrawal");
    }
  }

  private withdraw(message: QueuedMessage): Promise<void> {
    if (message.withdrawing) return message.withdrawing;
    message.stale = true;
    const work = async () => {
      try {
        if (!message.confirmed && this.now() - message.enqueuedAtMs < SWARM_SNAPSHOT_RETENTION_MS) {
          const result = await this.deps.withdrawAgentMessage!(message.recipientId, message.messageId);
          if (result === false || (result && typeof result === "object" && !result.withdrawn &&
              !/^(?:not_found|already_consumed|consumed|already_dispatching|dispatching)$/i.test(result.reason ?? ""))) {
            throw new Error("WITHDRAW_RETRY");
          }
        }
        // A failed snapshot write retries only the acknowledgement, never the host effect.
        message.confirmed = true;
        await this.deps.withRootLock(message.rootId, async () => {
          const root = await this.deps.readRootState(message.rootId, true);
          if (root) await this.clearReceipt(root, message);
        });
        this.forgetQueued(message);
        const lane = this.lanes.get(JSON.stringify([message.rootId, message.recipientId]));
        if (lane?.awaitingStart === message.messageId) {
          lane.awaitingStart = undefined;
          this.pending(lane, false);
        }
      } catch (error) {
        const delay = limits.retryBackoffMs[message.retries++];
        if (failureKind(error) === "permanent" || this.disposed || this.queued.get(message.messageId) !== message) {
          this.forgetQueued(message);
        } else if (delay !== undefined && message.retry === undefined) {
          const handle = (this.deps.setTimeoutFn ?? setTimeout)(() => {
            message.retry = undefined;
            void this.withdrawStaleQueuedMessages(message.rootId).catch(() => {});
          }, delay);
          message.retry = handle;
          if (typeof handle !== "number") handle.unref?.();
        }
      }
    };
    message.withdrawing = work().finally(() => { message.withdrawing = undefined; });
    return message.withdrawing;
  }

  /** Take a local snapshot under the Root lock. Host withdrawals may themselves trigger Root hooks. */
  async withdrawStaleQueuedMessages(rootId: string, matches?: (message: QueuedMessage) => boolean): Promise<void> {
    if (!this.deps.withdrawAgentMessage) return;
    const stale = await this.deps.withRootLock(rootId, async () => {
      let root = await this.deps.readRootState(rootId, true);
      const entries = new Map<string, QueuedMessage>();
      if (root) for (const message of persistedQueuedMessages(root)) entries.set(message.messageId, message);
      for (const message of this.queued.values()) {
        if (message.rootId !== rootId) continue;
        if (entries.get(message.messageId)?.stale) message.stale = true;
        entries.set(message.messageId, message);
      }
      const stale: QueuedMessage[] = [];
      for (const message of entries.values()) {
        const alert = root?.parentAlerts?.find(item => item.messageId === message.messageId);
        const pending = alert && pendingParentAlert(alert);
        // A frozen parent ID belongs to the receipt probe unless a close, read
        // or task/claim change invalidates it. Keep accepted parent notices queued.
        const probing = root?.board.status === "draining" && pending && hasPendingParentReceipt(alert);
        const directory = root;
        const peer = directory?.board.status === "draining" && !alert && message.recipientId !== rootId &&
          !message.tasks.some(task => task.sourceAgentId && memberFor(directory, task.sourceAgentId)?.parentAgentId === message.recipientId);
        const keepExit = alert && residentExit(alert) && alert.status === "settled";
        const retired = !probing && ((this.disposed && !keepExit) || message.stale || root?.board.status === "completed" || peer ||
          this.now() - message.enqueuedAtMs >= SWARM_SNAPSHOT_RETENTION_MS);
        if (!retired && !matches?.(message) && (!root || !staleQueuedMessage(root, message, alert))) continue;
        message.stale = true;
        this.queued.set(message.messageId, message);
        if (root && pending) {
          await this.saveParentAlert(root, alert, parentWithdrawal(root, alert, message.deliveryKey));
          root = await this.deps.readRootState(rootId, true);
        }
        if (!this.sending.has(message.messageId)) stale.push(message);
      }
      return stale;
    });
    await Promise.all(stale.filter(message => this.queued.get(message.messageId) === message).map(message => this.withdraw(message)));
  }

  onTaskSettled(rootId: string, taskId: string, attempt?: number, claimId?: string) {
    return this.withdrawStaleQueuedMessages(rootId, message => message.tasks.some(task => task.taskId === taskId &&
      (attempt === undefined || task.attempt === attempt) && (!claimId || task.claimId === claimId)));
  }

  onAgentEnded(rootId: string, agentId: string) {
    this.forgetAgent(rootId, agentId);
    return this.withdrawStaleQueuedMessages(rootId, message => agentId === rootId || message.recipientId === agentId ||
      message.tasks.some(task => task.terminal !== "done" && (task.sourceAgentId === agentId || task.ownerAgentId === agentId)));
  }

  onBoardRead(rootId: string, agentId: string, upToSeq: number, deliveryKey?: string, covered?: (event: SwarmEvent) => boolean) {
    return this.markAgentRead(rootId, agentId, upToSeq, deliveryKey, covered);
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
      if (turn.rootId === rootId && !turn.settlements && turn.recheckAt !== undefined) {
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
    turn.recheckAt = this.now() + (uncertain ? limits.minRecipientIntervalMs : limits.stallAfterMs);
    return this.deps.onBusyDeadline?.(scope.rootId);
  }

  beginTurnSettlement(agentId: string, turnId: string | null, openSeq: number) {
    const turn = this.active.get(agentId);
    if (!turn || turn.turnId !== turnId || turn.openSeq !== openSeq) return;
    turn.settlements++;
    return () => {
      turn.settlements--;
      if (!turn.settlements && this.active.get(agentId) === turn && turn.rootId) {
        void this.deps.onBusyDeadline?.(turn.rootId);
      }
    };
  }

  async recheckBusy(rootId: string, nowMs: number) {
    await this.withdrawStaleQueuedMessages(rootId);
    for (const [agentId, turn] of this.active) {
      if (turn.rootId !== rootId || !turn.openSeq || turn.settlements || (turn.recheckAt ?? Infinity) > nowMs) continue;
      // Missing refresh data cannot prove that an anonymous successor ended.
      const host = await this.inspect(agentId, turn.turnId ? "permanent" : "ambiguous");
      if (this.active.get(agentId) !== turn || turn.settlements) continue;
      // Queued work can follow a lost named turn. Only a running turn keeps its token alive.
      const terminal = host === "permanent" || (typeof host !== "string" && host.status === "error");
      if (!terminal && (typeof host === "string" || (turn.turnId
        ? host.status === "running" || host.activeTurn || host.isBusy
        : isSwarmAgentBusy(host)))) {
        if (!turn.turnId && typeof host !== "string" && host.status === "running") {
          this.deps.onRunningTurn?.(agentId, turn.openSeq);
        }
        turn.recheckAt = this.now() + limits.minRecipientIntervalMs;
        continue;
      }
      if (turn.isCurrent?.() === false) {
        this.active.delete(agentId);
        continue;
      }
      const isCurrent = () => this.isTurnFenceCurrent(agentId, turn.fence) && turn.isCurrent?.() !== false;
      if (!turn.turnId) {
        const pending = this.deps.onIdleTurn?.(agentId, turn.openSeq);
        await this.markTurnEnded(agentId, pending?.outcome ?? "completed", {
          ...turn, isCurrent, errorOutputCode: pending?.errorOutputCode,
        });
        continue;
      }
      // Keep both tokens available until publication. A real after can arrive
      // while waiting for the lane, the Root lock or the store's final CAS.
      const lost = () => isCurrent() && this.active.get(agentId) === turn && !turn.settlements;
      await this.markTurnEnded(agentId, "failed", { ...turn, lost: true, isCurrent: lost });
      if (lost()) {
        this.active.delete(agentId);
        this.deps.onIdleTurn?.(agentId, turn.openSeq);
      }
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

  private clear(lane: Lane, keepSuppression = false) {
    this.cancelTimer(lane);
    if (!keepSuppression) lane.lastSuppressed = undefined;
    lane.awaitingStart = undefined;
    lane.recheckAt = undefined;
    lane.busy = false;
    this.pending(lane, false);
  }

  private schedule(lane: Lane, at: number, waitingForCompletion = false) {
    if (this.disposed || lane.canceled || lane.timer?.at === at) return;
    this.cancelTimer(lane);
    const deliveryKey = lane.key;
    const handle = (this.deps.setTimeoutFn ?? setTimeout)(() => {
      if (lane.timer?.handle !== handle || this.disposed) return;
      lane.timer = undefined;
      // Timer failures leave the committed intent/freeze available for recovery on the next activity.
      void this.flush(lane.rootId, lane.agentId, { deliveryKey }).catch(() => {});
    }, Math.max(0, at - this.now()));
    lane.timer = { at, handle, waitingForCompletion };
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
      if (this.lanes.get(id) !== lane || lane.tail !== tail) return;
      lane.tail = undefined;
      if (!lane.timer && !lane.pending && !lane.lastSuppressed) this.lanes.delete(id);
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

  // Use the same lanes as live delivery, but keep the read-only directory local
  // to this flush. A retry must discover the sleeping commander again.
  async recoverWorkers(
    readRootState: () => SwarmDoorbellRoot | null, inspectAgentState: SwarmDoorbellDependencies["inspectAgentState"],
  ) {
    const pendingWorkers = () => {
      const root = readRootState();
      if (!root?.sleepingCommander || !root.swarmActive || root.board.status !== "active") return [];
      const keys = new Set(root.criticalAlerts?.map(item => item.deliveryKey));
      let resync = false;
      for (const item of root.pendingNotifications ?? []) {
        if (item.needsResync) resync = true;
        else keys.add(item.deliveryKey);
      }
      const targets: Target[] = [];
      for (const member of root.members) {
        const { agentId, workerId } = member;
        if (!workerId || agentId === root.board.rootCommanderId || member.status === "error" ||
            root.resumingOwners?.has(agentId) || this.isStopped(agentId)) continue;
        const key = swarmMemberDeliveryKey(member);
        if (!resync && !keys.has(key) && !root.deliveryState?.[key]?.inFlightMessageId) continue;
        const target = targetFor(root, agentId, key);
        if (!target || target.cursor.pausedReason) continue;
        // collect resolves compacted ranges, sequence cursors and peer-wake grants.
        if (target.cursor.inFlightMessageId || collect(target, []).batch) targets.push(target);
      }
      return targets;
    };
    const source = { readRootState, currentRootState: readRootState, inspectAgentState };
    const results = await Promise.allSettled(pendingWorkers().map(({ root, member, key }) =>
      this.serial(root.board.rootCommanderId, member.agentId, lane =>
        this.deliverNext(lane, { deliveryKey: key }, true, source))));
    return results.every(item => item.status === "fulfilled") && !pendingWorkers().length;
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

  // After a reload there may be no active token to keep senders out during refresh().
  beginStopCheck(agentId: string, rootId: string, deliveryKey: string) {
    if (this.stopping.has(agentId)) return;
    const barrier = { rootId, deliveryKey, checking: true };
    this.stopping.set(agentId, barrier);
    return () => {
      if (this.stopping.get(agentId) === barrier) this.stopping.delete(agentId);
    };
  }

  registerStop(agentId: string, outcome: "failed" | "canceled", turn: SwarmDoorbellTurn) {
    if (!turn.rootId && !this.active.has(agentId)) return;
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

  private isTurnFenceCurrent(agentId: string, fence: number) {
    return !this.disposed && this.turnFences.get(agentId) === fence;
  }

  markTurnStarted(agentId: string, turn: SwarmDoorbellTurn = {}): number {
    if (this.disposed) return 0;
    const openSeq = ++this.openSeq;
    this.turnFences.set(agentId, openSeq);
    const started: ActiveTurn = { ...turn, openSeq, fence: openSeq, settlements: 0 };
    if (this.stopping.get(agentId)?.checking) this.stopping.delete(agentId);
    if (this.unscopedStops.get(agentId)?.turn.isCurrent?.() === false) this.unscopedStops.delete(agentId);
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
    if (this.disposed || turn.isCurrent?.() === false) return;
    const active = this.active.get(agentId);
    const upgrade = turn.upgrade && !active && turn.turnId === null && turn.openSeq !== undefined &&
      this.isTurnFenceCurrent(agentId, turn.openSeq);
    if ((turn.openSeq !== undefined && turn.openSeq !== active?.openSeq && !upgrade) ||
        (active?.turnId && active.turnId !== turn.turnId) ||
        (active?.rootId && turn.rootId && active.rootId !== turn.rootId) ||
        (active?.deliveryKey && turn.deliveryKey && active.deliveryKey !== turn.deliveryKey)) return;
    if ((active?.claimId && turn.claimId && active.claimId !== turn.claimId) ||
        (active?.workerEpoch && turn.workerEpoch && active.workerEpoch !== turn.workerEpoch)) return;
    const claimId = turn.claimId ?? active?.claimId;
    const workerEpoch = turn.workerEpoch ?? active?.workerEpoch;
    if (!turn.lost) this.active.delete(agentId);
    const rootId = turn.rootId ?? active?.rootId;
    const roots = rootId ? new Set([rootId]) : new Set([...this.lanes.values()]
      .filter(lane => lane.agentId === agentId).map(lane => lane.rootId));
    const deliveryKey = turn.deliveryKey ?? active?.deliveryKey;
    if (!roots.size && outcome !== "completed") {
      if (active) this.unscopedStops.set(agentId, { outcome, turn: { ...turn, deliveryKey } });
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
          if (this.disposed || lane.canceled || turn.isCurrent?.() === false || this.stopping.get(agentId) !== barrier) return;
          if ((claimId && target?.member.claimId !== claimId) ||
              (workerEpoch && target?.member.workerEpoch !== workerEpoch)) return;
          if (!target) {
            this.registerStop(agentId, outcome, { ...turn, rootId: id, deliveryKey, openSeq: undefined });
            return;
          }
          const { root, cursor, key } = target;
          const task = root.board.tasks.find(item => item.taskId === target.member.taskId);
          if (root.board.status === "completed" || (task && (task.dropped || task.awaitingRedispatch ||
              task.status === "done" || task.status === "failed" || task.attempt !== target.member.attempt))) return;
          const pausedReason = outcome === "failed" ? "turn_failed" : "user_canceled";
          if (turn.turnId && cursor.lastOutcomeTurnId === turn.turnId) return;
          // A preserved cancellation can mask a failed turn. Only a live
          // turn.before or its fenced outcome upgrade identifies an anonymous turn.
          if (!turn.turnId && cursor.pausedReason && !active && !upgrade) return;
          // A delayed named callback can follow a newer failure on the same assignment.
          const turnKey = turn.turnId && hash(JSON.stringify(["turn", key, turn.turnId]));
          if (turnKey && root.parentAlertDedupKeys?.includes(turnKey)) return;
          const pausedAgentIds = new Set([...swarmRoutingDirectory(root).values()].filter(m =>
            root.deliveryState?.[swarmMemberDeliveryKey(m)]?.pausedReason).map(m => m.agentId));
          const result = computeSwarmWakeRoutes({ ...root, action: "turn.after", actorAgentId: agentId,
            turnId: turn.turnId, outcome: turn.errorOutputCode ? "completed" : outcome,
            rootPauseReason: root.deliveryState?.[swarmDeliveryKey(root.board)]?.pausedReason,
            errorOutputDetected: !!turn.errorOutputCode, pausedAgentIds });
          const route = result.ok && result.routes[0];
          // Preserve a prior cancellation independently of the failure alert. An
          // anonymous upgrade corrects the outcome of the same turn.
          const correctOwnOutcome = upgrade && turn.priorCancellation === false;
          const keepCanceled = cursor.pausedReason === "user_canceled" && !turn.startedByUser && !correctOwnOutcome;
          const next: SwarmDeliveryState = { ...cursor, ...resetRetry, pausedReason: keepCanceled ? "user_canceled" : pausedReason,
            lastOutcomeTurnId: SwarmEventIdSchema.safeParse(turn.turnId).data ?? null };
          const patch: SwarmDoorbellPatch = { deliveryState: { ...root.deliveryState, [key]: next },
            ...(turn.isCurrent && { shouldCommit: turn.isCurrent }) };
          const failureKey = route && !turn.lost && !turn.errorOutputCode && outcome === "failed" &&
            route.deduplicationKey && hash(route.deduplicationKey);
          // Reserve the attempt-wide key only for a subsequent TASK_FAILED.
          // Every distinct failed turn has its own deferred event and receipt.
          const consumed = failureKey && root.failureKeys?.includes(failureKey);
          if (!route) {
            await this.commit(id, patch);
            return;
          }
          const seq = readSwarmJournal(root).seq + 1;
          const { taskId, attempt, targetAgentId, wakeReason } = route;
          const recipient = memberFor(root, targetAgentId);
          const ticket = root.reservations.find(item => item.dispatchId === target.member.dispatchId) ??
            swarmClaimTicket(root, root.board.claims?.find(item => item.claimId === target.member.claimId));
          if (!recipient || !ticket) {
            await this.commit(id, patch);
            return;
          }
          const kind = turn.errorOutputCode ? "turn_error_output" : turn.lost ? "turn_lost" :
            outcome === "canceled" ? "turn_canceled" : "turn_failed";
          const alert = stageSwarmParentAlert(root, patch, {
            kind, ticket, recipientId: targetAgentId, peerWakeRequired: route.peerWakeRequired,
            progressEpoch: seq, throughSeq: seq, userCanceled: next.pausedReason === "user_canceled",
            lastErrorCode: turn.startFailed ? "TURN_START_FAILED" : turn.errorOutputCode?.toUpperCase(),
          }, this.now());
          if (turnKey) rememberParentAlerts(root, patch, [turnKey]);
          if (!alert) {
            await this.commit(id, patch);
            return;
          }
          if (failureKey && !consumed) patch.failureKeys = [...root.failureKeys ?? [], failureKey];
          await this.commit(id, patch, peerWake(recipient, { actor: target.member, reason: wakeReason,
            taskId, attempt, fromSeq: seq, throughSeq: seq, count: 1 }, "deferred", kind.toUpperCase()));
          return alert.recipientId;
        });
      }).catch(error => {
        // Cancellation or a replacement turn retires this write's authority.
        if (this.disposed || this.stopping.get(agentId) !== barrier || turn.isCurrent?.() === false) return;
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
    covered?: (event: SwarmEvent) => boolean, taskId?: string, action?: "read" | "events"): Promise<void> {
    if (this.disposed || !Number.isSafeInteger(upToSeq) || upToSeq < 0) return;
    const readAlerts = new Set<string>();
    await this.deps.withRootLock(rootId, async () => {
      const target = targetFor(await this.deps.readRootState(rootId), agentId, deliveryKey);
      if (!target || this.disposed) return;
      const { cursor, root, key } = target;
      const journal = readSwarmJournal(root);
      let lastReadSeq = Math.min(upToSeq, journal.seq);
      const readSeqs = new Set<number>();
      const completed = new Set<number>();
      let cancellationSeq = 0;
      if (covered) {
        const visible = projectVisibleSwarmEvents(root, agentId, journal.events);
        const readFailures = new Map<number, string>();
        // An event page can acknowledge a delivered request even when an
        // earlier gap still prevents advancing the contiguous cursor.
        for (const event of visible) {
          if (event.seq > lastReadSeq || !covered(event)) continue;
          readSeqs.add(event.seq);
          if (event.kind === "status_changed" && event.toStatus === "done") completed.add(event.seq);
          if (isSwarmCancellation(event) && target.member.claimId && event.taskId === target.member.taskId &&
              event.attempt === target.member.attempt) cancellationSeq = event.seq;
          if (action !== "read" && event.kind === "peer_wake" && event.targetAgentId === rootId && event.summary) {
            readFailures.set(event.seq, event.summary);
          }
        }
        // An evicted prefix is covered only when the retained window is read
        // from its first visible event. A tail page alone cannot bridge it.
        if (cursor.lastReadSeq < journal.evictedThroughSeq &&
            (lastReadSeq <= journal.evictedThroughSeq || (visible.length &&
              !readSeqs.has(visible[0].seq)))) lastReadSeq = cursor.lastReadSeq;
        // An evicted escalation is not included on a retained page.
        const hidden = root.criticalAlerts?.find(alert => alert.deliveryKey === key &&
          alert.eventSeq > cursor.lastReadSeq && alert.eventSeq <= journal.evictedThroughSeq);
        if (hidden) lastReadSeq = Math.min(lastReadSeq, hidden.eventSeq - 1);
        const gap = visible.find(event =>
          event.seq > cursor.lastReadSeq && event.seq <= lastReadSeq && !readSeqs.has(event.seq));
        if (gap) lastReadSeq = gap.seq - 1;
        // Board projections never include turn or dispatch failures. Only their
        // actual events can acknowledge them, even across a gap or journal eviction.
        for (const alert of root.parentAlerts ?? []) {
          if (alert.recipientId !== agentId || (!pendingParentAlert(alert) && !hasPendingParentReceipt(alert))) continue;
          if (agentId === rootId && (alert.kind.startsWith("turn_") || alert.kind === "dispatch_failed")) {
            const seq = alert.throughSeq ?? parentThroughSeq(root, alert);
            if (readFailures.get(seq) !== alert.kind.toUpperCase()) {
              lastReadSeq = Math.min(lastReadSeq, seq - 1);
              readSeqs.delete(seq);
            } else {
              readAlerts.add(alert.messageId);
            }
          } else if (isPoolDispatchFailure(root.board, alert.kind) && alert.queuedDeliveryKey === key &&
              alert.throughSeq !== undefined && readSeqs.has(alert.throughSeq)) readAlerts.add(alert.messageId);
        }
      }
      lastReadSeq = Math.max(lastReadSeq, cursor.lastReadSeq);
      const unread = unreadRequests(cursor, lastReadSeq, [], readSeqs);
      // Only the cancellation can still wake this claim. Retire its slice of a
      // shared resync range even when an older gap pins the read cursor.
      const retiredThroughSeq = cancellationSeq > lastReadSeq
        ? Math.max(cursor.retiredThroughSeq ?? 0, cancellationSeq) : cursor.retiredThroughSeq;
      // An event page can include an individual completion across an earlier
      // gap. Acknowledge only the returned tasks without advancing the gap.
      const remaining = cursor.inFlightMessageId ? undefined : prune(root, key, Math.max(lastReadSeq, cancellationSeq), "read", this.unsentFrozen,
        taskId || (agentId === rootId && action === "read") ? readSeqs : completed);
      const existing = remaining?.parentAlerts ?? root.parentAlerts;
      const parentAlerts = readAlerts.size ? existing?.map(alert => {
        if (!readAlerts.has(alert.messageId) || !pendingParentAlert(alert) || needsParentReceipt(alert, this.unsentFrozen) ||
            alert.overflowCount || alert.frozenOverflowCount) return alert;
        return { ...alert, status: "settled" as const, nextRetryAtMs: undefined,
          frozenRecipientId: undefined, frozenSourceAgentId: undefined };
      }) : undefined;
      const settled = parentAlerts?.some((alert, index) => alert !== existing![index]);
      // Use the full read's snapshot sequence across cursor gaps. New work may have committed since that snapshot.
      const pauseReview = agentId === rootId && !isSwarmStallPauseConfirmed(root.stallState) &&
        isAllSwarmTasksTerminal(root.board) &&
        ((action === "read" && !taskId && readCurrentReview(root, upToSeq, readSeqs)) ||
          (action === "events" && readCurrentReview(root, lastReadSeq, readSeqs)));
      if (!pauseReview && !settled && lastReadSeq === cursor.lastReadSeq && retiredThroughSeq === cursor.retiredThroughSeq &&
          unread.firstUnreadRequestSeq === cursor.firstUnreadRequestSeq &&
          unread.unreadRequestSeqs?.length === cursor.unreadRequestSeqs?.length &&
          (!remaining || (remaining.pendingNotifications.length === (root.pendingNotifications?.length ?? 0) &&
            remaining.criticalAlerts?.length === root.criticalAlerts?.length))) return;
      await this.commitParentChanges(root, {
        deliveryState: { ...root.deliveryState, [key]: { ...cursor, lastReadSeq, retiredThroughSeq, ...unread } },
        ...(pauseReview && { stallState: pauseSwarmReview(root.board, root.stallState, this.now()) }),
        ...remaining, ...(settled && { parentAlerts }),
      });
    });
    await this.withdrawStaleQueuedMessages(rootId, message => !message.carriesOverflow && readAlerts.has(message.messageId));
  }

  private async receiptIds(agentId: string) {
    try {
      if (this.deps.listReceiptIds) return await this.deps.listReceiptIds(agentId);
      const host = await this.deps.inspectAgentState(agentId);
      if (!host || (host.id !== undefined && host.id !== agentId) || !Array.isArray(host.queue?.items)) return;
      return new Set(host.queue.items.map(item => item.id));
    } catch {
      return undefined;
    }
  }

  settleDraining(rootId: string) {
    const existing = this.drainingProbes.get(rootId);
    if (existing) return existing;
    const probe = this.probeDraining(rootId).finally(() => this.drainingProbes.delete(rootId));
    this.drainingProbes.set(rootId, probe);
    return probe;
  }

  // Check deadlines before querying the host and again under the lock.
  private async probeDraining(rootId: string) {
    await this.withdrawStaleQueuedMessages(rootId);
    const snapshot = await this.deps.readRootState(rootId);
    if (!snapshot || snapshot.board.status !== "draining" || this.disposed) return;
    const { board } = snapshot;
    const now = this.now();
    // Unsent alerts stay in the delivery lane. Only the host can settle a send
    // that might already have reached its recipient.
    const due = (alert: SwarmParentAlertRecord) => needsDrainingProbe(alert, this.unsentFrozen) &&
      (alert.nextRetryAtMs ?? 0) <= now;
    const parents = snapshot.parentAlerts?.filter(due) ?? [];
    const dueIds = new Set(parents.map(alert => alert.messageId));
    const receipts = new Map<string, ReadonlySet<string> | undefined>();
    for (const alert of parents) {
      const recipient = alert.frozenRecipientId ?? alert.recipientId;
      if (alert.status === "queued" || !needsParentReceipt(alert, this.unsentFrozen) || receipts.has(recipient)) continue;
      receipts.set(recipient, await this.receiptIds(recipient));
      if (this.disposed) return;
    }
    if (parents.length) {
      await this.deps.withRootLock(rootId, async () => {
        const root = await this.deps.readRootState(rootId);
        if (this.disposed || root?.board.status !== "draining" || root.board.runId !== board.runId ||
            root.board.generation !== board.generation) return;
        const explicitEvents: SwarmEventDraft[] = [];
        const patch: SwarmDoorbellPatch = { context: { explicitEvents } };
        let changed = false;
        patch.parentAlerts = root.parentAlerts?.map(alert => {
          if (!dueIds.has(alert.messageId) || !due(alert)) return alert;
          const ids = receipts.get(alert.frozenRecipientId ?? alert.recipientId);
          const accepted = alert.status === "queued" || !!ids?.has(alert.messageId);
          if (!accepted && this.sending.has(alert.messageId)) return alert;
          const now = this.now();
          const attempted = needsParentReceipt(alert, this.unsentFrozen);
          changed = true;
          if (!accepted && attempted && ids === undefined) return { ...alert, ...parentProbeRetry(alert, now) };
          const updated = { ...alert, ...drainingParentReceipt(accepted, attempted),
            ...releaseOverflow(alert, accepted), updatedAtMs: now };
          retireIndexedAlert(root, patch, alert);
          explicitEvents.push(parentAlertEvent(updated));
          return updated;
        });
        if (changed) {
          await this.commitParentChanges(root, patch);
        }
      });
    }
    const initial = new Set(snapshot.dispatchJobs?.map(job => job.initialMessageId));
    for (const [key, cursor] of Object.entries(snapshot.deliveryState ?? {})) {
      const id = cursor.inFlightMessageId;
      if (!id || initial.has(id) || (cursor.nextRetryAtMs ?? 0) > now) continue;
      const parts = JSON.parse(key);
      const offset = parts.length === 4 ? 1 : 0;
      const agentId = parts[offset + 2];
      if (parts[offset] !== board.runId || parts[offset + 1] !== board.generation ||
          (offset && agentId !== rootId)) continue;
      if (!receipts.has(agentId)) receipts.set(agentId, await this.receiptIds(agentId));
      const ids = receipts.get(agentId);
      const accepted = ids?.has(id);
      await this.deps.withRootLock(rootId, async () => {
        const root = await this.deps.readRootState(rootId);
        if (!root || root.board.runId !== board.runId || root.board.generation !== board.generation ||
            (!accepted && this.sending.has(id))) return;
        const current = root.deliveryState?.[key];
        if (root.board.status !== "draining" || current?.inFlightMessageId !== id) return;
        if ((current.nextRetryAtMs ?? 0) > now) return;
        await this.commitDrainingReceipt(root, key, agentId, id, cursor.inFlightThroughSeq!,
          cursor.inFlightPayloadHash!, accepted ? undefined : "ambiguous", !ids);
      });
    }
  }

  private async commitDrainingReceipt(
    root: SwarmDoorbellRoot, key: string, agentId: string, id: string, throughSeq: number,
    payloadHash: string, failure?: Failure, probeUnavailable = false,
  ) {
    const cursor = root.deliveryState?.[key];
    if (this.disposed || root.board.status !== "draining" || cursor?.inFlightMessageId !== id ||
        cursor.inFlightThroughSeq !== throughSeq || cursor.inFlightPayloadHash !== payloadHash) return;
    const retry = probeUnavailable && drainingProbeRetry(cursor.receiptProbes, this.now());
    if (retry) {
      await this.commit(root.board.rootCommanderId, {
        deliveryState: { ...root.deliveryState, [key]: { ...cursor, ...retry } },
      }, undefined, true);
      void this.deps.onBusyDeadline?.(root.board.rootCommanderId);
      return;
    }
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
    await this.commitParentChanges(root, { ...prune(root, key, throughSeq, batch.authorizations),
      ...clearDeferral(root, key),
      deliveryState: { ...root.deliveryState, [key]: next } },
      peerWake(member ?? { agentId }, batch, failure ? "failed" : "queued", summary));
  }

  private stopLanes(rootId: string, matches?: (key?: string) => boolean) {
    for (const [id, lane] of this.lanes) {
      if (lane.rootId !== rootId || (matches && !matches(lane.key))) continue;
      lane.canceled = true;
      this.clear(lane);
      this.lanes.delete(id);
    }
  }

  suspendRoot(rootId: string) {
    // Timers depend on the live directory. The queue and its durable receipts
    // belong to the run and are reconciled when the commander returns.
    this.stopLanes(rootId);
    for (const message of this.queued.values()) {
      if (message.rootId === rootId && !message.stale) this.forgetQueued(message);
    }
  }

  cancelRoot(rootId: string, runId?: string, generation?: number) {
    const matches = (key?: string) => {
      if (!runId || !key) return true;
      const parts = JSON.parse(key);
      const offset = parts.length === 4 ? 1 : 0;
      return parts[offset] === runId && parts[offset + 1] === generation;
    };
    this.stopLanes(rootId, matches);
    for (const [id, turn] of this.active) {
      if (turn.rootId === rootId && matches(turn.deliveryKey)) this.active.delete(id);
    }
    for (const [id, stop] of this.stopping) {
      if (stop.rootId === rootId && matches(stop.deliveryKey)) this.stopping.delete(id);
    }
    for (const [id, { turn }] of this.unscopedStops) {
      if (turn.rootId === rootId && matches(turn.deliveryKey)) this.unscopedStops.delete(id);
    }
    for (const message of this.queued.values()) {
      if (message.rootId === rootId && matches(message.deliveryKey)) message.stale = true;
    }
    // Store lifecycle notifications may call cancelRoot synchronously under the publishing lock.
    if (this.queued.size) setImmediate(() => void this.withdrawStaleQueuedMessages(rootId).catch(() => {}));
    for (const key of this.history.keys()) {
      const [, owner, run, gen] = JSON.parse(key);
      if (owner === rootId && (!runId || (run === runId && gen === generation))) this.history.delete(key);
    }
  }

  forgetAgent(rootId: string, agentId: string) {
    const id = JSON.stringify([rootId, agentId]);
    const lane = this.lanes.get(id);
    if (lane) {
      this.clear(lane);
      if (!lane.tail) this.lanes.delete(id);
    }
    const active = this.active.get(agentId);
    if (!active?.rootId || active.rootId === rootId) {
      this.active.delete(agentId);
      this.turnFences.delete(agentId);
    }
    this.unscopedStops.delete(agentId);
    this.stopping.delete(agentId);
  }

  dispose() {
    this.disposed = true;
    for (const lane of this.lanes.values()) this.clear(lane);
    this.lanes.clear();
    this.active.clear();
    this.unsentFrozen.clear();
    this.turnFences.clear();
    this.stopping.clear();
    this.unscopedStops.clear();
    this.history.clear();
    const roots = new Set([...this.queued.values()].map(item => item.rootId));
    return Promise.allSettled([...roots].map(rootId => this.withdrawStaleQueuedMessages(rootId))).then(() => {});
  }

  private async commit(id: string, patch: SwarmDoorbellPatch, event?: SwarmEventDraft, receipt: boolean | "withdrawal" = false) {
    if (event) patch.context = { explicitEvents: [...patch.context?.explicitEvents ?? [], event] };
    const result = await this.deps.commitRootPatch(id, patch, receipt);
    if (result && !result.ok) throw new Error("DOORBELL_COMMIT_FAILED");
    if (event) {
      // A downstream observer must not invalidate a durable acceptance.
      try { this.deps.appendPeerWakeEvent?.(id, event); } catch { /* Already in the journal. */ }
    }
  }

  private async inspect(agentId: string, missing: "permanent" | "ambiguous" = "permanent", source: DeliverySource = this.deps) {
    try {
      const host = await source.inspectAgentState(agentId);
      if (!host) return missing;
      if (host.id !== undefined && host.id !== agentId) return "ambiguous";
      if (host.archived || host.archivedAt || host.background ||
          (closed.has(host.status) && !host.sleepingCommander)) return "permanent";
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

  private async deferCapacity(lane: Lane, target: Target) {
    this.pending(lane, false);
    const { root, key: deliveryKey, member } = target;
    const now = this.now();
    const prior = root.capacityDeferrals?.find(item => item.deliveryKey === deliveryKey);
    const firstDeferredAtMs = prior?.firstDeferredAtMs ?? now;
    const reason = root.capacityReason?.(member.agentId) ?? "unknown";
    const entry: SwarmCapacityDeferral = {
      ...prior, deliveryKey, firstDeferredAtMs, reason, lastCheckedAtMs: now, nextRetryAtMs: now + limits.minRecipientIntervalMs,
    };
    this.schedule(lane, entry.nextRetryAtMs);
    const remaining = (root.capacityDeferrals ?? []).filter(item => item !== prior);
    if (remaining.length >= MAX_SWARM_CAPACITY_DEFERRALS) return;
    const patch: SwarmDoorbellPatch = { capacityDeferrals: [...remaining, entry] };
    let recipient: string | undefined;
    const ticket = root.reservations.find(item => item.dispatchId === member.dispatchId);
    if (!entry.escalated && ticket && now - firstDeferredAtMs >= limits.stallAfterMs &&
        (ticket.deliveryOwner === "doorbell" || root.peerWakeEnabled)) {
      const alert = stageSwarmParentAlert(root, patch, {
        ticket, kind: "capacity_starved", progressEpoch: firstDeferredAtMs, lastErrorCode: reason.toUpperCase(),
        peerWakeRequired: ticket.deliveryOwner === "native",
      }, now);
      if (alert || patch.parentAlertOverflows) entry.escalated = true;
      recipient = alert?.recipientId;
    }
    await this.commit(lane.rootId, patch);
    if (recipient) lane.redirect = recipient;
  }

  private async deferUnsent(lane: Lane, target: Target, flight: Flight, stale = false) {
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
    await this.commit(lane.rootId, {
      ...(stale && prune(root, key, cursor.lastReadSeq)), deliveryState: { ...root.deliveryState, [key]: next }, wakeAttempts,
    }, stale ? peerWake(target.member, flight.batch, "suppressed", "STALE_INTENT")
      : peerWake(target.member, flight.batch, "deferred", "BUSY"));
  }

  private async deliver(lane: Lane, options: SwarmDoorbellRingOptions, flush: boolean) {
    try {
      await this.deliverNext(lane, options, flush);
    } finally {
      await this.withdrawStaleQueuedMessages(lane.rootId);
      if (lane.redirect && !this.disposed && !lane.canceled) {
        const recipient = lane.redirect;
        lane.redirect = undefined;
        void this.ring(lane.rootId, recipient).catch(() => {});
      }
    }
  }

  private async deliverNext(lane: Lane, options: SwarmDoorbellRingOptions, flush: boolean, source: DeliverySource = this.deps) {
    const { rootId, agentId } = lane;
    const changed = options.deliveryKey && lane.key && options.deliveryKey !== lane.key;
    // A new alert, mention or final result can lift a completion-only deadline.
    if (!changed && !flush && !options.turnEnded && lane.timer && lane.timer.at > this.now() &&
        !lane.timer.waitingForCompletion && !(agentId === rootId && lane.awaitingStart)) return;
    if (agentId !== rootId) await source.refreshCapacity?.(rootId);
    const snapshot = source.currentRootState ? source.currentRootState(rootId)
      : await this.deps.withRootLock(rootId, async () => source.readRootState(rootId));
    // Reopening re-enters the plugin. Do it outside the Root lock, before
    // inspecting the live queue and rechecking the delivery gates.
    if (snapshot?.swarmActive && snapshot.board.status === "active" && targetFor(snapshot, agentId, options.deliveryKey)?.member.workerId) {
      await source.restoreWorkerBoard?.(rootId, agentId);
    }
    const alerts = snapshot?.sleepingCommander ? undefined :
      snapshot?.parentAlerts?.filter(item => item.recipientId === agentId && pendingParentAlert(item));
    const missing = alerts?.length && !targetFor(snapshot, agentId);
    const host = missing ? "permanent" : await this.inspect(agentId, "permanent", source);
    // A missing Lead may still have accepted a send before it closed. Unsent
    // freezes do not require a queue lookup on the retired recipient.
    const receipts = typeof host !== "string" ? new Set(host.queue.items.map(item => item.id))
      : host === "permanent" && alerts?.some(item => needsParentReceipt(item, this.unsentFrozen))
        ? await this.receiptIds(agentId) : undefined;
    if (this.disposed || lane.canceled) return;
    const flight = await this.deps.withRootLock(rootId, async () => {
      let root = await source.readRootState(rootId);
      // A fresh list can retire the prior receipt before preparing another send on this lane.
      const previous = lane.awaitingStart && this.queued.get(lane.awaitingStart);
      if (root && previous && receipts && !receipts.has(previous.messageId)) {
        await this.clearReceipt(root, previous);
        this.forgetQueued(previous);
        this.clear(lane);
        root = await source.readRootState(rootId);
      }
      const target = targetFor(root, agentId, options.deliveryKey);
      const pending = root?.sleepingCommander ? undefined : root?.parentAlerts?.filter(item =>
        item.recipientId === agentId && pendingParentAlert(item) && !(residentExit(item) && root?.resumingOwners?.has(item.sourceAgentId)));
      const alert = pending?.find(item => item.status === "queued" || receipts?.has(item.messageId)) ??
        pending?.find(item => root && !peerGateClosed(root, item)) ?? pending?.[0];
      if (root?.board.status === "draining" && (target?.cursor.inFlightMessageId ||
          (alert && needsDrainingProbe(alert, this.unsentFrozen)))) return;
      if (!this.disposed && !lane.canceled && root?.swarmActive && root.board.status !== "completed" && alert) {
        const live = target ?? targetFor(root, agentId);
        const task = root.board.tasks.find(item => item.taskId === live?.member.taskId);
        if (agentId === rootId && live && host !== "permanent" &&
            (isSwarmTurnPaused(live.cursor.pausedReason) || this.isStopped(agentId))) {
          this.clear(lane);
          return;
        }
        if (!live || host === "permanent" || this.isStopped(agentId) || live.cursor.pausedReason ||
            live.member.status === "error" || task?.status === "done" || task?.status === "failed") {
          return this.redirectParentAlerts(lane, root, receipts, agentId === rootId && host === "permanent");
        }
      }
      if (changed && !target) return;
      if (this.disposed || lane.canceled || !target || !target.root.swarmActive || target.root.board.status === "completed" ||
          (target.root.board.status === "draining" && !["commander", "lead"].includes(target.member.roleKind))) {
        this.clear(lane);
        return;
      }
      this.cancelTimer(lane);
      if (lane.key && lane.key !== target.key) this.clear(lane);
      lane.key = target.key;
      lane.recheckAt = undefined;
      if (alert && !target.cursor.inFlightMessageId) {
        const index = indexedParentAlert(target.root, alert);
        // Keep the normal batched path while the original route is live. Released
        // senders and redirected recipients rely on the durable parent outbox.
        if (!index || index.deliveryKey !== target.key || alert.frozenRecipientId || alert.overflowCount ||
            (!target.root.peerWakeEnabled && (alert.peerWakeRequired || index.peerWakeRequired !== false ||
              alert.deliveryOwner === "native")) ||
            !memberFor(target.root, alert.sourceAgentId)) {
          return this.prepareParentAlert(lane, target, alert, host, flush || !!options.turnEnded);
        }
      }
      return this.prepare(lane, target, host, flush || !!options.turnEnded);
    });
    if (!flight || this.disposed || lane.canceled) return;
    if ("digest" in flight) return this.sendParentAlert(lane, flight);
    let failure: Failure | undefined;
    let probeUnavailable = false;
    // The disk write can outlast a host transition. Inspect outside the lock,
    // then check local gates synchronously, immediately before invoking send.
    const fresh = await this.inspect(agentId, "permanent", source);
    if (this.disposed || lane.canceled) return;
    const latest = source.currentRootState ? source.currentRootState(rootId)
      : await this.deps.withRootLock(rootId, async () => source.readRootState(rootId));
    if (this.disposed || lane.canceled) return;
    const current = targetFor(latest, agentId, flight.key);
    const revoked = !current || !current.root.swarmActive ||
      current.root.board.status === "completed" || current.cursor.inFlightMessageId !== flight.messageId ||
      !frozenBatch(current) || current.cursor.lastReadSeq >= flight.batch.throughSeq;
    const accepted = typeof fresh !== "string" && fresh.queue.items.some(item => item.id === flight.messageId);
    const full = !accepted && !revoked && latest?.canAdmitWake?.(agentId) === false;
    const cancellation = !!current && cancellationBatch(current, flight.batch);
    const intercepted = !accepted && (revoked || full || typeof fresh === "string" ||
      busyForWake(fresh, this.active.has(agentId), cancellation) ||
      ((agentId === rootId || cancellation) && isSwarmTurnPaused(current?.cursor.pausedReason)) ||
      (latest?.sleepingCommander && !!current?.cursor.pausedReason) ||
      this.isStopped(agentId) || latest?.canWakeAgent?.(agentId) === false);
    const scopes = current && this.deps.withdrawAgentMessage && this.batchTasks(current, flight.batch);
    // A close hook can run inside send. It can mark the ID stale, but withdrawal waits for settlement.
    if (!intercepted) this.trackQueued(lane, flight.messageId, flight.batch.throughSeq, scopes ?? [], flight.batch);
    if (!intercepted && !accepted) {
      this.sending.add(flight.messageId);
      try {
        await this.deps.sendAgentMessage(agentId, flight.batch.text, {
          sourceAgentId: flight.batch.actor.agentId, sourceAgentServerId: current!.root.board.serverId,
          activeTurnBehavior: "queue", messageId: flight.messageId,
        });
      } catch (error) {
        failure = failureKind(error);
        if (failure === "ambiguous") {
          const observed = await this.inspect(agentId, "permanent", source);
          if (observed === "permanent") failure = "permanent";
          else if (typeof observed === "string") probeUnavailable = true;
          else if (observed.queue.items.some(i => i.id === flight.messageId)) failure = undefined;
        }
      }
    }
    const rejected = failure && this.queued.get(flight.messageId);
    if (rejected) this.forgetQueued(rejected);
    await this.deps.withRootLock(rootId, async () => {
      const root = await source.readRootState(rootId);
      if (root?.board.status === "draining" && failure &&
          (failure !== "retryable" || snapshot?.board.status !== "draining")) {
        return this.commitDrainingReceipt(root, flight.key, agentId, flight.messageId,
          flight.batch.throughSeq, flight.payloadHash, failure, probeUnavailable);
      }
      const target = targetFor(root, agentId, flight.key);
      const cursor = target?.cursor;
      if (!target || !cursor || cursor.inFlightMessageId !== flight.messageId ||
          cursor.inFlightThroughSeq !== flight.batch.throughSeq || cursor.inFlightPayloadHash !== flight.payloadHash) {
        this.clear(lane);
        return;
      }
      if (intercepted || accepted) {
        const stale = !accepted && !flight.prior.inFlightMessageId && flight.batch.authorizations.some(item => staleGrant(target, item));
        await this.deferUnsent(lane, target, flight, stale);
        if (stale) {
          this.clear(lane);
          this.schedule(lane, this.now() + limits.mergeWindowMs);
          return;
        }
        if (!accepted) {
          if (lane.canceled || this.isStopped(agentId)) return;
          if (full) {
            const updated = targetFor(await source.readRootState(rootId), agentId, flight.key);
            if (updated) await this.deferCapacity(lane, updated);
            return;
          }
          return this.deferBusy(lane);
        }
        const updated = targetFor(await source.readRootState(rootId), agentId, flight.key);
        if (updated) await this.settle(lane, updated, flight.batch, undefined, flight.messageId);
        return;
      }
      await this.settle(lane, target, flight.batch, failure);
    }).finally(() => this.sending.delete(flight.messageId));
  }

  async recoverParentOverflows(rootId: string) {
    return this.deps.withRootLock(rootId, async () => {
      const root = await this.deps.readRootState(rootId);
      if (this.disposed || !root?.swarmActive) return;
      const patch: ParentAlertPatch = {};
      const recipients = refillParentAlerts(root, patch, this.now());
      if (recipients.size) await this.commit(rootId, { ...patch, parentAlertOverflowAdded: 0 });
      return recipients;
    });
  }

  private async commitParentChanges(
    root: SwarmDoorbellRoot, patch: SwarmDoorbellPatch, event?: SwarmEventDraft, retiredRecipient?: string,
  ) {
    if (this.deps.withdrawAgentMessage && patch.parentAlerts) {
      patch.parentAlerts = patch.parentAlerts.map((alert, index) => {
        if (alert.status !== "settled" || !alert.frozenRecipientId ||
            root.parentAlerts?.[index]?.status === "settled") return alert;
        const message = this.queued.get(alert.messageId);
        // Dispatch failures have no deferred event. The host call may have
        // overlapped a board write, so anchor the receipt at this commit.
        const throughSeq = alert.kind === "dispatch_failed" && alert.recipientId === root.board.rootCommanderId &&
          event?.summary === "DISPATCH_FAILED" ? readSwarmJournal(root).seq + 1
          : message?.throughSeq ?? alert.throughSeq ?? parentThroughSeq(root, alert);
        return {
          ...alert, queuedReceiptPending: true,
          queuedDeliveryKey: message?.deliveryKey ?? alert.queuedDeliveryKey,
          throughSeq,
        };
      });
    }
    const recipients = refillParentAlerts(root, patch, this.now(), retiredRecipient);
    // Settlements move existing counts between alert IDs, recipients and rows.
    if (patch.parentAlerts) patch.parentAlertOverflowAdded ??= 0;
    const pending = patch.parentAlerts && new Set(patch.parentAlerts.filter(pendingParentAlert).map(alert => alert.messageId));
    const retired = pending && root.parentAlerts?.filter(alert => !pending.has(alert.messageId));
    await this.commit(root.board.rootCommanderId, patch, event,
      root.board.status === "completed" ? "withdrawal" : root.board.status === "draining");
    for (const alert of retired ?? []) this.unsentFrozen.delete(alert.messageId);
    // A refill may address the current lane. Queue it behind this commit without awaiting the lane under its lock.
    for (const id of recipients) void this.ring(root.board.rootCommanderId, id).catch(() => {});
  }

  private async saveParentAlert(
    root: SwarmDoorbellRoot, alert: SwarmParentAlertRecord, changes: Partial<SwarmParentAlertRecord>,
    patch: SwarmDoorbellPatch = {},
  ) {
    const updated = { ...alert, ...changes, updatedAtMs: this.now() };
    const event = pendingParentAlert(updated) ? undefined : parentAlertEvent(updated);
    if (event) {
      if (root.board.status !== "completed") Object.assign(updated, releaseOverflow(updated, updated.status === "settled"));
      retireIndexedAlert(root, patch, alert);
      const member = memberFor(root, alert.recipientId);
      if (member) Object.assign(patch, clearDeferral(root, swarmMemberDeliveryKey(member)));
    }
    patch.parentAlerts = root.parentAlerts!.map(item => item === alert ? updated : item);
    if (event) await this.commitParentChanges(root, patch, event);
    else await this.commit(root.board.rootCommanderId, patch, undefined, root.board.status === "draining");
    return updated;
  }

  private async redirectParentAlerts(
    lane: Lane, root: SwarmDoorbellRoot, receipts?: ReadonlySet<string>, rootClosed = false,
  ) {
    this.clear(lane);
    const now = this.now();
    const explicitEvents: SwarmEventDraft[] = [];
    const retired = new Set<number>();
    let redirect = false;
    let nextProbe = Infinity;
    const parentAlerts = root.parentAlerts!.map((alert): SwarmParentAlertRecord => {
      if (alert.recipientId !== lane.agentId || !pendingParentAlert(alert)) return alert;
      const accepted = alert.status === "queued" || receipts?.has(alert.messageId);
      const withdraw = this.deps.withdrawAgentMessage && (accepted || hasPendingParentReceipt(alert)) &&
        (rootClosed || staleParentReceipt(root, alert));
      if (!withdraw && !accepted && needsParentReceipt(alert, this.unsentFrozen) && !receipts) {
        const retry = alert.lastErrorCode === "RECEIPT_UNAVAILABLE" && (alert.nextRetryAtMs ?? 0) > now
          ? alert : { ...alert, ...parentProbeRetry(alert, now) };
        nextProbe = Math.min(nextProbe, retry.nextRetryAtMs!);
        return retry;
      }
      if (!withdraw && !accepted && peerGateClosed(root, alert)) return alert;
      const index = indexedParentAlert(root, alert);
      if (index) retired.add(index.eventSeq);
      if (withdraw) {
        const updated = {
          ...alert, ...parentWithdrawal(root, alert, lane.key), ...releaseOverflow(alert, false), updatedAtMs: now,
        };
        explicitEvents.push(parentAlertEvent(updated));
        return updated;
      }
      if (accepted || lane.agentId === lane.rootId || (!isOverflowSummary(alert) && !currentParentAlert(root, alert))) {
        const updated: SwarmParentAlertRecord = { ...alert, ...releaseOverflow(alert, !!accepted), updatedAtMs: now, nextRetryAtMs: undefined,
          status: accepted ? "settled" : "suppressed", ...(!accepted && { lastErrorCode: "UNREACHABLE" }) };
        explicitEvents.push(parentAlertEvent(updated));
        return updated;
      }
      redirect = true;
      return {
        ...alert, recipientId: lane.rootId, escalatedToRoot: true, status: "pending", updatedAtMs: now,
        ...releaseOverflow(alert, false), frozenText: redirectedText(alert),
        messageId: "swarm-parent-" + hash(JSON.stringify([alert.digest, lane.rootId])),
        frozenRecipientId: undefined, frozenSourceAgentId: undefined, sendAttempted: undefined,
        queuedDeliveryKey: undefined, throughSeq: undefined,
        retryCount: 0, receiptProbes: undefined, nextRetryAtMs: undefined,
        ...(alert.sourceAgentId === lane.rootId && { selfSourceAllowed: true }),
      };
    });
    if (Number.isFinite(nextProbe)) this.schedule(lane, nextProbe);
    if (parentAlerts.every((item, i) => item === root.parentAlerts![i])) return;
    await this.commitParentChanges(root, {
      parentAlerts, context: { explicitEvents },
      ...(retired.size && {
        criticalAlerts: root.criticalAlerts?.filter(item => !retired.has(item.eventSeq)),
        pendingNotifications: root.pendingNotifications?.filter(item => item.needsResync || !retired.has(item.fromSeq)),
      }),
      ...(lane.key && clearDeferral(root, lane.key)),
    }, undefined, lane.agentId);
    if (redirect) lane.redirect = lane.rootId;
  }

  private async finishParentAlert(
    lane: Lane, root: SwarmDoorbellRoot, alert: SwarmParentAlertRecord, failure?: Failure, cleared: SwarmDoorbellPatch = {},
  ) {
    const now = this.now();
    if (!failure) {
      const target = targetFor(root, lane.agentId, lane.key);
      // A parent receipt consumes the same interval as an ordinary wake but
      // acknowledges no board events on behalf of the recipient.
      const patch = target ? {
        deliveryState: { ...root.deliveryState, [target.key]: { ...target.cursor, lastWakeAtMs: now } },
      } : {};
      await this.saveParentAlert(root, alert, { status: "settled", nextRetryAtMs: undefined }, patch);
      if (lane.canceled || this.disposed) return;
      lane.awaitingStart = alert.messageId;
      this.pending(lane, true);
      this.schedule(lane, now + limits.minRecipientIntervalMs);
      return;
    }
    const backoff = limits.retryBackoffMs[alert.retryCount];
    const lastErrorCode = failure === "ambiguous" ? "DELIVERY_UNKNOWN" : "NOT_ENQUEUED";
    if (failure === "permanent" || backoff === undefined || (alert.receiptProbes ?? 0) >= 3) {
      this.clear(lane);
      await this.saveParentAlert(root, alert, {
        status: "suppressed", lastErrorCode: failure === "permanent" ? "UNREACHABLE" : lastErrorCode,
      });
      this.schedule(lane, now + limits.mergeWindowMs);
      return;
    }
    const nextRetryAtMs = now + backoff;
    const uncertain = failure === "ambiguous" && !!alert.frozenRecipientId;
    await this.saveParentAlert(root, alert, {
      status: uncertain ? "outcome_unknown" : "deferred", lastErrorCode,
      retryCount: alert.retryCount + 1, nextRetryAtMs,
      ...(uncertain && { receiptProbes: (alert.receiptProbes ?? 0) + 1 }),
    }, cleared);
    this.pending(lane, uncertain);
    this.schedule(lane, nextRetryAtMs);
  }

  private async prepareParentAlert(
    lane: Lane, target: Target, alert: SwarmParentAlertRecord, host: SwarmDoorbellAgentState | Failure, flush: boolean,
  ): Promise<SwarmParentAlertRecord | undefined> {
    const { root } = target;
    const { agentId } = lane;
    const now = this.now();
    const accepted = alert.frozenRecipientId === agentId && (alert.status === "queued" ||
      (typeof host !== "string" && host.queue.items.some(item => item.id === alert.messageId)));
    const read = !alert.overflowCount && !alert.frozenOverflowCount &&
      target.cursor.lastReadSeq >= (alert.throughSeq ?? parentThroughSeq(root, alert));
    if (this.deps.withdrawAgentMessage && (accepted || hasPendingParentReceipt(alert)) &&
        (read || staleParentReceipt(root, alert))) {
      await this.saveParentAlert(root, alert, parentWithdrawal(root, alert, target.key));
      this.clear(lane);
      return;
    }
    if (accepted) {
      this.trackQueued(lane, alert.messageId, parentThroughSeq(root, alert),
        isOverflowSummary(alert) ? [] : queuedTask(root.board, alert.taskId, alert.attempt, alert.sourceAgentId), alert);
      await this.finishParentAlert(lane, root, alert);
      return;
    }
    const admitted = root.canAdmitWake?.(agentId) !== false;
    const cleared = admitted ? clearDeferral(root, target.key) : {};
    if (peerGateClosed(root, alert)) {
      if (cleared.capacityDeferrals) await this.commit(lane.rootId, cleared);
      this.clear(lane);
      return;
    }
    if (!currentParentAlert(root, alert) || read) {
      await this.saveParentAlert(root, alert, { status: "suppressed", lastErrorCode: "STALE_INTENT" });
      this.clear(lane);
      this.schedule(lane, now + limits.mergeWindowMs);
      return;
    }
    if (alert.nextRetryAtMs && alert.nextRetryAtMs > now && alert.lastErrorCode !== "BUSY") {
      if (cleared.capacityDeferrals) await this.commit(lane.rootId, cleared);
      this.schedule(lane, alert.nextRetryAtMs);
      return;
    }
    if (typeof host === "string") {
      if (needsParentReceipt(alert, this.unsentFrozen)) {
        const retry = parentProbeRetry(alert, now);
        await this.saveParentAlert(root, alert, retry, cleared);
        this.schedule(lane, retry.nextRetryAtMs);
        return;
      }
      await this.finishParentAlert(lane, root, alert, "retryable", cleared);
      return;
    }
    if (this.active.has(agentId) || isSwarmAgentBusy(host) || root.canWakeAgent?.(agentId) === false) {
      if (cleared.capacityDeferrals) await this.commit(lane.rootId, cleared);
      this.deferBusy(lane);
      return;
    }
    if (!admitted) {
      await this.deferCapacity(lane, target);
      return;
    }
    this.pending(lane, true);
    const history = this.stamps(root);
    const senders = new Set([alert.sourceAgentId]);
    const { deadline } = rateDeadline({ senders, mentions: new Set() }, target, history, now);
    if (deadline > now || (!flush && alert.status === "pending")) {
      if (cleared.capacityDeferrals) await this.commit(lane.rootId, cleared);
      this.schedule(lane, deadline > now ? deadline : now + limits.mergeWindowMs);
      return;
    }
    const wakeAttempts = history.map(({ at, target, senders, mentions, progress }) =>
      ({ at, target, senders: [...senders], mentions: [...mentions], progress }));
    wakeAttempts.push({ at: now, target: agentId, senders: [...senders], mentions: [], progress: alert.progressEpoch });
    const frozen = await this.saveParentAlert(root, alert, {
      status: "frozen", frozenRecipientId: agentId, frozenSourceAgentId: alert.sourceAgentId, nextRetryAtMs: undefined,
      ...(this.deps.withdrawAgentMessage && { queuedDeliveryKey: target.key, throughSeq: parentThroughSeq(root, alert) }),
      frozenText: parentAlertText(alert),
      ...(!alert.frozenRecipientId && { frozenOverflowCount: alert.overflowCount, overflowCount: undefined }),
    }, { wakeAttempts, ...cleared });
    if (!alert.frozenRecipientId && !alert.sendAttempted) this.unsentFrozen.add(frozen.messageId);
    return frozen;
  }

  private parentSendState(
    lane: Lane, root: SwarmDoorbellRoot | null, flight: SwarmParentAlertRecord, fresh: SwarmDoorbellAgentState | Failure,
  ) {
    const { agentId } = lane;
    if (this.disposed || lane.canceled || !root || root.board.status === "completed") return;
    const current = root.parentAlerts?.find(item => item.digest === flight.digest);
    if (current?.status !== "frozen" || current.messageId !== flight.messageId || current.frozenText !== flight.frozenText ||
        current.frozenRecipientId !== agentId || current.frozenSourceAgentId !== flight.sourceAgentId) return;
    const target = targetFor(root, agentId, lane.key);
    const accepted = typeof fresh !== "string" && fresh.queue.items.some(item => item.id === flight.messageId);
    const pausedRoot = agentId === lane.rootId && isSwarmTurnPaused(target?.cursor.pausedReason);
    const revoked = !root.swarmActive || !target || !currentParentAlert(root, current) || (!!target.cursor.pausedReason && !pausedRoot) ||
      (!current.frozenOverflowCount && target.cursor.lastReadSeq >= parentThroughSeq(root, current));
    const gated = peerGateClosed(root, current);
    const busy = pausedRoot || typeof fresh === "string" || isSwarmAgentBusy(fresh) || this.active.has(agentId) ||
      this.isStopped(agentId) || root.canWakeAgent?.(agentId) === false || root.canAdmitWake?.(agentId) === false;
    return { current, target, accepted, revoked, gated, busy, root };
  }

  private async sendParentAlert(lane: Lane, flight: SwarmParentAlertRecord) {
    const { agentId, rootId } = lane;
    const fresh = await this.inspect(agentId);
    const prepared = await this.deps.withRootLock(rootId, async () => {
      const state = this.parentSendState(lane, await this.deps.readRootState(rootId), flight, fresh);
      if (!state) return;
      if (!state.accepted && !state.revoked && !state.gated && !state.busy && !state.current.sendAttempted) {
        await this.saveParentAlert(state.root, state.current, { sendAttempted: true });
        return this.deps.readRootState(rootId);
      }
      return state.root;
    });
    if (!prepared) return;
    // The marker write can race a new turn, a settings change or a retired binding.
    // Recheck local gates synchronously before invoking the host.
    const state = this.parentSendState(lane, this.deps.currentRootState ? this.deps.currentRootState(rootId) : prepared, flight, fresh);
    if (!state) return;
    const { root, current, target, accepted, revoked, gated, busy } = state;
    const startedInDrain = root.board.status === "draining";
    let failure: Failure | undefined;
    let receipts: ReadonlySet<string> | undefined;
    const throughSeq = parentThroughSeq(root, current);
    const tasks = isOverflowSummary(current) ? [] : queuedTask(root.board, current.taskId, current.attempt, current.sourceAgentId);
    const sent = !accepted && !revoked && !gated && !busy && !!current.sendAttempted;
    if (accepted || sent) this.trackQueued(lane, flight.messageId, throughSeq, tasks, current);
    if (sent) {
      this.unsentFrozen.delete(flight.messageId);
      this.sending.add(flight.messageId);
      try {
        await this.deps.sendAgentMessage(agentId, flight.frozenText!, {
          sourceAgentId: flight.sourceAgentId, sourceAgentServerId: root.board.serverId,
          activeTurnBehavior: "queue", messageId: flight.messageId,
        });
      } catch (error) {
        failure = failureKind(error);
        receipts = await this.receiptIds(agentId);
        if (receipts?.has(flight.messageId) && (failure !== "permanent" || agentId === rootId)) failure = undefined;
      }
    }
    const rejected = failure && this.queued.get(flight.messageId);
    if (rejected) this.forgetQueued(rejected);
    const redirect = agentId !== rootId && !accepted && (failure === "permanent" ||
      (!sent && (!target || fresh === "permanent" || target.cursor.pausedReason || this.isStopped(agentId))));
    if (redirect && !sent && root.parentAlerts?.some(item => item.recipientId === agentId &&
        pendingParentAlert(item) && needsParentReceipt(item, this.unsentFrozen))) {
      receipts = await this.receiptIds(agentId);
    }
    await this.deps.withRootLock(rootId, async () => {
      const latest = await this.deps.readRootState(rootId);
      const alert = latest?.parentAlerts?.find(item => item.digest === flight.digest);
      if (!latest || latest.board.status === "completed" || this.disposed || alert?.status !== "frozen" ||
          alert.messageId !== flight.messageId || alert.frozenRecipientId !== agentId ||
          alert.frozenSourceAgentId !== flight.sourceAgentId || alert.frozenText !== flight.frozenText) return;
      if (this.deps.withdrawAgentMessage && (sent || accepted) && staleParentReceipt(latest, alert)) {
        await this.saveParentAlert(latest, alert, parentWithdrawal(latest, alert, lane.key));
        this.clear(lane);
        return;
      }
      if (sent && failure && !receipts) {
        const retry = parentProbeRetry(alert, this.now());
        await this.saveParentAlert(latest, alert, { status: "outcome_unknown", ...retry });
        if (latest.board.status === "draining") void this.deps.onBusyDeadline?.(rootId);
        else this.schedule(lane, retry.nextRetryAtMs);
        return;
      }
      if (latest.board.status === "draining" && sent && failure && (!startedInDrain || failure === "ambiguous")) {
        await this.saveParentAlert(latest, alert, drainingParentReceipt(!!receipts?.has(alert.messageId), true));
        return;
      }
      if (redirect) {
        await this.redirectParentAlerts(lane, latest, receipts);
        return;
      }
      if (!accepted && !sent) {
        const wakeAttempts = [...latest.wakeAttempts ?? []];
        const index = wakeAttempts.findLastIndex(item => item.at === flight.updatedAtMs && item.target === agentId);
        if (index >= 0) wakeAttempts.splice(index, 1);
        await this.saveParentAlert(latest, alert, {
          status: revoked && !gated ? "suppressed" : "deferred", lastErrorCode: revoked && !gated ? "STALE_INTENT" : "BUSY",
        }, { wakeAttempts });
        if (revoked || gated) this.clear(lane);
        else this.deferBusy(lane);
        return;
      }
      await this.finishParentAlert(lane, latest, alert, failure);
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
      this.trackQueued(lane, cursor.inFlightMessageId, throughSeq, this.batchTasks(target, details), details);
      await this.settle(lane, target, { ...details, throughSeq });
      return;
    }
    if (cursor.inFlightThroughSeq !== null && cursor.lastReadSeq >= cursor.inFlightThroughSeq) {
      // The target has already read the entire uncertain delivery. Retire it without claiming acceptance.
      const next = { ...cursor, ...clearFlight, ...resetRetry };
      if (next.pausedReason === "circuit_breaker") next.pausedReason = null;
      const patch = { deliveryState: { ...root.deliveryState, [key]: next },
        ...prune(root, key, cursor.lastReadSeq, "read", this.unsentFrozen) };
      await this.commitParentChanges(root, patch);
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
        const stale = cursor.inFlightPayload?.authorizations?.some(item => staleGrant(target, item));
        const next = { ...cursor, ...clearFlight, ...resetRetry, retiredThroughSeq: throughSeq };
        const remaining = prune(root, key, throughSeq);
        const details = frozenReceipt(cursor) ?? {
          fromSeq: intents[0]?.fromSeq ?? throughSeq, throughSeq, count: intents.length,
          reason: intents[0]?.wakeReason ?? "mention",
        };
        await this.commit(rootId, { deliveryState: { ...root.deliveryState, [key]: next }, ...remaining },
          peerWake(member, details, stale ? "suppressed" : "failed", stale ? "STALE_INTENT" : "DELIVERY_UNKNOWN"));
        if (remaining.pendingNotifications.length || remaining.criticalAlerts?.length) this.schedule(lane, now + limits.mergeWindowMs);
        return;
      }
      if (!intents.length) {
        const remaining = prune(root, key, Math.max(cursor.lastReadSeq, cursor.lastNudgedSeq));
        const retired = clearDeferral(root, key);
        if (retired.capacityDeferrals || remaining.pendingNotifications.length !== (root.pendingNotifications?.length ?? 0) ||
            remaining.criticalAlerts?.length !== root.criticalAlerts?.length) {
          await this.commit(rootId, { ...remaining, ...retired });
        }
        return;
      }
      const first = intents[0];
      const throughSeq = Math.max(...intents.map(i => i.throughSeq));
      const remaining = prune(root, key, throughSeq);
      const retained = remaining.pendingNotifications.some(item => item.needsResync && item.fromSeq <= throughSeq);
      const stale = new Set(intents.filter(item => staleIntent(root, item)).map(item => item.throughSeq));
      const next = { ...cursor, ...unreadRequests(cursor, cursor.lastReadSeq, [], stale),
        ...(retained && { retiredThroughSeq: throughSeq }) };
      await this.commit(rootId, { ...remaining,
        ...((retained || stale.size) && { deliveryState: { ...root.deliveryState, [key]: next } }),
      }, peerWake(member, {
        fromSeq: first.fromSeq, throughSeq, count: intents.length, reason: first.wakeReason,
        taskId: first.taskId, attempt: first.attempt,
      }, "suppressed", suppressed ?? "STALE_INTENT"));
      return;
    }
    const admitted = root.canAdmitWake?.(agentId) !== false;
    const cleared = admitted ? clearDeferral(root, key) : {};
    const emit = (status: SwarmDeliveryStatus, summary: string, patch: SwarmDoorbellPatch = {}) =>
      this.commit(rootId, { ...cleared, ...patch }, peerWake(member, batch, status, summary));
    const suppressOnce = async (reason: string, patch?: SwarmDoorbellPatch) => {
      const recorded = recordedSuppression(root, lane, reason, batch.throughSeq);
      if (recorded === undefined) await emit("suppressed", reason, patch);
      else if (cleared.capacityDeferrals) await this.commit(rootId, cleared);
      lane.lastSuppressed = { reason, throughSeq: recorded ?? batch.throughSeq };
    };
    const paused = cursor.pausedReason;
    const task = root.board.tasks.find(item => item.taskId === member.taskId);
    if (paused === "closed" || task?.status === "failed" || task?.status === "done") {
      this.clear(lane);
      const { throughSeq } = batch;
      // A frozen batch survives pruning for late receipt checks above.
      if ((cursor.retiredThroughSeq ?? 0) >= throughSeq) {
        if (cleared.capacityDeferrals) await this.commit(rootId, cleared);
        return;
      }
      const remaining = prune(root, key, throughSeq);
      const retained = cursor.inFlightMessageId ||
        remaining.pendingNotifications.some(item => item.needsResync && item.fromSeq <= throughSeq);
      await emit("suppressed", paused ?? "INACTIVE", {
        ...remaining,
        ...(retained && { deliveryState: { ...root.deliveryState, [key]: { ...cursor, retiredThroughSeq: throughSeq } } }),
      });
      return;
    }
    if (this.isStopped(agentId) || (paused && paused !== "circuit_breaker") || member.status === "error") {
      this.clear(lane, true);
      await suppressOnce(paused ?? "INACTIVE");
      return;
    }
    if (cursor.nextRetryAtMs !== null && now < cursor.nextRetryAtMs) {
      if (cleared.capacityDeferrals) await this.commit(rootId, cleared);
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
    if (!admitted) {
      await this.deferCapacity(lane, target);
      return;
    }
    const cancellation = cancellationBatch(target, batch);
    if (busyForWake(host, this.active.has(agentId), cancellation) || root.canWakeAgent?.(agentId) === false) {
      if (this.active.has(agentId)) this.pending(lane, true);
      else this.deferBusy(lane);
      if (!lane.busy || cleared.capacityDeferrals) {
        lane.busy = true;
        await emit("deferred", "BUSY", { deliveryState: { ...root.deliveryState, [key]: cursor } });
      }
      return;
    }
    lane.busy = false;
    const { deadline, circuit, completionOnly } = rateDeadline(batch, target, history, now, cancellation);
    if (deadline > now) {
      this.schedule(lane, deadline, completionOnly);
      if (circuit) {
        const next = { ...cursor, pausedReason: "circuit_breaker" as const, nextRetryAtMs: deadline };
        await emit("suppressed", "CIRCUIT_BREAKER", { deliveryState: { ...root.deliveryState, [key]: next } });
      } else {
        await suppressOnce("RATE_LIMIT", { deliveryState: { ...root.deliveryState, [key]: cursor } });
      }
      return;
    }
    lane.lastSuppressed = undefined;
    this.pending(lane, true);
    if (!flush && !cancellation && !cursor.inFlightMessageId && !cursor.retryCount) {
      if (cleared.capacityDeferrals) await this.commit(rootId, cleared);
      this.schedule(lane, now + limits.mergeWindowMs);
      return;
    }
    const payloadHash = hash(batch.text);
    const prefix = cancellation ? cancellationMessagePrefix : "swarm-";
    const messageId = prefix + hash(JSON.stringify([root.board.serverId, key, batch.actor.agentId,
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
      senderKeys: batch.senderKeys,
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
      trimmed = pruneSwarmRuntimePrivateState({ ...swarmPrivateFields(root), ...cleared, deliveryState, wakeAttempts });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      // Irreducible in-flight evidence is never discarded to admit a new send.
      if (cleared.capacityDeferrals) await this.commit(rootId, cleared);
      this.deferBusy(lane);
      return;
    }
    await this.commit(rootId, { deliveryState: trimmed.deliveryState, wakeAttempts, ...cleared,
      ...(root.pendingNotifications && { pendingNotifications: trimmed.pendingNotifications ?? [] }) });
    history.push(stamp);
    return { key, messageId, payloadHash, batch, at: now, prior: cursor };
  }

  private async settle(lane: Lane, target: Target, batch: WakeDetails, failure?: Failure,
    messageId = target.cursor.inFlightMessageId) {
    const { root, cursor, key, member } = target;
    const { agentId } = lane;
    const now = this.now();
    const next = { ...cursor };
    let remaining: SwarmDoorbellPatch = {};
    if (!failure) {
      Object.assign(next, clearFlight, resetRetry);
      if (next.pausedReason === "circuit_breaker") next.pausedReason = null;
      next.lastNudgedSeq = Math.max(next.lastNudgedSeq, batch.throughSeq);
      next.lastWakeAtMs = now;
      this.saveQueuedWake(next, messageId);
      // A terminal transition can commit while the host is accepting a send.
      const current = batch.authorizations?.filter(item => !staleTaskWake(root.board, item, item.reason));
      Object.assign(next, unreadRequests(cursor, cursor.lastReadSeq, current));
      remaining = prune(root, key, batch.throughSeq, batch.authorizations);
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
    const retired = !failure || failure === "permanent";
    const cleared = retired || root.canAdmitWake?.(agentId) !== false ? clearDeferral(root, key) : {};
    await this.commitParentChanges(root, { ...remaining, ...cleared, deliveryState: { ...root.deliveryState, [key]: next } },
      peerWake(member, batch, failure ? "failed" : "queued", code));
    lane.lastSuppressed = undefined;
    if (this.disposed || this.active.has(agentId) || this.isStopped(agentId) ||
        (next.pausedReason && next.pausedReason !== "circuit_breaker")) return this.clear(lane);
    if (failure) {
      this.pending(lane, failure === "ambiguous");
      if (next.nextRetryAtMs !== null) this.schedule(lane, next.nextRetryAtMs);
      return;
    }
    this.pending(lane, true);
    const until = now + limits.minRecipientIntervalMs;
    lane.awaitingStart = messageId ?? undefined;
    this.schedule(lane, until);
  }
}
