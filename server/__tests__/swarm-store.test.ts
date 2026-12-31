import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import syncFs, { existsSync, readFileSync } from "node:fs";
import fs, { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  claimSwarmTask, createSwarmBoard, MAX_SWARM_SNAPSHOT_BYTES, postSwarmMessage, registerSwarmTasks, resolveSwarmItem, setSwarmBrief,
  SWARM_SNAPSHOT_RETENTION_MS,
  type SwarmBoardSnapshot,
} from "../../shared/swarm-board.ts";
import { reconcileSwarmReservations, type SwarmReservation } from "../../shared/swarm-capacity.ts";
import { computeSwarmGeneration } from "../../shared/swarm-mode.ts";
import {
  SwarmPersistedRootStateSchema, SwarmStore, type SwarmRootRuntimeState, type SwarmStoreChangeEvent,
  type SwarmStoreResult,
} from "../swarm-store.ts";

const server = "local";
const root = "commander";
const nowMs = 1_800_000_000_000;
const now = () => nowMs;
const config = {
  active: true, activatedAt: nowMs, concurrencyMode: "target", multiplier: 4, targetConcurrency: 16,
  providers: [], providerPolicy: "filter", maxDepth: 2, presetId: "team", teamSyncFingerprint: "sync", catalogVersion: null,
} as const;
const generation = computeSwarmGeneration(config);

async function temporaryDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(directory + ".claims-v1", { recursive: true, force: true }));
  return directory;
}

function snapshotPath(directory: string, serverId = server, rootCommanderId = root) {
  const hash = createHash("sha256").update(serverId + "\0" + rootCommanderId).digest("hex");
  return join(directory, hash.slice(0, 32) + ".json");
}

function success(result: SwarmStoreResult) {
  if (!result.ok) assert.fail("Unexpected store error " + result.code);
  return result.state;
}

function reservation(state: SwarmRootRuntimeState, dispatchId: string): SwarmReservation {
  return {
    dispatchId, runId: state.board.runId, taskId: "task-" + dispatchId, rootCommanderId: state.rootCommanderId,
    parentAgentId: state.rootCommanderId, roleId: "backend", targetProvider: "codex", workspaceId: "workspace",
    isReuse: false, depth: 1, generation: state.runGeneration, status: "reserved",
    createdAtMs: nowMs, expiresAtMs: nowMs + 90_000, updatedAtMs: nowMs,
  };
}

function actor({ serverId, rootCommanderId, runId, generation }: SwarmBoardSnapshot) {
  return { serverId, rootCommanderId, runId, generation, agentId: rootCommanderId, roleId: "commander", bound: true };
}

function post(board: SwarmBoardSnapshot, operationId: string) {
  const result = postSwarmMessage(board, {
    actor: actor(board), operationId, nowMs, kind: "finding", summary: "internal summary", body: "body-" + operationId,
  });
  assert.ok(result.ok);
  return result.board;
}

test("the claim sentinel distinguishes the first empty load from lost snapshots across process restarts", async t => {
  for (const removeDirectory of [true, false]) {
    const directory = join(await temporaryDirectory(t), "claims");
    const original = new SwarmStore({ directory, now });
    assert.ok((await original.readClaimRoots(server)).complete);
    success(await original.getOrCreateRun(server, root, generation));
    const before = await original.readClaimRoots(server);
    assert.ok(before.complete && before.version);
    await rm(removeDirectory ? directory : snapshotPath(directory), { recursive: true });
    assert.equal((await original.readClaimRoots(server)).complete, false);
    await original.dispose();
    const restarted = new SwarmStore({ directory, now });
    assert.equal((await restarted.readClaimRoots(server)).complete, false);
    await restarted.dispose();
  }
});

test("a claim scan inside a commit guard fails closed without waiting for its own snapshot", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const other = new SwarmStore({ directory, now });
  t.after(() => Promise.all([store.dispose(), other.dispose()]));
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const scans: [string, boolean, number][] = [];
  const result = await store.saveState(initial, {
    board: post(initial.board, "cancelled"),
    async shouldCommit(phase) {
      if (phase === "beforeRename" || phase === "afterRename") {
        const reader = phase === "beforeRename" ? store : other;
        const scan = await reader.readClaimRoots(server);
        scans.push([phase, scan.complete, scan.roots.length]);
      }
      return phase !== "afterRename";
    },
  });
  assert.deepEqual(scans, [["beforeRename", false, 0], ["afterRename", false, 0]]);
  assert.deepEqual(result, { ok: false, code: "VERSION_CONFLICT" });
  const restored = await store.readClaimRoots(server);
  assert.equal(restored.complete, true);
  assert.deepEqual(restored.roots[0].board, initial.board);
  assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
});

test("first publication checks for a lost snapshot marker that appeared after load", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  const marker = join(directory + ".claims-v1", basename(snapshotPath(directory)));
  let added = false;
  const result = await store.getOrCreateRun(server, root, generation, {
    async shouldCommit(phase) {
      if (phase === "prepare" && !added) {
        assert.ok((await store.readClaimRoots(server)).complete);
        await mkdir(marker);
        added = true;
      }
      return true;
    },
  });
  assert.equal(added, true);
  assert.deepEqual(result, { ok: false, code: "SNAPSHOT_CORRUPTED" });
  assert.equal(store.hasCorruptBriefKey(server, root), true);
  assert.deepEqual(await readdir(directory), []);
  assert.ok((await stat(marker)).isDirectory());
  assert.equal(store.getState(server, root), null);
  assert.equal((await store.readClaimRoots(server)).complete, false);
  assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
});

test("a directory occupying the first snapshot after load fences the Root", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  const path = snapshotPath(directory);
  const result = await store.getOrCreateRun(server, root, generation, {
    async shouldCommit(phase) {
      if (phase === "prepare") await mkdir(path, { recursive: true });
      return true;
    },
  });
  assert.deepEqual(result, { ok: false, code: "SNAPSHOT_CORRUPTED" });
  assert.equal(store.getState(server, root), null);
  assert.ok(store.hasCorruptBriefKey(server, root));
  assert.ok((await stat(path)).isDirectory());
  assert.equal((await store.readClaimRoots(server)).complete, false);
});

test("a conflicted writer refreshes the Brief index before the next load", async t => {
  const directory = await temporaryDirectory(t);
  const writer = new SwarmStore({ directory, now });
  const other = new SwarmStore({ directory, now });
  t.after(() => Promise.all([writer.dispose(), other.dispose()]));
  const initial = success(await writer.getOrCreateRun(server, root, generation));
  assert.deepEqual((await writer.readPendingBriefGateState()).roots, []);
  const pending = setSwarmBrief(initial.board, {
    actor: actor(initial.board), nowMs, operationId: "brief", brief: "Review", briefApproval: "required", expectedVersion: 0,
  });
  assert.ok(pending.ok);
  success(await other.mutateRoot(server, root, () => ({ board: pending.board })));
  assert.deepEqual(await writer.markDraining(server, root), { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(writer.getState(server, root), null);
  assert.deepEqual(await writer.readPendingBriefGateState(), {
    roots: [{ serverId: server, rootCommanderId: root, memberIds: [] }], corruptKeys: new Set(),
  });
  assert.deepEqual((await writer.ensureLoaded(server, root))?.board, pending.board);
});

test("a malformed or misidentified disk baseline immediately fences a cached writer", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  success(await store.getOrCreateRun(server, "other", generation));
  for (const [id, replacement] of [["broken", "{"], ["wrong", await readFile(snapshotPath(directory, server, "other"), "utf8")]]) {
    success(await store.getOrCreateRun(server, id, generation));
    const path = snapshotPath(directory, server, id);
    await writeFile(path, replacement);
    assert.deepEqual(await store.markDraining(server, id), { ok: false, code: "SNAPSHOT_CORRUPTED" });
    assert.equal(store.getState(server, id), null);
    assert.equal(store.hasCorruptBriefKey(server, id), true);
    assert.equal((await store.readClaimRoots(server)).complete, false);
    assert.equal(await readFile(path, "utf8"), replacement);
  }
});

test("cancelling a guarded creation removes only its own fences", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  const marker = join(directory + ".claims-v1", basename(snapshotPath(directory)));
  const pending = join(marker, "pending");
  const cancel = async (phase?: string) => {
    if (phase !== "beforeRename") return true;
    assert.ok((await stat(pending)).isDirectory());
    return false;
  };
  const conflict = { ok: false, code: "VERSION_CONFLICT" };
  assert.deepEqual(await store.getOrCreateRun(server, root, generation, { shouldCommit: cancel }), conflict);
  await assert.rejects(stat(marker), { code: "ENOENT" });
  await mkdir(pending, { recursive: true });
  assert.deepEqual(await store.resetCorruptedRoot(server, root, generation, undefined, cancel), conflict);
  assert.ok((await stat(pending)).isDirectory());
  assert.equal((await store.readClaimRoots(server)).complete, false);
  success(await store.resetCorruptedRoot(server, root, generation));
  await assert.rejects(stat(pending), { code: "ENOENT" });
});

test("a pending Brief replacing a prior run remains fenced if the restore rename fails", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  success(await store.getOrCreateRun(server, root, generation));
  success(await store.markDraining(server, root));
  success(await store.completeRun(server, root));
  const draft = createSwarmBoard({ serverId: server, rootCommanderId: root, runId: "next", generation: 2, nowMs });
  assert.ok(draft.ok);
  const brief = setSwarmBrief(draft.board, {
    actor: actor(draft.board), nowMs, operationId: "next", expectedVersion: 0, briefApproval: "required", brief: "Review",
  });
  assert.ok(brief.ok);
  const path = snapshotPath(directory);
  const pending = join(directory + ".claims-v1", basename(path), "pending");
  const move = fs.rename;
  let attempts = 0;
  const fault = t.mock.method(fs, "rename", async (...args: Parameters<typeof move>) => {
    if (args[1] === path && ++attempts === 2) throw Object.assign(new Error("rollback failed"), { code: "EIO" });
    await move(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = await store.getOrCreateRun(server, root, generation, {
      initial: { board: brief.board, reservations: [] }, shouldCommit: phase => phase !== "afterRename",
    });
    assert.deepEqual(result, { ok: false, code: "WRITE_FAILED", committedOnDisk: true });
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(attempts, 2);
  assert.ok((await stat(pending)).isDirectory());
  assert.equal(store.getState(server, root), null);
  assert.equal((await store.ensureLoaded(server, root))?.corrupted, true);
  assert.equal((await store.readClaimRoots(server)).complete, false);
});

for (const asynchronous of [false, true]) {
  test("the first microtask after " + (asynchronous ? "async" : "sync") + " approval sees the pending fence removed", async t => {
    const directory = await temporaryDirectory(t);
    const store = new SwarmStore({ directory, now });
    t.after(() => store.dispose());
    const pending = join(directory + ".claims-v1", basename(snapshotPath(directory)), "pending");
    const observations: boolean[] = [];
    const observe = () => observations.push(existsSync(pending));
    success(await store.getOrCreateRun(server, root, generation, {
      shouldCommit(phase) {
        if (phase !== "afterRename") return true;
        if (asynchronous) {
          return new Promise<boolean>(resolve => queueMicrotask(() => {
            observe();
            resolve(true);
            queueMicrotask(observe);
          }));
        }
        observe();
        queueMicrotask(observe);
        return true;
      },
    }));
    assert.deepEqual(observations, [true, false]);
    assert.equal((await store.readClaimRoots(server)).complete, true);
    assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
  });
}

test("failed pending marker cleanup blocks recovery of an otherwise approved snapshot", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory: directory + "//", now });
  t.after(() => store.dispose());
  const key = basename(snapshotPath(directory));
  const pending = join(directory + ".claims-v1", key, "pending");
  const remove = syncFs.rmdirSync;
  const fault = t.mock.method(syncFs, "rmdirSync", (path: string) => {
    if (path === pending) throw Object.assign(new Error("cleanup failed"), { code: "EIO" });
    return remove(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await store.getOrCreateRun(server, root, generation, { shouldCommit: () => true });
    assert.deepEqual(result, { ok: false, code: "WRITE_FAILED", committedOnDisk: true });
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok((await stat(pending)).isDirectory());
  assert.equal(store.getState(server, root), null);
  assert.equal(store.hasCorruptBriefKey(server, root), true);
  success(await store.resetCorruptedRoot(server, root, generation));
  const ready = success(await store.markReconciled(server, root));
  success(await store.saveState(ready, { reservations: [reservation(ready, "worker")] }));
  const signal = new AbortController().signal;
  assert.equal((await store.listPermissionRoots(signal, true)).length, 1);
  const cold = new SwarmStore({ directory: directory + "/.", now });
  t.after(() => cold.dispose());
  await mkdir(pending);
  assert.deepEqual(await store.listPermissionRoots(signal, true), []);
  assert.deepEqual(await cold.listPermissionRoots(signal, true), []);
  assert.deepEqual(await store.readPendingBriefGateState(), { roots: [], corruptKeys: new Set([key]) });
  assert.equal((await store.ensureLoaded(server, root))?.corrupted, true);
});

test("a trailing slash cannot turn a leaf symlink into a trusted snapshot directory", {
  skip: process.platform === "win32",
}, async t => {
  const base = await temporaryDirectory(t);
  const directory = join(base, "snapshots");
  const alias = join(base, "link");
  await mkdir(directory);
  await symlink(directory, alias, "dir");
  const reader = new SwarmStore({ directory: alias + "/", now });
  t.after(() => reader.dispose());
  assert.equal((await reader.readClaimRoots(server)).complete, false);
  await assert.rejects(reader.readPendingBriefGateState());
  await assert.rejects(stat(join(directory, ".claims-v1")), { code: "ENOENT" });
});

test("snapshot creation follows a symlink before .. even when the suffix does not exist yet", async t => {
  const base = await temporaryDirectory(t);
  const real = join(base, "real");
  const nested = join(real, "nested");
  await mkdir(nested, { recursive: true });
  const link = join(base, "link");
  await symlink(nested, link, "dir");
  const directory = join(real, "missing", "snapshots");
  const alias = new SwarmStore({ directory: link + "/../missing/snapshots/", now });
  const reader = new SwarmStore({ directory, now });
  t.after(() => Promise.all([alias.dispose(), reader.dispose()]));
  await alias.readPendingBriefGateState();
  await reader.readPendingBriefGateState();
  assert.equal(alias["briefDirectory"], reader["briefDirectory"]);
  const created = success(await alias.getOrCreateRun(server, root, generation));
  assert.equal((await reader.ensureLoaded(server, root))?.board.runId, created.board.runId);
  assert.ok((await stat(join(directory + ".claims-v1", basename(snapshotPath(directory))))).isDirectory());
  assert.equal((await reader.readClaimRoots(server)).complete, true);
  const invalid = new SwarmStore({ directory: link + "/../absent/../missing/snapshots", now });
  t.after(() => invalid.dispose());
  await assert.rejects(invalid.ensureLoaded(server, root, { readOnly: true }), { code: "ENOENT" });
  await assert.rejects(invalid.readPendingBriefGateState(), { code: "ENOENT" });
  assert.equal((await invalid.readClaimRoots(server)).complete, false);
  await assert.rejects(stat(join(real, "absent")), { code: "ENOENT" });
  const trailingDot = new SwarmStore({ directory: link + "/../missing/snapshots/.", now });
  t.after(() => trailingDot.dispose());
  assert.equal((await trailingDot.ensureLoaded(server, root))?.board.runId, created.board.runId);
  await assert.rejects(stat(join(base, "missing")), { code: "ENOENT" });
});

test("a new inode at the same Brief directory invalidates the loaded Root and cached gate", async t => {
  const base = await temporaryDirectory(t);
  const directory = join(base, "snapshots");
  const reader = new SwarmStore({ directory, now });
  t.after(() => reader.dispose());
  const first = success(await reader.getOrCreateRun(server, root, generation));
  success(await reader.saveState(first, { board: { ...first.board, briefMode: "required" } }));
  assert.equal((await reader.readPendingBriefGateState()).roots.length, 1);
  await rename(directory, join(base, "previous"));
  await rename(directory + ".claims-v1", join(base, "previous.claims-v1"));
  await mkdir(directory);
  assert.deepEqual(await reader.readPendingBriefGateState(), { roots: [], corruptKeys: new Set() });
  assert.equal(reader.getState(server, root), null);
});

test("hashed paths isolate server/root pairs and atomic replacement keeps private directory and file modes", async t => {
  const paseoHome = await temporaryDirectory(t);
  const directory = join(paseoHome, "plugin-data", "paseo-team-manager", "swarm-v1");
  const store = new SwarmStore({ paseoHome, now });
  const serverId = "../../server";
  const rootCommanderId = "/../root/../../escape";
  const path = snapshotPath(directory, serverId, rootCommanderId);
  assert.equal(await store.ensureLoaded(serverId, rootCommanderId), null);
  assert.deepEqual(await readdir(paseoHome), []);
  const initial = success(await store.getOrCreateRun(serverId, rootCommanderId, generation));
  assert.equal(initial.reconciled, true);
  assert.equal(initial.corrupted, false);
  assert.equal(initial.runGeneration, 1);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const prior = await open(path, "r");
  try {
    const updated = success(await store.saveState(initial, { board: post(initial.board, "first") }));
    const oldDisk = JSON.parse(await prior.readFile("utf8"));
    assert.equal(oldDisk.board.revision, 0);
    const disk = SwarmPersistedRootStateSchema.parse(JSON.parse(await readFile(path, "utf8")));
    assert.equal(disk.board.revision, 1);
    assert.deepEqual({ ...disk, reconciled: true, corrupted: false }, updated);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await prior.close();
  }
  success(await store.getOrCreateRun("other", rootCommanderId, generation));
  assert.equal(store.listLoadedRoots().length, 2);
  const names = await readdir(directory);
  assert.equal(names.length, 2);
  for (const name of names) assert.match(name, /^[a-f0-9]{32}\.json$/);
  assert.deepEqual(await readdir(paseoHome), ["plugin-data"]);
  assert.throws(() => store.getState("a\0b", "c"));
  assert.throws(() => store.getState(server, "\ud800"));
});

test("cold roots stay frozen through reconciliation writes until the current snapshot is acknowledged", async t => {
  const directory = await temporaryDirectory(t);
  const first = new SwarmStore({ directory, now });
  const initial = success(await first.getOrCreateRun(server, root, generation));
  const ticket = reservation(initial, "recover");
  const saved = success(await first.saveState(initial, { reservations: [ticket] }));
  await first.dispose();

  const store = new SwarmStore({ directory, now });
  assert.equal(store.getState(server, root), null);
  const cold = await store.ensureLoaded(server, root);
  assert.ok(cold);
  assert.deepEqual(cold, { ...saved, reconciled: false });
  assert.equal(success(await store.getOrCreateRun(server, root, generation)), cold);
  assert.ok(Object.isFrozen(cold.reservations[0]));
  assert.ok(Object.isFrozen(cold.board.messages));
  assert.deepEqual(await store.saveState(cold, { reservations: [...cold.reservations, reservation(cold, "new")] }),
    { ok: false, code: "NOT_RECONCILED" });
  for (const change of [{ taskId: "replacement" }, { roleId: "frontend" }, { expiresAtMs: ticket.expiresAtMs + 1 }]) {
    assert.deepEqual(await store.saveState(cold, { reservations: [{ ...ticket, ...change }] }),
      { ok: false, code: "NOT_RECONCILED" });
  }
  const reconciled = reconcileSwarmReservations(cold.reservations, {
    currentGeneration: cold.runGeneration, nowMs, liveAgentsById: new Map([["worker", { dispatchId: ticket.dispatchId }]]),
  });
  const bound = success(await store.saveState(cold, { reservations: reconciled }));
  assert.equal(bound.reconciled, false);
  assert.equal(bound.reservations[0].boundAgentId, "worker");
  assert.deepEqual(await store.markReconciled(server, root, cold), { ok: false, code: "VERSION_CONFLICT" });
  const ready = success(await store.markReconciled(server, root, bound));
  assert.equal(ready.reconciled, true);
  const next = success(await store.saveState(ready, { reservations: [...ready.reservations, reservation(ready, "new")] }));
  const again = await new SwarmStore({ directory, now }).ensureLoaded(server, root);
  assert.deepEqual(again, { ...next, reconciled: false });
});

test("dispose drains a paused Brief scan and prevents late cache writes", async t => {
  const directory = await temporaryDirectory(t);
  const writer = new SwarmStore({ directory, now });
  const reader = new SwarmStore({ directory, now });
  t.after(() => Promise.all([writer.dispose(), reader.dispose()]));
  const initial = success(await writer.getOrCreateRun(server, root, generation));
  success(await writer.saveState(initial, { board: { ...initial.board, briefMode: "required" } }));
  await writeFile(snapshotPath(directory, server, "other"), "{");
  let entered!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  const list = fs.readdir;
  const scan = t.mock.method(fs, "readdir", async (path: string) => {
    const names = await list(path);
    if (path === directory) {
      entered();
      await release;
    }
    return names;
  });
  syncBuiltinESMExports();
  try {
    const read = reader.readPendingBriefGateState();
    await paused;
    assert.equal(SwarmStore["briefWatchers"].size, 1);
    let disposed = false;
    const disposing = reader.dispose().then(() => { disposed = true; });
    await setImmediate();
    assert.equal(SwarmStore["briefWatchers"].size, 0);
    assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
    const drainedBeforeRelease = disposed;
    resume();
    await Promise.all([disposing, assert.rejects(read, { message: "SwarmStore is disposed" })]);
    assert.equal(drainedBeforeRelease, false);
    assert.equal(reader["briefScan"], undefined);
    assert.equal(reader["activeBriefScanClearEpochs"], null);
    assert.equal(reader["pendingBriefs"].size, 0);
    assert.equal(reader["corruptBriefKeys"].size, 0);
    assert.deepEqual(reader.listLoadedRoots(), []);
    assert.equal(SwarmStore["briefWatchers"].size, 0);
    assert.equal(SwarmStore["snapshotCommitLocks"].size, 0);
  } finally {
    resume();
    scan.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a peer publication during the first Brief scan invalidates the listing for all waiting readers", async t => {
  const directory = await temporaryDirectory(t);
  const writer = new SwarmStore({ directory, now });
  const reader = new SwarmStore({ directory, now });
  t.after(() => Promise.all([writer.dispose(), reader.dispose()]));
  const initial = createSwarmBoard({ serverId: server, rootCommanderId: root, runId: "new", generation: 1, nowMs });
  assert.ok(initial.ok);
  assert.equal((await writer.readClaimRoots(server)).complete, true);
  const brief = setSwarmBrief(initial.board, {
    actor: actor(initial.board), nowMs, operationId: "pending", brief: "Review", briefApproval: "required", expectedVersion: 0,
  });
  assert.ok(brief.ok);
  const list = fs.readdir;
  let scans = 0;
  const scan = t.mock.method(fs, "readdir", async (path: string) => {
    const names = await list(path);
    if (path === directory) scans++;
    if (path === directory + ".claims-v1" && scans === 1) {
      assert.ok(reader["activeBriefScanClearEpochs"]);
      success(await writer.getOrCreateRun(server, root, generation, { initial: { board: brief.board, reservations: [] } }));
    }
    return names;
  });
  syncBuiltinESMExports();
  const gate = () => reader.readPendingBriefGateState();
  const expected = { roots: [{ serverId: server, rootCommanderId: root, memberIds: [] }], corruptKeys: new Set() };
  try {
    assert.deepEqual(await Promise.all([gate(), gate()]), [expected, expected]);
    assert.deepEqual(await gate(), expected);
    assert.equal(scans, 2);
  } finally {
    scan.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Brief watchers share the canonical directory and release it on disposal", async t => {
  const base = await temporaryDirectory(t);
  const directory = join(base, "original", "snapshots");
  await mkdir(directory, { recursive: true });
  await symlink(join(base, "original"), join(base, "alias"), "dir");
  const writer = new SwarmStore({ directory, now });
  const reader = new SwarmStore({ directory: join(base, "alias", "snapshots"), now });
  t.after(() => Promise.all([writer.dispose(), reader.dispose()]));
  const canonical = await fs.realpath(directory);
  const gate = () => reader.readPendingBriefGateState();
  assert.deepEqual(await gate(), { roots: [], corruptKeys: new Set() });
  await writer.readPendingBriefGateState();
  const watchers = SwarmStore["briefWatchers"];
  assert.equal(watchers.get(canonical)?.size, 2);
  const initial = success(await writer.getOrCreateRun(server, root, generation));
  success(await writer.saveState(initial, { board: { ...initial.board, briefMode: "required" } }));
  assert.deepEqual((await gate()).roots, [{ serverId: server, rootCommanderId: root, memberIds: [] }]);
  await reader.dispose();
  assert.equal(watchers.get(canonical)?.size, 1);
  await writer.dispose();
  assert.equal(watchers.has(canonical), false);
});

test("a cached Brief gate follows a peer quarantine and only clears it after a clean reset", async t => {
  const directory = await temporaryDirectory(t);
  const reader = new SwarmStore({ directory, now });
  const writer = new SwarmStore({ directory, now });
  t.after(() => Promise.all([reader.dispose(), writer.dispose()]));
  const path = snapshotPath(directory);
  const gate = () => reader.readPendingBriefGateState();
  const empty = { roots: [], corruptKeys: new Set() };
  const blocked = { roots: [], corruptKeys: new Set([basename(path)]) };
  assert.deepEqual(await gate(), empty);
  await writeFile(path, "{");
  assert.equal((await writer.ensureLoaded(server, root))?.corrupted, true);
  assert.deepEqual(await gate(), blocked);
  await rm(path + ".corrupt");
  await mkdir(path + ".corrupt");
  success(await writer.resetCorruptedRoot(server, root, generation));
  assert.deepEqual(await gate(), blocked);
  await rm(path + ".corrupt", { recursive: true });
  await writeFile(path, "{");
  const recovery = new SwarmStore({ directory, now });
  t.after(() => recovery.dispose());
  success(await recovery.resetCorruptedRoot(server, root, generation));
  assert.deepEqual(await gate(), empty);
});

test("Brief gate tracks mismatched file keys, hot quarantines and clean resets", async t => {
  const directory = await temporaryDirectory(t);
  const path = snapshotPath(directory);
  const key = basename(path);
  const writer = new SwarmStore({ directory, now });
  success(await writer.getOrCreateRun(server, "other", generation));
  await rename(snapshotPath(directory, server, "other"), path);
  const cold = new SwarmStore({ directory, now });
  const gate = () => cold.readPendingBriefGateState();
  assert.deepEqual(await gate(), { roots: [], corruptKeys: new Set([key]) });
  assert.deepEqual(cold.listLoadedRoots(), []);
  assert.equal((await cold.ensureLoaded(server, root))?.corrupted, true);
  assert.deepEqual((await gate()).corruptKeys, new Set([key]));
  success(await cold.resetCorruptedRoot(server, root, generation));
  assert.deepEqual(await gate(), { roots: [], corruptKeys: new Set() });

  const hot = new SwarmStore({ directory, now });
  assert.deepEqual((await hot.readPendingBriefGateState()).corruptKeys, new Set());
  await writeFile(path, "{");
  assert.equal((await hot.ensureLoaded(server, root))?.corrupted, true);
  assert.deepEqual((await hot.readPendingBriefGateState()).corruptKeys, new Set([key]));
  success(await hot.getOrCreateRun(server, root, generation, { newRun: true }));
  assert.deepEqual((await hot.readPendingBriefGateState()).corruptKeys, new Set());
});

test("Brief recovery clears a repaired snapshot key only after its quarantine is gone", async t => {
  const directory = await temporaryDirectory(t);
  const path = snapshotPath(directory);
  const key = basename(path);
  const writer = new SwarmStore({ directory, now });
  success(await writer.getOrCreateRun(server, root, generation));
  const valid = await readFile(path);
  await writeFile(path, "{");
  const repaired = new SwarmStore({ directory, now });
  assert.deepEqual((await repaired.readPendingBriefGateState()).corruptKeys, new Set([key]));
  await writeFile(path, valid);
  assert.equal((await repaired.ensureLoaded(server, root))?.corrupted, false);
  assert.deepEqual((await repaired.readPendingBriefGateState()).corruptKeys, new Set());

  await rm(path);
  // A directory at the quarantine path prevents unlink even with elevated permissions.
  await mkdir(path + ".corrupt");
  const blocked = new SwarmStore({ directory, now });
  success(await blocked.resetCorruptedRoot(server, root, generation));
  assert.deepEqual((await blocked.readPendingBriefGateState()).corruptKeys, new Set([key]));
  const cold = new SwarmStore({ directory, now });
  assert.deepEqual((await cold.readPendingBriefGateState()).corruptKeys, new Set([key]));
  assert.equal((await cold.ensureLoaded(server, root))?.corrupted, false);
  assert.deepEqual((await cold.readPendingBriefGateState()).corruptKeys, new Set([key]));
});

test("Brief scan releases clear epochs before healthy cold loads and pruning", async t => {
  const directory = await temporaryDirectory(t);
  const writer = new SwarmStore({ directory, now });
  const ids = ["first", "second", "third"];
  for (const id of ids) {
    success(await writer.getOrCreateRun(server, id, generation));
    success(await writer.markDraining(server, id));
    success(await writer.completeRun(server, id));
  }
  const cold = new SwarmStore({ directory, now });
  await cold.readPendingBriefGateState();
  assert.equal(cold["activeBriefScanClearEpochs"], null);
  for (const id of ids) {
    assert.equal((await cold.ensureLoaded(server, id, { readOnly: true }))?.board.status, "completed");
    assert.equal(cold["activeBriefScanClearEpochs"], null);
  }
  assert.equal(await cold.pruneExpiredSnapshots(nowMs + SWARM_SNAPSHOT_RETENTION_MS + 1), ids.length);
  assert.deepEqual(cold.listLoadedRoots(), []);
  assert.equal(cold["activeBriefScanClearEpochs"], null);
});

test("Brief scan releases clear epochs even when directory enumeration fails", async t => {
  const directory = join(await temporaryDirectory(t), "snapshots");
  await writeFile(directory, "unreadable as a directory");
  const store = new SwarmStore({ directory, now });
  await assert.rejects(store.readPendingBriefGateState(), { code: "ENOTDIR" });
  assert.equal(store["activeBriefScanClearEpochs"], null);
  await rm(directory);
  assert.deepEqual(await store.readPendingBriefGateState(), { roots: [], corruptKeys: new Set() });
  assert.equal(store["activeBriefScanClearEpochs"], null);
});

test("Brief scan preserves a quarantine even for an already loaded healthy Root", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  success(await store.getOrCreateRun(server, root, generation));
  const path = snapshotPath(directory);
  await writeFile(path + ".corrupt", "{");
  assert.deepEqual(await store.readPendingBriefGateState(), { roots: [], corruptKeys: new Set([basename(path)]) });
});

test("Brief scan rechecks stale quarantine entries and fences inaccessible ones under the Root lock", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const stale = snapshotPath(directory);
  const denied = snapshotPath(directory, server, "denied");
  await writeFile(stale + ".corrupt", "{");
  await writeFile(denied + ".corrupt", "{");
  const lstat = fs.lstat;
  const probe = t.mock.method(fs, "lstat", async (path: string) => {
    if (path === stale + ".corrupt") throw Object.assign(new Error("gone"), { code: "ENOENT" });
    if (path === denied + ".corrupt") throw Object.assign(new Error("unavailable"), { code: "EACCES" });
    return lstat(path);
  });
  syncBuiltinESMExports();
  try {
    const gate = await store.readPendingBriefGateState();
    assert.deepEqual(gate.corruptKeys, new Set([basename(denied)]));
    const calls = probe.mock.calls.map(call => String(call.arguments[0]));
    const quarantines = calls.filter(path => path.endsWith(".corrupt"));
    assert.deepEqual(quarantines.sort(), [stale + ".corrupt", denied + ".corrupt"].sort());
    await store.readPendingBriefGateState();
    // Reuse the enumeration after checking only the directory identity.
    assert.deepEqual(probe.mock.calls.slice(calls.length).map(call => call.arguments[0]), [directory]);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Brief preload fences an unreadable quarantine even after an empty index scan", async t => {
  const directory = await temporaryDirectory(t);
  const writer = new SwarmStore({ directory, now });
  success(await writer.getOrCreateRun(server, root, generation));
  const cold = new SwarmStore({ directory, now });
  assert.deepEqual((await cold.readPendingBriefGateState()).corruptKeys, new Set());
  const path = snapshotPath(directory);
  const lstat = fs.lstat;
  const probe = t.mock.method(fs, "lstat", async (name: string) => {
    if (name !== path + ".corrupt") return lstat(name);
    throw Object.assign(new Error("quarantine unavailable"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    const loaded = await cold.ensureLoaded(server, root, { readOnly: true });
    assert.ok(loaded && !loaded.corrupted);
    assert.ok(probe.mock.calls.some(call => call.arguments[0] === path + ".corrupt"));
    success(await cold.saveState(loaded, { markReconciled: true }));
    assert.deepEqual((await cold.readPendingBriefGateState()).corruptKeys, new Set([basename(path)]));
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("malformed, oversized, polluted and misidentified snapshots stay quarantined across restarts", async t => {
  const directory = await temporaryDirectory(t);
  const path = snapshotPath(directory);
  const first = new SwarmStore({ directory, now });
  const initial = success(await first.getOrCreateRun(server, root, generation));
  const ticket = reservation(initial, "ticket");
  const invalidEncoding = await readFile(path);
  const disk = JSON.parse(invalidEncoding.toString("utf8"));
  invalidEncoding[invalidEncoding.indexOf(generation)] = 0xff;
  const cases = [
    "{", "null", invalidEncoding, " ".repeat(MAX_SWARM_SNAPSHOT_BYTES) + "{}",
    JSON.stringify({ ...disk, version: 2 }),
    JSON.stringify({ ...disk, reconciled: true }),
    JSON.stringify({ ...disk, runGeneration: 2 }),
    JSON.stringify({ ...disk, board: { ...disk.board, rootCommanderId: "other" } }),
    JSON.stringify({ ...disk, reservations: [{ ...ticket, rootCommanderId: "other" }] }),
    JSON.stringify({ ...disk, reservations: [{ ...ticket, unexpected: "data" }] }),
    JSON.stringify({ ...disk, reservations: [ticket, ticket] }),
    JSON.stringify({ ...disk, serverId: "other", board: { ...disk.board, serverId: "other" } }),
    JSON.stringify({ ...disk, rootCommanderId: "other", board: { ...disk.board, rootCommanderId: "other" } }),
  ];
  for (const [index, raw] of cases.entries()) {
    await writeFile(path, raw);
    const store = new SwarmStore({ directory, now });
    const blocked = await store.ensureLoaded(server, root);
    assert.equal(blocked?.corrupted, true, "case " + index);
    assert.equal(blocked.reconciled, false);
    assert.equal(blocked.board.rootCommanderId, root);
    assert.deepEqual(await readdir(directory), [basename(path) + ".corrupt"]);
    const restarted = new SwarmStore({ directory, now });
    const failed = { ok: false, code: "SNAPSHOT_CORRUPTED" };
    assert.deepEqual(await restarted.getOrCreateRun(server, root, generation), failed);
    assert.deepEqual(await restarted.markReconciled(server, root), failed);
    assert.deepEqual(await restarted.mutateRoot(server, root, () => assert.fail("corrupt root mutated")), failed);
    assert.deepEqual(await restarted.markDraining(server, root), failed);
    assert.equal(await restarted.pruneExpiredSnapshots(nowMs + SWARM_SNAPSHOT_RETENTION_MS + 1), 0);
    const events: SwarmStoreChangeEvent[] = [];
    restarted.subscribe(event => events.push(event));
    const fresh = success(index % 2 === 0 ? await restarted.resetCorruptedRoot(server, root, generation)
      : await restarted.getOrCreateRun(server, root, generation, { newRun: true }));
    assert.equal(fresh.corrupted, false);
    assert.equal(fresh.reconciled, true);
    assert.equal(fresh.board.status, "active");
    assert.deepEqual(events.map(event => event.reason), ["reset"]);
    assert.deepEqual(await restarted.resetCorruptedRoot(server, root, generation), { ok: false, code: "INVALID_TRANSITION" });
    assert.deepEqual(await new SwarmStore({ directory, now }).ensureLoaded(server, root), { ...fresh, reconciled: false });
  }
});

test("the UTF-8 limit includes the envelope and ledger, accepts exactly 2 MiB and rejects one more byte", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const path = snapshotPath(directory);
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const disk = JSON.parse(await readFile(path, "utf8"));
  const ticket = reservation(initial, "large");
  const remaining = MAX_SWARM_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify({ ...disk, reservations: [ticket] }));
  ticket.workspaceId += "界".repeat(Math.floor(remaining / 3)) + "a".repeat(remaining % 3);
  const full = success(await store.saveState(initial, { reservations: [ticket] }));
  const bytes = await readFile(path);
  assert.equal(bytes.length, 2 * 1024 * 1024);
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => events.push(event));
  ticket.workspaceId += "x";
  assert.deepEqual(await store.saveState(full, { reservations: [ticket] }), { ok: false, code: "SNAPSHOT_TOO_LARGE" });
  assert.equal(store.getState(server, root), full);
  assert.equal(full.reservations[0].workspaceId.length, ticket.workspaceId.length - 1);
  assert.deepEqual(await readFile(path), bytes);
  assert.equal((await new SwarmStore({ directory, now }).ensureLoaded(server, root))?.corrupted, false);
  assert.deepEqual(events, []);
});

test("validation and rename failures preserve the last committed state and clean up temporary files", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const path = snapshotPath(directory);
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => events.push(event));
  const board = post(initial.board, "save");
  assert.deepEqual(await store.saveState(initial, { board: { ...board, generation: 7 } }),
    { ok: false, code: "INVALID_SNAPSHOT" });
  const ticket = reservation(initial, "wrong");
  assert.deepEqual(await store.saveState(initial, { board, reservations: [{ ...ticket, runId: "wrong" }] }),
    { ok: false, code: "INVALID_SNAPSHOT" });
  await rename(path, path + ".saved");
  await mkdir(path);
  assert.deepEqual(await store.saveState(initial, { board }), { ok: false, code: "WRITE_FAILED" });
  assert.equal(store.getState(server, root), initial);
  assert.deepEqual(events, []);
  assert.equal((await readdir(directory)).length, 2);
  await rm(path, { recursive: true });
  await rename(path + ".saved", path);
  assert.equal(JSON.parse(await readFile(path, "utf8")).board.revision, 0);
  const committed = success(await store.saveState(initial, { board, reservations: [ticket] }));
  assert.deepEqual(await store.saveState(initial, { reservations: [] }), { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(store.getState(server, root), committed);
  assert.equal(committed.reservations.length, 1);
  assert.equal(events.length, 1);
});

test("generation switches reset the board, preserve bound tickets, expire old dispatches and retain the cold fence", async t => {
  const directory = await temporaryDirectory(t);
  const first = new SwarmStore({ directory, now });
  const initial = success(await first.getOrCreateRun(server, root, generation));
  const bound: SwarmReservation = { ...reservation(initial, "old"), status: "bound", boundAgentId: "worker" };
  const pending = reservation(initial, "pending");
  const saved = success(await first.saveState(initial, { board: post(initial.board, "first"), reservations: [bound, pending] }));
  assert.equal(success(await first.getOrCreateRun(server, root, generation)), saved);
  const nextConfig = computeSwarmGeneration({ ...config, activatedAt: nowMs + 10 });
  const store = new SwarmStore({ directory, now });
  const switched = await Promise.all(Array.from({ length: 5 }, () => store.getOrCreateRun(server, root, nextConfig)));
  for (const result of switched) assert.equal(success(result).board.runId, saved.board.runId);
  const second = success(await store.getOrCreateRun(server, root, nextConfig, { newRun: true }));
  assert.notEqual(second.board.runId, initial.board.runId);
  assert.equal(second.runGeneration, 2);
  assert.equal(second.board.generation, 2);
  assert.equal(second.board.revision, 0);
  assert.equal(second.reconciled, false);
  assert.deepEqual(second.reservations, [bound, { ...pending, status: "expired" }]);
  assert.deepEqual(await new SwarmStore({ directory, now }).ensureLoaded(server, root), second);
  success(await store.markReconciled(server, root));
  const draining = success(await store.markDraining(server, root));
  assert.equal(success(await store.getOrCreateRun(server, root, nextConfig)), draining);
  assert.equal(success(await store.markDraining(server, root)), draining);
  assert.deepEqual(await store.saveState(draining, { reservations: [reservation(second, "new")] }),
    { ok: false, code: "RUN_DRAINING" });
  const complete = success(await store.completeRun(server, root));
  assert.equal(success(await store.completeRun(server, root)), complete);
  assert.equal(complete.board.status, "completed");
  const third = success(await store.getOrCreateRun(server, root, nextConfig));
  assert.equal(third.runGeneration, 3);
  assert.equal(third.reconciled, true);
  const fourth = success(await store.getOrCreateRun(server, root, nextConfig, { newRun: true }));
  assert.equal(fourth.runGeneration, 4);
  assert.deepEqual(fourth.reservations, []);
  assert.deepEqual(await store.saveState(fourth, { board: third.board }), { ok: false, code: "VERSION_CONFLICT" });
});

test("run transitions follow board rules and cannot complete with an outstanding claim", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  assert.deepEqual(await store.markDraining(server, root), { ok: false, code: "ROOT_NOT_FOUND" });
  const initial = success(await store.getOrCreateRun(server, root, generation));
  assert.deepEqual(await store.completeRun(server, root), { ok: false, code: "INVALID_TRANSITION" });
  const registered = registerSwarmTasks(initial.board, {
    actor: actor(initial.board), operationId: "register", nowMs,
    tasks: [{ roleId: "backend", taskId: "claim", title: "Work", goal: "Finish" }],
  });
  assert.ok(registered.ok);
  const claimed = claimSwarmTask(registered.board, {
    actor: { ...actor(initial.board), agentId: "worker", roleId: "backend" }, operationId: "claim",
    taskId: "claim", expectedVersion: 1, nowMs,
  });
  assert.ok(claimed.ok);
  success(await store.saveState(initial, { board: claimed.board }));
  const draining = success(await store.markDraining(server, root));
  assert.equal(await store.pruneExpiredSnapshots(nowMs + SWARM_SNAPSHOT_RETENTION_MS + 1), 0);
  assert.deepEqual(await store.completeRun(server, root), { ok: false, code: "INVALID_TRANSITION" });
  assert.equal(store.getState(server, root), draining);
});

test("24-hour retention prunes loaded and cold finished roots, preserving active, recent and unrelated files", async t => {
  const directory = await temporaryDirectory(t);
  let clock = nowMs;
  const first = new SwarmStore({ directory, now: () => clock });
  assert.equal(SWARM_SNAPSHOT_RETENTION_MS, 86_400_000);
  for (const id of ["active", "completed", "draining", "recent"]) {
    success(await first.getOrCreateRun(server, id, generation));
    if (id === "active") continue;
    if (id === "recent") clock += 5_000;
    success(await first.markDraining(server, id));
    if (id === "completed") success(await first.completeRun(server, id));
  }
  const foreign = join(directory, "a".repeat(32) + ".json");
  await writeFile(foreign, await readFile(snapshotPath(directory, server, "completed")));
  await writeFile(join(directory, "unrelated.json"), "{}");
  const store = new SwarmStore({ directory, now });
  await store.ensureLoaded(server, "draining");
  await store.ensureLoaded(server, "recent");
  const deadline = nowMs + SWARM_SNAPSHOT_RETENTION_MS;
  assert.equal(await store.pruneExpiredSnapshots(deadline), 0);
  assert.equal(await store.pruneExpiredSnapshots(deadline + 1), 2);
  assert.deepEqual(store.listLoadedRoots().map(state => state.rootCommanderId), ["recent"]);
  assert.equal(await store.ensureLoaded(server, "completed"), null);
  assert.equal(await store.ensureLoaded(server, "draining"), null);
  assert.equal((await store.ensureLoaded(server, "active"))?.board.status, "active");
  assert.equal(await store.pruneExpiredSnapshots(deadline + 5_001), 1);
  assert.equal((await readdir(directory)).length, 3);
});

test("20 same-root lock holders commit in FIFO order without lost updates while other roots proceed", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  success(await store.getOrCreateRun(server, root, generation));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const order: number[] = [];
  const writes = Array.from({ length: 20 }, (_, index) => store.withRootLock(server, root, async () => {
    order.push(index);
    const state = await store.ensureLoaded(server, root);
    assert.ok(state);
    if (index === 0) await gate;
    await setImmediate();
    assert.equal(state.board.revision, index);
    return success(await store.saveState(state, { board: post(state.board, String(index)) })).board.revision;
  }));
  const other = success(await store.getOrCreateRun("other-server", root, generation));
  assert.equal(other.board.revision, 0);
  assert.deepEqual(order, [0]);
  release();
  const sequence = Array.from({ length: 20 }, (_, index) => index);
  assert.deepEqual(await Promise.all(writes), sequence.map(index => index + 1));
  assert.deepEqual(order, sequence);
  const cold = await new SwarmStore({ directory, now }).ensureLoaded(server, root);
  assert.deepEqual(cold?.board.messages.map(message => message.body), sequence.map(index => "body-" + index));
});

test("failed locks and mutations leave later queued writes operational, including nested sibling mutations", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  success(await store.getOrCreateRun(server, root, generation));
  const failed = store.withRootLock(server, root, async () => {
    await setImmediate();
    throw new Error("aborted");
  });
  const rejected = store.mutateRoot(server, root, () => { throw new Error("rollback"); });
  const successful = store.withRootLock(server, root, () => Promise.all(["a", "b", "c"].map(id =>
    store.mutateRoot(server, root, state => ({ board: post(state.board, id) })))));
  await Promise.all([assert.rejects(failed, /aborted/), assert.rejects(rejected, /rollback/)]);
  assert.deepEqual((await successful).map(result => success(result).board.revision), [1, 2, 3]);
  assert.equal(success(await store.mutateRoot(server, root, () => null)).board.revision, 3);
});

test("subscribers receive only committed metadata and failing listeners cannot interrupt delivery", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(() => { throw new Error("listener failed"); });
  store.subscribe(async () => { throw new Error("async listener failed"); });
  const unsubscribe = store.subscribe(event => events.push(event));
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const next = success(await store.saveState(initial, { board: post(initial.board, "private") }));
  success(await store.saveState(next, { reservations: [reservation(next, "private")] }));
  success(await store.markDraining(server, root));
  unsubscribe();
  success(await store.completeRun(server, root));
  const metadata = {
    serverId: server, rootCommanderId: root, runId: initial.board.runId, generation: 1,
    status: "active", updatedAtMs: nowMs,
  };
  assert.deepEqual(events, [
    { ...metadata, revision: 0, reason: "lifecycle" },
    { ...metadata, revision: 1, reason: "board" },
    { ...metadata, revision: 1, reason: "capacity" },
    { ...metadata, revision: 2, status: "draining", reason: "lifecycle" },
  ]);
});

test("flush and dispose drain accepted work across roots, stop subscriptions and reject later writes", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => events.push(event));
  const initial = store.getOrCreateRun(server, root, generation);
  const second = store.getOrCreateRun(server, "other", generation);
  await store.flush();
  assert.equal(store.listLoadedRoots().length, 2);
  assert.equal(events.length, 2);
  success(await initial);
  success(await second);
  const pending = store.mutateRoot(server, root, state => ({ board: post(state.board, "pending") }));
  const sweep = store.pruneExpiredSnapshots(nowMs);
  const disposed = store.dispose();
  await assert.rejects(store.getOrCreateRun(server, "late", generation), /disposed/);
  await assert.rejects(store.withRootLock(server, root, () => assert.fail("late lock")), /disposed/);
  await disposed;
  success(await pending);
  assert.equal(await sweep, 0);
  assert.deepEqual(store.listLoadedRoots(), []);
  assert.equal(events.length, 2);
  await store.dispose();
  assert.equal((await new SwarmStore({ directory, now }).ensureLoaded(server, root))?.board.revision, 1);
});

test("cold timeout reconciliation persists releaseReason, retaining unreleased and unmerged draining snapshots", async t => {
  const directory = await temporaryDirectory(t);
  const first = new SwarmStore({ directory, now });
  const unmerged = success(await first.getOrCreateRun(server, "worktree", generation));
  const registered = registerSwarmTasks(unmerged.board, {
    operationId: "register", actor: actor(unmerged.board), nowMs,
    tasks: [{ taskId: "branch", title: "Work", goal: "Finish", roleId: "backend", isolation: "worktree", branchName: "swarm/a" }],
  });
  assert.ok(registered.ok);
  success(await first.saveState(unmerged, { board: registered.board }));
  success(await first.markDraining(server, "worktree"));
  const initial = success(await first.getOrCreateRun(server, root, generation));
  const ticket = reservation(initial, "timeout");
  success(await first.saveState(initial, { reservations: [ticket] }));
  success(await first.markDraining(server, root));
  await first.dispose();
  const store = new SwarmStore({ directory, now: () => ticket.expiresAtMs });
  const deadline = ticket.expiresAtMs + SWARM_SNAPSHOT_RETENTION_MS + 1;
  assert.equal(await store.pruneExpiredSnapshots(deadline), 0);
  const cold = await store.ensureLoaded(server, root);
  assert.ok(cold && !cold.reconciled);
  const reservations = reconcileSwarmReservations(cold.reservations, {
    nowMs: ticket.expiresAtMs, currentGeneration: cold.runGeneration, liveAgentsById: new Map(),
  });
  success(await store.saveState(cold, { reservations }));
  const persisted = await new SwarmStore({ directory }).ensureLoaded(server, root);
  assert.partialDeepStrictEqual(persisted?.reservations[0], { status: "expired", releaseReason: "timeout" });
  assert.equal(await store.pruneExpiredSnapshots(deadline), 1);
  assert.ok(await store.ensureLoaded(server, "worktree"));
});

test("existing directory permissions tighten on commit and read-only probes reject symlinks without renaming", {
  skip: process.platform === "win32",
}, async t => {
  const directory = await temporaryDirectory(t);
  await chmod(directory, 0o755);
  const store = new SwarmStore({ directory, now });
  const initial = success(await store.getOrCreateRun(server, root, generation));
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const path = snapshotPath(directory);
  await rename(path, path + ".external");
  await symlink(path + ".external", path);
  const cold = new SwarmStore({ directory, now });
  await assert.rejects(cold.ensureLoaded(server, root, { readOnly: true }), /Invalid Swarm snapshot/);
  assert.equal((await readdir(directory)).length, 2);
  assert.equal((await cold.ensureLoaded(server, root))?.corrupted, true);
  assert.equal(JSON.parse(await readFile(path + ".external", "utf8")).board.runId, initial.board.runId);
});

test("a superseded guard discards the temporary snapshot or restores the prior rename without publication", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const path = snapshotPath(directory);
  const prior = await readFile(path, "utf8");
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => events.push(event));
  for (const abortAt of [1, 2]) {
    let checks = 0;
    const beforePublish = t.mock.fn();
    const result = await store.saveState(initial, {
      board: post(initial.board, "superseded"), shouldCommit: () => ++checks < abortAt, beforePublish,
    });
    assert.deepEqual(result, { ok: false, code: "VERSION_CONFLICT" });
    assert.equal(checks, abortAt);
    assert.equal(beforePublish.mock.callCount(), 0);
    assert.equal(store.getState(server, root), initial);
    assert.equal(await readFile(path, "utf8"), prior);
    assert.deepEqual(await readdir(directory), [basename(path)]);
    assert.deepEqual(events, []);
  }
});

test("a failed compensating rename publishes the binding already on disk and reports WRITE_FAILED", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const ticket = reservation(initial, "worker");
  const before = success(await store.saveState(initial, { reservations: [ticket] }));
  const bound = { ...ticket, status: "bound" as const, boundAgentId: "worker" };
  const path = snapshotPath(directory);
  const beforePublish = t.mock.fn(() => ({
    state: store.getState(server, root), disk: readFileSync(path, "utf8"),
  }));
  const published: { event: SwarmStoreChangeEvent; state: SwarmRootRuntimeState | null; disk: string }[] = [];
  store.subscribe(event => {
    published.push({ event, state: store.getState(server, root), disk: readFileSync(path, "utf8") });
  });
  const originalRename = fs.rename;
  let attempts = 0;
  const move = t.mock.method(fs, "rename", async (...args: Parameters<typeof originalRename>) => {
    if (args[1] === path && ++attempts === 2) throw Object.assign(new Error("rollback failed"), { code: "EIO" });
    await originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = await store.saveState(before, { reservations: [bound], shouldCommit: () => attempts === 0, beforePublish });
    assert.deepEqual(result, { ok: false, code: "WRITE_FAILED", committedOnDisk: true });
  } finally {
    move.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(attempts, 2);
  const current = store.getState(server, root);
  assert.equal(current?.journal?.events.at(-1)?.kind, "bound");
  assert.deepEqual(current, { ...before, reservations: [bound], journal: current?.journal });
  assert.ok(Object.isFrozen(current?.reservations[0]));
  const disk = await readFile(path, "utf8");
  assert.deepEqual({ ...JSON.parse(disk), reconciled: true, corrupted: false }, current);
  assert.deepEqual(beforePublish.mock.calls.map(call => call.result), [{ state: before, disk }]);
  assert.equal(published.length, 1);
  assert.equal(published[0].event.reason, "capacity");
  assert.equal(published[0].state, current);
  assert.equal(published[0].disk, disk);
  assert.deepEqual(await readdir(directory), [basename(path)]);
});

test("restoreState CAS restores a draining binding and the exact cold reconciliation fence", async t => {
  const directory = await temporaryDirectory(t);
  const initial = new SwarmStore({ directory, now });
  const first = success(await initial.getOrCreateRun(server, root, generation));
  const ticket = { ...reservation(first, "close"), status: "bound" as const, boundAgentId: "worker" };
  success(await initial.saveState(first, { reservations: [ticket] }));
  success(await initial.markDraining(server, root));
  await initial.dispose();
  const store = new SwarmStore({ directory, now: () => nowMs + 40 });
  t.after(() => store.dispose());
  const before = await store.ensureLoaded(server, root);
  assert.ok(before && !before.reconciled);
  const disk = await readFile(snapshotPath(directory), "utf8");
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => { events.push(event); });
  await store.withRootLock(server, root, async () => {
    const current = success(await store.saveState(before, {
      reservations: [{ ...ticket, status: "released", releaseReason: "ended", updatedAtMs: nowMs + 40 }],
      markReconciled: true,
    }));
    assert.ok(current.reconciled);
    assert.deepEqual(await store.saveState(current, { reservations: before.reservations }), { ok: false, code: "RUN_DRAINING" });
    const publications: { disk: string; state: SwarmRootRuntimeState | null }[] = [];
    const beforePublish = () => {
      publications.push({ disk: readFileSync(snapshotPath(directory), "utf8"), state: store.getState(server, root) });
    };
    assert.deepEqual(await store.restoreState(current, first, { beforePublish }), { ok: false, code: "VERSION_CONFLICT" });
    const restored = success(await store.restoreState(current, before, { beforePublish }));
    assert.equal(restored.journal?.events.at(-1)?.kind, "binding_reverted");
    assert.equal(restored.journal?.seq, current.journal!.seq + 1);
    assert.deepEqual(restored, { ...before, journal: restored.journal });
    assert.deepEqual(await store.restoreState(current, before, { beforePublish }), { ok: false, code: "VERSION_CONFLICT" });
    assert.deepEqual(publications.map(item => ({ ...item, disk: JSON.parse(item.disk) })), [
      { disk: { ...JSON.parse(disk), journal: restored.journal }, state: current },
    ]);
    assert.equal(store.getState(server, root), restored);
  });
  assert.deepEqual(events.map(item => item.reason), ["capacity", "capacity"]);
  const restored = store.getState(server, root);
  assert.deepEqual(JSON.parse(await readFile(snapshotPath(directory), "utf8")), { ...JSON.parse(disk), journal: restored?.journal });
  assert.deepEqual(await new SwarmStore({ directory, now }).ensureLoaded(server, root), restored);
});

test("Root overflow events count only additions across freezing and unconfirmed returns", async t => {
  const store = new SwarmStore({ directory: await temporaryDirectory(t), now });
  t.after(() => store.dispose());
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const alert = {
    digest: "a".repeat(64), kind: "turn_failed", taskId: "api", sourceAgentId: "worker", recipientId: root,
    deliveryOwner: "doorbell", progressEpoch: nowMs, status: "pending", messageId: "initial",
    retryCount: 0, createdAtMs: nowMs, updatedAtMs: nowMs,
  } as const;
  const events = (state: SwarmRootRuntimeState) => state.journal?.events
    .filter(event => event.summary === "PARENT_ALERT_OVERFLOW")
    .map(event => [event.targetAgentId, event.count]);
  const freeze = (state: SwarmRootRuntimeState, count: number) => store.saveState(state, {
    parentAlerts: [{ ...alert, status: "frozen", frozenRecipientId: root, frozenSourceAgentId: "worker",
      frozenText: "PARENT_ALERT_OVERFLOW +" + count, frozenOverflowCount: count }],
    parentAlertOverflows: [],
  });
  const restore = (state: SwarmRootRuntimeState, count: number) => store.saveState(state, {
    parentAlerts: [], parentAlertOverflows: [{ recipientId: root, peerWakeRequired: false, count, updatedAtMs: nowMs }],
  });

  const pending = success(await store.saveState(initial, { parentAlerts: [{ ...alert, overflowCount: 3 }] }));
  assert.deepEqual(events(pending), [[root, 3]]);
  const frozen = success(await freeze(pending, 3));
  assert.deepEqual(events(frozen), [[root, 3]]);
  const returned = success(await restore(frozen, 3));
  assert.deepEqual(events(returned), [[root, 3]]);
  const refrozen = success(await freeze(returned, 4));
  assert.deepEqual(events(refrozen), [[root, 3], [root, 1]]);
  const added = success(await restore(refrozen, 6));
  assert.deepEqual(events(added), [[root, 3], [root, 1], [root, 2]]);
});

test("overflow additions remain exact beside a saturated bucket and simultaneous consumption", async t => {
  const store = new SwarmStore({ directory: await temporaryDirectory(t), now });
  t.after(() => store.dispose());
  let state = success(await store.getOrCreateRun(server, root, generation));
  const row = (recipientId: string, count: number) => ({ recipientId, count, updatedAtMs: nowMs });
  const counts = () => state.journal!.events.filter(event => event.summary === "PARENT_ALERT_OVERFLOW").map(event => event.count);
  const saturated = row(root, Number.MAX_SAFE_INTEGER);
  state = success(await store.saveState(state, { parentAlertOverflows: [saturated] }));
  for (const count of [1, 2, 3]) {
    state = success(await store.saveState(state, { parentAlertOverflows: [saturated, row("lead", count)] }));
  }
  assert.deepEqual(counts(), [Number.MAX_SAFE_INTEGER, 1, 1, 1]);
  state = success(await store.saveState(state, { parentAlertOverflows: [row("lead", 6)] }));
  state = success(await store.saveState(state, { parentAlertOverflows: [row("another", 1)] }));
  assert.deepEqual(counts().slice(-2), [3, 1]);
});

test("consuming six while adding a new overflow emits exactly one addition", async t => {
  const store = new SwarmStore({ directory: await temporaryDirectory(t), now });
  t.after(() => store.dispose());
  const state = success(await store.getOrCreateRun(server, root, generation));
  const prior = success(await store.saveState(state, {
    parentAlertOverflows: [{ recipientId: root, count: 6, updatedAtMs: nowMs }],
  }));
  const next = success(await store.saveState(prior, {
    parentAlertOverflows: [{ recipientId: root, peerWakeRequired: false, count: 1, updatedAtMs: nowMs }],
  }));
  assert.deepEqual(next.journal!.events.filter(e => e.summary === "PARENT_ALERT_OVERFLOW").map(e => e.count), [6, 1]);
});

test("private state, blocker, wake and journal survive one atomic save and cold reload without leaking to subscribers", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => events.push(event));
  const message = postSwarmMessage(initial.board, {
    actor: actor(initial.board), operationId: "blocker", nowMs, kind: "blocker", summary: "blocked", body: "please review",
  });
  assert.ok(message.ok);
  const saved = success(await store.saveState(initial, {
    board: message.board, dispatchJobs: [], manualBindings: [], handoffs: [], deliveryState: {},
    pendingNotifications: [{ fromSeq: 1, throughSeq: 1, needsResync: true }],
    stallState: { lastProgressAtMs: nowMs, lastProgressEventSeq: 1, reminderCount: 0, lastReminderAtMs: null, paused: false },
    context: { explicitEvents: [{ kind: "peer_wake", wakeReason: "blocker", deliveryStatus: "queued" }] },
  }));
  assert.deepEqual(saved.journal?.events.map(item => item.kind), ["message_posted", "peer_wake"]);
  const wake = success(await store.saveState(saved, {
    context: { explicitEvents: [{ kind: "peer_wake", deliveryStatus: "deferred" }] },
  }));
  assert.equal(wake.journal?.seq, 3);
  assert.equal(wake.board.revision, 1);
  assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify(events), /dispatchJobs|deliveryState|manualBindings|handoffs|pendingNotifications|stallState/);
  const cold = new SwarmStore({ directory, now });
  const restored = await cold.ensureLoaded(server, root);
  assert.deepEqual(restored, { ...wake, reconciled: false });
  assert.deepEqual(await cold.getOrCreateRun(server, root, generation, { newRun: true }), { ok: false, code: "INVALID_TRANSITION" });
  const cleared = success(await store.saveState(wake, { pendingNotifications: [] }));
  assert.deepEqual(cleared.pendingNotifications, []);
  const reverted = success(await store.restoreState(cleared, wake));
  assert.deepEqual(reverted.pendingNotifications, wake.pendingNotifications);
  assert.equal(reverted.journal!.seq, 4);
});

test("oversized pending intent becomes one resync range and irreducible private data never reaches disk", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const pendingNotifications = Array.from({ length: 14000 }, (_, index) => ({
    fromSeq: index + 1, throughSeq: index + 2, needsResync: true as const,
  }));
  const saved = success(await store.saveState(initial, { pendingNotifications }));
  assert.deepEqual(saved.pendingNotifications, [{ fromSeq: 1, throughSeq: 14001, needsResync: true }]);
  const before = await readFile(snapshotPath(directory));
  const handoffs = Array.from({ length: 3 }, (_, i) => ({
    taskId: "task" + i, attempt: 1, decisions: Array(64).fill("界".repeat(1000)),
  }));
  assert.deepEqual(await store.saveState(saved, { handoffs }), { ok: false, code: "SNAPSHOT_TOO_LARGE" });
  assert.deepEqual(await readFile(snapshotPath(directory)), before);
  assert.equal(store.getState(server, root), saved);
});

test("file fsync precedes rename and directory fsync is best effort after publication", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const calls: string[] = [];
  let failFile = true;
  const originalOpen = fs.open;
  const originalRename = fs.rename;
  t.mock.method(fs, "open", async (...args: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...args);
    const isTemp = String(args[0]).endsWith(".tmp");
    handle.sync = async () => {
      calls.push(isTemp ? "file" : "directory");
      if (!isTemp || failFile) throw Object.assign(new Error("sync unavailable"), { code: "EINVAL" });
    };
    return handle;
  });
  t.mock.method(fs, "rename", async (...args: Parameters<typeof originalRename>) => {
    calls.push("rename");
    await originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    const patch = { board: post(initial.board, "sync") };
    assert.deepEqual(await store.saveState(initial, patch), { ok: false, code: "WRITE_FAILED" });
    assert.equal(store.getState(server, root), initial);
    assert.deepEqual(calls, ["file"]);
    failFile = false;
    success(await store.saveState(initial, patch));
    assert.deepEqual(calls, ["file", "file", "rename", "directory"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("a guarded partial release fences the removed path even when the workspace stays claimed", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  t.after(() => store.dispose());
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const registered = registerSwarmTasks(initial.board, {
    actor: actor(initial.board), operationId: "two-paths", nowMs,
    tasks: [{ roleId: "backend", taskId: "task", title: "Review", goal: "Check",
      workspaceId: "workspace", writePaths: ["a.ts", "b.ts"] }],
  });
  assert.ok(registered.ok);
  const state = success(await store.saveState(initial, { board: registered.board }));
  const path = snapshotPath(directory);
  const pending = join(directory + ".claims-v1", basename(path), "pending");
  const before = await readFile(path, "utf8");
  const phases: string[] = [];
  const result = await store.mutateRoot(server, root, current => ({
    board: {
      ...current.board, revision: current.board.revision + 1,
      tasks: current.board.tasks.map(task => ({ ...task, writePaths: ["b.ts"], version: task.version + 1 })),
    },
    shouldCommit: async phase => {
      if (phase === "prepare") return true;
      if (phase && (await stat(pending)).isDirectory()) phases.push(phase);
      return phase !== "afterRename";
    },
  }));
  assert.deepEqual(phases, ["beforeRename", "afterRename"]);
  assert.deepEqual(result, { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(store.getState(server, root), state);
  assert.equal(await readFile(path, "utf8"), before);
  await assert.rejects(stat(pending), { code: "ENOENT" });
});

test("claim recovery projects empty-path pre-reservations and fences deleted holders", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const ticket = { ...reservation(initial, "target"), targetWorkspaceId: "tree", targetBranchName: "feature" };
  const result = registerSwarmTasks(initial.board, {
    actor: actor(initial.board), operationId: "plan", nowMs,
    tasks: [{ taskId: ticket.taskId, roleId: ticket.roleId, title: "Work", goal: "Test", isolation: "worktree" }],
  });
  assert.ok(result.ok);
  success(await store.saveState(initial, { board: result.board, reservations: [ticket] }));
  const snapshot = await store.readClaimRoots(server);
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.claimRoots[0].board.tasks[0].workspaceId, "tree");
  await rm(snapshotPath(directory));
  assert.equal((await store.readClaimRoots(server)).complete, false);
});

function notices(state: SwarmRootRuntimeState) {
  const key = JSON.stringify(["root", state.board.runId, state.runGeneration, root]);
  const cursor = { lastReadSeq: 0, lastNudgedSeq: 0, lastWakeAtMs: null, inFlightMessageId: null,
    inFlightThroughSeq: null, inFlightPayloadHash: null, pausedReason: null, lastOutcomeTurnId: null,
    retryCount: 2, nextRetryAtMs: nowMs + 2000 };
  return {
    deliveryState: { [key]: cursor },
    pendingNotifications: [
      { fromSeq: 1, throughSeq: 1, needsResync: true as const },
      { fromSeq: 2, throughSeq: 2, deliveryKey: key, wakeReason: "mention" as const },
    ],
    criticalAlerts: [{ kind: "TASK_FAILED" as const, senderAgentId: "worker", recipientAgentId: root, deliveryKey: key,
      taskId: "work", attempt: 1, eventSeq: 3, revision: 1 }],
    capacityDeferrals: [{ deliveryKey: key, reason: "total_cap" as const, firstDeferredAtMs: nowMs,
      lastCheckedAtMs: nowMs, nextRetryAtMs: nowMs + 5000 }],
  };
}

function enqueue(board: SwarmBoardSnapshot, taskId: string) {
  const result = registerSwarmTasks(board, {
    actor: actor(board), operationId: "add-" + taskId, nowMs,
    tasks: [{ roleId: "backend", taskId, title: "Work", goal: "Finish" }],
  });
  assert.ok(result.ok);
  return result.board;
}

function reactivate(board: SwarmBoardSnapshot) {
  const result = resolveSwarmItem(board, {
    actor: actor(board), operationId: "resume", nowMs, resolution: { kind: "transition_run", status: "active" },
  });
  assert.ok(result.ok);
  return result.board;
}

test("draining keeps undelivered notices and backoff, and completion retires them but not an unresolved send", async t => {
  const store = new SwarmStore({ directory: await temporaryDirectory(t), now });
  t.after(() => store.dispose());
  const initial = success(await store.getOrCreateRun(server, root, generation));
  const pending = notices(initial);
  success(await store.saveState(initial, pending));
  const draining = success(await store.markDraining(server, root));
  assert.partialDeepStrictEqual(draining, pending);
  const completed = success(await store.completeRun(server, root));
  assert.equal(completed.board.status, "completed");
  assert.deepEqual([completed.pendingNotifications, completed.criticalAlerts, completed.capacityDeferrals], [[], [], undefined]);
  assert.deepEqual(Object.values(completed.deliveryState!).map(item => [item.retryCount, item.nextRetryAtMs]), [[0, null]]);
  assert.deepEqual(await store.saveState(completed, {
    board: { ...completed.board, revision: completed.board.revision + 1, status: "active" }, context: { action: "resume_run" },
  }), { ok: false, code: "INVALID_TRANSITION" });

  const next = success(await store.getOrCreateRun(server, root, generation, { newRun: true }));
  const [key, cursor] = Object.entries(notices(next).deliveryState)[0];
  success(await store.saveState(next, { deliveryState: {
    [key]: { ...cursor, inFlightMessageId: "unknown", inFlightThroughSeq: 1, inFlightPayloadHash: "a".repeat(64) },
  } }));
  assert.equal(success(await store.markDraining(server, root)).deliveryState![key].inFlightMessageId, "unknown");
  assert.deepEqual(await store.completeRun(server, root), { ok: false, code: "INVALID_TRANSITION" });
});

test("a draining run resumes with its tasks and undelivered notices", async t => {
  const store = new SwarmStore({ directory: await temporaryDirectory(t), now });
  t.after(() => store.dispose());
  const initial = success(await store.getOrCreateRun(server, root, generation));
  success(await store.saveState(initial, { board: enqueue(initial.board, "work"), ...notices(initial) }));
  const draining = success(await store.markDraining(server, root));
  const patch = { board: reactivate(draining.board), context: { action: "resume_run" } };
  assert.deepEqual(await store.saveState(draining, { ...patch, shouldCommit: phase => phase !== "afterRename" }),
    { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(store.getState(server, root), draining);
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => events.push(event));
  const resumed = success(await store.saveState(draining, patch));
  assert.deepEqual(events.map(event => [event.reason, event.status, event.runId]), [["lifecycle", "active", initial.board.runId]]);
  assert.partialDeepStrictEqual(resumed, notices(initial));
  assert.deepEqual(resumed.board.tasks, draining.board.tasks);
  assert.deepEqual(resumed.journal!.events.filter(event => event.kind === "run_status_changed").map(event => event.runStatus),
    ["draining", "active"]);
  success(await store.saveState(resumed, { board: enqueue(resumed.board, "later") }));
});

test("a plan can resume its run in the same commit, but no other write changes the status", async t => {
  const store = new SwarmStore({ directory: await temporaryDirectory(t), now });
  t.after(() => store.dispose());
  const initial = success(await store.getOrCreateRun(server, root, generation));
  success(await store.saveState(initial, { board: enqueue(initial.board, "first") }));
  const draining = success(await store.markDraining(server, root));
  const board = enqueue(reactivate(draining.board), "second");
  const patch = { board, reservations: [reservation(draining, "second")] };
  for (const context of [undefined, { action: "enqueue" }]) {
    assert.deepEqual(await store.saveState(draining, { ...patch, context }), { ok: false, code: "INVALID_TRANSITION" });
  }
  const events: SwarmStoreChangeEvent[] = [];
  store.subscribe(event => events.push(event));
  const resumed = success(await store.saveState(draining, { ...patch, context: { action: "resume_run" } }));
  assert.deepEqual(events.map(event => [event.reason, event.status]), [["lifecycle", "active"]]);
  assert.deepEqual(resumed.board.tasks.map(task => task.taskId), ["first", "second"]);
  assert.equal(resumed.reservations.length, 1);
  assert.deepEqual(await store.saveState(resumed, {
    board: { ...resumed.board, revision: resumed.board.revision + 1, status: "draining" }, context: { action: "resume_run" },
  }), { ok: false, code: "INVALID_TRANSITION" });
});

test("undelivered notices neither pin an abandoned draining run nor block an explicit new one", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  const alert = {
    digest: "a".repeat(64), kind: "turn_failed", taskId: "work", sourceAgentId: "worker", recipientId: root,
    deliveryOwner: "doorbell", progressEpoch: nowMs, status: "pending", messageId: "alert",
    retryCount: 0, createdAtMs: nowMs, updatedAtMs: nowMs,
  } as const;
  for (const id of ["unsent", "sent"]) {
    const initial = success(await store.getOrCreateRun(server, id, generation));
    success(await store.saveState(initial, {
      parentAlerts: [{ ...alert, recipientId: id, ...(id === "sent" && {
        status: "frozen", sendAttempted: true, frozenText: "stopped", frozenRecipientId: id, frozenSourceAgentId: "worker",
      }) }],
      parentAlertOverflows: id === "unsent" ? [{ recipientId: id, count: 2, updatedAtMs: nowMs }] : [],
    }));
    success(await store.markDraining(server, id));
  }
  const initial = success(await store.getOrCreateRun(server, root, generation));
  success(await store.saveState(initial, notices(initial)));
  success(await store.markDraining(server, root));
  const next = success(await store.getOrCreateRun(server, root, generation, { newRun: true }));
  assert.equal(next.runGeneration, 2);
  assert.equal(next.pendingNotifications, undefined);
  // An unsent alert still belongs to the run until the runtime settles it.
  assert.deepEqual(await store.getOrCreateRun(server, "unsent", generation, { newRun: true }), { ok: false, code: "INVALID_TRANSITION" });
  assert.equal(await store.pruneExpiredSnapshots(nowMs + SWARM_SNAPSHOT_RETENTION_MS + 1), 1);
  assert.equal(await store.ensureLoaded(server, "unsent"), null);
  assert.ok(await store.ensureLoaded(server, "sent"));
  await store.dispose();
});

test("startup recovery finds a draining run by its unfinished tasks", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  for (const id of ["unfinished", "empty", "dropped"]) {
    const initial = success(await store.getOrCreateRun(server, id, generation));
    let board = id === "empty" ? initial.board : enqueue(initial.board, "work");
    if (id === "dropped") {
      const result = resolveSwarmItem(board, { actor: actor(board), operationId: "drop", nowMs,
        resolution: { kind: "drop_task", taskId: "work", expectedVersion: 1 } });
      assert.ok(result.ok);
      board = result.board;
    }
    success(await store.saveState(initial, { board }));
    success(await store.markDraining(server, id));
  }
  await store.dispose();
  const cold = new SwarmStore({ directory, now });
  t.after(() => cold.dispose());
  const signal = new AbortController().signal;
  assert.deepEqual(await cold.listPermissionRoots(signal), []);
  assert.deepEqual(await cold.listPermissionRoots(signal, true), [{ serverId: server, rootCommanderId: "unfinished" }]);
});

test("a cold run after the 24h sweep advances generation 2 to 3 for just that server and Root", async t => {
  const directory = await temporaryDirectory(t);
  const store = new SwarmStore({ directory, now });
  for (const expected of [1, 2]) {
    const run = success(await store.getOrCreateRun(server, root, generation));
    assert.equal(run.runGeneration, expected);
    success(await store.markDraining(server, root));
    success(await store.completeRun(server, root));
  }
  await store.dispose();
  const sweep = new SwarmStore({ directory, now });
  assert.equal(await sweep.pruneExpiredSnapshots(nowMs + SWARM_SNAPSHOT_RETENTION_MS + 1), 1);
  await sweep.dispose();
  const cold = new SwarmStore({ directory, now });
  assert.equal(await cold.ensureLoaded(server, root), null);
  assert.ok((await cold.readClaimRoots(server)).complete);
  const run = success(await cold.getOrCreateRun(server, root, generation));
  assert.equal(run.runGeneration, 3);
  assert.equal(run.board.generation, 3);
  assert.equal(success(await cold.getOrCreateRun("remote", root, generation)).runGeneration, 1);
  assert.equal(success(await cold.getOrCreateRun(server, "peer", generation)).runGeneration, 1);
  await cold.dispose();
});
