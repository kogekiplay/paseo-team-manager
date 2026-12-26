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
import { SwarmReservationSchema, type SwarmReservationLedger } from "../shared/swarm-capacity.ts";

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
  reason: "board" | "capacity" | "lifecycle" | "reset";
}
export interface SwarmRootPatch {
  board?: SwarmBoardSnapshot;
  reservations?: SwarmReservationLedger;
  shouldCommit?: () => boolean;
  beforePublish?: () => void;
  markReconciled?: boolean;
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

function fileName(server: string, root: string) {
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
    const parsed = SwarmPersistedRootStateSchema.safeParse(JSON.parse(bytes.toString("utf8", 0, offset)));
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
  if (board.status === "completed") return true;
  if (board.status !== "draining" || reservations.some(item => item.status === "reserved" || item.status === "bound")) return false;
  return !board.tasks.some(task =>
    (task.ownerAgentId && task.status !== "done" && task.status !== "failed") ||
    (task.isolation === "worktree" && task.integrationStatus !== "merged"));
}

export class SwarmStore {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly roots = new Map<string, SwarmRootRuntimeState>();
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

  listLoadedRoots() {
    return [...this.roots.values()];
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
    if (snapshot && snapshot !== "corrupt" && snapshot.serverId === serverId && snapshot.rootCommanderId === rootCommanderId) {
      const state = immutable({ ...snapshot, reconciled: false, corrupted: false });
      this.roots.set(key, state);
      return state;
    }

    // The quarantine file doubles as a durable fence across subsequent restarts.
    const quarantine = path + ".corrupt";
    if (snapshot === null) {
      try {
        await lstat(quarantine);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    } else if (readOnly) {
      throw new Error("Invalid Swarm snapshot");
    } else {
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
    this.roots.set(key, state);
    return state;
  }

  private publish(key: string, state: SwarmRootRuntimeState, reason: Reason): SwarmStoreResult {
    this.roots.set(key, state);
    const { serverId, rootCommanderId, runId, generation, revision, status } = state.board;
    const event = Object.freeze({ serverId, rootCommanderId, runId, generation, revision, status,
      reason, updatedAtMs: state.updatedAtMs });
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
    shouldCommit?: () => boolean, beforePublish?: () => void,
  ): Promise<SwarmStoreResult> {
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
      if (reason === "reset") await unlink(path + ".corrupt").catch(() => {});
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
        }, true, prev?.corrupted ? "reset" : "lifecycle");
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
      return this.commit(key, persisted, reconciled, "capacity", undefined, options?.beforePublish);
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
      if (board === state.board && reservations === state.reservations && !patch?.markReconciled) return { ok: true, state };
      if (board.runId !== state.board.runId || board.revision < state.board.revision
        || board.createdAtMs !== state.board.createdAtMs || board.updatedAtMs < state.board.updatedAtMs) {
        return { ok: false, code: "VERSION_CONFLICT" };
      }
      if (board.status !== state.board.status) return { ok: false, code: "INVALID_TRANSITION" };
      if (board.status === "completed" && board !== state.board) return { ok: false, code: "RUN_DRAINING" };
      if ((!state.reconciled || board.status !== "active") && !onlyReconciles(state.reservations, reservations, patch?.markReconciled)) {
        return { ok: false, code: state.reconciled ? "RUN_DRAINING" : "NOT_RECONCILED" };
      }
      const { reconciled, corrupted, ...persisted } = state;
      return this.commit(key, {
        ...persisted, board, reservations: [...reservations],
        updatedAtMs: Math.max(state.updatedAtMs, board.updatedAtMs, this.now()),
      }, reconciled || !!patch?.markReconciled, board === state.board ? "capacity" : "board",
      patch?.shouldCommit, patch?.beforePublish);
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

  pruneExpiredSnapshots(nowMs = this.now(), limit = Infinity): Promise<number> {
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
        // Finish the accepted sweep even if dispose() starts during readdir.
        await this.serialize(name, async () => {
          const path = join(this.directory, name);
          const state = await readSnapshot(path);
          if (!state || state === "corrupt" || fileName(state.serverId, state.rootCommanderId) !== name
            || !safeToPrune(state) || nowMs - state.updatedAtMs <= SWARM_SNAPSHOT_RETENTION_MS) return;
          await unlink(path);
          this.roots.delete(name);
          removed++;
        });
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
  }
}
