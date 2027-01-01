import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, opendir, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, parse, sep } from "node:path";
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
  isUnsettledAssignment, pruneSwarmRuntimePrivateState, SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES,
  swarmParentAlertOverflowKey, swarmRuntimePrivateFields, swarmV022PrivateFields, type SwarmRuntimePrivateState,
} from "../shared/swarm-runtime-state.ts";
import { transitionPoolWorker, type PoolWorker } from "../shared/swarm-worker-pool.ts";
import { prepareSwarmJournalCommit, prepareWatchdogJournalCommit, type JournalWarning } from "./swarm-journal.ts";
import {
  hasPendingParentReceipt, hasUnsettledParentAlerts, hasUnsettledPoolWorkers, hasUnsettledSwarmDispatch,
  swarmPrivateFields, SwarmRootSnapshotSchema, validateSwarmRootV017,
} from "./swarm-snapshot-compat.ts";
import {
  committedWriteFailure, projectWorkspaceClaimRoot, workspaceClaimDigest, type WorkspaceClaimCoordinator, type WorkspaceClaimRoot,
} from "./workspace-claim-coordinator.ts";

import { pendingAuthorizationWorkerIds, SwarmWorkerDispatchJobSchema } from "./swarm-worker-dispatch.ts";
import type { DeviceRebootAliases } from "./swarm-workspace.ts";

export const SwarmPersistedRootStateSchema = SwarmRootSnapshotSchema.refine(root =>
  !root.workerDispatchJobs?.length || (root.board.poolProtocol === 1 && root.workerDispatchJobs.every(job =>
    SwarmWorkerDispatchJobSchema.safeParse(job).success && job.serverId === root.serverId &&
    job.rootCommanderId === root.rootCommanderId && job.runId === root.board.runId && job.generation === root.runGeneration &&
    root.workerPool?.workers.some(worker => worker.workerId === job.workerId && worker.agentId === job.preallocatedAgentId &&
      worker.roleId === job.roleId && worker.parentAgentId === job.parentAgentId && worker.workerVersion >= job.workerVersion) &&
    root.workerPool.leases.some(lease => lease.workerId === job.workerId && lease.leaseId === job.leaseId))));
// UTF-8 hashing replaces lone surrogates with U+FFFD. Reject ambiguous keys.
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
  configGeneration?: string;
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
  return hasUnsettledPoolWorkers(state) || !!state.workerPool?.leases.some(lease => lease.status === "active") ||
    !!state.executionLeases?.some(lease => lease.status === "active") ||
    !!state.assignmentOutbox?.some(isUnsettledAssignment) || !!state.board.claims?.length ||
    !!state.pendingNotifications?.length || !!state.criticalAlerts?.length ||
    Object.values(state.deliveryState ?? {}).some(item => item.inFlightMessageId || item.nextRetryAtMs !== null) ||
    hasUnsettledParentAlerts(state) || hasUnsettledSwarmDispatch(state);
}

// A closing run retires what was never sent. An unresolved send still blocks the boundary.
function retireOutbox(state: SwarmPersistedRootState): SwarmRuntimePrivateState {
  return {
    ...(state.pendingNotifications && { pendingNotifications: [] }),
    ...(state.capacityDeferrals && { capacityDeferrals: [] }),
    ...(state.criticalAlerts && { criticalAlerts: [] }),
    ...(state.deliveryState && { deliveryState: Object.fromEntries(Object.entries(state.deliveryState)
      .map(([key, cursor]) => [key, cursor.inFlightMessageId ? cursor : { ...cursor, retryCount: 0, nextRetryAtMs: null }])) }),
  };
}

// Only an explicit run boundary can discard an authorization request. If any
// transition fails, leave the original pending work in place to block the write.
function settlePendingAuthWorkers(
  state: SwarmPersistedRootState, nowMs: number,
): Pick<SwarmRuntimePrivateState, "workerPool" | "workerDispatchJobs"> {
  const { workerPool, workerDispatchJobs } = state;
  if (!workerPool || !workerDispatchJobs?.length) return {};
  const pending = pendingAuthorizationWorkerIds(state);
  if (!pending.size || !Number.isSafeInteger(workerPool.poolVersion + 1)) return {};
  const retired = new Map<string, PoolWorker>();
  for (const worker of workerPool.workers) {
    if (!pending.has(worker.workerId)) continue;
    const atMs = Math.max(nowMs, worker.updatedAtMs);
    const retiring = transitionPoolWorker(worker, {
      expectedWorkerVersion: worker.workerVersion, state: "retiring", nowMs: atMs,
    });
    if (!retiring.ok) return {};
    const result = transitionPoolWorker(retiring.worker, {
      expectedWorkerVersion: retiring.worker.workerVersion, state: "retired", nowMs: atMs,
    });
    if (!result.ok) return {};
    retired.set(worker.workerId, result.worker);
  }
  if (!retired.size) return {};
  return {
    workerPool: {
      ...workerPool, poolVersion: workerPool.poolVersion + 1,
      workers: workerPool.workers.map(worker => retired.get(worker.workerId) ?? worker),
      leases: workerPool.leases.map(lease => lease.status === "active" && retired.has(lease.workerId)
        ? { ...lease, status: "released" } : lease),
    },
    workerDispatchJobs: workerDispatchJobs.map(job => {
      const worker = retired.get(job.workerId);
      if (!worker) return job;
      return {
        ...job, phase: "failed", phaseUpdatedAtMs: Math.max(nowMs, job.phaseUpdatedAtMs),
        workerVersion: worker.workerVersion, errorCode: "CANCELLED",
      };
    }),
  };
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
      code: SwarmBoardErrorCode | "SNAPSHOT_CORRUPTED" | "ROOT_NOT_FOUND" | "NOT_RECONCILED" | "WRITE_FAILED"
        | "POOL_BUDGET_EXCEEDED" | "WRITER_CONFLICT";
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
type Listener = (event: SwarmStoreChangeEvent, bindings?: readonly BindingChange[], previous?: SwarmRootRuntimeState) => void;
type Reason = SwarmStoreChangeEvent["reason"];
type Queue = Map<string, Promise<void>>;

function serializeOperation<T>(queue: Queue, key: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = queue.get(key) ?? Promise.resolve();
  const operation = previous.then(fn);
  const settled = operation.then(() => {}, () => {});
  queue.set(key, settled);
  void settled.then(() => {
    if (queue.get(key) === settled) queue.delete(key);
  });
  return operation;
}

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

function claimFence(directory: string) {
  return directory + ".claims-v1";
}

const deviceNumber = z.string().regex(/^\d+$/);
const deviceAliasesSchema = z.object({ currentDev: deviceNumber, priorDevs: z.array(deviceNumber) });
const aliasesFile = "device-aliases.json";

async function readDeviceAliases(ledger: string): Promise<DeviceRebootAliases | null> {
  let file;
  try {
    file = await open(join(ledger, aliasesFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > 4096) return null;
    return deviceAliasesSchema.parse(JSON.parse(await file.readFile("utf8")));
  } catch {
    return null;
  } finally {
    await file?.close();
  }
}

function deviceHistory(currentDev: string, history: readonly string[]): DeviceRebootAliases {
  const priorDevs = [...new Set(history)].filter(dev => dev !== currentDev).slice(0, 16);
  return immutable({ currentDev, priorDevs });
}

async function migrateClaimLedger(fence: string, prior: string, identity: string, priorDev: string, currentDev: string) {
  const source = join(fence, prior);
  const target = join(fence, identity);
  const tmp = "." + randomUUID() + ".tmp";
  async function persist(ledger: string) {
    const previous = await readDeviceAliases(ledger);
    const aliases = deviceHistory(currentDev, previous
      ? [priorDev, previous.currentDev, ...previous.priorDevs] : [priorDev]);
    if (!isDeepStrictEqual(previous, aliases)) {
      await writeSyncedFile(join(ledger, tmp), JSON.stringify(aliases));
      await rename(join(ledger, tmp), join(ledger, aliasesFile));
      await syncSnapshotDirectory(ledger, true);
    }
    return aliases;
  }
  try {
    // Publish the aliases with the ledger. A crash or concurrent cold read
    // must never see the new directory name without its prior device number.
    const aliases = await persist(source);
    await rename(source, target);
    await syncSnapshotDirectory(fence, true);
    return aliases;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
    if (!(await lstat(target)).isDirectory()) throw new Error("CLAIM_INDEX_UNAVAILABLE");
    // A competing startup may have moved our temporary file with the ledger.
    await unlink(join(target, tmp)).catch(() => {});
    return await persist(target);
  } finally {
    await unlink(join(source, tmp)).catch(() => {});
    await unlink(join(target, tmp)).catch(() => {});
  }
}

// Stores in one daemon already share the snapshot CAS queues. Use the same
// process boundary for ownership, with a marker in the physical directory's
// generation ledger so neither snapshot enumeration nor a Root reset can erase it.
interface WriterLease {
  path: string;
  marker: string;
  references: number;
}
const writerLeases = new Map<string, WriterLease>();
const writerHost = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
class WriterConflict extends Error {}

function ownsWriterMarker(lease: WriterLease) {
  try {
    return lstatSync(lease.path).isDirectory() && lstatSync(lease.marker).isDirectory()
      && readdirSync(lease.path).length === 1;
  } catch {
    return false;
  }
}

function recoverDeadWriter(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (info.isFile() && info.size === 0) {
    unlinkSync(path);
    return;
  }
  if (!info.isDirectory()) throw new WriterConflict();
  const names = readdirSync(path);
  // A legacy writer could die between creating the directory and its marker.
  if (!names.length) {
    rmdirSync(path);
    return;
  }
  const match = names.length === 1 && /^([a-f0-9]{16})-([1-9]\d*)-([a-f0-9-]{36})$/.exec(names[0]);
  if (!match || match[1] !== writerHost) throw new WriterConflict();
  try {
    process.kill(Number(match[2]), 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      // Competing recoveries can only remove this exact dead owner's marker.
      rmdirSync(join(path, names[0]));
      rmdirSync(path);
      return;
    }
  }
  throw new WriterConflict();
}

function acquireWriter(path: string): WriterLease {
  const current = writerLeases.get(path);
  if (current) {
    if (!ownsWriterMarker(current)) throw new WriterConflict();
    current.references++;
    return current;
  }
  try {
    recoverDeadWriter(path);
  } catch {
    throw new WriterConflict();
  }
  const name = writerHost + "-" + process.pid + "-" + randomUUID();
  // Publish ownership in one rename. A crash during staging leaves no lock,
  // and rename cannot replace another writer's nonempty directory.
  const staging = mkdtempSync(path + ".");
  try {
    mkdirSync(join(staging, name), { mode: 0o700 });
    renameSync(staging, path);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTEMPTY" || code === "EEXIST" || lstatSync(path, { throwIfNoEntry: false })) {
      throw new WriterConflict();
    }
    throw error;
  }
  const lease = { path, marker: join(path, name), references: 1 };
  writerLeases.set(path, lease);
  return lease;
}

function releaseWriter(lease: WriterLease) {
  if (--lease.references) return;
  writerLeases.delete(lease.path);
  if (!ownsWriterMarker(lease)) return;
  rmdirSync(lease.marker);
  try {
    rmdirSync(lease.path);
  } catch (error) {
    // A contender may already have removed or filled the empty directory.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}

function snapshotPaths(directory: string, key: string) {
  const marker = join(claimFence(directory), key);
  return { path: join(directory, key), marker, pending: join(marker, "pending") };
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

function persistedSnapshot(state?: SwarmRootRuntimeState): SwarmPersistedRootState | null {
  if (!state) return null;
  const { reconciled, corrupted, ...snapshot } = state;
  return snapshot;
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

type SnapshotMismatch = { status: "conflict"; disk: SwarmPersistedRootState } | { status: "corrupted" };
type SnapshotWriteResult = SnapshotMismatch | { status: "cancelled" } |
  { status: "committed"; rollbackFailed?: true; quarantineRetained?: boolean } |
  { status: "fenced"; committedOnDisk: boolean };
interface SnapshotWrite {
  expectedDisk: SwarmPersistedRootState | null;
  persisted: SwarmPersistedRootState;
  reason: Reason;
  shouldCommit: CommitGuard;
  needsApproval: boolean;
}

// Only the transaction holding the path lock can check its own fenced rename for rollback.
async function matchesSnapshot(
  path: string, marker: string, expectedDisk: SwarmPersistedRootState | null, reason: Reason, ownPending = false,
): Promise<SnapshotMismatch | { status: "matched" }> {
  const pending = await exists(join(marker, "pending"));
  if (reason !== "reset" && (await exists(path + ".corrupt") || (pending && !ownPending))) {
    return { status: "corrupted" };
  }
  // A failed first publication can leave a valid-looking file. A competing
  // successful reset removes the pending marker and must win the normal CAS.
  if (reason === "reset" && !expectedDisk && pending) return { status: "matched" };
  const disk = await readSnapshot(path);
  if (expectedDisk && disk === "corrupt" && (await lstat(path)).isDirectory()) {
    throw new InvalidSwarmSnapshotError("Snapshot path is a directory");
  }
  if (!disk) {
    if (expectedDisk || (reason !== "reset" && await exists(marker))) return { status: "corrupted" };
    return { status: "matched" };
  }
  if (disk === "corrupt" || fileName(disk.serverId, disk.rootCommanderId) !== basename(path)) {
    return { status: "corrupted" };
  }
  return isDeepStrictEqual(disk, expectedDisk) ? { status: "matched" } : { status: "conflict", disk };
}

async function writeSyncedFile(path: string, json: string) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(json);
    await file.sync();
  } finally {
    await file.close();
  }
}

// Fence creation and rollback must survive a restart. A normal publication
// has already committed by the time it syncs its parent directory.
async function syncSnapshotDirectory(directory: string, required = false) {
  try {
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    await parent.sync().finally(() => parent.close());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (required && code !== "EINVAL" && code !== "ENOTSUP" && !(process.platform === "win32" && code === "EPERM")) {
      throw error;
    }
  }
}

async function restoreSnapshot(path: string, previous: SwarmPersistedRootState | null) {
  if (!previous) return unlink(path);
  const restoreTmp = join(dirname(path), "." + randomUUID() + ".tmp");
  try {
    await writeSyncedFile(restoreTmp, JSON.stringify(previous));
    await rename(restoreTmp, path);
  } catch (error) {
    await unlink(restoreTmp).catch(() => {});
    throw error;
  }
}

// The path lock spans the baseline check, both authorization points and any rollback.
async function writeSnapshot(
  path: string, marker: string, { expectedDisk, persisted, reason, shouldCommit, needsApproval }: SnapshotWrite,
  replace: () => Promise<void>, pendingCreated: () => void,
): Promise<SnapshotWriteResult> {
  const baseline = await matchesSnapshot(path, marker, expectedDisk, reason);
  if (baseline.status !== "matched") return baseline;
  const added = await mkdir(marker, { recursive: true, mode: 0o700 });
  if (!added && !expectedDisk && reason !== "reset") return { status: "corrupted" };
  const pendingMarker = join(marker, "pending");
  let addedPending = false;
  let renamed = false;
  try {
    if (needsApproval) {
      addedPending = !!await mkdir(pendingMarker, { recursive: true, mode: 0o700 });
      pendingCreated();
      if (!addedPending && reason !== "reset") return { status: "corrupted" };
      await syncSnapshotDirectory(marker, true);
      if (added) await syncSnapshotDirectory(dirname(marker), true);
    }
    if (!await shouldCommit("beforeRename")) return { status: "cancelled" };
    await replace();
    renamed = true;
  } finally {
    if (!renamed) {
      if (addedPending) await rmdir(pendingMarker);
      if (added) await rmdir(marker);
    }
  }
  await syncSnapshotDirectory(dirname(path));
  let approved = false;
  try {
    // No microtask may invalidate a synchronous verdict before the pending
    // marker is removed. An asynchronous guard yields only for its verdict.
    const verdict = shouldCommit("afterRename");
    approved = typeof verdict === "boolean" ? verdict : await verdict;
  } catch {
    // An unavailable guard cannot approve a tentative publication.
  }
  if (!approved) {
    try {
      const current = await matchesSnapshot(path, marker, persisted, reason, needsApproval);
      if (current.status !== "matched") return needsApproval ? { status: "fenced", committedOnDisk: true } : current;
      await restoreSnapshot(path, expectedDisk);
      await syncSnapshotDirectory(dirname(path), needsApproval);
    } catch {
      // The pending marker already fences the unapproved publication.
      if (needsApproval) return { status: "fenced", committedOnDisk: true };
      return { status: "committed", rollbackFailed: true };
    }
    try {
      if (addedPending) await rmdir(pendingMarker);
      if (!expectedDisk && reason !== "reset") await rmdir(marker);
    } catch {
      return { status: "fenced", committedOnDisk: false };
    }
    return { status: "cancelled" };
  }
  if (needsApproval || reason === "reset") {
    try {
      if (needsApproval || lstatSync(pendingMarker, { throwIfNoEntry: false })) rmdirSync(pendingMarker);
      await syncSnapshotDirectory(marker);
    } catch {
      return { status: "fenced", committedOnDisk: true };
    }
  }
  if (reason === "reset") {
    const cleared = await unlink(path + ".corrupt").then(() => true, isMissing);
    return { status: "committed", quarantineRetained: !cleared };
  }
  return { status: "committed" };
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
  const { board, reservations } = state;
  // Notices that nobody collected before the retention period cannot pin an abandoned run.
  const remaining = board.status !== "draining" ? state : { ...state, ...retireOutbox(state),
    parentAlertOverflows: undefined, parentAlerts: state.parentAlerts?.filter(hasPendingParentReceipt) };
  if (state.permissionDeliveries?.length || hasPendingSwarmRuntimeWork(remaining)) return false;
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

function pendingBriefGate(state: SwarmPersistedRootState | null) {
  if (!state) return;
  const { serverId, rootCommanderId, board, reservations } = state;
  if (checkSwarmBriefPlan(board.brief, { briefMode: board.briefMode, newRun: board.status === "completed" }).ok) return;
  const memberIds = reservations.flatMap(ticket =>
    ticket.status === "bound" && ticket.boundAgentId ? [ticket.boundAgentId] : []);
  return { serverId, rootCommanderId, memberIds };
}

function briefGateChanged(previous: SwarmPersistedRootState | null, current: SwarmPersistedRootState) {
  return !isDeepStrictEqual(previous?.board.brief, current.board.brief) ||
    !isDeepStrictEqual(pendingBriefGate(previous), pendingBriefGate(current));
}

// Compare individual claims, since releasing one path can leave the workspace
// and every other claim in the index. Adding a task or binding is not a release.
function releasesWorkspaceClaims(previous: SwarmPersistedRootState, next: SwarmPersistedRootState) {
  const before = projectWorkspaceClaimRoot(previous).board;
  const after = projectWorkspaceClaimRoot(next).board;
  if (before.status !== "completed" && after.status === "completed") return true;
  const claimKey = (task: typeof after.tasks[number]) => JSON.stringify([task.taskId, task.claimId, task.slotAttempt]);
  const tasks = new Map(after.tasks.map(task => [claimKey(task), task]));
  for (const task of before.tasks) {
    const active = task.status !== "done" && task.status !== "failed" && task.writePaths.length > 0;
    if (!task.workspaceId || (!active && !task.exclusiveWorkspace)) continue;
    const current = tasks.get(claimKey(task));
    if (!current || current.workspaceId !== task.workspaceId || current.attempt !== task.attempt ||
        (task.exclusiveWorkspace && !current.exclusiveWorkspace)) return true;
    if (active && (current.status === "done" || current.status === "failed" ||
        task.writePaths.some(path => !current.writePaths.includes(path)))) return true;
  }
  for (const field of ["fileClaims", "returnedWorktrees"] as const) {
    if (!before[field]?.length) continue;
    const retained = new Set(after[field]?.map(claim => JSON.stringify(claim)));
    if (before[field].some(claim => !retained.has(JSON.stringify(claim)))) return true;
  }
  return false;
}

export class SwarmStore {
  // Root queues are instance-local. A cold reader must wait for the writer's
  // post-rename approval or compensation, including across store instances.
  private static readonly snapshotCommitLocks: Queue = new Map();
  private static readonly snapshotScope = new AsyncLocalStorage<{ directory: string; active: boolean }>();
  private static readonly briefWatchers = new Map<string, Set<SwarmStore>>();
  private readonly directory: string;
  private readonly directDirectory?: string;
  private readonly now: () => number;
  private readonly roots = new Map<string, SwarmRootRuntimeState>();
  private readonly claimCoordinators = new Map<string, WorkspaceClaimCoordinator>();
  private readonly pendingBriefs = new Map<string, {
    serverId: string; rootCommanderId: string; memberIds: readonly string[];
  }>();
  private readonly corruptBriefKeys = new Set<string>();
  private activeBriefScanClearEpochs: Map<string, number> | null = null;
  private briefDirectory?: string;
  private briefDirectoryIdentity?: string;
  private briefScanDirty = false;
  private briefScan?: Promise<void>;
  private readonly writes: Queue = new Map();
  private readonly lock = new AsyncLocalStorage<{ key: string; queue: Queue; active: boolean }>();
  private readonly pendingManualLeases = new Map<string, ReadonlySet<string>>();
  private readonly listeners = new Set<Listener>();
  private disposed = false;
  private pruneCursor = 0;
  private claimDirectoryIdentity?: string;
  private deviceAliases: DeviceRebootAliases | null = null;
  private writer?: WriterLease;

  getMigratedDeviceAliases(): DeviceRebootAliases | null {
    return this.deviceAliases;
  }

  private async writerFailure() {
    try {
      if (!this.writer) {
        const { directory, identity } = await this.claimDirectory();
        const ledger = await realpath(join(claimFence(directory), identity));
        // Concurrent first writes to independent Roots can join the same lease.
        this.writer ??= acquireWriter(join(ledger, "writer.lock"));
      }
      if (!ownsWriterMarker(this.writer)) throw new WriterConflict();
    } catch (error) {
      return { ok: false, code: error instanceof WriterConflict ? "WRITER_CONFLICT" : "WRITE_FAILED" } as const;
    }
  }

  setClaimCoordinator(serverId: string, coordinator: WorkspaceClaimCoordinator) {
    this.claimCoordinators.set(serverId, coordinator);
  }

  // The sibling survives removal of swarm-v1 itself. Record each known Root before
  // its first publication so a torn creation or a missing snapshot fails closed.
  private async claimDirectory() {
    const directory = await this.snapshotDirectory();
    const fence = claimFence(directory);
    const fenceInfo = await lstat(fence, { bigint: true }).catch(error => {
      if (isMissing(error)) return null;
      throw error;
    });
    const known: string[] = [];
    if (fenceInfo) {
      if (!fenceInfo.isDirectory()) throw new Error("CLAIM_INDEX_UNAVAILABLE");
      for await (const entry of await opendir(fence)) {
        if (!entry.isDirectory()) throw new Error("CLAIM_INDEX_UNAVAILABLE");
        known.push(entry.name);
      }
    } else {
      if (this.claimDirectoryIdentity) throw new Error("CLAIM_INDEX_UNAVAILABLE");
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
    }
    const handle = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const info = await handle.stat({ bigint: true }).finally(() => handle.close());
    const currentDev = String(info.dev);
    const identity = "v1-" + currentDev + "-" + info.ino;
    const ledgers = known.filter(name => /^v1-\d+-\d+$/.test(name));
    if (!info.isDirectory() || ledgers.length > 1) throw new Error("CLAIM_INDEX_UNAVAILABLE");
    if (known.length && !known.includes(identity)) {
      const [prior] = ledgers;
      const match = prior?.match(/^v1-(\d+)-(\d+)$/);
      if (fenceInfo?.dev !== info.dev || !match || match[2] !== String(info.ino) || match[1] === currentDev) {
        throw new Error("CLAIM_INDEX_UNAVAILABLE");
      }
      this.deviceAliases = await migrateClaimLedger(fence, prior, identity, match[1], currentDev).catch(() => {
        throw new Error("CLAIM_INDEX_UNAVAILABLE");
      });
      known[known.indexOf(prior)] = identity;
    } else if (this.claimDirectoryIdentity !== identity) {
      const saved = known.length && fenceInfo?.dev === info.dev ? await readDeviceAliases(join(fence, identity)) : null;
      const aliases = saved?.currentDev === currentDev ? deviceHistory(currentDev, saved.priorDevs) : null;
      this.deviceAliases = aliases?.priorDevs.length ? aliases : null;
    }
    // Invalidate an empty preflight scan before this store publishes its
    // first Root, so a later gate check cannot evict the new binding view.
    if (this.briefDirectoryIdentity === "missing" && !this.activeBriefScanClearEpochs) {
      this.invalidateBriefDirectory();
    }
    if (!known.length) await mkdir(join(fence, identity), { recursive: true, mode: 0o700 });
    this.claimDirectoryIdentity = identity;
    return { directory, identity, known };
  }

  constructor(options: SwarmStoreOptions = {}) {
    const home = options.paseoHome ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
    // The kernel must follow a parent symlink before interpreting a subsequent "..".
    const raw = options.directory ?? home + sep + join("plugin-data", "paseo-team-manager", "swarm-v1");
    const absolute = isAbsolute(raw) ? raw : process.cwd() + sep + raw;
    const { root } = parse(absolute);
    this.directory = root + absolute.slice(root.length).replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
    // Only append filenames lexically when join() cannot collapse a dot segment.
    const parts = this.directory.split(process.platform === "win32" ? /[\\/]/ : sep);
    if (!parts.includes(".") && !parts.includes("..")) this.directDirectory = this.directory;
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

  private fenceRoot(key: string) {
    this.roots.delete(key);
    this.pendingBriefs.delete(key);
    this.corruptBriefKeys.add(key);
  }

  // The first host context may be a subscription with no Commander IDs.
  // Discover candidates without hydrating other hosts or requiring a host lookup on an empty store.
  async listPermissionRoots(signal: AbortSignal, includeRuntimeWork = false) {
    const directory = await this.snapshotDirectory();
    const names = await readdir(directory).catch(error => {
      if (isMissing(error)) return [];
      throw error;
    });
    const roots: { serverId: string; rootCommanderId: string }[] = [];
    for (const key of names) {
      if (signal.aborted || this.disposed) break;
      if (!/^[a-f0-9]{32}\.json$/.test(key)) continue;
      await this.enqueue(key, async () => {
        const cached = this.roots.get(key);
        const { path, pending } = snapshotPaths(directory, key);
        if (cached && lstatSync(pending, { throwIfNoEntry: false })) return;
        const snapshot = cached ?? await this.withSnapshotCommitLock(path, async () => {
          if (await exists(pending)) return null;
          return readSnapshot(path);
        });
        if (signal.aborted || this.disposed || !snapshot || snapshot === "corrupt" || cached?.corrupted ||
            fileName(snapshot.serverId, snapshot.rootCommanderId) !== key) return;
        const hasBindings = snapshot.board.status !== "completed" &&
            snapshot.reservations.some(ticket => ticket.status === "bound" && ticket.deliveryOwner === "doorbell" &&
              ticket.boundAgentId && ticket.generation === snapshot.runGeneration && ticket.runId === snapshot.board.runId &&
              ticket.rootCommanderId === snapshot.rootCommanderId);
        const recover = includeRuntimeWork && snapshot.board.status !== "completed" &&
          (hasPendingSwarmRuntimeWork(snapshot) || snapshot.capacityDeferrals?.length ||
            (snapshot.board.status === "draining" && snapshot.board.tasks.some(task => task.status !== "done" && task.status !== "failed")) ||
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
    const directory = await this.snapshotDirectory();
    const names = new Set(await readdir(directory).catch(error => {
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
    const gate = pendingBriefGate(state);
    if (gate) this.pendingBriefs.set(key, gate);
    else this.pendingBriefs.delete(key);
  }

  private async snapshotDirectory() {
    return this.directDirectory ?? (await this.canonicalDirectory()).path;
  }

  private async canonicalDirectory(finalCheck = false) {
    // Strip only missing suffixes. dirname preserves any link/.. in the
    // existing prefix so realpath resolves it in filesystem order.
    let directory = this.directory;
    const missing: string[] = [];
    let existing: string;
    for (;;) {
      try {
        existing = await realpath(directory);
        break;
      } catch (error) {
        const parent = dirname(directory);
        if (!isMissing(error) || directory === parent) throw error;
        const part = basename(directory);
        // A missing component cannot be traversed, even by "..".
        if (part === "..") throw error;
        if (part !== ".") missing.push(part);
        directory = parent;
      }
    }
    const path = join(existing, ...missing.reverse());
    // Check the original leaf, including dangling links and links followed by "/.".
    let leaf = this.directory;
    while (basename(leaf) === ".") leaf = dirname(leaf);
    // At handoff, sample the leaf synchronously after resolving the prefix.
    const info = finalCheck
      ? lstatSync(leaf, { bigint: true, throwIfNoEntry: false })
      : await lstat(leaf, { bigint: true }).catch(error => {
        if (isMissing(error)) return null;
        throw error;
      });
    if (info?.isSymbolicLink()) throw new InvalidSwarmSnapshotError("Invalid Swarm snapshot directory");
    return { path, identity: info ? info.dev + ":" + info.ino : "missing" };
  }

  private unregisterBriefWatcher() {
    if (!this.briefDirectory) return;
    const peers = SwarmStore.briefWatchers.get(this.briefDirectory);
    peers?.delete(this);
    if (!peers?.size) SwarmStore.briefWatchers.delete(this.briefDirectory);
    this.briefDirectory = undefined;
    this.briefDirectoryIdentity = undefined;
  }

  private invalidateBriefDirectory() {
    this.unregisterBriefWatcher();
    this.briefScan = undefined;
    this.pendingBriefs.clear();
    this.corruptBriefKeys.clear();
    this.roots.clear();
  }

  // Called under the snapshot lock using the same directory key as the scan.
  private notifyBriefWatchers() {
    if (!SwarmStore.briefWatchers.size) return;
    const directory = SwarmStore.snapshotScope.getStore()!.directory;
    for (const peer of SwarmStore.briefWatchers.get(directory) ?? []) {
      if (peer === this || peer.disposed) continue;
      peer.briefScanDirty = true;
      if (!peer.activeBriefScanClearEpochs) peer.briefScan = undefined;
    }
  }

  private noteCorruptSnapshot(key: string) {
    if (this.corruptBriefKeys.has(key)) return;
    this.corruptBriefKeys.add(key);
    this.notifyBriefWatchers();
  }

  private clearCorruptBriefKey(key: string) {
    this.corruptBriefKeys.delete(key);
    const clearEpochs = this.activeBriefScanClearEpochs;
    if (clearEpochs) clearEpochs.set(key, (clearEpochs.get(key) ?? 0) + 1);
  }

  // Recover only the gate identities. Do not hydrate, reconcile or quarantine unrelated Roots.
  private async scanBriefRoots(directory: string) {
    const clearEpochs = new Map<string, number>();
    this.activeBriefScanClearEpochs = clearEpochs;
    this.briefScanDirty = false;
    try {
      const names = await readdir(directory).catch(error => {
        if (isMissing(error)) return [];
        throw error;
      });
      if (this.disposed) return;
      // Only suspect entries need the Root queue. A load or reset may have cleared them during readdir.
      const keys = new Set<string>();
      for (const name of names) {
        const match = /^([a-f0-9]{32}\.json)(\.corrupt)?$/.exec(name);
        if (!match) continue;
        const [, key, quarantined] = match;
        if (quarantined) {
          await this.enqueue(key, async () => {
            if (this.disposed || clearEpochs.has(key)) return;
            const missing = await lstat(join(directory, name)).then(() => false, isMissing);
            if (this.disposed) return;
            if (!missing) this.corruptBriefKeys.add(key);
          });
          if (this.disposed) return;
        } else keys.add(key);
      }
      // A crash can leave a pending marker before the snapshot first appears.
      const markers = await readdir(claimFence(directory)).catch(error => {
        if (isMissing(error)) return [];
        throw error;
      });
      if (this.disposed) return;
      for (const key of markers) {
        if (/^[a-f0-9]{32}\.json$/.test(key) && !this.corruptBriefKeys.has(key)) keys.add(key);
      }
      for (const key of keys) {
        if (clearEpochs.has(key)) continue;
        const { path, pending } = snapshotPaths(directory, key);
        await this.withSnapshotCommitLock(path, async () => {
          if (this.disposed || clearEpochs.has(key)) return;
          const fenced = await exists(pending);
          if (this.disposed) return;
          if (fenced) {
            this.fenceRoot(key);
            return;
          }
          const state = await readSnapshot(path);
          if (this.disposed || !state) return;
          if (state === "corrupt" || fileName(state.serverId, state.rootCommanderId) !== key) {
            this.corruptBriefKeys.add(key);
            return;
          }
          const quarantined = !await lstat(path + ".corrupt").then(() => false, isMissing);
          if (this.disposed) return;
          if (quarantined) {
            this.corruptBriefKeys.add(key);
            return;
          }
          // A peer reset can replace a cached corrupt placeholder with a new
          // run even when neither snapshot has a pending Brief.
          const loaded = this.roots.get(key);
          if (loaded && !loaded.corrupted && !briefGateChanged(loaded, state)) return;
          if (loaded) this.roots.delete(key);
          if (this.corruptBriefKeys.has(key)) this.clearCorruptBriefKey(key);
          this.indexBrief(key, state);
        });
        if (this.disposed) return;
      }
    } finally {
      this.activeBriefScanClearEpochs = null;
    }
  }

  async readPendingBriefGateState() {
    const scope = SwarmStore.snapshotScope.getStore();
    let retriedReplacement = false;
    // A previously missing leaf can become a symlink without notifying the
    // old watcher. Validate the directory even when enumeration is cached.
    for (;;) {
      if (this.disposed) throw new Error("SwarmStore is disposed");
      const previous = this.briefScan;
      const current = await this.canonicalDirectory().catch(error => {
        if (this.activeBriefScanClearEpochs) this.briefScanDirty = true;
        else if (!this.disposed && this.briefDirectory) this.invalidateBriefDirectory();
        throw error;
      });
      if (this.disposed) throw new Error("SwarmStore is disposed");
      if (scope?.active && scope.directory === current.path) {
        throw new InvalidSwarmSnapshotError("Cannot verify a Brief during its own publication");
      }
      if (previous !== this.briefScan) continue;
      if (this.briefDirectory && (this.briefDirectory !== current.path || this.briefDirectoryIdentity !== current.identity)) {
        if (this.activeBriefScanClearEpochs) {
          this.briefScanDirty = true;
          await previous;
          continue;
        }
        this.invalidateBriefDirectory();
      }
      if (!this.briefDirectory) {
        const peers = SwarmStore.briefWatchers.get(current.path) ?? new Set<SwarmStore>();
        peers.add(this);
        SwarmStore.briefWatchers.set(current.path, peers);
        this.briefDirectory = current.path;
        this.briefDirectoryIdentity = current.identity;
      }
      const scan = this.briefScan ??= this.scanBriefRoots(this.directDirectory ?? current.path);
      try {
        await scan;
        if (this.disposed) throw new Error("SwarmStore is disposed");
        if (this.briefScan !== scan) continue;
        const verified = await this.canonicalDirectory(true);
        if (this.disposed) throw new Error("SwarmStore is disposed");
        if (this.briefScan !== scan) continue;
        if (verified.path !== current.path || verified.identity !== current.identity) {
          this.invalidateBriefDirectory();
          if (retriedReplacement) throw new InvalidSwarmSnapshotError("Unstable Swarm snapshot directory");
          retriedReplacement = true;
          continue;
        }
      } catch (error) {
        if (this.briefScan === scan) this.invalidateBriefDirectory();
        throw error;
      }
      if (!this.briefScanDirty) return { roots: [...this.pendingBriefs.values()], corruptKeys: new Set(this.corruptBriefKeys) };
      this.briefScan = undefined;
    }
  }

  /** Index recovery reads cold Roots too. A missing or quarantined holder must fence new claims. */
  async readClaimRoots(server: string) {
    const roots: SwarmPersistedRootState[] = [];
    const claimRoots: WorkspaceClaimRoot[] = [];
    const incomplete = { complete: false, roots, claimRoots, version: undefined, rootDigests: undefined };
    let scanLease: WriterLease | undefined;
    try {
      // A guard can request a scan through either store. Waiting for its own
      // publication would deadlock, and reading the tentative file is unsafe.
      const scope = SwarmStore.snapshotScope.getStore();
      if (scope?.active && scope.directory === (await this.canonicalDirectory()).path) return incomplete;
      const { directory, known, identity } = await this.claimDirectory();
      const owner = join(await realpath(join(claimFence(directory), identity)), "writer.lock");
      if (this.disposed || this.writer && this.writer.path !== owner) return incomplete;
      // An index rebuild registers missing markers and can be the first action
      // after a crash. Hold ownership through the scan, including across dispose.
      scanLease = acquireWriter(owner);
      const names = new Set(await readdir(directory));
      for (const entry of known) {
        if (entry !== identity && (!/^[a-f0-9]{32}\.json$/.test(entry) || !names.has(entry))) return incomplete;
      }
      for (const [name, state] of this.roots) {
        if (state.serverId === server && (!names.has(name) || state.corrupted)) return incomplete;
      }
      for (const name of names) {
        if (/^[a-f0-9]{32}\.json\.corrupt$/.test(name)) return incomplete;
        if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
        const { path, marker, pending } = snapshotPaths(directory, name);
        const state = await this.withSnapshotCommitLock(path, async () => {
          if (await exists(pending)) return null;
          const snapshot = await readSnapshot(path);
          if (!snapshot || snapshot === "corrupt" || fileName(snapshot.serverId, snapshot.rootCommanderId) !== name) return null;
          if (!known.includes(name)) await mkdir(marker, { recursive: true, mode: 0o700 });
          return snapshot;
        });
        if (!state) return incomplete;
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
    } finally {
      if (scanLease) releaseWriter(scanLease);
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
    return serializeOperation(queue, key, fn);
  }

  private async withSnapshotCommitLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const { path: directory } = await this.canonicalDirectory();
    if (!this.directDirectory && dirname(path) !== directory) {
      throw new InvalidSwarmSnapshotError("Swarm snapshot directory changed");
    }
    return serializeOperation(SwarmStore.snapshotCommitLocks, join(directory, basename(path)), async () => {
      const scope = { directory, active: true };
      try {
        return await SwarmStore.snapshotScope.run(scope, fn);
      } finally {
        scope.active = false;
      }
    });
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
    return this.enqueue(key, () => this.load(key, serverId, rootCommanderId, { ...options, checkClaims: true }));
  }

  private async load(
    key: string, serverId: string, rootCommanderId: string,
    { readOnly, unfinishedOnly, checkClaims = readOnly }: {
      readOnly?: boolean; unfinishedOnly?: boolean; checkClaims?: boolean;
    } = {},
  ): Promise<SwarmRootRuntimeState | null> {
    const directory = this.directDirectory ?? await this.snapshotDirectory();
    const { path, marker, pending } = snapshotPaths(directory, key);
    const cached = this.roots.get(key);
    // Subscription sync consumes a hot Root in the current turn. Only a fence
    // or a cold read needs to wait behind an in-flight publication.
    if (cached && !cached.corrupted && !lstatSync(pending, { throwIfNoEntry: false })) return cached;
    // Hydrate a pre-existing ledger even for a dashboard-only cold start.
    // Probing an empty store must leave the filesystem untouched.
    if (checkClaims && !this.claimDirectoryIdentity && await exists(claimFence(directory))) await this.claimDirectory();
    const quarantine = path + ".corrupt";
    const snapshot = await this.withSnapshotCommitLock(path, async () => {
      if (await exists(pending)) {
        this.noteCorruptSnapshot(key);
        this.fenceRoot(key);
        if (readOnly) throw new InvalidSwarmSnapshotError("Unapproved Swarm snapshot");
        return "corrupt" as const;
      }
      const disk = await readSnapshot(path);
      if (unfinishedOnly && (!disk || disk === "corrupt" ||
          (disk.board.status === "completed" && !disk.permissionDeliveries?.length) ||
          disk.serverId !== serverId || disk.rootCommanderId !== rootCommanderId)) return null;
      if (disk && disk !== "corrupt" && disk.serverId === serverId && disk.rootCommanderId === rootCommanderId) {
        // A read-only subscription may hydrate a valid replacement before the first Brief scan.
        const missing = await lstat(quarantine).then(() => false, isMissing);
        if (missing) this.clearCorruptBriefKey(key);
        else this.noteCorruptSnapshot(key);
        return disk;
      }
      if (disk === null) {
        // Only an actual quarantine can authorize a reset. Never synthesize a
        // resettable Root from a marker whose snapshot disappeared.
        try {
          await lstat(quarantine);
          this.noteCorruptSnapshot(key);
        } catch (error) {
          if (!isMissing(error)) throw error;
          if (!await lstat(marker).then(() => false, isMissing)) {
            this.noteCorruptSnapshot(key);
            if (readOnly) throw new InvalidSwarmSnapshotError("Missing fenced Swarm snapshot");
          }
          return null;
        }
      } else {
        if (readOnly) {
          this.noteCorruptSnapshot(key);
          throw new InvalidSwarmSnapshotError("Invalid Swarm snapshot");
        }
        if (!await this.writerFailure()) await rename(path, quarantine).catch(() => {});
        this.corruptBriefKeys.add(key);
        this.notifyBriefWatchers();
      }
      return "corrupt" as const;
    });
    if (!snapshot) return null;
    if (snapshot !== "corrupt") {
      const state = immutable({ ...snapshot, reconciled: false, corrupted: false });
      this.cacheRoot(key, state);
      return state;
    }
    if (cached?.corrupted) {
      this.cacheRoot(key, cached);
      return cached;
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
    const previous = this.roots.get(key);
    this.cacheRoot(key, state);
    const { serverId, rootCommanderId, runId, generation, revision, status } = state.board;
    const event = Object.freeze({ serverId, rootCommanderId, runId, generation, revision, status,
      reason, updatedAtMs: state.updatedAtMs, ...((reason === "watchdog" || reason === "peer_wake") && { journalOnly: true as const }) });
    this.lock.exit(() => {
      for (const listener of this.listeners) {
        void Promise.resolve().then(() => {
          if (this.listeners.has(listener)) return listener(event, bindings, previous);
        }).catch(() => {});
      }
    });
    return { ok: true, state };
  }

  // The claim sentinel is separate from snapshot enumeration. Retain only a
  // decimal high-water mark, keyed by the existing server/Root filename.
  private async generationFloor(key: string) {
    const { identity, directory: base } = await this.claimDirectory();
    const directory = join(claimFence(base), identity);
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
      await writeSyncedFile(tmp, String(generation));
      await rename(tmp, path);
      if (process.platform !== "win32") {
        const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        await parent.sync().finally(() => parent.close());
      }
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  // Existing dispatch observers consume the publication bit. The caller also
  // needs the precise transaction result, including the winning disk snapshot.
  private async writeSnapshot(
    path: string, json: string, options: SnapshotWrite & { report: (result: SnapshotWriteResult) => void },
  ): Promise<boolean> {
    const tmp = join(dirname(path), "." + randomUUID() + ".tmp");
    let renamed = false;
    try {
      const { directory: base, identity } = await this.claimDirectory();
      const ledger = await realpath(join(claimFence(base), identity));
      const writer = this.writer;
      if (!writer || writer.path !== join(ledger, "writer.lock") || !ownsWriterMarker(writer)) throw new WriterConflict();
      const { path: target, marker } = snapshotPaths(base, basename(path));
      if (path !== target) throw new InvalidSwarmSnapshotError("Swarm snapshot directory changed");
      if (process.platform !== "win32") {
        const directory = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          if (((await directory.stat()).mode & 0o777) !== 0o700) await directory.chmod(0o700);
        } finally {
          await directory.close();
        }
      }
      await writeSyncedFile(tmp, json);
      if (!await options.shouldCommit("prepare")) {
        options.report({ status: "cancelled" });
        return false;
      }
      const result = await this.withSnapshotCommitLock(path, async () => {
        let outcome: SnapshotWriteResult | undefined;
        try {
          outcome = await writeSnapshot(path, marker, options, async () => {
            if (!ownsWriterMarker(writer)) throw new WriterConflict();
            await rename(tmp, path);
            renamed = true;
          }, () => this.notifyBriefWatchers());
          return outcome;
        } finally {
          if (options.needsApproval || options.reason === "reset" || outcome?.status === "fenced" ||
              outcome?.status === "corrupted" ||
              (outcome?.status === "committed" && briefGateChanged(options.expectedDisk, options.persisted))) {
            this.notifyBriefWatchers();
          }
        }
      });
      options.report(result);
      return result.status === "committed";
    } finally {
      if (!renamed) await unlink(tmp).catch(() => {});
    }
  }

  private async commit(
    key: string, candidate: SwarmPersistedRootState, reconciled: boolean, reason: Reason,
    shouldCommit?: CommitGuard, beforePublish?: () => void, context?: SwarmRootPatch["context"],
    { parentAlertOverflowDelta, expectedDisk: base }: {
      parentAlertOverflowDelta?: number;
      expectedDisk?: SwarmPersistedRootState;
    } = {},
  ): Promise<SwarmStoreResult> {
    // A reset can replace a missing snapshot or a publication still fenced as pending.
    const expectedDisk = reason === "reset" ? null : base ?? persistedSnapshot(this.roots.get(key));
    const privateState = swarmPrivateFields(candidate);
    let privateBytes = 0;
    if (Object.keys(privateState).length) {
      try {
        const trimmed = pruneSwarmRuntimePrivateState(privateState);
        privateBytes = Buffer.byteLength(JSON.stringify(trimmed), "utf8");
        candidate = { ...candidate };
        for (const key of Object.keys(swarmRuntimePrivateFields) as (keyof SwarmRuntimePrivateState)[]) delete candidate[key];
        Object.assign(candidate, trimmed);
      } catch (error) {
        if (!(error instanceof RangeError)) return { ok: false, code: "INVALID_SNAPSHOT" };
        const hasPoolState = Object.keys(swarmV022PrivateFields).some(field => Object.hasOwn(privateState, field));
        return { ok: false, code: hasPoolState ? "POOL_BUDGET_EXCEEDED" : "SNAPSHOT_TOO_LARGE" };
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
    // Optional fields explicitly cleared with undefined disappear on disk. Keep
    // the published baseline identical to what a cold reader will compare.
    const persisted: SwarmPersistedRootState = JSON.parse(json);
    // Cold retirement supplies its own disk baseline. A guarded ordinary
    // transition can also release just one claim or open a Brief gate.
    const needsApproval = !!shouldCommit && (!expectedDisk || !!base ||
      (persisted.board.brief?.status === "pending" && !isDeepStrictEqual(expectedDisk.board.brief, persisted.board.brief)) ||
      (expectedDisk.board.brief?.status === "pending" && !persisted.board.brief) ||
      (!!pendingBriefGate(expectedDisk) && !pendingBriefGate(persisted)) ||
      releasesWorkspaceClaims(expectedDisk, persisted));
    const finish = this.claimCoordinators.get(candidate.serverId)?.trackLocalWrite(this.roots.get(key), persisted);
    let committed = false;
    let outcome!: SnapshotWriteResult;
    try {
      const directory = await this.snapshotDirectory();
      const { path } = snapshotPaths(directory, key);
      committed = await this.writeSnapshot(path, json, {
        expectedDisk, persisted, reason, needsApproval, shouldCommit: shouldCommit ?? (() => true),
        report(result) { outcome = result; },
      });
    } catch (error) {
      return { ok: false, code: error instanceof WriterConflict ? "WRITER_CONFLICT" : "WRITE_FAILED" };
    } finally {
      finish?.(committed);
    }
    switch (outcome.status) {
      case "conflict":
        this.roots.delete(key);
        this.clearCorruptBriefKey(key);
        this.indexBrief(key, outcome.disk);
        return { ok: false, code: "VERSION_CONFLICT" };
      case "cancelled":
        return { ok: false, code: "VERSION_CONFLICT" };
      case "corrupted":
        this.fenceRoot(key);
        return { ok: false, code: "SNAPSHOT_CORRUPTED" };
      case "fenced":
        this.fenceRoot(key);
        return outcome.committedOnDisk ? committedWriteFailure(persisted) : { ok: false, code: "WRITE_FAILED" };
    }
    if (reason === "reset") {
      if (outcome.quarantineRetained) this.corruptBriefKeys.add(key);
      else this.clearCorruptBriefKey(key);
    }
    const state = immutable({ ...persisted, reconciled, corrupted: false });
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
    if (privateBytes >= SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES &&
        (!expectedDisk || Buffer.byteLength(JSON.stringify(swarmPrivateFields(expectedDisk))) < SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES)) {
      console.warn("Swarm private state reached the soft budget (UTF-8 bytes):", privateBytes);
    }
    if (outcome.rollbackFailed) return committedWriteFailure(state);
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
      if (!prev && this.corruptBriefKeys.has(key)) return { ok: false, code: "SNAPSHOT_CORRUPTED" };
      const failure = await this.writerFailure();
      if (failure) return failure;
      if (shouldCommit && !await shouldCommit("prepare")) return { ok: false, code: "VERSION_CONFLICT" };
      if (mode === "reset" && !prev?.corrupted) return { ok: false, code: "INVALID_TRANSITION" };
      if (mode === "ensure" && prev) {
        if (prev.corrupted) return { ok: false, code: "SNAPSHOT_CORRUPTED" };
        if (prev.board.status !== "completed") {
          return { ok: true, state: prev };
        }
      }
      const nowMs = Math.max(this.now(), prev?.updatedAtMs ?? 0);
      if (prev) {
        const previous = mode === "new" ? { ...prev, ...settlePendingAuthWorkers(prev, nowMs),
          ...(prev.board.status === "draining" && retireOutbox(prev)) } : prev;
        if (hasPendingSwarmRuntimeWork(previous)) return { ok: false, code: "INVALID_TRANSITION" };
      }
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
    // Reconciliation alone only changes the in-memory flag, even for a fenced Brief.
    if (patch.markReconciled && Object.keys(patch).length === 1) {
      return this.markReconciled(base.serverId, base.rootCommanderId, base);
    }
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
      const failure = await this.writerFailure();
      if (failure) return failure;
      return update(key, state);
    });
  }

  /** Cold recovery can finish a run and retire its last claims in one publication. */
  retireWorkspaceClaims(
    serverId: string, rootCommanderId: string,
    prepare: (state: SwarmRootRuntimeState) => Pick<SwarmPersistedRootState, "board" | "reservations"> &
      Partial<Pick<SwarmPersistedRootState, "workerPool" | "workerDispatchJobs" | "executionLeases" | "assignmentOutbox">> | null,
    canWrite: () => boolean,
  ): Promise<SwarmStoreResult> {
    const key = fileName(serverId, rootCommanderId);
    return this.withRootLock<SwarmStoreResult>(serverId, rootCommanderId, async () => {
      const state = await this.load(key, serverId, rootCommanderId, { readOnly: true });
      if (!state || state.corrupted) return { ok: false, code: "SNAPSHOT_CORRUPTED" };
      const failure = await this.writerFailure();
      if (failure) return failure;
      const patch = prepare(state);
      if (!patch || !canWrite()) return { ok: false, code: "VERSION_CONFLICT" };
      // A rename can overwrite a read-only file, and writeSnapshot normally tightens directory permissions.
      const directory = await this.snapshotDirectory();
      const { path } = snapshotPaths(directory, key);
      if (process.platform !== "win32" &&
          (!((await lstat(path)).mode & 0o222) || !((await lstat(directory)).mode & 0o222))) {
        return { ok: false, code: "WRITE_FAILED" };
      }
      const { reconciled, corrupted, ...previous } = state;
      return this.commit(key, {
        ...previous, ...patch, updatedAtMs: Math.max(previous.updatedAtMs, patch.board.updatedAtMs),
      }, reconciled, "lifecycle", () => !this.disposed && canWrite(), undefined, undefined, { expectedDisk: previous });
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
      const configGeneration = patch?.configGeneration ?? state.configGeneration;
      const extensions = swarmPrivateFields(patch ?? {});
      if (board === state.board && reservations === state.reservations && configGeneration === state.configGeneration &&
          !patch?.markReconciled && !patch?.context?.explicitEvents?.length && !Object.keys(extensions).length) return { ok: true, state };
      if (board.runId !== state.board.runId || board.revision < state.board.revision
        || board.createdAtMs !== state.board.createdAtMs || board.updatedAtMs < state.board.updatedAtMs) {
        return { ok: false, code: "VERSION_CONFLICT" };
      }
      const cancelledBrief = patch?.context?.action === "decide_brief" && state.board.status === "active" &&
        state.board.brief?.status === "pending" && !state.board.tasks.length && !board.brief && board.status === "completed";
      // Tasks, claims and undelivered notices continue where the drain left them.
      const resumed = patch?.context?.action === "resume_run" && state.board.status === "draining" && board.status === "active";
      if (board.status !== state.board.status && !cancelledBrief && !resumed) return { ok: false, code: "INVALID_TRANSITION" };
      if (!cancelledBrief && board.status === "completed" && board !== state.board) return { ok: false, code: "RUN_DRAINING" };
      const reconciledForPlan = state.reconciled || (resumed && patch?.markReconciled);
      if ((!reconciledForPlan || board.status !== "active") && !onlyReconciles(state.reservations, reservations, patch?.markReconciled)) {
        return { ok: false, code: state.reconciled ? "RUN_DRAINING" : "NOT_RECONCILED" };
      }
      const { reconciled, corrupted, ...persisted } = state;
      return this.commit(key, {
        ...persisted, ...extensions, configGeneration, board, reservations: [...reservations],
        updatedAtMs: Math.max(state.updatedAtMs, board.updatedAtMs, this.now()),
      }, reconciled || !!patch?.markReconciled, resumed ? "lifecycle" : board !== state.board ? "board" :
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
    serverId: string, rootCommanderId: string, status: SwarmBoardSnapshot["status"], receipt?: LifecycleReceipt, shouldCommit?: CommitGuard,
  ): Promise<SwarmStoreResult> {
    return this.updateRoot(serverId, rootCommanderId, (key, state) => {
      if (state.board.status === status) return { ok: true, state };
      const nowMs = Math.max(this.now(), state.updatedAtMs);
      const settledAuth = status === "completed" ? settlePendingAuthWorkers(state, nowMs) : {};
      // A draining run still reports to its commander and can resume. Retire
      // the outbox only when the run ends, keeping all unresolved host receipts.
      const retired = status === "completed" ? {
        ...settledAuth, ...retireOutbox(state), ...retirePermissions(state),
        // An accepted first message has no unresolved host effect. Draining
        // prevents any new claim. Retire the unclaimed assignment on close.
        ...(state.board.status === "draining" && state.dispatchJobs && {
          dispatchJobs: state.dispatchJobs.map(job => job.phase === "queued"
            ? { ...job, phase: "cancelled" as const, phaseUpdatedAtMs: Math.max(nowMs, job.phaseUpdatedAtMs) } : job),
        }),
      } : {};
      if (status === "completed" && (state.board.returnedWorktrees?.length ||
          hasPendingSwarmRuntimeWork({ ...state, ...retired }))) {
        return { ok: false, code: "INVALID_TRANSITION" };
      }
      const { runId, generation } = state.board;
      const actor = { serverId, rootCommanderId, runId, generation, agentId: rootCommanderId, roleId: "commander", bound: true };
      let board = state.board;
      // A direct close that settles pending authorizations must drain in the same publication.
      const transitions = status === "completed" && (receipt || settledAuth.workerPool) && board.status === "active"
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
      const directory = await this.snapshotDirectory();
      const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
        if (isMissing(error)) return [];
        throw error;
      });
      const names = entries.filter(entry => entry.isFile() && /^[0-9a-f]{32}\.json$/.test(entry.name)).map(entry => entry.name);
      let removed = 0;
      for (let i = 0; i < Math.min(limit, names.length); i++) {
        const name = names[this.pruneCursor++ % names.length];
        const { path, marker, pending } = snapshotPaths(directory, name);
        const candidate = await this.withSnapshotCommitLock(path, async () =>
          await exists(pending) ? null : readSnapshot(path));
        if (!candidate || candidate === "corrupt" || fileName(candidate.serverId, candidate.rootCommanderId) !== name ||
            !safeToPrune(candidate) || nowMs - candidate.updatedAtMs <= SWARM_SNAPSHOT_RETENTION_MS) continue;
        // Take workspace gates before the Root queue and recheck the candidate under both locks.
        const remove = () => this.serialize(name, () => this.withSnapshotCommitLock(path, async () => {
          if (await exists(pending) || !isDeepStrictEqual(await readSnapshot(path), candidate)) return { ok: false };
          if (await this.writerFailure()) return { ok: false };
          await this.retainGeneration(name, candidate.runGeneration);
          await unlink(path);
          await rmdir(marker).catch(() => {});
          this.roots.delete(name);
          this.pendingBriefs.delete(name);
          removed++;
          return { ok: true };
        }));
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
    this.unregisterBriefWatcher();
    const scan = this.briefScan;
    this.briefScan = undefined;
    this.listeners.clear();
    await Promise.allSettled([this.flush(), scan]);
    if (this.writer) {
      releaseWriter(this.writer);
      this.writer = undefined;
    }
    this.lock.disable();
    this.roots.clear();
    this.claimCoordinators.clear();
    this.pendingBriefs.clear();
    this.corruptBriefKeys.clear();
    this.activeBriefScanClearEpochs = null;
    this.briefScan = undefined;
    this.briefScanDirty = false;
  }
}
