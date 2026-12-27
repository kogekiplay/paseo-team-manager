import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  swarmBriefDecisionInputSchema,
  type WorkspaceSwarmBoardSummary,
} from "../../shared/contracts.ts";
import {
  createSwarmScrollReconciler,
  SWARM_SCROLL_RECONCILE_WINDOW_MS,
} from "../settings-layout-model.ts";
import {
  applyContractJumpToTabState,
  applySwarmChangesToBoard,
  buildPeerWakeDisplayModel,
  buildSwarmBriefDecisionInput,
  buildSwarmDashboardAgentLabelMap,
  classifySwarmUpdateEvent,
  computeDashboardTaskScrollY,
  createSwarmBriefOperationId,
  deduplicateSwarmAgentLabelMap,
  formatSwarmCollaborationMessageRoute,
  formatSwarmMessageRouteText,
  PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS,
  PEER_WAKE_REASON_LABEL_KEYS,
  pruneDashboardScrollOffsetsForFilter,
  resolvePanelTaskScrollOffset,
  SWARM_BRIEF_OPERATION_ID_LENGTH,
  SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS,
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

  it("R2-P2-2: applyContractJumpToTabState switches BOTH activeTab and sideRailTab to collaboration unconditionally for narrow (<960) desktop widths", () => {
    const initial = {
      activeTab: "board" as const,
      sideRailTab: "activity" as const,
      taskFilter: "all" as const,
      doneExpanded: false,
    };

    const next = applyContractJumpToTabState(initial);
    assert.equal(next.activeTab, "collaboration");
    assert.equal(next.sideRailTab, "collaboration");
    assert.equal(next.taskFilter, "all");

    // Verify swarm-dashboard.tsx wires applyContractJumpToTabState for both click and param retargeting.
    const dashboardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard.tsx"),
      "utf8",
    );
    const matches = dashboardSrc.match(/applyContractJumpToTabState\(/g) ?? [];
    assert.ok(
      matches.length >= 2,
      "swarm-dashboard.tsx must use applyContractJumpToTabState in both handleJumpToContract and retarget effect",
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
