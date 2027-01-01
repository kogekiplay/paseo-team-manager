import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { detectSensitiveSwarmSecret, type SwarmTask, type SwarmRunStatus } from "../shared/swarm-board.ts";
import {
  isSwarmLockActive, MAX_SWARM_FILE_CLAIMS, MAX_SWARM_TASK_CLAIMS, swarmFileClaimHolder, swarmPoolClaimHolders,
  usesSwarmClaimLocks, type SwarmClaimContext as BoardClaimContext, type SwarmExternalHolder,
  type SwarmFileClaim, type SwarmFileConflict, type SwarmLockClaim,
} from "../shared/swarm-claims.ts";
import { SWARM_POOL_PROTOCOL_VERSION } from "../shared/swarm-mode.ts";
import { normalizeSwarmWritePath, swarmWritePathsConflict, type SwarmPathType } from "../shared/swarm-plan.ts";
import type { SwarmReservationLedger } from "../shared/swarm-capacity.ts";
import type { SwarmDispatchJob } from "../shared/swarm-runtime-state.ts";
import type { HostPaseoApi } from "./paseo-types.ts";

export const MAX_WORKSPACE_CLAIM_ACQUIRE_ATTEMPTS = 12;

export type { SwarmExternalHolder, SwarmFileClaim, SwarmFileConflict };

export type SwarmClaimContext = BoardClaimContext &
  Required<Pick<BoardClaimContext, "workspaceIdentity" | "externalHolders" | "indexAvailable">>;

type ClaimTask = Pick<SwarmTask, "taskId" | "roleId" | "ownerAgentId" | "workspaceId"
  | "attempt" | "status" | "writePaths">
  & Partial<Pick<SwarmTask, "isolation" | "awaitingRedispatch" | "parentTaskId" | "allowLeadSpawn" | "claimMode" | "claimScopes">>
  & { exclusiveWorkspace?: boolean; claimId?: string; slotAttempt?: number };

export interface WorkspaceClaimRoot {
  serverId: string;
  rootCommanderId: string;
  corrupted?: boolean;
  /** Trusted inherited workspace for tasks without their own workspaceId. */
  workspaceId?: string;
  reservations?: SwarmReservationLedger;
  dispatchJobs?: readonly SwarmDispatchJob[];
  board: {
    runId?: string;
    generation?: number;
    status: SwarmRunStatus;
    tasks: readonly ClaimTask[];
    poolProtocol?: number;
    claims?: readonly SwarmLockClaim[];
    fileClaims?: readonly Omit<SwarmFileClaim, "claimedAtMs" | "revision">[];
    returnedWorktrees?: readonly { taskId: string; attempt: number; ownerAgentId: string; workspaceId?: string }[];
  };
}

/** The store, lifecycle commits and cold recovery all use this idempotent projection. */
export function projectWorkspaceClaimRoot(root: WorkspaceClaimRoot): WorkspaceClaimRoot {
  const { serverId, rootCommanderId, workspaceId, board } = root;
  const pool = usesSwarmClaimLocks(board);
  const current = (item: { rootCommanderId: string; runId: string; generation: number }) =>
    item.rootCommanderId === rootCommanderId && item.runId === board.runId && item.generation === board.generation;
  const holders = pool ? swarmPoolClaimHolders(board) : board.tasks;
  const tasks = holders.map((source): ClaimTask => {
    // Never include task versions, progress or handoff text in the claim identity.
    const { taskId, roleId, ownerAgentId, attempt, status, writePaths, parentTaskId, isolation,
      allowLeadSpawn, awaitingRedispatch, exclusiveWorkspace: exclusive } = source;
    const task: ClaimTask = {
      taskId, roleId, ownerAgentId, workspaceId: source.workspaceId, attempt, status, writePaths,
      parentTaskId, isolation, allowLeadSpawn, awaitingRedispatch, exclusiveWorkspace: exclusive,
    };
    // One task can own multiple checkouts. Its tickets cannot override an
    // individual seat's verified workspace or slot-specific paths.
    if (pool && source.claimId) {
      if (!source.workspaceId || !source.ownerAgentId || !source.slotAttempt ||
          (source.claimMode === "collaborative" && isolation !== "worktree" &&
            (writePaths.length || source.claimScopes?.length))) throw new Error("INVALID_CLAIM");
      return { ...task, claimId: source.claimId, slotAttempt: source.slotAttempt,
        exclusiveWorkspace: !!exclusive || isolation === "worktree" };
    }
    if (task.awaitingRedispatch) return { ...task, workspaceId: null, writePaths: [] };
    const tickets = root.reservations?.filter(item => current(item) && item.taskId === task.taskId &&
      (item.taskAttempt ?? 1) === task.attempt && (item.status === "bound" || item.status === "reserved")) ?? [];
    const attempts = root.dispatchJobs?.filter(job => current(job) && job.serverId === serverId &&
      job.taskId === task.taskId && job.attempt === task.attempt) ?? [];
    const jobs = attempts.filter(job => !["failed", "cancelled", "manual"].includes(job.phase));
    if (task.status === "pending" && attempts.length && !tickets.length && !jobs.length) {
      return { ...task, workspaceId: null, writePaths: [] };
    }
    const targets = new Set([task.workspaceId, ...tickets.flatMap(ticket => [ticket.consumedWorkspaceId, ticket.targetWorkspaceId]),
      ...jobs.map(job => job.targetWorkspaceId)].filter((id): id is string => !!id));
    if (targets.size > 1) throw new Error("AMBIGUOUS_WORKSPACE");
    const target = [...targets][0];
    if (task.isolation !== "worktree") return { ...task, workspaceId: target ?? tickets[0]?.workspaceId ?? workspaceId ?? null };
    // An unprovisioned, independent worktree has no footprint in its parent's checkout.
    const exclusiveWorkspace = !!task.exclusiveWorkspace || !!tickets.length ||
      jobs.some(job => job.phase !== "started") || (task.status !== "done" && task.status !== "failed");
    return target ? { ...task, workspaceId: target, exclusiveWorkspace } : { ...task, workspaceId: null, writePaths: [] };
  });
  const fileClaims = board.fileClaims?.flatMap(file => {
    const { workspaceId, path, taskId, attempt, ownerAgentId, roleId } = file;
    const holder = pool ? swarmFileClaimHolder(tasks, file) : undefined;
    if (pool && !holder) {
      // Only a known terminal binding proves that this lock was released.
      const closed = board.claims?.some(c => !isSwarmLockActive(c.status) && c.taskId === taskId &&
        c.taskAttempt === attempt && c.agentId === ownerAgentId && c.workspaceId === workspaceId &&
        (!file.claimId || file.claimId === c.claimId) && (file.slotAttempt === undefined || file.slotAttempt === c.slotAttempt));
      if (closed) return [];
      throw new Error("INVALID_CLAIM");
    }
    return [{ workspaceId, path, taskId, attempt, ownerAgentId, roleId,
      ...(holder?.claimId && { claimId: holder.claimId, slotAttempt: holder.slotAttempt }) }];
  });
  const returnedWorktrees = board.returnedWorktrees?.map(({ taskId, attempt, ownerAgentId, workspaceId }) =>
    ({ taskId, attempt, ownerAgentId, workspaceId }));
  // A returned checkout can outlive every live seat. Retain only the task
  // identity needed to attribute its exclusive lock, never the queued paths.
  if (pool) for (const tree of returnedWorktrees ?? []) {
    if (tasks.some(task => task.taskId === tree.taskId)) continue;
    const source = board.tasks.find(task => task.taskId === tree.taskId);
    if (!source) throw new Error("UNVERIFIED_RETURNED_WORKTREE");
    tasks.push({ taskId: tree.taskId, roleId: source.roleId, attempt: tree.attempt,
      ownerAgentId: null, workspaceId: null, writePaths: [], status: "done" });
  }
  return { serverId, rootCommanderId, workspaceId, ...(root.corrupted && { corrupted: true }), board: {
    ...(pool && { poolProtocol: board.poolProtocol ?? SWARM_POOL_PROTOCOL_VERSION }),
    status: board.status === "completed" ? "completed" : "active", tasks, fileClaims, returnedWorktrees,
  } };
}

export function workspaceClaimDigest(root: WorkspaceClaimRoot) {
  return createHash("sha256").update(JSON.stringify(projectWorkspaceClaimRoot(root))).digest("hex");
}

export function workspaceClaimIds(root: WorkspaceClaimRoot): string[] {
  const { board } = projectWorkspaceClaimRoot(root);
  const ids = new Set<string>();
  for (const task of board.tasks) {
    if (task.workspaceId && (task.claimId || task.exclusiveWorkspace ||
        (task.status !== "done" && task.status !== "failed" && task.writePaths.length))) ids.add(task.workspaceId);
  }
  for (const claim of board.fileClaims ?? []) ids.add(claim.workspaceId);
  for (const tree of board.returnedWorktrees ?? []) if (tree.workspaceId) ids.add(tree.workspaceId);
  return [...ids];
}
type Workspace = NonNullable<Awaited<ReturnType<ReturnType<HostPaseoApi["workspaces"]["ref"]>["refresh"]>>>;
export interface WorkspaceClaimPorts {
  loadRoots(serverId: string): Promise<{ complete: boolean; roots: readonly WorkspaceClaimRoot[]; version?: string; rootDigests?: ReadonlyMap<string, string> }>;
  resolveWorkspace(serverId: string, workspaceId: string): Promise<Pick<Workspace, "id" | "workspaceDirectory"> | null>;
  retireArchivedMissingWorkspaceRoot?(serverId: string, root: WorkspaceClaimRoot, workspaceId: string): Promise<boolean>;
  caseInsensitive?: boolean;
}
export interface WorkspaceClaimScope {
  serverId: string;
  rootCommanderId: string;
  workspaceIds: readonly string[];
}

type ClaimFailure =
  | { ok: false; code: "CLAIM_INDEX_UNAVAILABLE" | "INVALID_CLAIM_PATH" }
  | { ok: false; code: "FILE_CLAIM_CONFLICT"; conflicts: SwarmFileConflict[] };
const localPublication = Symbol("localPublication");
type Published = {
  ok: boolean;
  committedOnDisk?: boolean;
  [localPublication]?: { serverId: string; rootCommanderId: string; digest: string | undefined };
};
export interface WorkspaceClaimLease {
  /** Private input for the board's conflict check. Only SwarmFileConflict may leave this transaction. */
  claimContext(workspaceId: string): SwarmClaimContext;
  pathTypes(workspaceId: string, paths: readonly string[]): Promise<Map<string, SwarmPathType>>;
  commit<T extends Published>(candidate: WorkspaceClaimRoot, persist: () => Promise<T>): Promise<T | ClaimFailure>;
}

interface Location {
  directory: string;
  registeredPath: string;
  key: string;
  ancestors: ReadonlySet<string>;
}
async function directoryKey(serverId: string, directory: string) {
  const info = await lstat(directory, { bigint: true });
  if (!info.isDirectory() || !info.ino) throw new Error("UNVERIFIED_WORKSPACE");
  return JSON.stringify([serverId, String(info.dev), String(info.ino)]);
}

interface Entry {
  workspaceId: string;
  key: string;
  location: Location;
  exclusive: boolean;
  inheritedFrom?: ClaimTask;
  path: string;
  pathType: SwarmPathType;
  source: "dynamic" | "static";
  taskId: string;
  roleId: string;
  ownerAgentId: string | null;
  attempt: number;
  claimId?: string;
  slotAttempt?: number;
}

function sameHolder(left: Entry, right: Entry) {
  return left.taskId === right.taskId && left.attempt === right.attempt
    && left.claimId === right.claimId && left.slotAttempt === right.slotAttempt
    && (!left.claimId || (left.ownerAgentId === right.ownerAgentId && left.roleId === right.roleId));
}

class Index extends Map<string, Entry[]> {
  readonly version?: string;
  readonly hasRootDigests: boolean;
  readonly recoveredAtEpoch: number;

  constructor(snapshot: Awaited<ReturnType<WorkspaceClaimPorts["loadRoots"]>>, epoch: number) {
    super();
    this.version = snapshot.version;
    this.hasRootDigests = snapshot.rootDigests !== undefined;
    this.recoveredAtEpoch = epoch;
  }
}

// A failed scan discards the physical index, never the last verified holders or
// the record of a local rename in progress. This includes Roots cold to SwarmStore.
class ServerClaims {
  readonly trustedRootDigests = new Map<string, string>();
  readonly publishing = new Map<string, Promise<void>>();
  localWriteEpoch = 0;
  pending?: Promise<Index>;
  current?: Index;

  invalidate(pending: Promise<Index>) {
    if (this.pending !== pending) return;
    this.pending = undefined;
    this.current = undefined;
  }

  publish(rootId: string, digest: string | undefined, entries: Entry[]) {
    if (entries.length) this.current?.set(rootId, entries);
    else this.current?.delete(rootId);
    this.trust(rootId, digest);
  }

  trust(rootId: string, digest: string | undefined) {
    if (digest) this.trustedRootDigests.set(rootId, digest);
    else this.trustedRootDigests.delete(rootId);
  }
}

function retainedDigest(root: WorkspaceClaimRoot) {
  return root.board.status === "completed" && !root.board.returnedWorktrees?.length
    ? undefined : workspaceClaimDigest(root);
}

// Only the snapshot published by this process can advance trust after a failed
// rollback. Keep that evidence private to the result, outside the tool response.
export function committedWriteFailure(root: WorkspaceClaimRoot) {
  const result = { ok: false, code: "WRITE_FAILED", committedOnDisk: true } as const;
  return Object.defineProperty(result, localPublication, {
    value: { serverId: root.serverId, rootCommanderId: root.rootCommanderId, digest: retainedDigest(root) },
  });
}

const retryAcquisition = Symbol("retryAcquisition");

function commonPaths(left: Entry, right: Entry) {
  if (!related(left.location, right.location)) return;
  const base = left.location.ancestors.has(right.key) ? right.location : left.location;
  const path = (entry: Entry) => {
    if (entry.key === base.key) return entry.path;
    const prefix = relative(base.directory, entry.location.directory).split(sep).join("/");
    return prefix.startsWith("../") || isAbsolute(prefix) ? "**" : prefix + "/" + entry.path;
  };
  return [path(left), path(right)] as const;
}

async function physicalLocation(serverId: string, registeredPath: string): Promise<Location> {
  const directory = await realpath(registeredPath);
  const key = await directoryKey(serverId, directory);
  const ancestors = new Set([key]);
  let current = directory;
  while (dirname(current) !== current) {
    current = dirname(current);
    ancestors.add(await directoryKey(serverId, current));
  }
  return { key, directory, registeredPath, ancestors };
}

function related(a: Location, b: Location) {
  return a.ancestors.has(b.key) || b.ancestors.has(a.key);
}

// Before locking only external holders can trigger rediscovery. At commit
// recheck the caller too, using only local evidence under the gates.
async function verifyPhysicalLocations(
  serverId: string, index: Index, locations: Map<string, Location>, externalTo?: string,
) {
  const targets = [...locations.values()];
  const check = new Set<Location>(externalTo === undefined ? targets : []);
  for (const [holder, entries] of index) {
    if (holder === externalTo) continue;
    for (const entry of entries) {
      if (entry.exclusive || targets.some(target => related(target, entry.location))) check.add(entry.location);
    }
  }
  for (const location of check) {
    if (await realpath(location.registeredPath) !== location.directory ||
        await directoryKey(serverId, location.directory) !== location.key) throw new Error("UNVERIFIED_WORKSPACE");
  }
}

function overlapsCheckout(checkout: Location, entry: Entry, caseInsensitive?: boolean) {
  if (entry.location.ancestors.has(checkout.key)) return true;
  if (!checkout.ancestors.has(entry.key)) return false;
  if (entry.exclusive) return true;
  // A file in an ancestor workspace conflicts only if it covers this subtree.
  const subtree = relative(entry.location.directory, checkout.directory).split(sep).join("/");
  return subtree.startsWith("../") || isAbsolute(subtree) ||
    swarmWritePathsConflict(subtree, entry.path, caseInsensitive, "directory", entry.pathType);
}

const unavailable = (): ClaimFailure => ({ ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
class InvalidPath extends Error {}

function normalized(raw: string, literal: boolean) {
  if (!raw || raw.length > 1024 || raw.trim() !== raw || /[\\:\p{Cc}\p{Cs}\p{Bidi_Control}<>|"]/u.test(raw)
      || (literal && /[*?[\]{}]/.test(raw)) || detectSensitiveSwarmSecret(raw)
      || raw.startsWith("/") || raw.split("/").includes("..")) throw new InvalidPath();
  let path;
  try {
    path = normalizeSwarmWritePath(raw.normalize("NFC"), false);
  } catch {
    throw new InvalidPath();
  }
  if (path.split("/").some(part => /[. ]$/.test(part) || /^(?:\.git|paseo-team-manager\.data)$/i.test(part)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(part))
      || /(?:^|\/)plugin-data\/paseo-team-manager(?:\/|$)/i.test(path)) throw new InvalidPath();
  return path;
}

async function checkedPath(directory: string, raw: string, literal: boolean) {
  const path = normalized(raw, literal);
  let current = directory;
  let pathType: SwarmPathType = "unknown";
  for (const part of path.split("/")) {
    pathType = "unknown";
    if (!literal && /[*?]/.test(part)) break;
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new InvalidPath();
      if (info.isDirectory()) pathType = "directory";
      if (info.isFile()) pathType = "file";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw new InvalidPath();
    }
  }
  return { path, pathType };
}

function publicRef(value: string) {
  return /^[\p{L}\p{N}_.@-]{1,256}$/u.test(value) && !detectSensitiveSwarmSecret(value)
    ? value : null;
}

function externalHolder(root: string, entry: Entry): SwarmExternalHolder {
  const rootRef = createHash("sha256").update(JSON.stringify([entry.key, root])).digest("hex").slice(0, 24);
  return { rootRef, taskId: publicRef(entry.taskId) ?? "[REDACTED]", roleId: publicRef(entry.roleId) ?? "[REDACTED]" };
}

// Only the physical workspace and the claim itself are stable. A path may change type
// without any board operation, so refresh external entries under the same workspace gates.
async function refreshExternalPaths(index: Index, root: string, locations: Map<string, Location>) {
  const targets = [...locations.values()];
  for (const [holder, entries] of index) {
    if (holder === root) continue;
    for (const entry of entries) {
      if (entry.exclusive || !targets.some(target => related(target, entry.location))) continue;
      const { directory } = entry.location;
      try {
        entry.pathType = (await checkedPath(directory, entry.path, entry.source === "dynamic")).pathType;
      } catch {
        entry.pathType = "unknown";
      }
    }
  }
}

function findConflicts(
  requested: Entry[], index: Index, root: string, caseInsensitive: boolean | undefined, restoring = false,
) {
  const conflicts: SwarmFileConflict[] = [];
  const earlier: Entry[] = [];
  for (const item of requested) {
    function overlaps(held: Entry) {
      if (held.exclusive) return overlapsCheckout(held.location, item, caseInsensitive);
      if (item.exclusive) return overlapsCheckout(item.location, held, caseInsensitive);
      const paths = commonPaths(item, held);
      return !!paths && swarmWritePathsConflict(paths[0], paths[1], caseInsensitive, item.pathType, held.pathType);
    }
    // A Lead can delegate within its own checkout. Ordinary file reservations
    // still conflict, and this exemption never crosses a Root or an attempt.
    const delegated = (parent: Entry, child: Entry) => parent.exclusive && !child.exclusive &&
      parent.taskId === child.inheritedFrom?.taskId && parent.attempt === child.inheritedFrom.attempt &&
      parent.claimId === child.inheritedFrom.claimId;
    const own = earlier.find(held => !sameHolder(held, item) &&
      !delegated(held, item) && !delegated(item, held) && overlaps(held));
    earlier.push(item);
    if (own) {
      conflicts.push({
        requestedPath: item.path, heldPath: own.path, workspaceId: item.workspaceId,
        ownerAgentId: own.ownerAgentId, ownerRoleId: publicRef(own.roleId),
        taskId: publicRef(own.taskId), attempt: own.attempt, source: own.source,
      });
    } else {
      for (const [holder, entries] of index) {
        if (holder === root) continue;
        // v0.17 allowed different Roots to publish overlapping static reservations.
        const other = entries.find(held => (!restoring || held.claimId || item.claimId || held.exclusive || item.exclusive ||
          held.source !== "static" || item.source !== "static") && overlaps(held));
        if (other) {
          conflicts.push(externalHolder(holder, other));
          break;
        }
      }
    }
    if (conflicts.length === 16) break;
  }
  return conflicts;
}

export class WorkspaceClaimCoordinator {
  private readonly ports: WorkspaceClaimPorts;
  private readonly servers = new Map<string, ServerClaims>();
  private readonly gates = new Map<string, { done: Promise<void>; location?: Location }>();
  private readonly lock = new AsyncLocalStorage<{ active: boolean }>();

  constructor(ports: WorkspaceClaimPorts) {
    this.ports = ports;
  }

  private serverClaims(serverId: string) {
    let claims = this.servers.get(serverId);
    if (!claims) {
      claims = new ServerClaims();
      this.servers.set(serverId, claims);
    }
    return claims;
  }

  isWorkspaceLockHeld() {
    return !!this.lock.getStore()?.active;
  }

  private async resolveLocation(serverId: string, workspaceId: string): Promise<Location | null> {
    if (!workspaceId) throw new Error("UNVERIFIED_WORKSPACE");
    const workspace = await this.ports.resolveWorkspace(serverId, workspaceId);
    if (workspace === null) return null;
    if (workspace?.id !== workspaceId || !isAbsolute(workspace.workspaceDirectory)) {
      throw new Error("UNVERIFIED_WORKSPACE");
    }
    return physicalLocation(serverId, workspace.workspaceDirectory);
  }

  async location(serverId: string, workspaceId: string): Promise<Location> {
    const location = await this.resolveLocation(serverId, workspaceId);
    if (!location) throw new Error("UNVERIFIED_WORKSPACE");
    return location;
  }

  async verifyCheckout(
    serverId: string, workspaceId: string, cwd: string | null | undefined, protectedIds: ReadonlySet<string>,
    targetDirectory?: string, inherited = targetDirectory == null,
  ) {
    if (!cwd || !isAbsolute(cwd) || (targetDirectory != null && !isAbsolute(targetDirectory))) {
      throw new Error("UNVERIFIED_WORKSPACE");
    }
    const target = targetDirectory == null ? await this.location(serverId, workspaceId)
      : await physicalLocation(serverId, targetDirectory);
    // Check physical ancestry up to the filesystem root, including protected checkouts
    // that contain the target, or are themselves nested inside it.
    const actual = await physicalLocation(serverId, cwd);
    if (!actual.ancestors.has(target.key)) throw new Error("UNVERIFIED_WORKSPACE");
    for (const id of protectedIds) {
      const location = await this.location(serverId, id);
      // Inherited checkout roots can contain an isolated subtree. Their file
      // claims are checked against that subtree individually at commit.
      if (actual.ancestors.has(location.key) || (!inherited && related(target, location))) {
        throw new Error("Protected Swarm worktree");
      }
    }
    return { checkoutKey: target.key, directoryKey: actual.key };
  }

  private async entries(snapshot: WorkspaceClaimRoot, locations: Map<string, Location>) {
    if (snapshot.corrupted || !snapshot.rootCommanderId) throw new Error("INVALID_ROOT");
    const root = projectWorkspaceClaimRoot(snapshot);
    const result: Entry[] = [];
    const tasks = new Map<string, ClaimTask>();
    const seats = new Map<string, ClaimTask>();
    for (const task of root.board.tasks) {
      const previous = tasks.get(task.taskId);
      if (previous && (!previous.claimId || !task.claimId)) throw new Error("INVALID_ROOT");
      tasks.set(task.taskId, task);
      if (!task.claimId) continue;
      if (seats.has(task.claimId) || root.board.status === "completed") throw new Error("INVALID_CLAIM");
      seats.set(task.claimId, task);
    }
    const claims = root.board.fileClaims ?? [];
    const perHolder = new Map<ClaimTask, number>();
    const claimed = new Set<string>();
    if (claims.length > MAX_SWARM_FILE_CLAIMS) throw new Error("INVALID_ROOT");
    const active = (task: ClaimTask) => task.status !== "done" && task.status !== "failed";
    const add = async (task: ClaimTask, workspaceId: string | undefined, raw: string, source: Entry["source"], exclusive = false) => {
      if (!workspaceId) throw new Error("UNVERIFIED_WORKSPACE");
      const location = locations.get(workspaceId);
      if (!location) throw new Error("UNLOCKED_WORKSPACE");
      const { path, pathType } = await checkedPath(location.directory, raw, source === "dynamic");
      const { taskId, roleId, ownerAgentId, attempt, claimId, slotAttempt } = task;
      if (source === "dynamic") {
        const fold = this.ports.caseInsensitive ?? (process.platform === "darwin" || process.platform === "win32");
        const key = JSON.stringify([location.key, fold ? path.toLowerCase().normalize("NFC") : path]);
        const count = (perHolder.get(task) ?? 0) + 1;
        if (claimed.has(key) || count > MAX_SWARM_TASK_CLAIMS) throw new Error("INVALID_CLAIM");
        perHolder.set(task, count);
        claimed.add(key);
      }
      const inheritedFrom = task.parentTaskId && task.isolation === "inherit" ? root.board.tasks.find(parent =>
        parent.taskId === task.parentTaskId && parent.allowLeadSpawn && parent.workspaceId === workspaceId) : undefined;
      result.push({ workspaceId, key: location.key, location, exclusive, inheritedFrom,
        path, pathType, source, taskId, roleId, ownerAgentId, attempt, claimId, slotAttempt });
    };
    for (const claim of claims) {
      const task = claim.claimId ? seats.get(claim.claimId) : tasks.get(claim.taskId);
      if (!task || !isSwarmLockActive(task.status)
          || !task.ownerAgentId || task.ownerAgentId !== claim.ownerAgentId
          || task.attempt !== claim.attempt || task.roleId !== claim.roleId || root.board.status === "completed"
          || (task.workspaceId && task.workspaceId !== claim.workspaceId)) throw new Error("INVALID_CLAIM");
      await add(task, claim.workspaceId, claim.path, "dynamic");
    }
    if (root.board.status !== "completed") {
      for (const task of root.board.tasks) {
        if (task.exclusiveWorkspace && task.workspaceId) await add(task, task.workspaceId, "**", "static", true);
        if (!active(task)) continue;
        for (const path of task.writePaths) await add(task, task.workspaceId ?? root.workspaceId, path, "static");
      }
    }
    for (const tree of root.board.returnedWorktrees ?? []) {
      const task = tasks.get(tree.taskId);
      if (!task || !tree.workspaceId) throw new Error("UNVERIFIED_RETURNED_WORKTREE");
      await add({ ...task, attempt: tree.attempt, ownerAgentId: tree.ownerAgentId, claimId: undefined, slotAttempt: undefined },
        tree.workspaceId, "**", "static", true);
    }
    return result;
  }

  private async recover(serverId: string, claims: ServerClaims, callerRootId: string) {
    // A disjoint lease may still be settling after another lease invalidated the index.
    const outstanding = [...this.gates].filter(([key]) => JSON.parse(key)[0] === serverId);
    await Promise.all(outstanding.map(([, gate]) => gate.done));
    const retired = new Set<string>();
    const maxRetirements = 256;
    rebuild: for (let attempt = 0; attempt < MAX_WORKSPACE_CLAIM_ACQUIRE_ATTEMPTS; attempt++) {
      if (claims.publishing.size) {
        await Promise.all(claims.publishing.values());
        if (claims.publishing.size) continue;
      }
      const epoch = claims.localWriteEpoch;
      const snapshot = await this.ports.loadRoots(serverId);
      if (claims.localWriteEpoch !== epoch) continue;
      if (!snapshot.complete) throw new Error("INCOMPLETE_INDEX");
      const index = new Index(snapshot, epoch);
      const digests = new Map<string, string>();
      for (const root of snapshot.roots) {
        if (root.serverId !== serverId || root.corrupted || !root.rootCommanderId || digests.has(root.rootCommanderId)) {
          throw new Error("INVALID_ROOT");
        }
        digests.set(root.rootCommanderId, workspaceClaimDigest(root));
      }
      for (const [id, trusted] of claims.trustedRootDigests) {
        if (digests.get(id) !== trusted) throw new Error("STALE_INDEX");
      }
      const locations = new Map<string, Location>();
      for (const root of snapshot.roots) {
        for (const id of workspaceClaimIds(root)) {
          const key = JSON.stringify([root.rootCommanderId, id]);
          if (retired.has(key)) throw new Error("UNVERIFIED_WORKSPACE");
          if (locations.has(id)) continue;
          const location = await this.resolveLocation(serverId, id);
          if (location) {
            locations.set(id, location);
            continue;
          }
          if (claims.localWriteEpoch !== epoch) continue rebuild;
          if (root.rootCommanderId === callerRootId || retired.size >= maxRetirements ||
              await this.ports.retireArchivedMissingWorkspaceRoot?.(serverId, root, id).catch(() => false) !== true) {
            throw new Error("UNVERIFIED_WORKSPACE");
          }
          // Each distinct retirement makes bounded progress. Reserve the retry budget for conflicting writes.
          retired.add(key);
          attempt--;
          continue rebuild;
        }
        const entries = await this.entries(root, locations);
        if (findConflicts(entries, index, root.rootCommanderId, this.ports.caseInsensitive, true).length) {
          throw new Error("AMBIGUOUS_INDEX");
        }
        if (entries.length) index.set(root.rootCommanderId, entries);
      }
      // Workspace resolution also yields. Publish only a complete, stable recovery.
      if (claims.localWriteEpoch !== epoch) continue;
      for (const [id, digest] of digests) claims.trustedRootDigests.set(id, digest);
      claims.current = index;
      return index;
    }
    throw new Error("INCOMPLETE_INDEX");
  }

  // Track the entire marker/rename window, even before the first index exists.
  // Waiting for the index here would deadlock a recovery waiting for the write.
  trackLocalWrite(previous: WorkspaceClaimRoot | undefined, next: WorkspaceClaimRoot) {
    const { serverId, rootCommanderId } = next;
    const claims = this.serverClaims(serverId);
    claims.localWriteEpoch++;
    const previousWrite = claims.publishing.get(rootCommanderId);
    // A lease publishes its own entries and digest on successful commit.
    if (previousWrite && this.isWorkspaceLockHeld()) return;
    const prior = previous && !previous.corrupted ? retainedDigest(previous) : undefined;
    const digest = retainedDigest(next);
    if (prior === digest && !previous?.corrupted) return;
    let finish!: (committed: boolean) => void;
    const written = new Promise<boolean>(resolve => { finish = resolve; });
    const update = written.then(async committed => {
      if (previousWrite) await previousWrite;
      if (!committed) return;
      // A successful reset of a quarantined Root explicitly retires its old claims.
      if (!previous?.corrupted && claims.trustedRootDigests.get(rootCommanderId) !== prior) return;
      if (!claims.current) {
        claims.publish(rootCommanderId, digest, []);
        return;
      }
      // Store-only writes can shrink the physical footprint. Only a lease may grow it.
      const held = claims.current.get(rootCommanderId) ?? [];
      const locations = new Map(held.map(entry => [entry.workspaceId, entry.location]));
      const entries = await this.entries(next, locations);
      if (!entries.every(entry => held.some(old => old.key === entry.key && old.path === entry.path &&
        sameHolder(old, entry) && old.source === entry.source &&
        old.exclusive === entry.exclusive))) return;
      claims.publish(rootCommanderId, digest, entries);
    }).catch(() => {
      // Leave the previous digest in place. The next verification will fence the change.
    }).finally(() => {
      if (claims.publishing.get(rootCommanderId) === update) claims.publishing.delete(rootCommanderId);
    });
    claims.publishing.set(rootCommanderId, update);
    return finish;
  }

  private async verify(serverId: string, claims: ServerClaims, index: Index) {
    if (!index.version && !index.hasRootDigests) return;
    // A disjoint local publication can straddle readdir/read/rename. Only compare
    // a stable scan, never adopt another Root's digest from an untrusted scan.
    for (;;) {
      if (claims.publishing.size) {
        await Promise.all(claims.publishing.values());
        continue;
      }
      const epoch = claims.localWriteEpoch;
      const check = await this.ports.loadRoots(serverId);
      if (claims.localWriteEpoch !== epoch) continue;
      if (!check.complete || (index.version && !check.version) || (index.hasRootDigests && !check.rootDigests)) {
        throw new Error("INCOMPLETE_INDEX");
      }
      const digests = check.rootDigests ?? new Map(check.roots.map(root => [root.rootCommanderId, workspaceClaimDigest(root)]));
      if (digests.size !== check.roots.length || digests.size !== claims.trustedRootDigests.size ||
          (epoch === index.recoveredAtEpoch && check.version !== index.version) ||
          [...digests].some(([id, digest]) => claims.trustedRootDigests.get(id) !== digest)) throw new Error("STALE_INDEX");
      return;
    }
  }

  // Queue the entire sorted set synchronously. No transaction waits while holding a subset.
  private async locked<T>(keys: string[], locations: Map<string, Location>, operation: () => Promise<T>) {
    const physical = new Map([...locations.values()].map(location => [location.key, location]));
    const previous = new Set<Promise<void>>();
    for (const [key, gate] of this.gates) {
      if (keys.includes(key) || (gate.location && [...physical.values()].some(item => related(item, gate.location!)))) {
        previous.add(gate.done);
      }
    }
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    for (const key of keys) this.gates.set(key, { done, location: physical.get(key) });
    const scope = { active: true };
    try {
      await Promise.all(previous);
      return await this.lock.run(scope, operation);
    } finally {
      scope.active = false;
      release();
      for (const key of keys) if (this.gates.get(key)?.done === done) this.gates.delete(key);
    }
  }

  /** Acquire these gates before withRootLock. commit receives the whole next Root while inside that lock. */
  async withWorkspaceLocks<T>(scope: WorkspaceClaimScope, operation: (lease: WorkspaceClaimLease) => Promise<T>):
    Promise<T | ClaimFailure> {
    // A sibling may publish while we wait for its gates. Only repeat discovery
    // before the caller's operation has started, always outside those gates.
    for (let attempt = 0; attempt < MAX_WORKSPACE_CLAIM_ACQUIRE_ATTEMPTS; attempt++) {
      const result = await this.acquire(scope, operation);
      if (result !== retryAcquisition) return result;
    }
    return unavailable();
  }

  private async acquire<T>(scope: WorkspaceClaimScope, operation: (lease: WorkspaceClaimLease) => Promise<T>):
    Promise<T | ClaimFailure | typeof retryAcquisition> {
    const { serverId, rootCommanderId } = scope;
    if (!serverId || !rootCommanderId || this.isWorkspaceLockHeld()) return unavailable();
    const claims = this.serverClaims(serverId);
    const pending = claims.pending ??= this.recover(serverId, claims, rootCommanderId);
    let index: Index;
    try {
      index = await pending;
      await this.verify(serverId, claims, index);
    } catch {
      claims.invalidate(pending);
      return unavailable();
    }
    const locations = new Map<string, Location>();
    const workspaceIds = new Set(scope.workspaceIds);
    // A sibling may have acquired another seat since the caller read the
    // board. Include that checkout before queuing the entire physical gate set.
    for (const entry of index.get(rootCommanderId) ?? []) {
      if (entry.claimId) workspaceIds.add(entry.workspaceId);
    }
    try {
      for (const id of workspaceIds) locations.set(id, await this.location(serverId, id));
    } catch {
      return unavailable();
    }
    try {
      await verifyPhysicalLocations(serverId, index, locations, rootCommanderId);
    } catch {
      // A deleted checkout leaves the snapshot digest intact. Only recovery
      // can verify its absence with the host and retire an archived holder.
      claims.invalidate(pending);
      return retryAcquisition;
    }
    const keys = new Set([...locations.values()].map(location => location.key));
    for (const entry of index.get(rootCommanderId) ?? []) keys.add(entry.key);
    keys.add(JSON.stringify([serverId, rootCommanderId]));
    return this.locked<T | ClaimFailure | typeof retryAcquisition>([...keys].sort(), locations, async () => {
      if (claims.pending !== pending) return unavailable();
      if (index.get(rootCommanderId)?.some(entry => !keys.has(entry.key) ||
          (entry.claimId && !locations.has(entry.workspaceId)))) return retryAcquisition;
      for (const entries of index.values()) {
        for (const entry of entries) {
          const current = locations.get(entry.workspaceId);
          if (current && current.key !== entry.key) {
            claims.invalidate(pending);
            return unavailable();
          }
        }
      }
      let active = true;
      const claimContext = (workspaceId: string): SwarmClaimContext => {
        const location = locations.get(workspaceId);
        const indexAvailable = active && !!location && claims.pending === pending;
        const externalHolders = [];
        if (indexAvailable) {
          for (const [holder, entries] of index) {
            if (holder === rootCommanderId) continue;
            for (const entry of entries) {
              if (entry.key === location.key || (entry.exclusive && related(entry.location, location)) ||
                  entry.location.ancestors.has(location.key)) {
                const prefix = relative(location.directory, entry.location.directory).split(sep).join("/");
                const path = entry.key === location.key || location.ancestors.has(entry.key) ? entry.path :
                  entry.exclusive ? prefix : prefix + "/" + entry.path;
                externalHolders.push({ ...externalHolder(holder, entry), serverId, workspaceId, path, source: entry.source });
              }
            }
          }
        }
        return {
          workspaceId, indexAvailable, externalHolders, caseInsensitive: this.ports.caseInsensitive,
          workspaceIdentity: id => locations.get(id)?.key ?? location?.key ?? "",
        };
      };
      const commit = async <R extends Published>(candidate: WorkspaceClaimRoot, persist: () => Promise<R>) => {
        if (!active || candidate.serverId !== serverId || candidate.rootCommanderId !== rootCommanderId) {
          return unavailable();
        }
        active = false;
        let entries: Entry[];
        try {
          entries = await this.entries(candidate, locations);
          if (entries.length) await refreshExternalPaths(index, rootCommanderId, locations);
        } catch (error) {
          return error instanceof InvalidPath ? { ok: false, code: "INVALID_CLAIM_PATH" } as const : unavailable();
        }
        try {
          await verifyPhysicalLocations(serverId, index, locations);
          await this.verify(serverId, claims, index);
        } catch {
          claims.invalidate(pending);
          return unavailable();
        }
        if (claims.pending !== pending) return unavailable();
        const previous = index.get(rootCommanderId) ?? [];
        const reducing = entries.length < previous.length && entries.every(entry => previous.some(old =>
          entry.key === old.key && entry.exclusive === old.exclusive && entry.path === old.path && entry.source === old.source &&
          sameHolder(entry, old) && entry.workspaceId === old.workspaceId));
        const conflicts = reducing ? [] : findConflicts(entries, index, rootCommanderId, this.ports.caseInsensitive);
        if (conflicts.length) return { ok: false, code: "FILE_CLAIM_CONFLICT", conflicts } as const;
        const nextDigest = retainedDigest(candidate);
        let release!: () => void;
        const publication = new Promise<void>(resolve => { release = resolve; });
        claims.publishing.set(rootCommanderId, publication);
        claims.localWriteEpoch++;
        try {
          const result = await persist();
          if (result.ok) {
            claims.publish(rootCommanderId, nextDigest, entries);
          } else if (result.committedOnDisk) {
            const proof = result[localPublication];
            if (proof?.serverId === serverId && proof.rootCommanderId === rootCommanderId) {
              claims.trust(rootCommanderId, proof.digest);
            }
            claims.invalidate(pending);
          }
          return result;
        } catch (error) {
          claims.invalidate(pending);
          throw error;
        } finally {
          claims.publishing.delete(rootCommanderId);
          release();
        }
      };
      try {
        return await operation({
          claimContext, commit,
          async pathTypes(id, paths) {
            const types = new Map<string, SwarmPathType>();
            const location = locations.get(id);
            if (active && location) {
              for (const raw of paths) {
                const { path, pathType } = await checkedPath(location.directory, raw, true);
                types.set(path, pathType);
              }
            }
            return types;
          },
        });
      } finally {
        active = false;
      }
    });
  }
}
