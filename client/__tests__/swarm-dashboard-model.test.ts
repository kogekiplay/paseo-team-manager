import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  swarmBriefDecisionInputSchema,
  swarmPoolDecideInputSchema,
  swarmPoolMutateInputSchema,
  WorkspaceSwarmBoardSummarySchema,
  type SwarmChangesOutput,
  type SwarmDashboardProjectionV1,
  type SwarmPoolProjection,
  type SwarmPoolWorkerSummary,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import {
  SwarmDeliveryStateSchema,
  SwarmParentAlertKindSchema,
} from "../../shared/swarm-runtime-state.ts";
import { PoolWorkerStateSchema } from "../../shared/swarm-worker-pool.ts";
import {
  createSwarmDashboardPresenceRegistry,
  createSwarmScrollReconciler,
  SWARM_SCROLL_RECONCILE_WINDOW_MS,
} from "../settings-layout-model.ts";
import {
  applyContractJumpToTabState,
  applySwarmChangesToBoard,
  buildPeerWakeDisplayModel,
  buildSwarmBriefDecisionInput,
  buildSwarmContractOffsetKey,
  buildSwarmDashboardAgentDisplayPartsMap,
  buildSwarmDashboardAgentLabelMap,
  buildSwarmPoolMetrics,
  buildSwarmTaskMessageLinkMap,
  canConsumeSwarmDashboardRetarget,
  classifySwarmDashboardLayout,
  classifySwarmUpdateEvent,
  collectReferencedSwarmAgentIds,
  computeDashboardContractScrollY,
  computeDashboardTaskScrollY,
  createSwarmBriefOperationId,
  createSwarmDashboardPresenceTracker,
  createSwarmDashboardScopeGuard,
  createSwarmPoolOperationId,
  deduplicateSwarmAgentLabelMap,
  DEFAULT_SWARM_DASHBOARD_TAB_STATE,
  describePeerWakeSummary,
  formatSwarmCollaborationMessageRoute,
  formatSwarmMessageRouteText,
  isSwarmTaskOwnerInteractive,
  mergeSwarmPoolIntoBoard,
  normalizeSwarmDashboardTabState,
  PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS,
  PEER_WAKE_REASON_LABEL_KEYS,
  pruneDashboardScrollOffsetsForFilter,
  readSwarmPoolProjection,
  resolvePanelTaskScrollOffset,
  resolveSwarmAgentNavigation,
  resolveSwarmDashboardDegradationNotices,
  resolveSwarmDashboardLiveBadge,
  resolveSwarmDashboardRenderBranch,
  resolveSwarmDashboardRetarget,
  resolveSwarmFileClaimOwnerNavigation,
  SWARM_BRIEF_OPERATION_ID_LENGTH,
  SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS,
  SWARM_DASHBOARD_STATE_VERSION,
  SWARM_DASHBOARD_TABS,
} from "../swarm-dashboard-model.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

describe("swarm-dashboard-model & layout jump helpers (v0.18.0 Fix Wave 5B regressions)", () => {
  it("R2-P2-5: createSwarmBriefOperationId outputs a strictly constant fixed length across versions (9 vs 10 vs 99999), runId lengths, timestamps, and counters", () => {
    const shortRun = "run-1";
    const maxRun = `run-${"x".repeat(236)}`;
    assert.equal(maxRun.length, 240);

    const idV9 = createSwarmBriefOperationId(shortRun, 9, "confirm", 1_700_000_000_000);
    const idV10 = createSwarmBriefOperationId(shortRun, 10, "confirm", 1_700_000_000_000);
    const idV99999 = createSwarmBriefOperationId(maxRun, 99_999, "cancel", 99_999);
    const idZero = createSwarmBriefOperationId(maxRun, 1, "cancel", 0);

    assert.equal(idV9.length, SWARM_BRIEF_OPERATION_ID_LENGTH);
    assert.equal(idV10.length, SWARM_BRIEF_OPERATION_ID_LENGTH);
    assert.equal(idV99999.length, SWARM_BRIEF_OPERATION_ID_LENGTH);
    assert.equal(idZero.length, SWARM_BRIEF_OPERATION_ID_LENGTH);
    assert.equal(idV9.length, idV10.length);
    assert.notEqual(idV9, idV10);

    const board: WorkspaceSwarmBoardSummary = {
      runId: maxRun,
      generation: 1,
      status: "active",
      revision: 12,
      eventSeq: 12,
      evictedThroughSeq: 0,
      maxDepth: 2,
      snapshotUpdatedAtMs: 1_700_000_000_000,
      authoritativeCapacity: {
        totalCap: 6,
        totalRunning: 0,
        totalStandby: 0,
        totalReserved: 0,
        totalPendingWakeup: 0,
        totalAvailableSlots: 6,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
      },
      watchdog: {
        evaluatedAtMs: 1_700_000_000_000,
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
      counts: {
        total: 0,
        pending: 0,
        claimed: 0,
        inProgress: 0,
        blocked: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
      },
      tasks: [],
      recentMessages: [],
      contracts: [],
      fileClaims: [],
      brief: {
        version: 10,
        status: "pending",
        goal: "Plan",
        acceptance: ["Ship"],
        writePaths: ["client/swarm-dashboard-model.ts"],
        nonGoals: [],
        updatedAtMs: 1_700_000_000_000,
      },
    };
    const input = buildSwarmBriefDecisionInput({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      board,
      decision: "cancel",
    });
    assert.ok(input);
    assert.equal(input.operationId.length, SWARM_BRIEF_OPERATION_ID_LENGTH);
    assert.equal(swarmBriefDecisionInputSchema.safeParse(input).success, true);
  });

  it("R2-P2-1: pruneDashboardScrollOffsetsForFilter preserves still-mounted group coordinates while pruning hidden groups, and resolvePanelTaskScrollOffset waits for container layout", () => {
    const columnYByGroup = new Map<
      "active" | "blocked" | "pending" | "done",
      number
    >([
      ["active", 0],
      ["blocked", 240],
      ["done", 520],
    ]);
    const taskListYByGroup = new Map<
      "active" | "blocked" | "pending" | "done",
      number
    >([
      ["active", 36],
      ["blocked", 36],
      ["done", 36],
    ]);
    const taskOffsetById = new Map<
      string,
      { readonly group: "active" | "blocked" | "pending" | "done"; readonly y: number }
    >([
      ["t-active", { group: "active", y: 12 }],
      ["t-blocked", { group: "blocked", y: 18 }],
      ["t-done", { group: "done", y: 24 }],
    ]);

    // Switching filter to "active" MUST keep "active" coordinates intact (so unchanged
    // views that do not re-fire `onLayout` remain jumpable) and prune hidden groups only.
    pruneDashboardScrollOffsetsForFilter(
      { columnYByGroup, taskListYByGroup, taskOffsetById },
      "active",
      false,
    );

    assert.equal(columnYByGroup.get("active"), 0);
    assert.equal(taskListYByGroup.get("active"), 36);
    assert.deepEqual(taskOffsetById.get("t-active"), { group: "active", y: 12 });
    assert.equal(columnYByGroup.has("blocked"), false);
    assert.equal(taskOffsetById.has("t-blocked"), false);
    assert.equal(columnYByGroup.has("done"), false);

    assert.equal(
      computeDashboardTaskScrollY("t-active", {
        layoutMode: "wide",
        wideSplitY: 100,
        wideMainY: 10,
        taskBoardY: 0,
        columnsGridY: 40,
        columnYByGroup,
        taskListYByGroup,
        taskOffsetById,
      }),
      100 + 10 + 0 + 40 + 0 + 36 + 12,
    );

    // Panel task jump MUST return null while container offset is still unmeasured (null),
    // preventing premature 0-offset scroll when child row fires onLayout before parent container.
    assert.equal(resolvePanelTaskScrollOffset(null, 84), null);
    assert.equal(resolvePanelTaskScrollOffset(140, undefined), null);
    assert.equal(resolvePanelTaskScrollOffset(140, 84), 224);
  });

  it("R2-P2-2: applyContractJumpToTabState switches activeTab to overview and sideRailTab to collaboration unconditionally for narrow (<960) desktop widths", () => {
    const initial = {
      activeTab: "board" as const,
      sideRailTab: "activity" as const,
      taskFilter: "all" as const,
      doneExpanded: false,
    };

    const next = applyContractJumpToTabState(initial);
    assert.equal(next.activeTab, "overview");
    assert.equal(next.sideRailTab, "collaboration");
    assert.equal(next.taskFilter, "all");

    // Verify swarm-dashboard.tsx wires applyContractJumpToTabState in handleJumpToContract
    // and routes param retargeting through handleJumpToContract so both paths share tab switch + pending scroll.
    const dashboardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard.tsx"),
      "utf8",
    );
    assert.match(
      dashboardSrc,
      /const handleJumpToContract = useCallback\([\s\S]*?applyContractJumpToTabState\(/,
      "handleJumpToContract must use applyContractJumpToTabState",
    );
    assert.match(
      dashboardSrc,
      /if \(resolved\.focusContract\)\s*\{\s*handleJumpToContract\(/,
      "retarget effect must delegate focusContract to handleJumpToContract",
    );
  });

  it("R2-P1-4: classifySwarmUpdateEvent handles Wave 5A reason='sync' against local consumedSeq and runId=null", () => {
    const syncNoRun = {
      reason: "sync" as const,
      rootCommanderId: "cmd-1",
      runId: null,
      generation: 0,
      revision: 0,
      eventSeq: 0,
      evictedThroughSeq: 0,
      status: null,
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 0,
      totalReserved: 0,
      updatedAtMs: 1_000,
    };
    assert.equal(classifySwarmUpdateEvent(null, syncNoRun), "ignore");

    const board: WorkspaceSwarmBoardSummary = {
      runId: "run-1",
      generation: 1,
      status: "active",
      revision: 6,
      eventSeq: 4,
      evictedThroughSeq: 0,
      maxDepth: 2,
      snapshotUpdatedAtMs: 1_000,
      authoritativeCapacity: {
        totalCap: 6,
        totalRunning: 0,
        totalStandby: 0,
        totalReserved: 0,
        totalPendingWakeup: 0,
        totalAvailableSlots: 6,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
      },
      watchdog: {
        evaluatedAtMs: 1_000,
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
      counts: {
        total: 0,
        pending: 0,
        claimed: 0,
        inProgress: 0,
        blocked: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
      },
      tasks: [],
      recentMessages: [],
      contracts: [],
      fileClaims: [],
      brief: null,
    };
    // Server says no active run while client holds a board -> full_refresh
    assert.equal(classifySwarmUpdateEvent(board, syncNoRun), "full_refresh");

    // Wave 6A: empty-root sync handshake (`rootCommanderId: null`) MUST be ignored
    // both when unbound (board=null) and when bound to a Root board (never triggers resync/pollution)
    const nullRootSync = {
      rootCommanderId: null,
      runId: null,
      generation: 0,
      revision: 0,
      status: null,
      reason: "sync" as const,
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 0,
      totalReserved: 0,
      updatedAtMs: 1_000,
      eventSeq: 0,
      evictedThroughSeq: 0,
    };
    assert.equal(classifySwarmUpdateEvent(null, nullRootSync), "ignore");
    assert.equal(classifySwarmUpdateEvent(board, nullRootSync), "ignore");

    // Same revision (6) after optimistic Brief receipt, but server eventSeq (6) > local consumedSeq (4) -> incremental!
    assert.equal(
      classifySwarmUpdateEvent(
        board,
        {
          ...syncNoRun,
          runId: "run-1",
          generation: 1,
          revision: 6,
          eventSeq: 6,
          status: "active",
        },
        { consumedSeq: 4, evictedThroughSeq: 0 },
      ),
      "incremental",
    );
  });

  it("Wave 6B P2-1 (R2-P2-1): reconciles out-of-order row -> tasksList -> outer onLayout (300 -> 550) to exact 718 coordinate and cancels on manual scroll / timeout / unmount", () => {
    let nextTimerId = 1;
    const scheduled = new Map<number, { fn: () => void; ms: number }>();
    const reconciler = createSwarmScrollReconciler({
      windowMs: SWARM_SCROLL_RECONCILE_WINDOW_MS,
      setTimer: (fn, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        scheduled.delete(handle as unknown as number);
      },
    });

    const scrollCalls: number[] = [];
    // Initial outer section offset before collapse/reopen is 300
    assert.equal(reconciler.onOuterLayout(300), null);

    // Collapse & reopen -> layout arrives in order: target row (60) -> tasksList (120) -> outer (550)
    // 1. Target row arrives before tasksList -> cannot scroll yet
    assert.equal(resolvePanelTaskScrollOffset(null, 60), null);

    // 2. TasksList arrives (120) -> relativeY = 180 -> scrolls initially using old outer 300 -> 468
    const relativeY = resolvePanelTaskScrollOffset(120, 60);
    assert.equal(relativeY, 180);
    scrollCalls.push(reconciler.jumpToRelativeOffset(relativeY!));
    assert.deepEqual(scrollCalls, [468]);
    assert.equal(reconciler.hasPending(), true);
    assert.equal(scheduled.size, 1);

    // 3. Outer <View onLayout> arrives afterwards with 550 -> reconciler immediately corrects to 718!
    const correctedY = reconciler.onOuterLayout(550);
    assert.equal(correctedY, 718);
    scrollCalls.push(correctedY!);
    assert.deepEqual(scrollCalls, [468, 718]);

    // Unchanged outer layout does not double-scroll
    assert.equal(reconciler.onOuterLayout(550), null);

    // Expiry of bounded single-shot window cancels pending reconciliation
    const [timerId, timerEntry] = [...scheduled.entries()][0]!;
    scheduled.delete(timerId);
    timerEntry.fn();
    assert.equal(reconciler.hasPending(), false);
    assert.equal(reconciler.onOuterLayout(620), null);

    // Manual scroll (`cancel()`) cancels pending reconciliation and clears timer
    reconciler.jumpToRelativeOffset(100);
    assert.equal(reconciler.hasPending(), true);
    assert.equal(scheduled.size, 1);
    reconciler.cancel();
    assert.equal(reconciler.hasPending(), false);
    assert.equal(scheduled.size, 0);
    assert.equal(reconciler.onOuterLayout(800), null);

    // Verify source wiring in SwarmPanelSection (measureLayout first) and TeamPanel (reconciler + onScrollBeginDrag)
    const panelSectionSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-panel-section.tsx"),
      "utf8",
    );
    const teamPanelSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "team-panel.tsx"),
      "utf8",
    );
    assert.match(panelSectionSrc, /rowNode\.measureLayout\(/);
    assert.match(panelSectionSrc, /onScrollToAbsoluteOffset/);
    assert.match(teamPanelSrc, /createSwarmScrollReconciler\(/);
    assert.match(teamPanelSrc, /onScrollBeginDrag/);
    assert.match(teamPanelSrc, /scrollContentContainerRef/);
  });

  it("v0.19.0 Wave 2C: formats peer_wake events, blocker + toTaskId messages, and classifies same-revision peer_wake updates", () => {
    const board: WorkspaceSwarmBoardSummary = {
      runId: "run-1",
      generation: 1,
      status: "active",
      revision: 8,
      eventSeq: 12,
      evictedThroughSeq: 0,
      maxDepth: 2,
      snapshotUpdatedAtMs: 1_700_000_000_000,
      authoritativeCapacity: {
        totalCap: 8,
        totalRunning: 2,
        totalStandby: 1,
        totalReserved: 0,
        totalPendingWakeup: 1,
        totalAvailableSlots: 5,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
      },
      watchdog: {
        evaluatedAtMs: 1_700_000_000_000,
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
      counts: {
        total: 2,
        pending: 0,
        claimed: 0,
        inProgress: 2,
        blocked: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
      },
      tasks: [],
      recentMessages: [],
      contracts: [],
      fileClaims: [],
      brief: null,
    };

    // 1. Same-revision peer_wake with advancing eventSeq -> incremental
    assert.equal(
      classifySwarmUpdateEvent(
        board,
        {
          rootCommanderId: "cmd-1",
          runId: "run-1",
          generation: 1,
          revision: 8,
          eventSeq: 13,
          status: "active",
          reason: "peer_wake",
          warningCount: 0,
          errorCount: 0,
          totalAvailableSlots: 5,
          totalReserved: 0,
          updatedAtMs: 1_700_000_001_000,
        },
        { consumedSeq: 12 },
      ),
      "incremental",
    );

    // Same-revision peer_wake even when eventSeq omitted -> incremental
    assert.equal(
      classifySwarmUpdateEvent(
        board,
        {
          rootCommanderId: "cmd-1",
          runId: "run-1",
          generation: 1,
          revision: 8,
          status: "active",
          reason: "peer_wake",
          warningCount: 0,
          errorCount: 0,
          totalAvailableSlots: 5,
          totalReserved: 0,
          updatedAtMs: 1_700_000_001_000,
        },
        { consumedSeq: 12 },
      ),
      "incremental",
    );

    // applySwarmChangesToBoard advances eventSeq on same revision
    const updatedBoard = applySwarmChangesToBoard(board, {
      ok: true,
      runId: "run-1",
      generation: 1,
      revision: 8,
      eventSeq: 13,
      events: [
        {
          seq: 13,
          revision: 8,
          atMs: 1_700_000_001_000,
          kind: "peer_wake",
          actorRoleId: "backend",
          targetRoleId: "frontend",
          wakeReason: "contract",
          deliveryStatus: "queued",
          summary: "Contract v2 ready",
        },
      ],
      nextAfterSeq: 13,
      hasMore: false,
      needsResync: false,
      tasks: [],
      changedSections: ["events"],
    });
    assert.equal(updatedBoard?.revision, 8);
    assert.equal(updatedBoard?.eventSeq, 13);

    // 2. Exhaustive wakeReason & deliveryStatus maps and PeerWakeDisplayModel
    assert.deepEqual(Object.keys(PEER_WAKE_REASON_LABEL_KEYS).sort(), [
      "blocker",
      "completion",
      "contract",
      "dependency",
      "mention",
      "stall",
    ]);
    assert.deepEqual(Object.keys(PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS).sort(), [
      "deferred",
      "failed",
      "queued",
      "suppressed",
    ]);
    assert.deepEqual(Object.keys(SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS).sort(), [
      "blocker",
      "contract",
      "evidence",
      "finding",
      "mention",
    ]);

    const labels = new Map<string, string>([
      ["agent-1", "backend · agent-1"],
      ["agent-2", "frontend · agent-2"],
    ]);
    const model = buildPeerWakeDisplayModel(
      {
        seq: 14,
        revision: 8,
        atMs: 1_700_000_002_000,
        kind: "peer_wake",
        actorAgentId: "agent-1",
        targetAgentId: "agent-2",
        wakeReason: "blocker",
        deliveryStatus: "deferred",
        fromSeq: 11,
        throughSeq: 13,
        count: 3,
        summary: "Waiting on schema",
      },
      labels,
    );
    assert.deepEqual(model, {
      sourceLabel: "backend · agent-1",
      targetLabel: "frontend · agent-2",
      wakeReason: "blocker",
      deliveryStatus: "deferred",
      count: 3,
      fromSeq: 11,
      throughSeq: 13,
      hasSeqRange: true,
      summary: "Waiting on schema",
    });
    assert.equal(
      buildPeerWakeDisplayModel({
        seq: 15,
        revision: 9,
        atMs: 1_700_000_003_000,
        kind: "brief",
      }),
      null,
    );

    // 3. Blocker + toTaskId routing never mislabels directed message as broadcast
    const blockerRoute = formatSwarmCollaborationMessageRoute(
      {
        messageId: "m-1",
        kind: "blocker",
        fromAgentId: "agent-1",
        fromRoleId: "backend",
        toAgentId: null,
        toRoleId: null,
        toTaskId: "task-fe-2",
        taskId: "task-be-1",
        body: "Blocked on API contract",
        createdAtMs: 1_700_000_004_000,
      },
      labels,
    );
    assert.equal(blockerRoute.isBlocker, true);
    assert.equal(blockerRoute.isBroadcast, false);
    assert.equal(blockerRoute.directedTaskId, "task-fe-2");
    assert.equal(blockerRoute.sourceTaskId, "task-be-1");

    // 4. Compliance across event drawer, collaboration view, and dashboard
    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-event-drawer.tsx"),
      "utf8",
    );
    const collabSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-collaboration.tsx"),
      "utf8",
    );
    const dashSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard.tsx"),
      "utf8",
    );
    assert.match(drawerSrc, /"peer_wake"/);
    assert.match(drawerSrc, /buildPeerWakeDisplayModel/);
    assert.match(collabSrc, /SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS/);
    assert.match(collabSrc, /formatSwarmCollaborationMessageRoute/);
    const htmlSvgRe = /<(?:div|span|button|input|svg|path|section|header|footer|ul|li|p|h[1-6])\b/i;
    for (const [file, src] of [
      ["client/swarm-event-drawer.tsx", drawerSrc],
      ["client/swarm-collaboration.tsx", collabSrc],
      ["client/swarm-dashboard.tsx", dashSrc],
    ] as const) {
      assert.equal(src.includes("setInterval"), false, `${file} must not use setInterval`);
      assert.equal(htmlSvgRe.test(src), false, `${file} must use RN primitives only`);
    }
  });

  it("R1-3-P2-2: distinguishes same-role peer_wake and message instances via agentLabelById/agentId and formats unified single-arrow routes", () => {
    const labels = new Map<string, string>([
      ["agent-be-1", "backend · agent-be-1"],
      ["agent-be-2", "backend · agent-be-2"],
    ]);

    // 1. Same-role peer_wake with agentLabelById must NOT collapse to backend -> backend
    const sameRoleWake = buildPeerWakeDisplayModel(
      {
        seq: 21,
        revision: 10,
        atMs: 1_700_000_010_000,
        kind: "peer_wake",
        actorAgentId: "agent-be-1",
        actorRoleId: "backend",
        targetAgentId: "agent-be-2",
        targetRoleId: "backend",
        wakeReason: "mention",
        deliveryStatus: "queued",
      },
      labels,
    );
    assert.equal(sameRoleWake?.sourceLabel, "backend · agent-be-1");
    assert.equal(sameRoleWake?.targetLabel, "backend · agent-be-2");

    // 2. Same-role peer_wake WITHOUT agentLabelById still disambiguates distinct agentIds
    const sameRoleWakeNoMap = buildPeerWakeDisplayModel({
      seq: 22,
      revision: 10,
      atMs: 1_700_000_011_000,
      kind: "peer_wake",
      actorAgentId: "agent-be-1",
      actorRoleId: "backend",
      targetAgentId: "agent-be-2",
      targetRoleId: "backend",
      wakeReason: "mention",
      deliveryStatus: "queued",
    });
    assert.equal(sameRoleWakeNoMap?.sourceLabel, "backend (agent-be-1)");
    assert.equal(sameRoleWakeNoMap?.targetLabel, "backend (agent-be-2)");

    // 3. Message with ONLY toAgentId (no toRoleId) resolves recipient cleanly
    const toAgentOnlyRoute = formatSwarmCollaborationMessageRoute(
      {
        messageId: "m-agent-only",
        kind: "mention",
        fromAgentId: "agent-be-1",
        fromRoleId: "backend",
        toAgentId: "agent-be-2",
        toRoleId: null,
        toTaskId: null,
        taskId: null,
        body: "Please check migrations",
        createdAtMs: 1_700_000_012_000,
      },
      labels,
    );
    assert.equal(toAgentOnlyRoute.fromLabel, "backend · agent-be-1");
    assert.equal(toAgentOnlyRoute.toDirectLabel, "backend · agent-be-2");
    assert.equal(
      formatSwarmMessageRouteText(toAgentOnlyRoute, {
        toTaskTarget: (id) => `Task ${id}`,
        broadcast: "All",
      }),
      "backend · agent-be-1 → backend · agent-be-2",
    );

    // 4. Message directed ONLY by toTaskId formats single arrow (NEVER double arrow)
    const toTaskOnlyRoute = formatSwarmCollaborationMessageRoute(
      {
        messageId: "m-task-only",
        kind: "blocker",
        fromAgentId: "agent-be-1",
        fromRoleId: "backend",
        toAgentId: null,
        toRoleId: null,
        toTaskId: "t-fe-2",
        taskId: "t-be-1",
        body: "Waiting on UI payload",
        createdAtMs: 1_700_000_013_000,
      },
      labels,
    );
    const taskOnlyText = formatSwarmMessageRouteText(toTaskOnlyRoute, {
      toTaskTarget: (id) => `Task ${id}`,
      broadcast: "All",
    });
    assert.equal(taskOnlyText, "backend · agent-be-1 → Task t-fe-2");
    assert.equal(taskOnlyText.includes("→ →"), false);
  });

  it("R2-3-P1-1(c) & R2-3-P2-3: ignores older generation pushes and disambiguates colliding agent labels across dashboard map, peer_wake, and message routes", () => {
    const gen2Board: WorkspaceSwarmBoardSummary = {
      runId: "run-2",
      generation: 2,
      status: "active",
      revision: 3,
      eventSeq: 5,
      evictedThroughSeq: 0,
      maxDepth: 2,
      snapshotUpdatedAtMs: 2_000,
      authoritativeCapacity: {
        totalCap: 6,
        totalRunning: 0,
        totalStandby: 0,
        totalReserved: 0,
        totalPendingWakeup: 0,
        totalAvailableSlots: 6,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
      },
      watchdog: {
        evaluatedAtMs: 2_000,
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
      counts: {
        total: 0,
        pending: 0,
        claimed: 0,
        inProgress: 0,
        blocked: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
      },
      tasks: [],
      recentMessages: [
        {
          messageId: "m-collide",
          kind: "mention",
          fromAgentId: "abcdef-first-long-1234",
          fromRoleId: "backend",
          toAgentId: "abcdef-second-long-1234",
          toRoleId: "backend",
          toTaskId: null,
          taskId: null,
          body: "Check migration order",
          createdAtMs: 2_000,
        },
      ],
      contracts: [],
      fileClaims: [],
      brief: null,
    };

    // R2-3-P1-1(c): Older generation push (gen 1 when active board is gen 2) MUST be ignored
    assert.equal(
      classifySwarmUpdateEvent(gen2Board, {
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 99,
        eventSeq: 99,
        evictedThroughSeq: 0,
        status: "active",
        reason: "board",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 4,
        totalReserved: 0,
        updatedAtMs: 2_100,
      }),
      "ignore",
    );
    assert.equal(
      classifySwarmUpdateEvent(gen2Board, {
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 99,
        eventSeq: 99,
        evictedThroughSeq: 0,
        status: "active",
        reason: "sync",
        requiresFullRefresh: true,
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 4,
        totalReserved: 0,
        updatedAtMs: 2_100,
      }),
      "ignore",
    );

    // R3-3-P1-1: When local board is terminal `completed` (gen 2), a DIFFERENT runId
    // with active/draining status (even if generation restarted at 1) MUST trigger full_refresh,
    // while an older completed runId is still ignored.
    const completedGen2Board: WorkspaceSwarmBoardSummary = {
      ...gen2Board,
      status: "completed",
    };
    assert.equal(
      classifySwarmUpdateEvent(completedGen2Board, {
        rootCommanderId: "cmd-1",
        runId: "run-3",
        generation: 1,
        revision: 1,
        eventSeq: 1,
        evictedThroughSeq: 0,
        status: "active",
        reason: "lifecycle",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 6,
        totalReserved: 0,
        updatedAtMs: 3_000,
      }),
      "full_refresh",
    );
    assert.equal(
      classifySwarmUpdateEvent(completedGen2Board, {
        rootCommanderId: "cmd-1",
        runId: "run-3",
        generation: 1,
        revision: 2,
        eventSeq: 2,
        evictedThroughSeq: 0,
        status: "draining",
        reason: "lifecycle",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 6,
        totalReserved: 0,
        updatedAtMs: 3_100,
      }),
      "full_refresh",
    );
    assert.equal(
      classifySwarmUpdateEvent(completedGen2Board, {
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 9,
        eventSeq: 9,
        evictedThroughSeq: 0,
        status: "completed",
        reason: "board",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 6,
        totalReserved: 0,
        updatedAtMs: 3_200,
      }),
      "ignore",
    );

    // R2-3-P2-3: Dashboard label map disambiguates prefix/suffix colliding IDs
    const dashMap = buildSwarmDashboardAgentLabelMap(gen2Board, []);
    const dashA = dashMap.get("abcdef-first-long-1234");
    const dashB = dashMap.get("abcdef-second-long-1234");
    assert.ok(dashA && dashB);
    assert.notEqual(dashA, dashB);

    // Even when a caller supplies a raw colliding Map (`backend · abcdef…1234` for both),
    // peer_wake and collaboration routes MUST disambiguate both endpoints!
    const collidingMap = new Map<string, string>([
      ["abcdef-first-long-1234", "backend · abcdef…1234"],
      ["abcdef-second-long-1234", "backend · abcdef…1234"],
    ]);
    const deduped = deduplicateSwarmAgentLabelMap(collidingMap);
    assert.notEqual(
      deduped.get("abcdef-first-long-1234"),
      deduped.get("abcdef-second-long-1234"),
    );

    const wake = buildPeerWakeDisplayModel(
      {
        seq: 30,
        revision: 3,
        atMs: 2_500,
        kind: "peer_wake",
        actorAgentId: "abcdef-first-long-1234",
        actorRoleId: "backend",
        targetAgentId: "abcdef-second-long-1234",
        targetRoleId: "backend",
        wakeReason: "mention",
        deliveryStatus: "queued",
      },
      collidingMap,
    );
    assert.ok(wake?.sourceLabel && wake?.targetLabel);
    assert.notEqual(
      wake?.sourceLabel,
      wake?.targetLabel,
      "peer_wake MUST NEVER collapse distinct colliding agents into identical endpoints",
    );

    const msgRoute = formatSwarmCollaborationMessageRoute(
      gen2Board.recentMessages[0]!,
      collidingMap,
    );
    assert.ok(msgRoute.fromLabel && msgRoute.toDirectLabel);
    assert.notEqual(msgRoute.fromLabel, msgRoute.toDirectLabel);
    const routeText = formatSwarmMessageRouteText(msgRoute, {
      toTaskTarget: (id) => `Task ${id}`,
      broadcast: "All",
    });
    const [leftSide, rightSide] = routeText.split(" → ");
    assert.ok(leftSide && rightSide);
    assert.notEqual(leftSide, rightSide);
  });
});

describe("v0.20.0 Wave 3B: four-tab dashboard model, legacy migration, and retarget precedence", () => {
  it("defines the 4 canonical tabs (overview/board/members/graph) and defaults to overview", () => {
    assert.deepEqual(SWARM_DASHBOARD_TABS, [
      "overview",
      "board",
      "members",
      "graph",
    ]);
    assert.equal(DEFAULT_SWARM_DASHBOARD_TAB_STATE.version, SWARM_DASHBOARD_STATE_VERSION);
    assert.equal(DEFAULT_SWARM_DASHBOARD_TAB_STATE.activeTab, "overview");
    assert.equal(DEFAULT_SWARM_DASHBOARD_TAB_STATE.sideRailTab, "collaboration");
    assert.equal(DEFAULT_SWARM_DASHBOARD_TAB_STATE.taskFilter, "all");
    assert.equal(DEFAULT_SWARM_DASHBOARD_TAB_STATE.doneExpanded, false);
  });

  it("migrates legacy v1 persisted tab states (board/collaboration/activity) while preserving taskFilter and doneExpanded", () => {
    const fromLegacyBoard = normalizeSwarmDashboardTabState({
      activeTab: "board",
      taskFilter: "blocked",
      sideRailTab: "collaboration",
      doneExpanded: true,
    });
    assert.deepEqual(fromLegacyBoard, {
      version: 2,
      activeTab: "overview",
      sideRailTab: "collaboration",
      taskFilter: "blocked",
      doneExpanded: true,
    });

    const fromLegacyCollab = normalizeSwarmDashboardTabState({
      activeTab: "collaboration",
      taskFilter: "active",
      sideRailTab: "activity",
      doneExpanded: true,
    });
    assert.deepEqual(fromLegacyCollab, {
      version: 2,
      activeTab: "board",
      sideRailTab: "activity",
      taskFilter: "active",
      doneExpanded: true,
    });

    const fromLegacyActivity = normalizeSwarmDashboardTabState({
      activeTab: "activity",
      taskFilter: "pending",
      sideRailTab: "collaboration",
      doneExpanded: false,
    });
    assert.deepEqual(fromLegacyActivity, {
      version: 2,
      activeTab: "overview",
      sideRailTab: "activity",
      taskFilter: "pending",
      doneExpanded: false,
    });

    // V2 state keeps activeTab="board" intact instead of downgrading to "overview".
    const fromV2Board = normalizeSwarmDashboardTabState({
      version: 2,
      activeTab: "board",
      sideRailTab: "collaboration",
      taskFilter: "done",
      doneExpanded: true,
    });
    assert.deepEqual(fromV2Board, {
      version: 2,
      activeTab: "board",
      sideRailTab: "collaboration",
      taskFilter: "done",
      doneExpanded: true,
    });

    // Corrupted payloads fall back safely.
    assert.deepEqual(
      normalizeSwarmDashboardTabState({ activeTab: "unknown", taskFilter: "bad" }),
      DEFAULT_SWARM_DASHBOARD_TAB_STATE,
    );
  });

  it("enforces deterministic retarget precedence (taskId > contractKey > messageId > tab > memberId) and legacy tab params", () => {
    const base = DEFAULT_SWARM_DASHBOARD_TAB_STATE;

    // 1. taskId beats contractKey/messageId/tab
    const byTask = resolveSwarmDashboardRetarget(base, {
      taskId: "t-1",
      contractKey: "api-v1",
      messageId: "m-1",
      tab: "graph",
      memberId: "agent-a",
    });
    assert.equal(byTask.hasAction, true);
    assert.equal(byTask.jumpTaskId, "t-1");
    assert.equal(byTask.nextTabState.activeTab, "overview");
    assert.equal(byTask.focusMemberId, "agent-a");

    // 2. contractKey beats messageId/tab and sets overview + collaboration rail
    const byContract = resolveSwarmDashboardRetarget(base, {
      contractKey: "schema-v2",
      contractVersion: 3,
      messageId: "m-2",
      tab: "members",
    });
    assert.equal(byContract.hasAction, true);
    assert.deepEqual(byContract.focusContract, {
      contractKey: "schema-v2",
      version: 3,
    });
    assert.equal(byContract.nextTabState.activeTab, "overview");
    assert.equal(byContract.nextTabState.sideRailTab, "collaboration");

    // 3. messageId opens Board tab
    const byMessage = resolveSwarmDashboardRetarget(base, {
      messageId: "msg-99",
    });
    assert.equal(byMessage.hasAction, true);
    assert.equal(byMessage.nextTabState.activeTab, "board");
    assert.equal(byMessage.jumpMessageId, "msg-99");

    // 4. Legacy tab params map cleanly without crashing
    const byLegacyCollab = resolveSwarmDashboardRetarget(base, {
      tab: "collaboration",
    });
    assert.equal(byLegacyCollab.nextTabState.activeTab, "board");

    const byLegacyActivity = resolveSwarmDashboardRetarget(base, {
      tab: "activity",
    });
    assert.equal(byLegacyActivity.nextTabState.activeTab, "overview");
    assert.equal(byLegacyActivity.nextTabState.sideRailTab, "activity");
    assert.equal(byLegacyActivity.shouldOpenActivityFeed, true);

    const byLegacyV1Board = resolveSwarmDashboardRetarget(base, {
      tab: "board",
      viewVersion: 1,
    });
    assert.equal(byLegacyV1Board.nextTabState.activeTab, "overview");

    // V2 tab="board" opens Board directly
    const byV2Board = resolveSwarmDashboardRetarget(base, { tab: "board" });
    assert.equal(byV2Board.nextTabState.activeTab, "board");

    // 5. memberId without explicit tab opens Members tab; with graph focuses Graph
    const byMember = resolveSwarmDashboardRetarget(base, { memberId: "agent-b" });
    assert.equal(byMember.nextTabState.activeTab, "members");
    assert.equal(byMember.focusMemberId, "agent-b");

    const byGraphMember = resolveSwarmDashboardRetarget(base, {
      tab: "graph",
      memberId: "agent-b",
    });
    assert.equal(byGraphMember.nextTabState.activeTab, "graph");
    assert.equal(byGraphMember.focusMemberId, "agent-b");
  });

  it("merges dashboard members and otherAgents titles into agentDisplayParts even on authoritative empty runs (board === null)", () => {
    const dashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: null,
      generation: 0,
      revision: 0,
      directoryComplete: true,
      truncated: false,
      membersTotal: 0,
      otherAgentsTotal: 1,
      members: [],
      otherAgents: [
        {
          agentId: "sub-offboard-0001",
          roleId: "researcher",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
      messageRoutes: [],
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    };

    const partsWithTitle = buildSwarmDashboardAgentDisplayPartsMap(
      null,
      [],
      new Map([["sub-offboard-0001", "Deep Researcher"]]),
      dashboard,
    );
    assert.equal(partsWithTitle.get("sub-offboard-0001")?.label, "Deep Researcher");

    const partsFallbackRole = buildSwarmDashboardAgentDisplayPartsMap(
      null,
      [],
      new Map(),
      dashboard,
    );
    assert.ok(
      partsFallbackRole.get("sub-offboard-0001")?.label.includes("researcher"),
    );
  });

  it("Wave 5B P1-4: resolveSwarmAgentNavigation enforces authoritative directory presence and fails closed on archived/unknown agents", () => {
    const completeDashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: "run-1",
      generation: 1,
      revision: 4,
      directoryComplete: true,
      truncated: false,
      membersTotal: 1,
      otherAgentsTotal: 1,
      members: [
        {
          agentId: "member-live",
          roleId: "frontend",
          roleKind: "worker",
          parentAgentId: "cmd-root",
          taskId: null,
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-live",
          navigable: true,
        },
      ],
      otherAgents: [
        {
          agentId: "other-non-nav",
          roleId: "researcher",
          status: "idle",
          pendingWakeup: false,
          agentWorkspaceId: null,
          navigable: false,
        },
      ],
      messageRoutes: [],
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    };

    // 1. Live member in authoritative directory -> navigable with live workspaceId
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "member-live",
        directoryRevoked: false,
        dashboard: completeDashboard,
        fallbackOwnerNavigable: false,
        fallbackWorkspaceId: "ws-stale",
      }),
      { navigable: true, workspaceId: "ws-live" },
    );

    // 2. Archived/closed member absent from complete authoritative directory -> MUST fail closed even if stale task metadata says true!
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "member-archived",
        directoryRevoked: false,
        dashboard: completeDashboard,
        fallbackOwnerNavigable: true,
        fallbackWorkspaceId: "ws-live",
      }),
      { navigable: false, workspaceId: null },
    );

    // 3. Explicit non-navigable entry in directory -> false
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "other-non-nav",
        directoryRevoked: false,
        dashboard: completeDashboard,
        fallbackOwnerNavigable: true,
        fallbackWorkspaceId: "ws-live",
      }),
      { navigable: false, workspaceId: null },
    );

    // 4. Revoked directory -> always false even for live member
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "member-live",
        directoryRevoked: true,
        dashboard: completeDashboard,
        fallbackOwnerNavigable: true,
        fallbackWorkspaceId: "ws-live",
      }),
      { navigable: false, workspaceId: null },
    );

    // 5. Legacy/truncated directory -> requires explicit ownerNavigable === true && non-null workspaceId (unknown IDs fail closed)
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "legacy-member",
        directoryRevoked: false,
        dashboard: null,
        fallbackOwnerNavigable: true,
        fallbackWorkspaceId: "ws-1",
      }),
      { navigable: true, workspaceId: "ws-1" },
    );
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "unknown-member",
        directoryRevoked: false,
        dashboard: null,
        fallbackOwnerNavigable: null,
        fallbackWorkspaceId: "ws-1",
      }),
      { navigable: false, workspaceId: null },
    );
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "no-workspace-member",
        directoryRevoked: false,
        dashboard: { ...completeDashboard, directoryComplete: false },
        fallbackOwnerNavigable: true,
        fallbackWorkspaceId: null,
      }),
      { navigable: false, workspaceId: null },
    );
  });

  it("Wave 5B P1-5 / Wave 6B R2-3-P2-2: buildSwarmTaskMessageLinkMap indexes latest public jumpable task messages and skips private/directed/redacted messages", () => {
    const links = buildSwarmTaskMessageLinkMap(
      [
        {
          messageId: "m-1",
          kind: "evidence",
          fromAgentId: "a-1",
          fromRoleId: "backend",
          toAgentId: null,
          toRoleId: null,
          taskId: "task-1",
          toTaskId: null,
          body: "older public evidence",
          createdAtMs: 1_000,
        },
        {
          messageId: "m-2",
          kind: "blocker",
          fromAgentId: "a-1",
          fromRoleId: "backend",
          toAgentId: null,
          toRoleId: null,
          taskId: "task-1",
          toTaskId: null,
          body: "newer public blocker",
          createdAtMs: 2_000,
        },
        {
          messageId: "m-3-private",
          kind: "blocker",
          fromAgentId: "a-1",
          fromRoleId: "backend",
          toAgentId: "a-2",
          toRoleId: "frontend",
          taskId: "task-1",
          toTaskId: "task-2",
          body: "newest direct private message",
          createdAtMs: 3_500,
        },
        {
          messageId: "m-4-contract",
          kind: "contract",
          fromAgentId: "a-1",
          fromRoleId: "backend",
          toAgentId: null,
          toRoleId: null,
          taskId: "task-1",
          toTaskId: null,
          body: "contract body",
          createdAtMs: 4_000,
        },
        {
          messageId: "m-5-redacted",
          kind: "finding",
          fromAgentId: "a-1",
          fromRoleId: "backend",
          toAgentId: null,
          toRoleId: null,
          taskId: "task-1",
          toTaskId: null,
          body: "[PRIVATE_MESSAGE]",
          createdAtMs: 4_500,
        },
        {
          messageId: "m-6-private-only",
          kind: "blocker",
          fromAgentId: "a-1",
          fromRoleId: "backend",
          toAgentId: "a-2",
          toRoleId: null,
          taskId: "task-private-only",
          toTaskId: null,
          body: "private only",
          createdAtMs: 5_000,
        },
      ],
      [
        {
          messageId: "m-1",
          revision: 1,
          audience: "scoped",
          toAgentIds: [],
          recipientCount: 0,
          recipientsTruncated: false,
        },
        {
          messageId: "m-2",
          revision: 2,
          audience: "scoped",
          toAgentIds: [],
          recipientCount: 0,
          recipientsTruncated: false,
        },
        {
          messageId: "m-3-private",
          revision: 3,
          audience: "direct",
          toAgentIds: ["a-2"],
          recipientCount: 1,
          recipientsTruncated: false,
        },
      ],
    );

    assert.deepEqual(links.get("task-1"), {
      count: 2,
      latestMessageId: "m-2",
    });
    assert.equal(links.get("task-2"), undefined);
    assert.equal(links.get("task-private-only"), undefined);
    assert.equal(links.get("task-missing"), undefined);
  });

  it("Wave 5B P1-6: canConsumeSwarmDashboardRetarget defers deep-link consumption until root resolution and initial scope settle", () => {
    const memberRetarget = resolveSwarmDashboardRetarget(
      DEFAULT_SWARM_DASHBOARD_TAB_STATE,
      { memberId: "agent-fe-1" },
    );
    const taskRetarget = resolveSwarmDashboardRetarget(
      DEFAULT_SWARM_DASHBOARD_TAB_STATE,
      { taskId: "task-1" },
    );
    const messageRetarget = resolveSwarmDashboardRetarget(
      DEFAULT_SWARM_DASHBOARD_TAB_STATE,
      { messageId: "msg-1" },
    );

    // While root is still resolving -> MUST NOT consume deep link yet
    assert.equal(
      canConsumeSwarmDashboardRetarget({
        resolved: memberRetarget,
        rootStatus: "loading",
        hasController: false,
        snapshotLoading: true,
        hasBoard: false,
        emptyRun: false,
        directoryRevoked: false,
        scopeKey: null,
      }),
      false,
    );

    // Even after root resolves, while initial snapshot is still loading (before scopeKey settles) -> defer
    assert.equal(
      canConsumeSwarmDashboardRetarget({
        resolved: messageRetarget,
        rootStatus: "resolved",
        hasController: true,
        snapshotLoading: true,
        hasBoard: false,
        emptyRun: false,
        directoryRevoked: false,
        scopeKey: null,
      }),
      false,
    );

    // Authoritative empty run settled -> memberId deep link CAN be consumed, taskId still waits for board
    assert.equal(
      canConsumeSwarmDashboardRetarget({
        resolved: memberRetarget,
        rootStatus: "resolved",
        hasController: true,
        snapshotLoading: false,
        hasBoard: false,
        emptyRun: true,
        directoryRevoked: false,
        scopeKey: '["h","ws","cmd",null,0]',
      }),
      true,
    );
    assert.equal(
      canConsumeSwarmDashboardRetarget({
        resolved: taskRetarget,
        rootStatus: "resolved",
        hasController: true,
        snapshotLoading: false,
        hasBoard: false,
        emptyRun: true,
        directoryRevoked: false,
        scopeKey: '["h","ws","cmd",null,0]',
      }),
      false,
    );

    // Board loaded -> taskId & messageId deep links CAN be consumed
    assert.equal(
      canConsumeSwarmDashboardRetarget({
        resolved: taskRetarget,
        rootStatus: "resolved",
        hasController: true,
        snapshotLoading: false,
        hasBoard: true,
        emptyRun: false,
        directoryRevoked: false,
        scopeKey: '["h","ws","cmd","run-1",1]',
      }),
      true,
    );
  });

  it("Wave 6B R2-2-P1-4: v1 dashboard missing IDs fail closed even when truncated=true, and isSwarmTaskOwnerInteractive gates Pressable rendering", () => {
    const truncatedDashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: "run-1",
      generation: 1,
      revision: 7,
      directoryComplete: true,
      truncated: true,
      membersTotal: 1,
      otherAgentsTotal: 0,
      members: [
        {
          agentId: "member-live",
          roleId: "backend",
          roleKind: "worker",
          parentAgentId: null,
          taskId: "task-1",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-live",
          navigable: true,
        },
      ],
      otherAgents: [],
      messageRoutes: [],
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: true,
      },
    };

    // Removed owner absent from v1 dashboard MUST fail closed even when dashboard.truncated === true
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "removed-owner",
        directoryRevoked: false,
        dashboard: truncatedDashboard,
        fallbackOwnerNavigable: true,
        fallbackWorkspaceId: "ws-live",
      }),
      { navigable: false, workspaceId: null },
    );
    // Also fail closed when directoryComplete === false on v1 dashboard
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "removed-owner",
        directoryRevoked: false,
        dashboard: { ...truncatedDashboard, directoryComplete: false },
        fallbackOwnerNavigable: true,
        fallbackWorkspaceId: "ws-live",
      }),
      { navigable: false, workspaceId: null },
    );
    // Present member still navigable
    assert.deepEqual(
      resolveSwarmAgentNavigation({
        agentId: "member-live",
        directoryRevoked: false,
        dashboard: truncatedDashboard,
        fallbackOwnerNavigable: false,
        fallbackWorkspaceId: null,
      }),
      { navigable: true, workspaceId: "ws-live" },
    );

    // Non-navigable owner or missing navigation callbacks -> static tag (NOT interactive)
    assert.equal(
      isSwarmTaskOwnerInteractive({
        ownerAgentId: "removed-owner",
        ownerNavigable: false,
        crossWorkspace: false,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      false,
    );
    assert.equal(
      isSwarmTaskOwnerInteractive({
        ownerAgentId: "member-live",
        ownerNavigable: true,
        crossWorkspace: false,
        hasOpenAgent: false,
        hasOpenWorkspace: false,
        hasWorkspaceLayoutOpen: false,
      }),
      false,
    );
    assert.equal(
      isSwarmTaskOwnerInteractive({
        ownerAgentId: "member-live",
        ownerNavigable: true,
        crossWorkspace: false,
        hasOpenAgent: true,
        hasOpenWorkspace: false,
        hasWorkspaceLayoutOpen: false,
      }),
      true,
    );
  });

  it("Wave 6B R2-2-P1-6: never consumes memberId, messageId, or focusContractKey deep links while directoryRevoked === true", () => {
    const memberRetarget = resolveSwarmDashboardRetarget(
      DEFAULT_SWARM_DASHBOARD_TAB_STATE,
      { memberId: "agent-fe-1" },
    );
    const messageRetarget = resolveSwarmDashboardRetarget(
      DEFAULT_SWARM_DASHBOARD_TAB_STATE,
      { messageId: "msg-42" },
    );
    const contractRetarget = resolveSwarmDashboardRetarget(
      DEFAULT_SWARM_DASHBOARD_TAB_STATE,
      { contractKey: "api-v2", contractVersion: 3 },
    );

    for (const resolved of [memberRetarget, messageRetarget, contractRetarget]) {
      assert.equal(
        canConsumeSwarmDashboardRetarget({
          resolved,
          rootStatus: "resolved",
          hasController: true,
          snapshotLoading: false,
          hasBoard: false,
          emptyRun: false,
          directoryRevoked: true,
          scopeKey: '["h","ws","cmd",null,0]',
        }),
        false,
        "deep link must stay pending while directoryRevoked === true",
      );
      // Once permission recovers and board settles, the same revision consumes cleanly
      assert.equal(
        canConsumeSwarmDashboardRetarget({
          resolved,
          rootStatus: "resolved",
          hasController: true,
          snapshotLoading: false,
          hasBoard: true,
          emptyRun: false,
          directoryRevoked: false,
          scopeKey: '["h","ws","cmd","run-1",1]',
        }),
        true,
      );
    }
  });

  it("Wave 6B R2-2-P2-1 & P2-3: resolves revoked priority, liveBadge directory reconnecting state, and degradation notices accurately", () => {
    // Revoked takes precedence over loading and error branches
    assert.equal(
      resolveSwarmDashboardRenderBranch({
        directoryRevoked: true,
        loading: true,
        hasError: true,
        hasBoard: false,
        emptyRun: false,
      }),
      "shell",
    );
    assert.equal(
      resolveSwarmDashboardRenderBranch({
        directoryRevoked: false,
        loading: false,
        hasError: true,
        hasBoard: false,
        emptyRun: false,
      }),
      "error",
    );

    // Revoked badge uses dedicated dashboard.revokedBadge
    assert.deepEqual(
      resolveSwarmDashboardLiveBadge({
        directoryRevoked: true,
        needsResync: false,
        subscriptionState: "connected",
        syncing: false,
        latestEventSeq: 1,
        consumedSeq: 1,
        error: null,
        subscribed: true,
        isLegacyServer: false,
        directorySubscriptionSupported: true,
        directorySubscriptionDegraded: false,
        directorySubscriptionState: "disconnected",
      }),
      { tone: "danger", labelKey: "dashboard.revokedBadge" },
    );

    // Run live + directory subscription disconnected/reconnecting -> directoryReconnectingBadge (NOT liveConnected!)
    assert.deepEqual(
      resolveSwarmDashboardLiveBadge({
        directoryRevoked: false,
        needsResync: false,
        subscriptionState: "connected",
        syncing: false,
        latestEventSeq: 2,
        consumedSeq: 2,
        error: null,
        subscribed: true,
        isLegacyServer: false,
        directorySubscriptionSupported: true,
        directorySubscriptionDegraded: false,
        directorySubscriptionState: "reconnecting",
      }),
      { tone: "warning", labelKey: "dashboard.directoryReconnectingBadge" },
    );

    // Run live + directory subscription connected -> liveConnected
    assert.deepEqual(
      resolveSwarmDashboardLiveBadge({
        directoryRevoked: false,
        needsResync: false,
        subscriptionState: "connected",
        syncing: false,
        latestEventSeq: 2,
        consumedSeq: 2,
        error: null,
        subscribed: true,
        isLegacyServer: false,
        directorySubscriptionSupported: true,
        directorySubscriptionDegraded: false,
        directorySubscriptionState: "connected",
      }),
      { tone: "success", labelKey: "dashboard.liveConnected" },
    );

    // Projection degradation & directory subscription degradation both surface notices on v1 servers
    assert.deepEqual(
      resolveSwarmDashboardDegradationNotices({
        directoryRevoked: false,
        isLegacyServer: false,
        projectionDegraded: true,
        directorySubscriptionDegraded: true,
        hasDashboard: false,
        directoryComplete: true,
        truncated: false,
      }),
      {
        showProjectionDegradedNotice: true,
        showDirectorySubscriptionDegradedNotice: true,
        showDirectoryIncompleteNotice: false,
        showProjectionTruncatedNotice: false,
      },
    );
  });

  it("Wave 6B R2-2-P2-4: replays synchronous render-before-effect scope switch and blocks stale Brief receipts and task scroll timers", () => {
    const controllerA = { id: "ctrl-A" };
    const controllerB = { id: "ctrl-B" };
    const guard = createSwarmDashboardScopeGuard<{ readonly id: string }>();

    // Render A
    assert.equal(guard.syncRender('["h","ws","cmd","run-A",1]', controllerA), false);
    const briefCaptureA = guard.capture();
    const scrollTimerCaptureA = guard.capture();
    assert.equal(guard.isCurrent(briefCaptureA), true);

    // Synchronously render B BEFORE any passive useEffect runs
    const changed = guard.syncRender('["h","ws","cmd","run-B",2]', controllerB);
    assert.equal(changed, true);

    // Stale Brief receipt from A and pending scroll retry timer from A arrive in this window -> BOTH rejected
    assert.equal(guard.isCurrent(briefCaptureA), false);
    assert.equal(guard.isCurrent(scrollTimerCaptureA), false);

    // New capture on B is valid
    const captureB = guard.capture();
    assert.equal(guard.isCurrent(captureB), true);

    // Unmount invalidates B too
    guard.invalidate();
    assert.equal(guard.isCurrent(captureB), false);
  });

  it("Wave 6B R2-2-P2-5: clears cached presence rect immediately on scope switch and never registers A's rect under B", () => {
    const registry = createSwarmDashboardPresenceRegistry();
    const tracker = createSwarmDashboardPresenceTracker();
    const instanceId = "swarm-dashboard-inst-1";

    // Measure A -> x=600 registered under ws-A / cmd-A
    tracker.syncScope({
      scopeKey: "h:ws-A:tab-1:cmd-A:scope-A",
      registry,
      instanceId,
    });
    const measureA = tracker.beginMeasure({
      workspaceId: "ws-A",
      tabId: "tab-1",
      rootCommanderId: "cmd-A",
      registry,
      instanceId,
    });
    assert.equal(measureA.commit({ x: 600, y: 40, width: 480, height: 700 }), true);
    assert.equal(registry.getWorkspaceEntries("ws-A")[0]?.rect?.x, 600);

    // Start another async measure on A that will resolve late
    const lateMeasureA = tracker.beginMeasure({
      workspaceId: "ws-A",
      tabId: "tab-1",
      rootCommanderId: "cmd-A",
      registry,
      instanceId,
    });

    // Switch to B before B measures -> cached rect cleared & old entry removed immediately
    assert.equal(
      tracker.syncScope({
        scopeKey: "h:ws-B:tab-1:cmd-B:scope-B",
        registry,
        instanceId,
      }),
      true,
    );
    assert.equal(tracker.getLastMeasuredRect(), null);
    assert.equal(registry.getWorkspaceEntries("ws-A").length, 0);
    assert.equal(registry.getWorkspaceEntries("ws-B").length, 0);

    // Late A callback arrives after switch -> strictly ignored!
    assert.equal(
      lateMeasureA.commit({ x: 600, y: 40, width: 480, height: 700 }),
      false,
    );
    assert.equal(registry.getWorkspaceEntries("ws-B").length, 0);

    // Fresh measurement on B arrives -> now published under B with x=120
    const measureB = tracker.beginMeasure({
      workspaceId: "ws-B",
      tabId: "tab-1",
      rootCommanderId: "cmd-B",
      registry,
      instanceId,
    });
    assert.equal(measureB.commit({ x: 120, y: 40, width: 480, height: 700 }), true);
    assert.equal(registry.getWorkspaceEntries("ws-B")[0]?.rect?.x, 120);

    tracker.dispose(registry, instanceId);
    assert.equal(registry.getWorkspaceEntries("ws-B").length, 0);
  });

  it("Wave 7B R3-2-P1-2: resolveSwarmFileClaimOwnerNavigation enforces v1 directory fail-closed semantics and uses resolved directory workspaceId", () => {
    const dashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: "run-1",
      generation: 1,
      revision: 9,
      directoryComplete: true,
      truncated: true,
      membersTotal: 1,
      otherAgentsTotal: 0,
      members: [
        {
          agentId: "agent-live",
          roleId: "frontend",
          roleKind: "worker",
          parentAgentId: "cmd-root",
          taskId: "task-2",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-live",
          navigable: true,
        },
      ],
      otherAgents: [],
      messageRoutes: [],
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    };

    // Owner absent from v1 directory MUST fail closed even with claimWorkspaceId + truncated=true
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-removed",
        claimWorkspaceId: "ws-1",
        currentWorkspaceId: "ws-1",
        directoryRevoked: false,
        dashboard,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      { navigable: false, workspaceId: null, crossWorkspace: false },
    );

    // Owner present in v1 directory resolves to directory workspaceId (ws-live), not stale claimWorkspaceId
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-live",
        claimWorkspaceId: "ws-stale",
        currentWorkspaceId: "ws-1",
        directoryRevoked: false,
        dashboard,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      { navigable: true, workspaceId: "ws-live", crossWorkspace: true },
    );

    // Revoked directory MUST fail closed even for present member
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-live",
        claimWorkspaceId: "ws-live",
        currentWorkspaceId: "ws-live",
        directoryRevoked: true,
        dashboard,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      { navigable: false, workspaceId: null, crossWorkspace: false },
    );

    // Present member without any navigation capability -> non-interactive
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-live",
        claimWorkspaceId: "ws-live",
        currentWorkspaceId: "ws-live",
        directoryRevoked: false,
        dashboard,
        hasOpenAgent: false,
        hasOpenWorkspace: false,
        hasWorkspaceLayoutOpen: false,
      }),
      { navigable: false, workspaceId: null, crossWorkspace: false },
    );
  });

  it("Wave 7B R3-2-P2-2: computeDashboardContractScrollY sums narrow Overview + side panels + collaboration + card Y offsets and waits until all are finite", () => {
    const contracts = [
      {
        contractKey: "auth-api",
        version: 1,
        status: "accepted" as const,
        breaking: false,
        summary: "Auth v1",
        taskId: "task-1",
        updatedAtMs: 1_000,
      },
      {
        contractKey: "payments-api",
        version: 2,
        status: "proposed" as const,
        breaking: true,
        summary: "Payments v2",
        taskId: "task-2",
        updatedAtMs: 2_000,
      },
    ];
    const cardOffsets = new Map<string, number>([
      [buildSwarmContractOffsetKey("payments-api", 2), 254],
    ]);

    // Missing narrowOverviewOffsetY -> returns null (stays pending)
    assert.equal(
      computeDashboardContractScrollY({
        target: { contractKey: "payments-api", version: 2 },
        contracts,
        narrowOverviewOffsetY: null,
        sideSectionOffsetY: 540,
        collaborationOffsetY: 44,
        cardOffsetsInCollaboration: cardOffsets,
      }),
      null,
    );

    // All offsets finite -> returns exact summed offset minus 16px top padding
    assert.equal(
      computeDashboardContractScrollY({
        target: { contractKey: "payments-api", version: 2 },
        contracts,
        narrowOverviewOffsetY: 120,
        sideSectionOffsetY: 540,
        collaborationOffsetY: 44,
        cardOffsetsInCollaboration: cardOffsets,
      }),
      120 + 540 + 44 + 254 - 16,
    );

    // Wildcard version (null) matches by contractKey
    assert.equal(
      computeDashboardContractScrollY({
        target: { contractKey: "payments-api", version: null },
        contracts,
        narrowOverviewOffsetY: 100,
        sideSectionOffsetY: 400,
        collaborationOffsetY: 40,
        cardOffsetsInCollaboration: cardOffsets,
      }),
      100 + 400 + 40 + 254 - 16,
    );
  });

  it("Wave 8B R4-2-P1-2: resolveSwarmFileClaimOwnerNavigation fails closed on v1 server when dashboard is null, and only falls back on legacy servers", () => {
    // Default (isLegacyServer omitted -> false) with dashboard: null MUST fail closed
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-1",
        claimWorkspaceId: "ws-claim",
        currentWorkspaceId: "ws-claim",
        directoryRevoked: false,
        dashboard: null,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      { navigable: false, workspaceId: null, crossWorkspace: false },
    );

    // Explicit v1 server (isLegacyServer: false) with dashboard: null MUST fail closed
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-1",
        claimWorkspaceId: "ws-claim",
        currentWorkspaceId: "ws-claim",
        directoryRevoked: false,
        dashboard: null,
        isLegacyServer: false,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      { navigable: false, workspaceId: null, crossWorkspace: false },
    );

    // Legacy server (isLegacyServer: true) with dashboard: null retains fallback to claimWorkspaceId
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-1",
        claimWorkspaceId: "ws-claim",
        currentWorkspaceId: "ws-claim",
        directoryRevoked: false,
        dashboard: null,
        isLegacyServer: true,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      { navigable: true, workspaceId: "ws-claim", crossWorkspace: false },
    );

    // Even legacy server fails closed if directoryRevoked is true
    assert.deepEqual(
      resolveSwarmFileClaimOwnerNavigation({
        ownerAgentId: "agent-1",
        claimWorkspaceId: "ws-claim",
        currentWorkspaceId: "ws-claim",
        directoryRevoked: true,
        dashboard: null,
        isLegacyServer: true,
        hasOpenAgent: true,
        hasOpenWorkspace: true,
        hasWorkspaceLayoutOpen: true,
      }),
      { navigable: false, workspaceId: null, crossWorkspace: false },
    );
  });
});

function makePoolWorker(
  overrides: Partial<SwarmPoolWorkerSummary> = {},
): SwarmPoolWorkerSummary {
  return {
    workerId: "worker-1",
    agentId: "agent-worker-1",
    roleId: "backend",
    provider: "codex",
    workspaceId: "ws-1",
    state: "idle",
    currentClaimId: null,
    currentTaskId: null,
    completedCount: 0,
    lastActiveAtMs: 1_700_000_000_000,
    idleSinceMs: null,
    retireRequested: false,
    ...overrides,
  };
}

function makePool(
  overrides: Partial<SwarmPoolProjection> = {},
): SwarmPoolProjection {
  return {
    poolProjectionVersion: 1,
    poolVersion: 4,
    desiredByRole: { backend: 3, qa: 2 },
    workerSummaries: [makePoolWorker()],
    queueSummary: {
      ready: 1,
      waitingDependency: 1,
      waitingResource: 0,
      waitingRoleCapacity: 0,
      waitingApproval: 1,
      pendingProposals: 1,
    },
    coParticipationEdges: [
      {
        fromAgentId: "agent-worker-1",
        toAgentId: "agent-worker-2",
        taskId: "task-shared",
        claimIds: ["claim-1", "claim-2"],
      },
    ],
    ...overrides,
  };
}

const SHARED_TASK: WorkspaceSwarmTaskSummary = {
  taskId: "task-shared",
  parentTaskId: null,
  roleId: "backend",
  title: "Review the storage design",
  status: "in_progress",
  ownerAgentId: null,
  ownerRoleId: null,
  dependsOn: [],
  isolation: "inherit",
  workspaceId: null,
  branchName: null,
  allowLeadSpawn: false,
  waitingOn: null,
  integrationStatus: "none",
  updatedAtMs: 1_700_000_000_000,
  version: 3,
  claimMode: "collaborative",
  participants: [
    {
      claimId: "claim-2",
      workerId: "worker-2",
      agentId: "agent-worker-2",
      roleId: "qa",
      status: "submitted",
      updatedAtMs: 1_700_000_000_000,
    },
  ],
};

/** A v0.21 board. Spread a pool into `overrides` for a v0.22 one. */
function makeRunBoard(
  overrides: Partial<WorkspaceSwarmBoardSummary> = {},
): WorkspaceSwarmBoardSummary {
  return {
    runId: "run-1",
    generation: 1,
    status: "active",
    revision: 5,
    eventSeq: 5,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 6,
      totalRunning: 1,
      totalStandby: 0,
      totalReserved: 0,
      totalPendingWakeup: 0,
      totalAvailableSlots: 5,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    },
    counts: {
      total: 12,
      pending: 3,
      claimed: 1,
      inProgress: 2,
      blocked: 1,
      done: 4,
      failed: 1,
      cancelled: 0,
    },
    tasks: [SHARED_TASK],
    recentMessages: [],
    watchdog: {
      evaluatedAtMs: 1_700_000_000_000,
      warnings: [],
      warningCount: 0,
      errorCount: 0,
      nextDeadlineMs: null,
      bottleneckReason: "none",
      recommendedAction: "none",
    },
    ...overrides,
  };
}

function makeRunDelta(
  overrides: Partial<SwarmChangesOutput> = {},
): SwarmChangesOutput {
  return {
    ok: true,
    runId: "run-1",
    generation: 1,
    revision: 6,
    eventSeq: 6,
    events: [],
    nextAfterSeq: 6,
    hasMore: false,
    needsResync: false,
    tasks: [],
    changedSections: [],
    ...overrides,
  };
}

describe("v0.22.0 W4B: worker pool projection model", () => {
  it("uses fixtures the wire schema accepts", () => {
    WorkspaceSwarmBoardSummarySchema.parse(makeRunBoard());
    WorkspaceSwarmBoardSummarySchema.parse(makeRunBoard(makePool()));
  });

  it("replaces the pool with a complete projection, including edges it leaves out", () => {
    const { coParticipationEdges, ...withoutEdges } = makePool({
      poolVersion: 5,
      desiredByRole: { backend: 1 },
      workerSummaries: [],
    });
    assert.ok(coParticipationEdges);

    const merged = mergeSwarmPoolIntoBoard(
      makeRunBoard(makePool()),
      withoutEdges,
    );

    assert.deepEqual(readSwarmPoolProjection(merged), withoutEdges);
    assert.equal(merged.revision, 5);
    assert.deepEqual(merged.tasks, [SHARED_TASK]);
  });

  it("changes only the fields a partial projection carries", () => {
    const pool = makePool();
    const queueSummary = { ...pool.queueSummary, ready: 0, waitingResource: 1 };

    const merged = mergeSwarmPoolIntoBoard(makeRunBoard(pool), {
      poolVersion: 5,
      queueSummary,
    });

    assert.deepEqual(readSwarmPoolProjection(merged), {
      ...pool,
      poolVersion: 5,
      queueSummary,
    });
  });

  it("ignores an older pool version but accepts an equal one, since workers change state without a new version", () => {
    const board = makeRunBoard(makePool({ poolVersion: 4 }));
    const busy = [
      makePoolWorker({
        state: "working",
        currentClaimId: "claim-1",
        currentTaskId: "task-shared",
      }),
    ];

    assert.equal(
      mergeSwarmPoolIntoBoard(
        board,
        makePool({ poolVersion: 3, workerSummaries: busy }),
      ),
      board,
    );
    assert.deepEqual(
      mergeSwarmPoolIntoBoard(
        board,
        makePool({ poolVersion: 4, workerSummaries: busy }),
      ).workerSummaries,
      busy,
    );
  });

  it("adds nothing to a board from a server without the pool", () => {
    const board = makeRunBoard();

    assert.equal(mergeSwarmPoolIntoBoard(board, null), board);
    assert.equal(mergeSwarmPoolIntoBoard(board, undefined), board);
    assert.equal(mergeSwarmPoolIntoBoard(board, makeRunDelta()), board);

    const next = applySwarmChangesToBoard(board, makeRunDelta());
    assert.ok(next);
    assert.deepEqual(
      Object.keys(makePool()).filter((field) => Object.hasOwn(next, field)),
      [],
    );
  });

  it("applySwarmChangesToBoard moves the pool with its delta, and leaves it alone when the delta is stale", () => {
    const board = makeRunBoard(makePool());
    const newer = makePool({ poolVersion: 5, desiredByRole: { backend: 6 } });

    const merged = applySwarmChangesToBoard(board, makeRunDelta(newer));
    assert.deepEqual(readSwarmPoolProjection(merged), newer);
    assert.equal(merged?.revision, 6);

    // A delta that has nothing to say about the pool keeps the current one.
    assert.deepEqual(
      readSwarmPoolProjection(applySwarmChangesToBoard(board, makeRunDelta())),
      makePool(),
    );
    // Both the older revision and the other run carry a higher pool version.
    assert.equal(
      applySwarmChangesToBoard(board, makeRunDelta({ ...newer, revision: 4 })),
      board,
    );
    assert.equal(
      applySwarmChangesToBoard(
        board,
        makeRunDelta({ ...newer, runId: "run-2" }),
      ),
      board,
    );
  });

  it("reads a pool only when every required field is there", () => {
    const pool = makePool();
    assert.deepEqual(readSwarmPoolProjection(makeRunBoard(pool)), pool);
    assert.equal(readSwarmPoolProjection(null), null);
    assert.equal(readSwarmPoolProjection(makeRunBoard()), null);

    for (const field of [
      "poolProjectionVersion",
      "poolVersion",
      "desiredByRole",
      "workerSummaries",
      "queueSummary",
    ] as const) {
      assert.equal(
        readSwarmPoolProjection({ ...pool, [field]: undefined }),
        null,
        `${field} is required`,
      );
    }
    // Zero is a valid version and must not read as missing.
    assert.equal(
      readSwarmPoolProjection(makePool({ poolVersion: 0 }))?.poolVersion,
      0,
    );
  });

  it("summarizes tasks, target headcount, working and idle workers, and proposals", () => {
    const states = [
      "provisioning",
      "opening",
      "idle",
      "idle",
      "assigned",
      "working",
      "working",
      "blocked",
      "paused",
      "retiring",
      "retired",
      "unknown",
    ] as const;
    const pool = makePool({
      workerSummaries: states.map((state, index) =>
        makePoolWorker({ workerId: `worker-${index}`, state }),
      ),
    });

    assert.deepEqual(buildSwarmPoolMetrics(makeRunBoard(), pool), {
      totalTasks: 12,
      doneTasks: 4,
      blockedTasks: 1,
      pendingTasks: 3,
      desiredWorkers: 5,
      workingWorkers: 3,
      idleWorkers: 2,
      stoppedWorkers: 0,
      pendingProposals: 1,
    });
  });

  it("counts a stopped worker only as stopped, whatever state the server still reports", () => {
    const countWorkers = (
      state: SwarmPoolWorkerSummary["state"],
      pauseReason: string,
    ) => {
      const metrics = buildSwarmPoolMetrics(
        makeRunBoard(),
        makePool({ workerSummaries: [makePoolWorker({ state, pauseReason })] }),
      );
      return [
        metrics?.workingWorkers,
        metrics?.idleWorkers,
        metrics?.stoppedWorkers,
      ];
    };

    for (const pauseReason of ["turn_failed", "user_canceled", "closed"]) {
      for (const state of PoolWorkerStateSchema.options) {
        const isLeaving = state === "retiring" || state === "retired";
        assert.deepEqual(
          countWorkers(state, pauseReason),
          [0, 0, isLeaving ? 0 : 1],
          `${state} with ${pauseReason}`,
        );
      }
    }
    for (const pauseReason of [
      "circuit_breaker",
      "MODE_CEILING_UNVERIFIED",
      "SETTINGS_CHANGED",
      "BRAND_NEW_CODE",
    ]) {
      assert.deepEqual(countWorkers("working", pauseReason), [1, 0, 0]);
      assert.deepEqual(countWorkers("idle", pauseReason), [0, 1, 0]);
    }
  });

  it("puts the code of a wake event into words, and leaves any other summary as it is", () => {
    const wordingOf = (summary: string | null) =>
      describePeerWakeSummary(summary, (key) => key);

    for (const code of [
      ...SwarmDeliveryStateSchema.shape.pausedReason.unwrap().options,
      ...SwarmParentAlertKindSchema.options.map((kind) => kind.toUpperCase()),
    ]) {
      assert.match(
        wordingOf(code) ?? "",
        /^events\.wakeDetail\.(?!unknown$)/,
        `${code} needs wording of its own`,
      );
    }
    // A pause is about the recipient, an alert about the sender.
    assert.equal(
      wordingOf("turn_failed"),
      "events.wakeDetail.recipientTurnFailed",
    );
    assert.equal(wordingOf("TURN_FAILED"), "events.wakeDetail.senderTurnFailed");

    assert.equal(wordingOf("BRAND_NEW_CODE"), "events.wakeDetail.unknown");
    assert.equal(wordingOf("Please review"), "Please review");
    // The delivery status already says that these were accepted.
    for (const summary of [null, "", "ACCEPTED"]) {
      assert.equal(wordingOf(summary), null);
    }
  });

  it("has no pool metrics without a pool, and zero tasks before the first run", () => {
    assert.equal(buildSwarmPoolMetrics(makeRunBoard(), null), null);
    assert.equal(buildSwarmPoolMetrics(null, undefined), null);

    const metrics = buildSwarmPoolMetrics(
      null,
      makePool({ desiredByRole: {} }),
    );
    assert.equal(metrics?.totalTasks, 0);
    assert.equal(metrics?.pendingTasks, 0);
    assert.equal(metrics?.desiredWorkers, 0);
  });

  it("creates unique operation IDs that both write RPCs accept", () => {
    const ids = Array.from({ length: 50 }, () => createSwarmPoolOperationId());
    assert.equal(new Set(ids).size, ids.length);

    const scope = {
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      operationId: ids[0],
      expectedVersion: 3,
      taskId: "task-shared",
    };
    assert.equal(
      swarmPoolMutateInputSchema.safeParse({ ...scope, action: "cancel_task" })
        .success,
      true,
    );
    assert.equal(
      swarmPoolDecideInputSchema.safeParse({
        ...scope,
        decision: "approve_task",
      }).success,
      true,
    );
  });

  it("names workers and participants that own no task and are missing from the directory", () => {
    const board = makeRunBoard(makePool());

    const labels = buildSwarmDashboardAgentLabelMap(
      board,
      [],
      new Map([["agent-worker-2", "[qa] Storage review"]]),
    );
    assert.equal(labels.get("agent-worker-1"), "backend · agent-worker-1");
    assert.equal(labels.get("agent-worker-2"), "qa · Storage review");

    // Otherwise an authoritative reload would drop the titles of idle workers.
    const referenced = collectReferencedSwarmAgentIds(board);
    assert.equal(referenced.has("agent-worker-1"), true);
    assert.equal(referenced.has("agent-worker-2"), true);
  });

  it("keeps the four tabs, tab state v2 and the 560 / 960 breakpoints", () => {
    assert.deepEqual(SWARM_DASHBOARD_TABS, [
      "overview",
      "board",
      "members",
      "graph",
    ]);
    assert.equal(SWARM_DASHBOARD_STATE_VERSION, 2);
    const saved = {
      version: 2,
      activeTab: "members",
      sideRailTab: "activity",
      taskFilter: "blocked",
      doneExpanded: true,
    } as const;
    assert.deepEqual(normalizeSwarmDashboardTabState(saved), saved);

    assert.equal(classifySwarmDashboardLayout(559), "narrow");
    assert.equal(classifySwarmDashboardLayout(560), "medium");
    assert.equal(classifySwarmDashboardLayout(959), "medium");
    assert.equal(classifySwarmDashboardLayout(960), "wide");
    assert.equal(classifySwarmDashboardLayout(960, true), "narrow");
  });
});
