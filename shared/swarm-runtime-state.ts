import { z } from "zod";
import { SwarmDispatchIdentifierSchema as id, swarmHandoffFields } from "./swarm-board.ts";
import { SwarmDeliveryOwnerSchema } from "./swarm-capacity.ts";
import { SwarmWakeReasonSchema } from "./swarm-events.ts";
import { isSafeSwarmPublicText, SWARM_DISPATCH_PHASES, swarmUtf8ByteLength } from "./swarm-plan.ts";
import type { SwarmManualBindingRecord } from "./swarm-scope.ts";

export const V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES = 128 * 1024;
export const V020_MAX_SWARM_WAKE_ATTEMPTS = 32;
export const V020_MAX_SWARM_PLAN_BATCH = 12;
export const MAX_SWARM_RUNTIME_PRIVATE_BYTES = 512 * 1024;
export const SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES = 384 * 1024;
export const MAX_SWARM_WAKE_ATTEMPTS = 64;
export const MAX_SWARM_PERMISSION_IDS = 256;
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

export const SwarmDeliveryStateSchema = z.strictObject({
  lastReadSeq: count,
  lastNudgedSeq: count,
  // Explicitly retired notifications are neither read nor accepted by the host.
  retiredThroughSeq: count.optional(),
  lastWakeAtMs: count.nullable(),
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
  ...attemptFields, eventSeq: positive, revision: count,
}).refine(alert => {
  if (!deliveryKey.safeParse(alert.deliveryKey).success) return false;
  const parts = JSON.parse(alert.deliveryKey);
  return parts[parts.length === 4 ? 3 : 2] === alert.recipientAgentId;
});

const notification = z.strictObject({
  ...range, deliveryKey, wakeReason: SwarmWakeReasonSchema, actorAgentId: id.optional(),
  escalation: escalation.optional(),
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

// All extensions remain absent on legacy snapshots.
export const swarmRuntimePrivateFields = {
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

const privateState = z.strictObject(swarmRuntimePrivateFields);
const bytes = (state: unknown) => swarmUtf8ByteLength(JSON.stringify(state));
export const SwarmRuntimePrivateStateSchema = privateState.refine(state => bytes(state) <= MAX_SWARM_RUNTIME_PRIVATE_BYTES);
export type SwarmRuntimePrivateState = z.infer<typeof SwarmRuntimePrivateStateSchema>;

// The resync range belongs to the Root. Recovery must re-evaluate visibility and
// the two independent per-recipient cursors before producing any new delivery.
export function pruneSwarmRuntimePrivateState(
  state: SwarmRuntimePrivateState, maxBytes = MAX_SWARM_RUNTIME_PRIVATE_BYTES,
): SwarmRuntimePrivateState {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid private state budget");
  const budget = Math.min(maxBytes, MAX_SWARM_RUNTIME_PRIVATE_BYTES);
  const next = privateState.parse(state);
  if (next.criticalAlerts) {
    next.criticalAlerts = next.criticalAlerts.filter(alert => {
      const cursor = next.deliveryState?.[alert.deliveryKey];
      return !cursor || alert.eventSeq > Math.max(cursor.lastReadSeq, cursor.lastNudgedSeq, cursor.retiredThroughSeq ?? 0);
    });
  }
  if (bytes(next) <= budget) return next;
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
  if (next.deliveryState && !pending.some(item => item.needsResync)) {
    const active = new Set(pending.flatMap(item => item.needsResync ? [] : [item.deliveryKey]));
    for (const alert of next.criticalAlerts ?? []) active.add(alert.deliveryKey);
    for (const [key, cursor] of Object.entries(next.deliveryState)) {
      if (cursor.pausedReason === "closed" && !cursor.inFlightMessageId && !active.has(key)) {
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
