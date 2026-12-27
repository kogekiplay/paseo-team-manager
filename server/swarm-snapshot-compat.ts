import { toUSVString } from "node:util";
import { z } from "zod";
import { MAX_SWARM_SNAPSHOT_BYTES, SwarmBoardSnapshotSchema } from "../shared/swarm-board.ts";
import { SwarmReservationSchema } from "../shared/swarm-capacity.ts";

const boardExtensions = ["briefMode", "brief", "fileClaims", "returnedWorktrees"];
const taskExtensions = [
  "claimScopes", "claimedAtMs", "returnedBy", "reviewedBy", "feedback", "reviewHistory", "awaitingRedispatch", "dropped",
];
const receiptExtensions = [
  "claimedPaths", "alreadyHeldPaths", "releasedPaths", "returnedBy", "reviewedBy", "feedback", "briefVersion", "dropped",
];

function hasExtension(value: object, fields: string[]) {
  return fields.some(key => Object.hasOwn(value, key));
}

// Keep the v0.17 store invariants, including the previous generation ticket rules.
// The shared board validator also understands newer optional fields after the upgrade.
const legacySchema = z.strictObject({
  version: z.literal(1),
  serverId: SwarmBoardSnapshotSchema.shape.serverId,
  rootCommanderId: SwarmBoardSnapshotSchema.shape.rootCommanderId,
  configGeneration: z.string().min(1),
  runGeneration: z.int().positive(),
  board: SwarmBoardSnapshotSchema,
  reservations: z.array(SwarmReservationSchema.strict()),
  updatedAtMs: z.int().nonnegative(),
}).refine(root => {
  const { board, runGeneration, reservations } = root;
  return toUSVString(root.serverId) === root.serverId && toUSVString(root.rootCommanderId) === root.rootCommanderId
    && board.serverId === root.serverId && board.rootCommanderId === root.rootCommanderId
    && board.generation === runGeneration && board.updatedAtMs <= root.updatedAtMs
    && !hasExtension(board, boardExtensions)
    && board.tasks.every(task => !hasExtension(task, taskExtensions)
      && (task.ownerAgentId === null) === (task.status === "pending"))
    && board.operationReceipts.every(receipt => !hasExtension(receipt, receiptExtensions))
    && new Set(reservations.map(ticket => ticket.dispatchId)).size === reservations.length
    && reservations.every(ticket => !Object.hasOwn(ticket, "returnedBy") && ticket.rootCommanderId === root.rootCommanderId
      && (ticket.generation === runGeneration ? ticket.runId === board.runId
        : ticket.generation < runGeneration && ticket.status !== "reserved" && ticket.runId !== board.runId));
});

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
