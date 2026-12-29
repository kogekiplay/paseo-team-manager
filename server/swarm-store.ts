import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  createSwarmBoard, MAX_SWARM_OPERATION_RECEIPTS, MAX_SWARM_SNAPSHOT_BYTES, resolveSwarmItem, SWARM_SNAPSHOT_RETENTION_MS,
  type SwarmBoardErrorCode, type SwarmBoardSnapshot,
} from "../shared/swarm-board.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import type { SwarmReservationLedger } from "../shared/swarm-capacity.ts";
import { deriveSwarmEvents, type SwarmCommitContext } from "../shared/swarm-events.ts";
import {
  pruneSwarmRuntimePrivateState, swarmParentAlertOverflowKey, swarmRuntimePrivateFields, type SwarmRuntimePrivateState,
} from "../shared/swarm-runtime-state.ts";
import { prepareSwarmJournalCommit, prepareWatchdogJournalCommit, type JournalWarning } from "./swarm-journal.ts";
import { hasUnsettledParentAlerts, hasUnsettledSwarmDispatch, swarmPrivateFields, SwarmRootSnapshotSchema, validateSwarmRootV017 } from "./swarm-snapshot-compat.ts";
import {
  committedWriteFailure, projectWorkspaceClaimRoot, workspaceClaimDigest, type WorkspaceClaimCoordinator, type WorkspaceClaimRoot,
} from "./workspace-claim-coordinator.ts";

// UTF-8 hashing replaces lone surrogates with U+FFFD. Reject ambiguous keys.
export const SwarmPersistedRootStateSchema = SwarmRootSnapshotSchema;
const { serverId, rootCommanderId } = SwarmPersistedRootStateSchema.shape;
export type SwarmPersistedRootState = z.infer<typeof SwarmPersistedRootStateSchema>;
export interface SwarmRootRuntimeState extends SwarmPersistedRootState {
  readonly reconciled: boolean;
  readonly corrupted: boolean;
}
export interface SwarmStoreChangeEvent extends Pick<SwarmBoardSnapshot,
  "serverId" | "rootCommanderId" | "runId" | "generation" | "revision" | "status" | "updatedAtMs"> {
  reason: "board" | "capacity" | "lifecycle" | "reset" | "watchdog" | "peer_wake";
  journalOnly?: true;
}
// Only the last check before rename needs a fresh host authorization. A
// synchronous post-rename check can still publish in the same turn.
type CommitGuard = (phase?: "prepare" | "beforeRename" | "afterRename") => boolean | Promise<boolean>;
export interface SwarmRootPatch extends SwarmRuntimePrivateState {
  board?: SwarmBoardSnapshot;
  reservations?: SwarmReservationLedger;
  shouldCommit?: CommitGuard;
  beforePublish?: () => void;
  markReconciled?: boolean;
  /** Transaction-local ingress. Zero for transfers between existing records. */
  parentAlertOverflowAdded?: number;
  context?: Omit<SwarmCommitContext, "atMs">;
}
export type SwarmInitialRoot = Pick<SwarmPersistedRootState, "board" | "reservations"> & SwarmRuntimePrivateState;

export function hasPendingSwarmRuntimeWork(state: SwarmPersistedRootState): boolean {
  return !!state.pendingNotifications?.length || !!state.criticalAlerts?.length ||
    Object.values(state.deliveryState ?? {}).some(item => item.inFlightMessageId || item.nextRetryAtMs !== null) ||
    hasUnsettledParentAlerts(state) || hasUnsettledSwarmDispatch(state);
}

// Direct state patches can omit the staging delta. Balance each recipient and
// gate independently, including transfers between frozen and pending storage.
function addedOverflow(previous: SwarmRuntimePrivateState | null, next: SwarmRuntimePrivateState) {
  const deltas = new Map<string, bigint>();
  function account(state: SwarmRuntimePrivateState, sign: bigint) {
    for (const row of state.parentAlertOverflows ?? []) {
      const key = swarmParentAlertOverflowKey(row);
      deltas.set(key, (deltas.get(key) ?? 0n) + sign * BigInt(row.count));
    }
    for (const alert of state.parentAlerts ?? []) {
      if (!alert.overflowCount && !alert.frozenOverflowCount) continue;
      const key = swarmParentAlertOverflowKey({ recipientId: alert.recipientId, peerWakeRequired: alert.peerWakeRequired === true });
      const count = BigInt(alert.overflowCount ?? 0) + BigInt(alert.frozenOverflowCount ?? 0);
      deltas.set(key, (deltas.get(key) ?? 0n) + sign * count);
    }
  }
  if (previous) account(previous, -1n);
  account(next, 1n);
  let added = 0n;
  for (const delta of deltas.values()) if (delta > 0n) added += delta;
  return Math.min(Number.MAX_SAFE_INTEGER, Number(added));
}
export type SwarmStoreResult =
  | { ok: true; state: SwarmRootRuntimeState }
  | {
      ok: false;
      code: SwarmBoardErrorCode | "SNAPSHOT_CORRUPTED" | "ROOT_NOT_FOUND" | "NOT_RECONCILED" | "WRITE_FAILED";
      committedOnDisk?: boolean;
    };

export interface SwarmStoreOptions {
  directory?: string;
  paseoHome?: string;
  now?: () => number;
}

// An absent second argument denotes the in-memory markReconciled publication.
// Only committed transitions into a binding count, including SDK recovery.
type BindingChange = { runId: string; taskId: string; attempt: number };
type Listener = (event: SwarmStoreChangeEvent, bindings?: readonly BindingChange[]) => void;
type Reason = SwarmStoreChangeEvent["reason"];
type Queue = Map<string, Promise<void>>;

export function fileName(server: string, root: string) {
  // The board ID schemas also exclude the separator.
  serverId.parse(server);
  rootCommanderId.parse(root);
  return createHash("sha256").update(server + "\0" + root).digest("hex").slice(0, 32) + ".json";
}

function immutable<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Reconciliation may bind, release or expire existing dispatches. Reusing an ID
// with a different request (including a later expiry) is a new reservation.
function onlyReconciles(previous: SwarmReservationLedger, next: SwarmReservationLedger, authorizeCreation = false) {
  const existing = new Map(previous.map(ticket => [ticket.dispatchId, ticket]));
  return next.every(ticket => {
    const prior = existing.get(ticket.dispatchId);
    if (!prior) return false;
    if (ticket === prior) return true;
    if (authorizeCreation && prior.status === "reserved" && prior.consumedAtMs == null && ticket.consumedAtMs != null &&
        (ticket.status === "bound" || (ticket.status === "reserved" && ticket.createNonce))) {
      return isDeepStrictEqual({
        ...prior, status: ticket.status, updatedAtMs: ticket.updatedAtMs,
        ...(ticket.status === "bound" ? { boundAgentId: ticket.boundAgentId } : { createNonce: ticket.createNonce }),
        consumedAtMs: ticket.consumedAtMs, consumedWorkspaceId: ticket.consumedWorkspaceId,
      }, ticket);
    }
    if (ticket.status === "reserved" || prior.status === "expired" || prior.status === "released") {
      return isDeepStrictEqual(prior, ticket);
    }
    const updated = { ...prior, status: ticket.status, updatedAtMs: ticket.updatedAtMs };
    if (prior.status === "reserved" && ticket.status === "bound") updated.boundAgentId = ticket.boundAgentId;
    if ((ticket.status === "released" || ticket.status === "expired") && ticket.releaseReason != null) {
      updated.releaseReason = ticket.releaseReason;
    }
    return isDeepStrictEqual(updated, ticket);
  });
}

async function readSnapshot(path: string): Promise<SwarmPersistedRootState | "corrupt" | null> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_SWARM_SNAPSHOT_BYTES) return "corrupt";
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size || !isUtf8(bytes.subarray(0, offset))) return "corrupt";
    const raw = JSON.parse(bytes.toString("utf8", 0, offset));
    if (raw && !Object.hasOwn(raw, "journal")) {
      const legacy = validateSwarmRootV017(raw);
      if (legacy.ok) return legacy.snapshot;
    }
    const parsed = SwarmPersistedRootStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : "corrupt";
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ELOOP") return "corrupt";
    throw error;
  } finally {
    await file?.close();
  }
}

interface LifecycleReceipt {
  operationId: string;
  fingerprint: string;
}

function withReceipt(board: SwarmBoardSnapshot, receipt?: LifecycleReceipt): SwarmBoardSnapshot {
  if (!receipt) return board;
  const revision = board.revision + 1;
  const entry = { ...receipt, agentId: board.rootCommanderId, revision };
  return { ...board, revision, operationReceipts: [...board.operationReceipts, entry].slice(-MAX_SWARM_OPERATION_RECEIPTS) };
}

function safeToPrune(state: SwarmPersistedRootState) {
  if (state.permissionDeliveries?.length || hasPendingSwarmRuntimeWork(state)) return false;
  const { board, reservations } = state;
  if (board.fileClaims?.length || board.returnedWorktrees?.length || board.brief?.status === "pending" || board.briefMode === "required") return false;
  if (board.status === "completed") return true;
  if (board.status !== "draining" || reservations.some(item => item.status === "reserved" || item.status === "bound")) return false;
  return !board.tasks.some(task =>
    (task.ownerAgentId && task.status !== "done" && task.status !== "failed") ||
    (task.isolation === "worktree" && task.integrationStatus !== "merged"));
}

// A run boundary cancels delivery, but the previous recipient may still have the queued message.
function retirePermissions(state: SwarmPersistedRootState | null) {
  if (!state?.permissionDeliveries?.length) return {};
  const permissionDeliveries = state.permissionDeliveries
    .filter(item => item.status !== "standby")
    .map(item => ({
      ...item, status: item.status === "pending" || item.status === "unacked" ? "unacked" as const : "retract" as const,
    }));
  return { permissionDeliveries };
}

export class InvalidSwarmSnapshotError extends Error {}

export class SwarmStore {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly roots = new Map<string, SwarmRootRuntimeState>();
  private readonly claimCoordinators = new Map<string, WorkspaceClaimCoordinator>();
  private readonly pendingBriefs = new Map<string, {
    serverId: string; rootCommanderId: string; memberIds: readonly string[];
  }>();
  private readonly corruptBriefKeys = new Set<string>();
  private activeBriefScanClearEpochs: Map<string, number> | null = null;
  private briefScan?: Promise<void>;
  private readonly writes: Queue = new Map();
  private readonly lock = new AsyncLocalStorage<{ key: string; queue: Queue; active: boolean }>();
  private readonly pendingManualLeases = new Map<string, ReadonlySet<string>>();
  private readonly listeners = new Set<Listener>();
  private disposed = false;
  private pruneCursor = 0;
  private claimDirectorySeen = false;

  setClaimCoordinator(serverId: string, coordinator: WorkspaceClaimCoordinator) {
    this.claimCoordinators.set(serverId, coordinator);
  }

  // The sibling survives removal of swarm-v1 itself. Record each known Root before
  // its first publication so a torn creation or a missing snapshot fails closed.
  private async claimDirectory() {
    const fence = this.directory + ".claims-v1";
    const entries = await opendir(fence).catch(error => {
      if (isMissing(error)) return null;
      throw error;
    });
    const known: string[] = [];
    if (entries) {
      for await (const entry of entries) {
        if (!entry.isDirectory()) throw new Error("CLAIM_INDEX_UNAVAILABLE");
        known.push(entry.name);
      }
    } else {
      if (this.claimDirectorySeen) throw new Error("CLAIM_INDEX_UNAVAILABLE");
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await mkdir(fence, { recursive: true, mode: 0o700 });
    }
    const handle = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const info = await handle.stat({ bigint: true }).finally(() => handle.close());
    const identity = "v1-" + info.dev + "-" + info.ino;
    if (!info.isDirectory() || (known.length && !known.includes(identity))) throw new Error("CLAIM_INDEX_UNAVAILABLE");
    if (!known.length) await mkdir(join(fence, identity), { recursive: true, mode: 0o700 });
    this.claimDirectorySeen = true;
    return { fence, identity, known };
  }

  constructor(options: SwarmStoreOptions = {}) {
    const home = options.paseoHome ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
    this.directory = options.directory ?? join(home, "plugin-data", "paseo-team-manager", "swarm-v1");
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: Listener): () => void {
    if (!this.disposed) this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getState(serverId: string, rootCommanderId: string) {
    return this.roots.get(fileName(serverId, rootCommanderId)) ?? null;
  }

  hasCorruptBriefKey(serverId: string, rootCommanderId: string) {
    return this.corruptBriefKeys.has(fileName(serverId, rootCommanderId));
  }

  listLoadedRoots() {
    return [...this.roots.values()];
  }

  // The first host context may be a subscription with no Commander IDs.
  // Discover candidates without hydrating other hosts or requiring a host lookup on an empty store.
  async listPermissionRoots(signal: AbortSignal, includeRuntimeWork = false) {
    const names = await readdir(this.directory).catch(error => {
      if (isMissing(error)) return [];
      throw error;
    });
    const roots: { serverId: string; rootCommanderId: string }[] = [];
    for (const key of names) {
      if (signal.aborted || this.disposed) break;
      if (!/^[a-f0-9]{32}\.json$/.test(key)) continue;
      await this.enqueue(key, async () => {
        const cached = this.roots.get(key);
        const snapshot = cached ?? await readSnapshot(join(this.directory, key));
        if (signal.aborted || this.disposed || !snapshot || snapshot === "corrupt" || cached?.corrupted ||
            fileName(snapshot.serverId, snapshot.rootCommanderId) !== key) return;
        const hasBindings = snapshot.board.status !== "completed" &&
            snapshot.reservations.some(ticket => ticket.status === "bound" && ticket.deliveryOwner === "doorbell" &&
              ticket.boundAgentId && ticket.generation === snapshot.runGeneration && ticket.runId === snapshot.board.runId &&
              ticket.rootCommanderId === snapshot.rootCommanderId);
        const recover = includeRuntimeWork && snapshot.board.status !== "completed" &&
          (hasPendingSwarmRuntimeWork(snapshot) || snapshot.capacityDeferrals?.length ||
            snapshot.reservations.some(ticket => ticket.status === "reserved" || ticket.status === "bound"));
        if (!recover && !hasBindings && !snapshot.permissionDeliveries?.length) return;
        roots.push({ serverId: snapshot.serverId, rootCommanderId: snapshot.rootCommanderId });
      });
    }
    return roots;
  }

  // Completed boards can still have unfinished queue withdrawals.
  async loadUnfinishedRoots(server: string, ids: readonly string[], signal: AbortSignal) {
    const missing = ids.filter(id => rootCommanderId.safeParse(id).success && !this.getState(server, id));
    if (!missing.length || signal.aborted) return;
    const names = new Set(await readdir(this.directory).catch(error => {
      if (isMissing(error)) return [];
      throw error;
    }));
    for (const id of missing) {
      if (signal.aborted || this.disposed) return;
      const key = fileName(server, id);
      if (!names.has(key)) continue;
      await this.enqueue(key, () => this.load(key, server, id, { readOnly: true, unfinishedOnly: true }));
    }
  }

  isRootLockHeld() {
    return !!this.lock.getStore()?.active;
  }

  private cacheRoot(key: string, state: SwarmRootRuntimeState) {
    this.roots.set(key, state);
    if (state.corrupted) this.corruptBriefKeys.add(key);
    this.indexBrief(key, state);
  }

  private indexBrief(key: string, state: SwarmPersistedRootState) {
    const { serverId, rootCommanderId, board, reservations } = state;
    if (checkSwarmBriefPlan(board.brief, { briefMode: board.briefMode, newRun: board.status === "completed" }).ok) {
      this.pendingBriefs.delete(key);
      return;
    }
    const memberIds = reservations.flatMap(ticket =>
      ticket.status === "bound" && ticket.boundAgentId ? [ticket.boundAgentId] : []);
    this.pendingBriefs.set(key, { serverId, rootCommanderId, memberIds });
  }

  private clearCorruptBriefKey(key: string) {
    this.corruptBriefKeys.delete(key);
    const clearEpochs = this.activeBriefScanClearEpochs;
    if (clearEpochs) clearEpochs.set(key, (clearEpochs.get(key) ?? 0) + 1);
  }

  // Recover only the gate identities. Do not hydrate, reconcile or quarantine unrelated Roots.
  private async scanBriefRoots() {
    const clearEpochs = new Map<string, number>();
    this.activeBriefScanClearEpochs = clearEpochs;
    try {
      const names = await readdir(this.directory).catch(error => {
        if (isMissing(error)) return [];
        throw error;
      });
      // Only suspect entries need the Root queue. A load or reset may have cleared them during readdir.
      const recordCorruption = (key: string, quarantined: boolean) => this.enqueue(key, async () => {
        if (clearEpochs.has(key)) return;
        if (quarantined) {
          const missing = await lstat(join(this.directory, key + ".corrupt")).then(() => false, isMissing);
          if (missing) return;
        } else if (this.roots.has(key)) return;
        this.corruptBriefKeys.add(key);
      });
      const coldKeys: string[] = [];
      for (const name of names) {
        const match = /^([a-f0-9]{32}\.json)(\.corrupt)?$/.exec(name);
        if (!match) continue;
        const [, key, quarantined] = match;
        if (quarantined) await recordCorruption(key, true);
        else if (!this.roots.has(key)) coldKeys.push(key);
      }
      for (const key of coldKeys) {
        const state = await readSnapshot(join(this.directory, key));
        // A concurrent load or publication supersedes this disk observation.
        if (!state || this.roots.has(key)) continue;
        if (state === "corrupt" || fileName(state.serverId, state.rootCommanderId) !== key) {
          await recordCorruption(key, false);
        } else {
          this.indexBrief(key, state);
        }
      }
    } finally {
      this.activeBriefScanClearEpochs = null;
    }
  }

  async readPendingBriefGateState() {
    this.briefScan ??= this.scanBriefRoots().catch(error => {
      this.briefScan = undefined;
      throw error;
    });
    await this.briefScan;
    return { roots: [...this.pendingBriefs.values()], corruptKeys: new Set(this.corruptBriefKeys) };
  }

  /** Index recovery reads cold Roots too. A missing or quarantined holder must fence new claims. */
  async readClaimRoots(server: string) {
    const roots: SwarmPersistedRootState[] = [];
    const claimRoots: WorkspaceClaimRoot[] = [];
    const incomplete = { complete: false, roots, claimRoots, version: undefined, rootDigests: undefined };
    try {
      const { fence, known, identity } = await this.claimDirectory();
      const names = new Set(await readdir(this.directory));
      for (const entry of known) {
        if (entry !== identity && (!/^[a-f0-9]{32}\.json$/.test(entry) || !names.has(entry))) return incomplete;
      }
      for (const [name, state] of this.roots) {
        if (state.serverId === server && (!names.has(name) || state.corrupted)) return incomplete;
      }
      for (const name of names) {
        if (/^[a-f0-9]{32}\.json\.corrupt$/.test(name)) return incomplete;
        if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
        const state = await readSnapshot(join(this.directory, name));
        if (!state || state === "corrupt" || fileName(state.serverId, state.rootCommanderId) !== name) return incomplete;
        if (!known.includes(name)) await mkdir(join(fence, name), { recursive: true, mode: 0o700 });
        if (state.serverId !== server) continue;
        // A rebuild must respect holders still published in memory. Compare before
        // filtering completed snapshots, since an external edit could retire a Root.
        const loaded = this.roots.get(name);
        if (loaded && workspaceClaimDigest(loaded) !== workspaceClaimDigest(state)) return incomplete;
        if (state.board.status !== "completed" || state.board.returnedWorktrees?.length || hasPendingSwarmRuntimeWork(state)) {
          roots.push(state);
          claimRoots.push(projectWorkspaceClaimRoot(state));
        }
      }
    } catch {
      return incomplete;
    }
    claimRoots.sort((a, b) => a.rootCommanderId.localeCompare(b.rootCommanderId));
    const rootDigests = new Map(claimRoots.map(root => [root.rootCommanderId, workspaceClaimDigest(root)]));
    const version = createHash("sha256").update(JSON.stringify([...rootDigests])).digest("hex");
    return { complete: true, roots, claimRoots, version, rootDigests };
  }

  private enqueue<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("SwarmStore is disposed"));
    return this.serialize(key, fn);
  }

  private serialize<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const parent = this.lock.getStore();
    const queue = parent?.active && parent.key === key ? parent.queue : this.writes;
    const previous = queue.get(key) ?? Promise.resolve();
    const operation = previous.then(fn);
    const settled = operation.then(() => {}, () => {});
    queue.set(key, settled);
    void settled.then(() => {
      if (queue.get(key) === settled) queue.delete(key);
    });
    return operation;
  }

  /** Only for short local operations. Take host snapshots before entering the queue.
   * Same-root store calls within fn serialize locally, including concurrent siblings. */
  withRootLock<T>(serverId: string, rootCommanderId: string, fn: () => T | Promise<T>): Promise<T> {
    const key = fileName(serverId, rootCommanderId);
    return this.enqueue(key, async () => {
      const scope = { key, queue: new Map<string, Promise<void>>(), active: true };
      try {
        return await this.lock.run(scope, fn);
      } finally {
        scope.active = false;
        await scope.queue.get(key);
      }
    });
  }

  ensureLoaded(serverId: string, rootCommanderId: string, options: { readOnly?: boolean } = {}): Promise<SwarmRootRuntimeState | null> {
    const key = fileName(serverId, rootCommanderId);
    return this.enqueue(key, () => this.load(key, serverId, rootCommanderId, options));
  }

  private async load(
    key: string, serverId: string, rootCommanderId: string,
    { readOnly, unfinishedOnly }: { readOnly?: boolean; unfinishedOnly?: boolean } = {},
  ): Promise<SwarmRootRuntimeState | null> {
    const cached = this.roots.get(key);
    if (cached) return cached;
    const path = join(this.directory, key);
    const snapshot = await readSnapshot(path);
    if (unfinishedOnly && (!snapshot || snapshot === "corrupt" ||
        (snapshot.board.status === "completed" && !snapshot.permissionDeliveries?.length) ||
        snapshot.serverId !== serverId || snapshot.rootCommanderId !== rootCommanderId)) return null;
    const quarantine = path + ".corrupt";
    if (snapshot && snapshot !== "corrupt" && snapshot.serverId === serverId && snapshot.rootCommanderId === rootCommanderId) {
      // A read-only subscription may hydrate a valid replacement before the first Brief scan.
      const missing = await lstat(quarantine).then(() => false, isMissing);
      if (missing) this.clearCorruptBriefKey(key);
      else this.corruptBriefKeys.add(key);
      const state = immutable({ ...snapshot, reconciled: false, corrupted: false });
      this.cacheRoot(key, state);
      return state;
    }

    // The quarantine file doubles as a durable fence across subsequent restarts.
    if (snapshot === null) {
      try {
        await lstat(quarantine);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    } else {
      this.corruptBriefKeys.add(key);
      if (readOnly) throw new InvalidSwarmSnapshotError("Invalid Swarm snapshot");
      await rename(path, quarantine).catch(() => {});
    }
    const nowMs = this.now();
    const empty = createSwarmBoard({ serverId, rootCommanderId, runId: randomUUID(), generation: 1, nowMs });
    if (!empty.ok) throw new Error(empty.code);
    const state = immutable<SwarmRootRuntimeState>({
      version: 1, serverId, rootCommanderId, configGeneration: "corrupt", runGeneration: 1,
      board: { ...empty.board, status: "draining" }, reservations: [], updatedAtMs: nowMs,
      reconciled: false, corrupted: true,
    });
    this.cacheRoot(key, state);
    return state;
  }

  private publish(key: string, state: SwarmRootRuntimeState, reason: Reason, bindings?: readonly BindingChange[]): SwarmStoreResult {
    this.cacheRoot(key, state);
    const { serverId, rootCommanderId, runId, generation, revision, status } = state.board;
    const event = Object.freeze({ serverId, rootCommanderId, runId, generation, revision, status,
      reason, updatedAtMs: state.updatedAtMs, ...((reason === "watchdog" || reason === "peer_wake") && { journalOnly: true as const }) });
    this.lock.exit(() => {
      for (const listener of this.listeners) {
        void Promise.resolve().then(() => {
          if (this.listeners.has(listener)) return listener(event, bindings);
        }).catch(() => {});
      }
    });
    return { ok: true, state };
  }

  // The claim sentinel is separate from snapshot enumeration. Retain only a
  // decimal high-water mark, keyed by the existing server/Root filename.
  private async generationFloor(key: string) {
    const { fence, identity } = await this.claimDirectory();
    const directory = join(fence, identity);
    const path = join(directory, key + ".generation");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!file) return { directory, path, floor: 0 };
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 16) throw new InvalidSwarmSnapshotError("Invalid generation floor");
      const raw = await file.readFile("utf8");
      const floor = Number(raw);
      if (!Number.isSafeInteger(floor) || floor < 1 || raw !== String(floor)) {
        throw new InvalidSwarmSnapshotError("Invalid generation floor");
      }
      return { directory, path, floor };
    } finally {
      await file.close();
    }
  }

  /** Called under the Root queue both for plan/brief drafts and their final CAS. */
  async nextRunGeneration(server: string, root: string, previous: SwarmRootRuntimeState | null) {
    const { floor } = await this.generationFloor(fileName(server, root));
    return Math.max(floor, previous?.runGeneration ?? 0) + 1;
  }

  private async retainGeneration(key: string, generation: number) {
    const { directory, path, floor } = await this.generationFloor(key);
    if (floor >= generation) return;
    const tmp = join(directory, "." + randomUUID() + ".tmp");
    try {
      const file = await open(tmp, "wx", 0o600);
      try {
        await file.writeFile(String(generation));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tmp, path);
      if (process.platform !== "win32") {
        const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        await parent.sync().finally(() => parent.close());
      }
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  private async writeSnapshot(path: string, json: string, shouldCommit?: CommitGuard): Promise<boolean> {
    const tmp = join(this.directory, "." + randomUUID() + ".tmp");
    try {
      const { fence } = await this.claimDirectory();
      if (process.platform !== "win32") {
        const directory = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          if (((await directory.stat()).mode & 0o777) !== 0o700) await directory.chmod(0o700);
        } finally {
          await directory.close();
        }
      }
      const file = await open(tmp, "wx", 0o600);
      try {
        await file.writeFile(json);
        await file.sync();
      } finally {
        await file.close();
      }
      if (shouldCommit && !await shouldCommit("prepare")) return false;
      const marker = join(fence, basename(path));
      const added = await mkdir(marker, { recursive: true, mode: 0o700 });
      try {
        if (shouldCommit && !await shouldCommit("beforeRename")) {
          if (added) await rmdir(marker);
          return false;
        }
        await rename(tmp, path);
      } catch (error) {
        if (added) await rmdir(marker).catch(() => {});
        throw error;
      }
      // A directory sync can be unsupported (EPERM/EINVAL). The rename is
      // already committed, so never report a pre-commit failure past this point.
      const parent = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        .catch(() => null);
      if (parent) {
        await parent.sync().catch(() => {});
        await parent.close().catch(() => {});
      }
      return true;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  private async commit(
    key: string, candidate: SwarmPersistedRootState, reconciled: boolean, reason: Reason,
    shouldCommit?: CommitGuard, beforePublish?: () => void, context?: SwarmRootPatch["context"],
    { parentAlertOverflowDelta }: { parentAlertOverflowDelta?: number } = {},
  ): Promise<SwarmStoreResult> {
    const privateState = swarmPrivateFields(candidate);
    if (Object.keys(privateState).length) {
      try {
        const trimmed = pruneSwarmRuntimePrivateState(privateState);
        candidate = { ...candidate };
        for (const key of Object.keys(swarmRuntimePrivateFields) as (keyof SwarmRuntimePrivateState)[]) delete candidate[key];
        Object.assign(candidate, trimmed);
      } catch (error) {
        return { ok: false, code: error instanceof RangeError ? "SNAPSHOT_TOO_LARGE" : "INVALID_SNAPSHOT" };
      }
    }
    if (reason !== "watchdog") {
      // Derive from the last publication, including for compensating restores.
      try {
        const previous = this.roots.get(key) ?? null;
        // Staging can occur in board, lifecycle or dispatch transactions. Append
        // the Root event after their explicitly addressed sequence numbers.
        const overflow = parentAlertOverflowDelta ?? addedOverflow(previous, candidate);
        if (!Number.isSafeInteger(overflow) || overflow < 0) return { ok: false, code: "INVALID_SNAPSHOT" };
        if (overflow > 0) context = { ...context, explicitEvents: [...context?.explicitEvents ?? [], {
          kind: "peer_wake", targetAgentId: candidate.rootCommanderId, wakeReason: "blocker",
          deliveryStatus: "deferred", summary: "PARENT_ALERT_OVERFLOW", count: overflow,
        }] };
        const prepared = prepareSwarmJournalCommit<SwarmPersistedRootState>(
          previous, candidate, { ...context, atMs: this.now() }, deriveSwarmEvents,
        );
        if (!prepared.ok) return prepared;
        candidate = prepared.state;
      } catch {
        return { ok: false, code: "INVALID_SNAPSHOT" };
      }
    }
    const parsed = SwarmPersistedRootStateSchema.safeParse(candidate);
    if (!parsed.success) return { ok: false, code: "INVALID_SNAPSHOT" };
    const json = JSON.stringify(parsed.data);
    if (Buffer.byteLength(json, "utf8") > MAX_SWARM_SNAPSHOT_BYTES) return { ok: false, code: "SNAPSHOT_TOO_LARGE" };
    const path = join(this.directory, key);
    let diskCommitted = false;
    let rollbackFailed = false;
    const finish = this.claimCoordinators.get(candidate.serverId)?.trackLocalWrite(this.roots.get(key), parsed.data);
    let committed = false;
    try {
      if (!await this.writeSnapshot(path, json, shouldCommit)) return { ok: false, code: "VERSION_CONFLICT" };
      diskCommitted = true;

      // A resume or cancellation can arrive while rename is in flight. Restore
      // the still-published snapshot under the same Root lock before any reader runs.
      let approved = true;
      try {
        const result = shouldCommit?.("afterRename") ?? true;
        approved = typeof result === "boolean" ? result : await result;
      } catch {
        approved = false;
      }
      if (!approved) {
        const current = this.roots.get(key);
        if (!current || current.corrupted) {
          // A first run has no previous file. A reset still has its quarantine.
          const { fence } = await this.claimDirectory();
          await unlink(path);
          if (!current) await rmdir(join(fence, key)).catch(() => {});
        } else {
          const { reconciled, corrupted, ...previous } = current;
          await this.writeSnapshot(path, JSON.stringify(previous));
        }
        return { ok: false, code: "VERSION_CONFLICT" };
      }
      committed = true;
    } catch {
      if (!diskCommitted) return { ok: false, code: "WRITE_FAILED" };
      // The first rename still owns the path. Publish that snapshot before reporting the failed rollback.
      rollbackFailed = true;
    } finally {
      finish?.(committed || rollbackFailed);
    }
    if (reason === "reset") {
      // A failed quarantine removal must keep the gate closed across this process and the next.
      const cleared = await unlink(path + ".corrupt").then(() => true, isMissing);
      if (cleared) this.clearCorruptBriefKey(key);
      else this.corruptBriefKeys.add(key);
    }
    const state = immutable({ ...parsed.data, reconciled, corrupted: false });
    // Disk has committed. Keep the synchronous handoff and publication in the same turn.
    try {
      beforePublish?.();
    } catch {
      console.warn("Swarm snapshot committed but its beforePublish callback failed.");
    }
    const previous = new Map(this.roots.get(key)?.reservations
      .filter(ticket => ticket.status === "bound").map(ticket => [ticket.dispatchId, ticket.boundAgentId]));
    const bindings = state.reservations.filter(ticket =>
      ticket.status === "bound" && previous.get(ticket.dispatchId) !== ticket.boundAgentId)
      .map(ticket => Object.freeze({ runId: ticket.runId, taskId: ticket.taskId, attempt: ticket.taskAttempt ?? 1 }));
    const published = this.publish(key, state, reason, Object.freeze(bindings));
    if (rollbackFailed) return committedWriteFailure(state);
    return published;
  }

  saveWatchdogEdges(
    base: SwarmRootRuntimeState, warnings: readonly JournalWarning[], previous: readonly JournalWarning[], atMs: number,
  ): Promise<SwarmStoreResult> {
    return this.updateRoot(base.serverId, base.rootCommanderId, (key, state) => {
      const { reconciled, corrupted, ...persisted } = state;
      const prepared = prepareWatchdogJournalCommit(persisted, warnings, atMs, previous);
      if (!prepared) return { ok: true, state };
      if (!prepared.ok) return prepared;
      return this.commit(key, prepared.state, reconciled, "watchdog");
    }, base);
  }

  getOrCreateRun(
    serverId: string, rootCommanderId: string, configGeneration: string,
    options: { newRun?: boolean; initial?: SwarmInitialRoot; shouldCommit?: CommitGuard } = {},
  ): Promise<SwarmStoreResult> {
    return this.startRun(serverId, rootCommanderId, configGeneration, options.newRun ? "new" : "ensure",
      undefined, options.initial, options.shouldCommit);
  }

  resetCorruptedRoot(serverId: string, rootCommanderId: string, configGeneration: string, receipt?: LifecycleReceipt, shouldCommit?: CommitGuard) {
    return this.startRun(serverId, rootCommanderId, configGeneration, "reset", receipt, undefined, shouldCommit);
  }

  private startRun(
    serverId: string, rootCommanderId: string, configGeneration: string, mode: "ensure" | "new" | "reset",
    receipt?: LifecycleReceipt, initial?: SwarmInitialRoot, shouldCommit?: CommitGuard,
  ): Promise<SwarmStoreResult> {
    const key = fileName(serverId, rootCommanderId);
    return this.enqueue<SwarmStoreResult>(key, async () => {
      const prev = await this.load(key, serverId, rootCommanderId);
      if (shouldCommit && !await shouldCommit("prepare")) return { ok: false, code: "VERSION_CONFLICT" };
      if (mode === "reset" && !prev?.corrupted) return { ok: false, code: "INVALID_TRANSITION" };
      if (mode === "ensure" && prev) {
        if (prev.corrupted) return { ok: false, code: "SNAPSHOT_CORRUPTED" };
        if (prev.board.status !== "completed") {
          return { ok: true, state: prev };
        }
      }
      if (prev && hasPendingSwarmRuntimeWork(prev)) return { ok: false, code: "INVALID_TRANSITION" };
      const nowMs = Math.max(this.now(), prev?.updatedAtMs ?? 0);
      const runGeneration = await this.nextRunGeneration(serverId, rootCommanderId, prev).catch(() => null);
      if (shouldCommit && !await shouldCommit("prepare")) return { ok: false, code: "VERSION_CONFLICT" };
      if (!runGeneration) return { ok: false, code: "WRITE_FAILED" };
      if (initial) {
        if (initial.board.generation !== runGeneration || initial.board.status !== "active" ||
            initial.board.runId === prev?.board.runId) return { ok: false, code: "VERSION_CONFLICT" };
        return this.commit(key, {
          version: 1, serverId, rootCommanderId, configGeneration, runGeneration, ...initial, ...retirePermissions(prev), updatedAtMs: nowMs,
        }, true, prev?.corrupted ? "reset" : "lifecycle", shouldCommit, undefined,
        { actorAgentId: rootCommanderId, actorRoleId: "commander" });
      }
      const next = createSwarmBoard({ serverId, rootCommanderId, runId: randomUUID(), generation: runGeneration, nowMs });
      if (!next.ok) return next;
      // Old bindings still occupy capacity. An earlier dispatch cannot bind a fresh run.
      const reservations = (prev?.reservations ?? [])
        .filter(ticket => ticket.status === "bound" || ticket.status === "reserved")
        .map(ticket => ticket.status === "bound" ? ticket
          : { ...ticket, status: "expired" as const, updatedAtMs: Math.max(nowMs, ticket.updatedAtMs) });
      return this.commit(key, {
        version: 1, serverId, rootCommanderId, configGeneration, runGeneration,
        board: withReceipt(next.board, receipt), reservations, ...retirePermissions(prev), updatedAtMs: nowMs,
      }, !prev || prev.corrupted || prev.reconciled, prev?.corrupted ? "reset" : "lifecycle", shouldCommit);
    });
  }

  /** Only undelivered tickets in the same response share the SDK siblings' elapsed time. */
  async withManualLeases<T>(manualIds: readonly string[], autoIds: ReadonlySet<string>, dispatch: () => Promise<T>) {
    for (const id of manualIds) this.pendingManualLeases.set(id, autoIds);
    try {
      return await dispatch();
    } finally {
      for (const id of manualIds) this.pendingManualLeases.delete(id);
    }
  }

  /** A snapshot obtained before an external call may only replace that exact state. */
  saveState(base: SwarmRootRuntimeState, patch: SwarmRootPatch) {
    // Fold lease renewal into the automatic job's own write. Never replace the digest,
    // extend a delivered ticket or revive a released, expired or consumed reservation.
    if (patch.dispatchJobs && this.pendingManualLeases.size) {
      const phases = new Map(base.dispatchJobs?.map(job => [job.dispatchId, job.phase]));
      const changed = patch.dispatchJobs.filter(job => phases.has(job.dispatchId) && phases.get(job.dispatchId) !== job.phase);
      if (changed.length) {
        const reservations = (patch.reservations ?? base.reservations).map(ticket => {
          const siblings = this.pendingManualLeases.get(ticket.dispatchId);
          if (!siblings || !ticket.ticketDigest || ticket.status !== "reserved" || ticket.createNonce) return ticket;
          const atMs = changed.reduce((at, job) => siblings.has(job.dispatchId) ? Math.max(at, job.phaseUpdatedAtMs) : at, 0);
          if (atMs <= ticket.createdAtMs) return ticket;
          return { ...ticket, createdAtMs: atMs, updatedAtMs: atMs, expiresAtMs: atMs + (ticket.expiresAtMs - ticket.createdAtMs) };
        });
        patch = { ...patch, reservations };
      }
    }
    return this.mutateRoot(base.serverId, base.rootCommanderId, () => patch, base);
  }

  /** Undo a just-published capacity change under the same Root lock, including the cold-start fence. */
  restoreState(
    current: SwarmRootRuntimeState, previous: SwarmRootRuntimeState, options?: { beforePublish?: () => void },
  ): Promise<SwarmStoreResult> {
    return this.updateRoot(current.serverId, current.rootCommanderId, key => {
      const { reconciled, corrupted, ...persisted } = previous;
      if (corrupted || previous.serverId !== current.serverId || previous.rootCommanderId !== current.rootCommanderId ||
          previous.runGeneration !== current.runGeneration || previous.configGeneration !== current.configGeneration ||
          !isDeepStrictEqual(previous.board, current.board)) return { ok: false, code: "VERSION_CONFLICT" };
      const changed = current.reservations.find(ticket =>
        !previous.reservations.some(prior => prior.dispatchId === ticket.dispatchId && isDeepStrictEqual(prior, ticket)));
      return this.commit(key, persisted, reconciled, "capacity", undefined, options?.beforePublish, {
        explicitEvents: [{ kind: "binding_reverted", ...(changed && { taskId: changed.taskId }) }],
      }, { parentAlertOverflowDelta: 0 });
    }, current);
  }

  private updateRoot(
    serverId: string, rootCommanderId: string,
    update: (key: string, state: SwarmRootRuntimeState) => SwarmStoreResult | Promise<SwarmStoreResult>,
    expected?: SwarmRootRuntimeState,
  ): Promise<SwarmStoreResult> {
    const key = fileName(serverId, rootCommanderId);
    return this.enqueue<SwarmStoreResult>(key, async () => {
      const state = await this.load(key, serverId, rootCommanderId);
      if (!state) return { ok: false, code: "ROOT_NOT_FOUND" };
      if (state.corrupted) return { ok: false, code: "SNAPSHOT_CORRUPTED" };
      if (expected && state !== expected) return { ok: false, code: "VERSION_CONFLICT" };
      return update(key, state);
    });
  }

  mutateRoot(
    serverId: string, rootCommanderId: string,
    mutate: (state: SwarmRootRuntimeState) => SwarmRootPatch | null, expected?: SwarmRootRuntimeState,
  ): Promise<SwarmStoreResult> {
    return this.updateRoot(serverId, rootCommanderId, (key, state) => {
      const patch = mutate(state);
      const board = patch?.board ?? state.board;
      const reservations = patch?.reservations ?? state.reservations;
      const extensions = swarmPrivateFields(patch ?? {});
      if (board === state.board && reservations === state.reservations && !patch?.markReconciled &&
          !patch?.context?.explicitEvents?.length && !Object.keys(extensions).length) return { ok: true, state };
      if (board.runId !== state.board.runId || board.revision < state.board.revision
        || board.createdAtMs !== state.board.createdAtMs || board.updatedAtMs < state.board.updatedAtMs) {
        return { ok: false, code: "VERSION_CONFLICT" };
      }
      const cancelledBrief = patch?.context?.action === "decide_brief" && state.board.status === "active" &&
        state.board.brief?.status === "pending" && !state.board.tasks.length && !board.brief && board.status === "completed";
      if (board.status !== state.board.status && !cancelledBrief) return { ok: false, code: "INVALID_TRANSITION" };
      if (!cancelledBrief && board.status === "completed" && board !== state.board) return { ok: false, code: "RUN_DRAINING" };
      if ((!state.reconciled || board.status !== "active") && !onlyReconciles(state.reservations, reservations, patch?.markReconciled)) {
        return { ok: false, code: state.reconciled ? "RUN_DRAINING" : "NOT_RECONCILED" };
      }
      const { reconciled, corrupted, ...persisted } = state;
      return this.commit(key, {
        ...persisted, ...extensions, board, reservations: [...reservations],
        updatedAtMs: Math.max(state.updatedAtMs, board.updatedAtMs, this.now()),
      }, reconciled || !!patch?.markReconciled, board !== state.board ? "board" :
        patch?.context?.explicitEvents?.some(event => event.kind === "peer_wake") ? "peer_wake" : "capacity",
      patch?.shouldCommit, patch?.beforePublish, patch?.context, { parentAlertOverflowDelta: patch?.parentAlertOverflowAdded });
    }, expected);
  }

  markReconciled(serverId: string, rootCommanderId: string, expected?: SwarmRootRuntimeState): Promise<SwarmStoreResult> {
    return this.updateRoot(serverId, rootCommanderId, (key, state) => {
      if (state.reconciled) return { ok: true, state };
      return this.publish(key, Object.freeze({ ...state, reconciled: true }), "capacity");
    }, expected);
  }

  markDraining(serverId: string, rootCommanderId: string, shouldCommit?: CommitGuard, receipt?: LifecycleReceipt) {
    return this.transition(serverId, rootCommanderId, "draining", receipt, shouldCommit);
  }

  completeRun(serverId: string, rootCommanderId: string, receipt?: LifecycleReceipt, shouldCommit?: CommitGuard) {
    return this.transition(serverId, rootCommanderId, "completed", receipt, shouldCommit);
  }

  private transition(
    serverId: string, rootCommanderId: string, status: "draining" | "completed", receipt?: LifecycleReceipt, shouldCommit?: CommitGuard,
  ): Promise<SwarmStoreResult> {
    return this.updateRoot(serverId, rootCommanderId, (key, state) => {
      if (state.board.status === status) return { ok: true, state };
      // Once draining starts no ordinary notification can be sent. Preserve
      // all unresolved host receipts, including initial dispatch handoffs.
      const retired = {
        // An accepted first message has no unresolved host effect. Draining
        // prevents any new claim. Retire the unclaimed assignment on close.
        ...(status === "completed" && state.board.status === "draining" && state.dispatchJobs && {
          dispatchJobs: state.dispatchJobs.map(job => job.phase === "queued"
            ? { ...job, phase: "cancelled" as const, phaseUpdatedAtMs: Math.max(this.now(), job.phaseUpdatedAtMs) } : job),
        }),
        ...(state.pendingNotifications && { pendingNotifications: [] }),
        ...(state.capacityDeferrals && { capacityDeferrals: [] }),
        ...(status === "completed" && retirePermissions(state)),
        ...(state.criticalAlerts && { criticalAlerts: [] }),
        ...(state.deliveryState && { deliveryState: Object.fromEntries(Object.entries(state.deliveryState)
          .map(([key, cursor]) => [key, cursor.inFlightMessageId ? cursor : { ...cursor, retryCount: 0, nextRetryAtMs: null }])) }),
      };
      if (status === "completed" && (state.board.returnedWorktrees?.length ||
          hasPendingSwarmRuntimeWork({ ...state, ...retired }))) {
        return { ok: false, code: "INVALID_TRANSITION" };
      }
      const { runId, generation } = state.board;
      const nowMs = Math.max(this.now(), state.updatedAtMs);
      const actor = { serverId, rootCommanderId, runId, generation, agentId: rootCommanderId, roleId: "commander", bound: true };
      let board = state.board;
      const transitions = status === "completed" && receipt && board.status === "active"
        ? ["draining", "completed"] as const : [status];
      for (const target of transitions) {
        const result = resolveSwarmItem(board, {
          actor, operationId: randomUUID(), nowMs, resolution: { kind: "transition_run", status: target },
        });
        if (!result.ok) return result;
        board = result.board;
      }
      const { reconciled, corrupted, ...persisted } = state;
      const reservations = status === "completed" ? [] : state.reservations;
      return this.commit(key, {
        ...persisted, ...retired, board: withReceipt(board, receipt), reservations, updatedAtMs: nowMs,
      }, reconciled, "lifecycle", shouldCommit);
    });
  }

  pruneExpiredSnapshots(nowMs = this.now(), limit = Infinity, withIndex?: (
    state: SwarmPersistedRootState, remove: () => Promise<{ ok: boolean }>,
  ) => Promise<unknown>): Promise<number> {
    return this.enqueue("prune", async () => {
      z.int().nonnegative().parse(nowMs);
      const entries = await readdir(this.directory, { withFileTypes: true }).catch(error => {
        if (isMissing(error)) return [];
        throw error;
      });
      const names = entries.filter(entry => entry.isFile() && /^[0-9a-f]{32}\.json$/.test(entry.name)).map(entry => entry.name);
      let removed = 0;
      for (let i = 0; i < Math.min(limit, names.length); i++) {
        const name = names[this.pruneCursor++ % names.length];
        const path = join(this.directory, name);
        const candidate = await readSnapshot(path);
        if (!candidate || candidate === "corrupt" || fileName(candidate.serverId, candidate.rootCommanderId) !== name ||
            !safeToPrune(candidate) || nowMs - candidate.updatedAtMs <= SWARM_SNAPSHOT_RETENTION_MS) continue;
        // Take workspace gates before the Root queue and recheck the candidate under both locks.
        const remove = () => this.serialize(name, async () => {
          if (!isDeepStrictEqual(await readSnapshot(path), candidate)) return { ok: false };
          await this.retainGeneration(name, candidate.runGeneration);
          await unlink(path);
          await rmdir(join(this.directory + ".claims-v1", name)).catch(() => {});
          this.roots.delete(name);
          this.pendingBriefs.delete(name);
          removed++;
          return { ok: true };
        });
        if (withIndex) await withIndex(candidate, remove);
        else await remove();
      }
      return removed;
    });
  }

  async flush() {
    await Promise.all(this.writes.values());
  }

  async dispose() {
    this.disposed = true;
    this.listeners.clear();
    await this.flush();
    this.lock.disable();
    this.roots.clear();
    this.claimCoordinators.clear();
    this.pendingBriefs.clear();
    this.corruptBriefKeys.clear();
    this.activeBriefScanClearEpochs = null;
  }
}
