import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getRosterCallDetailRpc, getSwarmBoardDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc,
  swarmUpdatesSubscription, WorkspaceSwarmBoardCountsSchema, WorkspaceSwarmBoardSummarySchema,
  WorkspaceSwarmMessageSummarySchema, WorkspaceSwarmTaskSummarySchema, WorkspaceTeamAgentSchema,
  type SwarmUpdatesEvent, type WorkspaceSwarmBoardSummary, type WorkspaceSwarmMessageSummary,
  type WorkspaceSwarmTaskSummary,
} from "../contracts.ts";
import {
  extractEmbeddedRosterOutput, ROSTER_TIMELINE_VERSION, RosterSnapshotSchema, RosterSwarmProgressSchema,
  RosterTimelineItemDataSchema, type RosterSwarmProgress,
} from "../roster-timeline.ts";

const agent = {
  agentId: "child", title: null, roleId: "backend", presetId: "team", parentAgentId: "root",
  provider: "codex", model: null, modeId: null, thinkingOptionId: null, status: "running",
  isCommander: false, background: false, updatedAt: "2026-12-27T00:00:00Z",
};
const workspace = {
  workspaceId: "ws", cwd: null, homeDir: "/home", effectiveEnabled: true, decisionSource: "global-default",
  excludedByDirectory: null, activePresetId: "team", activePreset: { id: "team", name: "Team" },
  resolvedMembers: [], agents: [agent],
};
const task: WorkspaceSwarmTaskSummary = {
  taskId: "task", parentTaskId: null, roleId: "backend", title: "Add tests", status: "in_progress",
  ownerAgentId: "child", ownerRoleId: "backend", dependsOn: [], isolation: "worktree",
  workspaceId: "ws", branchName: "feature/tests", allowLeadSpawn: true, waitingOn: null,
  integrationStatus: "none", updatedAtMs: 10, version: 0,
};
const message: WorkspaceSwarmMessageSummary = {
  messageId: "msg", kind: "finding", fromAgentId: "child", fromRoleId: "backend", toAgentId: null,
  toRoleId: null, taskId: "task", body: "Tests passed", createdAtMs: 10,
};
const board: WorkspaceSwarmBoardSummary = {
  runId: "run", generation: 0, status: "draining", revision: 2, maxDepth: 2,
  authoritativeCapacity: {
    totalCap: 2, totalRunning: 1, totalStandby: 0, totalReserved: 0, totalPendingWakeup: 0,
    totalAvailableSlots: 1, capacityKnown: true, overSubscribedBy: 0,
    byRole: { backend: { roleId: "backend", effectiveCap: 2, running: 1, reserved: 0, available: 1 } },
  },
  counts: { total: 1, pending: 0, claimed: 0, inProgress: 1, blocked: 0, done: 0, failed: 0, cancelled: 0 },
  tasks: [task], recentMessages: [message],
  watchdog: {
    evaluatedAtMs: 10, warnings: [], warningCount: 0, errorCount: 0, nextDeadlineMs: null,
    bottleneckReason: "draining", recommendedAction: "none",
  },
};
const roster = { enabled: true, presetId: "team", presetName: "Team", members: [], agents: [] };
const progress: RosterSwarmProgress = {
  runId: "run", revision: 2, status: "active", leadCount: 1, helperCount: 0, totalTasks: 1,
  pendingTasks: 0, activeTasks: 1, blockedTasks: 0, doneTasks: 0, failedTasks: 0, reservedCount: 0,
  warningCount: 0, errorCount: 0, bottleneckReason: null,
};

test("legacy workspace, preview and v1 roster payloads omit all new fields", () => {
  const state = getWorkspaceTeamStateRpc.output.parse(workspace);
  assert.equal(Object.hasOwn(state, "swarmBoard"), false);
  assert.deepEqual(state.agents, [{ ...agent, agentWorkspaceId: null, cwd: null, isExternalWorktree: false }]);
  assert.deepEqual(previewCommanderPromptRpc.input.parse({ roleId: "backend" }), { roleId: "backend" });
  assert.equal(ROSTER_TIMELINE_VERSION, 1);
  const item = RosterTimelineItemDataSchema.parse({
    callId: "call", toolName: "team_get_roster", status: "completed", phase: "complete", embeddedSnapshot: roster,
  });
  assert.ok(item.embeddedSnapshot);
  assert.equal(Object.hasOwn(item.embeddedSnapshot, "swarmProgress"), false);
});

test("workspace tree metadata and prompt preview share all four role kinds", () => {
  for (const swarmRoleKind of ["commander", "lead", "worker", "helper"]) {
    const input = { swarmRoleKind };
    assert.deepEqual(previewCommanderPromptRpc.input.parse(input), input);
    assert.equal(WorkspaceTeamAgentSchema.parse({ ...agent, ...input }).swarmRoleKind, swarmRoleKind);
  }
  const member = {
    ...agent, swarmRootCommanderId: "root", swarmDepth: 2, swarmRoleKind: "helper", swarmTaskId: "task",
    swarmRunId: "run", swarmPendingWakeup: true, swarmWaitingOn: "contract@2", swarmWorktreeBranch: null,
  };
  const state = getWorkspaceTeamStateRpc.output.parse({ ...workspace, agents: [member], swarmBoard: board });
  assert.partialDeepStrictEqual(state.agents[0], member);
  assert.deepEqual(state.swarmBoard, board);
  assert.equal(WorkspaceTeamAgentSchema.parse({ ...member, swarmWaitingOn: null }).swarmWaitingOn, null);
  assert.equal(WorkspaceTeamAgentSchema.safeParse({ ...member, swarmWaitingOn: "password=private" }).success, false);
  assert.equal(WorkspaceTeamAgentSchema.safeParse({ ...member, swarmPendingWakeup: 1 }).success, false);
  for (const swarmDepth of [null, 0, 1]) {
    assert.equal(WorkspaceTeamAgentSchema.parse({ ...agent, swarmDepth }).swarmDepth, swarmDepth);
  }
  for (const swarmDepth of [-1, 1.5, 3]) {
    assert.equal(WorkspaceTeamAgentSchema.safeParse({ ...agent, swarmDepth }).success, false);
  }
  assert.equal(WorkspaceTeamAgentSchema.safeParse({ ...agent, swarmRoleKind: "nested" }).success, false);
  assert.equal(previewCommanderPromptRpc.input.safeParse({ swarmRoleKind: "nested" }).success, false);
});

test("v1 embedded and recorded roster snapshots preserve nullable progress and reject private fields", () => {
  const snapshot = { ...roster, swarmProgress: progress };
  assert.deepEqual(extractEmbeddedRosterOutput({ structuredContent: snapshot }).snapshot?.swarmProgress, progress);
  const detail = getRosterCallDetailRpc.output.parse({
    found: true, source: "recorded", recordedAt: null, snapshot, error: null,
  });
  assert.deepEqual(detail.snapshot?.swarmProgress, progress);
  assert.equal(RosterSnapshotSchema.parse({ ...roster, swarmProgress: null }).swarmProgress, null);
  for (const extra of [
    { tasks: [] }, { messages: [] }, { prompt: "private" }, { runId: "token=private" },
    { bottleneckReason: "private" }, { revision: -1 }, { helperCount: 0.5 },
  ]) {
    assert.equal(RosterSwarmProgressSchema.safeParse({ ...progress, ...extra }).success, false);
  }
});

test("board summaries reject raw task, message and contract data and credential-like values", () => {
  for (const key of ["prompt", "goal", "decisions", "acceptance", "forbidden", "evidence", "apiKey"]) {
    assert.equal(WorkspaceSwarmTaskSummarySchema.safeParse({ ...task, [key]: "private" }).success, false);
  }
  for (const extra of [
    { contracts: [] }, { recentMessages: [{ ...message, summary: "private" }] },
    { tasks: [{ ...task, title: "password=private" }] }, { tasks: [{ ...task, waitingOn: "Bearer private" }] },
    { recentMessages: [{ ...message, body: "api_key: private" }] }, { runId: "token=private" },
  ]) {
    assert.equal(getSwarmBoardDetailRpc.output.safeParse({ found: true, board: { ...board, ...extra } }).success, false);
  }
  const role = board.authoritativeCapacity.byRole.backend;
  for (const byRole of [{ "token=example": role }, { backend: { ...role, roleId: "sk-example" } }]) {
    const authoritativeCapacity = { ...board.authoritativeCapacity, byRole };
    assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({ ...board, authoritativeCapacity }).success, false);
  }
});

test("panel text and recent messages accept exact limits and reject overflow", () => {
  const full = {
    ...board, tasks: [{ ...task, title: "测".repeat(160) }],
    recentMessages: Array.from({ length: 50 }, (_, i) => ({ ...message, messageId: String(i), body: "文".repeat(300) })),
  };
  assert.deepEqual(WorkspaceSwarmBoardSummarySchema.parse(full), full);
  assert.equal(WorkspaceSwarmTaskSummarySchema.safeParse({ ...task, title: "测".repeat(161) }).success, false);
  assert.equal(WorkspaceSwarmMessageSummarySchema.safeParse({ ...message, body: "文".repeat(301) }).success, false);
  assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({
    ...full, recentMessages: [...full.recentMessages, message],
  }).success, false);
});

test("board validates shared statuses, depth, capacity, watchdog, counters and versions", () => {
  for (const extra of [
    { maxDepth: 0 }, { status: "idle" }, { generation: -1 }, { revision: 1.5 },
    { authoritativeCapacity: { ...board.authoritativeCapacity, totalReserved: -1 } },
    { watchdog: { ...board.watchdog, warningCount: 1 } },
    { recentMessages: [{ ...message, kind: "chat" }] },
  ]) {
    assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({ ...board, ...extra }).success, false);
  }
  for (const extra of [{ status: "cancelled" }, { integrationStatus: "done" }, { waitingOn: [] }, { version: -1 }]) {
    assert.equal(WorkspaceSwarmTaskSummarySchema.safeParse({ ...task, ...extra }).success, false);
  }
  for (const key of Object.keys(board.counts)) {
    assert.equal(WorkspaceSwarmBoardCountsSchema.safeParse({ ...board.counts, [key]: -1 }).success, false);
  }
});

test("subscription and on-demand detail accept a workspace or an explicit Root and reject extra scope", () => {
  assert.equal(swarmUpdatesSubscription.name, "team.swarm_updates");
  assert.equal(getSwarmBoardDetailRpc.name, "team.swarm_board_detail");
  const input = { workspaceId: " ws ", rootCommanderId: " root " };
  for (const schema of [swarmUpdatesSubscription.input, getSwarmBoardDetailRpc.input]) {
    assert.deepEqual(schema.parse({ workspaceId: " ws " }), { workspaceId: "ws" });
    assert.deepEqual(schema.parse(input), { workspaceId: "ws", rootCommanderId: "root" });
    for (const extra of [{ workspaceId: " " }, { rootCommanderId: "" }, { runId: "run" }]) {
      assert.equal(schema.safeParse({ ...input, ...extra }).success, false);
    }
  }
  for (const output of [
    { found: false, board: null }, { found: true, board },
    { found: false, board: null, ok: false, error: "unavailable" }, { found: true, board, ok: true, error: null },
  ]) {
    assert.deepEqual(getSwarmBoardDetailRpc.output.parse(output), output);
  }
  assert.equal(getSwarmBoardDetailRpc.output.safeParse({ ok: true, board }).success, false);
});

test("workspace and detail preserve snapshot timestamps across changes at a fixed board revision", () => {
  for (const snapshot of [{ ...board, snapshotUpdatedAtMs: 0 }, { ...board, maxDepth: 1, snapshotUpdatedAtMs: 20 }]) {
    const state = getWorkspaceTeamStateRpc.output.parse({ ...workspace, swarmBoard: snapshot });
    assert.deepEqual(state.swarmBoard, snapshot);
    assert.deepEqual(getSwarmBoardDetailRpc.output.parse({ found: true, board: snapshot }).board, snapshot);
  }
  for (const snapshotUpdatedAtMs of [-1, 1.5, null]) {
    assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({ ...board, snapshotUpdatedAtMs }).success, false);
  }
});

test("updates carry only invalidation metadata and support resets without an active run", () => {
  const event: SwarmUpdatesEvent = {
    rootCommanderId: "root", runId: "run", generation: 0, revision: 2, status: "active", reason: "board",
    warningCount: 0, errorCount: 0, totalAvailableSlots: 1, totalReserved: 0, updatedAtMs: 10,
  };
  const schema = swarmUpdatesSubscription.event;
  for (const reason of ["board", "capacity", "watchdog", "lifecycle"]) {
    assert.deepEqual(schema.parse({ ...event, reason }), { ...event, reason });
  }
  const reset = { ...event, runId: null, status: null, reason: "reset" };
  assert.deepEqual(schema.parse(reset), reset);
  for (const extra of [
    { board }, { prompt: "private" }, { reason: "message" }, { rootCommanderId: "" },
    { revision: -1 }, { totalAvailableSlots: 0.5 }, { updatedAtMs: -1 },
  ]) {
    assert.equal(schema.safeParse({ ...event, ...extra }).success, false);
  }
});
