import { toUSVString } from "node:util";
import { z } from "zod";
import { MAX_SWARM_MESSAGES, MAX_SWARM_SNAPSHOT_BYTES, SwarmBoardSnapshotSchema } from "../shared/swarm-board.ts";
import { resolveSwarmReservationDeadline, SwarmReservationSchema } from "../shared/swarm-capacity.ts";
import { SwarmJournalSchema } from "../shared/swarm-events.ts";
import {
  isSwarmParentAlertUnsettled, SWARM_V0211_PRIVATE_ARRAYS,
  swarmRuntimePrivateFields, SwarmRuntimePrivateStateSchema, type SwarmRuntimePrivateState,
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

export const SwarmRootSnapshotSchema = envelope.safeExtend({
  journal: SwarmJournalSchema.optional(), ...swarmRuntimePrivateFields,
}).refine(root => SwarmRuntimePrivateStateSchema.safeParse(swarmPrivateFields(root)).success
  && root.dispatchJobs?.every(job => matchesSwarmRunScope(root.board, job)) !== false
  && root.manualBindings?.every(binding => matchesSwarmRunScope(root.board, binding)) !== false);

export function hasUnsettledSwarmDispatch(root: SwarmRuntimePrivateState): boolean {
  return !!root.dispatchJobs?.some(job => !["started", "cancelled", "failed", "manual"].includes(job.phase));
}

export function hasUnsettledParentAlerts(root: SwarmRuntimePrivateState): boolean {
  return !!root.parentAlertOverflows?.length || !!root.parentAlerts?.some(isSwarmParentAlertUnsettled);
}

/** Offline compatibility check only. Never rewrite a live job or discard a receipt. */
export function preflightSwarmRootV021ToV020(raw: unknown, nowMs = Date.now()) {
  const issues: string[] = [];
  try {
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SWARM_SNAPSHOT_BYTES) issues.push("SNAPSHOT_TOO_LARGE");
    const parsed = SwarmRootSnapshotSchema.safeParse(raw);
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
    if (hasExtension(root, SWARM_V0211_PRIVATE_ARRAYS) ||
        root.pendingNotifications?.some(item => Object.hasOwn(item, "peerWakeRequired")) ||
        root.criticalAlerts?.some(item => Object.hasOwn(item, "peerWakeRequired"))) {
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
  return root.reservations.every(ticket => !hasExtension(ticket, reservationExtensions))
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

function without(value: RecordValue, keys: string[]) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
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
    const parsed = SwarmRootSnapshotSchema.safeParse(raw);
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
