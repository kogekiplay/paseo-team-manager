import { z } from "zod";
import { SwarmClaimSchema, SwarmDispatchIdentifierSchema as id, swarmHandoffFields, SwarmTaskSchema } from "./swarm-board.ts";
import { SwarmDeliveryOwnerSchema } from "./swarm-capacity.ts";
import { SwarmWakeReasonSchema } from "./swarm-events.ts";
import { MAX_SWARM_ORIGIN_TASK_POSTS, MAX_SWARM_RUN_WORKER_POSTS, MAX_SWARM_SLOT_AUTO_RETRIES } from "./swarm-mode.ts";
import { isSafeSwarmPublicText, SWARM_DISPATCH_PHASES, swarmUtf8ByteLength } from "./swarm-plan.ts";
import type { SwarmManualBindingRecord } from "./swarm-scope.ts";
import { SwarmWorkerPoolSchema } from "./swarm-worker-pool.ts";

export const V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES = 128 * 1024;
export const V020_MAX_SWARM_WAKE_ATTEMPTS = 32;
export const V020_MAX_SWARM_PLAN_BATCH = 12;
export const MAX_SWARM_RUNTIME_PRIVATE_BYTES = 512 * 1024;
export const SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES = 384 * 1024;
export const MAX_SWARM_WAKE_ATTEMPTS = 64;
export const MAX_SWARM_PERMISSION_IDS = 256;
export const MAX_SWARM_PARENT_ALERTS = 256;
export const MAX_SWARM_PARENT_ALERT_DEDUP_KEYS = 512;
export const MAX_SWARM_QUEUED_WITHDRAWALS = 16;
export const MAX_SWARM_CAPACITY_DEFERRALS = 256;
const count = z.int().nonnegative();
const positive = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = { serverId: id, rootCommanderId: id, runId: id, generation: positive };
const attemptFields = { taskId: id, attempt: positive };
const assignment = { ...scope, ...attemptFields, dispatchId: id, parentAgentId: id, roleId: id, provider: id };

export const SwarmDispatchPhaseSchema = z.enum(SWARM_DISPATCH_PHASES);
export const SwarmDispatchJobSchema = z.strictObject({
  ...assignment,
  phase: SwarmDispatchPhaseSchema,
  operationId: id,
  model: id,
  targetWorkspaceId: id.nullable(),
  branchName: id.nullable(),
  preallocatedAgentId: id,
  workspaceIdempotencyKey: id,
  completedWorkspaceId: id.optional(),
  agentIdempotencyKey: id,
  initialMessageId: id,
  configDigest: digest.optional(),
  initialSendRefused: z.literal(true).optional(),
  policyVersion: positive,
  deliveryOwner: SwarmDeliveryOwnerSchema,
  errorCode: z.string().max(80).regex(/^[A-Z][A-Z_0-9]*$/).nullable(),
  phaseUpdatedAtMs: count,
  stagedDeadlineMs: positive.optional(),
  recoveryCount: count,
}).refine(job => !!job.configDigest || (!!job.branchName && (
  (!job.targetWorkspaceId && (job.phase === "provisioning" || job.phase === "outcome_unknown")) ||
  (job.phase === "cancelled" && job.errorCode === "WORKSPACE_RECOVERED")
)), "Only legacy workspace recovery can omit the launch digest");
export type SwarmDispatchJob = z.infer<typeof SwarmDispatchJobSchema>;

export const SwarmManualBindingRecordSchema = z.strictObject({
  ...assignment, agentId: id, presetId: id, workspaceId: id,
  depth: z.union([z.literal(1), z.literal(2)]), leadFlag: z.boolean(),
}).refine(binding => binding.agentId !== binding.rootCommanderId && binding.parentAgentId !== binding.agentId &&
  (binding.depth === 1 ? binding.parentAgentId === binding.rootCommanderId :
    binding.parentAgentId !== binding.rootCommanderId && !binding.leadFlag)) satisfies z.ZodType<SwarmManualBindingRecord>;

const rootKey = z.tuple([z.literal("root"), id, positive, id]);
const memberKey = z.tuple([id, positive, id, id, positive]);
const deliveryKey = z.string().max(4096).refine(key => {
  try {
    const tuple: unknown = JSON.parse(key);
    return (rootKey.safeParse(tuple).success || memberKey.safeParse(tuple).success) && JSON.stringify(tuple) === key;
  } catch {
    return false;
  }
});

export function swarmDeliveryKey(target: { runId: string; generation: number } & (
  | { rootCommanderId: string; agentId?: never }
  | { agentId: string; dispatchId: string; attempt: number }
)): string {
  const { runId, generation } = target;
  return target.agentId === undefined
    ? JSON.stringify(rootKey.parse(["root", runId, generation, target.rootCommanderId]))
    : JSON.stringify(memberKey.parse([runId, generation, target.agentId, target.dispatchId, target.attempt]));
}

const frozenWake = z.strictObject({
  text: z.string().min(1).refine(text => swarmUtf8ByteLength(text) <= 1200 &&
    isSafeSwarmPublicText(text.replace(/[\r\n\t]/g, " "))),
  authorizations: z.array(z.strictObject({
    senderAgentId: id, reason: SwarmWakeReasonSchema, peerWakeRequired: z.boolean(), seq: positive,
    taskId: id.optional(), attempt: positive.optional(),
  })).min(1).optional(),
  sourceAgentId: id, senderKeys: z.array(deliveryKey).min(1), mentions: z.array(id),
  fromSeq: positive, count: count, reason: SwarmWakeReasonSchema, taskId: id.optional(), attempt: positive.optional(),
});

// A single host wake may cover multiple tasks and seats. Freeze the identities at enqueue.
const queuedWithdrawal = z.strictObject({
  messageId: id, throughSeq: count, enqueuedAtMs: count,
  tasks: z.array(z.strictObject({
    ...attemptFields, sourceAgentId: id.optional(), ownerAgentId: id.optional(),
    claimId: id.optional(), slotAttempt: positive.optional(), workerEpoch: positive.optional(),
    terminal: z.enum(["done", "failed"]).optional(),
  })),
});
export type SwarmQueuedWithdrawal = z.infer<typeof queuedWithdrawal>;

export const SwarmDeliveryStateSchema = z.strictObject({
  lastReadSeq: count,
  lastNudgedSeq: count,
  // Explicitly retired notifications are neither read nor accepted by the host.
  retiredThroughSeq: count.optional(),
  lastWakeAtMs: count.nullable(),
  queuedWithdrawals: z.array(queuedWithdrawal).max(MAX_SWARM_QUEUED_WITHDRAWALS)
    .refine(items => new Set(items.map(item => item.messageId)).size === items.length).optional(),
  inFlightMessageId: id.nullable(),
  inFlightThroughSeq: count.nullable(),
  inFlightPayloadHash: digest.nullable(),
  inFlightPayload: frozenWake.optional(),
  receiptProbes: count.max(3).optional(),
  firstUnreadRequestSeq: positive.optional(),
  unreadRequestSeqs: z.array(positive).optional(),
  pausedReason: z.enum(["user_canceled", "turn_failed", "circuit_breaker", "closed"]).nullable(),
  lastOutcomeTurnId: id.nullable(),
  retryCount: count,
  nextRetryAtMs: count.nullable(),
}).refine(state => (state.inFlightMessageId === null) === (state.inFlightThroughSeq === null) &&
  (state.inFlightMessageId === null) === (state.inFlightPayloadHash === null));
export type SwarmDeliveryState = z.infer<typeof SwarmDeliveryStateSchema>;

export function initialSwarmDeliveryState(journalHead: number): SwarmDeliveryState {
  return {
    lastReadSeq: count.parse(journalHead), lastNudgedSeq: journalHead, lastWakeAtMs: null,
    inFlightMessageId: null, inFlightThroughSeq: null, inFlightPayloadHash: null, pausedReason: null,
    lastOutcomeTurnId: null, retryCount: 0, nextRetryAtMs: null,
  };
}

const range = { fromSeq: positive, throughSeq: positive };
const escalation = z.enum(["TASK_BLOCKED", "TASK_FAILED"]);
// Journal entries and ordinary message bodies can both roll off before a
// parent becomes idle. Retain only the original route and task event identity.
const criticalAlert = z.strictObject({
  kind: escalation, senderAgentId: id, recipientAgentId: id, deliveryKey,
  ...attemptFields, eventSeq: positive, revision: count, peerWakeRequired: z.boolean().optional(),
}).refine(alert => {
  if (!deliveryKey.safeParse(alert.deliveryKey).success) return false;
  const parts = JSON.parse(alert.deliveryKey);
  return parts[parts.length === 4 ? 3 : 2] === alert.recipientAgentId;
});

const notification = z.strictObject({
  ...range, deliveryKey, wakeReason: SwarmWakeReasonSchema, actorAgentId: id.optional(),
  escalation: escalation.optional(), peerWakeRequired: z.boolean().optional(),
  taskId: id.optional(), attempt: positive.optional(), needsResync: z.literal(false).optional(),
}).refine(item => item.attempt === undefined || !!item.taskId);
const resync = z.strictObject({ ...range, needsResync: z.literal(true) });
export const SwarmPendingNotificationSchema = z.union([notification, resync])
  .refine(item => item.fromSeq <= item.throughSeq);
export type SwarmPendingNotification = z.infer<typeof SwarmPendingNotificationSchema>;

export const SwarmStallStateSchema = z.strictObject({
  lastProgressAtMs: count, lastProgressEventSeq: count, reminderCount: count.max(3),
  lastReminderAtMs: count.nullable(), paused: z.boolean(),
});
export type SwarmStallState = z.infer<typeof SwarmStallStateSchema>;

export const SwarmHandoffSchema = z.strictObject({
  ...attemptFields, ...swarmHandoffFields,
});
export type SwarmHandoff = z.infer<typeof SwarmHandoffSchema>;

const permissionDelivery = z.strictObject({
  // All five states cost seven bytes, even when a closed Root resumes its original route.
  digest, recipientId: id, status: z.enum(["pending", "settled", "retract", "unacked", "standby"]),
});
export type SwarmPermissionDelivery = z.infer<typeof permissionDelivery>;

const permissionChanges = z.array(permissionDelivery).max(MAX_SWARM_PERMISSION_IDS)
  .refine(items => new Set(items.map(item => item.digest)).size === items.length);

export const SwarmParentAlertKindSchema = z.enum([
  "turn_failed", "turn_error_output", "turn_canceled", "turn_lost", "task_failed",
  "agent_exited_unsubmitted", "lead_exited_with_children", "dispatch_failed", "dispatch_outcome_unknown",
  "reservation_timeout", "task_stalled", "capacity_starved", "orphan_task",
]);
export type SwarmParentAlertKind = z.infer<typeof SwarmParentAlertKindSchema>;

export const SwarmParentAlertRecordSchema = z.strictObject({
  digest, kind: SwarmParentAlertKindSchema, taskId: id, attempt: positive.optional(),
  claimId: id.optional(), slotAttempt: positive.optional(), workerEpoch: positive.optional(), throughSeq: count.optional(),
  dispatchId: id.optional(), roleId: id.optional(), sourceAgentId: id, selfSourceAllowed: z.literal(true).optional(),
  recipientId: id, escalatedToRoot: z.literal(true).optional(), progressEpoch: count,
  deliveryOwner: SwarmDeliveryOwnerSchema.extract(["doorbell", "native"]),
  peerWakeRequired: z.boolean().optional(),
  status: z.enum(["pending", "frozen", "queued", "outcome_unknown", "deferred", "settled", "suppressed"]),
  messageId: id,
  frozenText: z.string().min(1).refine(text => swarmUtf8ByteLength(text) <= 1200 && isSafeSwarmPublicText(text)).optional(),
  frozenRecipientId: id.optional(), frozenSourceAgentId: id.optional(),
  // Settlement stops retries. The accepted host message remains withdrawable until consumed.
  queuedReceiptPending: z.boolean().optional(), queuedDeliveryKey: deliveryKey.optional(),
  // Legacy frozen records may already have been sent despite the missing marker.
  sendAttempted: z.literal(true).optional(),
  retryCount: count, nextRetryAtMs: count.optional(), receiptProbes: count.max(3).optional(),
  createdAtMs: count, updatedAtMs: count, lastErrorCode: z.string().max(80).regex(/^[A-Z0-9_]+$/).optional(),
  overflowCount: positive.optional(),
  // Already in frozenText. Consume on confirmed enqueue or restore to overflowCount on non-delivery.
  frozenOverflowCount: positive.optional(),
  coalescedKinds: z.array(SwarmParentAlertKindSchema).max(8)
    .refine(kinds => new Set(kinds).size === kinds.length).optional(),
}).refine(alert => {
  // Legacy payloads predate overflow summaries. Keep new summaries on one line even with Unicode separators.
  if ((alert.overflowCount || alert.frozenOverflowCount) && alert.frozenText && /[\u2028\u2029]/u.test(alert.frozenText)) return false;
  if (!alert.selfSourceAllowed && (alert.sourceAgentId === alert.recipientId ||
      (alert.frozenSourceAgentId && alert.frozenSourceAgentId === alert.frozenRecipientId))) return false;
  if (alert.queuedDeliveryKey) {
    if (!deliveryKey.safeParse(alert.queuedDeliveryKey).success) return false;
    const parts = JSON.parse(alert.queuedDeliveryKey);
    if (parts[parts.length === 4 ? 3 : 2] !== alert.recipientId) return false;
  }
  if (alert.status === "frozen" || alert.status === "queued" || alert.status === "outcome_unknown") {
    return !!alert.frozenText && !!alert.frozenRecipientId && !!alert.frozenSourceAgentId;
  }
  return true;
});
export type SwarmParentAlertRecord = z.infer<typeof SwarmParentAlertRecordSchema>;

export function isSwarmParentAlertUnsettled(alert: SwarmParentAlertRecord): boolean {
  // A read can settle the original alert before its frozen summary reaches the queue.
  return alert.frozenOverflowCount !== undefined || (alert.status !== "settled" && alert.status !== "suppressed");
}

export const SwarmParentAlertOverflowSchema = z.strictObject({
  recipientId: id, peerWakeRequired: z.boolean().optional(), count: positive, updatedAtMs: count,
});
export type SwarmParentAlertOverflow = z.infer<typeof SwarmParentAlertOverflowSchema>;

// Legacy overflow rows have no proof of exemption. They share the gated bucket.
export function swarmParentAlertOverflowKey(row: Pick<SwarmParentAlertOverflow, "recipientId" | "peerWakeRequired">) {
  return JSON.stringify([row.recipientId, row.peerWakeRequired === false ? "exempt" : "gated"]);
}

export const SwarmCapacityDeferralSchema = z.strictObject({
  deliveryKey,
  reason: z.enum(["catalog_stale", "total_cap", "role_cap", "helper_cap", "provider_unavailable", "settings_disabled", "unknown"]),
  firstDeferredAtMs: count, lastCheckedAtMs: count, nextRetryAtMs: count, escalated: z.literal(true).optional(),
});
export type SwarmCapacityDeferral = z.infer<typeof SwarmCapacityDeferralSchema>;

const claimBinding = { claimId: id, workerId: id, workerEpoch: positive };
export const ExecutionLeaseSchema = z.strictObject({
  ...claimBinding, taskId: id, taskAttempt: positive, slotId: id, slotAttempt: positive,
  workspaceId: id, checkoutIdentity: z.string().min(1).max(1024).refine(value => value.trim() === value),
  writePaths: SwarmClaimSchema.shape.writePaths, claimScopes: SwarmClaimSchema.shape.claimScopes,
  resources: SwarmTaskSchema.shape.resources, grantedAtMs: count, expiresAtMs: count,
  status: z.enum(["active", "released", "expired", "revoked"]),
}).refine(lease => lease.grantedAtMs < lease.expiresAtMs, "Invalid execution lease lifetime");
export type ExecutionLease = z.infer<typeof ExecutionLeaseSchema>;

export const AssignmentOutboxRecordSchema = z.strictObject({
  ...claimBinding, messageId: id, retryCount: count, nextRetryAtMs: count.nullable(),
  status: z.enum(["pending", "frozen", "sent", "acked", "outcome_unknown", "suppressed"]),
});
export type AssignmentOutboxRecord = z.infer<typeof AssignmentOutboxRecordSchema>;

export function isUnsettledAssignment(record: AssignmentOutboxRecord) {
  return record.status !== "acked" && record.status !== "suppressed";
}

// Counts survive worker rotation, receipt eviction and slot retries.
export const SwarmPostingBudgetsSchema = z.strictObject({
  runPosts: count.max(MAX_SWARM_RUN_WORKER_POSTS),
  byWorker: z.record(id, count.max(MAX_SWARM_RUN_WORKER_POSTS)),
  byOriginTask: z.record(id, count.max(MAX_SWARM_ORIGIN_TASK_POSTS)),
  retriesBySlot: z.record(id, count.max(MAX_SWARM_SLOT_AUTO_RETRIES)),
});
export type SwarmPostingBudgets = z.infer<typeof SwarmPostingBudgetsSchema>;

// Keep the portable snapshot shape free of the server dispatcher's Node dependencies.
// The store also checks the deterministic host identities and phase invariants.
const workerDispatch = z.strictObject({
  ...scope, workerId: id, workerEpoch: positive, workerVersion: positive, leaseId: id,
  parentAgentId: id, roleId: id, provider: id, model: id, presetId: id,
  callerWorkspaceId: id, targetWorkspaceId: id.nullable(), branchName: id.nullable(), baseBranch: id.optional(),
  completedWorkspaceId: id.optional(), agentIdempotencyKey: id, workspaceIdempotencyKey: id,
  preallocatedAgentId: id, initialMessageId: id, policyVersion: positive, configDigest: digest.nullable(),
  provisioningDigest: digest.optional(), checkoutDigest: digest.optional(), createNonce: z.uuid().nullable(),
  openedWithSwarmTools: z.boolean(), inFlightMessageId: id.nullable(),
  phase: z.enum(["staged", "provisioning", "creating", "bound", "queued", "outcome_unknown",
    "awaiting_authorization", "failed"]),
  phaseUpdatedAtMs: count, errorCode: z.string().regex(/^[A-Z][A-Z_0-9]{0,79}$/).nullable(),
});

export const swarmV022PrivateFields = {
  workerDispatchJobs: z.array(workerDispatch)
    .refine(jobs => new Set(jobs.map(job => job.workerId)).size === jobs.length).optional(),
  workerPool: SwarmWorkerPoolSchema.optional(),
  executionLeases: z.array(ExecutionLeaseSchema).refine(leases => {
    const active = leases.filter(lease => lease.status === "active");
    return new Set(leases.map(lease => lease.claimId)).size === leases.length &&
      new Set(active.map(lease => lease.workerId)).size === active.length;
  }).optional(),
  assignmentOutbox: z.array(AssignmentOutboxRecordSchema).refine(records =>
    new Set(records.map(item => item.messageId)).size === records.length &&
    new Set(records.map(item => item.claimId)).size === records.length).optional(),
  postingBudgets: SwarmPostingBudgetsSchema.optional(),
  poolPolicyGeneration: z.string().regex(/^[a-f0-9]{16}$/).optional(),
};

// All extensions remain absent on legacy snapshots.
export const swarmV021PrivateFields = {
  parentAlerts: z.array(SwarmParentAlertRecordSchema).max(MAX_SWARM_PARENT_ALERTS)
    .refine(items => new Set(items.map(item => item.digest)).size === items.length).optional(),
  // A full frozen outbox may have no record addressed to this recipient.
  parentAlertOverflows: z.array(SwarmParentAlertOverflowSchema).max(MAX_SWARM_PARENT_ALERTS)
    .refine(items => new Set(items.map(swarmParentAlertOverflowKey)).size === items.length).optional(),
  parentAlertDedupKeys: z.array(digest).max(MAX_SWARM_PARENT_ALERT_DEDUP_KEYS)
    .refine(keys => new Set(keys).size === keys.length).optional(),
  capacityDeferrals: z.array(SwarmCapacityDeferralSchema).max(MAX_SWARM_CAPACITY_DEFERRALS)
    .refine(items => new Set(items.map(item => item.deliveryKey)).size === items.length).optional(),
  permissionDeliveries: permissionChanges.optional(),
  criticalAlerts: z.array(criticalAlert).max(512).optional(),
  failureKeys: z.array(digest).optional(),
  wakeAttempts: z.array(z.strictObject({
    at: count, target: id, senders: z.array(id), mentions: z.array(id), progress: z.int().min(-1),
  })).max(MAX_SWARM_WAKE_ATTEMPTS).optional(),
  dispatchJobs: z.array(SwarmDispatchJobSchema)
    .refine(jobs => new Set(jobs.map(job => job.dispatchId)).size === jobs.length).optional(),
  deliveryState: z.record(deliveryKey, SwarmDeliveryStateSchema).optional(),
  pendingNotifications: z.array(SwarmPendingNotificationSchema).optional(),
  stallState: SwarmStallStateSchema.optional(),
  manualBindings: z.array(SwarmManualBindingRecordSchema)
    .refine(bindings => new Set(bindings.map(binding => binding.agentId)).size === bindings.length &&
      new Set(bindings.map(binding => binding.dispatchId)).size === bindings.length).optional(),
  handoffs: z.array(SwarmHandoffSchema)
    .refine(items => new Set(items.map(item => JSON.stringify([item.taskId, item.attempt]))).size === items.length).optional(),
};

export const swarmRuntimePrivateFields = { ...swarmV021PrivateFields, ...swarmV022PrivateFields };

const privateState = z.strictObject(swarmRuntimePrivateFields);
const bytes = (state: unknown) => swarmUtf8ByteLength(JSON.stringify(state));
export const SwarmRuntimePrivateStateSchema = privateState.refine(state => bytes(state) <= MAX_SWARM_RUNTIME_PRIVATE_BYTES);
export type SwarmRuntimePrivateState = z.infer<typeof SwarmRuntimePrivateStateSchema>;

export const SWARM_V0211_PRIVATE_ARRAYS = [
  "parentAlerts", "parentAlertOverflows", "parentAlertDedupKeys", "capacityDeferrals",
] as const;

// The resync range belongs to the Root. Recovery must re-evaluate visibility and
// the two independent per-recipient cursors before producing any new delivery.
export function pruneSwarmRuntimePrivateState(
  state: SwarmRuntimePrivateState, maxBytes = MAX_SWARM_RUNTIME_PRIVATE_BYTES,
): SwarmRuntimePrivateState {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid private state budget");
  const budget = Math.min(maxBytes, MAX_SWARM_RUNTIME_PRIVATE_BYTES);
  const next = privateState.parse(state);
  // Clear the extension itself when the last entry retires. Older readers reject even an empty array.
  for (const key of SWARM_V0211_PRIVATE_ARRAYS) {
    if (!next[key]?.length) delete next[key];
  }
  if (next.criticalAlerts) {
    next.criticalAlerts = next.criticalAlerts.filter(alert => {
      const cursor = next.deliveryState?.[alert.deliveryKey];
      return !cursor || alert.eventSeq > Math.max(cursor.lastReadSeq, cursor.lastNudgedSeq, cursor.retiredThroughSeq ?? 0);
    });
  }
  if (bytes(next) <= budget) return next;
  if (next.parentAlerts) {
    // Refresh each retired digest at the tail so a full cache keeps the newly compacted records.
    const keys = new Set(next.parentAlertDedupKeys);
    next.parentAlerts = next.parentAlerts.filter(alert => {
      if (isSwarmParentAlertUnsettled(alert) || alert.queuedReceiptPending) return true;
      keys.delete(alert.digest);
      keys.add(alert.digest);
      return false;
    });
    if (!next.parentAlerts.length) delete next.parentAlerts;
    if (keys.size) next.parentAlertDedupKeys = [...keys].slice(-MAX_SWARM_PARENT_ALERT_DEDUP_KEYS);
    if (bytes(next) <= budget) return next;
  }
  const needsResync = next.pendingNotifications?.some(item => item.needsResync);
  if (next.capacityDeferrals) {
    // A range loses the addresses of queued recipients, including those still awaiting a first cursor.
    const queued = new Set(next.pendingNotifications?.flatMap(item => item.needsResync ? [] : [item.deliveryKey]));
    for (const alert of next.criticalAlerts ?? []) queued.add(alert.deliveryKey);
    next.capacityDeferrals = next.capacityDeferrals.filter(item => {
      const cursor = next.deliveryState?.[item.deliveryKey];
      if (cursor) return cursor.pausedReason !== "closed" || !!cursor.inFlightMessageId;
      return needsResync || queued.has(item.deliveryKey);
    });
    if (!next.capacityDeferrals.length) delete next.capacityDeferrals;
    if (bytes(next) <= budget) return next;
  }
  // Never evict outstanding approvals or unconfirmed withdrawals to make room.
  if (next.pendingNotifications) {
    next.pendingNotifications = next.pendingNotifications.filter(item => {
      if (item.needsResync) return true;
      const cursor = next.deliveryState?.[item.deliveryKey];
      return !cursor || item.throughSeq > Math.max(cursor.lastReadSeq, cursor.lastNudgedSeq, cursor.retiredThroughSeq ?? 0);
    });
    if (!next.pendingNotifications.length) delete next.pendingNotifications;
    if (bytes(next) <= budget) return next;
  }
  const pending = next.pendingNotifications ?? [];
  if (next.deliveryState && !needsResync) {
    const active = new Set(pending.flatMap(item => item.needsResync ? [] : [item.deliveryKey]));
    for (const alert of next.criticalAlerts ?? []) active.add(alert.deliveryKey);
    for (const [key, cursor] of Object.entries(next.deliveryState)) {
      if (cursor.pausedReason === "closed" && !cursor.inFlightMessageId && !cursor.queuedWithdrawals?.length && !active.has(key)) {
        delete next.deliveryState[key];
      }
    }
    if (!Object.keys(next.deliveryState).length) delete next.deliveryState;
    if (bytes(next) <= budget) return next;
  }
  if (pending.length) {
    let fromSeq = pending[0].fromSeq;
    let throughSeq = pending[0].throughSeq;
    for (const item of pending) {
      fromSeq = Math.min(fromSeq, item.fromSeq);
      throughSeq = Math.max(throughSeq, item.throughSeq);
    }
    next.pendingNotifications = [{ needsResync: true, fromSeq, throughSeq }];
    if (bytes(next) <= budget) return next;
  }
  // Never evict binding evidence, an unresolved launch, or in-flight idempotency state.
  throw new RangeError("SNAPSHOT_TOO_LARGE");
}
