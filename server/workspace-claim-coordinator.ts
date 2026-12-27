import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { detectSensitiveSwarmSecret, type SwarmTask, type SwarmRunStatus } from "../shared/swarm-board.ts";
import { normalizeSwarmWritePath, swarmWritePathsConflict, type SwarmPathType } from "../shared/swarm-plan.ts";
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
  | "attempt" | "status" | "writePaths">;

export interface WorkspaceClaimRoot {
  serverId: string;
  rootCommanderId: string;
  corrupted?: boolean;
  /** Trusted inherited workspace for tasks without their own workspaceId. */
  workspaceId?: string;
  board: {
    status: SwarmRunStatus;
    tasks: readonly ClaimTask[];
    fileClaims?: readonly SwarmFileClaim[];
  };
}
type Workspace = NonNullable<Awaited<ReturnType<ReturnType<HostPaseoApi["workspaces"]["ref"]>["refresh"]>>>;
export interface WorkspaceClaimPorts {
  loadRoots(serverId: string): Promise<{ complete: boolean; roots: readonly WorkspaceClaimRoot[] }>;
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
  key: string;
}
async function directoryKey(serverId: string, directory: string) {
  const info = await lstat(directory, { bigint: true });
  if (!info.isDirectory() || !info.ino) throw new Error("UNVERIFIED_WORKSPACE");
  return JSON.stringify([serverId, String(info.dev), String(info.ino)]);
}

interface Entry {
  workspaceId: string;
  key: string;
  path: string;
  pathType: SwarmPathType;
  source: "dynamic" | "static";
  taskId: string;
  roleId: string;
  ownerAgentId: string | null;
  attempt: number;
}
type Index = Map<string, Entry[]>;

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
  const directories = new Map([...locations.values()].map(({ key, directory }) => [key, directory]));
  for (const [holder, entries] of index) {
    if (holder === root) continue;
    for (const entry of entries) {
      const directory = directories.get(entry.key);
      if (!directory) continue;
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
      return held.key === item.key && swarmWritePathsConflict(item.path, held.path, caseInsensitive, item.pathType, held.pathType);
    }
    const own = earlier.find(held => held.taskId !== item.taskId && overlaps(held));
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
        const other = entries.find(held => (!restoring || held.source !== "static" || item.source !== "static") && overlaps(held));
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
  private readonly gates = new Map<string, Promise<void>>();

  constructor(ports: WorkspaceClaimPorts) {
    this.ports = ports;
  }

  async location(serverId: string, workspaceId: string): Promise<Location> {
    const workspace = await this.ports.resolveWorkspace(serverId, workspaceId);
    if (!workspaceId || workspace?.id !== workspaceId || !isAbsolute(workspace.workspaceDirectory)) {
      throw new Error("UNVERIFIED_WORKSPACE");
    }
    const directory = await realpath(workspace.workspaceDirectory);
    return { directory, key: await directoryKey(serverId, directory) };
  }

  async verifyCheckout(
    serverId: string, workspaceId: string, cwd: string | null | undefined, protectedIds: ReadonlySet<string>,
    targetDirectory?: string,
  ) {
    if (!cwd || !isAbsolute(cwd) || (targetDirectory != null && !isAbsolute(targetDirectory))) {
      throw new Error("UNVERIFIED_WORKSPACE");
    }
    const targetKey = targetDirectory == null ? (await this.location(serverId, workspaceId)).key
      : await directoryKey(serverId, await realpath(targetDirectory));
    // Check physical ancestry up to the filesystem root, including protected checkouts
    // that contain the target, or are themselves nested inside it.
    const ancestors = new Map<string, string>();
    let current = await realpath(cwd);
    while (true) {
      ancestors.set(current, await directoryKey(serverId, current));
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const identities = new Set(ancestors.values());
    if (!identities.has(targetKey)) throw new Error("UNVERIFIED_WORKSPACE");
    for (const id of protectedIds) {
      const location = await this.location(serverId, id);
      if (ancestors.has(location.directory) || identities.has(location.key)) throw new Error("Protected Swarm worktree");
    }
  }

  private async entries(root: WorkspaceClaimRoot, locations: Map<string, Location>, restoring: boolean) {
    if (root.corrupted || !root.rootCommanderId) throw new Error("INVALID_ROOT");
    const result: Entry[] = [];
    const tasks = new Map(root.board.tasks.map(task => [task.taskId, task]));
    const claims = root.board.fileClaims ?? [];
    const perTask = new Map<string, number>();
    const claimed = new Set<string>();
    if (tasks.size !== root.board.tasks.length || claims.length > 512) throw new Error("INVALID_ROOT");
    const active = (task: ClaimTask) => task.status !== "done" && task.status !== "failed";
    const add = async (task: ClaimTask, workspaceId: string | undefined, raw: string, source: Entry["source"]) => {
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
      result.push({ workspaceId, key: location.key, path, pathType, source, taskId, roleId, ownerAgentId, attempt });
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
        if (!active(task)) continue;
        for (const path of task.writePaths) await add(task, task.workspaceId ?? root.workspaceId, path, "static");
      }
    }
    return result;
  }

  private async recover(serverId: string) {
    // An uncertain disk rollback invalidates the host index. Wait for disjoint in-flight
    // publications to finish before taking the next disk snapshot.
    const outstanding = [...this.gates].filter(([key]) => JSON.parse(key)[0] === serverId);
    await Promise.all(outstanding.map(([, done]) => done));
    const snapshot = await this.ports.loadRoots(serverId);
    if (!snapshot.complete) throw new Error("INCOMPLETE_INDEX");
    const index: Index = new Map();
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
  private async locked<T>(keys: string[], operation: () => Promise<T>) {
    const previous = keys.map(key => this.gates.get(key));
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    for (const key of keys) this.gates.set(key, done);
    try {
      await Promise.all(previous);
      return await operation();
    } finally {
      release();
      for (const key of keys) if (this.gates.get(key) === done) this.gates.delete(key);
    }
  }

  /** Acquire these gates before withRootLock. commit receives the whole next Root while inside that lock. */
  async withWorkspaceLocks<T>(scope: WorkspaceClaimScope, operation: (lease: WorkspaceClaimLease) => Promise<T>):
    Promise<T | ClaimFailure> {
    const { serverId, rootCommanderId } = scope;
    if (!serverId || !rootCommanderId) return unavailable();
    const pending = this.indexes.get(serverId) ?? this.recover(serverId);
    this.indexes.set(serverId, pending);
    let index: Index;
    try {
      index = await pending;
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
    return this.locked([...keys].sort(), async () => {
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
              if (entry.key === location.key) externalHolders.push({
                ...externalHolder(holder, entry), serverId, workspaceId, path: entry.path, source: entry.source,
              });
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
          for (const [id, location] of locations) {
            if ((await this.location(serverId, id)).key !== location.key) return unavailable();
          }
        } catch (error) {
          return error instanceof InvalidPath ? { ok: false, code: "INVALID_CLAIM_PATH" } as const : unavailable();
        }
        if (this.indexes.get(serverId) !== pending) return unavailable();
        const previous = index.get(rootCommanderId) ?? [];
        const reducing = entries.length < previous.length && entries.every(entry => previous.some(old =>
          entry.key === old.key && entry.path === old.path && entry.source === old.source &&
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
