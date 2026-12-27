import { z } from "zod";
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
}
interface ClaimBoard {
  serverId: string;
  revision: number;
  tasks: readonly ClaimTask[];
  fileClaims?: readonly SwarmFileClaim[];
}

export function withinSwarmClaimScope(path: string, scopes: readonly string[], caseInsensitive?: boolean): boolean {
  const key = normalizeSwarmClaimPath(path, caseInsensitive);
  return scopes.some(scope => {
    const prefix = normalizeSwarmClaimPath(scope, caseInsensitive);
    return key === prefix || key.startsWith(prefix + "/");
  });
}

export function validSwarmFileClaims(board: ClaimBoard): boolean {
  if (!board.fileClaims?.length) return true;
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const counts = new Map<string, number>();
  const paths = new Map<string, Map<string, string>>();
  const workspaces = new Map<string, string>();
  for (const claim of board.fileClaims) {
    const task = tasks.get(claim.taskId);
    if (!task || !SwarmClaimPathSchema.safeParse(claim.path).success
      || !SwarmClaimPathsSchema.safeParse(task.claimScopes).success
      || !["claimed", "in_progress", "blocked"].includes(task.status)
      || task.ownerAgentId !== claim.ownerAgentId || task.attempt !== claim.attempt || task.roleId !== claim.roleId
      || claim.revision > board.revision || (task.workspaceId && task.workspaceId !== claim.workspaceId)
      || (workspaces.has(task.taskId) && workspaces.get(task.taskId) !== claim.workspaceId)
      || !withinSwarmClaimScope(claim.path, task.claimScopes ?? [])) return false;
    workspaces.set(task.taskId, claim.workspaceId);
    const count = (counts.get(task.taskId) ?? 0) + 1;
    if (count > MAX_SWARM_TASK_CLAIMS) return false;
    counts.set(task.taskId, count);
    const seen = paths.get(claim.workspaceId) ?? new Map<string, string>();
    const key = normalizeSwarmClaimPath(claim.path);
    if (seen.has(key)) return false;
    for (const [path, taskId] of seen) {
      if (taskId !== claim.taskId && (key.startsWith(path + "/") || path.startsWith(key + "/"))) return false;
    }
    seen.set(key, claim.taskId);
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
  const conflicts: SwarmFileConflict[] = [];
  for (const requestedPath of paths) {
    const overlaps = (path: string) =>
      swarmWritePathsConflict(requestedPath, path.normalize("NFC"), caseInsensitive, context.pathTypes?.get(requestedPath));
    const held = board.fileClaims?.find(item => item.taskId !== taskId && sameWorkspace(item.workspaceId) && overlaps(item.path));
    if (held) {
      conflicts.push({
        requestedPath, heldPath: held.path, ownerAgentId: held.ownerAgentId, ownerRoleId: held.roleId,
        taskId: held.taskId, attempt: held.attempt, workspaceId, source: "dynamic",
      });
      continue;
    }
    const other = board.tasks.find(item => {
      if (item.taskId === taskId || item.status === "done" || item.status === "failed") return false;
      const location = context.taskWorkspaces?.get(item.taskId) ?? item.workspaceId;
      return (!location || sameWorkspace(location)) && item.writePaths.some(overlaps);
    });
    if (other) {
      conflicts.push({
        requestedPath, heldPath: other.writePaths.find(overlaps)!, ownerAgentId: other.ownerAgentId, ownerRoleId: other.roleId,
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
