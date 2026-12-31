import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  MAX_SWARM_DASHBOARD_PROJECTION_BYTES, swarmChangesOutputSchema, SwarmDashboardProjectionV1Schema, SwarmPoolProjectionSchema,
  WorkspaceSwarmBoardSummarySchema, type WorkspaceSwarmBoardSummary,
} from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { claimSwarmPoolTask, updateSwarmClaim } from "../../shared/swarm-assignment.ts";
import { claimSwarmFiles, createSwarmBoard, type SwarmBoard, type SwarmBoardError } from "../../shared/swarm-board.ts";
import { deriveSwarmEvents } from "../../shared/swarm-events.ts";
import { enqueueSwarmTasks } from "../../shared/swarm-task-pool.ts";
import type { PoolWorker, SwarmWorkerPool } from "../../shared/swarm-worker-pool.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { buildSwarmDashboardProjection, projectSwarmBoardSnapshot } from "../swarm-dashboard.ts";
import { appendSwarmEvents, readSwarmJournal } from "../swarm-journal.ts";
import { SwarmRuntimeService } from "../swarm-runtime.ts";
import { stageSwarmWorkerDispatch, type SwarmWorkerDispatchJob } from "../swarm-worker-dispatch.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const root = { id: "root", workspaceId: "ws", status: "idle" };
const actor = { ...scope, agentId: root.id, roleId: "commander", bound: true };
const task = { title: "Review", goal: "Private objective", roleId: "backend" };

function success<T extends { ok: true }>(result: T | SwarmBoardError): T {
  if (!result.ok) assert.fail(result.code);
  return result;
}

function start() {
  return success(createSwarmBoard({ ...scope, nowMs: 1 })).board;
}

function worker(id: string): PoolWorker {
  return {
    ...scope, workerId: "w-" + id, agentId: id, roleId: task.roleId, parentAgentId: root.id, workerVersion: 1,
    workspaceId: root.workspaceId, provider: "codex", model: "main", state: "idle", assignment: null,
    createdAtMs: 1, updatedAtMs: 1, idleSinceMs: 1,
  };
}

function claim(board: SwarmBoard, worker: PoolWorker) {
  const context = { worker, workerEpoch: 1 };
  const member = { ...actor, agentId: worker.agentId!, roleId: worker.roleId };
  const result = success(claimSwarmPoolTask(board, { actor: member, operationId: worker.workerId, nowMs: 3 }, context));
  assert.ok(result.claim);
  return { board: result.board, claim: result.claim, member, context };
}

function summary(board: SwarmBoard): WorkspaceSwarmBoardSummary {
  return {
    runId: board.runId, generation: board.generation, revision: board.revision, status: board.status, maxDepth: 2,
    tasks: board.tasks.map(row => ({
      taskId: row.taskId, title: row.title, roleId: row.roleId, parentTaskId: null, ownerAgentId: row.ownerAgentId,
      ownerRoleId: row.ownerAgentId && row.roleId, status: row.status, isolation: row.isolation, workspaceId: row.workspaceId,
      dependsOn: row.dependsOn, allowLeadSpawn: false, branchName: null, waitingOn: null, integrationStatus: row.integrationStatus,
      updatedAtMs: row.updatedAtMs, version: row.version,
    })),
    fileClaims: board.fileClaims?.map(({ path, ownerAgentId, roleId, taskId, workspaceId, claimedAtMs }) =>
      ({ path, ownerAgentId, ownerRoleId: roleId, taskId, workspaceId, claimedAtMs, isolation: "inherit" })),
    counts: { total: board.tasks.length, pending: board.tasks.filter(row => row.status === "pending").length,
      claimed: board.claims?.length ?? 0, inProgress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 },
    authoritativeCapacity: { totalCap: 8, totalRunning: 0, totalReserved: 0, totalPendingWakeup: 0,
      totalStandby: 0, totalAvailableSlots: 8, capacityKnown: true, overSubscribedBy: 0, byRole: {} },
    recentMessages: [], watchdog: { evaluatedAtMs: 5, warnings: [], warningCount: 0, errorCount: 0,
      nextDeadlineMs: null, bottleneckReason: "none", recommendedAction: "none" },
  };
}

function project(board: SwarmBoard, workers: PoolWorker[], workerDispatchJobs?: SwarmWorkerDispatchJob[]) {
  const workerPool: SwarmWorkerPool = {
    ...scope, poolVersion: 7, desiredByRole: { backend: workers.length }, workers, leases: [],
  };
  const { dashboard } = buildSwarmDashboardProjection({
    localServerId: scope.serverId, rootCommanderId: root.id, agentsById: new Map([[root.id, root]]),
    routing: { board, workerPool, reservations: [], members: [{ ...actor, roleKind: "commander", parentAgentId: null, status: "idle" }] },
  });
  const base = { state: { board, workerPool, workerDispatchJobs }, summary: summary(board), dashboard };
  const result = projectSwarmBoardSnapshot(base, 1);
  assert.ok(result.dashboard);
  SwarmDashboardProjectionV1Schema.parse(result.dashboard);
  WorkspaceSwarmBoardSummarySchema.parse(result.summary);
  return { ...result, dashboard: result.dashboard, workerPool, base };
}

test("worker summaries hide reserved IDs until host creation and preserve workers without a job", () => {
  const board = { ...start(), poolProtocol: 1 as const };
  const { state, job } = stageSwarmWorkerDispatch({
    board, state: {
      workerPool: { ...scope, poolVersion: 0, desiredByRole: { backend: 1 }, workers: [], leases: [] },
      workerDispatchJobs: [],
    },
    expectedPoolVersion: 0, workerEpoch: 1, provider: "codex", model: "main", presetId: "preset",
    callerWorkspaceId: root.workspaceId, nowMs: 2,
    lease: { ...scope, leaseId: "lease", workerId: "seat", parentAgentId: root.id, roleId: "backend",
      agentId: null, status: "active", createdAtMs: 1, expiresAtMs: 100 },
  });
  const [pending] = state.workerPool.workers;
  const failed = { ...pending, state: "retired" as const, workerVersion: 3 };
  const refusal = { ...job, phase: "failed" as const, workerVersion: 3, errorCode: "WORKSPACE_CREATE_UNAUTHORIZED" };
  const created = {
    ...refusal, createNonce: "00000000-0000-4000-8000-000000000001", configDigest: "a".repeat(64), checkoutDigest: "b".repeat(64),
  };
  const cases: [PoolWorker, SwarmWorkerDispatchJob | undefined, string | null][] = [
    [pending, job, null],
    [pending, { ...job, phase: "provisioning", targetWorkspaceId: null, branchName: "tree", configDigest: "a".repeat(64) }, null],
    [pending, { ...job, phase: "awaiting_authorization", errorCode: "MODE_CEILING_UNVERIFIED" }, null],
    [pending, { ...job, phase: "awaiting_authorization", errorCode: "SETTINGS_CHANGED" }, null],
    [failed, refusal, null],
    [failed, { ...refusal, errorCode: "CANCELLED" }, null],
    [failed, created, job.preallocatedAgentId],
    [failed, { ...created, openedWithSwarmTools: true }, job.preallocatedAgentId],
    [pending, undefined, job.preallocatedAgentId],
  ];
  for (const [row, dispatch, agentId] of cases) {
    const { dashboard, summary, pool } = project(board, [row], dispatch && [dispatch]);
    const projected = dashboard.workerSummaries![0];
    assert.equal(projected.agentId, agentId, dispatch?.phase ?? "no job");
    assert.equal(projected.workerId, job.workerId);
    assert.equal(projected.state, row.state);
    if (dispatch?.phase === "awaiting_authorization") assert.equal(projected.pauseReason, dispatch.errorCode);
    assert.deepEqual(summary.workerSummaries, [projected]);
    assert.deepEqual(pool?.workerSummaries, [projected]);
    assert.equal(row.agentId, job.preallocatedAgentId);
  }
});

test("pool dashboard counts only live and current submitted seats and keeps collaboration independent of messages", () => {
  const initial = success(enqueueSwarmTasks(start(), { actor, operationId: "queue", nowMs: 2, tasks: [{
    ...task, taskId: "joint", priority: 9, claimMode: "collaborative", settlement: "quorum", quorum: 3, maxParticipants: 3,
  }] })).board;
  const a = worker("a"), b = worker("b"), c = worker("c");
  const first = claim(initial, c);
  const second = claim(first.board, b);
  const third = claim(second.board, a);
  const board = structuredClone(success(updateSwarmClaim(third.board, {
    actor: second.member, nowMs: 4, operationId: "submit", claimId: second.claim.claimId, claimVersion: 1,
    status: "done", evidence: "Tests passed /tmp/log\nstack: ok",
  }, second.context)).board);
  const submitted = board.tasks[0].participations![0];
  board.tasks[0].participations!.push(
    { ...submitted, claimId: "failed", status: "failed" }, { ...submitted, claimId: "revoked", status: "revoked" },
    { ...submitted, claimId: "old-seat", slotAttempt: 2 },
  );
  board.claims![0].progressNote = "systemPrompt: /tmp/path\nTypeError: ".padEnd(400, "字");
  board.claims![1].progressNote = "x".repeat(310) + " non\u202ece=example";
  const assigned = (row: PoolWorker): PoolWorker => ({ ...row, state: "assigned", updatedAtMs: 3, idleSinceMs: null,
    assignment: { taskId: "joint", attempt: 1 } });
  const { dashboard, summary: snapshot, pool } = project(board, [assigned(c), b, assigned(a)]);
  assert.deepEqual(SwarmPoolProjectionSchema.parse(pool), pool);
  assert.equal(dashboard.version, 1);
  assert.equal(dashboard.poolProjectionVersion, 1);
  assert.equal(dashboard.poolVersion, 7);
  assert.deepEqual(dashboard.desiredByRole, { backend: 3 });
  assert.deepEqual(snapshot.workerSummaries, dashboard.workerSummaries);
  assert.deepEqual(dashboard.workerSummaries?.[0], {
    workerId: "w-c", agentId: "c", roleId: "backend", provider: "codex", model: "main", workspaceId: "ws",
    state: "assigned", currentClaimId: first.claim.claimId, currentTaskId: "joint", completedCount: 0,
    lastActiveAtMs: 3, idleSinceMs: null, retireRequested: false,
  });
  const [joint] = snapshot.tasks;
  assert.partialDeepStrictEqual(joint, {
    priority: 9, claimMode: "collaborative", settlement: "quorum", quorum: 3, maxParticipants: 3,
    participantCount: 3, submittedCount: 1,
  });
  assert.equal("pendingReason" in joint, false);
  assert.equal(joint.participants?.length, 3);
  assert.equal(joint.participants?.[0].summary, board.claims![0].progressNote.slice(0, 300));
  assert.equal(joint.participants?.[1].summary, "[REDACTED]");
  assert.deepEqual(joint.participants?.[2], {
    agentId: "b", workerId: "w-b", workspaceId: "ws", claimId: second.claim.claimId, slotId: second.claim.slotId,
    roleId: "backend", status: "submitted", summary: "Tests passed /tmp/log\nstack: ok", updatedAtMs: 4,
  });
  assert.deepEqual(dashboard.coParticipationEdges, [
    { fromAgentId: "a", toAgentId: "b", taskId: "joint", claimIds: [third.claim.claimId, second.claim.claimId] },
    { fromAgentId: "a", toAgentId: "c", taskId: "joint", claimIds: [third.claim.claimId, first.claim.claimId] },
    { fromAgentId: "b", toAgentId: "c", taskId: "joint", claimIds: [second.claim.claimId, first.claim.claimId] },
  ]);
  assert.deepEqual(dashboard.graph.edges, []);
  assert.equal(dashboard.graph.retainedMessageCount, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /example|Private objective|workerEpoch|old-seat/);
});

test("pending reasons follow approval, dependency, resource, role and ready order, with scoped file claims", () => {
  const initial = success(enqueueSwarmTasks(start(), { actor, operationId: "queue", nowMs: 2, tasks: [
    { ...task, taskId: "busy", claimScopes: ["src"], resources: ["build"] },
    { ...task, taskId: "proposal", roleId: "qa", dependsOn: ["busy"] },
    { ...task, taskId: "dependency", dependsOn: ["busy"], resources: ["build"] },
    { ...task, taskId: "resource", roleId: "qa", writePaths: ["src/api.ts"] },
    { ...task, taskId: "capacity", roleId: "qa" },
    { ...task, taskId: "ready" },
  ] })).board;
  const busy = worker("busy");
  const taken = claim(initial, busy);
  const board = structuredClone(success(claimSwarmFiles(taken.board, { actor: taken.member, operationId: "files", nowMs: 4,
    taskId: "busy", attempt: 1, expectedVersion: taken.board.tasks[0].version, paths: ["src/api.ts"] }, busy)).board);
  board.tasks[1].approvalState = "proposed";
  const { summary: snapshot, dashboard } = project(board, [
    { ...busy, state: "assigned", assignment: { taskId: "busy", attempt: 1 }, idleSinceMs: null }, worker("idle"),
  ]);
  assert.deepEqual(snapshot.tasks.map(row => row.pendingReason),
    [undefined, "waiting_approval", "waiting_dependency", "waiting_resource", "waiting_role_capacity", "ready"]);
  assert.deepEqual(dashboard.queueSummary, {
    ready: 1, waitingApproval: 1, waitingDependency: 1, waitingResource: 1, waitingRoleCapacity: 1, pendingProposals: 1,
  });
  assert.deepEqual(snapshot.queueSummary, dashboard.queueSummary);
  assert.partialDeepStrictEqual(snapshot.fileClaims?.[0], { claimId: taken.claim.claimId, slotAttempt: 1, path: "src/api.ts" });
});

test("only negotiated changes include pool events, file claim identities and pending reasons outside the page", async t => {
  const initial = success(enqueueSwarmTasks(start(), { actor, operationId: "queue", nowMs: 2, tasks: [
    { ...task, taskId: "busy", priority: 9, claimScopes: ["src"] }, { ...task, taskId: "next" }, { ...task, taskId: "later" },
  ] })).board;
  const idle = worker("one");
  const before = project(initial, [idle]);
  assert.deepEqual(before.summary.tasks.map(row => row.pendingReason), ["ready", "ready", "ready"]);
  const taken = claim(initial, idle);
  const board = success(claimSwarmFiles(taken.board, { actor: taken.member, operationId: "files", nowMs: 4,
    taskId: "busy", attempt: 1, expectedVersion: taken.board.tasks[0].version, paths: ["src/api.ts"] }, idle)).board;
  const { workerPool, base } = project(board, [
    { ...idle, state: "assigned", assignment: { taskId: "busy", attempt: 1 }, idleSinceMs: null },
  ]);
  const current = { board, workerPool, reservations: [] };
  const events = deriveSwarmEvents({ board: initial, workerPool: before.workerPool, reservations: [] }, current, { atMs: 4 });
  const journal = appendSwarmEvents(readSwarmJournal(null), board.revision, 4, events);
  const warning = { id: "exit", kind: "agent_exited_unsubmitted", severity: "error", taskId: "busy",
    agentId: idle.agentId!, sinceMs: 4, elapsedMs: 1, detailCode: "agent_exited_unsubmitted" } as const;
  const { claimId, workerId, workerEpoch, slotId } = taken.claim;
  base.summary.watchdog.warnings.push({ ...warning, claimId, workerId, workerEpoch, slotId });
  base.summary.watchdog.errorCount = 1;
  const runtime = new SwarmRuntimeService({ homeDir: tmpdir(), getSettings: () => DEFAULT_TEAM_SETTINGS, isReady: () => true });
  t.after(() => runtime.dispose());
  t.mock.method(runtime, "getWorkspaceBoardSnapshot", async () => ({
    state: { ...current, ...scope, runGeneration: scope.generation, journal },
    summary: base.summary, dashboard: base.dashboard, titleDirectory: new Map(),
  }));
  const query = {
    workspaceId: root.workspaceId, rootCommanderId: root.id, runId: scope.runId, generation: scope.generation,
    dashboardVersion: 1, afterSeq: 0,
  } as const;
  const legacy = swarmChangesOutputSchema.parse(await runtime.changes({} as HostPaseoApi, query));
  assert.equal(legacy.nextAfterSeq, journal.seq);
  assert.deepEqual(legacy.tasks, base.summary.tasks.slice(0, 1));
  assert.deepEqual(legacy.fileClaims, base.summary.fileClaims);
  assert.deepEqual(legacy.watchdog?.warnings, [warning]);
  assert.equal(Object.hasOwn(legacy, "queueSummary"), false);
  assert.equal(Object.hasOwn(legacy.dashboard!, "workerSummaries"), false);
  assert.ok(legacy.events.some(event => event.kind === "file_claimed"));
  for (const event of legacy.events) {
    assert.ok(!["worker_changed", "participant_changed", "pool_changed"].includes(event.kind));
    for (const key of ["claimId", "workerId", "slotId"]) assert.equal(Object.hasOwn(event, key), false);
  }
  const page = swarmChangesOutputSchema.parse(await runtime.changes({} as HostPaseoApi, { ...query, poolProjectionVersion: 1 }));
  assert.deepEqual(page.watchdog?.warnings, base.summary.watchdog.warnings);
  assert.partialDeepStrictEqual(page.fileClaims?.[0], { claimId, slotAttempt: 1, path: "src/api.ts" });
  assert.equal(page.events.find(event => event.kind === "file_claimed")?.claimId, claimId);
  assert.partialDeepStrictEqual(page.events.find(event => event.kind === "claimed"), {
    claimId, workerId, slotId, ownerAgentId: idle.agentId, taskId: "busy", attempt: 1,
  });
  assert.ok(!page.events.some(event => event.kind === "worker_changed" || event.kind === "participant_changed"));
  assert.ok(page.events.every(event => !event.taskId || event.taskId === "busy"));
  assert.deepEqual(page.tasks.map(row => [row.taskId, row.pendingReason]), [
    ["busy", undefined], ["next", "waiting_role_capacity"], ["later", "waiting_role_capacity"],
  ]);
  assert.partialDeepStrictEqual(page.queueSummary, { ready: 0, waitingRoleCapacity: 2 });
  assert.deepEqual(page.queueSummary, page.dashboard?.queueSummary);
});

test("pool trimming accounts for UTF-8 bytes, preserving the Root, queue and valid worker rows", () => {
  const board = success(enqueueSwarmTasks(start(), { actor, operationId: "queue", nowMs: 2,
    tasks: [{ ...task, taskId: "one" }] })).board;
  const workers = Array.from({ length: 128 }, (_, index) => ({
    ...worker("文".repeat(240) + index), workspaceId: "文".repeat(240), model: "文".repeat(128),
  }));
  const { dashboard, pool } = project(board, workers);
  assert.ok(dashboard.truncated && dashboard.workerSummaries?.length);
  assert.ok(dashboard.workerSummaries.length < workers.length);
  assert.equal(dashboard.members[0].agentId, root.id);
  assert.equal(dashboard.queueSummary?.ready, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(dashboard)) <= MAX_SWARM_DASHBOARD_PROJECTION_BYTES);
  SwarmDashboardProjectionV1Schema.parse(dashboard);
  SwarmPoolProjectionSchema.parse(pool);
});

test("v0.21 boards keep v1 envelopes and summaries free of pool fields", () => {
  const board = start();
  const { summary: snapshot, dashboard, pool } = project(board, []);
  assert.equal(pool, undefined);
  assert.equal(dashboard.version, 1);
  assert.equal("poolProjectionVersion" in dashboard, false);
  assert.equal("workerSummaries" in dashboard, false);
  assert.deepEqual(snapshot, summary(board));
});
