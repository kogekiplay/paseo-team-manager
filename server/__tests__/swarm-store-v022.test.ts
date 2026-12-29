import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import syncFs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimSwarmPoolTask } from "../../shared/swarm-assignment.ts";
import { MAX_SWARM_SNAPSHOT_BYTES } from "../../shared/swarm-board.ts";
import { computeSwarmPoolPolicyGeneration } from "../../shared/swarm-mode.ts";
import {
  MAX_SWARM_RUNTIME_PRIVATE_BYTES, SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES, type AssignmentOutboxRecord,
  type ExecutionLease,
} from "../../shared/swarm-runtime-state.ts";
import { enqueueSwarmTasks } from "../../shared/swarm-task-pool.ts";
import type { PoolWorker, SwarmWorkerPool } from "../../shared/swarm-worker-pool.ts";
import { swarmPrivateFields } from "../swarm-snapshot-compat.ts";
import {
  fileName, hasPendingSwarmRuntimeWork, SwarmPersistedRootStateSchema, SwarmStore, type SwarmStoreResult,
} from "../swarm-store.ts";

function success(result: SwarmStoreResult) {
  if (!result.ok) assert.fail(result.code);
  return result.state;
}

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "swarm-v022-"));
  const directory = join(temp, "snapshots");
  const store = new SwarmStore({ directory, now: () => 10 });
  t.after(async () => {
    await store.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const initial = success(await store.getOrCreateRun("local", "root", "config"));
  const path = join(directory, fileName("local", "root"));
  const scope = { serverId: "local", rootCommanderId: "root", generation: 1, runId: initial.board.runId };
  const identity = { ...scope, workerId: "worker", roleId: "backend", agentId: "member", parentAgentId: "root" };
  const worker: PoolWorker = {
    ...identity, provider: "codex", model: "model", workspaceId: "main", state: "idle",
    workerVersion: 1, assignment: null, createdAtMs: 1, updatedAtMs: 2, idleSinceMs: 2,
  };
  const pool: SwarmWorkerPool = {
    ...scope, poolVersion: 1, desiredByRole: { backend: 1 }, workers: [worker],
    leases: [{ ...identity, leaseId: "lease", createdAtMs: 1, expiresAtMs: 100, status: "active" }],
  };
  return { directory, path, store, initial, scope, worker, pool };
}

const execution: ExecutionLease = {
  claimId: "claim-2", workerId: "worker", workerEpoch: 1, taskId: "t", taskAttempt: 1,
  slotId: "exclusive", slotAttempt: 1, workspaceId: "main", checkoutIdentity: '["local","1","2"]',
  writePaths: ["src/index.ts"], claimScopes: ["test"], resources: ["build"],
  grantedAtMs: 10, expiresAtMs: 100, status: "active",
};
const outbox: AssignmentOutboxRecord = {
  messageId: "message", claimId: "claim-2", workerId: "worker", workerEpoch: 1,
  status: "frozen", retryCount: 1, nextRetryAtMs: 50,
};
const postingBudgets = { runPosts: 1, byWorker: { worker: 1 }, byOriginTask: { t: 1 }, retriesBySlot: { exclusive: 2 } };
const poolPolicyGeneration = computeSwarmPoolPolicyGeneration();

test("one Root commit persists a claim, its private authority and retry state across restart", async t => {
  const { directory, path, store, initial, scope, worker, pool } = await fixture(t);
  assert.deepEqual(swarmPrivateFields(initial), {});
  const enqueue = enqueueSwarmTasks(initial.board, {
    actor: { ...scope, agentId: "root", roleId: "commander", bound: true }, operationId: "queue", nowMs: 10,
    tasks: [{ taskId: "t", roleId: "backend", title: "test", goal: "verify", writePaths: execution.writePaths,
      claimScopes: execution.claimScopes, resources: execution.resources }],
  });
  assert.ok(enqueue.ok);
  const result = claimSwarmPoolTask(enqueue.board, {
    actor: { ...scope, agentId: "member", roleId: "backend", bound: true }, operationId: "claim", nowMs: 10,
  }, { worker, workerEpoch: 1 });
  assert.ok(result.ok && result.claim);
  assert.equal(result.claim.claimId, execution.claimId);
  const patch = { workerPool: pool, executionLeases: [execution], assignmentOutbox: [outbox], postingBudgets, poolPolicyGeneration };
  const saved = success(await store.saveState(initial, { ...patch, board: result.board }));
  assert.deepEqual(swarmPrivateFields(saved), patch);
  assert.ok(Object.isFrozen(saved.assignmentOutbox![0]));
  assert.deepEqual(await store.saveState(initial, { executionLeases: [] }), { ok: false, code: "VERSION_CONFLICT" });
  const bytes = await readFile(path);
  for (const mismatch of [
    { claimId: "other" }, { taskId: "other" }, { taskAttempt: 2 }, { slotId: "other" }, { slotAttempt: 2 }, { workerId: "other" },
    { workerEpoch: 2 }, { workspaceId: "other" }, { resources: [] }, { writePaths: [] }, { claimScopes: [] },
  ]) {
    assert.deepEqual(await store.saveState(saved, { executionLeases: [{ ...execution, ...mismatch }] }),
      { ok: false, code: "INVALID_SNAPSHOT" });
  }
  assert.equal(store.getState("local", "root"), saved);
  assert.deepEqual(await readFile(path), bytes);
  await store.dispose();
  const cold = new SwarmStore({ directory });
  t.after(() => cold.dispose());
  const loaded = await cold.ensureLoaded("local", "root");
  assert.deepEqual(loaded, { ...saved, reconciled: false });
  assert.ok(loaded);
  const updated = success(await cold.saveState(loaded, { assignmentOutbox: [{ ...outbox, status: "sent" }] }));
  assert.equal(updated.assignmentOutbox?.[0].messageId, outbox.messageId);
  assert.deepEqual(updated.executionLeases, saved.executionLeases);
  assert.deepEqual(updated.postingBudgets, saved.postingBudgets);
});

test("strict pool records reject duplicate, foreign and malformed authority", async t => {
  const { path, pool } = await fixture(t);
  const raw = JSON.parse(await readFile(path, "utf8"));
  for (const bad of [
    { workerPool: { ...pool, extra: true } },
    { workerPool: { ...pool, workers: [], leases: [], runId: "foreign" } },
    { executionLeases: [execution, execution] },
    { executionLeases: [execution, { ...execution, claimId: "another" }] },
    { executionLeases: [{ ...execution, checkoutIdentity: "" }] },
    { executionLeases: [{ ...execution, expiresAtMs: execution.grantedAtMs }] },
    { executionLeases: [{ ...execution, writePaths: ["../private"] }] },
    { executionLeases: [{ ...execution, slotAttempt: 0 }] },
    { executionLeases: [{ ...execution, unknown: 1 }] },
    { assignmentOutbox: [outbox, { ...outbox, claimId: "another" }] },
    { assignmentOutbox: [outbox, { ...outbox, messageId: "another" }] },
    { assignmentOutbox: [{ ...outbox, retryCount: -1 }] },
    { assignmentOutbox: [{ ...outbox, status: "unknown" }] },
    { assignmentOutbox: [{ ...outbox, extra: true }] },
    { assignmentOutbox: [{ ...outbox, workerEpoch: 2 }], executionLeases: [execution] },
    { postingBudgets: { ...postingBudgets, runPosts: 129 } },
    { postingBudgets: { ...postingBudgets, retriesBySlot: { exclusive: 3 } } },
    { postingBudgets: { ...postingBudgets, extra: true } },
    { poolPolicyGeneration: "wrong" },
  ]) assert.equal(SwarmPersistedRootStateSchema.safeParse({ ...raw, ...bad }).success, false, JSON.stringify(bad));
});

test("active leases and every unconfirmed assignment block completion and generation replacement", async t => {
  const { store, initial, pool } = await fixture(t);
  assert.ok(hasPendingSwarmRuntimeWork({ ...initial, workerPool: { ...pool, workers: [] } }));
  assert.equal(hasPendingSwarmRuntimeWork({ ...initial, workerPool: { ...pool, leases: [] } }), false);
  assert.ok(hasPendingSwarmRuntimeWork({ ...initial, workerPool: {
    ...pool, leases: [], workers: [{ ...pool.workers[0], state: "unknown", idleSinceMs: null }],
  } }));
  assert.ok(hasPendingSwarmRuntimeWork({ ...initial, executionLeases: [execution] }));
  for (const status of ["pending", "frozen", "sent", "outcome_unknown", "acked", "suppressed"] as const) {
    const assigned = { ...initial, assignmentOutbox: [{ ...outbox, status }] };
    assert.equal(hasPendingSwarmRuntimeWork(assigned), status !== "acked" && status !== "suppressed");
  }
  success(await store.saveState(initial, {
    workerPool: pool, executionLeases: [execution], assignmentOutbox: [{ ...outbox, status: "outcome_unknown" }],
  }));
  const draining = success(await store.markDraining("local", "root"));
  const blocked = { ok: false, code: "INVALID_TRANSITION" };
  assert.deepEqual(await store.completeRun("local", "root"), blocked);
  assert.deepEqual(await store.getOrCreateRun("local", "root", "next", { newRun: true }), blocked);
  const settled = success(await store.saveState(draining, {
    workerPool: { ...pool, workers: [], leases: [{ ...pool.leases[0], status: "released" }] },
    executionLeases: [{ ...execution, status: "expired" }], assignmentOutbox: [{ ...outbox, status: "acked" }],
  }));
  assert.equal(hasPendingSwarmRuntimeWork(settled), false);
  success(await store.completeRun("local", "root"));
  assert.deepEqual(swarmPrivateFields(success(await store.getOrCreateRun("local", "root", "next"))), {});
});

function privatePatch(bytes: number) {
  const patch = { poolPolicyGeneration, failureKeys: [] as string[], handoffs: [{ taskId: "t", attempt: 1, decisions: ["界"] }] };
  const remaining = bytes - Buffer.byteLength(JSON.stringify(patch));
  patch.failureKeys = Array(Math.floor(remaining / 67)).fill("a".repeat(64));
  patch.handoffs[0].decisions[0] += "b".repeat(bytes - Buffer.byteLength(JSON.stringify(patch)));
  assert.equal(Buffer.byteLength(JSON.stringify(patch)), bytes);
  return patch;
}

test("384 KiB warns on crossing, 512 KiB and 2 MiB are inclusive UTF-8 limits with atomic rejection", async t => {
  const { store, initial, path } = await fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  const small = success(await store.saveState(initial, privatePatch(SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES - 1)));
  assert.equal(warnings.mock.callCount(), 0);
  const soft = success(await store.saveState(small, privatePatch(SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES)));
  assert.equal(warnings.mock.callCount(), 1);
  const full = success(await store.saveState(soft, privatePatch(MAX_SWARM_RUNTIME_PRIVATE_BYTES)));
  assert.equal(warnings.mock.callCount(), 1);
  const before = await readFile(path);
  assert.deepEqual(await store.saveState(full, privatePatch(MAX_SWARM_RUNTIME_PRIVATE_BYTES + 1)),
    { ok: false, code: "POOL_BUDGET_EXCEEDED" });
  assert.equal(store.getState("local", "root"), full);
  assert.deepEqual(await readFile(path), before);
  const ticket = {
    dispatchId: "d", runId: full.board.runId, taskId: "t", rootCommanderId: "root", parentAgentId: "root",
    roleId: "backend", targetProvider: "codex", workspaceId: "界", isReuse: false, depth: 1, generation: 1,
    status: "reserved", createdAtMs: 1, updatedAtMs: 1, expiresAtMs: 100,
  } as const;
  const room = MAX_SWARM_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify({ ...JSON.parse(before.toString()), reservations: [ticket] }));
  const large = { ...ticket, workspaceId: ticket.workspaceId + "界".repeat(Math.floor(room / 3)) + "a".repeat(room % 3) };
  const limit = success(await store.saveState(full, { reservations: [large] }));
  const snapshot = await readFile(path);
  assert.equal(snapshot.length, MAX_SWARM_SNAPSHOT_BYTES);
  assert.deepEqual(await store.saveState(limit, { reservations: [{ ...large, workspaceId: large.workspaceId + "x" }] }),
    { ok: false, code: "SNAPSHOT_TOO_LARGE" });
  assert.equal(store.getState("local", "root"), limit);
  assert.deepEqual(await readFile(path), snapshot);
});

function otherProcess(directory: string, dispose = true) {
  const script = `
    const { SwarmStore } = await import(process.argv[1]);
    const store = new SwarmStore({ directory: process.argv[2] });
    const root = await store.ensureLoaded("local", "root", { readOnly: true });
    const index = await store.readClaimRoots("local");
    const reconciled = await store.markReconciled("local", "root");
    let invoked = false;
    const changed = await store.mutateRoot("local", "root", () => { invoked = true; return null; });
    const created = await store.getOrCreateRun("local", "other", "config");
    if (process.argv[3] === "true") await store.dispose();
    console.log(JSON.stringify([root.board.runId, index.complete, reconciled.code, changed.code, created.code, invoked]));
  `;
  return JSON.parse(execFileSync(process.execPath, [
    "--input-type=module", "-e", script, new URL("../swarm-store.ts", import.meta.url).href, directory, String(dispose),
  ], { encoding: "utf8", timeout: 15_000 }));
}

test("the directory lease blocks a second daemon but permits readback, releases on last dispose and recovers a dead owner", async t => {
  const { store, directory, path, scope } = await fixture(t);
  const peer = new SwarmStore({ directory: directory + "/." });
  t.after(() => peer.dispose());
  success(await peer.markReconciled("local", "root"));
  await store.dispose();
  const bytes = await readFile(path);
  assert.deepEqual(otherProcess(directory), [scope.runId, false, "WRITER_CONFLICT", "WRITER_CONFLICT", "WRITER_CONFLICT", false]);
  assert.deepEqual(await readFile(path), bytes);
  await peer.dispose();
  assert.deepEqual(otherProcess(directory, false), [scope.runId, true, null, null, null, true]);
  const restarted = new SwarmStore({ directory });
  t.after(() => restarted.dispose());
  assert.equal((await restarted.readClaimRoots("local")).complete, true);
  success(await restarted.markReconciled("local", "root"));
  assert.deepEqual(await readFile(path), bytes);
});

async function writerLockPath(directory: string) {
  const fence = directory + ".claims-v1";
  const ledger = (await readdir(fence)).find(name => name.startsWith("v1-"))!;
  return join(fence, ledger, "writer.lock");
}

test("a crashed empty writer lock recovers, blocks a live contender and releases on dispose", async t => {
  const { store, directory, scope } = await fixture(t);
  const lock = await writerLockPath(directory);
  await store.dispose();
  for (const leftover of ["directory", "file"]) {
    if (leftover === "directory") await mkdir(lock);
    else await writeFile(lock, "", { flag: "wx" });
    const restarted = new SwarmStore({ directory });
    try {
      success(await restarted.markReconciled("local", "root"));
      assert.deepEqual(otherProcess(directory), [
        scope.runId, false, "WRITER_CONFLICT", "WRITER_CONFLICT", "WRITER_CONFLICT", false,
      ]);
      success(await restarted.getOrCreateRun("local", leftover, "config"));
    } finally {
      await restarted.dispose();
    }
    await assert.rejects(readdir(lock), { code: "ENOENT" });
  }
});

test("atomic publication cannot replace a writer that acquired the lock during staging", async t => {
  const { store, directory, scope } = await fixture(t);
  const lock = await writerLockPath(directory);
  await store.dispose();
  const contender = new SwarmStore({ directory });
  t.after(() => contender.dispose());
  const publish = syncFs.renameSync;
  let staged: string[] = [];
  let winner: string[] = [];
  const race = t.mock.method(syncFs, "renameSync", (from: string, to: string) => {
    staged = syncFs.readdirSync(from);
    assert.equal(syncFs.existsSync(lock), false);
    assert.deepEqual(otherProcess(directory, false), [scope.runId, true, null, null, null, true]);
    winner = syncFs.readdirSync(lock);
    publish(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await contender.markReconciled("local", "root"), { ok: false, code: "WRITER_CONFLICT" });
  } finally {
    race.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(staged.length, 1);
  assert.ok(staged[0].includes("-" + process.pid + "-"));
  assert.equal(winner.length, 1);
  assert.deepEqual(await readdir(lock), winner);
  assert.deepEqual(await readdir(dirname(lock)), ["writer.lock"]);
  success(await contender.markReconciled("local", "root"));
});

test("loss of ownership before rename preserves the previous snapshot and another owner's marker", async t => {
  const { store, initial, directory, path } = await fixture(t);
  const lock = await writerLockPath(directory);
  const bytes = await readFile(path);
  const result = await store.saveState(initial, {
    postingBudgets,
    async shouldCommit(phase) {
      if (phase === "beforeRename") {
        await rename(lock, lock + ".old");
        await mkdir(lock);
        await mkdir(join(lock, "replacement"));
      }
      return true;
    },
  });
  assert.deepEqual(result, { ok: false, code: "WRITER_CONFLICT" });
  assert.equal(store.getState("local", "root"), initial);
  assert.equal((await store.readClaimRoots("local")).complete, false);
  assert.deepEqual(await store.markReconciled("local", "root"), result);
  assert.deepEqual(await readFile(path), bytes);
  await store.dispose();
  assert.deepEqual(await readdir(lock), ["replacement"]);
});
