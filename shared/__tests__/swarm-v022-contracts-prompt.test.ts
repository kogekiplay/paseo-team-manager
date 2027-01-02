import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import * as mini from "zod/v4-mini";
import {
  decideSwarmPoolRpc, getSwarmBoardDetailRpc, getSwarmChangesRpc, getSwarmPoolDetailRpc, mutateSwarmPoolRpc,
  SwarmBoardActionV018Schema, SwarmBoardActionV022Schema, swarmBoardExtensionFields, swarmBoardV022ExtensionFields,
  swarmBoardV022InputSchema, SwarmDashboardProjectionV1Schema, swarmPlanExtensionFields, swarmPlanTaskExtensionFields,
  swarmPlanTaskV022ExtensionFields, swarmPlanV022ExtensionFields, swarmPlanV022InputSchema, SwarmPoolProjectionSchema,
  SwarmResolutionV022Schema, SwarmTaskParticipantSummarySchema, SwarmWorkerPostTaskSchema,
  WorkspaceSwarmFileClaimSummarySchema, WorkspaceSwarmTaskSummarySchema, type SwarmPoolProjection,
  type SwarmTaskParticipantSummary, type WorkspaceSwarmBoardSummary, type WorkspaceSwarmTaskSummary,
} from "../contracts.ts";

const write = { operationId: "op", expectedVersion: 1 };
const task = { roleId: "backend", title: "Review", goal: "Check the API" };
const pool = [{ roleId: "backend", count: 7 }];

function rejectPatches(schema: z.ZodType, valid: object, patches: object[]) {
  assert.deepEqual(schema.parse(valid), valid);
  for (const patch of patches) {
    assert.equal(schema.safeParse({ ...valid, ...patch }).success, false, JSON.stringify(patch));
  }
}

for (const [name, schema] of Object.entries({
  team_swarm_plan: swarmPlanV022InputSchema, team_swarm_board: swarmBoardV022InputSchema,
})) {
  for (const target of ["draft-7", "draft-2020-12"] as const) {
    test(name + " stays strict, flat and below 4096 UTF-8 bytes in full and mini Zod " + target, () => {
      for (const io of ["input", "output"] as const) {
        const full = z.toJSONSchema(schema, { io, target });
        const host = mini.toJSONSchema(schema, { io, target });
        const roundTrip = z.toJSONSchema(z.fromJSONSchema(full), { io });
        for (const draft of [full, host, roundTrip]) {
          const json = JSON.stringify(draft);
          const bytes = Buffer.byteLength(json);
          assert.ok(bytes < 4096, io + " uses " + bytes + " bytes");
          assert.equal(draft.type, "object");
          assert.equal(draft.additionalProperties, false);
          assert.equal(draft.anyOf, undefined);
          assert.equal(draft.oneOf, undefined);
          assert.doesNotMatch(json, /\$ref|\$defs|\\[pP]\{|\\u[\da-fA-F]{4}/);
        }
      }
    });
  }
}

test("v0.22 extensions retain the old shapes and use the same fields as the assembled tools", () => {
  assert.deepEqual(SwarmBoardActionV022Schema.options, [
    ...SwarmBoardActionV018Schema.options, "claim_next", "post_tasks", "propose_tasks",
  ]);
  assert.equal(SwarmBoardActionV018Schema.safeParse("claim_next").success, false);
  assert.deepEqual(SwarmResolutionV022Schema.options, [
    "accept_contract", "unblock_task", "reassign_task", "drop_task", "set_integration_status", "settle_returned_worktree",
    "reprioritize", "cancel_task", "split_task", "settle_task", "approve_task", "reject_task", "rule_finding",
  ]);
  for (const [old, current, added] of [
    [swarmPlanExtensionFields, swarmPlanV022ExtensionFields, ["pool", "expectedVersion"]],
    [swarmPlanTaskExtensionFields, swarmPlanTaskV022ExtensionFields,
      ["candidate", "priority", "claimMode", "maxParticipants", "quorum", "settlement", "slots"]],
    [swarmBoardExtensionFields, swarmBoardV022ExtensionFields, ["claimId", "priority", "next", "tasks"]],
  ] as const) {
    assert.deepEqual(Object.keys(current), [...Object.keys(old), ...added]);
    for (const [key, field] of Object.entries(old)) assert.equal(Reflect.get(current, key), field);
  }
  const joint = {
    ...task, priority: 9, claimMode: "collaborative", settlement: "quorum", quorum: 1,
    maxParticipants: 2, slots: [{ roleId: "backend" }, { goal: "Check fixtures" }],
  };
  rejectPatches(swarmPlanV022InputSchema, { ...write, tasks: [joint], pool }, [
    { expectedVersion: -1 }, { pool: [...pool, { roleId: "BACKEND", count: 2 }] },
    { pool: [{ roleId: "backend", count: 129 }] }, { pool: Array(33).fill(pool[0]) },
    ...[{ priority: 10 }, { maxParticipants: 9 }, { quorum: 3 }, { slots: [{}] }, { writePaths: ["src"] },
      { slots: [{}, { agentId: "forged" }] }].map(patch => ({ tasks: [{ ...joint, ...patch }] })),
  ]);
  assert.ok(swarmPlanV022InputSchema.safeParse({ ...write, pool }).success);
  assert.ok(swarmPlanV022InputSchema.safeParse({ ...write, tasks: [task], pool: [] }).success);
});

test("candidate is a one-based integer on tasks, slots and fanout", () => {
  for (const candidate of [1, 2, 6, 0, -1, 7, 1.25, "2", null, true, NaN, Infinity]) {
    const valid = candidate === 1 || candidate === 2 || candidate === 6;
    for (const input of [
      { tasks: [{ ...task, candidate }] },
      { tasks: [{ ...task, claimMode: "collaborative", slots: [{}, { candidate }] }] },
      { fanout: { roleId: task.roleId, titlePrefix: "Test", goalTemplate: "{scope}", count: 1, targets: ["a"], candidate } },
    ]) {
      assert.equal(swarmPlanV022InputSchema.safeParse({ ...write, ...input }).success, valid, JSON.stringify(input));
    }
  }
});

test("worker posts retain strict path, dependency, role and sensitive-text checks", () => {
  const paths = Array.from({ length: 16 }, (_, i) => "src/module-" + i);
  rejectPatches(SwarmWorkerPostTaskSchema, { ...task, writePaths: paths, dependsOn: ["a"] }, [
    { roleId: "bad role" }, { roleId: "x".repeat(49) }, { title: " " }, { goal: "sk-example" },
    { goal: "https://Fixture User@example.test/a" }, { title: "x".repeat(1501) }, { goal: "x".repeat(4097) },
    { writePaths: [] }, { writePaths: [...paths, "src/last"] }, { writePaths: ["../outside"] },
    { writePaths: ["/home/private"] }, { writePaths: ["token=private"] }, { dependsOn: [] },
    { dependsOn: ["bad id"] }, { dependsOn: Array(17).fill("id") }, { allowLeadSpawn: true },
  ]);
  assert.deepEqual(SwarmWorkerPostTaskSchema.parse({ ...task, writePaths: ["./src/file"] }).writePaths, ["src/file"]);
  for (const action of ["post_tasks", "propose_tasks"]) {
    rejectPatches(swarmBoardV022InputSchema, {
      ...write, action, taskId: "origin", attempt: 1, claimId: "c".repeat(64), tasks: Array(4).fill(task),
    }, [
      { claimId: undefined }, { claimId: "" }, { claimId: "c".repeat(65) }, { claimId: "c c" }, { tasks: [] },
      { tasks: Array(5).fill(task) }, { tasks: [{ ...task, writePaths: ["../bad"] }] }, { workerId: "forged" },
      { expectedVersion: 0 }, { operationId: undefined }, { next: true },
    ]);
  }
});

test("board enforces action-specific CAS, continuation, task management and legacy guards", () => {
  const schema = swarmBoardV022InputSchema;
  rejectPatches(schema, { ...write, action: "claim_next" }, [
    { expectedVersion: undefined }, { expectedVersion: 0 }, { claimId: "c" }, { priority: 0 }, { tasks: [task] },
  ]);
  const target = { ...write, taskId: "work" };
  rejectPatches(schema, {
    ...target, action: "update", claimId: "c", attempt: 1, status: "done", evidence: "Tests passed", next: true,
  }, [{ claimId: undefined }, { status: "blocked" }, { evidence: undefined }, { next: 1 }]);
  const resolve = { ...target, action: "resolve" };
  rejectPatches(schema, { ...resolve, resolution: "reprioritize", priority: 0 }, [
    { priority: -1 }, { priority: 10 }, { priority: undefined }, { resolution: "cancel_task" },
  ]);
  rejectPatches(schema, { ...resolve, resolution: "split_task", tasks: [task, task] }, [{ tasks: [task] }, { tasks: undefined }]);
  for (const resolution of ["cancel_task", "approve_task", "reject_task", "drop_task"]) {
    assert.ok(schema.safeParse({ ...resolve, resolution }).success);
  }
  assert.ok(schema.safeParse({ ...resolve, resolution: "settle_task", evidence: "Reviewed" }).success);
  assert.ok(schema.safeParse({ ...write, action: "resolve", contractKey: "api", resolution: "accept_contract" }).success);
  rejectPatches(schema, { ...target, action: "claim_files", claimId: "c", paths: ["src/file"], attempt: 1 },
    [{ attempt: undefined }, { paths: [] }, { paths: ["../outside"] }]);
  rejectPatches(schema, { action: "events", afterSeq: 0 }, [{ beforeSeq: 1 }, { limit: 256 }, { action: "read" }]);
  rejectPatches(schema, { ...write, action: "post", messageKind: "mention", toTaskId: "t", body: "Review" },
    [{ toRoleId: "backend" }, { toTaskId: undefined }, { body: "password=hidden" }]);
});

const participant: SwarmTaskParticipantSummary = {
  claimId: "c", slotId: "slot-1", workerId: "worker", agentId: "agent", roleId: "backend", workspaceId: "ws",
  status: "in_progress", updatedAtMs: 5,
};
const worker = {
  workerId: "worker", agentId: "agent", roleId: "backend", provider: "codex", model: "model", workspaceId: "ws",
  state: "working", currentClaimId: "c", currentTaskId: "work", completedCount: 1,
  lastActiveAtMs: 5, idleSinceMs: null, retireRequested: false,
} as const;
const edge = { fromAgentId: "agent", toAgentId: "other", taskId: "work", claimIds: ["c", "c2"] };
const projection: SwarmPoolProjection = {
  poolProjectionVersion: 1, poolVersion: 2, desiredByRole: { backend: 7 }, workerSummaries: [worker],
  queueSummary: { ready: 1, waitingDependency: 0, waitingResource: 0, waitingRoleCapacity: 0, waitingApproval: 0, pendingProposals: 0 },
  coParticipationEdges: [edge],
};
const taskSummary: WorkspaceSwarmTaskSummary = {
  taskId: "work", parentTaskId: null, roleId: "backend", title: "Check", status: "in_progress", ownerAgentId: null,
  ownerRoleId: null, dependsOn: [], isolation: "inherit", workspaceId: null, branchName: null, allowLeadSpawn: false,
  waitingOn: null, integrationStatus: "none", updatedAtMs: 5, version: 1,
};
const board: WorkspaceSwarmBoardSummary = {
  runId: "run", generation: 1, revision: 3, status: "active", maxDepth: 2, tasks: [taskSummary], recentMessages: [],
  counts: { total: 1, pending: 0, claimed: 0, inProgress: 1, blocked: 0, done: 0, failed: 0, cancelled: 0 },
  authoritativeCapacity: { totalCap: 7, totalRunning: 1, totalReserved: 0, totalPendingWakeup: 0, totalStandby: 0,
    totalAvailableSlots: 6, capacityKnown: true, overSubscribedBy: 0, byRole: {} },
  watchdog: { evaluatedAtMs: 5, warnings: [], warningCount: 0, errorCount: 0, nextDeadlineMs: null,
    bottleneckReason: "none", recommendedAction: "none" },
};
const scope = { workspaceId: "ws", rootCommanderId: "root", runId: "run", generation: 1 };

test("pool negotiation preserves v1 packets and includes shared task, file and worker summaries in detail and deltas", () => {
  const dashboard = {
    version: 1, rootCommanderId: "root", runId: "run", generation: 1, revision: 3, members: [], otherAgents: [],
    messageRoutes: [], membersTotal: 0, otherAgentsTotal: 0, truncated: false, directoryComplete: true,
    graph: { edges: [], rootAnnouncementCount: 0, retainedMessageCount: 0, evictedThroughRevision: 0, edgesTruncated: false },
  };
  const legacy = { found: true, board, dashboard };
  assert.deepEqual(getSwarmBoardDetailRpc.output.parse(legacy), legacy);
  const version = { dashboardVersion: 1, poolProjectionVersion: 1 };
  rejectPatches(getSwarmBoardDetailRpc.input, { workspaceId: "ws", ...version }, [{ poolProjectionVersion: 2 }]);
  rejectPatches(getSwarmChangesRpc.input, { ...scope, ...version, afterSeq: 0, limit: 10 }, [{ poolProjectionVersion: 0 }]);
  const tasks = [{ ...taskSummary, priority: 9, claimMode: "collaborative", settlement: "quorum", quorum: 1,
    maxParticipants: 2, participantCount: 1, submittedCount: 0, pendingReason: "waiting_resource", participants: [participant] }];
  const fileClaims = [{ path: "src/file", taskId: "work", ownerAgentId: "agent", ownerRoleId: "backend",
    isolation: "inherit", workspaceId: "ws", claimedAtMs: 1, claimId: "c", slotAttempt: 2 }];
  const detail = { found: true, board: { ...board, ...projection, tasks, fileClaims }, dashboard: { ...dashboard, ...projection } };
  assert.deepEqual(getSwarmBoardDetailRpc.output.parse(detail), detail);
  const delta = { ok: true, runId: "run", generation: 1, revision: 3, eventSeq: 4, events: [], nextAfterSeq: 4,
    hasMore: false, needsResync: false, changedSections: ["tasks"], tasks, fileClaims, dashboard: detail.dashboard, ...projection };
  assert.deepEqual(getSwarmChangesRpc.output.parse(delta), delta);
  rejectPatches(WorkspaceSwarmTaskSummarySchema, tasks[0], [
    { participantCount: 9 }, { submittedCount: -1 }, { pendingReason: "private" }, { participants: [participant, participant] },
  ]);
  rejectPatches(WorkspaceSwarmFileClaimSummarySchema, fileClaims[0], [{ slotAttempt: 0 }, { claimId: "/private" }]);
  const largeEdges = Array.from({ length: 512 }, (_, i) => ({ ...edge, taskId: "文".repeat(240) + i }));
  rejectPatches(SwarmDashboardProjectionV1Schema, detail.dashboard, [{ coParticipationEdges: largeEdges }]);
  assert.equal(getSwarmBoardDetailRpc.output.safeParse({ found: true, board: { ...board, coParticipationEdges: largeEdges } }).success, false);
  assert.equal(getSwarmChangesRpc.output.safeParse({ ...delta, coParticipationEdges: largeEdges }).success, false);
});

test("public pool summaries reject private payloads, invalid limits and duplicate identities", () => {
  const note = { ...participant, summary: "Read /Users/private\nTypeError: check process.env" };
  assert.deepEqual(SwarmTaskParticipantSummarySchema.parse(note), note);
  rejectPatches(SwarmTaskParticipantSummarySchema, participant, [
    { summary: "x".repeat(301) }, { summary: "token=private" }, { summary: "https://user@example.test" },
    { workspaceId: "file:///private" }, { evidence: "raw" }, { workerEpoch: 1 }, { status: "invalid" },
  ]);
  rejectPatches(SwarmPoolProjectionSchema, projection, [
    { poolProjectionVersion: 2 }, { poolVersion: -1 }, { desiredByRole: { backend: 129 } },
    { desiredByRole: { "token=private": 1 } }, { workerSummaries: [worker, worker] },
    { workerSummaries: [{ ...worker, pauseReason: "password=private" }] }, { workerSummaries: [{ ...worker, leaseId: "secret" }] },
    { coParticipationEdges: [{ ...edge, toAgentId: edge.fromAgentId }] }, { coParticipationEdges: [{ ...edge, claimIds: ["c", "c"] }] },
    { queueSummary: { ...projection.queueSummary, pendingProposals: 33 } },
  ]);
});

test("pool mutations and decisions accept scoped user requests and reject mismatched action fields and identity claims", () => {
  assert.equal(mutateSwarmPoolRpc.name, "team.swarm_pool_mutate");
  assert.equal(decideSwarmPoolRpc.name, "team.swarm_pool_decide");
  const base = { ...scope, ...write };
  const target = { ...base, taskId: "work" };
  const { input, output } = mutateSwarmPoolRpc;
  rejectPatches(input, { ...base, action: "enqueue", tasks: [task], pool }, [
    { tasks: [] }, { tasks: [{ ...task, writePaths: ["../bad"] }] }, { actor: "root" }, { operationId: undefined },
  ]);
  rejectPatches(input, { ...base, action: "scale_pool", pool }, [{ pool: [] }, { pool: undefined }, { expectedVersion: -1 }]);
  rejectPatches(input, { ...target, action: "reprioritize", priority: 0 }, [{ priority: 10 }, { action: "cancel_task" }]);
  rejectPatches(input, { ...target, action: "split_task", tasks: [task, task] }, [{ tasks: [task] }]);
  assert.ok(input.safeParse({ ...target, action: "cancel_task" }).success);
  assert.ok(input.safeParse({ ...target, action: "settle_task", evidence: "Verified" }).success);
  rejectPatches(input, { ...target, action: "send_back", attempt: 1, claimId: "c", feedback: "Retry" },
    [{ attempt: 0 }, { feedback: undefined }, { feedback: "token=private" }]);
  rejectPatches(output, { ok: true, mode: "applied", revision: 4, poolVersion: 3, enqueued: 1, replayed: true },
    [{ mode: "private" }, { message: "token=hidden" }]);
  for (const decision of ["approve_task", "reject_task"]) {
    rejectPatches(decideSwarmPoolRpc.input, { ...target, decision }, [{ authorizationId: "auth" }, { taskId: undefined }]);
  }
  for (const decision of ["approve_authorization", "reject_authorization"]) {
    rejectPatches(decideSwarmPoolRpc.input, { ...base, decision, authorizationId: "auth" },
      [{ taskId: "task" }, { authorizationId: undefined }, { account: "forged" }]);
  }
  assert.ok(decideSwarmPoolRpc.output.safeParse({ ok: true, mode: "proposed" }).success);
  assert.ok(decideSwarmPoolRpc.output.safeParse({ ok: false, mode: "rejected", code: "UNAUTHORIZED" }).success);
});

test("on-demand pool detail exposes current and historical participant summaries without private claim fields", () => {
  const { name, input, output } = getSwarmPoolDetailRpc;
  assert.equal(name, "team.swarm_pool_detail");
  rejectPatches(input, { ...scope, taskId: "work", includeLateProposals: true }, [{ caller: "root" }, { taskId: undefined }]);
  const submitted = { ...participant, status: "submitted", summary: "Checks passed", slotAttempt: 1 };
  const late = { claimId: "older", authorAgentId: "agent", attempt: 1, status: "done", summary: "Reviewed", createdAtMs: 3, revision: 2 };
  rejectPatches(output, { ok: true, taskId: "work", claimMode: "collaborative", settlement: "quorum", quorum: 1,
    participants: [participant], participations: [submitted], lateProposals: [late] }, [
    { participations: [participant] }, { participations: [{ ...submitted, evidence: "raw" }] },
    { lateProposals: [{ ...late, summary: "nonce=private" }] }, { lateProposals: [{ ...late, blocker: "raw" }] },
  ]);
});
