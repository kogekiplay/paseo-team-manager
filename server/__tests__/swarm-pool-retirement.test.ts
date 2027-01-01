import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { claimSwarmPoolTask } from "../../shared/swarm-assignment.ts";
import { claimSwarmFiles, createSwarmBoard } from "../../shared/swarm-board.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { initialSwarmDeliveryState, swarmDeliveryKey } from "../../shared/swarm-runtime-state.ts";
import { enqueueSwarmTasks } from "../../shared/swarm-task-pool.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SwarmRuntimeService } from "../swarm-runtime.ts";
import { SwarmRootSnapshotSchema } from "../swarm-snapshot-compat.ts";
import { fileName, SwarmPersistedRootStateSchema, type SwarmPersistedRootState } from "../swarm-store.ts";
import { stageSwarmWorkerDispatch, type SwarmWorkerDispatchState } from "../swarm-worker-dispatch.ts";
import { workspaceClaimIds } from "../workspace-claim-coordinator.ts";
import { commanderSnapshot } from "./test-helpers.ts";

const scope = { serverId: "local", rootCommanderId: "old", runId: "run", generation: 1 };
const created = 1_800_000_000_000;
const nowMs = created + 1000;
const task = { roleId: "backend", title: "Implement", goal: "Update the API", writePaths: ["api.ts"] };

function poolSnapshot(count: number, collaborative = false) {
  const initial = createSwarmBoard({ ...scope, nowMs: created, poolProtocol: 1 });
  assert.ok(initial.ok);
  const spec = { ...task, isolation: "worktree" as const, claimScopes: ["src"] };
  const queued = enqueueSwarmTasks(initial.board, {
    actor: { ...scope, agentId: "old", roleId: "commander", bound: true }, operationId: "add", nowMs: created,
    tasks: collaborative
      ? [{ ...spec, taskId: "joint", claimMode: "collaborative", maxParticipants: count, settlement: "all" }]
      : Array.from({ length: count }, (_, i) => ({ ...spec, taskId: "task-" + i })),
  });
  assert.ok(queued.ok);
  let board = queued.board;
  let state: SwarmWorkerDispatchState = {
    workerPool: { ...scope, desiredByRole: { backend: count }, poolVersion: 0, workers: [], leases: [] },
    workerDispatchJobs: [],
  };
  for (let i = 0; i < count; i++) {
    state = stageSwarmWorkerDispatch({
      board, state, expectedPoolVersion: state.workerPool.poolVersion, workerEpoch: 1,
      provider: "codex", model: "main", presetId: "preset", nowMs: created,
      callerWorkspaceId: "base", targetWorkspaceId: "tree-" + i, branchName: "branch-" + i,
      lease: {
        ...scope, workerId: "worker-" + i, roleId: "backend", parentAgentId: "old", agentId: null,
        leaseId: "lease-" + i, status: "active", createdAtMs: created, expiresAtMs: nowMs + 1000,
      },
    }).state;
    const worker = { ...state.workerPool.workers[i], state: "idle" as const, workerVersion: 3, idleSinceMs: created };
    const actor = { ...scope, agentId: worker.agentId!, roleId: worker.roleId, bound: true };
    const taken = claimSwarmPoolTask(board, { actor, operationId: "take-" + i, nowMs: created },
      { worker, workerEpoch: 1, verifiedWorktree: true });
    assert.ok(taken.ok && taken.claim);
    const { taskId, taskAttempt, workspaceId, claimId } = taken.claim;
    const claimed = claimSwarmFiles(taken.board, {
      actor, operationId: "file-" + i, taskId, attempt: taskAttempt, nowMs: created, paths: ["src/api.ts"],
      expectedVersion: taken.board.tasks.find(item => item.taskId === taskId)!.version,
    }, { workspaceId, claimId });
    assert.ok(claimed.ok);
    board = claimed.board;
  }
  const claims = board.claims!;
  return SwarmPersistedRootStateSchema.parse({
    version: 1, serverId: "local", rootCommanderId: "old", runGeneration: 1, configGeneration: "config",
    updatedAtMs: created, board, reservations: [],
    workerPool: {
      ...state.workerPool,
      leases: state.workerPool.leases.map(lease => ({ ...lease, status: "released" })),
      workers: state.workerPool.workers.map((worker, i) => ({
        ...worker, state: "assigned", workerVersion: 4,
        assignment: { taskId: claims[i].taskId, attempt: claims[i].taskAttempt },
      })),
    },
    workerDispatchJobs: state.workerDispatchJobs.map(job => ({
      ...job, phase: "queued", workerVersion: 3, createNonce: randomUUID(), openedWithSwarmTools: true,
      configDigest: "a".repeat(64), checkoutDigest: "b".repeat(64),
    })),
    executionLeases: claims.map(({ claimId, workerId, workerEpoch, taskId, taskAttempt, slotId, slotAttempt,
      workspaceId, writePaths, claimScopes }) => ({
      claimId, workerId, workerEpoch, taskId, taskAttempt, slotId, slotAttempt, workspaceId, writePaths, claimScopes,
      checkoutIdentity: workspaceId, resources: [], grantedAtMs: created, expiresAtMs: nowMs + 1000, status: "active",
    })),
    assignmentOutbox: claims.map(({ claimId, workerId, workerEpoch }) => ({
      claimId, workerId, workerEpoch, messageId: "message-" + claimId, status: "pending", retryCount: 1, nextRetryAtMs: nowMs,
    })),
  });
}

async function fixture(t: TestContext, snapshot: SwarmPersistedRootState, existing: string[] = []) {
  const temp = await mkdtemp(join(tmpdir(), "pool-retirement-"));
  const directory = join(temp, "snapshots");
  const path = join(directory, fileName("local", "old"));
  const current = commanderSnapshot("current", join(temp, "main"), "main");
  const old = commanderSnapshot("old", join(temp, "base"), "base");
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "main" })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { durationHours: null, nowMs }),
  };
  const runtime = new SwarmRuntimeService({
    directory, homeDir: temp, now: () => nowMs, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({
      tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true,
    }),
    catalogCache: { ensureFreshDetailed: async () => ({
      fresh: true, version: "catalog:1", providers: [{
        provider: "codex", label: "Codex", enabled: true, status: "ready", defaultModeId: null, modes: [],
        models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }], controls: [],
      }],
    }) },
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const workspaces = new Set(["main", ...existing]);
  for (const id of workspaces) await mkdir(join(temp, id));
  await mkdir(directory);
  await writeFile(path, JSON.stringify(SwarmPersistedRootStateSchema.parse(snapshot)));
  const live = new Set<string>();
  const paseo = {
    agents: {
      list: async () => ({
        entries: (live.has(old.id) ? [current, old] : [current]).map(agent => ({ agent })),
        pageInfo: { nextCursor: null },
      }),
      ref: (id: string) => ({
        address: { serverId: "local", agentId: id },
        refresh: async () => {
          if (id === current.id) return { agent: current };
          if (id === old.id && live.has(id)) return { agent: old };
          return { agent: { id, status: "idle", archivedAt: live.has(id) ? null : new Date(created).toISOString() } };
        },
      }),
    },
    workspaces: { ref: (id: string) => ({
      refresh: async () => workspaces.has(id) ? { id, workspaceDirectory: join(temp, id) } : null,
    }) },
  } as unknown as HostPaseoApi;
  const plan = () => runtime.planDispatch(paseo, current, {
    operationId: "plan", autoDispatch: false, tasks: [{ ...task, taskId: "new" }],
  });
  const planPool = (taskId = "new") => runtime.planSwarm(paseo, current, {
    operationId: "pool-plan-" + taskId, pool: [], tasks: [{ ...task, taskId }],
  });
  const removeWorkspace = async (id: string) => {
    workspaces.delete(id);
    await rm(join(temp, id), { recursive: true });
  };
  const read = async () => {
    const raw = JSON.parse(await readFile(path, "utf8"));
    assert.ok(SwarmRootSnapshotSchema.safeParse(raw).success);
    return SwarmPersistedRootStateSchema.parse(raw);
  };
  return { plan, planPool, read, live, path, store: runtime["store"], runtime, paseo, old, removeWorkspace };
}

test("the first plan after archiving a hot Root retires its deleted worktree despite its cached live view", async t => {
  const before = poolSnapshot(1);
  const { planPool, read, live, runtime, paseo, old, removeWorkspace } = await fixture(t, before, ["base", "tree-0"]);
  live.add(old.id);
  live.add(before.board.claims![0].agentId);
  assert.ok(await runtime.getWorkspaceBoardSnapshot(paseo, old.id));
  assert.ok((await planPool()).ok);
  assert.deepEqual(workspaceClaimIds(await read()), ["tree-0"]);

  live.clear();
  await runtime.onAgentEnded(paseo, old, true);
  await removeWorkspace("tree-0");
  const result = await planPool("next");
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(runtime.getRootRunSnapshot("local", "current")?.board.tasks.map(item => item.taskId), ["new", "next"]);
  const after = await read();
  assert.deepEqual(workspaceClaimIds(after), []);
  assert.equal(after.board.status, "completed");
  assert.equal(after.workerPool!.workers[0].state, "retired");
  assert.equal(after.board.tasks[0].blocker, "WORKSPACE_RETIRED");
});

test("a new live view during archive verification still fences retirement of a hot claim", async t => {
  const { planPool, read, live, runtime, store, paseo, old, removeWorkspace } =
    await fixture(t, poolSnapshot(1), ["base", "tree-0"]);
  live.add(old.id);
  assert.ok(await runtime.getWorkspaceBoardSnapshot(paseo, old.id));
  assert.ok((await planPool()).ok);
  const before = await read();
  live.clear();
  await removeWorkspace("tree-0");
  const retire = store.retireWorkspaceClaims.bind(store);
  let restored = false;
  t.mock.method(store, "retireWorkspaceClaims", async (...args: Parameters<typeof retire>) => {
    live.add(old.id);
    restored = !!await runtime.getWorkspaceBoardSnapshot(paseo, old.id);
    return retire(...args);
  });
  assert.partialDeepStrictEqual(await planPool("next"), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.equal(restored, true);
  assert.deepEqual(await read(), before);
});

test("a hot claim for a deleted worktree stays fenced while its Commander is live", async t => {
  const before = poolSnapshot(1);
  const { planPool, read, live, old, removeWorkspace } = await fixture(t, before, ["tree-0"]);
  live.add(old.id);
  assert.ok((await planPool()).ok);
  await removeWorkspace("tree-0");
  assert.partialDeepStrictEqual(await planPool("next"), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  assert.deepEqual(await read(), before);
  live.clear();
  const result = await planPool("next");
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(workspaceClaimIds(await read()), []);
});

test("a new Commander can claim after all seven archived pool worktrees disappear", async t => {
  const before = poolSnapshot(7);
  // Also recover a stale capacity lease that survived the queued transition.
  before.workerPool!.leases[0].status = "active";
  const { plan, read } = await fixture(t, before);
  const result = await plan();
  assert.ok(result.ok, JSON.stringify(result));
  const after = await read();
  assert.deepEqual(workspaceClaimIds(after), []);
  assert.equal(after.board.status, "completed");
  assert.equal(after.board.revision, before.board.revision + 7);
  assert.deepEqual(after.board.claims, []);
  assert.deepEqual(after.board.fileClaims, []);
  assert.ok(after.workerPool!.poolVersion >= before.workerPool!.poolVersion + 7);
  for (const [i, claim] of before.board.claims!.entries()) {
    const item = after.board.tasks.find(row => row.taskId === claim.taskId)!;
    assert.partialDeepStrictEqual(item, {
      status: "failed", dropped: true, blocker: "WORKSPACE_RETIRED", waitingOn: [], needsContractReview: false,
      updatedAtMs: nowMs, version: before.board.tasks[i].version + 1,
    });
    assert.partialDeepStrictEqual(item.participations?.[0], {
      claimId: claim.claimId, workspaceId: claim.workspaceId, status: "revoked", summary: "WORKSPACE_RETIRED",
      updatedAtMs: nowMs, version: claim.version + 1,
    });
    const worker = after.workerPool!.workers[i];
    assert.partialDeepStrictEqual(worker, { state: "retired", assignment: null, workerVersion: 7 });
    assert.equal(after.workerPool!.leases[i].status, "released");
    assert.partialDeepStrictEqual(after.workerDispatchJobs![i], {
      phase: "failed", errorCode: "CANCELLED", phaseUpdatedAtMs: nowMs, workerVersion: worker.workerVersion,
    });
    assert.equal(after.executionLeases![i].status, "revoked");
    assert.partialDeepStrictEqual(after.assignmentOutbox![i], { status: "suppressed", nextRetryAtMs: null });
  }
});

test("an online collaborator in a surviving checkout does not fence the missing seat", async t => {
  const before = poolSnapshot(2, true);
  const { planPool, read, live } = await fixture(t, before, ["tree-1"]);
  live.add(before.board.claims![1].agentId);
  const result = await planPool();
  assert.ok(result.ok && "poolVersion" in result, JSON.stringify(result));
  const after = await read();
  assert.deepEqual(workspaceClaimIds(after), ["tree-1"]);
  assert.equal(after.board.status, "active");
  assert.deepEqual(after.board.claims, before.board.claims!.slice(1));
  assert.deepEqual(after.board.fileClaims, before.board.fileClaims!.slice(1));
  const [joint] = after.board.tasks;
  assert.equal(joint.status, before.board.tasks[0].status);
  assert.equal(joint.version, before.board.tasks[0].version + 1);
  assert.deepEqual(joint.slots!.map(slot => slot.claimId), [null, before.board.claims![1].claimId]);
  assert.deepEqual(joint.participations?.map(p => [p.claimId, p.status]), [[before.board.claims![0].claimId, "revoked"]]);
  assert.equal(after.workerPool!.workers[0].state, "retired");
  assert.deepEqual(after.workerPool!.workers[1], before.workerPool!.workers[1]);
  assert.deepEqual(after.workerPool!.leases[1], before.workerPool!.leases[1]);
  assert.deepEqual(after.workerDispatchJobs![1], before.workerDispatchJobs![1]);
  assert.deepEqual(after.executionLeases![1], before.executionLeases![1]);
  assert.deepEqual(after.assignmentOutbox![1], before.assignmentOutbox![1]);
});

test("the last missing claim retires without closing an online idle worker in another checkout", async t => {
  const before = poolSnapshot(1);
  const pool = before.workerPool!;
  pool.desiredByRole.backend = 2;
  pool.workers.push({
    ...pool.workers[0], workerId: "idle-worker", agentId: "idle-agent", workspaceId: "tree-1",
    state: "idle", assignment: null, idleSinceMs: created,
  });
  const { planPool, read, live } = await fixture(t, before, ["tree-1"]);
  live.add("idle-agent");
  const result = await planPool();
  assert.ok(result.ok && "poolVersion" in result, JSON.stringify(result));
  const after = await read();
  assert.deepEqual(workspaceClaimIds(after), []);
  assert.deepEqual(after.board.claims, []);
  assert.equal(after.board.status, "active");
  assert.equal(after.workerPool!.workers[0].state, "retired");
  assert.deepEqual(after.workerPool!.workers[1], pool.workers[1]);
  assert.deepEqual(after.workerPool!.desiredByRole, pool.desiredByRole);
});

test("a closed delivery with a send in flight delays completion but releases the last missing claim", async t => {
  const before = poolSnapshot(1);
  before.deliveryState = {
    [swarmDeliveryKey(scope)]: {
      ...initialSwarmDeliveryState(0), pausedReason: "closed", inFlightMessageId: "pending-wake",
      inFlightThroughSeq: 1, inFlightPayloadHash: "a".repeat(64),
    },
  };
  const { planPool, read } = await fixture(t, before);
  const result = await planPool();
  assert.ok(result.ok && "poolVersion" in result, JSON.stringify(result));
  const after = await read();
  assert.deepEqual(workspaceClaimIds(after), []);
  assert.deepEqual(after.board.claims, []);
  assert.equal(after.board.status, "active");
  assert.equal(after.workerPool!.workers[0].state, "retired");
  assert.deepEqual(after.deliveryState, before.deliveryState);
});

test("losing the last collaborative seat drops the task and preserves both revocations", async t => {
  const before = poolSnapshot(2, true);
  const { plan, read } = await fixture(t, before);
  const result = await plan();
  assert.ok(result.ok, JSON.stringify(result));
  const after = await read();
  const [joint] = after.board.tasks;
  assert.equal(after.board.status, "completed");
  assert.deepEqual(workspaceClaimIds(after), []);
  assert.partialDeepStrictEqual(joint, {
    status: "failed", dropped: true, blocker: "WORKSPACE_RETIRED", version: before.board.tasks[0].version + 2,
  });
  assert.deepEqual(joint.slots!.map(slot => slot.claimId), [null, null]);
  assert.deepEqual(joint.participations?.map(p => [p.claimId, p.status]),
    before.board.claims!.map(claim => [claim.claimId, "revoked"]));
});

test("an unarchived Commander, assigned worker or idle tenant of the same workspace fences retirement", async t => {
  const before = poolSnapshot(1);
  const pool = before.workerPool!;
  pool.workers.push({
    ...pool.workers[0], workerId: "idle-worker", agentId: "idle-agent", state: "idle", assignment: null, idleSinceMs: created,
  });
  const { plan, read, live } = await fixture(t, before);
  for (const id of ["old", before.board.claims![0].agentId, "idle-agent"]) {
    live.add(id);
    assert.partialDeepStrictEqual(await plan(), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
    assert.deepEqual(await read(), before);
    live.delete(id);
  }
  assert.ok((await plan()).ok);
  assert.partialDeepStrictEqual((await read()).workerPool!.workers[1], { state: "retired", workerVersion: 6 });
});

for (const field of ["workerPool", "workerDispatchJobs"] as const) {
  test("a concurrent change to " + field + " invalidates the archive proof", async t => {
    const before = poolSnapshot(1);
    const { plan, read, store, path } = await fixture(t, before);
    const changed = structuredClone(before);
    if (field === "workerPool") changed.workerPool!.poolVersion++;
    else changed.workerDispatchJobs![0].phaseUpdatedAtMs++;
    const retire = store.retireWorkspaceClaims.bind(store);
    const publication = t.mock.method(store, "retireWorkspaceClaims", async (...args: Parameters<typeof retire>) => {
      await writeFile(path, JSON.stringify(changed));
      return retire(...args);
    });
    assert.partialDeepStrictEqual(await plan(), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
    assert.equal(publication.mock.callCount(), 1);
    assert.deepEqual(await read(), changed);
  });
}

for (const phase of ["provisioning", "creating"] as const) {
  test("a " + phase + " pool job fences retirement before any publication", async t => {
    const before = poolSnapshot(1);
    before.workerPool!.leases[0].status = "active";
    const job = before.workerDispatchJobs![0];
    job.phase = phase;
    job.openedWithSwarmTools = false;
    if (phase === "provisioning") {
      job.targetWorkspaceId = null;
      job.createNonce = null;
    }
    const { plan, read } = await fixture(t, before);
    assert.partialDeepStrictEqual(await plan(), { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
    assert.deepEqual(await read(), before);
  });
}
