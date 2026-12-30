import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HostAgentListOptions, HostPaseoApi } from "./paseo-types.ts";
import { boundedRead, normalizeAgent, scanSwarmHostAgents, type SwarmHostAgentRecord } from "./swarm-scope.ts";
import type { WorkspaceClaimCoordinator, WorkspaceClaimLease } from "./workspace-claim-coordinator.ts";

const READ_MS = 3000;
type WorkspaceRef = ReturnType<HostPaseoApi["workspaces"]["ref"]>;
type Workspace = NonNullable<Awaited<ReturnType<WorkspaceRef["refresh"]>>> & {
  archivedAt?: string | null;
  archived?: boolean;
  archiving?: boolean;
  available?: boolean;
};

interface PhysicalDirectory {
  realpath: string;
  deviceInode: string;
}

export interface DeviceRebootAliases {
  readonly currentDev: string;
  readonly priorDevs: readonly string[];
}

const deviceInodePattern = /^(\d+):(\d+)$/;

export function equivalentDeviceInode(
  stored: string, current: string, aliases?: DeviceRebootAliases | null,
): boolean {
  if (stored === current) return true;
  if (!aliases) return false;
  const prior = deviceInodePattern.exec(stored);
  const live = deviceInodePattern.exec(current);
  return !!prior && !!live && live[1] === aliases.currentDev &&
    prior[2] === live[2] && aliases.priorDevs.includes(prior[1]);
}

function checkoutTuple(key: unknown): [string, string, string] {
  if (typeof key !== "string") throw new Error("Invalid checkout key");
  const tuple = JSON.parse(key);
  if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every(value => typeof value === "string")) {
    throw new Error("Invalid checkout tuple");
  }
  return [tuple[0], tuple[1], tuple[2]];
}

export function substituteRebootDevice(identity: string, aliases?: DeviceRebootAliases | null): string[] {
  if (!aliases?.priorDevs.length) return [identity];
  const { currentDev, priorDevs } = aliases;
  const worktree = deviceInodePattern.exec(identity);
  if (worktree && worktree[1] === currentDev) {
    return [...new Set([identity, ...priorDevs.map(dev => dev + ":" + worktree[2])])];
  }
  if (!identity.startsWith("[")) return [identity];
  try {
    const locations = JSON.parse(identity);
    if (!Array.isArray(locations)) return [identity];
    // verifyCheckout records both the workspace root and the caller's cwd.
    // Also recognize receipts containing just the serialized directory keys.
    const paired = typeof locations[0] !== "string";
    const keys = locations.map(location => {
      if (!paired) return [checkoutTuple(location)];
      if (!location || typeof location !== "object" || Object.keys(location).length !== 2) {
        throw new Error("Invalid checkout location");
      }
      return [checkoutTuple(location.checkoutKey), checkoutTuple(location.directoryKey)];
    });
    if (!keys.some(row => row.some(([, dev]) => dev === currentDev))) return [identity];
    const candidates = new Set([identity]);
    for (const prior of priorDevs) {
      candidates.add(JSON.stringify(keys.map(row => {
        const [checkoutKey, directoryKey] = row.map(([serverId, dev, ino]) =>
          JSON.stringify([serverId, dev === currentDev ? prior : dev, ino]));
        return paired ? { checkoutKey, directoryKey } : checkoutKey;
      })));
    }
    return [...candidates];
  } catch {
    return [identity];
  }
}

export interface VerifiedSwarmWorkspace extends PhysicalDirectory {
  ok: true;
  workspaceId: string;
  directory: string;
  branch: string;
  projectId: string;
  parentWorkspaceId: string;
}

interface WorkspaceFailure {
  ok: false;
  code: "SERVER_MISMATCH" | "WORKSPACE_UNAVAILABLE" | "WORKSPACE_SETUP_BLOCKED" | "NOT_WORKTREE" | "PROJECT_MISMATCH" |
    "PARENT_MISMATCH" | "BRANCH_MISMATCH" | "CHECKOUT_UNVERIFIED" | "RETURNED_WORKTREE" |
    "WORKSPACE_BUSY" | "SCAN_UNAVAILABLE" | "CLAIM_INDEX_UNAVAILABLE" | "WORKSPACE_CHANGED" |
    "WORKSPACE_CREATE_UNAUTHORIZED" | "INVALID_WORKTREE_REQUEST" | "WORKSPACE_CREATE_UNKNOWN";
  reason: string;
  unavailableReason?: "missing" | "archived";
  /** Retain the created ID for recovery if post-create verification fails. */
  workspaceId?: string;
}
export type SwarmWorkspaceResult = VerifiedSwarmWorkspace | WorkspaceFailure;

interface ReturnedWorktree {
  workspaceId?: string;
  directory?: string;
  realpath?: string;
  deviceInode?: string;
}

export interface SwarmWorkspaceReservation {
  coordinator: Pick<WorkspaceClaimCoordinator, "withWorkspaceLocks">;
  rootCommanderId: string;
  /** Perform the Root CAS and publish through lease.commit while still under the workspace lock. */
  commit(workspace: VerifiedSwarmWorkspace, lease: WorkspaceClaimLease): Promise<boolean>;
}

interface WorkspaceScope {
  serverId: string;
  rootServerId: string;
  projectId: string;
  parentWorkspaceId: string;
  /** All Roots on this host. A missing index cannot establish safe reuse. */
  returnedWorktrees: readonly ReturnedWorktree[] | (() => readonly ReturnedWorktree[]);
  deviceAliases?: DeviceRebootAliases | null;
  getDesktopProtectedAgentIds(): ReadonlySet<string>;
  scanAgents?: typeof scanSwarmHostAgents;
  signal?: AbortSignal;
  /** Omit for read-only preflight and for subsequent open/send checks. */
  reservation?: SwarmWorkspaceReservation;
}

export interface ExistingSwarmWorkspaceInput extends WorkspaceScope {
  existingWorkspaceId: string;
  expectedBranchName?: string;
  baseBranch?: string;
  agentCwd?: string;
}

export interface ProvisionSwarmWorktreeInput extends WorkspaceScope {
  canCreateWorktree: boolean;
  idempotencyKey: string;
  callerAgentId: string;
  cwd: string;
  branchName: string;
  baseBranch?: string;
}

function fail(code: WorkspaceFailure["code"], reason: string): WorkspaceFailure {
  return { ok: false, code, reason };
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id === id.trim();
}

function scopeFailure(input: WorkspaceScope) {
  if (!validId(input.serverId) || input.serverId !== input.rootServerId) {
    return fail("SERVER_MISMATCH", "The workspace is on a different server.");
  }
  if (!validId(input.projectId) || !validId(input.parentWorkspaceId) || input.signal?.aborted) {
    return fail("WORKSPACE_UNAVAILABLE", "Missing active parent or project.");
  }
}

function isArchivedOrArchiving(workspace: Workspace) {
  return !!(workspace.archivingAt || workspace.archivedAt || workspace.archived || workspace.archiving);
}

// Workspace status summarizes agent activity, including unread errors. Setup runs in the background.
export function isActiveSwarmWorkspace(workspace: Workspace | null, id: string): workspace is Workspace {
  return !!workspace && workspace.id === id && !workspace.background && !isArchivedOrArchiving(workspace) &&
    workspace.available !== false;
}

function setupBlocked() {
  return fail("WORKSPACE_SETUP_BLOCKED", "Workspace setup from an untrusted source requires user approval.");
}

function refresh(ref: WorkspaceRef, signal?: AbortSignal) {
  return boundedRead(() => ref.refresh(), signal, READ_MS);
}

async function identity(path: string): Promise<PhysicalDirectory> {
  if (!isAbsolute(path)) throw new Error("Relative workspace path");
  const directory = await realpath(path);
  const info = await lstat(directory, { bigint: true });
  if (!info.isDirectory()) throw Object.assign(new Error("Not a directory"), { code: "ENOTDIR" });
  if (!info.ino) throw new Error("Invalid directory identity");
  return { realpath: directory, deviceInode: String(info.dev) + ":" + String(info.ino) };
}

async function includesDirectory(
  child: PhysicalDirectory, parent: PhysicalDirectory, sameCheckout = false, lookup = identity,
) {
  let current = child;
  while (true) {
    if (current.deviceInode === parent.deviceInode || current.realpath === parent.realpath) return true;
    // A cwd can be physically below the workspace but use a nested repository.
    if (sameCheckout) {
      const marker = await lstat(join(current.realpath, ".git")).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (marker) return false;
    }
    const next = dirname(current.realpath);
    if (next === current.realpath) return false;
    current = await lookup(next);
  }
}

async function gitText(path: string) {
  const file = await lstat(path);
  if (!file.isFile() || file.size > 16384) throw new Error("Invalid Git metadata");
  return (await readFile(path, "utf8")).trimEnd();
}

// A linked worktree has a forward pointer and a backlink. Check both without
// running Git or touching the index, even for a dirty or unborn checkout.
async function checkout(directory: string) {
  const marker = join(directory, ".git");
  if ((await lstat(marker)).isDirectory()) return { common: await identity(marker), branch: null };
  const link = await gitText(marker);
  if (!link.startsWith("gitdir: ")) throw new Error("Missing Git worktree pointer");
  const admin = await realpath(resolve(directory, link.slice(8)));
  const backlink = await gitText(join(admin, "gitdir"));
  const common = await identity(resolve(admin, await gitText(join(admin, "commondir"))));
  if (await realpath(resolve(admin, backlink)) !== marker ||
      dirname(admin) !== join(common.realpath, "worktrees")) throw new Error("Unverified worktree backlink");
  const head = await gitText(join(admin, "HEAD"));
  const prefix = "ref: refs/heads/";
  return { common, branch: head.startsWith(prefix) ? head.slice(prefix.length) : null };
}

/** Verify a host-resolved checkout without an SDK call. Aliases share a
 * device/inode even when they were registered under different workspace IDs. */
export async function verifySwarmCheckoutIdentity(input: {
  workspaceId: string; directory: string; agentCwd?: string;
}) {
  const failure = { ok: false, code: "CHECKOUT_UNVERIFIED", reason: "Could not verify the physical checkout." } as const;
  try {
    const { workspaceId, directory, agentCwd } = input;
    if (!validId(workspaceId)) return failure;
    const target = await identity(directory);
    const marker = await lstat(join(target.realpath, ".git")).catch(error => {
      if (!missingDirectory(error)) throw error;
    });
    // Ordinary folders can be workspaces. A Git pointer, when present,
    // must resolve back to this checkout rather than a different worktree.
    if (marker && !marker.isDirectory()) await checkout(target.realpath);
    if (agentCwd !== undefined && !await includesDirectory(await identity(agentCwd), target, true)) return failure;
    const current = await stat(directory, { bigint: true });
    if (!current.isDirectory() || target.deviceInode !== String(current.dev) + ":" + String(current.ino)) return failure;
    return { ok: true, workspaceId, ...target } as const;
  } catch {
    return failure;
  }
}

async function verifyCheckout(
  paseo: HostPaseoApi, input: ExistingSwarmWorkspaceInput, workspace: Workspace, branch: string,
): Promise<PhysicalDirectory | WorkspaceFailure> {
  const directory = workspace.workspaceDirectory;
  if (!(await lstat(directory)).isDirectory()) throw new Error("Workspace directory is an alias");
  const target = await identity(directory);
  const parentId = input.parentWorkspaceId;
  const parent = await refresh(paseo.workspaces.ref(parentId), input.signal);
  if (!isActiveSwarmWorkspace(parent, parentId) || parent.projectId !== input.projectId) throw new Error("Invalid parent");
  if (parent.setupStatus === "blocked") return setupBlocked();
  const source = await identity(parent.workspaceDirectory);
  const [actual, origin] = await Promise.all([checkout(target.realpath), checkout(source.realpath)]);
  if (target.deviceInode === source.deviceInode || actual.common.deviceInode !== origin.common.deviceInode ||
      actual.branch !== branch) throw new Error("Foreign checkout or stale branch");
  const descriptor = workspace.project?.checkout;
  if (descriptor && (!descriptor.isGit || descriptor.currentBranch !== branch ||
      (await identity(descriptor.worktreeRoot)).deviceInode !== target.deviceInode)) throw new Error("Invalid Git placement");
  if (input.agentCwd != null && !await includesDirectory(await identity(input.agentCwd), target, true)) {
    throw new Error("Agent outside target checkout");
  }
  return target;
}

async function checkReturned(paseo: HostPaseoApi | null, input: ExistingSwarmWorkspaceInput, target: PhysicalDirectory) {
  const blocked = fail("RETURNED_WORKTREE", "A returned worktree overlaps this checkout.");
  try {
    const trees = typeof input.returnedWorktrees === "function" ? input.returnedWorktrees() : input.returnedWorktrees;
    for (const tree of trees) {
      if (tree.workspaceId === input.existingWorkspaceId || tree.deviceInode === target.deviceInode) return blocked;
      const directories = new Set([tree.directory, tree.realpath].filter(validId));
      if (tree.workspaceId && paseo) {
        const workspace = await refresh(paseo.workspaces.ref(tree.workspaceId), input.signal);
        if (workspace?.id !== tree.workspaceId) throw new Error("Unknown returned workspace");
        directories.add(workspace.workspaceDirectory);
      }
      if (!directories.size) throw new Error("Missing returned checkout identity");
      for (const path of directories) {
        const other = await identity(path);
        if (await includesDirectory(target, other) || await includesDirectory(other, target)) return blocked;
        if (tree.deviceInode && !equivalentDeviceInode(tree.deviceInode, other.deviceInode, input.deviceAliases)) {
          throw new Error("Returned identity changed");
        }
      }
    }
  } catch {
    return fail("CLAIM_INDEX_UNAVAILABLE", "Cannot establish the returned worktree isolation boundary.");
  }
}

async function inspect(
  paseo: HostPaseoApi, input: ExistingSwarmWorkspaceInput, ref: WorkspaceRef,
): Promise<SwarmWorkspaceResult> {
  const { existingWorkspaceId: workspaceId, projectId, parentWorkspaceId, expectedBranchName, baseBranch } = input;
  let workspace: Workspace | null;
  try {
    workspace = await refresh(ref, input.signal);
  } catch {
    return fail("WORKSPACE_UNAVAILABLE", "Could not refresh the workspace.");
  }
  if (!workspace || workspace.id !== workspaceId) {
    return { ...fail("WORKSPACE_UNAVAILABLE", "Workspace not found."), unavailableReason: "missing" };
  }
  if (isArchivedOrArchiving(workspace)) {
    return { ...fail("WORKSPACE_UNAVAILABLE", "Workspace is archived or archiving."), unavailableReason: "archived" };
  }
  if (!isActiveSwarmWorkspace(workspace, workspaceId)) return fail("WORKSPACE_UNAVAILABLE", "Inactive workspace.");
  if (workspace.workspaceKind !== "worktree") return fail("NOT_WORKTREE", "A linked worktree is required.");
  if (workspace.projectId !== projectId) return fail("PROJECT_MISMATCH", "Workspace project differs from the Root.");
  if (workspace.parentWorkspaceId !== parentWorkspaceId || workspaceId === parentWorkspaceId) {
    return fail("PARENT_MISMATCH", "Workspace parent differs from the dispatcher.");
  }
  if (workspace.setupStatus === "blocked") return setupBlocked();
  const { branch, workspaceDirectory: directory } = workspace;
  if (!validId(branch) || (expectedBranchName != null && branch !== expectedBranchName) ||
      (workspace.gitRuntime?.currentBranch != null && workspace.gitRuntime.currentBranch !== branch) ||
      (baseBranch && workspace.baseBranch && refName(baseBranch) !== refName(workspace.baseBranch))) {
    return fail("BRANCH_MISMATCH", "The checked-out branch or known base differs from the request.");
  }
  try {
    const location = await verifyCheckout(paseo, input, workspace, branch);
    if ("code" in location) return location;
    const blocked = await checkReturned(paseo, input, location);
    return blocked ?? { ok: true, workspaceId, directory, ...location, branch, projectId, parentWorkspaceId };
  } catch {
    return fail("CHECKOUT_UNVERIFIED", "Could not verify the physical checkout and Git repository.");
  }
}

function hasActiveWork(record: SwarmHostAgentRecord): boolean {
  const { status, snapshot } = record;
  const work = snapshot.backgroundWork;
  return Boolean(status === "running" || status === "initializing" || record.pendingPermission ||
    record.nextTurnPending || record.waitingOn || snapshot.activeTurn || snapshot.pendingPermissions?.length ||
    work?.count || work?.runningCount || work?.heartbeatCount);
}

function preferWriter(record: SwarmHostAgentRecord, previous: SwarmHostAgentRecord): boolean {
  const active = hasActiveWork(record);
  if (active !== hasActiveWork(previous)) return active;
  if ((record.status === "closed") !== (previous.status === "closed")) return record.status !== "closed";
  return (Date.parse(record.updatedAt ?? "") || 0) >= (Date.parse(previous.updatedAt ?? "") || 0);
}

function missingDirectory(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function sessionDirectory(cwd: string, allowMissing: boolean, lookup: typeof identity) {
  let path = cwd;
  while (true) {
    try {
      return { location: await lookup(path), missing: path !== cwd };
    } catch (error) {
      const parent = dirname(path);
      if (!allowMissing || !missingDirectory(error) || parent === path) throw error;
      path = parent;
    }
  }
}

// The generic host scan can retry without includeArchived on older adapters.
// A second active-only page cannot establish that a checkout is safe to reuse.
function requireArchives(paseo: HostPaseoApi): HostPaseoApi {
  const list = (options?: HostAgentListOptions) => {
    if (!options?.filter?.includeArchived) throw new Error("Missing archive coverage");
    return paseo.agents.list(options);
  };
  // Forward the SDK's subscription overload as well as the ordinary list call.
  return { ...paseo, agents: { ...paseo.agents, list: list as typeof paseo.agents.list } };
}

async function scanWriters(
  paseo: HostPaseoApi, input: ExistingSwarmWorkspaceInput, target: VerifiedSwarmWorkspace, mode: "create" | "reuse",
) {
  const busy = fail("WORKSPACE_BUSY", "The checkout has active, pending, queued or Desktop QA work.");
  const unavailable = fail("SCAN_UNAVAILABLE", "The full session, queue or Desktop QA scan could not be verified.");
  try {
    const records = new Map<string, SwarmHostAgentRecord>();
    const scanAgents = input.scanAgents ?? scanSwarmHostAgents;
    // Paseo 0.22 hides archived workspace IDs and matches cwd literally. Only
    // a host-wide archive scan covers all aliases of a pre-existing checkout.
    const archives = mode === "reuse" ? [{ includeArchived: true }] : [
      { includeArchived: true, statuses: ["running", "initializing", "idle", "error"] },
      { includeArchived: true, workspaceId: target.workspaceId },
    ];
    for (const filter of [{}, ...archives]) {
      const host = mode === "reuse" && "includeArchived" in filter ? requireArchives(paseo) : paseo;
      const scan = await scanAgents(host, { localServerId: input.serverId, signal: input.signal, ...filter });
      if (!scan.ok || scan.truncated) return unavailable;
      for (const record of scan.agentsById.values()) {
        const previous = records.get(record.id);
        if (!previous || preferWriter(record, previous)) records.set(record.id, record);
      }
    }
    const protectedIds = input.getDesktopProtectedAgentIds();
    for (const id of protectedIds) {
      if (records.has(id)) continue;
      const ref = paseo.agents.ref(id);
      if (ref.address?.serverId !== input.serverId) return unavailable;
      const snapshot = await boundedRead(() => ref.refresh(), input.signal, READ_MS);
      if (ref.address?.serverId !== input.serverId || snapshot?.agent?.id !== id || ("error" in snapshot && snapshot.error) ||
          ("ok" in snapshot && snapshot.ok === false)) return unavailable;
      // Stale metadata cannot establish that a missing protected session is elsewhere.
      const { workspaceId, cwd } = snapshot.agent;
      if (workspaceId !== target.workspaceId && (!cwd || !isAbsolute(cwd))) return unavailable;
      records.set(id, normalizeAgent(snapshot.agent));
    }
    // Share both successful and failed lookups, including common ancestors.
    // Each session still decides independently whether a missing cwd is safe.
    const directories = new Map<string, Promise<PhysicalDirectory>>();
    function lookup(path: string) {
      let location = directories.get(path);
      if (!location) {
        location = identity(path).catch(async error => {
          // A dangling symlink can point outside its lexical parent. Cache this
          // check with the lookup so repeated archives share the same failure.
          if (missingDirectory(error) && (await lstat(path)).isSymbolicLink()) {
            throw new Error("Unresolved session symlink");
          }
          throw error;
        });
        directories.set(path, location);
      }
      return location;
    }
    for (const record of records.values()) {
      const { id, workspaceId, cwd, status } = record;
      const active = protectedIds.has(id) || hasActiveWork(record);
      if (!cwd || !isAbsolute(cwd)) return unavailable;
      const inactiveArchive = status === "closed" && !!(record.archived || record.archivedAt) && !active;
      const { location, missing } = await sessionDirectory(cwd, inactiveArchive, lookup);
      // A surviving ancestor inside the worktree still requires a queue read,
      // even when the archive is registered under another workspace ID.
      if (!await includesDirectory(location, target, false, lookup)) {
        if (workspaceId === target.workspaceId) return unavailable;
        continue;
      }
      if (active) return busy;
      if (!missing && !await includesDirectory(location, target, true, lookup)) return unavailable;
      const ref = paseo.agents.ref(id);
      if (ref.address?.serverId !== input.serverId) return unavailable;
      const state = await boundedRead(() => ref.queue.list({ timeout: READ_MS }), input.signal, READ_MS);
      if (ref.address?.serverId !== input.serverId || !Array.isArray(state.items)) return unavailable;
      if (state.items.length) return busy;
    }
  } catch {
    return unavailable;
  }
}

async function recheck(
  paseo: HostPaseoApi, input: ExistingSwarmWorkspaceInput, ref: WorkspaceRef, initial: VerifiedSwarmWorkspace,
): Promise<SwarmWorkspaceResult> {
  const current = await inspect(paseo, input, ref);
  if (!current.ok) return current;
  if (!isDeepStrictEqual(initial, current) || input.signal?.aborted) {
    return fail("WORKSPACE_CHANGED", "The worktree changed during verification.");
  }
  return current;
}

/** Read-only when no reservation is requested. Scan before taking any workspace or Root lock. */
export async function verifyExistingSwarmWorkspace(
  paseo: HostPaseoApi, input: ExistingSwarmWorkspaceInput,
): Promise<SwarmWorkspaceResult> {
  return verifyWorkspace(paseo, input);
}

async function verifyWorkspace(
  paseo: HostPaseoApi, input: ExistingSwarmWorkspaceInput, creation?: { handle: WorkspaceRef; branchName: string },
): Promise<SwarmWorkspaceResult> {
  const invalid = scopeFailure(input);
  if (invalid) return invalid;
  const { existingWorkspaceId: workspaceId, serverId, reservation } = input;
  if (!validId(workspaceId)) return fail("WORKSPACE_UNAVAILABLE", "A complete workspace ID is required.");
  try {
    const ref = paseo.workspaces.ref(workspaceId);
    const initial = await inspect(paseo, input, creation?.handle ?? ref);
    if (!initial.ok) return initial;
    if (creation && initial.branch !== creation.branchName) {
      const prefix = creation.branchName + "-";
      if (!initial.branch.startsWith(prefix) || !/^\d+$/.test(initial.branch.slice(prefix.length))) {
        return fail("BRANCH_MISMATCH", "Unexpected branch after worktree creation.");
      }
    }
    const busy = await scanWriters(paseo, input, initial, creation ? "create" : "reuse");
    if (busy) return busy;
    if (reservation && (await identity(initial.directory)).deviceInode !== initial.deviceInode) {
      return fail("CLAIM_INDEX_UNAVAILABLE", "The verified physical identity changed during discovery.");
    }
    const current = await recheck(paseo, input, ref, initial);
    if (!reservation || !current.ok) return current;
    const unavailable = fail("CLAIM_INDEX_UNAVAILABLE", "The workspace claim could not be confirmed.");
    const result = await reservation.coordinator.withWorkspaceLocks({
      serverId, rootCommanderId: reservation.rootCommanderId, workspaceIds: [workspaceId],
    }, async lease => {
      if (typeof input.returnedWorktrees === "function") {
        const quarantine = await checkReturned(null, input, initial);
        if (quarantine) return quarantine;
      }
      const context = lease.claimContext(workspaceId);
      const key = JSON.stringify([serverId, ...initial.deviceInode.split(":")]);
      if (!context.indexAvailable || context.workspaceIdentity(workspaceId) !== key) return unavailable;
      if (context.externalHolders.length) return fail("WORKSPACE_BUSY", "Another Root holds this checkout.");
      const verified = await verifySwarmCheckoutIdentity({ workspaceId, directory: initial.directory, agentCwd: input.agentCwd });
      if (!verified.ok || verified.deviceInode !== initial.deviceInode || verified.realpath !== initial.realpath) {
        return fail("WORKSPACE_CHANGED", "The worktree identity changed.");
      }
      if (!await reservation.commit(current, lease)) return fail("WORKSPACE_BUSY", "The reservation was declined.");
      return current;
    });
    return "reason" in result || result.ok ? result : unavailable;
  } catch {
    return fail("CLAIM_INDEX_UNAVAILABLE", "The workspace or reservation could not be verified.");
  }
}

// Same mapping as shared/swarm-plan.ts for bare local branches and explicit refs.
function refName(base: string) {
  return /^(?:refs\/|origin\/|upstream\/|HEAD(?:$|[~^])|[a-f0-9]{7,40}$|[a-f0-9]{64}$)/i.test(base)
    ? base : "refs/heads/" + base;
}

export async function provisionSwarmWorktree(
  paseo: HostPaseoApi, input: ProvisionSwarmWorktreeInput,
): Promise<SwarmWorkspaceResult> {
  const invalid = scopeFailure(input);
  if (invalid) return invalid;
  if (input.canCreateWorktree !== true) return fail("WORKSPACE_CREATE_UNAUTHORIZED", "Missing workspace.manage.");
  const { callerAgentId, idempotencyKey, parentWorkspaceId, projectId, cwd, branchName, baseBranch, signal } = input;
  if (!validId(callerAgentId) || !validId(idempotencyKey) || !validId(branchName) || !validId(cwd) || !isAbsolute(cwd) ||
      (baseBranch != null && !validId(baseBranch))) return fail("INVALID_WORKTREE_REQUEST", "Invalid worktree source.");
  try {
    const caller = paseo.agents.ref(callerAgentId);
    const [snapshot, parent] = await Promise.all([
      boundedRead(() => caller.refresh(), signal, READ_MS), refresh(paseo.workspaces.ref(parentWorkspaceId), signal),
    ]);
    const agent = snapshot?.agent;
    if (caller.address.serverId !== input.serverId || agent?.id !== callerAgentId || agent.workspaceId !== parentWorkspaceId ||
        agent.archivedAt || agent.background || agent.status === "closed" || !isActiveSwarmWorkspace(parent, parentWorkspaceId) ||
        parent.projectId !== projectId) return fail("PARENT_MISMATCH", "The source caller or project changed.");
    if (parent.setupStatus === "blocked") return setupBlocked();
    const source = await identity(cwd);
    const origin = await identity(parent.workspaceDirectory);
    await checkout(origin.realpath);
    if ((await identity(agent.cwd)).deviceInode !== source.deviceInode ||
        !await includesDirectory(source, origin, true) || signal?.aborted) {
      return fail("CHECKOUT_UNVERIFIED", "The caller directory differs from the worktree source.");
    }
  } catch {
    return fail("CHECKOUT_UNVERIFIED", "The worktree source could not be verified.");
  }

  let workspaceId: string | undefined;
  try {
    const created = await paseo.workspaces.create({
      idempotencyKey, callerAgentId,
      source: { kind: "worktree", cwd, projectId, action: "branch-off", branchName,
        ...(baseBranch && { refName: refName(baseBranch) }) },
    });
    workspaceId = created.id;
    if (!validId(workspaceId)) throw new Error("Missing created workspace ID");
    // The branch-off ref (e.g. HEAD or an object ID) is not the tracking
    // branch the host may report after creation. Only reuse asserts a base.
    const { baseBranch: _ref, ...scope } = input;
    const result = await verifyWorkspace(paseo, { ...scope, existingWorkspaceId: workspaceId },
      { handle: created, branchName });
    return result.ok ? result : { ...result, workspaceId };
  } catch {
    return { ...fail("WORKSPACE_CREATE_UNKNOWN", "Reconcile this creation by idempotency key."), ...(workspaceId && { workspaceId }) };
  }
}
