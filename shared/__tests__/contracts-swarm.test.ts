import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  ClaimFilesInputSchema, ClaimFilesOutputSchema, createSwarmWaitingRefResolver, decideSwarmBriefRpc,
  getSwarmChangesRpc, getSwarmEventsRpc, SendBackInputSchema, SetBriefInputSchema,
  SWARM_AUTO_DISPATCH_REASON_CODES, swarmRuntimeStatusSubscription, WorkspaceTeamBadgeSchema,
  getWorkspaceBadgesSnapshotRpc, workspaceBadgesSubscription, getSwarmRuntimeStatusRpc, WorkspaceSwarmAgentTitleSchema,
  MAX_SWARM_DASHBOARD_GRAPH_EDGES, MAX_SWARM_DASHBOARD_MEMBERS, MAX_SWARM_DASHBOARD_MESSAGE_ROUTES,
  MAX_SWARM_DASHBOARD_OTHER_AGENTS, MAX_SWARM_DASHBOARD_PROJECTION_BYTES, MAX_SWARM_DASHBOARD_RECIPIENTS,
  MAX_SWARM_DASHBOARD_RETAINED_MESSAGES, SWARM_DASHBOARD_PROJECTION_VERSION,
  SwarmDashboardGraphEdgeSchema, SwarmDashboardGraphSchema, SwarmDashboardMemberSchema,
  SwarmDashboardMessageRouteSchema, SwarmDashboardOtherAgentSchema, SwarmDashboardProjectionV1Schema,
  SwarmDashboardProjectionVersionSchema, swarmDirectoryUpdatesEventSchema, swarmDirectoryUpdatesInputSchema,
  swarmDirectoryUpdatesSubscription, type SwarmDashboardGraph, type SwarmDashboardGraphEdge,
  type SwarmDashboardMember, type SwarmDashboardMessageRoute, type SwarmDashboardOtherAgent,
  type SwarmDashboardProjectionV1, type SwarmDirectoryUpdatesEvent, type SwarmDirectoryUpdatesInput,
  getRosterCallDetailRpc, getSwarmBoardDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc,
  swarmUpdatesSubscription, WorkspaceSwarmBoardCountsSchema, WorkspaceSwarmBoardSummarySchema,
  WorkspaceSwarmContractSummarySchema, WorkspaceSwarmFileClaimSummarySchema,
  WorkspaceSwarmMessageSummarySchema, WorkspaceSwarmTaskSummarySchema, WorkspaceTeamAgentSchema,
  type SwarmUpdatesEvent, type WorkspaceSwarmBoardSummary, type WorkspaceSwarmMessageSummary,
  type WorkspaceSwarmContractSummary, type WorkspaceSwarmFileClaimSummary,
  type WorkspaceSwarmTaskSummary,
} from "../contracts.ts";
import {
  extractEmbeddedRosterOutput, ROSTER_TIMELINE_VERSION, RosterSnapshotSchema, RosterSwarmProgressSchema,
  RosterTimelineItemDataSchema, type RosterSwarmProgress,
} from "../roster-timeline.ts";
import { swarmUtf8ByteLength } from "../swarm-plan.ts";

test("Swarm runtime status exposes only a bounded, timestamped fallback or rejection", () => {
  const { name, input, output } = getSwarmRuntimeStatusRpc;
  assert.equal(name, "team.swarm_runtime_status");
  assert.equal(swarmRuntimeStatusSubscription.name, "team.swarm_runtime_status_updates");
  assert.equal(swarmRuntimeStatusSubscription.input, input);
  assert.equal(swarmRuntimeStatusSubscription.event, output);
  assert.equal(new Set(SWARM_AUTO_DISPATCH_REASON_CODES).size, 12);
  assert.deepEqual(input.parse({}), {});
  assert.equal(input.safeParse({ serverId: "foreign" }).success, false);
  assert.deepEqual(output.parse({ autoDispatchStatus: null }), { autoDispatchStatus: null });
  const status = { outcome: "policy_rejected", reasonCode: "LAUNCH_POLICY_DRIFT", recordedAt: 8_640_000_000_000_000 };
  assert.deepEqual(output.parse({ autoDispatchStatus: status }), { autoDispatchStatus: status });
  for (const patch of [{ outcome: "manual" }, { detail: "private" }, { reasonCode: "unlisted arbitrary string" }, { reasonCode: "  " }, { reasonCode: "x".repeat(65) },
    { recordedAt: 0 }, { recordedAt: 1.1 }, { recordedAt: status.recordedAt + 1 }]) {
    assert.equal(output.safeParse({ autoDispatchStatus: { ...status, ...patch } }).success, false);
  }
});

test("workspace badges permit legacy rows and require strictly ascending Root IDs", () => {
  const badge = { workspaceId: "ws", running: 1, attention: 0, activeRuns: 1,
    drainingRuns: 0, blockedTasks: 0, warnings: 0, errors: 0 };
  assert.deepEqual(WorkspaceTeamBadgeSchema.parse(badge), badge);
  for (const ids of [[], ["a", "z"], ["A", "a", "z"]]) {
    assert.ok(WorkspaceTeamBadgeSchema.safeParse({ ...badge, swarmRootCommanderIds: ids }).success);
  }
  for (const ids of [["z", "a", "z"], ["a", "a"], ["z", "a"]]) {
    assert.equal(WorkspaceTeamBadgeSchema.safeParse({ ...badge, swarmRootCommanderIds: ids }).success, false);
  }
});

test("Swarm titles trim spaces but reject controls and line breaks even at the ends", () => {
  const parse = (title: string) => WorkspaceSwarmAgentTitleSchema.safeParse({ agentId: "a", title });
  assert.equal(parse("  Task  ").data?.title, "Task");
  assert.equal(parse("x".repeat(160)).success, true);
  for (const title of ["", "  ", "x".repeat(161), "x\n", "\rtext", "bad\u0000", "\ttext", "a\u001fb", "x\u007f",
    "abc\u061c", "\u200eabc", "x\u2028y", "x\u2029y", "abc\u202e", "\u2068abc\u2069", "apiKey=private"]) {
    assert.equal(parse(title).success, false, JSON.stringify(title));
  }
});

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

test("waiting links prioritize exact authorized IDs and keys before versions, deduplicate and redact external text", () => {
  const resolve = createSwarmWaitingRefResolver([{ taskId: "api@1" }, { taskId: "self" }], [
    { contractKey: "api", version: 1 }, { contractKey: "api", version: 2 }, { contractKey: "api@2", version: 1 },
    { contractKey: "other", version: 3 },
  ]);
  const waitingRefs = resolve(["api@1", "api@2", "other@3", "self", "missing", "api@1", "password=private"], "self");
  assert.deepEqual(waitingRefs, [
    { kind: "task", taskId: "api@1" }, { kind: "contract", contractKey: "api@2", version: null },
    { kind: "contract", contractKey: "other", version: 3 }, { kind: "external", label: "self" },
    { kind: "external", label: "missing" }, { kind: "external", label: "[REDACTED]" },
  ]);
  const summary = { ...task, waitingRefs, attempt: 2, claimCount: 1, ownerWorkspaceId: "tree", ownerNavigable: true,
    needsContractReview: true, blockerSummary: "waiting", reviewSummary: {
      returnedBy: "prior", reviewedBy: "root", attempt: 1, feedback: "verify", returnedAtMs: 4,
    } };
  assert.deepEqual(WorkspaceSwarmTaskSummarySchema.parse(summary), summary);
  for (const extra of [{ claimCount: 65 }, { blockerSummary: "token=secret" }, { attempt: 0 },
    { waitingRefs: Array(513).fill(waitingRefs[0]) }, { waitingRefs: [{ ...waitingRefs[0], owner: "foreign" }] }]) {
    assert.equal(WorkspaceSwarmTaskSummarySchema.safeParse({ ...summary, ...extra }).success, false);
  }
});

test("event and delta RPCs enforce cursor, scope and metadata limits and user-only Brief decisions", () => {
  const scope = { workspaceId: "ws", rootCommanderId: "root", runId: "run", generation: 1 };
  assert.equal(getSwarmEventsRpc.name, "team.swarm_events");
  assert.equal(getSwarmChangesRpc.name, "team.swarm_changes");
  assert.equal(decideSwarmBriefRpc.name, "team.swarm_brief_decide");
  assert.deepEqual(getSwarmEventsRpc.input.parse(scope), { ...scope, limit: 40 });
  for (const extra of [{ beforeSeq: 2, afterSeq: 0 }, { generation: 0 }, { limit: 101 }, { afterSeq: -1 }, { path: "a" }]) {
    assert.equal(getSwarmEventsRpc.input.safeParse({ ...scope, ...extra }).success, false);
  }
  assert.equal(getSwarmChangesRpc.input.safeParse(scope).success, false);
  assert.equal(getSwarmChangesRpc.input.safeParse({ ...scope, afterSeq: 0 }).success, true);
  const decision = { ...scope, operationId: "approve", expectedVersion: 4, briefVersion: 1, decision: "confirm" };
  assert.deepEqual(decideSwarmBriefRpc.input.parse(decision), decision);
  assert.equal(decideSwarmBriefRpc.input.safeParse({ ...decision, confirmedBy: "root" }).success, false);
  const event = {
    rootCommanderId: "root", runId: "run", generation: 1, revision: 1, status: "active", reason: "board",
    warningCount: 0, errorCount: 0, totalAvailableSlots: 1, totalReserved: 1, updatedAtMs: 3,
    eventSeq: 3, evictedThroughSeq: 0, changedTaskIds: ["T1"], changedSections: ["events", "claims"], requiresFullRefresh: true,
  };
  assert.deepEqual(swarmUpdatesSubscription.event.parse(event), event);
  for (const extra of [{ changedTaskIds: Array(33).fill("T1") }, { feedback: "raw" }, { changedSections: ["unknown"] }]) {
    assert.equal(swarmUpdatesSubscription.event.safeParse({ ...event, ...extra }).success, false);
  }
});

test("MCP extensions scope file writes, reject caller identity fields and permit empty idempotent path results", () => {
  const base = { taskId: "task", attempt: 1, expectedVersion: 2, operationId: "op" };
  const input = { ...base, action: "claim_files", paths: ["src//app", "src/app"] };
  assert.deepEqual(ClaimFilesInputSchema.parse(input).paths, ["src/app"]);
  for (const extra of [{ workspaceId: "forged" }, { paths: [] }, { paths: ["../secret"] }, { runId: "a b" }]) {
    assert.equal(ClaimFilesInputSchema.safeParse({ ...input, ...extra }).success, false);
  }
  const output = {
    ok: true, status: "active", runId: "run", generation: 1, eventSeq: 2, revision: 3,
    taskId: "task", attempt: 1, taskVersion: 3, replayed: false, claimedPaths: [], alreadyHeldPaths: ["src/app"],
  };
  assert.deepEqual(ClaimFilesOutputSchema.parse(output), output);
  const review = { ...base, action: "send_back", feedback: "needs work" };
  assert.deepEqual(SendBackInputSchema.parse(review), review);
  assert.equal(SendBackInputSchema.safeParse({ ...review, reviewedBy: "root" }).success, false);
  assert.equal(SetBriefInputSchema.safeParse({
    action: "set_brief", operationId: "op", expectedVersion: 0, brief: "approved", confirmedBy: "user",
  }).success, false);
});

test("badge snapshots, deltas and resets expose only bounded workspace counts", () => {
  const row = { workspaceId: "ws", running: 1, attention: 2, activeRuns: 2, drainingRuns: 0, blockedTasks: 0, warnings: 0, errors: 1 };
  const cursor = { epoch: "e", seq: 1 };
  const snapshot = { ...cursor, type: "snapshot", rows: [row], complete: true };
  assert.equal(getWorkspaceBadgesSnapshotRpc.name, "team.workspace_badges_snapshot");
  assert.equal(workspaceBadgesSubscription.name, "team.workspace_badges");
  assert.equal(workspaceBadgesSubscription.input.safeParse({ workspaceId: "ws" }).success, false);
  assert.deepEqual(getWorkspaceBadgesSnapshotRpc.output.parse(snapshot), snapshot);
  const schema = workspaceBadgesSubscription.event;
  for (const event of [snapshot, { ...cursor, type: "delta", rows: [], removedWorkspaceIds: ["gone"] }, { ...cursor, type: "reset" }]) {
    assert.deepEqual(schema.parse(event), event);
  }
  for (const rows of [[{ ...row, errors: -1 }], [{ ...row, tasks: [] }], Array(2049).fill(row)]) {
    assert.equal(schema.safeParse({ ...snapshot, rows }).success, false);
  }
});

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

const contract: WorkspaceSwarmContractSummary = {
  contractKey: "api", version: 2, status: "accepted", summary: "接口兼容", taskId: "task", breaking: false, updatedAtMs: 10,
};
const fileClaim: WorkspaceSwarmFileClaimSummary = {
  path: "src/测试.ts", taskId: "task", ownerAgentId: "child", ownerRoleId: "backend",
  isolation: "worktree", workspaceId: "ws", claimedAtMs: 10,
};

test("full boards and incremental changes preserve optional collaboration summaries and enforce both limits", () => {
  const changes = {
    ok: true, runId: "run", generation: 1, revision: 2, eventSeq: 3, events: [], nextAfterSeq: 3,
    hasMore: false, needsResync: false, tasks: [task], changedSections: ["contracts", "claims"],
  };
  const contracts = Array(64).fill({ ...contract, summary: "文".repeat(300), taskId: null });
  const fileClaims = Array(128).fill({ ...fileClaim, isolation: "inherit", workspaceId: null });
  assert.equal(getSwarmChangesRpc.output.parse({ ...changes, evictedThroughSeq: 1 }).evictedThroughSeq, 1);
  for (const [schema, legacy] of [[WorkspaceSwarmBoardSummarySchema, board], [getSwarmChangesRpc.output, changes]] as const) {
    assert.deepEqual(schema.parse(legacy), legacy);
    const titles = { agentTitles: [], removedAgentTitleIds: ["child"], agentTitlesAuthoritative: false };
    assert.deepEqual(schema.parse({ ...legacy, ...titles }), { ...legacy, ...titles });
    assert.equal(schema.safeParse({ ...legacy, removedAgentTitleIds: Array(257).fill("id") }).success, false);
    for (const fields of [{ contracts, fileClaims }, { contracts: [], fileClaims: [] }, { contracts: [contract], fileClaims: [fileClaim] }]) {
      assert.deepEqual(schema.parse({ ...legacy, ...fields }), { ...legacy, ...fields });
    }
    assert.equal(schema.safeParse({ ...legacy, contracts: [...contracts, contract] }).success, false);
    assert.equal(schema.safeParse({ ...legacy, fileClaims: [...fileClaims, fileClaim] }).success, false);
  }
});

test("collaboration summaries accept paths in titles and reject credentials and invalid metadata", () => {
  const title = { ...contract, summary: "TypeError: Read /Users/private/key" };
  assert.deepEqual(WorkspaceSwarmContractSummarySchema.parse(title), title);
  for (const extra of [
    { summary: "x".repeat(301) }, { summary: "password=private" }, { summary: "nonce=value" },
    { contractKey: "C:\\private" }, { taskId: "token=private" }, { version: 0 }, { status: "merged" },
    { breaking: "yes" }, { updatedAtMs: -1 }, { body: "raw" },
  ]) {
    assert.equal(WorkspaceSwarmContractSummarySchema.safeParse({ ...contract, ...extra }).success, false);
  }
  for (const path of [
    "/Users/private", "D:/file", "C:\\file", "\\\\server\\share", "../file", "src/../file", "src\\file",
    "src//file", "./src/file", ".git/config", "src/\0", "src/**", "src/token=private", "src/createNonce",
  ]) {
    assert.equal(WorkspaceSwarmFileClaimSummarySchema.safeParse({ ...fileClaim, path }).success, false, path);
  }
  for (const extra of [
    { workspaceId: "/Users/private" }, { ownerAgentId: "Bearer private" }, { ownerRoleId: "sk-example" },
    { isolation: "unknown" }, { claimedAtMs: -1 }, { attempt: 1 }, { revision: 3 },
  ]) {
    assert.equal(WorkspaceSwarmFileClaimSummarySchema.safeParse({ ...fileClaim, ...extra }).success, false);
  }
});

test("board summaries reject raw task, message and contract data and credential-like values", () => {
  for (const key of ["prompt", "goal", "decisions", "acceptance", "forbidden", "evidence", "apiKey"]) {
    assert.equal(WorkspaceSwarmTaskSummarySchema.safeParse({ ...task, [key]: "private" }).success, false);
  }
  for (const extra of [
    { contracts: [{ ...contract, body: "private" }] }, { recentMessages: [{ ...message, summary: "private" }] },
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
    recentMessages: Array.from({ length: 50 }, (_, i) => ({ ...message, messageId: String(i), body: "文".repeat(1500) })),
  };
  assert.deepEqual(WorkspaceSwarmBoardSummarySchema.parse(full), full);
  assert.equal(WorkspaceSwarmTaskSummarySchema.safeParse({ ...task, title: "测".repeat(161) }).success, false);
  for (const body of ["文".repeat(1501), "nonce=private", "https://user@example.test", "api_\x00key=example"]) {
    assert.equal(WorkspaceSwarmMessageSummarySchema.safeParse({ ...message, body }).success, false);
  }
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

test("null-root sync accepts only zero counts and cursors with no changes", () => {
  const schema = swarmUpdatesSubscription.event;
  const empty: SwarmUpdatesEvent = {
    rootCommanderId: null, runId: null, generation: 0, revision: 0, status: null, reason: "sync",
    warningCount: 0, errorCount: 0, totalAvailableSlots: 0, totalReserved: 0, updatedAtMs: 10,
  };
  assert.deepEqual(schema.parse(empty), empty);
  const explicit = { ...empty, eventSeq: 0, evictedThroughSeq: 0, changedTaskIds: [], changedSections: [], requiresFullRefresh: false };
  assert.deepEqual(schema.parse(explicit), explicit);
  for (const invalid of [
    { warningCount: 1 }, { errorCount: 1 }, { totalAvailableSlots: 1 }, { totalReserved: 1 },
    { eventSeq: 1 }, { evictedThroughSeq: 1 }, { changedTaskIds: ["T1"] }, { changedSections: ["tasks"] },
    { requiresFullRefresh: true },
  ]) {
    assert.equal(schema.safeParse({ ...empty, ...invalid }).success, false, JSON.stringify(invalid));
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

const rootMember: SwarmDashboardMember = {
  agentId: "root", roleId: null, roleKind: "commander", parentAgentId: null, taskId: null,
  status: "running", pendingWakeup: false, agentWorkspaceId: "ws", navigable: true,
};
const otherAgent: SwarmDashboardOtherAgent = {
  agentId: "other", roleId: "backend", status: "idle", pendingWakeup: true,
  agentWorkspaceId: null, navigable: false,
};
const route: SwarmDashboardMessageRoute = {
  messageId: message.messageId, revision: 2, toAgentIds: ["root"], audience: "direct",
  recipientCount: 1, recipientsTruncated: false,
};
const edge: SwarmDashboardGraphEdge = { fromAgentId: "child", toAgentId: "root", count: 1, lastRevision: 2 };
const graph: SwarmDashboardGraph = {
  edges: [edge], rootAnnouncementCount: 0, retainedMessageCount: 1, evictedThroughRevision: 0, edgesTruncated: false,
};
const dashboard: SwarmDashboardProjectionV1 = {
  version: 1, rootCommanderId: "root", runId: board.runId, generation: board.generation, revision: board.revision,
  members: [rootMember], otherAgents: [otherAgent], messageRoutes: [route], graph,
  membersTotal: 1, otherAgentsTotal: 1, truncated: false, directoryComplete: true,
};

function rejectPatches(schema: z.ZodType, base: object, patches: object[]) {
  for (const patch of patches) {
    assert.equal(schema.safeParse({ ...base, ...patch }).success, false, JSON.stringify(patch).slice(0, 160));
  }
}

test("dashboard v1 exposes bounded member identities and keeps other agents strictly display-only", () => {
  assert.equal(SwarmDashboardProjectionV1Schema.parse(dashboard).otherAgentsActiveCount, undefined);
  const counts = { ...dashboard, otherAgentsActiveCount: 100, otherAgentsTotal: 100, truncated: true };
  assert.deepEqual(SwarmDashboardProjectionV1Schema.parse(counts), counts);
  rejectPatches(SwarmDashboardProjectionV1Schema, counts, [-1, 0.5, 101, "2"].map(otherAgentsActiveCount => ({ otherAgentsActiveCount })));
  for (const roleKind of ["commander", "lead", "worker", "helper"]) {
    const member = { ...rootMember, roleKind, agentId: "child", parentAgentId: "root", taskId: "task", status: "error" };
    assert.deepEqual(SwarmDashboardMemberSchema.parse(member), member);
  }
  for (const status of ["initializing", "running", "idle"]) {
    const candidate = { ...otherAgent, status, roleId: null, agentWorkspaceId: "tree", navigable: true };
    assert.deepEqual(SwarmDashboardOtherAgentSchema.parse(candidate), candidate);
  }
  for (const [schema, row] of [[SwarmDashboardMemberSchema, rootMember], [SwarmDashboardOtherAgentSchema, otherAgent]] as const) {
    assert.deepEqual(schema.parse(row), row);
    rejectPatches(schema, row, [
      { agentId: "" }, { agentId: "a".repeat(257) }, { agentId: "a\u202eb" }, { roleId: "token=private" },
      { status: "archived" }, { pendingWakeup: 1 }, { agentWorkspaceId: "/Users/private" },
      { navigable: true, agentWorkspaceId: null }, { title: "private" }, { cwd: "private" }, { serverId: "remote" },
    ]);
  }
  rejectPatches(SwarmDashboardMemberSchema, rootMember, [
    { roleKind: "other" }, { parentAgentId: "sk-example" }, { taskId: "file:///private" },
  ]);
  rejectPatches(SwarmDashboardOtherAgentSchema, otherAgent, [
    { status: "error" }, { roleKind: "lead" }, { taskId: null }, { parentAgentId: "root" }, { runId: "run" },
    { dispatchId: "dispatch" }, { attempt: 1 }, { canDispatch: true }, { permissions: [] }, { ticket: "private" },
  ]);
});

test("dashboard routes preserve the frozen recipient set and bounded contract references without message text", () => {
  assert.equal(MAX_SWARM_DASHBOARD_RECIPIENTS, 12);
  const toAgentIds = Array.from({ length: 12 }, (_, i) => "agent-" + i);
  const group = { ...route, toAgentIds, recipientCount: 12, audience: "role", contractKey: "api", contractVersion: 2 };
  for (const value of [
    route, group, { ...group, recipientCount: 13, recipientsTruncated: true },
    { ...route, audience: "task" }, { ...route, audience: "scoped", contractKey: "api" },
    { ...route, audience: "unknown", toAgentIds: [], recipientCount: 0 },
    { ...route, audience: "announcement", toAgentIds: [], recipientCount: 0 },
  ]) assert.deepEqual(SwarmDashboardMessageRouteSchema.parse(value), value);
  rejectPatches(SwarmDashboardMessageRouteSchema, route, [
    { messageId: "nonce=hidden" }, { revision: 0 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
    { toAgentIds: ["C:\\private"] }, { toAgentIds: ["a", "a"], recipientCount: 2 },
    { toAgentIds: [...toAgentIds, "extra"], recipientCount: 13 }, { recipientCount: 0 }, { recipientCount: 2 },
    { recipientsTruncated: true }, { audience: "all" }, { audience: "announcement" },
    { contractKey: "/host/key" }, { contractVersion: 1 }, { contractKey: "api", contractVersion: 0 },
    { prompt: "raw" }, { summary: "derived from body" }, { body: "private" }, { contractValue: "private" },
    { fromAgentId: "child" }, { taskId: "task" }, { createdAtMs: 10 }, { sdkOptions: {} },
  ]);
});

test("dashboard graph bounds the retained window and keeps opposite directions distinct", () => {
  assert.equal(MAX_SWARM_DASHBOARD_GRAPH_EDGES, 512);
  assert.equal(MAX_SWARM_DASHBOARD_RETAINED_MESSAGES, 256);
  const reverse = { ...edge, fromAgentId: "root", toAgentId: "child", lastRevision: 3 };
  const edges = Array.from({ length: 512 }, (_, i) => ({ ...edge, toAgentId: "recipient-" + i }));
  for (const value of [
    graph, { ...graph, retainedMessageCount: 2, edges: [edge, reverse] },
    { ...graph, edges, edgesTruncated: true },
    { ...graph, retainedMessageCount: 256, edges: [{ ...edge, count: 256, lastRevision: 256 }] },
    { ...graph, retainedMessageCount: 256, edges: [], rootAnnouncementCount: 256 },
  ]) assert.deepEqual(SwarmDashboardGraphSchema.parse(value), value);
  rejectPatches(SwarmDashboardGraphEdgeSchema, edge, [
    { fromAgentId: "sk-example" }, { toAgentId: "/home/data" }, { toAgentId: "child" },
    { count: 0 }, { count: 257 }, { count: 1.5 }, { lastRevision: 0 }, { body: "private" },
  ]);
  rejectPatches(SwarmDashboardGraphSchema, graph, [
    { edges: [...edges, edge] }, { edges: [edge, edge] }, { edges: [{ ...edge, count: 2 }] },
    { retainedMessageCount: 257 }, { rootAnnouncementCount: 257 }, { rootAnnouncementCount: 1 },
    { evictedThroughRevision: -1 }, { evictedThroughRevision: 2 }, { edgesTruncated: 1 }, { nodes: [] },
  ]);
});

test("dashboard v1 separates member sets, validates totals and bounds all three lists", () => {
  assert.equal(SWARM_DASHBOARD_PROJECTION_VERSION, 1);
  assert.equal(SwarmDashboardProjectionVersionSchema.parse(1), 1);
  assert.equal(MAX_SWARM_DASHBOARD_MEMBERS, 129);
  assert.equal(MAX_SWARM_DASHBOARD_OTHER_AGENTS, 96);
  assert.equal(MAX_SWARM_DASHBOARD_MESSAGE_ROUTES, 50);
  const members = [rootMember, ...Array.from({ length: 128 }, (_, i) => ({
    ...rootMember, agentId: "worker-" + i, roleKind: "worker", parentAgentId: "root", taskId: "task-" + i,
  }))];
  const otherAgents = Array.from({ length: 96 }, (_, i) => ({ ...otherAgent, agentId: "other-" + i }));
  const messageRoutes = Array.from({ length: 50 }, (_, i) => ({ ...route, messageId: "message-" + (i + 1), revision: i + 1 }));
  const full = {
    ...dashboard, members, otherAgents, messageRoutes, membersTotal: 129, otherAgentsTotal: 96,
    revision: 51, graph: { ...graph, retainedMessageCount: 51 },
  };
  const schema = SwarmDashboardProjectionV1Schema;
  assert.deepEqual(schema.parse(full), full);
  const clipped = { ...full, truncated: true, membersTotal: 130, otherAgentsTotal: 100, directoryComplete: false };
  assert.deepEqual(schema.parse(clipped), clipped);
  rejectPatches(schema, clipped, [
    { members: [...members, { ...rootMember, agentId: "overflow" }] },
    { otherAgents: [...otherAgents, otherAgent] },
    { messageRoutes: [...messageRoutes, { ...route, revision: 51 }] },
  ]);
  rejectPatches(schema, dashboard, [
    { version: 2 }, { rootCommanderId: "/Users/private" }, { runId: "password=private" }, { generation: -1 },
    { revision: Number.MAX_SAFE_INTEGER + 1 }, { membersTotal: 0 }, { otherAgentsTotal: -1 }, { otherAgentsTotal: 2 },
    { members: [rootMember, rootMember], membersTotal: 2 }, { otherAgents: [otherAgent, otherAgent], otherAgentsTotal: 2 },
    { members: [{ ...rootMember, agentId: "other" }] }, { members: [], membersTotal: 0, otherAgents: [{ ...otherAgent, agentId: "root" }] },
    { messageRoutes: [route, route], graph: { ...graph, retainedMessageCount: 2 } },
    { messageRoutes: [{ ...route, revision: 3 }] }, { graph: { ...graph, edges: [{ ...edge, lastRevision: 3 }] } },
    { directoryComplete: 1 }, { truncated: null }, { messages: [] }, { agentTitles: [] },
    { authoritativeCapacity: board.authoritativeCapacity }, { hostId: "remote" }, { prompt: "private" },
  ]);
});

test("dashboard byte limit accepts exactly 256 KiB of UTF-8 and rejects one more byte", () => {
  assert.equal(MAX_SWARM_DASHBOARD_PROJECTION_BYTES, 256 * 1024);
  const edges = Array.from({ length: 512 }, (_, i) => ({ ...edge, toAgentId: "recipient-" + i }));
  const payload = { ...dashboard, graph: { ...graph, edges } };
  let remaining = MAX_SWARM_DASHBOARD_PROJECTION_BYTES - swarmUtf8ByteLength(JSON.stringify(payload));
  for (const row of edges) {
    const padding = Math.min(remaining, 720);
    row.fromAgentId += "文".repeat(Math.floor(padding / 3)) + "a".repeat(padding % 3);
    remaining -= padding;
  }
  assert.equal(swarmUtf8ByteLength(JSON.stringify(payload)), 256 * 1024);
  assert.deepEqual(SwarmDashboardProjectionV1Schema.parse(payload), payload);
  edges[0].toAgentId += "x";
  assert.ok(SwarmDashboardGraphSchema.safeParse(payload.graph).success);
  assert.equal(swarmUtf8ByteLength(JSON.stringify(payload)), 256 * 1024 + 1);
  assert.equal(SwarmDashboardProjectionV1Schema.safeParse(payload).success, false);
});

test("workspace advertises v1 and detail and changes negotiate it without changing legacy packets", () => {
  const scope = { workspaceId: "ws", rootCommanderId: "root" };
  const changeScope = { ...scope, runId: "run", generation: 1, afterSeq: 0, limit: 40 };
  const detail = { found: true, board };
  const changes = {
    ok: true, runId: "run", generation: 1, revision: 2, eventSeq: 3, events: [], nextAfterSeq: 3,
    hasMore: false, needsResync: false, tasks: [], changedSections: [],
  };
  const state = getWorkspaceTeamStateRpc.output;
  assert.equal(Object.hasOwn(state.parse(workspace), "dashboardVersion"), false);
  assert.equal(state.parse({ ...workspace, dashboardVersion: 1 }).dashboardVersion, 1);
  assert.equal(swarmUpdatesSubscription.input.safeParse({ ...scope, dashboardVersion: 1 }).success, false);
  for (const [schema, legacy] of [[getSwarmBoardDetailRpc.input, scope], [getSwarmChangesRpc.input, changeScope]] as const) {
    assert.deepEqual(schema.parse(legacy), legacy);
    assert.deepEqual(schema.parse({ ...legacy, dashboardVersion: 1 }), { ...legacy, dashboardVersion: 1 });
    for (const dashboardVersion of [null, 0, 2, "1", true]) {
      assert.equal(SwarmDashboardProjectionVersionSchema.safeParse(dashboardVersion).success, false);
      assert.equal(state.safeParse({ ...workspace, dashboardVersion }).success, false);
      assert.equal(schema.safeParse({ ...legacy, dashboardVersion }).success, false);
    }
  }
  for (const [schema, legacy, projection] of [
    [getSwarmBoardDetailRpc.output, detail, dashboard],
    [getSwarmChangesRpc.output, changes, { ...dashboard, generation: 1 }],
  ] as const) {
    assert.deepEqual(schema.parse(legacy), legacy);
    for (const value of [null, projection]) {
      const payload = { ...legacy, dashboard: value };
      assert.deepEqual(schema.parse(payload), payload);
    }
    for (const patch of [{ runId: "different" }, { generation: 5 }, { revision: 3 }, { version: 2 }, { prompt: "raw" }]) {
      assert.equal(schema.safeParse({ ...legacy, dashboard: { ...projection, ...patch } }).success, false);
    }
  }
});

test("verified empty runs can carry a directory, title tombstones and capacity on the detail envelope", () => {
  const empty = {
    ok: true, found: false, board: null,
    dashboard: {
      ...dashboard, runId: null, revision: 0, messageRoutes: [],
      graph: { ...graph, edges: [], retainedMessageCount: 0 },
    },
    agentTitles: [{ agentId: "other", title: "Worker" }], removedAgentTitleIds: ["former"],
    agentTitlesAuthoritative: false, authoritativeCapacity: board.authoritativeCapacity,
  };
  const schema = getSwarmBoardDetailRpc.output;
  assert.deepEqual(schema.parse(empty), empty);
  const role = board.authoritativeCapacity.byRole.backend;
  rejectPatches(schema, empty, [
    { dashboard }, { board }, { dashboard: { ...dashboard, runId: null } },
    { agentTitles: Array(257).fill(empty.agentTitles[0]) }, { removedAgentTitleIds: Array(257).fill("id") },
    { agentTitles: [{ agentId: "other", title: "token=private" }] },
    { agentTitles: [{ agentId: "other", title: "Read /Users/private/file" }] },
    { agentTitles: [{ agentId: "/home/private", title: "Worker" }] }, { removedAgentTitleIds: ["file:///private"] },
    { authoritativeCapacity: { ...board.authoritativeCapacity, totalRunning: -1 } },
    { authoritativeCapacity: { ...board.authoritativeCapacity, byRole: { "token=private": role } } },
    { authoritativeCapacity: { ...board.authoritativeCapacity, byRole: { backend: { ...role, roleId: "sk-example" } } } },
  ]);
});

test("directory invalidations contain only scoped revision, timestamp and reason", () => {
  const { input, event, name } = swarmDirectoryUpdatesSubscription;
  assert.equal(name, "team.swarm_directory_updates");
  assert.equal(input, swarmDirectoryUpdatesInputSchema);
  assert.equal(event, swarmDirectoryUpdatesEventSchema);
  const scope: SwarmDirectoryUpdatesInput = { workspaceId: "ws", rootCommanderId: "root" };
  const signal: SwarmDirectoryUpdatesEvent = { ...scope, revision: 0, changedAt: 0, reason: "sync" };
  assert.deepEqual(input.parse(scope), scope);
  for (const reason of ["sync", "dirty", "revoked"]) {
    const value = { ...signal, reason, revision: Number.MAX_SAFE_INTEGER, changedAt: 8_640_000_000_000_000 };
    assert.deepEqual(event.parse(value), value);
  }
  assert.deepEqual(event.parse(signal), signal);
  for (const [schema, base] of [[input, scope], [event, signal]] as const) {
    rejectPatches(schema, base, [
      { workspaceId: undefined }, { rootCommanderId: undefined }, { workspaceId: " " }, { rootCommanderId: null },
      { workspaceId: "/home/private" }, { rootCommanderId: "token=private" }, { workspaceId: "ws\n" },
      { hostId: "other" }, { serverId: "other" }, { agentId: "child" }, { runId: "run" },
      { title: "raw title" }, { agentTitles: [] }, { body: "raw body" }, { prompt: "private" }, { agents: [] },
    ]);
  }
  assert.equal(input.safeParse(signal).success, false);
  rejectPatches(event, signal, [
    { revision: -1 }, { revision: 0.5 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
    { changedAt: -1 }, { changedAt: 8_640_000_000_000_001 }, { changedAt: undefined },
    { reason: "renamed" }, { reason: "private title" }, { reason: undefined },
  ]);
});

test("dashboard wire schemas project inline in both JSON Schema directions and drafts", () => {
  const schemas = {
    SwarmDashboardProjectionVersionSchema, SwarmDashboardMemberSchema, SwarmDashboardOtherAgentSchema,
    SwarmDashboardMessageRouteSchema, SwarmDashboardGraphEdgeSchema, SwarmDashboardGraphSchema,
    SwarmDashboardProjectionV1Schema, swarmDirectoryUpdatesInputSchema, swarmDirectoryUpdatesEventSchema,
    workspace: getWorkspaceTeamStateRpc.output, detailInput: getSwarmBoardDetailRpc.input,
    detailOutput: getSwarmBoardDetailRpc.output, changesInput: getSwarmChangesRpc.input, changesOutput: getSwarmChangesRpc.output,
  };
  for (const [name, schema] of Object.entries(schemas)) {
    for (const io of ["input", "output"] as const) {
      for (const target of ["draft-7", "draft-2020-12"] as const) {
        const json = JSON.stringify(z.toJSONSchema(schema, { io, target }));
        assert.doesNotMatch(json, /\$ref|\$defs|\\[pP]\{/, [name, io, target].join(" "));
      }
    }
  }
});
