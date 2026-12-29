import { z } from "zod";
import type { SwarmClaim } from "./swarm-board.ts";
import {
  isSafeSwarmPublicId, isSafeSwarmPublicText, normalizeSwarmClaimPath, swarmWritePathsConflict, type SwarmPathType,
} from "./swarm-plan.ts";

export { normalizeSwarmClaimPath, normalizeSwarmClaimScopes } from "./swarm-plan.ts";
export const MAX_SWARM_CLAIM_PATHS = 16;
export const MAX_SWARM_TASK_CLAIMS = 64;
export const MAX_SWARM_FILE_CLAIMS = 512;

const id = z.string().min(1).max(256).refine(value => value.trim() === value && isSafeSwarmPublicId(value));
const positive = z.int().positive();
export const SwarmClaimPathSchema = z.string().min(1).max(1024).refine(value => {
  try {
    return normalizeSwarmClaimPath(value, false) === value;
  } catch {
    return false;
  }
});
export const SwarmClaimPathsSchema = z.array(SwarmClaimPathSchema).min(1).max(MAX_SWARM_CLAIM_PATHS);
export const SwarmClaimPathsInputSchema = z.codec(
  z.array(z.string().min(1).max(1024)).min(1).max(MAX_SWARM_CLAIM_PATHS), SwarmClaimPathsSchema, {
    decode(values, ctx) {
      try {
        return [...new Set(values.map(value => normalizeSwarmClaimPath(value, false)))];
      } catch {
        ctx.issues.push({ code: "custom", input: values, message: "Invalid claim paths" });
        return z.NEVER;
      }
    },
    encode: values => values,
  },
);

export const SwarmFileClaimSchema = z.strictObject({
  workspaceId: id, path: SwarmClaimPathSchema, taskId: id, attempt: positive,
  claimId: id.optional(), slotAttempt: positive.optional(),
  ownerAgentId: id, roleId: id, claimedAtMs: z.int().nonnegative(), revision: positive,
});
export type SwarmFileClaim = z.infer<typeof SwarmFileClaimSchema>;
const externalId = id.refine(value => value === "[REDACTED]" || /^[\p{L}\p{N}_.@-]+$/u.test(value));
export const SwarmExternalHolderSchema = z.strictObject({ rootRef: externalId, taskId: externalId, roleId: externalId });
export type SwarmExternalHolder = z.infer<typeof SwarmExternalHolderSchema>;
export const SwarmFileConflictSchema = z.union([
  SwarmExternalHolderSchema,
  z.strictObject({
    requestedPath: SwarmClaimPathSchema, heldPath: z.string().min(1).max(1024).refine(isSafeSwarmPublicText),
    ownerAgentId: id.nullable(), ownerRoleId: id.nullable(), taskId: id.nullable(),
    attempt: positive.nullable(), workspaceId: id, source: z.enum(["dynamic", "static"]),
  }),
]);
export type SwarmFileConflict = z.infer<typeof SwarmFileConflictSchema>;

export interface SwarmExternalClaim extends SwarmExternalHolder {
  serverId: string;
  workspaceId: string;
  path: string;
  source: "dynamic" | "static";
}

// Only the host supplies this context, after resolving real workspaces under the coordinator lock.
// For aliases, workspaceIdentity maps each verified workspaceId to its canonical local identity.
export interface SwarmClaimContext {
  workspaceId: string;
  claimId?: string;
  caseInsensitive?: boolean;
  pathTypes?: ReadonlyMap<string, SwarmPathType>;
  workspaceIdentity?: (workspaceId: string) => string;
  taskWorkspaces?: ReadonlyMap<string, string>;
  externalHolders?: readonly SwarmExternalClaim[];
  indexAvailable?: boolean;
}

interface ClaimTask {
  taskId: string;
  roleId: string;
  status: string;
  attempt: number;
  ownerAgentId: string | null;
  workspaceId: string | null;
  writePaths: readonly string[];
  claimScopes?: readonly string[];
  claimMode?: "exclusive" | "collaborative";
  isolation?: "inherit" | "worktree";
  claimId?: string;
  slotAttempt?: number;
}
export type SwarmLockClaim = Pick<SwarmClaim, "claimId" | "taskId" | "taskAttempt" | "slotAttempt"
  | "agentId" | "roleId" | "workspaceId" | "status" | "writePaths" | "claimScopes">;
interface ClaimSources<T extends ClaimTask> {
  tasks: readonly T[];
  poolProtocol?: number;
  claims?: readonly SwarmLockClaim[];
}
interface ClaimBoard extends ClaimSources<ClaimTask> {
  serverId: string;
  revision: number;
  fileClaims?: readonly SwarmFileClaim[];
}

export function usesSwarmClaimLocks(board: ClaimSources<ClaimTask>) {
  return board.poolProtocol !== undefined || board.claims !== undefined;
}

export function isSwarmLockActive(status: string) {
  return status === "claimed" || status === "in_progress" || status === "blocked";
}

// A pool may also contain already running single-owner tasks from before
// activation. Keep those locks, but never project an unclaimed task's paths.
export function swarmPoolClaimHolders<T extends ClaimTask>(board: ClaimSources<T>): T[] {
  const byTask = new Map<string, SwarmLockClaim[]>();
  for (const claim of board.claims ?? []) {
    const claims = byTask.get(claim.taskId) ?? [];
    claims.push(claim);
    byTask.set(claim.taskId, claims);
  }
  return board.tasks.flatMap(task => {
    // The store and the coordinator can both project the same snapshot.
    if (task.claimId) return isSwarmLockActive(task.status) ? [task] : [];
    const claims = byTask.get(task.taskId);
    if (!claims) return !task.claimMode && task.ownerAgentId && isSwarmLockActive(task.status) ? [task] : [];
    return claims.filter(c => isSwarmLockActive(c.status)).map(c => ({
      ...task, claimId: c.claimId, slotAttempt: c.slotAttempt, attempt: c.taskAttempt, status: c.status,
      workspaceId: c.workspaceId, ownerAgentId: c.agentId, roleId: c.roleId,
      writePaths: c.writePaths, claimScopes: c.claimScopes,
    }));
  });
}

// Older snapshots only identify the task and owner. Accept that encoding
// only when it names one live binding, and check any supplied seat fields.
export function swarmFileClaimHolder<T extends ClaimTask>(
  holders: readonly T[], file: Omit<SwarmFileClaim, "claimedAtMs" | "revision">,
): T | undefined {
  const matches = holders.filter(holder => holder.taskId === file.taskId && holder.ownerAgentId === file.ownerAgentId
    && (file.claimId === undefined || holder.claimId === file.claimId));
  const holder = matches[0];
  if (matches.length !== 1 || holder.attempt !== file.attempt || holder.roleId !== file.roleId
      || (file.slotAttempt !== undefined && holder.slotAttempt !== file.slotAttempt)
      || (holder.workspaceId && holder.workspaceId !== file.workspaceId)) return;
  return holder;
}

export function withinSwarmClaimScope(path: string, scopes: readonly string[], caseInsensitive?: boolean): boolean {
  const key = normalizeSwarmClaimPath(path, caseInsensitive);
  return scopes.some(scope => {
    const prefix = normalizeSwarmClaimPath(scope, caseInsensitive);
    return key === prefix || key.startsWith(prefix + "/");
  });
}

export function validSwarmFileClaims(board: ClaimBoard): boolean {
  const pool = usesSwarmClaimLocks(board);
  const holders = pool ? swarmPoolClaimHolders(board) : board.tasks;
  if (pool) {
    const ids = new Set<string>();
    const writers = new Set<string>();
    for (const holder of holders) {
      if (!holder.claimId) continue;
      if (ids.has(holder.claimId)) return false;
      ids.add(holder.claimId);
      if (!holder.writePaths.length && !holder.claimScopes?.length) continue;
      const key = JSON.stringify([holder.taskId, holder.workspaceId]);
      if (writers.has(key) || (holder.claimMode === "collaborative" && holder.isolation !== "worktree")) return false;
      writers.add(key);
    }
  }
  if (!board.fileClaims?.length) return true;
  const counts = new Map<ClaimTask, number>();
  const paths = new Map<string, Map<string, ClaimTask>>();
  const workspaces = new Map<ClaimTask, string>();
  for (const claim of board.fileClaims) {
    const task = swarmFileClaimHolder(holders, claim);
    if (!task || !SwarmClaimPathSchema.safeParse(claim.path).success
      || !SwarmClaimPathsSchema.safeParse(task.claimScopes).success
      || !isSwarmLockActive(task.status) || claim.revision > board.revision
      || (workspaces.has(task) && workspaces.get(task) !== claim.workspaceId)
      || !withinSwarmClaimScope(claim.path, task.claimScopes ?? [])) return false;
    if (pool && holders.some(other => other !== task && (!other.workspaceId || other.workspaceId === claim.workspaceId)
        && other.writePaths.some(path => swarmWritePathsConflict(claim.path, path.normalize("NFC"))))) return false;
    workspaces.set(task, claim.workspaceId);
    const count = (counts.get(task) ?? 0) + 1;
    if (count > MAX_SWARM_TASK_CLAIMS) return false;
    counts.set(task, count);
    const seen = paths.get(claim.workspaceId) ?? new Map<string, ClaimTask>();
    const key = normalizeSwarmClaimPath(claim.path);
    if (seen.has(key)) return false;
    for (const [path, owner] of seen) {
      if (owner !== task && (key.startsWith(path + "/") || path.startsWith(key + "/"))) return false;
    }
    seen.set(key, task);
    paths.set(claim.workspaceId, seen);
  }
  return true;
}

// At most one minimal holder per requested path. Unknown local workspace provenance
// cannot prove isolation. Never return another Root's path, user text or owner ID.
export function findSwarmFileConflicts(
  board: ClaimBoard, taskId: string, paths: readonly string[], context: SwarmClaimContext,
): SwarmFileConflict[] {
  const { workspaceId, caseInsensitive, workspaceIdentity = id => id } = context;
  const sameWorkspace = (other: string) => workspaceIdentity(other) === workspaceIdentity(workspaceId);
  const pool = usesSwarmClaimLocks(board);
  const holders = pool ? swarmPoolClaimHolders(board) : board.tasks;
  const seats = holders.filter(item => item.taskId === taskId && item.workspaceId === workspaceId);
  const claimId = context.claimId ?? (seats.length === 1 ? seats[0].claimId : undefined);
  const self = (holder: ClaimTask) => holder.taskId === taskId && (!pool || holder.claimId === claimId);
  const files = board.fileClaims?.filter(file => {
    if (!pool) return file.taskId !== taskId;
    const holder = swarmFileClaimHolder(holders, file);
    return holder && !self(holder);
  });
  const conflicts: SwarmFileConflict[] = [];
  for (const requestedPath of paths) {
    const overlaps = (path: string) =>
      swarmWritePathsConflict(requestedPath, path.normalize("NFC"), caseInsensitive, context.pathTypes?.get(requestedPath));
    const held = files?.find(item => sameWorkspace(item.workspaceId) && overlaps(item.path));
    if (held) {
      conflicts.push({
        requestedPath, heldPath: held.path, ownerAgentId: held.ownerAgentId, ownerRoleId: held.roleId,
        taskId: held.taskId, attempt: held.attempt, workspaceId, source: "dynamic",
      });
      continue;
    }
    const other = holders.find(item => {
      if (self(item) || item.status === "done" || item.status === "failed") return false;
      const location = item.claimId ? item.workspaceId : context.taskWorkspaces?.get(item.taskId) ?? item.workspaceId;
      if (location && !sameWorkspace(location)) return false;
      // Distinct seats on a collaborative task require separate physical checkouts, even for disjoint writes.
      return (pool && item.taskId === taskId && !!item.claimId) || item.writePaths.some(overlaps);
    });
    if (other) {
      conflicts.push({
        requestedPath, heldPath: other.writePaths.find(overlaps) ?? "**", ownerAgentId: other.ownerAgentId, ownerRoleId: other.roleId,
        taskId: other.taskId, attempt: other.attempt, workspaceId, source: "static",
      });
      continue;
    }
    const external = context.externalHolders?.find(item =>
      item.serverId === board.serverId && sameWorkspace(item.workspaceId) && overlaps(item.path));
    if (external) {
      const { rootRef, taskId, roleId } = external;
      const safeId = (value: string) => externalId.safeParse(value).success ? value : "[REDACTED]";
      conflicts.push({ rootRef: safeId(rootRef), taskId: safeId(taskId), roleId: safeId(roleId) });
    }
  }
  return conflicts;
}
