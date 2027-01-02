import { isDeepStrictEqual, toUSVString } from "node:util";
import { z } from "zod";
import {
  currentSwarmSubmissions, MAX_SWARM_MESSAGE_CHARS, MAX_SWARM_MESSAGES, MAX_SWARM_SNAPSHOT_BYTES,
  SwarmBoardSnapshotSchema, SwarmTaskSchema, type SwarmBoardSnapshot, type SwarmTask,
} from "../shared/swarm-board.ts";
import { resolveSwarmReservationDeadline, SwarmReservationSchema } from "../shared/swarm-capacity.ts";
import { MAX_SWARM_EVENT_BYTES, MAX_SWARM_EVENTS, SwarmEventSchema, SwarmJournalSchema } from "../shared/swarm-events.ts";
import { isSafeSwarmPublicText } from "../shared/swarm-plan.ts";
import {
  isSwarmParentAlertUnsettled, isUnsettledAssignment, SWARM_V0211_PRIVATE_ARRAYS,
  SwarmDeliveryStateSchema, SwarmParentAlertRecordSchema, swarmRuntimePrivateFields, SwarmRuntimePrivateStateSchema,
  swarmV021PrivateFields, swarmV022PrivateFields,
  type SwarmParentAlertRecord, type SwarmRuntimePrivateState,
  V020_MAX_SWARM_PLAN_BATCH, V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES, V020_MAX_SWARM_WAKE_ATTEMPTS,
} from "../shared/swarm-runtime-state.ts";
import { matchesSwarmRunScope } from "../shared/swarm-scope.ts";

const boardExtensions = ["briefMode", "brief", "fileClaims", "returnedWorktrees"];
const taskExtensions = [
  "claimScopes", "claimedAtMs", "returnedBy", "reviewedBy", "feedback", "reviewHistory", "awaitingRedispatch", "dropped",
];
const receiptExtensions = [
  "claimedPaths", "alreadyHeldPaths", "releasedPaths", "returnedBy", "reviewedBy", "feedback", "briefVersion", "dropped",
];
const poolBoardFields = ["poolProtocol", "claims", "poolOperationDigests"];
const poolTaskFields = [
  "candidate", "candidateModel", "claimMode", "priority", "enqueueSeq", "maxParticipants", "settlement", "quorum", "slots",
  "originTaskId", "originClaimId", "postedByAgentId", "postedByWorkerId", "postingDepth", "approvalState",
  "cancelRequested", "settlementSummary", "settledClaimIds", "participations",
];
const poolReceiptFields = ["taskIds", "claimId", "claimVersion", "nextClaimId", "revokedClaimIds"];

function hasExtension(value: object, fields: readonly string[]) {
  return fields.some(key => Object.hasOwn(value, key));
}

const reservationExtensions = ["targetWorkspaceId", "deliveryOwner", "autoDispatch", "ticketDigest", "openedWithSwarmTools"];
const privateKeys = Object.keys(swarmRuntimePrivateFields);
const validUnicode = (value: string) => toUSVString(value) === value;

// Common envelope invariants, including the previous-generation ticket rules.
const envelope = z.strictObject({
  version: z.literal(1),
  serverId: SwarmBoardSnapshotSchema.shape.serverId.refine(validUnicode),
  rootCommanderId: SwarmBoardSnapshotSchema.shape.rootCommanderId.refine(validUnicode),
  configGeneration: z.string().min(1),
  runGeneration: z.int().positive(),
  board: SwarmBoardSnapshotSchema,
  reservations: z.array(SwarmReservationSchema.strict()),
  updatedAtMs: z.int().nonnegative(),
}).refine(root => {
  const { board, runGeneration, reservations } = root;
  return board.serverId === root.serverId && board.rootCommanderId === root.rootCommanderId
    && board.generation === runGeneration && board.updatedAtMs <= root.updatedAtMs
    && new Set(reservations.map(ticket => ticket.dispatchId)).size === reservations.length
    && reservations.every(ticket => ticket.rootCommanderId === root.rootCommanderId
      && (ticket.generation === runGeneration ? ticket.runId === board.runId
        : ticket.generation < runGeneration && ticket.status !== "reserved" && ticket.runId !== board.runId));
});

export function swarmPrivateFields(root: object): SwarmRuntimePrivateState {
  return Object.fromEntries(Object.entries(root).filter(([key]) => privateKeys.includes(key)));
}

function validPrivateState(root: z.infer<typeof envelope> & SwarmRuntimePrivateState) {
  return SwarmRuntimePrivateStateSchema.safeParse(swarmPrivateFields(root)).success
    && root.dispatchJobs?.every(job => matchesSwarmRunScope(root.board, job)) !== false
    && root.manualBindings?.every(binding => matchesSwarmRunScope(root.board, binding)) !== false;
}

function validPoolBindings({ board, workerPool, executionLeases, assignmentOutbox }:
  z.infer<typeof envelope> & SwarmRuntimePrivateState) {
  if (workerPool && !matchesSwarmRunScope(board, workerPool)) return false;
  if (!executionLeases?.length && !assignmentOutbox?.length) return true;
  const claims = new Map(board.claims?.map(claim => [claim.claimId, claim]));
  const claimedWorkers = new Set(board.claims?.map(claim => claim.workerId));
  const leases = new Map(executionLeases?.map(lease => [lease.claimId, lease]));
  for (const lease of leases.values()) {
    const claim = claims.get(lease.claimId);
    // A persisted lease can outlive a claim, but cannot authorize a new one.
    if (!claim) {
      if (lease.status === "active" && claimedWorkers.has(lease.workerId)) return false;
      continue;
    }
    if (claim.workerId !== lease.workerId || claim.workerEpoch !== lease.workerEpoch ||
        claim.taskId !== lease.taskId || claim.taskAttempt !== lease.taskAttempt ||
        claim.slotId !== lease.slotId || claim.slotAttempt !== lease.slotAttempt ||
        claim.workspaceId !== lease.workspaceId || !isDeepStrictEqual(claim.writePaths, lease.writePaths) ||
        !isDeepStrictEqual(claim.claimScopes, lease.claimScopes) ||
        !isDeepStrictEqual(board.tasks.find(task => task.taskId === claim.taskId)?.resources, lease.resources)) return false;
  }
  return assignmentOutbox?.every(record => {
    const binding = claims.get(record.claimId) ?? leases.get(record.claimId);
    return !binding || binding.workerId === record.workerId && binding.workerEpoch === record.workerEpoch;
  }) !== false;
}

export const SwarmRootSnapshotSchema = envelope.safeExtend({
  journal: SwarmJournalSchema.optional(), ...swarmRuntimePrivateFields,
}).refine(validPrivateState).refine(validPoolBindings);

// 0.21 rejects the whole snapshot when review feedback names a host path or a nonce.
function v021Feedback<T extends { feedback?: string | null }>(item: T): T {
  const { feedback } = item;
  return !feedback || isSafeSwarmPublicText(feedback.replace(/[\n\r\t]/g, " ")) ? item : { ...item, feedback: "[REDACTED]" };
}

function isV021Board(board: SwarmBoardSnapshot) {
  return !hasExtension(board, poolBoardFields)
    && board.messages.every(message => !Object.hasOwn(message, "ruling"))
    && board.operationReceipts.every(receipt => !Object.hasOwn(receipt, "rulingDecision"))
    && [...board.tasks, ...board.operationReceipts, ...board.tasks.flatMap(task => task.reviewHistory ?? [])]
      .every(item => v021Feedback(item) === item)
    && !board.fileClaims?.some(file => hasExtension(file, ["claimId", "slotAttempt"]))
    && board.tasks.every(task => !hasExtension(task, poolTaskFields)
      && task.lateProposals.every(proposal => !Object.hasOwn(proposal, "claimId")))
    && board.operationReceipts.every(receipt => !hasExtension(receipt, poolReceiptFields));
}

const v021EventKind = z.enum([
  "brief", "task_created", "reserved", "bound", "claimed", "status_changed", "blocked", "reassigned",
  "review_rejected", "verified", "merged", "file_claimed", "file_released", "file_conflict", "contract_updated",
  "message_posted", "watchdog_flagged", "binding_reverted", "run_status_changed", "task_updated", "reservation_released",
  "peer_wake",
]);
const v021EventKinds = new Set<string>(v021EventKind.options);

// Both tags use the same event wire format. Project with the allowlists, then
// read back strictly, retaining the shared context, cursor and size checks.
const v021Event = z.object(SwarmEventSchema.shape).pick({
  targetAgentId: true, targetRoleId: true, wakeReason: true, deliveryStatus: true, fromSeq: true, throughSeq: true,
  count: true, seq: true, revision: true, atMs: true, actorAgentId: true, actorRoleId: true, taskId: true,
  attempt: true, taskVersion: true, ownerAgentId: true, previousOwnerAgentId: true, fromStatus: true, toStatus: true,
  integrationStatus: true, runStatus: true, contractKey: true, contractVersion: true, messageId: true, toTaskId: true,
  path: true, conflictTaskId: true, warningKind: true, severity: true, summary: true,
}).extend({ kind: v021EventKind });
const SwarmJournalV021Schema = SwarmJournalSchema.pipe(z.strictObject({
  seq: SwarmJournalSchema.shape.seq, evictedThroughSeq: SwarmJournalSchema.shape.evictedThroughSeq,
  events: z.array(v021Event.strict()), watchdogSignature: SwarmJournalSchema.shape.watchdogSignature,
}));
const v021ParentAlert = z.object(SwarmParentAlertRecordSchema.shape).pick({
  digest: true, kind: true, taskId: true, attempt: true, dispatchId: true, roleId: true, sourceAgentId: true,
  selfSourceAllowed: true, recipientId: true, escalatedToRoot: true, progressEpoch: true, deliveryOwner: true,
  peerWakeRequired: true, status: true, messageId: true, frozenText: true, frozenRecipientId: true,
  frozenSourceAgentId: true, sendAttempted: true, retryCount: true, nextRetryAtMs: true, receiptProbes: true,
  createdAtMs: true, updatedAtMs: true, lastErrorCode: true, overflowCount: true, frozenOverflowCount: true,
  coalescedKinds: true,
});
const v021DeliveryState = z.object(SwarmDeliveryStateSchema.shape).pick({
  lastReadSeq: true, lastNudgedSeq: true, retiredThroughSeq: true, lastWakeAtMs: true, inFlightMessageId: true,
  inFlightThroughSeq: true, inFlightPayloadHash: true, inFlightPayload: true, receiptProbes: true,
  firstUnreadRequestSeq: true, unreadRequestSeqs: true, pausedReason: true, lastOutcomeTurnId: true,
  retryCount: true, nextRetryAtMs: true,
});

function hasV0211PrivateFields(root: SwarmRuntimePrivateState) {
  return hasExtension(root, SWARM_V0211_PRIVATE_ARRAYS) ||
    root.pendingNotifications?.some(item => Object.hasOwn(item, "peerWakeRequired")) ||
    root.criticalAlerts?.some(item => Object.hasOwn(item, "peerWakeRequired"));
}

// The strict private shape is pinned to 0.21.1/0.21.2. Keep the legacy board
// invariants and reject even empty pool extensions at every nesting level.
export const SwarmRootV021Schema = envelope.safeExtend({
  board: SwarmBoardSnapshotSchema.refine(isV021Board),
  journal: SwarmJournalV021Schema.optional(),
  ...swarmV021PrivateFields,
  parentAlerts: swarmV021PrivateFields.parentAlerts.unwrap().pipe(z.array(v021ParentAlert.strict())).optional(),
  deliveryState: swarmV021PrivateFields.deliveryState.unwrap().pipe(z.record(z.string(), v021DeliveryState.strict())).optional(),
}).refine(validPrivateState).refine(root => Buffer.byteLength(JSON.stringify(root)) <= MAX_SWARM_SNAPSHOT_BYTES);
export const SwarmRootV0210Schema = SwarmRootV021Schema.refine(root => !hasV0211PrivateFields(root));

export function hasUnsettledSwarmDispatch(root: SwarmRuntimePrivateState): boolean {
  return !!root.dispatchJobs?.some(job => !["started", "cancelled", "failed", "manual"].includes(job.phase));
}

export function hasUnsettledPoolWorkers(root: SwarmRuntimePrivateState): boolean {
  return !!root.workerDispatchJobs?.some(job => job.phase !== "queued" && job.phase !== "failed") ||
    !!root.workerPool?.workers.some(worker => worker.state !== "idle" && worker.state !== "retired");
}

export function hasUnsettledParentAlerts(root: SwarmRuntimePrivateState): boolean {
  return !!root.parentAlertOverflows?.length || !!root.parentAlerts?.some(isSwarmParentAlertUnsettled);
}

// A host send can succeed before local settlement. Older settled records have
// no receipt flag, but a frozen recipient and send marker identify a direct send.
export function hasPendingParentReceipt(alert: SwarmParentAlertRecord): boolean {
  if (alert.queuedReceiptPending !== undefined) return alert.queuedReceiptPending;
  return alert.status === "outcome_unknown" || alert.status === "queued" ||
    (alert.sendAttempted === true && (alert.status === "frozen" || (alert.status === "settled" && !!alert.frozenRecipientId)));
}

/** Offline compatibility check only. Never rewrite a live job or discard a receipt. */
export function preflightSwarmRootV021ToV020(raw: unknown, nowMs = Date.now()) {
  const issues: string[] = [];
  try {
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SWARM_SNAPSHOT_BYTES) issues.push("SNAPSHOT_TOO_LARGE");
    const parsed = SwarmRootV021Schema.safeParse(raw);
    if (!parsed.success) return { ok: false, issues: [...issues, "INVALID_SNAPSHOT"] };
    const root = parsed.data;
    if (Buffer.byteLength(JSON.stringify(swarmPrivateFields(root))) > V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES) {
      issues.push("PRIVATE_STATE_TOO_LARGE");
    }
    if ((root.wakeAttempts?.length ?? 0) > V020_MAX_SWARM_WAKE_ATTEMPTS) issues.push("TOO_MANY_WAKE_ATTEMPTS");
    if (root.dispatchJobs?.some(job => job.stagedDeadlineMs !== undefined)) issues.push("STAGED_DEADLINE");
    if (Object.values(root.deliveryState ?? {}).some(cursor => cursor.inFlightMessageId)) issues.push("UNSETTLED_DELIVERY");
    if (hasUnsettledSwarmDispatch(root)) issues.push("UNSETTLED_DISPATCH");
    if (hasUnsettledParentAlerts(root)) issues.push("UNSETTLED_PARENT_ALERTS");
    if (hasV0211PrivateFields(root)) {
      issues.push("V0211_PRIVATE_FIELDS");
    }
    if (root.reservations.some(ticket => ticket.status === "reserved" && !resolveSwarmReservationDeadline(ticket, nowMs).expired)) {
      issues.push("UNSETTLED_RESERVATION");
    }
    const { operationReceipts, planOperationDigests } = root.board;
    if (operationReceipts.some(receipt => (receipt.plan?.taskIds.length ?? 0) > V020_MAX_SWARM_PLAN_BATCH) ||
        Object.values(planOperationDigests ?? {}).some(plan => plan.taskIds.length > V020_MAX_SWARM_PLAN_BATCH)) {
      issues.push("PLAN_BATCH_TOO_LARGE");
    }
  } catch {
    issues.push("INVALID_SNAPSHOT");
  }
  return { ok: !issues.length, issues };
}

// Freeze the old wire shape separately from the new writer. In particular, the
// old message decoder required toAgentIds even when the list was empty.
function oldFields(root: z.infer<typeof envelope>) {
  return isV021Board(root.board) && root.reservations.every(ticket => !hasExtension(ticket, reservationExtensions))
    && root.board.messages.every(message => !Object.hasOwn(message, "toTaskId")
      && ["finding", "contract", "mention", "evidence"].includes(message.kind));
}
const legacySchema = envelope.refine(root => oldFields(root)
  && !hasExtension(root.board, boardExtensions)
  && root.board.tasks.every(task => !hasExtension(task, taskExtensions)
    && (task.ownerAgentId === null) === (task.status === "pending"))
  && root.board.operationReceipts.every(receipt => !hasExtension(receipt, receiptExtensions))
  && root.reservations.every(ticket => !Object.hasOwn(ticket, "returnedBy")));

export const SwarmRootV018Schema = envelope.safeExtend({
  board: SwarmBoardSnapshotSchema.safeExtend({
    messages: SwarmBoardSnapshotSchema.shape.messages.element.safeExtend({
      toAgentIds: SwarmBoardSnapshotSchema.shape.messages.element.shape.toAgentIds.unwrap(),
    }).array().max(MAX_SWARM_MESSAGES),
  }),
  journal: SwarmJournalSchema.optional(),
}).refine(root => oldFields(root) && root.journal?.events.every(event => event.kind !== "peer_wake" &&
  !Object.hasOwn(event, "toTaskId")) !== false);

type RecordValue = Record<string, unknown>;
export type SwarmSnapshotProjection =
  | { ok: true; snapshot: z.infer<typeof legacySchema>; issues: string[] }
  | { ok: false; issues: string[] };

function record(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function without(value: RecordValue, keys: readonly string[]) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

// A newer writer may already have emitted pool events outside this host's
// live event vocabulary. Only their ordering metadata survives projection.
const poolEvent = z.looseObject({
  kind: z.string().regex(/^(?:pool|worker|slot|claim|assignment|task|proposal|execution|collaboration)_[a-z0-9_]+$/)
    .refine(kind => !v021EventKinds.has(kind)),
  seq: z.int().positive(), revision: z.int().nonnegative(), atMs: z.int().nonnegative(),
});
const offlineJournal = z.strictObject({
  ...SwarmJournalSchema.shape,
  events: z.array(z.union([SwarmEventSchema, poolEvent])).max(MAX_SWARM_EVENTS),
}).refine(journal => journal.events.length === journal.seq - journal.evictedThroughSeq
  && journal.events.every((event, i) => event.seq === journal.evictedThroughSeq + i + 1)
  && Buffer.byteLength(JSON.stringify(journal)) <= MAX_SWARM_EVENT_BYTES);

function projectPoolJournal(raw: unknown) {
  if (!record(raw) || !record(raw.board) || !raw.journal) return raw;
  const journal = (raw.board.poolProtocol ? offlineJournal : SwarmJournalSchema).parse(raw.journal);
  const evictedThroughSeq = journal.events.findLast(event => !v021EventKinds.has(event.kind))?.seq
    ?? journal.evictedThroughSeq;
  // A file release can outlive the last pool event, even across journal eviction.
  const events = journal.events.filter(event => event.seq > evictedThroughSeq).map(event => v021Event.parse(event));
  return { ...raw, journal: { ...journal, evictedThroughSeq, events } };
}

function unsettledV022Issues(root: z.infer<typeof SwarmRootSnapshotSchema>) {
  const { board, workerPool } = root;
  const issues: string[] = [];
  if (board.status !== "completed") issues.push("ACTIVE_RUN");
  if (workerPool?.leases.some(lease => lease.status === "active")) issues.push("ACTIVE_WORKER_LEASE");
  if (hasUnsettledPoolWorkers(root)) issues.push("UNSETTLED_WORKERS");
  if (root.executionLeases?.some(lease => lease.status === "active")) issues.push("ACTIVE_EXECUTION_LEASE");
  if (root.assignmentOutbox?.some(isUnsettledAssignment)) issues.push("UNSETTLED_ASSIGNMENT_OUTBOX");
  if (hasUnsettledSwarmDispatch(root)) issues.push("UNSETTLED_DISPATCH");
  if (root.reservations.some(ticket => ticket.status === "reserved" || ticket.status === "bound")) {
    issues.push("UNSETTLED_RESERVATION");
  }
  if (Object.values(root.deliveryState ?? {}).some(cursor =>
    cursor.inFlightMessageId || cursor.nextRetryAtMs !== null || cursor.queuedWithdrawals?.length)) {
    issues.push("UNSETTLED_DELIVERY");
  }
  if (root.pendingNotifications?.length || root.criticalAlerts?.length) issues.push("PENDING_NOTIFICATIONS");
  // A terminal run withdraws every permission, including accepted messages.
  if (root.permissionDeliveries?.length) issues.push("UNSETTLED_PERMISSIONS");
  if (hasUnsettledParentAlerts(root) || root.parentAlerts?.some(alert => alert.overflowCount || hasPendingParentReceipt(alert))) {
    issues.push("UNSETTLED_PARENT_ALERTS");
  }
  if (board.fileClaims?.length) issues.push("ACTIVE_FILE_CLAIMS");
  if (board.returnedWorktrees?.length || board.tasks.some(task => task.isolation === "worktree" &&
      task.integrationStatus !== "merged" && (task.workspaceId || task.branchName || task.participations?.length ||
        task.status === "done"))) issues.push("UNRESOLVED_WORKTREES");
  if (board.tasks.some(task => task.approvalState === "proposed")) issues.push("PENDING_PROPOSALS");
  if (board.claims?.length || board.tasks.some(task => task.claimMode === "collaborative" &&
      task.status !== "done" && task.status !== "failed")) issues.push("UNSETTLED_COLLABORATION");
  return issues;
}

function projectTaskV021(task: SwarmTask) {
  const projected = without(v021Feedback(task), poolTaskFields);
  if (task.reviewHistory) projected.reviewHistory = task.reviewHistory.map(v021Feedback);
  if (task.claimScopes?.length === 0) delete projected.claimScopes;
  // Old late proposals can only refer to a previous attempt's actual owner.
  if (task.lateProposals.some(item => item.claimId)) {
    if (task.lateProposals.some(item => task.previousOwnerAgentIds[item.attempt - 1] !== item.authorAgentId)) return;
    projected.lateProposals = task.lateProposals.map(({ claimId, ...proposal }) => proposal);
  }
  if (task.claimMode !== "collaborative") return projected;
  const contributors = currentSwarmSubmissions(task).filter(item =>
    (task.status === "failed" || task.settledClaimIds?.includes(item.claimId)) && item.summary.trim() !== "[REDACTED]");
  const representative = contributors[0];
  if (!representative) return;
  projected.ownerAgentId = representative.agentId;
  if (task.isolation === "worktree") projected.workspaceId = representative.workspaceId;
  // The aggregate often already contains the individual summaries. Preserve
  // existing evidence in full and use the old progress field for overflow.
  let evidence = task.evidence ?? "";
  let progress = task.progressNote ?? "";
  for (const summary of [task.settlementSummary, ...contributors.map(item => item.summary)]) {
    if (!summary || evidence.includes(summary) || progress.includes(summary)) continue;
    const combined = evidence ? evidence + " | " + summary : summary;
    if (combined.length <= MAX_SWARM_MESSAGE_CHARS) evidence = combined;
    else progress = progress ? progress + " | " + summary : summary;
    if (progress.length > MAX_SWARM_MESSAGE_CHARS) return;
  }
  projected.evidence = evidence || null;
  projected.progressNote = progress || null;
  return projected;
}

export type SwarmV021Target = "0.21.0" | "0.21.1" | "0.21.2";
export type SwarmSnapshotProjectionV021 =
  | { ok: true; snapshot: z.infer<typeof SwarmRootV021Schema>; issues: string[] }
  | { ok: false; issues: string[] };

/** Offline only. The original remains the source of truth until every Root passes. */
export function downgradeSwarmRootV022ToV021(
  raw: unknown, target: SwarmV021Target = "0.21.2",
): SwarmSnapshotProjectionV021 {
  try {
    if (!["0.21.0", "0.21.1", "0.21.2"].includes(target)) return { ok: false, issues: ["INVALID_TARGET"] };
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SWARM_SNAPSHOT_BYTES) {
      return { ok: false, issues: ["SNAPSHOT_TOO_LARGE"] };
    }
    const parsed = SwarmRootSnapshotSchema.safeParse(projectPoolJournal(raw));
    if (!parsed.success) {
      // Missing submission evidence also violates the live board's quorum
      // invariant. Report the actionable projection error without inventing an owner.
      if (record(raw) && record(raw.board) && Array.isArray(raw.board.tasks) && raw.board.tasks.some(item => {
        const task = SwarmTaskSchema.safeParse(item);
        return task.success && task.data.claimMode === "collaborative" && task.data.status === "done" &&
          !projectTaskV021(task.data);
      })) return { ok: false, issues: ["UNREPRESENTABLE_COLLABORATION"] };
      return { ok: false, issues: ["INVALID_SNAPSHOT"] };
    }
    const root = parsed.data;
    const issues = unsettledV022Issues(root);
    if (target === "0.21.0" && hasV0211PrivateFields(root)) issues.push("V0211_PRIVATE_FIELDS");
    if (issues.length) return { ok: false, issues };
    const tasks = root.board.tasks.map(projectTaskV021);
    if (tasks.some(task => !task)) return { ok: false, issues: ["UNREPRESENTABLE_COLLABORATION"] };
    const snapshot = {
      ...without(root, Object.keys(swarmV022PrivateFields)),
      parentAlerts: root.parentAlerts?.map(alert => v021ParentAlert.parse(alert)),
      deliveryState: root.deliveryState && Object.fromEntries(Object.entries(root.deliveryState)
        .map(([key, cursor]) => [key, v021DeliveryState.parse(cursor)])),
      board: {
        ...without(root.board, poolBoardFields), tasks,
        operationReceipts: root.board.operationReceipts.map(receipt => without(v021Feedback(receipt), poolReceiptFields)),
      },
    };
    const json = JSON.stringify(snapshot);
    if (Buffer.byteLength(json) > MAX_SWARM_SNAPSHOT_BYTES) return { ok: false, issues: ["SNAPSHOT_TOO_LARGE"] };
    const schema = target === "0.21.0" ? SwarmRootV0210Schema : SwarmRootV021Schema;
    return { ok: true, snapshot: schema.parse(JSON.parse(json)), issues: [] };
  } catch {
    return { ok: false, issues: ["INVALID_SNAPSHOT"] };
  }
}

export function preflightSwarmRootV022ToV021(raw: unknown, target: SwarmV021Target = "0.21.2") {
  const { ok, issues } = downgradeSwarmRootV022ToV021(raw, target);
  return { ok, issues };
}

function invalid(): SwarmSnapshotProjection {
  return { ok: false, issues: ["INVALID_SNAPSHOT"] };
}

/** Validate a decoded on-disk record without reserializing it into the store or adding defaults. */
export function validateSwarmRootV017(raw: unknown): SwarmSnapshotProjection {
  try {
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SWARM_SNAPSHOT_BYTES) {
      return { ok: false, issues: ["SNAPSHOT_TOO_LARGE"] };
    }
    if (!legacySchema.safeParse(raw).success) return invalid();
    return { ok: true, snapshot: raw as z.infer<typeof legacySchema>, issues: [] };
  } catch {
    return invalid();
  }
}

/** Pure offline projection. Persist a full backup before replacing the original. */
export function downgradeSwarmRootV018ToV017(raw: unknown): SwarmSnapshotProjection {
  if (!record(raw) || !record(raw.board) || !Array.isArray(raw.reservations) || !raw.reservations.every(record)) {
    return invalid();
  }
  const board = raw.board;
  const { tasks, operationReceipts, brief, fileClaims, returnedWorktrees } = board;
  if (!Array.isArray(tasks) || !tasks.every(record) || !Array.isArray(operationReceipts)
      || !operationReceipts.every(record) || (fileClaims !== undefined && !Array.isArray(fileClaims))
      || (returnedWorktrees !== undefined && !Array.isArray(returnedWorktrees))
      || (brief !== undefined && (!record(brief) || typeof brief.status !== "string"
        || !["auto", "pending", "confirmed"].includes(brief.status)))) {
    return invalid();
  }
  const issues: string[] = [];
  if (fileClaims?.length) issues.push("ACTIVE_FILE_CLAIMS");
  if (brief?.status === "pending" || (board.briefMode === "required" && !brief)) issues.push("PENDING_BRIEF");
  if (tasks.some(task => task.awaitingRedispatch || (task.status !== "done" && task.status !== "failed"
      && (task.returnedBy || task.reviewedBy || task.feedback || (Array.isArray(task.reviewHistory) && task.reviewHistory.length))))) {
    issues.push("PENDING_REWORK");
  }
  if (returnedWorktrees?.length) issues.push("UNRESOLVED_WORKTREES");
  if (tasks.some(task => task.dropped && !task.ownerAgentId)) issues.push("UNOWNED_DROPPED_TASK");
  if (board.status !== "completed" && tasks.some(task => task.status !== "done" && task.status !== "failed"
      && Array.isArray(task.claimScopes) && task.claimScopes.length)) issues.push("ACTIVE_CLAIM_SCOPES");
  if (issues.length) return { ok: false, issues };

  const snapshot = {
    ...without(raw, ["journal"]),
    reservations: raw.reservations.map(ticket => without(ticket, ["returnedBy"])),
    board: {
      ...without(board, boardExtensions),
      tasks: tasks.map(task => without(task, taskExtensions)),
      operationReceipts: operationReceipts.map(receipt => without(receipt, receiptExtensions)),
    },
  };
  return validateSwarmRootV017(snapshot);
}

export type SwarmSnapshotProjectionV018 =
  | { ok: true; snapshot: z.infer<typeof SwarmRootV018Schema>; issues: string[] }
  | { ok: false; issues: string[] };

export function validateSwarmRootV018(raw: unknown): SwarmSnapshotProjectionV018 {
  try {
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SWARM_SNAPSHOT_BYTES) {
      return { ok: false, issues: ["SNAPSHOT_TOO_LARGE"] };
    }
    const parsed = SwarmRootV018Schema.safeParse(raw);
    if (parsed.success) return { ok: true, snapshot: parsed.data, issues: [] };
  } catch {
    // A malformed or non-serializable record cannot be projected.
  }
  return { ok: false, issues: ["INVALID_SNAPSHOT"] };
}

/** Offline only. Back up the original before persisting the validated projection. */
export function downgradeSwarmRootV019ToV018(raw: unknown): SwarmSnapshotProjectionV018 {
  try {
    if (!record(raw)) return { ok: false, issues: ["INVALID_SNAPSHOT"] };
    if (raw.unsettled || raw.outcome_unknown) return { ok: false, issues: ["UNSETTLED"] };
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SWARM_SNAPSHOT_BYTES) {
      return { ok: false, issues: ["SNAPSHOT_TOO_LARGE"] };
    }
    const parsed = SwarmRootV021Schema.safeParse(raw);
    if (!parsed.success) return { ok: false, issues: ["INVALID_SNAPSHOT"] };
    const root = parsed.data;
    const { board, journal, reservations, dispatchJobs = [], manualBindings = [] } = root;
    const settled = (item: { taskId: string; attempt: number }) => board.tasks.some(task =>
      task.taskId === item.taskId && (task.attempt > item.attempt ||
        (task.attempt === item.attempt && (task.status === "done" || task.status === "failed"))));
    const issues: string[] = [];
    if (board.status !== "completed") issues.push("ACTIVE_RUN");
    if (dispatchJobs.some(job => job.phase === "outcome_unknown")) issues.push("OUTCOME_UNKNOWN");
    if (dispatchJobs.some(job => !["failed", "cancelled", "outcome_unknown"].includes(job.phase)
        && !(["started", "manual"].includes(job.phase) && settled(job)))) issues.push("UNSETTLED_DISPATCH");
    if (reservations.some(ticket => ticket.status === "reserved" || (ticket.status === "bound" &&
        !settled({ taskId: ticket.taskId, attempt: ticket.taskAttempt ?? 1 })))) issues.push("UNSETTLED_RESERVATION");
    if (root.pendingNotifications?.length) issues.push("PENDING_NOTIFICATIONS");
    if (hasUnsettledParentAlerts(root)) issues.push("PENDING_PARENT_ALERTS");
    if (Object.values(root.deliveryState ?? {}).some(item => item.inFlightMessageId || item.nextRetryAtMs !== null)) {
      issues.push("UNSETTLED_DELIVERY");
    }
    if (board.returnedWorktrees?.length) issues.push("UNRESOLVED_WORKTREES");
    if (manualBindings.some(binding => !settled(binding) || reservations.some(ticket =>
      ticket.dispatchId === binding.dispatchId && ticket.status === "bound"))) issues.push("UNSETTLED_MANUAL_BINDINGS");
    if (issues.length) return { ok: false, issues };

    // Preserve the public head and all retained event IDs. Dropping through the
    // last private wake forces older cursors to resync without reusing a seq.
    const through = journal?.events.findLast(event => event.kind === "peer_wake")?.seq;
    return validateSwarmRootV018({
      ...without(root, privateKeys),
      reservations: reservations.map(ticket => without(ticket, reservationExtensions)),
      board: {
        ...board,
        messages: board.messages.map(({ toTaskId, ...message }) => ({
          ...message, kind: message.kind === "blocker" ? "finding" : message.kind,
        })),
      },
      ...(journal && { journal: {
        ...journal, evictedThroughSeq: through ?? journal.evictedThroughSeq,
        events: journal.events.filter(event => !through || event.seq > through).map(({ toTaskId, ...event }) => event),
      } }),
    });
  } catch {
    return { ok: false, issues: ["INVALID_SNAPSHOT"] };
  }
}
