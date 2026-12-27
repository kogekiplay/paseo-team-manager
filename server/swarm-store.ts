import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, toUSVString } from "node:util";
import { z } from "zod";
import {
  createSwarmBoard, MAX_SWARM_OPERATION_RECEIPTS, MAX_SWARM_SNAPSHOT_BYTES, resolveSwarmItem, SWARM_SNAPSHOT_RETENTION_MS,
  SwarmBoardSnapshotSchema, type SwarmBoardErrorCode, type SwarmBoardSnapshot,
} from "../shared/swarm-board.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import { SwarmReservationSchema, type SwarmReservationLedger } from "../shared/swarm-capacity.ts";

import { deriveSwarmEvents, SwarmJournalSchema, type SwarmCommitContext } from "../shared/swarm-events.ts";
import { prepareSwarmJournalCommit, prepareWatchdogJournalCommit, type JournalWarning } from "./swarm-journal.ts";
import { validateSwarmRootV017 } from "./swarm-snapshot-compat.ts";

// UTF-8 hashing replaces lone surrogates with U+FFFD. Reject ambiguous keys.
const validUnicode = (id: string) => toUSVString(id) === id;
const serverId = SwarmBoardSnapshotSchema.shape.serverId.refine(validUnicode);
const rootCommanderId = SwarmBoardSnapshotSchema.shape.rootCommanderId.refine(validUnicode);
export const SwarmPersistedRootStateSchema = z.strictObject({
  version: z.literal(1),
  serverId,
  rootCommanderId,
  configGeneration: z.string().min(1),
  runGeneration: z.int().positive(),
  board: SwarmBoardSnapshotSchema,
  journal: SwarmJournalSchema.optional(),
  reservations: z.array(SwarmReservationSchema.strict()),
  updatedAtMs: z.int().nonnegative(),
}).refine(state => {
  const { board, runGeneration, reservations } = state;
  return board.serverId === state.serverId && board.rootCommanderId === state.rootCommanderId
    && board.generation === runGeneration && board.updatedAtMs <= state.updatedAtMs
    && new Set(reservations.map(ticket => ticket.dispatchId)).size === reservations.length
    && reservations.every(ticket => ticket.rootCommanderId === state.rootCommanderId
      && (ticket.generation === runGeneration ? ticket.runId === board.runId
        : ticket.generation < runGeneration && ticket.status !== "reserved" && ticket.runId !== board.runId));
});
export type SwarmPersistedRootState = z.infer<typeof SwarmPersistedRootStateSchema>;
export interface SwarmRootRuntimeState extends SwarmPersistedRootState {
  readonly reconciled: boolean;
  readonly corrupted: boolean;
}
export interface SwarmStoreChangeEvent extends Pick<SwarmBoardSnapshot,
  "serverId" | "rootCommanderId" | "runId" | "generation" | "revision" | "status" | "updatedAtMs"> {
  reason: "board" | "capacity" | "lifecycle" | "reset" | "watchdog";
  journalOnly?: true;
}
export interface SwarmRootPatch {
  board?: SwarmBoardSnapshot;
  reservations?: SwarmReservationLedger;
  shouldCommit?: () => boolean;
  beforePublish?: () => void;
  markReconciled?: boolean;
  context?: Omit<SwarmCommitContext, "atMs">;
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

type Listener = (event: SwarmStoreChangeEvent) => void;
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

function safeToPrune({ board, reservations }: SwarmPersistedRootState) {
  if (board.fileClaims?.length || board.returnedWorktrees?.length || board.brief?.status === "pending" || board.briefMode === "required") return false;
  if (board.status === "completed") return true;
  if (board.status !== "draining" || reservations.some(item => item.status === "reserved" || item.status === "bound")) return false;
  return !board.tasks.some(task =>
    (task.ownerAgentId && task.status !== "done" && task.status !== "failed") ||
    (task.isolation === "worktree" && task.integrationStatus !== "merged"));
}

export class InvalidSwarmSnapshotError extends Error {}

export class SwarmStore {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly roots = new Map<string, SwarmRootRuntimeState>();
  private readonly pendingBriefs = new Map<string, {
    serverId: string; rootCommanderId: string; memberIds: readonly string[];
  }>();
  private readonly corruptBriefKeys = new Set<string>();
  private activeBriefScanClearEpochs: Map<string, number> | null = null;
  private briefScan?: Promise<void>;
  private readonly writes: Queue = new Map();
  private readonly lock = new AsyncLocalStorage<{ key: string; queue: Queue; active: boolean }>();
  private readonly listeners = new Set<Listener>();
  private disposed = false;
  private pruneCursor = 0;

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
    const names = await readdir(this.directory).catch(error => {
      if (isMissing(error)) return [];
      throw error;
    });
    const roots: SwarmPersistedRootState[] = [];
    for (const name of names) {
      if (/^[a-f0-9]{32}\.json\.corrupt$/.test(name)) return { complete: false, roots };
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
      const state = await readSnapshot(join(this.directory, name));
      if (!state || state === "corrupt" || fileName(state.serverId, state.rootCommanderId) !== name) {
        return { complete: false, roots };
      }
      if (state.serverId === server && state.board.status !== "completed") roots.push(state);
    }
    return { complete: true, roots };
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
    return this.enqueue(key, () => this.load(key, serverId, rootCommanderId, options.readOnly));
  }

  private async load(key: string, serverId: string, rootCommanderId: string, readOnly = false): Promise<SwarmRootRuntimeState | null> {
    const cached = this.roots.get(key);
    if (cached) return cached;
    const path = join(this.directory, key);
    const snapshot = await readSnapshot(path);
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

  private publish(key: string, state: SwarmRootRuntimeState, reason: Reason): SwarmStoreResult {
    this.cacheRoot(key, state);
    const { serverId, rootCommanderId, runId, generation, revision, status } = state.board;
    const event = Object.freeze({ serverId, rootCommanderId, runId, generation, revision, status,
      reason, updatedAtMs: state.updatedAtMs, ...(reason === "watchdog" && { journalOnly: true as const }) });
    this.lock.exit(() => {
      for (const listener of this.listeners) {
        void Promise.resolve().then(() => {
          if (this.listeners.has(listener)) return listener(event);
        }).catch(() => {});
      }
    });
    return { ok: true, state };
  }

  private async writeSnapshot(path: string, json: string, shouldCommit?: () => boolean): Promise<boolean> {
    const tmp = join(this.directory, "." + randomUUID() + ".tmp");
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        const directory = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          if (((await directory.stat()).mode & 0o777) !== 0o700) await directory.chmod(0o700);
        } finally {
          await directory.close();
        }
      }
      await writeFile(tmp, json, { mode: 0o600, flag: "wx" });
      if (shouldCommit && !shouldCommit()) return false;
      await rename(tmp, path);
      return true;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  private async commit(
    key: string, candidate: SwarmPersistedRootState, reconciled: boolean, reason: Reason,
    shouldCommit?: () => boolean, beforePublish?: () => void, context?: SwarmRootPatch["context"],
  ): Promise<SwarmStoreResult> {
    if (reason !== "watchdog") {
      // Derive from the last publication, including for compensating restores.
      try {
        const prepared = prepareSwarmJournalCommit<SwarmPersistedRootState>(
          this.roots.get(key) ?? null, candidate, { ...context, atMs: this.now() }, deriveSwarmEvents,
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
    try {
      if (!await this.writeSnapshot(path, json, shouldCommit)) return { ok: false, code: "VERSION_CONFLICT" };
      diskCommitted = true;

      // A resume or cancellation can arrive while rename is in flight. Restore
      // the still-published snapshot under the same Root lock before any reader runs.
      if (shouldCommit && !shouldCommit()) {
        const current = this.roots.get(key);
        if (!current) throw new Error("Missing previous Swarm snapshot for rollback");
        const { reconciled, corrupted, ...previous } = current;
        await this.writeSnapshot(path, JSON.stringify(previous));
        return { ok: false, code: "VERSION_CONFLICT" };
      }
    } catch {
      if (!diskCommitted) return { ok: false, code: "WRITE_FAILED" };
      // The first rename still owns the path. Publish that snapshot before reporting the failed rollback.
      rollbackFailed = true;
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
    const published = this.publish(key, state, reason);
    if (rollbackFailed) return { ok: false, code: "WRITE_FAILED", committedOnDisk: true };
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
    options: { newRun?: boolean; initial?: Pick<SwarmPersistedRootState, "board" | "reservations"> } = {},
  ): Promise<SwarmStoreResult> {
    return this.startRun(serverId, rootCommanderId, configGeneration, options.newRun ? "new" : "ensure", undefined, options.initial);
  }

  resetCorruptedRoot(serverId: string, rootCommanderId: string, configGeneration: string, receipt?: LifecycleReceipt) {
    return this.startRun(serverId, rootCommanderId, configGeneration, "reset", receipt);
  }

  private startRun(
    serverId: string, rootCommanderId: string, configGeneration: string, mode: "ensure" | "new" | "reset",
    receipt?: LifecycleReceipt, initial?: Pick<SwarmPersistedRootState, "board" | "reservations">,
  ): Promise<SwarmStoreResult> {
    const key = fileName(serverId, rootCommanderId);
    return this.enqueue<SwarmStoreResult>(key, async () => {
      const prev = await this.load(key, serverId, rootCommanderId);
      if (mode === "reset" && !prev?.corrupted) return { ok: false, code: "INVALID_TRANSITION" };
      if (mode === "ensure" && prev) {
        if (prev.corrupted) return { ok: false, code: "SNAPSHOT_CORRUPTED" };
        if (prev.board.status !== "completed") {
          return { ok: true, state: prev };
        }
      }
      const nowMs = Math.max(this.now(), prev?.updatedAtMs ?? 0);
      const runGeneration = (prev?.runGeneration ?? 0) + 1;
      if (initial) {
        if (initial.board.generation !== runGeneration || initial.board.status !== "active" ||
            initial.board.runId === prev?.board.runId) return { ok: false, code: "VERSION_CONFLICT" };
        return this.commit(key, {
          version: 1, serverId, rootCommanderId, configGeneration, runGeneration, ...initial, updatedAtMs: nowMs,
        }, true, prev?.corrupted ? "reset" : "lifecycle", undefined, undefined,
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
        board: withReceipt(next.board, receipt), reservations, updatedAtMs: nowMs,
      }, !prev || prev.corrupted || prev.reconciled, prev?.corrupted ? "reset" : "lifecycle");
    });
  }

  /** A snapshot obtained before an external call may only replace that exact state. */
  saveState(base: SwarmRootRuntimeState, patch: SwarmRootPatch) {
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
      });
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
      if (board === state.board && reservations === state.reservations && !patch?.markReconciled &&
          !patch?.context?.explicitEvents?.length) return { ok: true, state };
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
        ...persisted, board, reservations: [...reservations],
        updatedAtMs: Math.max(state.updatedAtMs, board.updatedAtMs, this.now()),
      }, reconciled || !!patch?.markReconciled, board === state.board ? "capacity" : "board",
      patch?.shouldCommit, patch?.beforePublish, patch?.context);
    }, expected);
  }

  markReconciled(serverId: string, rootCommanderId: string, expected?: SwarmRootRuntimeState): Promise<SwarmStoreResult> {
    return this.updateRoot(serverId, rootCommanderId, (key, state) => {
      if (state.reconciled) return { ok: true, state };
      return this.publish(key, Object.freeze({ ...state, reconciled: true }), "capacity");
    }, expected);
  }

  markDraining(serverId: string, rootCommanderId: string) {
    return this.transition(serverId, rootCommanderId, "draining");
  }

  completeRun(serverId: string, rootCommanderId: string, receipt?: LifecycleReceipt) {
    return this.transition(serverId, rootCommanderId, "completed", receipt);
  }

  private transition(
    serverId: string, rootCommanderId: string, status: "draining" | "completed", receipt?: LifecycleReceipt,
  ): Promise<SwarmStoreResult> {
    return this.updateRoot(serverId, rootCommanderId, (key, state) => {
      if (state.board.status === status) return { ok: true, state };
      if (status === "completed" && state.board.returnedWorktrees?.length) return { ok: false, code: "INVALID_TRANSITION" };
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
        ...persisted, board: withReceipt(board, receipt), reservations, updatedAtMs: nowMs,
      }, reconciled, "lifecycle");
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
          await unlink(path);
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
    this.pendingBriefs.clear();
    this.corruptBriefKeys.clear();
    this.activeBriefScanClearEpochs = null;
  }
}
