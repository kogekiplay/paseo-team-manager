import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import syncFs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimSwarmPoolTask, sendBackSwarmPoolTask, settleSwarmTask, updateSwarmClaim } from "../../shared/swarm-assignment.ts";
import {
  MAX_SWARM_RECENT_POOL_RECEIPTS, MAX_SWARM_SNAPSHOT_BYTES, postSwarmMessage, SWARM_SNAPSHOT_PRESSURE_BYTES, SWARM_SNAPSHOT_RETENTION_MS,
} from "../../shared/swarm-board.ts";
import { deriveSwarmEvents, type SwarmEventDraft } from "../../shared/swarm-events.ts";
import { prepareSwarmJournalCommit } from "../swarm-journal.ts";
import { computeSwarmPoolPolicyGeneration } from "../../shared/swarm-mode.ts";
import {
  MAX_SWARM_RUNTIME_PRIVATE_BYTES, SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES, type AssignmentOutboxRecord,
  type ExecutionLease,
} from "../../shared/swarm-runtime-state.ts";
import { enqueueSwarmTasks } from "../../shared/swarm-task-pool.ts";
import type { PoolWorker, SwarmWorkerPool } from "../../shared/swarm-worker-pool.ts";
import { swarmPrivateFields } from "../swarm-snapshot-compat.ts";
import {
  fileName, hasPendingSwarmRuntimeWork, SwarmPersistedRootStateSchema, SwarmStore, type SwarmPersistedRootState,
  type SwarmRootPatch, type SwarmStoreResult,
} from "../swarm-store.ts";
import {
  stageSwarmWorkerDispatch, type SwarmWorkerDispatchJob, type SwarmWorkerDispatchState,
} from "../swarm-worker-dispatch.ts";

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

function pendingWorkers({ initial, pool }: Awaited<ReturnType<typeof fixture>>, count = 1) {
  const board = { ...initial.board, poolProtocol: 1 as const };
  let state: SwarmWorkerDispatchState = {
    workerPool: { ...pool, desiredByRole: { backend: count }, workers: [], leases: [] }, workerDispatchJobs: [],
  };
  for (let i = 0; i < count; i++) {
    state = stageSwarmWorkerDispatch({
      board, state, expectedPoolVersion: state.workerPool.poolVersion, workerEpoch: 1,
      provider: "codex", model: "model", presetId: "preset", callerWorkspaceId: "main", nowMs: 10,
      lease: { ...pool.leases[0], workerId: "worker-" + i, agentId: null, leaseId: "lease-" + i, expiresAtMs: 600_010 },
    }).state;
  }
  return {
    board, workerPool: state.workerPool,
    workerDispatchJobs: state.workerDispatchJobs.map((job, i): SwarmWorkerDispatchJob => ({
      ...job, phase: "awaiting_authorization", phaseUpdatedAtMs: 10 + i * 2, errorCode: "MODE_CEILING_UNVERIFIED",
    })),
  };
}

test("deep compaction on disk ages a manual review by settlement time", async t => {
  const f = await fixture(t);
  const root = { ...f.scope, agentId: "root", roleId: "commander", bound: true };
  const actor = { ...root, agentId: "member", roleId: "backend" };
  const context = { worker: f.worker, workerEpoch: 1, verifiedWorktree: true };
  const task = { roleId: "backend", title: "review", isolation: "worktree" as const, goal: "验".repeat(4000) };
  const added = enqueueSwarmTasks({ ...f.initial.board, poolProtocol: 1 }, {
    actor: root, operationId: "enqueue", nowMs: 10, tasks: [
      { ...task, taskId: "B", claimMode: "collaborative", maxParticipants: 2, settlement: "review", quorum: 1 },
      { ...task, taskId: "A" },
    ],
  });
  assert.ok(added.ok);
  let board = added.board;
  for (const [taskId, nowMs] of [["B", 11], ["A", 13]] as const) {
    const taken = claimSwarmPoolTask(board, { actor, nowMs, taskId, taskVersion: 1, operationId: "take-" + taskId }, context);
    assert.ok(taken.ok && taken.claim);
    const submitted = updateSwarmClaim(taken.board, { actor, operationId: "done-" + taskId, nowMs: nowMs + 1,
      claimId: taken.claim.claimId, claimVersion: 1, status: "done", evidence: "verified" }, context);
    assert.ok(submitted.ok);
    board = submitted.board;
  }
  const manual = board.tasks[0];
  const settled = settleSwarmTask(board, { actor: root, operationId: "settle", nowMs: 15,
    taskId: "B", taskVersion: manual.version, settledClaimIds: [manual.participations![0].claimId], settlementSummary: "approved" });
  assert.ok(settled.ok);
  // Add pending tasks until only part of a single goal is needed to reach the deep threshold.
  let saved = success(await f.store.saveState(f.initial, { board: settled.board, workerPool: f.pool }));
  let room = SWARM_SNAPSHOT_PRESSURE_BYTES - (await stat(f.path)).size;
  while (room > 0) {
    const count = Math.min(32, Math.max(1, Math.floor(room / 13_500)));
    const goal = "验".repeat(Math.min(4000, Math.ceil(room / 3)));
    const pending = enqueueSwarmTasks(saved.board, { actor: root, nowMs: 16, operationId: "fill-" + saved.board.revision,
      tasks: Array.from({ length: count }, (_, i) => ({ ...task, goal, taskId: "pending-" + (saved.board.tasks.length + i) })) });
    assert.ok(pending.ok);
    saved = success(await f.store.saveState(saved, { board: pending.board }));
    if (saved.board.tasks.slice(0, 2).some(row => row.goal !== task.goal)) break;
    room = SWARM_SNAPSHOT_PRESSURE_BYTES - (await stat(f.path)).size;
  }
  const disk = SwarmPersistedRootStateSchema.parse(JSON.parse(await readFile(f.path, "utf8")));
  const [recent, oldest] = disk.board.tasks;
  assert.match(oldest.goal, /已精简/);
  assert.equal(recent.goal, task.goal);
  assert.ok(sendBackSwarmPoolTask(disk.board, { actor: root, operationId: "return", nowMs: 17,
    taskId: "B", taskVersion: recent.version, attempt: 1, feedback: "check again" }).ok);
});

test("128 simulated residents drain 512 tasks and 256 messages without per-task integration", async t => {
  const f = await fixture(t);
  const seats = 128;
  const staged = pendingWorkers(f, seats);
  const { reconciled, corrupted, ...initial } = f.initial;
  let state: SwarmPersistedRootState = initial;
  const actor = { ...f.scope, agentId: "root", roleId: "commander", bound: true };
  let nowMs = 1000;
  function commit(patch: Partial<SwarmPersistedRootState>, explicitEvents: SwarmEventDraft[] = []) {
    const result = prepareSwarmJournalCommit(state, { ...state, ...patch, updatedAtMs: ++nowMs },
      { atMs: nowMs, explicitEvents }, deriveSwarmEvents);
    assert.ok(result.ok, "revision " + state.board.revision + ": " + (!result.ok && result.code));
    state = result.state;
  }
  const pool = staged.workerPool;
  commit({ ...staged, workerDispatchJobs: staged.workerDispatchJobs.map(job => ({ ...job, phase: "staged", errorCode: null })) });
  const jobs = staged.workerDispatchJobs.map(job => ({
    ...job, createNonce: randomUUID(), configDigest: "a".repeat(64), checkoutDigest: "b".repeat(64), errorCode: null,
  }));
  commit({
    workerPool: { ...pool, poolVersion: 2 * seats, workers: pool.workers.map(row =>
      ({ ...row, state: "opening", workerVersion: 2 })) },
    workerDispatchJobs: jobs.map(job => ({ ...job, phase: "creating", workerVersion: 2 })),
  });
  commit({
    workerPool: { ...pool, poolVersion: 3 * seats, leases: pool.leases.map(row => ({ ...row, status: "released" })),
      workers: pool.workers.map(row => ({ ...row, state: "idle", workerVersion: 3, idleSinceMs: 10 })) },
    workerDispatchJobs: jobs.map(job => ({ ...job, phase: "queued", workerVersion: 3, openedWithSwarmTools: true })),
  });
  // Roughly 2.5 KiB per goal, 1 KiB per report, four pool writes per task.
  for (let wave = 0; wave < 4; wave++) {
    for (let batch = 0; batch < 4; batch++) {
      const queued = enqueueSwarmTasks(state.board, { actor, operationId: randomUUID(), nowMs,
        tasks: Array.from({ length: 32 }, (_, index) => ({
          taskId: "task-" + (state.board.tasks.length + index), roleId: "backend", title: "核对任务并完成验证",
          goal: "检查并记录结果".repeat(119),
        })),
      });
      assert.ok(queued.ok, JSON.stringify(!queued.ok && queued));
      commit({ board: queued.board });
    }
    for (const worker of state.workerPool!.workers) {
      const member = { ...actor, agentId: worker.agentId!, roleId: worker.roleId };
      const taken = claimSwarmPoolTask(state.board, { actor: member, nowMs, operationId: randomUUID() }, { worker, workerEpoch: 1 });
      assert.ok(taken.ok && taken.claim, JSON.stringify(!taken.ok && taken));
      const { taskId, taskAttempt: attempt } = taken.claim;
      const workerPool = state.workerPool!;
      commit({ board: taken.board, workerPool: { ...workerPool, workers: workerPool.workers.map(row =>
        row !== worker ? row : { ...row, state: "assigned", workerVersion: row.workerVersion + 1,
          idleSinceMs: null, assignment: { taskId, attempt } }) } }, [
        { kind: "claimed", taskId, attempt, ownerAgentId: member.agentId },
        { kind: "peer_wake", targetAgentId: member.agentId, taskId, attempt, wakeReason: "dependency", deliveryStatus: "queued" },
      ]);
    }
    if (!wave) {
      assert.equal(state.journal!.evictedThroughSeq, 0);
      assert.ok(state.journal!.events.length < 512);
      t.diagnostic("startup events " + state.journal!.events.length);
    }
    for (let index = 0; index < 64; index++) {
      const post = postSwarmMessage(state.board, { actor, operationId: randomUUID(), nowMs, kind: "finding",
        summary: "任务进展", body: "进度".repeat(36), taskId: state.board.tasks[index].taskId });
      assert.ok(post.ok, JSON.stringify(!post.ok && post));
      commit({ board: post.board });
    }
    for (const worker of state.workerPool!.workers) {
      const member = { ...actor, agentId: worker.agentId!, roleId: worker.roleId };
      for (const status of ["in_progress", "in_progress", "done"] as const) {
        const claim = state.board.claims!.find(row => row.workerId === worker.workerId)!;
        const result = updateSwarmClaim(state.board, {
          actor: member, claimId: claim.claimId, claimVersion: claim.version, nowMs, operationId: randomUUID(),
          status, ...(status === "done" ? { evidence: "检查完成并验证".repeat(51) } : { progressNote: "正在核对" }),
        }, { worker, workerEpoch: 1 });
        assert.ok(result.ok, JSON.stringify(!result.ok && result));
        const workerPool = state.workerPool!;
        commit({ board: result.board, workerPool: { ...workerPool, workers: workerPool.workers.map(row =>
          row.workerId !== worker.workerId ? row : { ...row, workerVersion: row.workerVersion + 1, updatedAtMs: nowMs,
            ...(status === "done" ? { state: "idle", idleSinceMs: nowMs, assignment: null } : { state: "working" }) }) } });
      }
    }
    const json = JSON.stringify(state);
    t.diagnostic("tasks " + state.board.tasks.length + ", snapshot bytes " + Buffer.byteLength(json));
    assert.ok(Buffer.byteLength(json) <= MAX_SWARM_SNAPSHOT_BYTES);
    state = SwarmPersistedRootStateSchema.parse(JSON.parse(json));
  }
  assert.equal(state.board.tasks.length, 512);
  assert.equal(state.board.messages.length, 256);
  assert.ok(state.board.tasks.every(task => task.status === "done"));
  assert.ok(state.board.tasks[0].goal.includes("已精简"));
  assert.equal(Object.keys(state.board.poolOperationDigests!).length, MAX_SWARM_RECENT_POOL_RECEIPTS + 16);
  const { board, workerPool, workerDispatchJobs } = state;
  success(await f.store.saveState(f.initial, { board, workerPool, workerDispatchJobs }));
  success(await f.store.markDraining(f.scope.serverId, f.scope.rootCommanderId));
  success(await f.store.completeRun(f.scope.serverId, f.scope.rootCommanderId));
  const disk = SwarmPersistedRootStateSchema.parse(JSON.parse(await readFile(f.path, "utf8")));
  assert.equal(disk.board.status, "completed");
  assert.equal(disk.board.tasks.length, 512);
});

for (const status of ["done", "failed"] as const) {
  test("a near-full Root can commit a maximum-size " + status + " report with its original retry fingerprint", async t => {
    const { initial, scope, worker, pool, path, store } = await fixture(t);
    const commander = { ...scope, agentId: "root", roleId: "commander", bound: true };
    const actor = { ...commander, agentId: worker.agentId!, roleId: worker.roleId };
    const context = { worker, workerEpoch: 1 };
    const goal = "需要保留的目标".repeat(100);
    const queued = enqueueSwarmTasks(initial.board, { actor: commander, operationId: "plan", nowMs: 11,
      tasks: [{ taskId: "finish", roleId: actor.roleId, title: "Finish", goal }] });
    assert.ok(queued.ok);
    const taken = claimSwarmPoolTask(queued.board, { actor, operationId: "claim", nowMs: 12 }, context);
    assert.ok(taken.ok && taken.claim);
    const active = success(await store.saveState(initial, { board: taken.board, workerPool: pool }));
    const disk = JSON.parse(await readFile(path, "utf8"));
    const room = MAX_SWARM_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify({ ...disk,
      journal: { ...disk.journal, events: [], evictedThroughSeq: disk.journal.seq } }));
    const full = success(await store.saveState(active, { configGeneration: active.configGeneration + "x".repeat(room - 2048) }));
    const input = { actor, operationId: "finish", nowMs: 13, claimId: taken.claim.claimId, claimVersion: 1, status,
      evidence: "证".repeat(1500), progressNote: "完".repeat(1500), ...(status === "failed" && { blocker: "阻".repeat(1500) }) };
    const finished = updateSwarmClaim(full.board, input, context);
    assert.ok(finished.ok);
    success(await store.saveState(full, { board: finished.board }));
    const json = await readFile(path, "utf8");
    assert.ok(Buffer.byteLength(json) <= MAX_SWARM_SNAPSHOT_BYTES);
    const { board } = SwarmPersistedRootStateSchema.parse(JSON.parse(json));
    assert.equal(board.tasks[0].status, status);
    assert.equal(board.claims?.length, 0);
    if (status === "failed") assert.equal(board.tasks[0].goal, goal);
    assert.match(board.tasks[0].evidence ?? board.tasks[0].blocker!, /已精简/);
    const replay = updateSwarmClaim(board, input, context);
    assert.ok(replay.ok && replay.replayed);
  });
}

for (const status of ["active", "draining"] as const) {
  test("completion from " + status + " settles uncreated authorization requests and leases in one commit", async t => {
    const f = await fixture(t);
    const pending = pendingWorkers(f, 2);
    const saved = success(await f.store.saveState(f.initial, { ...pending, board: { ...pending.board, updatedAtMs: 11 } }));
    const before = status === "draining" ? success(await f.store.markDraining("local", "root")) : saved;
    assert.equal(before.board.status, status);
    assert.ok(hasPendingSwarmRuntimeWork(before));
    assert.equal(success(await f.store.getOrCreateRun("local", "root", "other")), before);
    assert.equal(await f.store.pruneExpiredSnapshots(before.updatedAtMs + SWARM_SNAPSHOT_RETENTION_MS + 1), 0);
    assert.equal((await f.store.readClaimRoots("local")).roots.length, 1);
    const done = success(await f.store.completeRun("local", "root"));
    assert.equal(done.board.status, "completed");
    assert.equal(hasPendingSwarmRuntimeWork(done), false);
    assert.equal(done.workerPool?.poolVersion, pending.workerPool.poolVersion + 1);
    assert.deepEqual(done.workerPool?.leases.map(lease => lease.status), ["released", "released"]);
    for (const [i, job] of pending.workerDispatchJobs.entries()) {
      const worker = pending.workerPool.workers[i];
      assert.deepEqual(done.workerPool?.workers[i], {
        ...worker, state: "retired", workerVersion: worker.workerVersion + 2, updatedAtMs: 11,
      });
      assert.deepEqual(done.workerDispatchJobs?.[i], {
        ...job, phase: "failed", phaseUpdatedAtMs: i === 0 ? 11 : 12, workerVersion: worker.workerVersion + 2, errorCode: "CANCELLED",
      });
      assert.equal(done.workerPool?.workers[i].agentId, job.preallocatedAgentId);
      const events = done.journal!.events.filter(event => event.kind === "worker_changed" && event.workerId === job.workerId);
      assert.deepEqual(events.map(event => event.summary), ["provisioning", "retired"]);
      assert.ok(events.every(event => !Object.hasOwn(event, "ownerAgentId")));
    }
    assert.equal(before.workerDispatchJobs?.[0].phase, "awaiting_authorization");
    assert.equal(before.workerPool?.leases[0].status, "active");
    const disk = SwarmPersistedRootStateSchema.parse(JSON.parse(await readFile(f.path, "utf8")));
    assert.deepEqual(disk.workerPool, done.workerPool);
    assert.deepEqual(disk.workerDispatchJobs, done.workerDispatchJobs);
    assert.equal(success(await f.store.completeRun("local", "root")), done);
  });
}

test("explicit newRun can replace a pending authorization, with no intermediate write on a rejected commit", async t => {
  const f = await fixture(t);
  const before = success(await f.store.saveState(f.initial, pendingWorkers(f)));
  const bytes = await readFile(f.path);
  assert.deepEqual(await f.store.getOrCreateRun("local", "root", "next", {
    newRun: true, shouldCommit: phase => phase !== "beforeRename",
  }), { ok: false, code: "VERSION_CONFLICT" });
  assert.equal(f.store.getState("local", "root"), before);
  assert.deepEqual(await readFile(f.path), bytes);
  const next = success(await f.store.getOrCreateRun("local", "root", "next", { newRun: true }));
  assert.equal(next.runGeneration, before.runGeneration + 1);
  assert.notEqual(next.board.runId, before.board.runId);
  assert.equal(next.workerPool, undefined);
  assert.equal(next.workerDispatchJobs, undefined);
  assert.equal(hasPendingSwarmRuntimeWork(next), false);
});

const creation = {
  createNonce: "00000000-0000-4000-8000-000000000001", configDigest: "a".repeat(64), checkoutDigest: "b".repeat(64),
};

test("completion and newRun release an opening worker awaiting authorization only after creation is ruled out", async t => {
  for (const action of ["complete", "newRun"]) {
    const f = await fixture(t);
    const pending = pendingWorkers(f);
    const worker = { ...pending.workerPool.workers[0], state: "opening" as const, workerVersion: 2 };
    const job = { ...pending.workerDispatchJobs[0], workerVersion: 2 };
    const creating = success(await f.store.saveState(f.initial, {
      board: pending.board, workerPool: { ...pending.workerPool, workers: [worker] },
      workerDispatchJobs: [{ ...job, ...creation, phase: "creating" }],
    }));
    const finish = () => action === "complete" ? f.store.completeRun("local", "root")
      : f.store.getOrCreateRun("local", "root", "next", { newRun: true });
    assert.deepEqual(await finish(), { ok: false, code: "INVALID_TRANSITION" });
    const before = success(await f.store.saveState(creating, { workerDispatchJobs: [job] }));
    assert.ok(hasPendingSwarmRuntimeWork(before));
    const after = success(await finish());
    assert.equal(hasPendingSwarmRuntimeWork(after), false);
    if (action === "complete") {
      assert.equal(after.board.status, "completed");
      assert.deepEqual(after.workerPool?.workers[0], { ...worker, state: "retired", workerVersion: 4 });
      assert.equal(after.workerPool?.leases[0].status, "released");
      assert.deepEqual(after.workerDispatchJobs?.[0], { ...job, phase: "failed", errorCode: "CANCELLED", workerVersion: 4 });
    } else {
      assert.equal(after.runGeneration, before.runGeneration + 1);
      assert.equal(after.workerPool, undefined);
      assert.equal(after.workerDispatchJobs, undefined);
    }
  }
});

test("pending authorization cannot mask host effects, busy workers or outstanding alerts at a run boundary", async t => {
  const f = await fixture(t);
  const pending = pendingWorkers(f, 2);
  const [first, second] = pending.workerDispatchJobs;
  let current = f.initial;
  const blocked = { ok: false, code: "INVALID_TRANSITION" };
  const receipt = { operationId: "close", fingerprint: "0:2:0" };
  const jobs: SwarmWorkerDispatchJob[] = [
    { ...second, ...creation, phase: "creating" },
    { ...second, ...creation, phase: "outcome_unknown" },
    { ...second, phase: "outcome_unknown", targetWorkspaceId: null, branchName: "tree", configDigest: "a".repeat(64) },
    { ...second, ...creation },
    { ...second, ...creation, openedWithSwarmTools: true },
  ];
  const blockers: SwarmRootPatch[] = [
    ...jobs.map(job => ({ workerDispatchJobs: [first, job] })),
    { workerPool: { ...pending.workerPool, poolVersion: Number.MAX_SAFE_INTEGER } },
    { workerPool: { ...pending.workerPool, workers: [pending.workerPool.workers[0], {
      ...pending.workerPool.workers[1], workerVersion: Number.MAX_SAFE_INTEGER - 1,
    }] } },
    { workerPool: { ...pending.workerPool, workers: [pending.workerPool.workers[0], {
      ...pending.workerPool.workers[1], state: "assigned", assignment: { taskId: "busy", attempt: 1 },
    }] } },
    { parentAlertOverflows: [{ recipientId: "root", count: 1, updatedAtMs: 10 }] },
  ];
  for (const patch of blockers) {
    current = success(await f.store.saveState(current, { ...pending, ...patch }));
    const bytes = await readFile(f.path);
    assert.deepEqual(await f.store.completeRun("local", "root", receipt), blocked);
    assert.deepEqual(await f.store.getOrCreateRun("local", "root", "next", { newRun: true }), blocked);
    assert.equal(f.store.getState("local", "root"), current);
    assert.deepEqual(await readFile(f.path), bytes);
  }
});

test("the journal hides a staged ID through pre-creation failure but retains a created worker's ID", async t => {
  const f = await fixture(t);
  const pending = pendingWorkers(f, 2);
  const [first, second] = pending.workerDispatchJobs;
  const staged = success(await f.store.saveState(f.initial, {
    ...pending, workerDispatchJobs: [{ ...first, phase: "staged", errorCode: null }, { ...second, ...creation, phase: "creating" }],
  }));
  const failed = success(await f.store.saveState(staged, {
    workerPool: {
      ...pending.workerPool, poolVersion: pending.workerPool.poolVersion + 1,
      workers: pending.workerPool.workers.map(worker => ({ ...worker, state: "retired", workerVersion: 3 })),
      leases: pending.workerPool.leases.map(lease => ({ ...lease, status: "released" })),
    },
    workerDispatchJobs: [
      { ...first, phase: "failed", errorCode: "WORKSPACE_CREATE_UNAUTHORIZED", workerVersion: 3 },
      { ...second, ...creation, openedWithSwarmTools: true, phase: "failed", workerVersion: 3 },
    ],
  }));
  const events = failed.journal!.events.filter(event => event.kind === "worker_changed");
  assert.deepEqual(events.map(event => [event.workerId, event.summary, event.ownerAgentId]), [
    [first.workerId, "retired", undefined], [second.workerId, "retired", second.preallocatedAgentId],
  ]);
});

test("a config-only Root patch persists across restart and fences stale writers", async t => {
  const { directory, store, initial } = await fixture(t);
  const updated = success(await store.saveState(initial, { configGeneration: "approved" }));
  assert.equal(updated.configGeneration, "approved");
  assert.equal(updated.board.revision, initial.board.revision);
  assert.equal(success(await store.saveState(updated, { configGeneration: "approved" })), updated);
  assert.deepEqual(await store.saveState(initial, { configGeneration: "stale" }), { ok: false, code: "VERSION_CONFLICT" });
  assert.deepEqual(await store.saveState(updated, { configGeneration: "" }), { ok: false, code: "INVALID_SNAPSHOT" });
  await store.dispose();
  const cold = new SwarmStore({ directory });
  t.after(() => cold.dispose());
  assert.equal((await cold.ensureLoaded("local", "root"))?.configGeneration, "approved");
});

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

test("a cold dashboard read migrates the ledger, dead writer and generation floor across device renumbering", async t => {
  const { store, directory, scope } = await fixture(t);
  await store.dispose();
  assert.deepEqual(otherProcess(directory, false), [scope.runId, true, null, null, null, true]);
  const { dev, ino } = await stat(directory, { bigint: true });
  const fence = directory + ".claims-v1";
  const ledger = join(fence, "v1-" + dev + "-" + ino);
  const generation = join(ledger, fileName("local", "root") + ".generation");
  await writeFile(generation, "7");
  const [deadOwner] = await readdir(join(ledger, "writer.lock"));
  const priorDev = String(dev + 1n);
  const old = join(fence, "v1-" + priorDev + "-" + ino);
  await rename(ledger, old);
  const cold = new SwarmStore({ directory });
  t.after(() => cold.dispose());
  const state = await cold.ensureLoaded("local", "root", { readOnly: true });
  assert.ok(state && state.board.runId === scope.runId);
  assert.deepEqual(cold.getMigratedDeviceAliases(), { currentDev: String(dev), priorDevs: [priorDev] });
  await assert.rejects(stat(old), { code: "ENOENT" });
  assert.deepEqual(await readdir(join(ledger, "writer.lock")), [deadOwner]);
  assert.equal(await readFile(generation, "utf8"), "7");
  assert.equal((await cold.readClaimRoots("local")).complete, true);
  success(await cold.saveState(state, { postingBudgets }));
  const next = success(await cold.getOrCreateRun("local", "root", "config", { newRun: true }));
  assert.equal(next.runGeneration, 8);
  await cold.dispose();

  const reader = new SwarmStore({ directory });
  assert.equal((await reader.ensureLoaded("local", "root"))?.runGeneration, 8);
  assert.deepEqual(reader.getMigratedDeviceAliases()?.priorDevs, [priorDev]);
  await reader.dispose();
  const secondDev = String(dev + 2n);
  await rename(ledger, join(fence, "v1-" + secondDev + "-" + ino));
  const restarted = new SwarmStore({ directory });
  t.after(() => restarted.dispose());
  assert.equal((await restarted.readClaimRoots("local")).complete, true);
  const aliases = { currentDev: String(dev), priorDevs: [secondDev, priorDev] };
  assert.deepEqual(restarted.getMigratedDeviceAliases(), aliases);
  assert.deepEqual(JSON.parse(await readFile(join(ledger, "device-aliases.json"), "utf8")), aliases);
  assert.equal(success(await restarted.getOrCreateRun("local", "root", "config", { newRun: true })).runGeneration, 9);
});

test("concurrent cold readers retain the last 16 distinct devices including the previous alias file's currentDev", async t => {
  const { store, directory } = await fixture(t);
  await store.dispose();
  const { dev, ino } = await stat(directory, { bigint: true });
  const ledger = dirname(await writerLockPath(directory));
  const history = Array.from({ length: 18 }, (_, index) => String(dev + BigInt(index + 1)));
  await writeFile(join(ledger, "device-aliases.json"), JSON.stringify({
    currentDev: history[1], priorDevs: [history[0], String(dev), ...history.slice(2)],
  }));
  await rename(ledger, join(dirname(ledger), "v1-" + history[0] + "-" + ino));
  const readers = Array.from({ length: 4 }, () => new SwarmStore({ directory }));
  await Promise.all(readers.map(async reader => {
    t.after(() => reader.dispose());
    assert.ok(await reader.ensureLoaded("local", "root", { readOnly: true }));
    assert.deepEqual(reader.getMigratedDeviceAliases(), { currentDev: String(dev), priorDevs: history.slice(0, 16) });
  }));
  assert.deepEqual(await readdir(ledger), ["device-aliases.json"]);
});

test("missing, malformed and foreign device aliases do not grant checkout equivalence or block cold reads", async t => {
  const { store, directory } = await fixture(t);
  await store.dispose();
  const { dev } = await stat(directory, { bigint: true });
  const path = join(dirname(await writerLockPath(directory)), "device-aliases.json");
  for (const contents of [null, "{", JSON.stringify({ currentDev: String(dev + 1n), priorDevs: ["1"] }),
    JSON.stringify({ currentDev: String(dev), priorDevs: [1] })]) {
    if (contents) await writeFile(path, contents);
    const reader = new SwarmStore({ directory });
    assert.ok(await reader.ensureLoaded("local", "root", { readOnly: true }));
    assert.equal(reader.getMigratedDeviceAliases(), null);
    await reader.dispose();
  }
});

for (const scenario of ["different inode", "multiple ledgers"]) {
  test("device migration fails closed with " + scenario, async t => {
    const { store, directory } = await fixture(t);
    await store.dispose();
    const { dev, ino } = await stat(directory, { bigint: true });
    const fence = directory + ".claims-v1";
    const otherIno = scenario === "different inode" ? ino + 1n : ino;
    await rename(dirname(await writerLockPath(directory)), join(fence, "v1-" + (dev + 1n) + "-" + otherIno));
    if (scenario === "multiple ledgers") await mkdir(join(fence, "v1-" + (dev + 2n) + "-" + ino));
    const before = await readdir(fence);
    const cold = new SwarmStore({ directory });
    t.after(() => cold.dispose());
    await assert.rejects(cold.ensureLoaded("local", "root", { readOnly: true }), /CLAIM_INDEX_UNAVAILABLE/);
    assert.equal((await cold.readClaimRoots("local")).complete, false);
    assert.deepEqual(await cold.getOrCreateRun("local", "root", "config"), { ok: false, code: "WRITE_FAILED" });
    assert.equal(cold.getMigratedDeviceAliases(), null);
    assert.deepEqual(await readdir(fence), before);
  });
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
