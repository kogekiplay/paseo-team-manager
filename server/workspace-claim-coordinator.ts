import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { detectSensitiveSwarmSecret, type SwarmTask, type SwarmRunStatus } from "../shared/swarm-board.ts";
import { MAX_SWARM_PLAN_BATCH, normalizeSwarmWritePath, swarmWritePathsConflict, type SwarmPathType } from "../shared/swarm-plan.ts";
import type { SwarmReservationLedger } from "../shared/swarm-capacity.ts";
import type { SwarmDispatchJob } from "../shared/swarm-runtime-state.ts";
import type { HostPaseoApi } from "./paseo-types.ts";

export interface SwarmFileClaim {
  workspaceId: string;
  path: string;
  taskId: string;
  attempt: number;
  ownerAgentId: string;
  roleId: string;
  claimedAtMs: number;
  revision: number;
}

export interface SwarmExternalHolder {
  rootRef: string;
  taskId: string;
  roleId: string;
}

export type SwarmFileConflict = SwarmExternalHolder | {
  requestedPath: string;
  heldPath: string;
  ownerAgentId: string | null;
  ownerRoleId: string | null;
  taskId: string | null;
  attempt: number | null;
  workspaceId: string;
  source: "dynamic" | "static";
};

export interface SwarmClaimContext {
  workspaceId: string;
  caseInsensitive?: boolean;
  workspaceIdentity(id: string): string;
  pathTypes?: ReadonlyMap<string, SwarmPathType>;
  externalHolders: readonly (SwarmExternalHolder & {
    serverId: string; workspaceId: string; path: string; source: "dynamic" | "static";
  })[];
  indexAvailable: boolean;
}

type ClaimTask = Pick<SwarmTask, "taskId" | "roleId" | "ownerAgentId" | "workspaceId"
  | "attempt" | "status" | "writePaths">
  & Partial<Pick<SwarmTask, "isolation" | "awaitingRedispatch" | "parentTaskId" | "allowLeadSpawn">>
  & { exclusiveWorkspace?: boolean };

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
    fileClaims?: readonly SwarmFileClaim[];
    returnedWorktrees?: readonly { taskId: string; attempt: number; ownerAgentId: string; workspaceId?: string }[];
  };
}

/** Use the same attempt-scoped projection for plan, lifecycle commits and cold recovery. */
export function projectWorkspaceClaimRoot(root: WorkspaceClaimRoot): WorkspaceClaimRoot {
  const { serverId, rootCommanderId, workspaceId, board } = root;
  const current = (item: { rootCommanderId: string; runId: string; generation: number }) =>
    item.rootCommanderId === rootCommanderId && item.runId === board.runId && item.generation === board.generation;
  const tasks = board.tasks.map(task => {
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
  return { serverId, rootCommanderId, workspaceId, corrupted: root.corrupted, board: {
    status: board.status, tasks, fileClaims: board.fileClaims, returnedWorktrees: board.returnedWorktrees,
  } };
}

export function workspaceClaimIds(root: WorkspaceClaimRoot): string[] {
  const { board } = projectWorkspaceClaimRoot(root);
  const ids = new Set<string>();
  for (const task of board.tasks) {
    if (task.workspaceId && (task.exclusiveWorkspace ||
        (task.status !== "done" && task.status !== "failed" && task.writePaths.length))) ids.add(task.workspaceId);
  }
  for (const claim of board.fileClaims ?? []) ids.add(claim.workspaceId);
  for (const tree of board.returnedWorktrees ?? []) if (tree.workspaceId) ids.add(tree.workspaceId);
  return [...ids];
}
type Workspace = NonNullable<Awaited<ReturnType<ReturnType<HostPaseoApi["workspaces"]["ref"]>["refresh"]>>>;
export interface WorkspaceClaimPorts {
  loadRoots(serverId: string): Promise<{ complete: boolean; roots: readonly WorkspaceClaimRoot[]; version?: string }>;
  resolveWorkspace(serverId: string, workspaceId: string): Promise<Pick<Workspace, "id" | "workspaceDirectory"> | null>;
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
type Published = { ok: boolean; committedOnDisk?: boolean };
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
}
type Index = Map<string, Entry[]> & { version?: string; superseded?: boolean };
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
      parent.taskId === child.inheritedFrom?.taskId && parent.attempt === child.inheritedFrom.attempt;
    const own = earlier.find(held => (held.taskId !== item.taskId || held.attempt !== item.attempt) &&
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
        const other = entries.find(held => (!restoring || held.exclusive || item.exclusive ||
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
  private readonly indexes = new Map<string, Promise<Index>>();
  private readonly gates = new Map<string, { done: Promise<void>; location?: Location }>();
  private readonly lock = new AsyncLocalStorage<{ active: boolean }>();

  constructor(ports: WorkspaceClaimPorts) {
    this.ports = ports;
  }

  isWorkspaceLockHeld() {
    return !!this.lock.getStore()?.active;
  }

  async location(serverId: string, workspaceId: string): Promise<Location> {
    const workspace = await this.ports.resolveWorkspace(serverId, workspaceId);
    if (!workspaceId || workspace?.id !== workspaceId || !isAbsolute(workspace.workspaceDirectory)) {
      throw new Error("UNVERIFIED_WORKSPACE");
    }
    return physicalLocation(serverId, workspace.workspaceDirectory);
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

  private async entries(root: WorkspaceClaimRoot, locations: Map<string, Location>, restoring: boolean) {
    if (root.corrupted || !root.rootCommanderId) throw new Error("INVALID_ROOT");
    root = projectWorkspaceClaimRoot(root);
    const result: Entry[] = [];
    const tasks = new Map(root.board.tasks.map(task => [task.taskId, task]));
    const claims = root.board.fileClaims ?? [];
    const perTask = new Map<string, number>();
    const claimed = new Set<string>();
    if (tasks.size !== root.board.tasks.length || claims.length > 512) throw new Error("INVALID_ROOT");
    const active = (task: ClaimTask) => task.status !== "done" && task.status !== "failed";
    const add = async (task: ClaimTask, workspaceId: string | undefined, raw: string, source: Entry["source"], exclusive = false) => {
      if (!workspaceId) throw new Error("UNVERIFIED_WORKSPACE");
      if (restoring && !locations.has(workspaceId)) {
        locations.set(workspaceId, await this.location(root.serverId, workspaceId));
      }
      const location = locations.get(workspaceId);
      if (!location) throw new Error("UNLOCKED_WORKSPACE");
      const { path, pathType } = await checkedPath(location.directory, raw, source === "dynamic");
      const { taskId, roleId, ownerAgentId, attempt } = task;
      if (source === "dynamic") {
        const fold = this.ports.caseInsensitive ?? (process.platform === "darwin" || process.platform === "win32");
        const key = JSON.stringify([location.key, fold ? path.toLowerCase().normalize("NFC") : path]);
        const count = (perTask.get(taskId) ?? 0) + 1;
        if (claimed.has(key) || count > 64) throw new Error("INVALID_CLAIM");
        perTask.set(taskId, count);
        claimed.add(key);
      }
      const parent = task.parentTaskId && task.isolation === "inherit" ? tasks.get(task.parentTaskId) : undefined;
      const inheritedFrom = parent?.allowLeadSpawn && parent.workspaceId === workspaceId ? parent : undefined;
      result.push({ workspaceId, key: location.key, location, exclusive, inheritedFrom,
        path, pathType, source, taskId, roleId, ownerAgentId, attempt });
    };
    for (const claim of claims) {
      const task = tasks.get(claim.taskId);
      if (!task || !["claimed", "in_progress", "blocked"].includes(task.status)
          || !task.ownerAgentId || task.ownerAgentId !== claim.ownerAgentId
          || task.attempt !== claim.attempt || task.roleId !== claim.roleId || root.board.status === "completed"
          || (task.workspaceId && task.workspaceId !== claim.workspaceId)) throw new Error("INVALID_CLAIM");
      await add(task, claim.workspaceId, claim.path, "dynamic");
    }
    if (root.board.status !== "completed") {
      for (const task of tasks.values()) {
        if (task.exclusiveWorkspace && task.workspaceId) await add(task, task.workspaceId, "**", "static", true);
        if (!active(task)) continue;
        for (const path of task.writePaths) await add(task, task.workspaceId ?? root.workspaceId, path, "static");
      }
    }
    for (const tree of root.board.returnedWorktrees ?? []) {
      const task = tasks.get(tree.taskId);
      if (!task || !tree.workspaceId) throw new Error("UNVERIFIED_RETURNED_WORKTREE");
      await add({ ...task, attempt: tree.attempt, ownerAgentId: tree.ownerAgentId }, tree.workspaceId, "**", "static", true);
    }
    return result;
  }

  private async recover(serverId: string) {
    // An uncertain disk rollback invalidates the host index. Wait for disjoint in-flight
    // publications to finish before taking the next disk snapshot.
    const outstanding = [...this.gates].filter(([key]) => JSON.parse(key)[0] === serverId);
    await Promise.all(outstanding.map(([, gate]) => gate.done));
    const snapshot = await this.ports.loadRoots(serverId);
    if (!snapshot.complete) throw new Error("INCOMPLETE_INDEX");
    const index: Index = new Map();
    index.version = snapshot.version;
    const locations = new Map<string, Location>();
    for (const root of snapshot.roots) {
      if (root.serverId !== serverId || index.has(root.rootCommanderId)) throw new Error("INVALID_ROOT");
      const entries = await this.entries(root, locations, true);
      if (findConflicts(entries, index, root.rootCommanderId, this.ports.caseInsensitive, true).length) {
        throw new Error("AMBIGUOUS_INDEX");
      }
      if (entries.length) index.set(root.rootCommanderId, entries);
    }
    return index;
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
    for (let attempt = 0; attempt < MAX_SWARM_PLAN_BATCH; attempt++) {
      const result = await this.acquire(scope, operation);
      if (result !== retryAcquisition) return result;
    }
    return unavailable();
  }

  private async acquire<T>(scope: WorkspaceClaimScope, operation: (lease: WorkspaceClaimLease) => Promise<T>):
    Promise<T | ClaimFailure | typeof retryAcquisition> {
    const { serverId, rootCommanderId } = scope;
    if (!serverId || !rootCommanderId) return unavailable();
    const pending = this.indexes.get(serverId) ?? this.recover(serverId);
    this.indexes.set(serverId, pending);
    let index: Index;
    try {
      index = await pending;
      if (index.version) {
        // Validate every hot grant, even if no recovery or host restart occurred.
        const checked = await this.ports.loadRoots(serverId);
        if (!checked.complete) throw new Error("INCOMPLETE_INDEX");
        if (checked.version !== index.version) {
          if (this.indexes.get(serverId) === pending) this.indexes.delete(serverId);
          index.superseded = true;
          return retryAcquisition;
        }
      }
    } catch {
      if (this.indexes.get(serverId) === pending) this.indexes.delete(serverId);
      return unavailable();
    }
    const locations = new Map<string, Location>();
    try {
      for (const id of new Set(scope.workspaceIds)) locations.set(id, await this.location(serverId, id));
    } catch {
      return unavailable();
    }
    const keys = new Set([...locations.values()].map(location => location.key));
    for (const entry of index.get(rootCommanderId) ?? []) keys.add(entry.key);
    keys.add(JSON.stringify([serverId, rootCommanderId]));
    return this.locked<T | ClaimFailure | typeof retryAcquisition>([...keys].sort(), locations, async () => {
      if (index.superseded) return retryAcquisition;
      if (this.indexes.get(serverId) !== pending
          || index.get(rootCommanderId)?.some(entry => !keys.has(entry.key))) return unavailable();
      for (const entries of index.values()) {
        for (const entry of entries) {
          const current = locations.get(entry.workspaceId);
          if (current && current.key !== entry.key) return unavailable();
        }
      }
      let active = true;
      const claimContext = (workspaceId: string): SwarmClaimContext => {
        const location = locations.get(workspaceId);
        const indexAvailable = active && !!location && this.indexes.get(serverId) === pending;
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
          entries = await this.entries(candidate, locations, false);
          if (entries.length) await refreshExternalPaths(index, rootCommanderId, locations);
          // resolveWorkspace can invoke an SDK refresh. Only use local filesystem
          // evidence while either the workspace gates or the Root lock is held.
          const check = new Set(locations.values());
          for (const held of index.values()) for (const entry of held) {
            if (entry.exclusive || [...locations.values()].some(target => related(target, entry.location))) check.add(entry.location);
          }
          if (index.version) {
            // loadRoots reads local snapshots only. No host call under the gates.
            const check = await this.ports.loadRoots(serverId);
            if (!check.complete || check.version !== index.version) {
              if (this.indexes.get(serverId) === pending) this.indexes.delete(serverId);
              return unavailable();
            }
          }
          for (const location of check) {
            if (await realpath(location.registeredPath) !== location.directory ||
                await directoryKey(serverId, location.directory) !== location.key) return unavailable();
          }
        } catch (error) {
          return error instanceof InvalidPath ? { ok: false, code: "INVALID_CLAIM_PATH" } as const : unavailable();
        }
        if (this.indexes.get(serverId) !== pending) return unavailable();
        const previous = index.get(rootCommanderId) ?? [];
        const reducing = entries.length < previous.length && entries.every(entry => previous.some(old =>
          entry.key === old.key && entry.exclusive === old.exclusive && entry.path === old.path && entry.source === old.source &&
          entry.taskId === old.taskId && entry.attempt === old.attempt && entry.workspaceId === old.workspaceId));
        const conflicts = reducing ? [] : findConflicts(entries, index, rootCommanderId, this.ports.caseInsensitive);
        if (conflicts.length) return { ok: false, code: "FILE_CLAIM_CONFLICT", conflicts } as const;
        let result: R;
        try {
          result = await persist();
        } catch (error) {
          if (this.indexes.get(serverId) === pending) this.indexes.delete(serverId);
          throw error;
        }
        if (result.ok) {
          if (entries.length) index.set(rootCommanderId, entries);
          else index.delete(rootCommanderId);
          // Rebuild from the next verified disk generation. Never bless an unrelated
          // Root's concurrent change by sampling a new version after publication.
          if (index.version && this.indexes.get(serverId) === pending) {
            index.superseded = true;
            this.indexes.delete(serverId);
          }
        } else if (result.committedOnDisk && this.indexes.get(serverId) === pending) {
          this.indexes.delete(serverId);
        }
        return result;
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
