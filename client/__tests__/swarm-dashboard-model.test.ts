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
  buildSwarmBriefDecisionInput,
  classifySwarmUpdateEvent,
  computeDashboardTaskScrollY,
  createSwarmBriefOperationId,
  pruneDashboardScrollOffsetsForFilter,
  resolvePanelTaskScrollOffset,
  SWARM_BRIEF_OPERATION_ID_LENGTH,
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
});
