import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createUseTranslation } from "./helpers/app.ts";
import { sampleWorkspace } from "./helpers/samples.ts";
import { collectNodesByPredicate as nodes, press, textContent, type VNode } from "./helpers/renderer.ts";
import { act, createRenderer, settle as flushReact } from "./helpers/renderer.ts";
import { evaluateTsx } from "./helpers/loader.ts";
import * as contractsModule from "../../shared/contracts.ts";
import type {
  SwarmBoardDetailInput,
  SwarmBoardDetailOutput,
  SwarmEvent,
  SwarmPoolProjection,
  SwarmPoolWorkerSummary,
  SwarmTaskParticipantSummary,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmFileClaimSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
  WorkspaceTeamAgent,
  WorkspaceTeamStateOutput,
} from "../../shared/contracts.ts";
import * as iconModule from "../../shared/icon.ts";
import * as policyModule from "../../shared/policy.ts";
import * as settingsModule from "../../shared/settings.ts";
import { SwarmEventKindSchema } from "../../shared/swarm-events.ts";
import { SwarmWarningKindSchema } from "../../shared/swarm-watchdog.ts";
import * as accentTextModule from "../accent-text.ts";
import * as settingsLayoutModelModule from "../settings-layout-model.ts";
import {
  buildSwarmHierarchyTree,
  createComposerSwarmPillPressHandler,
  deriveComposerSwarmPillView,
  deriveSwarmAuthoritativeCapacityView,
  deriveSwarmWatchdogBanner,
  shouldSubscribeSwarmUpdates,
  SWARM_PANEL_SUBTABS,
} from "../settings-layout-model.ts";
import * as stableDataModule from "../stable-data.ts";
import * as stableHooksModule from "../stable-hooks.ts";
import * as swarmModeModule from "../../shared/swarm-mode.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import * as swarmBoardModelModule from "../swarm-board-model.ts";
import type * as SwarmCollaborationModule from "../swarm-collaboration.tsx";
import * as swarmDashboardModelModule from "../swarm-dashboard-model.ts";
import type * as SwarmEventDrawerModule from "../swarm-event-drawer.tsx";
import * as swarmTaskModelModule from "../swarm-task-model.ts";
import type * as SwarmPanelSectionModule from "../swarm-panel-section.tsx";
import type * as TeamPanelModule from "../team-panel.tsx";
import * as teamStateModule from "../team-state.ts";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");

type PureSwarmPanelHelpers = Pick<
  typeof SwarmPanelSectionModule,
  | "SWARM_UPDATE_DEBOUNCE_MS"
  | "MAX_SWARM_FEED_DISPLAY"
  | "SWARM_BOARD_DETAIL_ERROR_FALLBACK"
  | "buildSwarmUpdateEventSignature"
  | "shouldRefreshFromSwarmUpdateEvent"
  | "createSwarmUpdateCoalescer"
  | "createSwarmUpdateCoalescerLifecycle"
  | "normalizeSwarmBoardDetailErrorCode"
  | "resolveSwarmBoardDetailErrorKey"
  | "createSwarmBoardDetailLoader"
  | "selectFresherSwarmBoard"
  | "shouldClearSwarmDetailCache"
  | "shouldAcceptSwarmDetailBoardUpdate"
  | "shouldTriggerSwarmDetailLoadOnExpand"
  | "resolveScopedEffectiveSwarmBoard"
  | "flattenSwarmHierarchyTree"
  | "orderSwarmTasksForDisplay"
  | "formatSwarmIntegrationDisplayStatus"
  | "orderSwarmFeedMessages"
  | "formatSwarmMessageTime"
  | "mergeSwarmPanelFeedItems"
  | "buildSwarmPanelAgentLabelMap"
  | "createSwarmPanelWakeFeedLoader"
>;

function loadPureSwarmPanelHelpers(): PureSwarmPanelHelpers {
  return createRenderer().load<PureSwarmPanelHelpers>("swarm-panel-section.tsx");
}

const {
  buildSwarmUpdateEventSignature,
  createSwarmBoardDetailLoader,
  createSwarmUpdateCoalescer,
  createSwarmUpdateCoalescerLifecycle,
  flattenSwarmHierarchyTree,
  formatSwarmIntegrationDisplayStatus,
  formatSwarmMessageTime,
  MAX_SWARM_FEED_DISPLAY,
  normalizeSwarmBoardDetailErrorCode,
  orderSwarmFeedMessages,
  orderSwarmTasksForDisplay,
  resolveScopedEffectiveSwarmBoard,
  resolveSwarmBoardDetailErrorKey,
  selectFresherSwarmBoard,
  shouldAcceptSwarmDetailBoardUpdate,
  shouldClearSwarmDetailCache,
  shouldRefreshFromSwarmUpdateEvent,
  shouldTriggerSwarmDetailLoadOnExpand,
  SWARM_UPDATE_DEBOUNCE_MS,
} = loadPureSwarmPanelHelpers();

function makeEvent(
  overrides: Partial<SwarmUpdatesEvent> = {},
): SwarmUpdatesEvent {
  return {
    rootCommanderId: "cmd-1",
    runId: "run-1",
    generation: 1,
    revision: 1,
    status: "active",
    reason: "board",
    warningCount: 0,
    errorCount: 0,
    totalAvailableSlots: 8,
    totalReserved: 1,
    updatedAtMs: 1_700_000_010_000,
    ...overrides,
  };
}

function makeBoard(
  overrides: Partial<WorkspaceSwarmBoardSummary> = {},
): WorkspaceSwarmBoardSummary {
  return {
    runId: "run-1",
    generation: 1,
    status: "active",
    revision: 5,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 16,
      totalRunning: 4,
      totalStandby: 1,
      totalReserved: 2,
      totalPendingWakeup: 1,
      totalAvailableSlots: 9,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    },
    counts: {
      total: 3,
      pending: 1,
      claimed: 0,
      inProgress: 1,
      blocked: 0,
      done: 1,
      failed: 0,
      cancelled: 0,
    },
    tasks: [],
    recentMessages: [],
    watchdog: {
      evaluatedAtMs: 1_700_000_050_000,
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

function makeAgent(
  overrides: Partial<WorkspaceTeamAgent> & { agentId: string },
): WorkspaceTeamAgent {
  return {
    title: overrides.agentId,
    roleId: null,
    presetId: "default-fullstack",
    parentAgentId: null,
    provider: "codex",
    model: "gpt-6.3-astra",
    modeId: null,
    thinkingOptionId: null,
    status: "running",
    isCommander: false,
    background: false,
    updatedAt: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> & { taskId: string },
): WorkspaceSwarmTaskSummary {
  return {
    parentTaskId: null,
    roleId: "backend",
    title: overrides.taskId,
    status: "pending",
    ownerAgentId: null,
    ownerRoleId: null,
    dependsOn: [],
    isolation: "inherit",
    workspaceId: null,
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    integrationStatus: "none",
    updatedAtMs: 1_700_000_010_000,
    version: 1,
    ...overrides,
  };
}

describe("v0.17.0 Wave 3C SwarmPanelSection & SwarmLiveUpdatesBridge logic", () => {
  it("enforces strict subscription gating for SwarmLiveUpdatesBridge", () => {
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      true,
    );
    // Fix #3 (#3 P1-4): when swarmActive is false, NEVER subscribe even if an old board is active/draining
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        swarmBoardStatus: "active",
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        swarmBoardStatus: "draining",
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    // Disabled team mode, hidden panel, completed board without active Swarm, or empty workspace -> false
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: false,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: false,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        swarmBoardStatus: "completed",
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "",
      }),
      false,
    );
  });

  it("filters cross-root events, deduplicates stale revisions, and coalesces bursts with a single timer", () => {
    // 1. Cross-root event is ignored
    const crossRoot = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({ rootCommanderId: "cmd-other" }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: null,
    });
    assert.equal(crossRoot.shouldRefresh, false);
    assert.equal(crossRoot.nextCursor, null);

    // 2. First matching event triggers refresh
    const first = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({ revision: 3, updatedAtMs: 1000, reason: "board" }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: null,
    });
    assert.equal(first.shouldRefresh, true);
    assert.equal(first.nextCursor?.revision, 3);

    // 3. Exact duplicate or older revision/timestamp is ignored
    const duplicate = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({ revision: 3, updatedAtMs: 1000, reason: "board" }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: first.nextCursor,
    });
    assert.equal(duplicate.shouldRefresh, false);

    const stale = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({ revision: 2, updatedAtMs: 900, reason: "board" }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: first.nextCursor,
    });
    assert.equal(stale.shouldRefresh, false);

    // 4. Same revision + timestamp with different reason (e.g. watchdog) triggers refresh
    const differentReason = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({ revision: 3, updatedAtMs: 1000, reason: "watchdog" }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: first.nextCursor,
    });
    assert.equal(differentReason.shouldRefresh, true);

    // 5. Reset/lifecycle event triggers refresh even if revision reset to 0
    const resetEvent = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        runId: null,
        generation: 2,
        revision: 0,
        updatedAtMs: 500,
        reason: "reset",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: differentReason.nextCursor,
    });
    assert.equal(resetEvent.shouldRefresh, true);

    // 6. Coalescer batches multiple burst events into a single debounced trigger and cancels on resetScope/dispose
    assert.equal(SWARM_UPDATE_DEBOUNCE_MS, 350);
    let triggers = 0;
    let scheduledFn: (() => void) | null = null;
    let scheduledDelay = -1;
    let clearedCount = 0;
    const fakeHandle = { id: 1 } as unknown as ReturnType<typeof setTimeout>;
    const coalescer = createSwarmUpdateCoalescer({
      debounceMs: 350,
      onTrigger: () => {
        triggers += 1;
      },
      setTimer: (fn, delay) => {
        scheduledFn = fn;
        scheduledDelay = delay;
        return fakeHandle;
      },
      clearTimer: () => {
        clearedCount += 1;
        scheduledFn = null;
      },
    });

    assert.equal(
      coalescer.push(makeEvent({ revision: 1, updatedAtMs: 100 }), "cmd-1"),
      true,
    );
    assert.equal(scheduledDelay, 350);
    assert.equal(coalescer.hasPending(), true);
    // Burst updates coalesce into the same pending timer
    assert.equal(
      coalescer.push(makeEvent({ revision: 2, updatedAtMs: 200 }), "cmd-1"),
      true,
    );
    assert.equal(
      coalescer.push(
        makeEvent({ rootCommanderId: "cmd-2", revision: 99, updatedAtMs: 999 }),
        "cmd-1",
      ),
      false,
    );
    assert.equal(triggers, 0);
    scheduledFn!();
    assert.equal(triggers, 1);
    assert.equal(coalescer.hasPending(), false);

    // Scope reset cancels pending timer, increments generation, and rejects stale generation events (#3 P2-1)
    const gen0 = coalescer.getGeneration();
    coalescer.push(makeEvent({ revision: 3, updatedAtMs: 300 }), "cmd-1", gen0);
    assert.equal(coalescer.hasPending(), true);
    const gen1 = coalescer.resetScope();
    assert.equal(gen1, gen0 + 1);
    assert.equal(coalescer.hasPending(), false);
    assert.equal(clearedCount, 1);
    // Stale generation push is rejected
    assert.equal(
      coalescer.push(makeEvent({ revision: 4, updatedAtMs: 350 }), "cmd-1", gen0),
      false,
    );
    // Current generation push succeeds
    assert.equal(
      coalescer.push(makeEvent({ revision: 4, updatedAtMs: 350 }), "cmd-1", gen1),
      true,
    );
    const staleTimerFn = scheduledFn!;
    // Resetting scope before timer fires suppresses ghost trigger even if timer callback runs
    const gen2 = coalescer.resetScope();
    assert.equal(gen2, gen1 + 1);
    staleTimerFn();
    assert.equal(triggers, 1);

    // Dispose prevents any further scheduling
    coalescer.dispose();
    assert.equal(
      coalescer.push(makeEvent({ revision: 4, updatedAtMs: 400 }), "cmd-1"),
      false,
    );
    assert.equal(triggers, 1);
  });

  it("guards on-demand board detail loader against scope switches, races, errors, and unmount", async () => {
    const snapshots: Array<{ scopeKey: string; loading: boolean; rev: number | null; error: string | null }> = [];
    const loader = createSwarmBoardDetailLoader("ws-1:cmd-1", (state) => {
      snapshots.push({
        scopeKey: state.scopeKey,
        loading: state.loading,
        rev: state.board?.revision ?? null,
        error: state.error,
      });
    });

    // Race: older request finishes after scope switch -> must be dropped
    let resolveSlow!: (v: { found: boolean; board: WorkspaceSwarmBoardSummary | null }) => void;
    const slowPromise = loader.load(
      "ws-1:cmd-1",
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    );
    assert.equal(loader.getState().loading, true);

    assert.equal(loader.syncScope("ws-2:cmd-2"), true);
    assert.equal(loader.getState().scopeKey, "ws-2:cmd-2");
    assert.equal(loader.getState().loading, false);
    assert.equal(loader.getState().board, null);

    resolveSlow({ found: true, board: makeBoard({ revision: 99 }) });
    const slowApplied = await slowPromise;
    assert.equal(slowApplied, false);
    assert.equal(loader.getState().board, null);

    // Fresh scope load succeeds
    const ok = await loader.load("ws-2:cmd-2", async () => ({
      found: true,
      board: makeBoard({ revision: 7 }),
    }));
    assert.equal(ok, true);
    assert.equal(loader.getState().board?.revision, 7);
    assert.equal(loader.getState().error, null);

    // Error preserves previous board and sanitizes raw exception text into stable error code (P2-6)
    const failed = await loader.load("ws-2:cmd-2", async () => {
      throw new Error("RPC timeout: internal stack");
    });
    assert.equal(failed, false);
    assert.equal(loader.getState().error, "swarm-board-load-failed");
    assert.equal(loader.getState().board?.revision, 7);

    // Known server code "swarm-board-unavailable" maps to dedicated localized key (P2-6)
    const unavailableErr = await loader.load("ws-2:cmd-2", async () => ({
      found: false,
      board: null,
      ok: false,
      error: "swarm-board-unavailable",
    }));
    assert.equal(unavailableErr, false);
    assert.equal(loader.getState().error, "swarm-board-unavailable");
    assert.equal(
      resolveSwarmBoardDetailErrorKey(loader.getState().error),
      "panel.swarm.detailUnavailableError",
    );
    assert.equal(loader.getState().board?.revision, 7);

    // Unknown raw server error string is sanitized to generic load-failed code (NEVER rendered raw)
    const sanitizedErr = await loader.load("ws-2:cmd-2", async () => ({
      found: false,
      board: null,
      ok: false,
      error: "ENOENT: /private/secret/board.json",
    }));
    assert.equal(sanitizedErr, false);
    assert.equal(loader.getState().error, "swarm-board-load-failed");
    assert.equal(
      resolveSwarmBoardDetailErrorKey(loader.getState().error),
      "panel.swarm.detailLoadFailed",
    );
    assert.equal(loader.getState().board?.revision, 7);

    // ok: false without explicit error message maps to generic load-failed code
    const fallbackErr = await loader.load("ws-2:cmd-2", async () => ({
      found: false,
      board: null,
      ok: false,
      error: null,
    }));
    assert.equal(fallbackErr, false);
    assert.equal(loader.getState().error, "swarm-board-load-failed");

    // P2-5: load() with stale scopeKey is strictly rejected without invoking fetcher or mutating scopeKey
    let staleFetcherCalled = false;
    const staleRejected = await loader.load("ws-1:cmd-1", async () => {
      staleFetcherCalled = true;
      return { found: true, board: makeBoard({ revision: 999 }) };
    });
    assert.equal(staleRejected, false);
    assert.equal(staleFetcherCalled, false);
    assert.equal(loader.getState().scopeKey, "ws-2:cmd-2");
    assert.equal(loader.getState().board?.revision, 7);

    // Fix #1 (#3 P1-1): clearCache() wipes stale detail board and cancels in-flight detail fetches
    loader.clearCache();
    assert.equal(loader.getState().board, null);
    assert.equal(loader.getState().error, null);

    // Unmount suppresses all future emits and resolves false
    const countBeforeUnmount = snapshots.length;
    loader.setMounted(false);
    const afterUnmount = await loader.load("ws-2:cmd-2", async () => ({
      found: true,
      board: makeBoard({ revision: 12 }),
    }));
    assert.equal(afterUnmount, false);
    assert.equal(snapshots.length, countBeforeUnmount);
  });

  it("selects the fresher board between parent state and on-demand detail using (generation, revision, snapshotUpdatedAtMs)", () => {
    const rev4 = makeBoard({ runId: "run-1", generation: 1, revision: 4, snapshotUpdatedAtMs: 1000 });
    const rev6 = makeBoard({ runId: "run-1", generation: 1, revision: 6, snapshotUpdatedAtMs: 2000 });
    const gen2 = makeBoard({ runId: "run-2", generation: 2, revision: 1, snapshotUpdatedAtMs: 1500 });

    assert.equal(selectFresherSwarmBoard(rev4, null), rev4);
    assert.equal(selectFresherSwarmBoard(null, rev6), rev6);
    assert.equal(selectFresherSwarmBoard(rev4, rev6), rev6);
    assert.equal(selectFresherSwarmBoard(rev6, rev4), rev6);
    assert.equal(selectFresherSwarmBoard(rev6, gen2), gen2);
    assert.equal(selectFresherSwarmBoard(gen2, rev6), gen2);

    // Fix #1 (#3 P1-1): at same (generation, revision), parentBoard with newer or equal timestamp ALWAYS wins over stale detailBoard
    const parentFresh = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 6,
      maxDepth: 1,
      snapshotUpdatedAtMs: 5000,
    });
    const detailStale = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 6,
      maxDepth: 2,
      snapshotUpdatedAtMs: 4000,
    });
    assert.equal(selectFresherSwarmBoard(parentFresh, detailStale), parentFresh);

    // Equal or missing snapshotUpdatedAtMs -> prefer parentBoard so stale detail never overrides live watchdog/capacity/maxDepth
    const parentNoTs = makeBoard({ runId: "run-1", generation: 1, revision: 6 });
    const detailNoTs = makeBoard({ runId: "run-1", generation: 1, revision: 6 });
    assert.equal(selectFresherSwarmBoard(parentNoTs, detailNoTs), parentNoTs);

    // Strictly newer detailBoard snapshotUpdatedAtMs at same revision wins
    const detailNewer = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 6,
      snapshotUpdatedAtMs: 6000,
    });
    assert.equal(selectFresherSwarmBoard(parentFresh, detailNewer), detailNewer);
  });

  it("flattens 0/1/2-level hierarchy trees, orders parent/child tasks, maps integration statuses, and sorts feed messages", () => {
    assert.deepEqual([...SWARM_PANEL_SUBTABS], ["tree", "tasks", "feed"]);

    const board = makeBoard({
      tasks: [
        makeTask({
          taskId: "t-done",
          title: "Completed task",
          status: "done",
          isolation: "worktree",
          branchName: "swarm/done",
          integrationStatus: "merged",
          updatedAtMs: 1000,
        }),
        makeTask({
          taskId: "t-parent",
          title: "Lead task",
          status: "in_progress",
          ownerAgentId: "lead-1",
          allowLeadSpawn: true,
          isolation: "worktree",
          branchName: "swarm/lead",
          integrationStatus: "none",
          updatedAtMs: 2000,
        }),
        makeTask({
          taskId: "t-child",
          parentTaskId: "t-parent",
          title: "Helper subtask",
          status: "claimed",
          ownerAgentId: "helper-1",
          updatedAtMs: 2500,
        }),
        makeTask({
          taskId: "t-cycle-a",
          parentTaskId: "t-cycle-b",
          title: "Cycle A",
          status: "blocked",
          updatedAtMs: 1500,
        }),
        makeTask({
          taskId: "t-cycle-b",
          parentTaskId: "t-cycle-a",
          title: "Cycle B",
          status: "pending",
          updatedAtMs: 1400,
        }),
      ],
    });

    const agents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "cmd-1",
        isCommander: true,
        sessionKind: "root-commander",
        swarmDepth: 0,
      }),
      makeAgent({
        agentId: "lead-1",
        roleId: "backend",
        parentAgentId: "cmd-1",
        swarmRootCommanderId: "cmd-1",
        swarmDepth: 1,
        swarmRoleKind: "lead",
        swarmTaskId: "t-parent",
      }),
      makeAgent({
        agentId: "helper-1",
        roleId: "backend",
        parentAgentId: "lead-1",
        swarmRootCommanderId: "cmd-1",
        swarmDepth: 2,
        swarmRoleKind: "helper",
        swarmTaskId: "t-child",
      }),
      makeAgent({
        agentId: "orphan-1",
        roleId: "qa",
        parentAgentId: "missing",
        swarmRootCommanderId: "cmd-1",
      }),
      makeAgent({
        agentId: "overflow-1",
        roleId: "qa",
        parentAgentId: "helper-1",
        swarmRootCommanderId: "cmd-1",
      }),
    ];

    const tree = buildSwarmHierarchyTree(agents, "cmd-1", board);
    const flatRows = flattenSwarmHierarchyTree(tree);
    assert.deepEqual(
      flatRows.map((row) => [row.node.agentId, row.indentLevel, row.section]),
      [
        ["cmd-1", 0, "tree"],
        ["lead-1", 1, "tree"],
        ["helper-1", 2, "tree"],
        ["orphan-1", 0, "orphan"],
        ["overflow-1", 2, "overflow"],
      ],
    );

    const orderedTasks = orderSwarmTasksForDisplay(board.tasks);
    assert.deepEqual(
      orderedTasks.map((row) => [row.task.taskId, row.indentLevel]),
      [
        ["t-parent", 0],
        ["t-child", 1],
        ["t-done", 0],
        ["t-cycle-a", 0],
        ["t-cycle-b", 1],
      ],
    );

    assert.equal(formatSwarmIntegrationDisplayStatus("merged", "worktree"), "merged");
    assert.equal(formatSwarmIntegrationDisplayStatus("none", "worktree"), "unmerged");
    assert.equal(formatSwarmIntegrationDisplayStatus("none", "inherit"), "none");
    assert.equal(
      formatSwarmIntegrationDisplayStatus("pending_review", "worktree"),
      "pending_review",
    );
    assert.equal(
      formatSwarmIntegrationDisplayStatus("accepted", "worktree"),
      "accepted",
    );

    // Feed ordering: newest first, capped at MAX_SWARM_FEED_DISPLAY (50)
    const manyMessages: WorkspaceSwarmMessageSummary[] = Array.from(
      { length: 60 },
      (_, idx) => ({
        messageId: `msg-${String(idx).padStart(2, "0")}`,
        kind: "finding",
        fromAgentId: "lead-1",
        fromRoleId: "backend",
        toAgentId: null,
        toRoleId: "frontend",
        taskId: "t-parent",
        body: `Message ${idx}`,
        createdAtMs: 1_700_000_000_000 + idx * 1000,
      }),
    );
    const orderedFeed = orderSwarmFeedMessages(manyMessages);
    assert.equal(orderedFeed.length, MAX_SWARM_FEED_DISPLAY);
    assert.equal(orderedFeed[0]?.messageId, "msg-59");
    assert.equal(orderedFeed.at(-1)?.messageId, "msg-10");

    assert.match(formatSwarmMessageTime(1_700_000_000_000), /^\d{2}:\d{2}:\d{2}$/);
    assert.equal(formatSwarmMessageTime(0), "");
    assert.equal(formatSwarmMessageTime(Number.NaN), "");

    // Authoritative capacity & Watchdog transitions
    const capView = deriveSwarmAuthoritativeCapacityView(board, null);
    assert.equal(capView?.source, "authoritative");
    assert.equal(capView?.totalReserved, 2);
    assert.equal(capView?.totalAvailableSlots, 9);

    const cleanWatchdog = deriveSwarmWatchdogBanner(board.watchdog);
    assert.equal(cleanWatchdog.severity, "none");
    const corruptWatchdog = deriveSwarmWatchdogBanner({
      ...board.watchdog,
      bottleneckReason: "snapshot_corrupt",
      warnings: [
        {
          id: "snapshot_corrupt",
          kind: "snapshot_corrupt",
          severity: "error",
          sinceMs: 1_700_000_000_000,
          elapsedMs: 50_000,
          detailCode: "snapshot_corrupt",
        },
      ],
      errorCount: 1,
      recommendedAction: "recover_snapshot",
    });
    assert.equal(corruptWatchdog.severity, "error");
    assert.equal(corruptWatchdog.hasSnapshotCorrupt, true);
  });

  it("Wave 7C (P1-1): validates detail board synchronously and prevents regression to older same-run parent snapshot", () => {
    const detailAt20 = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 6,
      snapshotUpdatedAtMs: 20,
    });
    const lateParentAt15 = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 6,
      snapshotUpdatedAtMs: 15,
    });
    const parentSameAt20NewRef = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 6,
      snapshotUpdatedAtMs: 20,
    });
    const newerParentAt25 = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 6,
      snapshotUpdatedAtMs: 25,
    });
    const newerRunParent = makeBoard({
      runId: "run-2",
      generation: 2,
      revision: 1,
      snapshotUpdatedAtMs: 10,
    });

    // Late older same-run snapshot (15 vs 20) MUST NOT clear detail or regress effective board
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: lateParentAt15,
        nextParentBoard: makeBoard({
          runId: "run-1",
          generation: 1,
          revision: 6,
          snapshotUpdatedAtMs: 15,
        }),
        detailBoard: detailAt20,
      }),
      false,
    );
    assert.equal(
      resolveScopedEffectiveSwarmBoard({
        expectedScopeKey: "ws-1:cmd-1",
        detailScopeKey: "ws-1:cmd-1",
        parentBoard: lateParentAt15,
        detailBoard: detailAt20,
      }),
      detailAt20,
    );

    // Same version & timestamp new object reference MUST NOT clear detail
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: lateParentAt15,
        nextParentBoard: parentSameAt20NewRef,
        detailBoard: detailAt20,
      }),
      false,
    );

    // Strictly newer external snapshot (25 > 20), run switch, scope switch, or parent cleared -> clear cache & switch synchronously
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: lateParentAt15,
        nextParentBoard: newerParentAt25,
        detailBoard: detailAt20,
      }),
      true,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: lateParentAt15,
        nextParentBoard: newerRunParent,
        detailBoard: detailAt20,
      }),
      true,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: lateParentAt15,
        nextParentBoard: null,
        detailBoard: detailAt20,
      }),
      true,
    );
    assert.equal(
      resolveScopedEffectiveSwarmBoard({
        expectedScopeKey: "ws-1:cmd-1",
        detailScopeKey: "ws-1:cmd-1",
        parentBoard: null,
        detailBoard: detailAt20,
        parentCleared: true,
      }),
      null,
    );
    // Synchronous scope-switch guard drops stale detail on the very same render frame
    assert.equal(
      resolveScopedEffectiveSwarmBoard({
        expectedScopeKey: "ws-2:cmd-2",
        detailScopeKey: "ws-1:cmd-1",
        parentBoard: null,
        detailBoard: detailAt20,
      }),
      null,
    );
  });

  it("Wave 7C (P2-1): enforces strictly monotonic per-root event cursor rejecting lower generation or lower revision even with newer updatedAtMs", () => {
    const cur = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        rootCommanderId: "cmd-1",
        generation: 2,
        revision: 5,
        updatedAtMs: 1000,
        reason: "board",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: null,
    });
    assert.equal(cur.shouldRefresh, true);

    // 1. Lower generation is strictly rejected even with reset/lifecycle and huge updatedAtMs
    for (const reason of ["board", "reset", "lifecycle", "watchdog"] as const) {
      const lowerGen = shouldRefreshFromSwarmUpdateEvent({
        event: makeEvent({
          rootCommanderId: "cmd-1",
          generation: 1,
          revision: 99,
          updatedAtMs: 9_999_999,
          reason,
        }),
        expectedRootCommanderId: "cmd-1",
        lastCursor: cur.nextCursor,
      });
      assert.equal(lowerGen.shouldRefresh, false);
      assert.equal(lowerGen.nextCursor, cur.nextCursor);
    }

    // 2. Same generation + lower revision is strictly rejected EVEN WHEN updatedAtMs is strictly larger
    const lowerRevNewerTs = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        rootCommanderId: "cmd-1",
        generation: 2,
        revision: 4,
        updatedAtMs: 9_999_999,
        reason: "watchdog",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: cur.nextCursor,
    });
    assert.equal(lowerRevNewerTs.shouldRefresh, false);
    assert.equal(lowerRevNewerTs.nextCursor, cur.nextCursor);

    // 3. Exact duplicate is rejected
    const exactDup = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        rootCommanderId: "cmd-1",
        generation: 2,
        revision: 5,
        updatedAtMs: 1000,
        reason: "board",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: cur.nextCursor,
    });
    assert.equal(exactDup.shouldRefresh, false);

    // 4. Same (generation, revision) with strictly advancing updatedAtMs is accepted
    const newerTs = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        rootCommanderId: "cmd-1",
        generation: 2,
        revision: 5,
        updatedAtMs: 1200,
        reason: "board",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: cur.nextCursor,
    });
    assert.equal(newerTs.shouldRefresh, true);
    assert.equal(newerTs.nextCursor?.updatedAtMs, 1200);

    // 5. Same (generation, revision, updatedAtMs) with distinct valid reason is accepted
    const distinctReason = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        rootCommanderId: "cmd-1",
        generation: 2,
        revision: 5,
        updatedAtMs: 1200,
        reason: "watchdog",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: newerTs.nextCursor,
    });
    assert.equal(distinctReason.shouldRefresh, true);

    // 6. Per-root cursor map in coalescer keeps root A monotonic even when root B events interleave
    let triggers = 0;
    const coalescer = createSwarmUpdateCoalescer({
      debounceMs: 350,
      onTrigger: () => {
        triggers += 1;
      },
      setTimer: () => ({ id: 1 }) as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    });
    assert.equal(
      coalescer.push(
        makeEvent({ rootCommanderId: "cmd-a", generation: 2, revision: 5, updatedAtMs: 1000 }),
        null,
      ),
      true,
    );
    assert.equal(
      coalescer.push(
        makeEvent({ rootCommanderId: "cmd-b", generation: 1, revision: 1, updatedAtMs: 1100 }),
        null,
      ),
      true,
    );
    // Late regressive event for cmd-a must STILL be rejected despite cmd-b interleaving
    assert.equal(
      coalescer.push(
        makeEvent({ rootCommanderId: "cmd-a", generation: 2, revision: 4, updatedAtMs: 9000 }),
        null,
      ),
      false,
    );
    assert.equal(triggers, 0);
    coalescer.dispose();
  });

  it("Wave 7C (P2-6): strictly normalizes and localizes detail error codes with zero raw text passthrough", () => {
    assert.equal(
      normalizeSwarmBoardDetailErrorCode("swarm-board-unavailable"),
      "swarm-board-unavailable",
    );
    assert.equal(
      normalizeSwarmBoardDetailErrorCode("  SWARM-BOARD-UNAVAILABLE  "),
      "swarm-board-unavailable",
    );
    assert.equal(
      normalizeSwarmBoardDetailErrorCode("Error: SQLITE_BUSY at /var/db"),
      "swarm-board-load-failed",
    );
    assert.equal(
      normalizeSwarmBoardDetailErrorCode(null),
      "swarm-board-load-failed",
    );
    assert.equal(
      resolveSwarmBoardDetailErrorKey("swarm-board-unavailable"),
      "panel.swarm.detailUnavailableError",
    );
    assert.equal(
      resolveSwarmBoardDetailErrorKey("swarm-board-load-failed"),
      "panel.swarm.detailLoadFailed",
    );
  });

  it("Wave 7C (P2-7): SwarmUpdateCoalescerLifecycle survives React Strict Mode setup -> cleanup -> setup replay", () => {
    const timers: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
    const triggeredEpochs: number[] = [];
    const lifecycle = createSwarmUpdateCoalescerLifecycle({
      debounceMs: 350,
      onTrigger: (epoch) => {
        triggeredEpochs.push(epoch);
      },
      setTimer: (fn) => {
        const entry = { id: timers.length + 1, fn, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        const entry = handle as unknown as { cleared: boolean };
        entry.cleared = true;
      },
    });

    // Strict Mode mount #1: setup + push schedules timer #1
    lifecycle.setup();
    assert.equal(lifecycle.isActive(), true);
    assert.equal(
      lifecycle.push(makeEvent({ revision: 1, updatedAtMs: 100 }), "cmd-1"),
      true,
    );
    assert.equal(timers.length, 1);
    assert.equal(timers[0]!.cleared, false);

    // Strict Mode simulated unmount: cleanup clears timer #1 and marks inactive
    lifecycle.cleanup();
    assert.equal(lifecycle.isActive(), false);
    assert.equal(timers[0]!.cleared, true);
    // Ghost timer #1 firing after cleanup MUST be a complete no-op
    timers[0]!.fn();
    assert.deepEqual(triggeredEpochs, []);

    // Strict Mode mount #2: setup creates fresh coalescer where push() works and schedules timer #2
    const epoch2 = lifecycle.setup();
    assert.equal(lifecycle.isActive(), true);
    assert.equal(
      lifecycle.push(makeEvent({ revision: 1, updatedAtMs: 100 }), "cmd-1"),
      true,
    );
    assert.equal(timers.length, 2);
    assert.equal(timers[1]!.cleared, false);

    // Firing timer #2 invokes onTrigger exactly once with epoch2
    timers[1]!.fn();
    assert.deepEqual(triggeredEpochs, [epoch2]);

    // Final unmount cleans up cleanly
    lifecycle.cleanup();
    assert.equal(lifecycle.isActive(), false);
    assert.equal(
      lifecycle.push(makeEvent({ revision: 2, updatedAtMs: 200 }), "cmd-1"),
      false,
    );
  });

  it("Wave 9C (P1-1): invalidates in-flight first detail fetch even when detailBoard is still null on board clear or run switch", async () => {
    const run1Board = makeBoard({ runId: "run-1", generation: 1, revision: 3 });
    const run2Board = makeBoard({ runId: "run-2", generation: 2, revision: 1 });

    // Even when detailBoard === null, clearing parentBoard OR switching run/generation MUST invalidate!
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: run1Board,
        nextParentBoard: null,
        detailBoard: null,
      }),
      true,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: run1Board,
        nextParentBoard: run2Board,
        detailBoard: null,
      }),
      true,
    );
    // Same-run parent update while detailBoard is null does NOT cancel in-flight detail fetch
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: run1Board,
        nextParentBoard: makeBoard({ runId: "run-1", generation: 1, revision: 4 }),
        detailBoard: null,
      }),
      false,
    );

    // End-to-end in-flight first detail fetch cancelled when board is cleared before response arrives
    const loader = createSwarmBoardDetailLoader("ws-1:cmd-1");
    let resolveInFlight!: (val: {
      found: boolean;
      board: WorkspaceSwarmBoardSummary | null;
    }) => void;
    const inFlightPromise = loader.load(
      "ws-1:cmd-1",
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    assert.equal(loader.getState().loading, true);
    assert.equal(loader.getState().board, null);

    // Parent board transitions from run1Board -> null while first detail fetch is still in flight
    if (
      shouldClearSwarmDetailCache({
        prevParentBoard: run1Board,
        nextParentBoard: null,
        detailBoard: loader.getState().board,
      })
    ) {
      loader.clearCache();
    }
    assert.equal(loader.getState().loading, false);
    assert.equal(loader.getState().board, null);

    // Late response from old run-1 MUST be rejected and NEVER resurrect old run
    resolveInFlight({ found: true, board: run1Board });
    const accepted = await inFlightPromise;
    assert.equal(accepted, false);
    assert.equal(loader.getState().board, null);

    // Defense-in-depth: parent callback & render-time merge also reject stale cleared/switched runs
    const clearedMarker = {
      scopeKey: "ws-1:cmd-1",
      runId: "run-1",
      generation: 1,
    };
    assert.equal(
      shouldAcceptSwarmDetailBoardUpdate({
        expectedScopeKey: "ws-1:cmd-1",
        incomingScopeKey: "ws-1:cmd-1",
        incomingBoard: run1Board,
        currentParentBoard: null,
        clearedRunMarker: clearedMarker,
      }),
      false,
    );
    assert.equal(
      shouldAcceptSwarmDetailBoardUpdate({
        expectedScopeKey: "ws-1:cmd-1",
        incomingScopeKey: "ws-1:cmd-1",
        incomingBoard: run1Board,
        currentParentBoard: run2Board,
      }),
      false,
    );
    assert.equal(
      resolveScopedEffectiveSwarmBoard({
        expectedScopeKey: "ws-1:cmd-1",
        detailScopeKey: "ws-1:cmd-1",
        parentBoard: null,
        detailBoard: run1Board,
        clearedRunMarker: clearedMarker,
      }),
      null,
    );
    // Newer run-2 after clearing run-1 IS accepted cleanly
    assert.equal(
      shouldAcceptSwarmDetailBoardUpdate({
        expectedScopeKey: "ws-1:cmd-1",
        incomingScopeKey: "ws-1:cmd-1",
        incomingBoard: run2Board,
        currentParentBoard: null,
        clearedRunMarker: clearedMarker,
      }),
      true,
    );
  });

  it("Wave 9C (P2-1): deduplicates identical payloads within same (generation, revision, updatedAtMs) via seenSignatures while accepting real payload changes", () => {
    const boardEv = makeEvent({
      rootCommanderId: "cmd-1",
      generation: 2,
      revision: 5,
      updatedAtMs: 2000,
      reason: "board",
      totalReserved: 1,
      totalAvailableSlots: 7,
      warningCount: 0,
    });
    const watchdogEv = makeEvent({
      rootCommanderId: "cmd-1",
      generation: 2,
      revision: 5,
      updatedAtMs: 2000,
      reason: "watchdog",
      totalReserved: 1,
      totalAvailableSlots: 7,
      warningCount: 1,
    });
    const boardReservedChangedEv = makeEvent({
      rootCommanderId: "cmd-1",
      generation: 2,
      revision: 5,
      updatedAtMs: 2000,
      reason: "board",
      totalReserved: 2,
      totalAvailableSlots: 6,
      warningCount: 0,
    });

    assert.notEqual(
      buildSwarmUpdateEventSignature(boardEv),
      buildSwarmUpdateEventSignature(boardReservedChangedEv),
    );

    // 1. Initial board event accepted
    const r1 = shouldRefreshFromSwarmUpdateEvent({
      event: boardEv,
      expectedRootCommanderId: "cmd-1",
      lastCursor: null,
    });
    assert.equal(r1.shouldRefresh, true);

    // 2. Distinct watchdog event at same (gen, rev, ts) accepted
    const r2 = shouldRefreshFromSwarmUpdateEvent({
      event: watchdogEv,
      expectedRootCommanderId: "cmd-1",
      lastCursor: r1.nextCursor,
    });
    assert.equal(r2.shouldRefresh, true);

    // 3. Re-delivered IDENTICAL board event (board -> watchdog -> identical board) MUST be rejected!
    const r3 = shouldRefreshFromSwarmUpdateEvent({
      event: { ...boardEv },
      expectedRootCommanderId: "cmd-1",
      lastCursor: r2.nextCursor,
    });
    assert.equal(r3.shouldRefresh, false);
    assert.equal(r3.nextCursor, r2.nextCursor);

    // 4. Same (gen, rev, ts, reason="board") but totalReserved / totalAvailableSlots changed -> MUST be accepted!
    const r4 = shouldRefreshFromSwarmUpdateEvent({
      event: boardReservedChangedEv,
      expectedRootCommanderId: "cmd-1",
      lastCursor: r3.nextCursor,
    });
    assert.equal(r4.shouldRefresh, true);

    // 5. Repeating that changed board event is now rejected
    const r5 = shouldRefreshFromSwarmUpdateEvent({
      event: { ...boardReservedChangedEv },
      expectedRootCommanderId: "cmd-1",
      lastCursor: r4.nextCursor,
    });
    assert.equal(r5.shouldRefresh, false);

    // 6. Advancing updatedAtMs resets seenSignatures cleanly
    const r6 = shouldRefreshFromSwarmUpdateEvent({
      event: { ...boardEv, updatedAtMs: 2001 },
      expectedRootCommanderId: "cmd-1",
      lastCursor: r5.nextCursor,
    });
    assert.equal(r6.shouldRefresh, true);
    assert.equal(r6.nextCursor?.seenSignatures?.length, 1);
  });

  it("Wave 9C (P2-5): triggers detail load on expand outside setState updater with strict loader state gating", () => {
    assert.equal(
      shouldTriggerSwarmDetailLoadOnExpand({
        nextExpanded: true,
        hasParentBoard: false,
        expectedScopeKey: "ws-1:cmd-1",
        loaderState: { scopeKey: "ws-1:cmd-1", board: null, loading: false },
      }),
      true,
    );
    // Never triggers when collapsing, already has parent/detail board, already loading, or scope mismatch
    assert.equal(
      shouldTriggerSwarmDetailLoadOnExpand({
        nextExpanded: false,
        hasParentBoard: false,
        expectedScopeKey: "ws-1:cmd-1",
        loaderState: { scopeKey: "ws-1:cmd-1", board: null, loading: false },
      }),
      false,
    );
    assert.equal(
      shouldTriggerSwarmDetailLoadOnExpand({
        nextExpanded: true,
        hasParentBoard: true,
        expectedScopeKey: "ws-1:cmd-1",
        loaderState: { scopeKey: "ws-1:cmd-1", board: null, loading: false },
      }),
      false,
    );
    assert.equal(
      shouldTriggerSwarmDetailLoadOnExpand({
        nextExpanded: true,
        hasParentBoard: false,
        expectedScopeKey: "ws-1:cmd-1",
        loaderState: { scopeKey: "ws-1:cmd-1", board: null, loading: true },
      }),
      false,
    );
    assert.equal(
      shouldTriggerSwarmDetailLoadOnExpand({
        nextExpanded: true,
        hasParentBoard: false,
        expectedScopeKey: "ws-2:cmd-2",
        loaderState: { scopeKey: "ws-1:cmd-1", board: null, loading: false },
      }),
      false,
    );
  });

  it("Wave 10C (P1-1 & P2-1): prevents A->B->A feedback loop by passing raw workspace board and honors unified parent authoritativeCapacityView unconditionally", () => {
    const runA = makeBoard({
      runId: "run-A",
      generation: 1,
      revision: 3,
      snapshotUpdatedAtMs: 1000,
    });
    const runBRev2 = makeBoard({
      runId: "run-B",
      generation: 2,
      revision: 2,
      snapshotUpdatedAtMs: 2000,
    });
    const runBRev1 = makeBoard({
      runId: "run-B",
      generation: 2,
      revision: 1,
      snapshotUpdatedAtMs: 1500,
    });
    const runC = makeBoard({
      runId: "run-C",
      generation: 3,
      revision: 1,
      snapshotUpdatedAtMs: 3000,
    });

    // 1. Workspace stays on run A while detail returns newer run B -> effective board stays B, cache is NOT cleared!
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: runA,
        nextParentBoard: makeBoard({
          runId: "run-A",
          generation: 1,
          revision: 3,
          snapshotUpdatedAtMs: 1000,
        }),
        detailBoard: runBRev2,
      }),
      false,
    );
    assert.equal(
      resolveScopedEffectiveSwarmBoard({
        expectedScopeKey: "ws-1:cmd-1",
        detailScopeKey: "ws-1:cmd-1",
        parentBoard: runA,
        detailBoard: runBRev2,
      }),
      runBRev2,
    );

    // 2. When workspace later catches up from A to B (older rev 1 < detail rev 2), keep fresher detail B rev 2
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: runA,
        nextParentBoard: runBRev1,
        detailBoard: runBRev2,
      }),
      false,
    );

    // 3. Genuine workspace clear (A -> null) or switch to unrelated run C DOES clear detail cache
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: runA,
        nextParentBoard: null,
        detailBoard: runBRev2,
      }),
      true,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: runA,
        nextParentBoard: runC,
        detailBoard: runBRev2,
      }),
      true,
    );
  });

  it("Wave 11C (P1): delayed older workspace snapshot A(gen 1) -> B(gen 2) NEVER clears newer accepted detail C(gen 3)", () => {
    const gen1A = makeBoard({
      runId: "run-A",
      generation: 1,
      revision: 3,
      snapshotUpdatedAtMs: 1000,
    });
    const gen2B = makeBoard({
      runId: "run-B",
      generation: 2,
      revision: 1,
      snapshotUpdatedAtMs: 2000,
    });
    const gen3C = makeBoard({
      runId: "run-C",
      generation: 3,
      revision: 2,
      snapshotUpdatedAtMs: 3000,
    });
    const gen3CAltRun = makeBoard({
      runId: "run-C-alt",
      generation: 3,
      revision: 1,
      snapshotUpdatedAtMs: 3100,
    });
    const gen4D = makeBoard({
      runId: "run-D",
      generation: 4,
      revision: 1,
      snapshotUpdatedAtMs: 4000,
    });

    // Delayed A(gen 1) -> B(gen 2) while detail already holds C(gen 3) -> MUST NOT clear C!
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: gen1A,
        nextParentBoard: gen2B,
        detailBoard: gen3C,
      }),
      false,
    );
    assert.equal(
      resolveScopedEffectiveSwarmBoard({
        expectedScopeKey: "ws-1:cmd-1",
        detailScopeKey: "ws-1:cmd-1",
        parentBoard: gen2B,
        detailBoard: gen3C,
      }),
      gen3C,
    );

    // Genuine board clear, newer generation D(gen 4), or same-gen different runId DOES clear C
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: gen1A,
        nextParentBoard: null,
        detailBoard: gen3C,
      }),
      true,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: gen1A,
        nextParentBoard: gen4D,
        detailBoard: gen3C,
      }),
      true,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: gen1A,
        nextParentBoard: gen3CAltRun,
        detailBoard: gen3C,
      }),
      true,
    );

    // When detailBoard is still null (in-flight first fetch), A(gen 1) -> B(gen 2) STILL invalidates!
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: gen1A,
        nextParentBoard: gen2B,
        detailBoard: null,
      }),
      true,
    );
  });

  it("[v0.18.0 Fix Wave 4B] enforces 100% bilingual key & placeholder symmetry in swarm.en.json and swarm.zh-CN.json", () => {
    const enRaw = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "client", "locales", "swarm.en.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const zhRaw = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "client", "locales", "swarm.zh-CN.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;

    const flatten = (
      obj: Record<string, unknown>,
      prefix = "",
    ): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === "object" && !Array.isArray(v)) {
          Object.assign(out, flatten(v as Record<string, unknown>, key));
        } else {
          out[key] = String(v);
        }
      }
      return out;
    };

    const enFlat = flatten(enRaw);
    const zhFlat = flatten(zhRaw);
    assert.deepEqual(
      Object.keys(enFlat).sort(),
      Object.keys(zhFlat).sort(),
      "swarm.en.json and swarm.zh-CN.json must have 100% matching keys",
    );

    const extractPlaceholders = (text: string): string[] =>
      [...new Set(
        Array.from(text.matchAll(/\{\{-?\s*([^},\s]+)(?:[^}]*)\}\}/g)).map(
          (m) => m[1]!,
        ),
      )].sort();
    const singleBraceRe = /(?<!\{)\{[a-zA-Z0-9_]+\}(?!\})/g;

    for (const key of Object.keys(enFlat)) {
      const enVal = enFlat[key]!;
      const zhVal = zhFlat[key]!;
      assert.deepEqual(
        [...enVal.matchAll(singleBraceRe)].map((m) => m[0]),
        [],
        `swarm.en.json key "${key}" must not use single-brace placeholders: ${enVal}`,
      );
      assert.deepEqual(
        [...zhVal.matchAll(singleBraceRe)].map((m) => m[0]),
        [],
        `swarm.zh-CN.json key "${key}" must not use single-brace placeholders: ${zhVal}`,
      );
      assert.equal(
        enVal.includes("—"),
        false,
        `swarm.en.json key "${key}" must not contain em-dash (—): ${enVal}`,
      );
      assert.deepEqual(
        extractPlaceholders(enVal),
        extractPlaceholders(zhVal),
        `Placeholder mismatch for swarm locale key "${key}"`,
      );
    }
  });

  it("Wave 7C (R4-2-P2-2): gates measureLayout dependency jump callbacks by latest request sequence so late success/failure callbacks never overwrite a newer jump", () => {
    interface MockVNode {
      readonly type: unknown;
      readonly key: unknown;
      readonly props: Record<string, unknown>;
      readonly children: unknown[];
    }

    function createHookHarness() {
      const renderer = createRenderer();
      return {
        reactStub: {
          ...renderer.react,
          createElement(type: unknown, rawProps: Record<string, unknown> | null, ...children: unknown[]): MockVNode {
            const props = { ...rawProps };
            return { type, key: props.key ?? null, props, children };
          },
        },
        render(component: () => MockVNode) {
          return renderer.withHooks("section", component);
        },
        unmount: renderer.unmount,
        latest: () => renderer.latest<MockVNode>("section"),
      };
    }

    function loadRealSwarmPanelSection(reactStub: unknown) {
      const sectionPath = path.join(REPO_ROOT, "client", "swarm-panel-section.tsx");

      const SwarmTaskDependencyBadges = Symbol.for("SwarmTaskDependencyBadges");
      const SwarmTaskMetaBadges = Symbol.for("SwarmTaskMetaBadges");
      const SwarmTaskOwnerLink = Symbol.for("SwarmTaskOwnerLink");

      const stubRequire = (specifier: string): unknown => {
        if (specifier === "react") {
          return { default: reactStub, ...(reactStub as Record<string, unknown>) };
        }
        if (specifier === "react-native") {
          return {
            Pressable: "Pressable",
            Text: "Text",
            View: "View",
            StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
          };
        }
        if (specifier === "@getpaseo/plugin/client") {
          return {
            useRpc: () => async () => ({ found: false, board: null }),
            useSubscription: () => {},
            useTranslation: () => ({ t: (key: string) => key }),
          };
        }
        if (specifier === "@getpaseo/plugin/client/ui") {
          return {
            Icon: "Icon",
            useToast: () => ({ show: () => {} }),
          };
        }
        if (specifier === "../shared/contracts.ts") {
          return contractsModule;
        }
        if (specifier === "./accent-text.ts") {
          return accentTextModule;
        }
        if (specifier === "./messages.ts") {
          return { messages: { message: (key: string) => key } };
        }
        if (specifier === "./swarm-translations.ts") {
          return { swarmMessages: { message: (key: string) => key } };
        }
        if (specifier === "./settings-layout-model.ts") {
          return settingsLayoutModelModule;
        }
        if (specifier === "./swarm-task-model.ts") {
          return swarmTaskModelModule;
        }
        if (specifier === "./swarm-board-model.ts") {
          return swarmBoardModelModule;
        }
        if (specifier === "./swarm-dashboard-model.ts") {
          return swarmDashboardModelModule;
        }
        if (specifier === "./model-spec-pills.tsx") {
          return {
            getSwarmBadgePalette: () => ({
              bg: "#111",
              border: "#222",
              fg: "#eee",
            }),
            getWorktreeBadgePalette: () => ({
              bg: "#111",
              border: "#222",
              fg: "#eee",
            }),
          };
        }
        if (specifier === "./swarm-task-links.tsx") {
          return {
            SwarmTaskDependencyBadges,
            SwarmTaskMetaBadges,
            SwarmTaskOwnerLink,
          };
        }
        throw new Error(`Unexpected require in SwarmPanelSection test: ${specifier}`);
      };

      const mod: {
        exports: {
          SwarmPanelSection?: (props: Record<string, unknown>) => MockVNode;
        };
      } = { exports: {} };
      evaluateTsx(sectionPath, stubRequire, { module: mod, classic: true, react: reactStub });
      assert.equal(typeof mod.exports.SwarmPanelSection, "function");
      return {
        SwarmPanelSection: mod.exports.SwarmPanelSection!,
        SwarmTaskDependencyBadges,
      };
    }

    function collectNodes(
      node: unknown,
      predicate: (vnode: MockVNode) => boolean,
      out: MockVNode[] = [],
    ): MockVNode[] {
      if (Array.isArray(node)) {
        for (const item of node) collectNodes(item, predicate, out);
        return out;
      }
      if (!node || typeof node !== "object") return out;
      const vnode = node as MockVNode;
      if ("type" in vnode && "props" in vnode) {
        if (predicate(vnode)) out.push(vnode);
        collectNodes(vnode.children, predicate, out);
      }
      return out;
    }

    interface PendingMeasureCall {
      readonly onSuccess: (x: number, y: number, w: number, h: number) => void;
      readonly onFail?: () => void;
    }

    function mountSwarmPanelFixture() {
      const harness = createHookHarness();
      const { SwarmPanelSection, SwarmTaskDependencyBadges } =
        loadRealSwarmPanelSection(harness.reactStub);

      const absoluteScrolls: number[] = [];
      const relativeScrolls: number[] = [];
      const measureQueues = new Map<string, PendingMeasureCall[]>();
      const containerNode = { tag: "scroll-content-container" };

      const board = makeBoard({
        tasks: [
          {
            taskId: "task-a",
            parentTaskId: null,
            roleId: "backend",
            title: "Task A",
            status: "in_progress",
            ownerAgentId: "agent-a",
            ownerRoleId: "backend",
            dependsOn: [],
            isolation: "inherit",
            workspaceId: null,
            branchName: null,
            allowLeadSpawn: false,
            waitingOn: null,
            integrationStatus: "none",
            updatedAtMs: 1_700_000_001_000,
            version: 1,
          },
          {
            taskId: "task-b",
            parentTaskId: null,
            roleId: "frontend",
            title: "Task B",
            status: "in_progress",
            ownerAgentId: "agent-b",
            ownerRoleId: "frontend",
            dependsOn: [],
            isolation: "inherit",
            workspaceId: null,
            branchName: null,
            allowLeadSpawn: false,
            waitingOn: null,
            integrationStatus: "none",
            updatedAtMs: 1_700_000_002_000,
            version: 1,
          },
          {
            taskId: "task-c",
            parentTaskId: null,
            roleId: "qa",
            title: "Task C",
            status: "blocked",
            ownerAgentId: "agent-c",
            ownerRoleId: "qa",
            dependsOn: ["task-a", "task-b"],
            isolation: "inherit",
            workspaceId: null,
            branchName: null,
            allowLeadSpawn: false,
            waitingOn: "task-a, task-b",
            integrationStatus: "none",
            updatedAtMs: 1_700_000_003_000,
            version: 1,
          },
        ],
      });

      const theme = {
        colors: {
          surface0: "#111111",
          surface1: "#1a1a1a",
          surface2: "#222222",
          border: "#333333",
          foreground: "#ffffff",
          foregroundMuted: "#aaaaaa",
          accent: "#3b82f6",
          statusSuccess: "#22c55e",
          statusWarning: "#eab308",
          statusDanger: "#ef4444",
        },
      };

      const props: Record<string, unknown> = {
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        agents: [],
        board,
        authoritativeCapacityView: null,
        maxDepth: 2,
        theme,
        isNarrow: false,
        scrollContentContainerRef: { current: containerNode },
        onScrollToAbsoluteOffset(y: number) {
          absoluteScrolls.push(y);
        },
        onScrollToOffset(y: number) {
          relativeScrolls.push(y);
        },
      };

      let latestTree = harness.render(() => SwarmPanelSection(props));

      // Switch to Tasks subtab via real tab button onPress
      const tasksTab = collectNodes(
        latestTree,
        (n) => n.key === "swarm-subtab-tasks",
      )[0];
      assert.ok(tasksTab, "Expected Tasks subtab Pressable");
      act(tasksTab.props.onPress as () => void);
      latestTree = harness.latest();

      // Fire real tasks list container onLayout + task row refs & onLayouts
      const tasksListContainer = collectNodes(
        latestTree,
        (n) => n.type === "View" && typeof n.props.onLayout === "function" && n.key == null,
      )[0];
      assert.ok(tasksListContainer, "Expected tasks list container View with onLayout");
      (tasksListContainer.props.onLayout as (e: unknown) => void)({
        nativeEvent: { layout: { y: 120 } },
      });

      const rowOffsets: Record<string, number> = {
        "task-a": 358,
        "task-b": 598,
        "task-c": 810,
      };
      for (const taskId of ["task-a", "task-b", "task-c"]) {
        const rowView = collectNodes(
          latestTree,
          (n) => n.key === `swarm-task-${taskId}`,
        )[0];
        assert.ok(rowView, `Expected rendered task row View for ${taskId}`);
        measureQueues.set(taskId, []);
        const mockRowNode = {
          measureLayout(
            relativeTo: unknown,
            onSuccess: (x: number, y: number, w: number, h: number) => void,
            onFail?: () => void,
          ) {
            assert.equal(relativeTo, containerNode);
            measureQueues.get(taskId)!.push({ onSuccess, onFail });
          },
        };
        (rowView.props.ref as (node: unknown) => void)(mockRowNode);
        (rowView.props.onLayout as (e: unknown) => void)({
          nativeEvent: { layout: { y: rowOffsets[taskId]! } },
        });
      }

      const clickDependency = (targetTaskId: string) => {
        const depBadges = collectNodes(
          latestTree,
          (n) =>
            n.type === SwarmTaskDependencyBadges &&
            (n.props.task as { taskId?: string } | undefined)?.taskId === "task-c",
        )[0];
        assert.ok(depBadges, "Expected rendered SwarmTaskDependencyBadges for task-c");
        act(() => (depBadges.props.onJumpToTask as (id: string) => void)(targetTaskId));
      };

      return {
        clickDependency,
        measureQueues,
        absoluteScrolls,
        relativeScrolls,
        unmount: harness.unmount,
      };
    }

    // 1. Out-of-order measureLayout success: click A then click B -> B resolves (718), late A resolves (478) -> stays at 718!
    const f1 = mountSwarmPanelFixture();
    f1.clickDependency("task-a");
    f1.clickDependency("task-b");
    assert.equal(f1.measureQueues.get("task-a")!.length, 1);
    assert.equal(f1.measureQueues.get("task-b")!.length, 1);

    const callA1 = f1.measureQueues.get("task-a")![0]!;
    const callB1 = f1.measureQueues.get("task-b")![0]!;

    callB1.onSuccess(0, 718, 320, 90);
    assert.deepEqual(f1.absoluteScrolls, [718]);

    // Late A success callback MUST be ignored and NEVER drag scroll back to 478
    callA1.onSuccess(0, 478, 320, 90);
    assert.deepEqual(f1.absoluteScrolls, [718]);
    assert.deepEqual(f1.relativeScrolls, []);

    // 2. Late A failure callback MUST be ignored and MUST NOT trigger relative fallback or clear B's pending jump
    f1.clickDependency("task-a");
    f1.clickDependency("task-b");
    const callA2 = f1.measureQueues.get("task-a")![1]!;
    const callB2 = f1.measureQueues.get("task-b")![1]!;

    callA2.onFail?.();
    assert.deepEqual(f1.relativeScrolls, []);
    assert.deepEqual(f1.absoluteScrolls, [718]);

    // B still completes cleanly afterward
    callB2.onSuccess(0, 718, 320, 90);
    assert.deepEqual(f1.absoluteScrolls, [718, 718]);
    assert.deepEqual(f1.relativeScrolls, []);

    // Even a late failure after B already settled stays a no-op
    callA1.onFail?.();
    assert.deepEqual(f1.relativeScrolls, []);

    // 3. Unmount invalidates any still-pending measureLayout callbacks
    f1.clickDependency("task-a");
    const callA3 = f1.measureQueues.get("task-a")![2]!;
    f1.unmount();
    callA3.onSuccess(0, 478, 320, 90);
    callA3.onFail?.();
    assert.deepEqual(f1.absoluteScrolls, [718, 718]);
    assert.deepEqual(f1.relativeScrolls, []);

    // 4. Current (latest) measureLayout failure STILL falls back to relative offset
    const f2 = mountSwarmPanelFixture();
    f2.clickDependency("task-a");
    const currentCallA = f2.measureQueues.get("task-a")![0]!;
    currentCallA.onFail?.();
    assert.deepEqual(f2.absoluteScrolls, []);
    assert.deepEqual(f2.relativeScrolls, [478]);
    f2.unmount();
  });

  it("v0.19.0 Wave 2C: accepts same-revision peer_wake eventSeq advances and wires blocker + toTaskId cleanly in swarm-panel-section.tsx", () => {
    // 1. shouldRefreshFromSwarmUpdateEvent accepts advancing eventSeq at same revision (peer_wake)
    const rev5Seq5 = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        revision: 5,
        eventSeq: 5,
        updatedAtMs: 2_000,
        reason: "board",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: null,
    });
    assert.equal(rev5Seq5.shouldRefresh, true);
    assert.equal(rev5Seq5.nextCursor?.eventSeq, 5);

    // Same revision, same updatedAtMs, strictly higher eventSeq (peer_wake) -> MUST refresh!
    const peerWakeSeq6 = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        revision: 5,
        eventSeq: 6,
        updatedAtMs: 2_000,
        reason: "peer_wake",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: rev5Seq5.nextCursor,
    });
    assert.equal(peerWakeSeq6.shouldRefresh, true);
    assert.equal(peerWakeSeq6.nextCursor?.eventSeq, 6);

    // Regressing eventSeq at same revision -> MUST reject!
    const staleSeq5 = shouldRefreshFromSwarmUpdateEvent({
      event: makeEvent({
        revision: 5,
        eventSeq: 5,
        updatedAtMs: 3_000,
        reason: "peer_wake",
      }),
      expectedRootCommanderId: "cmd-1",
      lastCursor: peerWakeSeq6.nextCursor,
    });
    assert.equal(staleSeq5.shouldRefresh, false);
    assert.equal(staleSeq5.nextCursor?.eventSeq, 6);

    // 2. selectFresherSwarmBoard & shouldClearSwarmDetailCache compare eventSeq at equal revision
    const boardRev5Seq5 = makeBoard({
      revision: 5,
      eventSeq: 5,
      snapshotUpdatedAtMs: 2_000,
    });
    const boardRev5Seq6 = makeBoard({
      revision: 5,
      eventSeq: 6,
      snapshotUpdatedAtMs: 2_000,
    });
    assert.equal(
      selectFresherSwarmBoard(boardRev5Seq5, boardRev5Seq6),
      boardRev5Seq6,
    );
    assert.equal(
      selectFresherSwarmBoard(boardRev5Seq6, boardRev5Seq5),
      boardRev5Seq6,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: boardRev5Seq5,
        nextParentBoard: boardRev5Seq6,
        detailBoard: boardRev5Seq5,
      }),
      true,
    );
    assert.equal(
      shouldClearSwarmDetailCache({
        prevParentBoard: boardRev5Seq6,
        nextParentBoard: boardRev5Seq5,
        detailBoard: boardRev5Seq6,
      }),
      false,
    );
  });

  it("R1-3-P2-1 & R1-3-P2-2: incrementally loads, deduplicates, cancels, and merges peer_wake events in panel Feed with instance-distinct labels", async () => {
    const {
      mergeSwarmPanelFeedItems,
      buildSwarmPanelAgentLabelMap,
      createSwarmPanelWakeFeedLoader,
    } = loadPureSwarmPanelHelpers();

    const makeWake = (
      seq: number,
      deliveryStatus: "queued" | "deferred" | "failed" | "suppressed",
      atMs: number,
    ) => ({
      seq,
      revision: 5,
      atMs,
      kind: "peer_wake" as const,
      actorAgentId: "agent-be-1",
      actorRoleId: "backend",
      targetAgentId: "agent-be-2",
      targetRoleId: "backend",
      wakeReason: "blocker" as const,
      deliveryStatus,
      summary: `Wake ${deliveryStatus}`,
    });

    // 1. Incremental loader seeds via getEvents, then pulls via getChanges, deduplicates by seq, and handles needsResync
    const loader = createSwarmPanelWakeFeedLoader("ws-1:cmd-1:run-1:1");
    let eventsCalls = 0;
    let changesCalls = 0;
    const changesAfterSeqs: number[] = [];

    await loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
      getEvents: async () => {
        eventsCalls += 1;
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 5,
          eventSeq: 6,
          evictedThroughSeq: 0,
          events: [
            { seq: 5, revision: 5, atMs: 1_000, kind: "status_changed", taskId: "t-1", toStatus: "in_progress" },
            makeWake(6, "queued", 2_000),
          ],
          nextAfterSeq: 6,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      getChanges: async () => {
        throw new Error("should seed via getEvents first");
      },
    });

    assert.equal(eventsCalls, 1);
    assert.equal(loader.getState().consumedSeq, 6);
    assert.deepEqual(
      loader.getState().events.map((e) => [e.seq, e.deliveryStatus]),
      [[6, "queued"]],
    );

    // Incremental fetch pulls seq 6 (duplicate) + seq 7 (deferred) + seq 8 (failed) + seq 9 (suppressed)
    await loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
      getEvents: async () => {
        throw new Error("should use getChanges when seeded");
      },
      getChanges: async (afterSeq) => {
        changesCalls += 1;
        changesAfterSeqs.push(afterSeq);
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 5,
          eventSeq: 9,
          evictedThroughSeq: 0,
          events: [
            makeWake(6, "queued", 2_000),
            makeWake(7, "deferred", 3_000),
            makeWake(8, "failed", 4_000),
            makeWake(9, "suppressed", 5_000),
          ],
          nextAfterSeq: 9,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: ["events"],
        };
      },
    });

    assert.equal(changesCalls, 1);
    assert.deepEqual(changesAfterSeqs, [6]);
    assert.equal(loader.getState().consumedSeq, 9);
    assert.deepEqual(
      loader.getState().events.map((e) => [e.seq, e.deliveryStatus]),
      [
        [6, "queued"],
        [7, "deferred"],
        [8, "failed"],
        [9, "suppressed"],
      ],
    );

    // Concurrency cancellation: hiding panel / leaving feed cancels in-flight response
    let resolveLate!: (v: Awaited<ReturnType<Parameters<typeof loader.fetchIncremental>[3]["getChanges"]>>) => void;
    const lateFetch = loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
      getEvents: async () => {
        throw new Error("not expected");
      },
      getChanges: () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    });
    loader.cancelPending();
    resolveLate({
      ok: true,
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: 10,
      evictedThroughSeq: 0,
      events: [makeWake(10, "queued", 6_000)],
      nextAfterSeq: 10,
      hasMore: false,
      needsResync: false,
      tasks: [],
      changedSections: ["events"],
    });
    await lateFetch;
    assert.equal(loader.getState().consumedSeq, 9, "cancelled fetch must not commit seq 10");

    // 2. Merged feed interleaves recentMessages and deduplicated peer_wake events newest-first
    const merged = mergeSwarmPanelFeedItems(
      [
        {
          messageId: "m-1",
          kind: "blocker",
          fromAgentId: "agent-be-1",
          fromRoleId: "backend",
          toAgentId: "agent-be-2",
          toRoleId: null,
          toTaskId: "t-2",
          taskId: "t-1",
          body: "API schema mismatch",
          createdAtMs: 3_500,
        },
      ],
      [...loader.getState().events, makeWake(6, "queued", 2_000)],
    );
    assert.deepEqual(
      merged.map((item) =>
        item.kind === "peer_wake" ? `wake:${item.event.seq}` : `msg:${item.message.messageId}`,
      ),
      ["wake:9", "wake:8", "msg:m-1", "wake:7", "wake:6"],
    );

    // 3. Duplicate agent titles disambiguate cleanly so same-role instances never collapse
    const agentMap = buildSwarmPanelAgentLabelMap(
      [
        {
          agentId: "agent-be-1",
          title: "[backend]",
          status: "running",
          roleId: "backend",
        } as WorkspaceTeamAgent,
        {
          agentId: "agent-be-2",
          title: "[backend]",
          status: "idle",
          roleId: "backend",
        } as WorkspaceTeamAgent,
      ],
      null,
      loader.getState().events,
    );
    assert.notEqual(agentMap.get("agent-be-1"), agentMap.get("agent-be-2"));
    assert.match(agentMap.get("agent-be-1") ?? "", /agent-be/);
    assert.match(agentMap.get("agent-be-2") ?? "", /agent-be/);
  });

  it("R2-3-P2-1, R2-3-P2-2 & R2-3-P2-3: panel Feed paginates hasMore without skipping #42, keeps single coalesced in-flight RPC with AbortSignal, and disambiguates colliding long agent IDs", async () => {
    const {
      buildSwarmPanelAgentLabelMap,
      createSwarmPanelWakeFeedLoader,
    } = loadPureSwarmPanelHelpers();

    const makeWake = (seq: number): SwarmEvent => ({
      seq,
      revision: 10,
      atMs: 1_700_000_000_000 + seq * 100,
      kind: "peer_wake",
      actorAgentId: "abcdef-first-long-1234",
      actorRoleId: "backend",
      targetAgentId: "abcdef-second-long-1234",
      targetRoleId: "backend",
      wakeReason: "mention",
      deliveryStatus: "queued",
      summary: `wake-${seq}`,
    });

    // 1. R2-3-P2-1: Seed at seq=1, then 41 new events (seq 2..42) with page size 40 ->
    // page 1 returns 2..41 (nextAfterSeq=41, eventSeq=42, hasMore=true), page 2 returns [42].
    // Loader MUST paginate via nextAfterSeq and NEVER skip event #42!
    {
      const loader = createSwarmPanelWakeFeedLoader("ws-1:cmd-1:run-1:1");
      await loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
        getEvents: async () => ({
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 1,
          eventSeq: 1,
          evictedThroughSeq: 0,
          events: [makeWake(1)],
          hasMore: false,
          nextBeforeSeq: null,
          nextAfterSeq: 1,
          needsResync: false,
        }),
        getChanges: async () => {
          throw new Error("not expected during seed");
        },
      });
      assert.equal(loader.getState().consumedSeq, 1);

      const requestedAfterSeqs: number[] = [];
      const page1Events = Array.from({ length: 40 }, (_, i) => makeWake(i + 2)); // 2..41
      const page2Events = [makeWake(42)];
      await loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
        getEvents: async () => {
          throw new Error("not expected");
        },
        getChanges: async (afterSeq) => {
          requestedAfterSeqs.push(afterSeq);
          if (afterSeq === 1) {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 10,
              eventSeq: 42,
              evictedThroughSeq: 0,
              events: page1Events,
              nextAfterSeq: 41,
              hasMore: true,
              needsResync: false,
              tasks: [],
              changedSections: ["events"],
            };
          }
          if (afterSeq === 41) {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 10,
              eventSeq: 42,
              evictedThroughSeq: 0,
              events: page2Events,
              nextAfterSeq: 42,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: ["events"],
            };
          }
          throw new Error(`Unexpected afterSeq=${afterSeq}`);
        },
      });

      assert.deepEqual(requestedAfterSeqs, [1, 41]);
      assert.equal(loader.getState().consumedSeq, 42);
      assert.equal(loader.getState().events.length, 42);
      assert.equal(loader.getState().events.at(-1)?.seq, 42);
    }

    // 2. R2-3-P2-2: Single in-flight per Run + coalesced follow-up + AbortSignal cancellation
    {
      const loader = createSwarmPanelWakeFeedLoader("ws-1:cmd-1:run-1:1");
      await loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
        getEvents: async () => ({
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 1,
          eventSeq: 1,
          evictedThroughSeq: 0,
          events: [makeWake(1)],
          hasMore: false,
          nextBeforeSeq: null,
          nextAfterSeq: 1,
          needsResync: false,
        }),
        getChanges: async () => {
          throw new Error("seed only");
        },
      });

      let activeRequests = 0;
      let maxConcurrent = 0;
      let totalCalls = 0;
      const resolvers: Array<() => void> = [];

      const transport: Parameters<typeof loader.fetchIncremental>[3] = {
        getEvents: async () => {
          throw new Error("not expected");
        },
        getChanges: (afterSeq, signal) => {
          totalCalls += 1;
          activeRequests += 1;
          if (activeRequests > maxConcurrent) maxConcurrent = activeRequests;
          const callIndex = totalCalls;
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              activeRequests -= 1;
              reject(new Error("aborted"));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            resolvers.push(() => {
              if (signal?.aborted) return;
              signal?.removeEventListener("abort", onAbort);
              activeRequests -= 1;
              const nextSeq = afterSeq + 1;
              resolve({
                ok: true,
                runId: "run-1",
                generation: 1,
                revision: 1 + callIndex,
                eventSeq: nextSeq,
                evictedThroughSeq: 0,
                events: [makeWake(nextSeq)],
                nextAfterSeq: nextSeq,
                hasMore: false,
                needsResync: false,
                tasks: [],
                changedSections: ["events"],
              });
            });
          });
        },
      };

      // Trigger 4 rapid version updates for the SAME Run while 1st request is in flight:
      // MUST keep maxConcurrent === 1 and coalesce into 1 single follow-up pass (totalCalls === 2)
      const p1 = loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, transport);
      const p2 = loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, transport);
      const p3 = loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, transport);
      const p4 = loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, transport);
      assert.equal(activeRequests, 1);
      assert.equal(totalCalls, 1);

      // Resolve pass 1 -> triggers exactly 1 coalesced follow-up pass
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(activeRequests, 1);
      assert.equal(totalCalls, 2);

      // Resolve pass 2 -> settles all coalesced callers
      resolvers.shift()!();
      await Promise.all([p1, p2, p3, p4]);
      assert.equal(activeRequests, 0);
      assert.equal(maxConcurrent, 1);
      assert.equal(totalCalls, 2);
      assert.equal(loader.getState().consumedSeq, 3);

      // Now test AbortSignal cancellation on hide/tab-switch: cancels in-flight RPC immediately
      // so restarting fetch NEVER overlaps 2 active requests!
      let capturedSignal: AbortSignal | undefined;
      const abortedFetch = loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
        getEvents: async () => {
          throw new Error("not expected");
        },
        getChanges: (afterSeq, signal) => {
          capturedSignal = signal;
          return transport.getChanges(afterSeq, signal);
        },
      });
      assert.equal(activeRequests, 1);
      assert.equal(capturedSignal?.aborted, false);

      loader.cancelPending();
      assert.equal(capturedSignal?.aborted, true, "cancelPending must abort transport signal");
      assert.equal(activeRequests, 0, "aborted request must leave 0 in-flight requests");
      await abortedFetch;

      // Restarting fetch after cancel must have at most 1 in-flight (never 2)
      const restarted = loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, transport);
      assert.equal(activeRequests, 1);
      assert.equal(maxConcurrent, 1);
      resolvers.pop()!();
      await restarted;
      assert.equal(activeRequests, 0);
      assert.equal(loader.getState().consumedSeq, 4);
    }

    // 2b. R3-3-P2-1: Un-abortable host transport (matching @getpaseo/plugin@0.22.3 1-arg `useRpc`
    // that ignores AbortSignal): leave Feed (`cancelPending`) and immediately return to the SAME
    // Run BEFORE the 1st host RPC settles -> physical host concurrency MUST stay <= 1, cancelled
    // response MUST NOT commit, and once RPC #1 settles the coalesced follow-up runs automatically.
    {
      const loader = createSwarmPanelWakeFeedLoader("ws-1:cmd-1:run-1:1");
      await loader.fetchIncremental("ws-1:cmd-1:run-1:1", "run-1", 1, {
        getEvents: async () => ({
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 1,
          eventSeq: 1,
          evictedThroughSeq: 0,
          events: [makeWake(1)],
          hasMore: false,
          nextBeforeSeq: null,
          nextAfterSeq: 1,
          needsResync: false,
        }),
        getChanges: async () => {
          throw new Error("seed only");
        },
      });

      let physicalInFlight = 0;
      let maxPhysicalInFlight = 0;
      let hostCalls = 0;
      const pendingHostResolvers: Array<() => void> = [];

      // Explicitly takes only 1 parameter (ignoring AbortSignal, exact Paseo 0.22.3 useRpc shape)
      const unabortableTransport: Parameters<typeof loader.fetchIncremental>[3] = {
        getEvents: async () => {
          throw new Error("not expected");
        },
        getChanges: (afterSeq) => {
          hostCalls += 1;
          physicalInFlight += 1;
          if (physicalInFlight > maxPhysicalInFlight) {
            maxPhysicalInFlight = physicalInFlight;
          }
          const callNo = hostCalls;
          return new Promise((resolve) => {
            pendingHostResolvers.push(() => {
              physicalInFlight -= 1;
              const nextSeq = callNo === 1 ? afterSeq + 1 : afterSeq + 2;
              resolve({
                ok: true,
                runId: "run-1",
                generation: 1,
                revision: 1 + callNo,
                eventSeq: nextSeq,
                evictedThroughSeq: 0,
                events: [makeWake(nextSeq)],
                nextAfterSeq: nextSeq,
                hasMore: false,
                needsResync: false,
                tasks: [],
                changedSections: ["events"],
              });
            });
          });
        },
      };

      // Step 1: Start RPC #1 on Feed
      const firstCall = loader.fetchIncremental(
        "ws-1:cmd-1:run-1:1",
        "run-1",
        1,
        unabortableTransport,
      );
      assert.equal(physicalInFlight, 1);
      assert.equal(hostCalls, 1);

      // Step 2: Leave Feed -> cancelPending() invalidates logical result, but host RPC #1 is still in flight!
      loader.cancelPending();
      await firstCall;
      assert.equal(physicalInFlight, 1, "un-abortable host RPC #1 is still physically in flight");
      assert.equal(loader.getState().loading, false);

      // Step 3: Return to the SAME Run's Feed before RPC #1 settles -> MUST NOT fire a 2nd concurrent host call!
      const returnedCall = loader.fetchIncremental(
        "ws-1:cmd-1:run-1:1",
        "run-1",
        1,
        unabortableTransport,
      );
      assert.equal(physicalInFlight, 1, "returning to same Run must keep physical host concurrency <= 1");
      assert.equal(maxPhysicalInFlight, 1);
      assert.equal(hostCalls, 1, "second host RPC must wait until first physical RPC settles");

      // Step 4: RPC #1 settles -> its cancelled seq=2 response MUST NOT commit, and RPC #2 launches automatically
      pendingHostResolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(loader.getState().consumedSeq, 1, "cancelled RPC #1 must not commit seq=2");
      assert.equal(hostCalls, 2, "coalesced follow-up RPC #2 starts after RPC #1 settles");
      assert.equal(physicalInFlight, 1);
      assert.equal(maxPhysicalInFlight, 1);

      // Step 5: RPC #2 settles -> latest seq=3 commits cleanly
      pendingHostResolvers.shift()!();
      await returnedCall;
      assert.equal(physicalInFlight, 0);
      assert.equal(maxPhysicalInFlight, 1);
      assert.equal(loader.getState().consumedSeq, 3);
      assert.equal(loader.getState().events.at(-1)?.seq, 3);
    }

    // 3. R2-3-P2-3: buildSwarmPanelAgentLabelMap disambiguates colliding long IDs
    // (`abcdef-first-long-1234` vs `abcdef-second-long-1234`)
    {
      const panelMap = buildSwarmPanelAgentLabelMap(
        [],
        null,
        [makeWake(1)],
      );
      const first = panelMap.get("abcdef-first-long-1234");
      const second = panelMap.get("abcdef-second-long-1234");
      assert.ok(first && second);
      assert.notEqual(
        first,
        second,
        `Colliding long IDs must produce distinct panel labels (got "${first}" vs "${second}")`,
      );
    }
  });

  it("v0.19.1 Wave 1C: ComposerSwarmPill visibility, expiry hiding, active-run fallback, running count, and press controller", async () => {
    const t0 = new Date(2026, 11, 27, 21, 0, 0, 0).getTime();
    const activeSwarm = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      nowMs: t0,
    });
    const offSwarm = buildSwarmModeTogglePatch(activeSwarm, false, {
      nowMs: t0,
    });

    // 1. Global team mode off -> hidden even if Swarm active & runs exist
    {
      const view = deriveComposerSwarmPillView({
        teamEnabled: false,
        swarmMode: activeSwarm,
        badge: {
          workspaceId: "ws-1",
          running: 3,
          attention: 0,
          activeRuns: 1,
          drainingRuns: 0,
          blockedTasks: 0,
          warnings: 0,
          errors: 0,
        },
        nowMs: t0 + 1_000,
      });
      assert.equal(view.visible, false);
    }

    // 2. Team enabled, Swarm off, no active/draining runs -> hidden
    {
      const view = deriveComposerSwarmPillView({
        teamEnabled: true,
        swarmMode: offSwarm,
        badge: null,
        nowMs: t0 + 1_000,
      });
      assert.equal(view.visible, false);
    }

    // 3. Team enabled, Swarm active, 0 running -> visible with "board" label
    {
      const view = deriveComposerSwarmPillView({
        teamEnabled: true,
        swarmMode: activeSwarm,
        badge: null,
        nowMs: t0 + 1_000,
      });
      assert.equal(view.visible, true);
      assert.equal(view.swarmActive, true);
      assert.equal(view.labelKind, "board");
      assert.equal(view.runningCount, 0);
      assert.equal(view.expiresAt, t0 + 2 * 3_600_000);
    }

    // 4. Swarm expired & no active/draining runs -> auto-hides
    {
      const view = deriveComposerSwarmPillView({
        teamEnabled: true,
        swarmMode: activeSwarm,
        badge: {
          workspaceId: "ws-1",
          running: 0,
          attention: 0,
          activeRuns: 0,
          drainingRuns: 0,
          blockedTasks: 0,
          warnings: 0,
          errors: 0,
        },
        nowMs: t0 + 2 * 3_600_000,
      });
      assert.equal(view.visible, false);
      assert.equal(view.swarmActive, false);
    }

    // 5. P1-4 & P2-4: Swarm off/expired BUT workspace has verified swarmRootCommanderIds -> stays visible;
    // count uses badge.swarmRunning ONLY (never generic badge.running containing non-Swarm agents!)
    {
      const nonSwarmRunningOnly = deriveComposerSwarmPillView({
        teamEnabled: true,
        swarmMode: offSwarm,
        badge: {
          workspaceId: "ws-1",
          running: 4, // regular team subagents, NOT swarm members
          swarmRunning: 0,
          swarmRootCommanderIds: ["cmd-a"],
          attention: 0,
          activeRuns: 1,
          drainingRuns: 0,
          blockedTasks: 0,
          warnings: 0,
          errors: 0,
        },
        nowMs: t0 + 1_000,
      });
      assert.equal(nonSwarmRunningOnly.visible, true);
      assert.equal(nonSwarmRunningOnly.labelKind, "board");
      assert.equal(nonSwarmRunningOnly.runningCount, 0);
      assert.deepEqual(nonSwarmRunningOnly.verifiedRootCommanderIds, ["cmd-a"]);

      const swarmRunningView = deriveComposerSwarmPillView({
        teamEnabled: true,
        swarmMode: offSwarm,
        badge: {
          workspaceId: "ws-1",
          running: 5,
          swarmRunning: 3,
          swarmRootCommanderIds: ["cmd-a"],
          attention: 0,
          activeRuns: 1,
          drainingRuns: 0,
          blockedTasks: 0,
          warnings: 0,
          errors: 0,
        },
        nowMs: t0 + 1_000,
      });
      assert.equal(swarmRunningView.visible, true);
      assert.equal(swarmRunningView.swarmActive, false);
      assert.equal(swarmRunningView.hasActiveOrDrainingRun, true);
      assert.equal(swarmRunningView.labelKind, "running");
      assert.equal(swarmRunningView.runningCount, 3);

      const drainingView = deriveComposerSwarmPillView({
        teamEnabled: true,
        swarmMode: offSwarm,
        badge: {
          workspaceId: "ws-1",
          running: 0,
          swarmRunning: 0,
          swarmRootCommanderIds: ["cmd-draining"],
          attention: 0,
          activeRuns: 0,
          drainingRuns: 1,
          blockedTasks: 0,
          warnings: 0,
          errors: 0,
        },
        nowMs: t0 + 1_000,
      });
      assert.equal(drainingView.visible, true);
      assert.equal(drainingView.labelKind, "board");
    }

    // 5b. P1-4: Click routing when Swarm expired uses server-verified swarmRootCommanderIds:
    // - 1 verified run (cmd-a) when user is in cmd-b or unmanaged session -> directly opens cmd-a (never empty cmd-b!)
    // - 2 verified runs (cmd-a, cmd-c) when user is in cmd-b -> opens explicit picker via onChooseTarget (never guesses!)
    {
      const openedTargets: Array<{ rootCommanderId: string; workspaceId: string | null }> = [];
      let noRootCalls = 0;
      const singleVerifiedController = createComposerSwarmPillPressHandler({
        resolveRootTarget: async () => ({
          rootCommanderId: "cmd-b",
          workspaceId: "ws-1",
        }),
        getVerifiedRootCommanderIds: () => ["cmd-a"],
        isSwarmActive: () => false,
        currentWorkspaceId: "ws-1",
        openDashboard: (target) => {
          openedTargets.push(target);
        },
        onNoRootCommander: () => {
          noRootCalls += 1;
        },
      });
      assert.equal(await singleVerifiedController.press(), true);
      assert.deepEqual(openedTargets, [
        { rootCommanderId: "cmd-a", workspaceId: "ws-1" },
      ]);
      assert.equal(noRootCalls, 0);

      let chosenCandidates: ReadonlyArray<{ rootCommanderId: string; workspaceId: string | null }> = [];
      const multiVerifiedController = createComposerSwarmPillPressHandler({
        resolveRootTarget: async () => ({
          rootCommanderId: "cmd-b",
          workspaceId: "ws-1",
        }),
        getVerifiedRootCommanderIds: () => ["cmd-a", "cmd-c"],
        isSwarmActive: () => false,
        currentWorkspaceId: "ws-1",
        openDashboard: () => {
          throw new Error("must not guess when multiple verified runs exist");
        },
        onChooseTarget: (candidates) => {
          chosenCandidates = candidates;
        },
        onNoRootCommander: () => {
          throw new Error("must not report missing commander when verified runs exist");
        },
      });
      assert.equal(await multiVerifiedController.press(), true);
      assert.deepEqual(chosenCandidates, [
        { rootCommanderId: "cmd-a", workspaceId: "ws-1" },
        { rootCommanderId: "cmd-c", workspaceId: "ws-1" },
      ]);
    }

    // 6. Click handler: opens dashboard + in-flight double-click guard
    {
      let resolveCalls = 0;
      let releaseResolve!: (value: { rootCommanderId: string; workspaceId: string | null } | null) => void;
      const openedTargets: Array<{ rootCommanderId: string; workspaceId: string | null }> = [];
      let noRootCalls = 0;

      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: () => {
          resolveCalls += 1;
          return new Promise((resolve) => {
            releaseResolve = resolve;
          });
        },
        openDashboard: (target) => {
          openedTargets.push(target);
        },
        onNoRootCommander: () => {
          noRootCalls += 1;
        },
      });

      const first = controller.press();
      assert.equal(controller.isInFlight(), true);
      const second = await controller.press();
      assert.equal(second, false, "concurrent double-click must be ignored while in-flight");
      assert.equal(resolveCalls, 1);

      releaseResolve({ rootCommanderId: "cmd-root", workspaceId: "ws-root" });
      assert.equal(await first, true);
      assert.equal(controller.isInFlight(), false);
      assert.deepEqual(openedTargets, [
        { rootCommanderId: "cmd-root", workspaceId: "ws-root" },
      ]);
      assert.equal(noRootCalls, 0);
    }

    // 7. Click handler: missing root commander triggers friendly toast callback
    {
      let noRootCalls = 0;
      let opened = 0;
      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: async () => null,
        openDashboard: () => {
          opened += 1;
        },
        onNoRootCommander: () => {
          noRootCalls += 1;
        },
      });
      assert.equal(await controller.press(), false);
      assert.equal(noRootCalls, 1);
      assert.equal(opened, 0);
    }

    // 8. Click handler: unmounted guard suppresses callbacks after unmount
    {
      let mounted = true;
      let opened = 0;
      let noRootCalls = 0;
      let release!: (value: { rootCommanderId: string; workspaceId: string | null } | null) => void;
      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
        openDashboard: () => {
          opened += 1;
        },
        onNoRootCommander: () => {
          noRootCalls += 1;
        },
        isMounted: () => mounted,
      });
      const pending = controller.press();
      mounted = false;
      release({ rootCommanderId: "cmd-1", workspaceId: "ws-1" });
      assert.equal(await pending, false);
      assert.equal(opened, 0);
      assert.equal(noRootCalls, 0);
    }
  });

  it("v0.19.1 Wave 2B: formats and resolves real session titles in Swarm Dashboard with prefix dedup, disambiguation, and fallback", async () => {
    const {
      formatSwarmAgentDisplayTitle,
      buildSwarmDashboardAgentLabelMap,
      applySwarmChangesToBoard,
    } = await import("../swarm-dashboard-model.ts");

    // 1. Prefix deduplication when title begins with [roleId] (case-insensitive)
    assert.equal(
      formatSwarmAgentDisplayTitle(
        "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r2)",
        "backend",
      ),
      "backend · #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r2)",
    );
    assert.equal(
      formatSwarmAgentDisplayTitle(
        "  [BACKEND]   #2 Swarm: API auth hardening  ",
        "backend",
      ),
      "backend · #2 Swarm: API auth hardening",
    );
    // Prefix-only title stays intact without stripping into empty body
    assert.equal(formatSwarmAgentDisplayTitle("[backend]", "backend"), "[backend]");
    // Non-matching prefix or plain title stays intact
    assert.equal(
      formatSwarmAgentDisplayTitle("#2 Swarm: 修复 DT2W", "backend"),
      "#2 Swarm: 修复 DT2W",
    );
    assert.equal(
      formatSwarmAgentDisplayTitle("[frontend] UI Polish", "backend"),
      "[frontend] UI Polish",
    );

    // 2. buildSwarmDashboardAgentLabelMap prefers real session titles, merges delta map, disambiguates duplicates, and falls back to short ID
    const baseBoard = {
      runId: "run-1",
      rootCommanderId: "cmd-root-1",
      workspaceId: "ws-1",
      status: "active",
      generation: 1,
      revision: 4,
      eventSeq: 4,
      snapshotUpdatedAtMs: 10_000,
      maxDepth: 2,
      counts: {
        pending: 0,
        reserved: 0,
        in_progress: 3,
        blocked: 0,
        completed: 1,
        failed: 0,
        cancelled: 0,
        total: 4,
      },
      tasks: [
        {
          taskId: "t-1",
          title: "Backend fix",
          roleId: "backend",
          status: "in_progress",
          ownerAgentId: "c6ca42aa-1111-4444-8888-11111111c0dd",
          depth: 1,
          parentTaskId: null,
          parentAgentId: "cmd-root-1",
          dependsOnTaskIds: [],
          worktreeMode: "worktree",
          workspaceId: "ws-be-1",
          updatedAtMs: 9_000,
          createdAtMs: 8_000,
          progressPct: 40,
          blockedReason: null,
          lastSummary: null,
        },
        {
          taskId: "t-2",
          title: "Duplicate title A",
          roleId: "frontend",
          status: "in_progress",
          ownerAgentId: "fe111111-1111-4444-8888-11111111aaaa",
          depth: 1,
          parentTaskId: null,
          parentAgentId: "cmd-root-1",
          dependsOnTaskIds: [],
          worktreeMode: "shared",
          workspaceId: "ws-1",
          updatedAtMs: 9_100,
          createdAtMs: 8_100,
          progressPct: 30,
          blockedReason: null,
          lastSummary: null,
        },
        {
          taskId: "t-3",
          title: "Duplicate title B",
          roleId: "frontend",
          status: "in_progress",
          ownerAgentId: "fe222222-1111-4444-8888-11111111bbbb",
          depth: 1,
          parentTaskId: null,
          parentAgentId: "cmd-root-1",
          dependsOnTaskIds: [],
          worktreeMode: "shared",
          workspaceId: "ws-1",
          updatedAtMs: 9_200,
          createdAtMs: 8_200,
          progressPct: 30,
          blockedReason: null,
          lastSummary: null,
        },
        {
          taskId: "t-4",
          title: "Deleted session fallback",
          roleId: "qa",
          status: "completed",
          ownerAgentId: "dead9999-1111-4444-8888-11111111f00d",
          depth: 1,
          parentTaskId: null,
          parentAgentId: "cmd-root-1",
          dependsOnTaskIds: [],
          worktreeMode: "shared",
          workspaceId: "ws-1",
          updatedAtMs: 9_300,
          createdAtMs: 8_300,
          progressPct: 100,
          blockedReason: null,
          lastSummary: null,
        },
      ],
      contracts: [],
      recentMessages: [],
      anomalies: [],
      agentTitles: [
        {
          agentId: "c6ca42aa-1111-4444-8888-11111111c0dd",
          title: "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r2)",
        },
        {
          agentId: "fe111111-1111-4444-8888-11111111aaaa",
          title: "[frontend] 页面适配",
        },
        {
          agentId: "fe222222-1111-4444-8888-11111111bbbb",
          title: "[frontend] 页面适配",
        },
      ],
    } as unknown as NonNullable<
      Parameters<typeof buildSwarmDashboardAgentLabelMap>[0]
    >;

    const overrideMap = new Map<string, string>([
      [
        "c6ca42aa-1111-4444-8888-11111111c0dd",
        "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r3)",
      ],
    ]);

    const labels = buildSwarmDashboardAgentLabelMap(baseBoard, [], overrideMap);
    // Uses delta override + deduplicates [backend] cleanly
    assert.equal(
      labels.get("c6ca42aa-1111-4444-8888-11111111c0dd"),
      "backend · #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r3)",
    );
    // Duplicate real session titles stay distinguishable via short ID suffix
    const feA = labels.get("fe111111-1111-4444-8888-11111111aaaa") ?? "";
    const feB = labels.get("fe222222-1111-4444-8888-11111111bbbb") ?? "";
    assert.ok(feA.startsWith("frontend · 页面适配 · "));
    assert.ok(feB.startsWith("frontend · 页面适配 · "));
    assert.notEqual(feA, feB);
    // Missing title safely falls back to role + short ID
    const qaFallback = labels.get("dead9999-1111-4444-8888-11111111f00d") ?? "";
    assert.match(qaFallback, /^qa · dead99.*f00d$/);

    // 3. applySwarmChangesToBoard merges incoming delta agentTitles into board.agentTitles
    const mergedBoard = applySwarmChangesToBoard(baseBoard, {
      ok: true,
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: 5,
      evictedThroughSeq: 0,
      events: [],
      nextAfterSeq: 5,
      hasMore: false,
      needsResync: false,
      tasks: [],
      changedSections: ["events"],
      agentTitles: [
        {
          agentId: "dead9999-1111-4444-8888-11111111f00d",
          title: "[qa] 回归验证",
        },
      ],
    } as Parameters<typeof applySwarmChangesToBoard>[1]);
    const labelsAfterDelta = buildSwarmDashboardAgentLabelMap(mergedBoard ?? null, []);
    assert.equal(
      labelsAfterDelta.get("dead9999-1111-4444-8888-11111111f00d"),
      "qa · 回归验证",
    );
  });

  it("v0.19.1 Wave 3B [P2-7]: separates independent non-shrinking disambiguator tags from truncatable session titles across dashboard, task links, collaboration, and event drawer", async () => {
    const {
      deduplicateSwarmAgentDisplayPartsMap,
      buildSwarmDashboardAgentDisplayPartsMap,
    } = await import("../swarm-dashboard-model.ts");

    const parts = deduplicateSwarmAgentDisplayPartsMap(
      new Map([
        ["fe111111-1111-4444-8888-11111111aaaa", "frontend · 超长会话标题测试用于验证单行尾截断时不会裁掉消歧短标识"],
        ["fe222222-1111-4444-8888-11111111bbbb", "frontend · 超长会话标题测试用于验证单行尾截断时不会裁掉消歧短标识"],
        ["be999999-1111-4444-8888-11111111cccc", "backend · 唯一标题无需消歧"],
      ]),
    );
    const feA = parts.get("fe111111-1111-4444-8888-11111111aaaa")!;
    const feB = parts.get("fe222222-1111-4444-8888-11111111bbbb")!;
    const be = parts.get("be999999-1111-4444-8888-11111111cccc")!;
    assert.equal(feA.label, "frontend · 超长会话标题测试用于验证单行尾截断时不会裁掉消歧短标识");
    assert.equal(feB.label, "frontend · 超长会话标题测试用于验证单行尾截断时不会裁掉消歧短标识");
    assert.ok(feA.disambiguator && feB.disambiguator);
    assert.notEqual(feA.disambiguator, feB.disambiguator);
    assert.equal(be.disambiguator, null);

    // buildSwarmDashboardAgentDisplayPartsMap populates parts cleanly from board + agentTitlesById
    const board = {
      runId: "run-1",
      rootCommanderId: "cmd-1",
      workspaceId: "ws-1",
      generation: 1,
      revision: 1,
      eventSeq: 1,
      status: "active",
      tasks: [
        {
          taskId: "T-1",
          title: "Task 1",
          status: "in_progress",
          ownerAgentId: "fe111111-1111-4444-8888-11111111aaaa",
          ownerRoleId: "frontend",
        },
        {
          taskId: "T-2",
          title: "Task 2",
          status: "in_progress",
          ownerAgentId: "fe222222-1111-4444-8888-11111111bbbb",
          ownerRoleId: "frontend",
        },
      ],
      agreements: [],
      fileClaims: [],
      recentMessages: [],
      agentTitles: [
        { agentId: "fe111111-1111-4444-8888-11111111aaaa", title: "[frontend] 相同名字" },
        { agentId: "fe222222-1111-4444-8888-11111111bbbb", title: "[frontend] 相同名字" },
      ],
    } as unknown as Parameters<typeof buildSwarmDashboardAgentDisplayPartsMap>[0];
    const boardParts = buildSwarmDashboardAgentDisplayPartsMap(board, []);
    assert.equal(boardParts.get("fe111111-1111-4444-8888-11111111aaaa")?.label, "frontend · 相同名字");
    assert.ok(boardParts.get("fe111111-1111-4444-8888-11111111aaaa")?.disambiguator);
    assert.notEqual(
      boardParts.get("fe111111-1111-4444-8888-11111111aaaa")?.disambiguator,
      boardParts.get("fe222222-1111-4444-8888-11111111bbbb")?.disambiguator,
    );
  });

  it("v0.19.1 Wave 4B [P1-1]: ComposerSwarmPill re-evaluates live expiry, badge roots, and context after RPC settles", async () => {
    const { createComposerSwarmPillPressHandler } = await import(
      "../settings-layout-model.ts"
    );

    // Scenario A: Clicked before expiry; while RPC is in flight, Swarm expires AND only root A is draining,
    // while stale RPC resolves with root B. MUST NOT open wrong dashboard B; routes to live draining root A.
    {
      let liveView = {
        visible: true,
        swarmActive: true,
        runningCount: 1,
        hasActiveOrDrainingRuns: true,
        verifiedRootCommanderIds: ["cmd-A", "cmd-B"] as readonly string[],
      };
      const opened: Array<{ rootCommanderId: string; workspaceId: string | null }> = [];
      const pickerCalls: Array<
        readonly { rootCommanderId: string; workspaceId: string | null }[]
      > = [];
      let noRootCalls = 0;
      let releaseRpc!: (v: { rootCommanderId: string; workspaceId: string | null } | null) => void;

      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: () =>
          new Promise((resolve) => {
            releaseRpc = resolve;
          }),
        openDashboard: (target) => {
          opened.push(target);
        },
        onNoRootCommander: () => {
          noRootCalls += 1;
        },
        onChooseTarget: (candidates) => {
          pickerCalls.push(candidates);
        },
        getLivePillView: () => liveView,
        currentWorkspaceId: "ws-1",
      });

      const pending = controller.press();
      // Swarm expires mid-RPC; only cmd-A is still draining
      liveView = {
        visible: true,
        swarmActive: false,
        runningCount: 1,
        hasActiveOrDrainingRuns: true,
        verifiedRootCommanderIds: ["cmd-A"],
      };
      releaseRpc({ rootCommanderId: "cmd-B", workspaceId: "ws-1" });
      assert.equal(await pending, true);
      assert.deepEqual(opened, [{ rootCommanderId: "cmd-A", workspaceId: "ws-1" }]);
      assert.equal(pickerCalls.length, 0);
      assert.equal(noRootCalls, 0);
    }

    // Scenario B: Swarm expires AND draining runs drop to 0 while RPC is in flight -> pill now hidden -> cancel jump
    {
      let liveView = {
        visible: true,
        swarmActive: true,
        runningCount: 0,
        hasActiveOrDrainingRuns: false,
        verifiedRootCommanderIds: [] as readonly string[],
      };
      let opened = 0;
      let noRootCalls = 0;
      let releaseRpc!: (v: { rootCommanderId: string; workspaceId: string | null } | null) => void;

      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: () =>
          new Promise((resolve) => {
            releaseRpc = resolve;
          }),
        openDashboard: () => {
          opened += 1;
        },
        onNoRootCommander: () => {
          noRootCalls += 1;
        },
        getLivePillView: () => liveView,
      });

      const pending = controller.press();
      liveView = {
        visible: false,
        swarmActive: false,
        runningCount: 0,
        hasActiveOrDrainingRuns: false,
        verifiedRootCommanderIds: [],
      };
      releaseRpc({ rootCommanderId: "cmd-B", workspaceId: "ws-1" });
      assert.equal(await pending, false);
      assert.equal(opened, 0);
      assert.equal(noRootCalls, 0);
    }

    // Scenario C: Active workspace/agent changes while RPC is in flight -> stale context cancels jump
    {
      let contextStale = false;
      let opened = 0;
      let releaseRpc!: (v: { rootCommanderId: string; workspaceId: string | null } | null) => void;

      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: () =>
          new Promise((resolve) => {
            releaseRpc = resolve;
          }),
        openDashboard: () => {
          opened += 1;
        },
        onNoRootCommander: () => {},
        isContextStale: () => contextStale,
      });

      const pending = controller.press();
      contextStale = true;
      releaseRpc({ rootCommanderId: "cmd-A", workspaceId: "ws-1" });
      assert.equal(await pending, false);
      assert.equal(opened, 0);
    }
  });

  it("v0.19.1 Wave 4B [P2-8]: event drawer prioritizes actorAgentId real title and disambiguator over actorRoleId, and panel section seeds agentTitles", async () => {
    const {
      buildSwarmDashboardAgentDisplayPartsMap,
      resolveSwarmEventActorDisplay,
    } = await import("../swarm-dashboard-model.ts");

    const board = {
      runId: "run-1",
      rootCommanderId: "cmd-1",
      workspaceId: "ws-1",
      generation: 1,
      revision: 1,
      eventSeq: 2,
      status: "active",
      tasks: [
        {
          taskId: "T-1",
          title: "UI A",
          status: "in_progress",
          ownerAgentId: "fe111111-1111-4444-8888-11111111aaaa",
          ownerRoleId: "frontend",
        },
        {
          taskId: "T-2",
          title: "UI B",
          status: "in_progress",
          ownerAgentId: "fe222222-1111-4444-8888-11111111bbbb",
          ownerRoleId: "frontend",
        },
      ],
      agreements: [],
      fileClaims: [],
      recentMessages: [],
      agentTitles: [
        { agentId: "fe111111-1111-4444-8888-11111111aaaa", title: "[frontend] 页面适配" },
        { agentId: "fe222222-1111-4444-8888-11111111bbbb", title: "[frontend] 页面适配" },
      ],
    } as unknown as Parameters<typeof buildSwarmDashboardAgentDisplayPartsMap>[0];

    const partsMap = buildSwarmDashboardAgentDisplayPartsMap(board, []);

    // Event carrying BOTH actorAgentId and actorRoleId MUST resolve real title + disambiguator (NOT hide behind actorRoleId!)
    const actorA = resolveSwarmEventActorDisplay(
      {
        actorAgentId: "fe111111-1111-4444-8888-11111111aaaa",
        actorRoleId: "frontend",
      },
      partsMap,
    );
    const actorB = resolveSwarmEventActorDisplay(
      {
        actorAgentId: "fe222222-1111-4444-8888-11111111bbbb",
        actorRoleId: "frontend",
      },
      partsMap,
    );
    assert.equal(actorA.label, "frontend · 页面适配");
    assert.equal(actorB.label, "frontend · 页面适配");
    assert.ok(actorA.disambiguator && actorB.disambiguator);
    assert.notEqual(actorA.disambiguator, actorB.disambiguator);

    // Event without actorAgentId falls back cleanly to actorRoleId
    const roleOnly = resolveSwarmEventActorDisplay(
      { actorRoleId: "reviewer" },
      partsMap,
    );
    assert.equal(roleOnly.label, "reviewer");
    assert.equal(roleOnly.disambiguator, null);

    // Event without actorAgentId/actorRoleId falls back to ownerAgentId (with real title + disambiguator)
    const ownerFallback = resolveSwarmEventActorDisplay(
      {
        ownerAgentId: "fe111111-1111-4444-8888-11111111aaaa",
      },
      partsMap,
    );
    assert.equal(ownerFallback.label, "frontend · 页面适配");
    assert.equal(ownerFallback.disambiguator, actorA.disambiguator);
  });

  it("v0.19.1 Wave 5B [R3-2-P2-3]: multi-root Composer picker rechecks live state on select, refreshing remaining candidates or closing when all runs ended", async () => {
    const {
      deriveComposerSwarmPillView,
      resolveComposerSwarmPickerSelection,
    } = await import("../settings-layout-model.ts");

    const nowMs = 1_700_000_000_000;
    const inactiveSwarmMode = {
      enabled: false,
      providers: [] as string[],
      providerPolicy: "filter" as const,
      maxDepth: 2 as const,
      concurrencyMode: "multiplier" as const,
      multiplier: 4,
      targetConcurrency: 16,
      durationHours: 24 as const,
      activatedAt: null,
      expiresAt: null,
    };

    // Popover initially opened with [root-A, root-B].
    // Scenario 1: root-A finishes while root-B is still draining -> clicking root-A MUST NOT navigate;
    // returns "refresh" with only [root-B] so the picker updates in place.
    const liveViewOnlyB = deriveComposerSwarmPillView({
      teamEnabled: true,
      swarmMode: inactiveSwarmMode,
      badge: {
        workspaceId: "ws-1",
        activeRuns: 0,
        drainingRuns: 1,
        swarmRunning: 0,
        swarmRootCommanderIds: ["root-B"],
      } as unknown as Parameters<typeof deriveComposerSwarmPillView>[0]["badge"],
      nowMs,
    });
    const clickEndedA = resolveComposerSwarmPickerSelection({
      selected: { rootCommanderId: "root-A", workspaceId: "ws-1" },
      liveView: liveViewOnlyB,
      currentWorkspaceId: "ws-1",
    });
    assert.deepEqual(clickEndedA, {
      action: "refresh",
      candidates: [{ rootCommanderId: "root-B", workspaceId: "ws-1" }],
    });

    // Clicking the still-draining root-B navigates cleanly
    const clickDrainingB = resolveComposerSwarmPickerSelection({
      selected: { rootCommanderId: "root-B", workspaceId: "ws-1" },
      liveView: liveViewOnlyB,
      currentWorkspaceId: "ws-1",
    });
    assert.deepEqual(clickDrainingB, {
      action: "open",
      target: { rootCommanderId: "root-B", workspaceId: "ws-1" },
    });

    // Scenario 2: BOTH root-A and root-B finish -> clicking root-A MUST NOT navigate and closes picker
    const liveViewAllEnded = deriveComposerSwarmPillView({
      teamEnabled: true,
      swarmMode: inactiveSwarmMode,
      badge: {
        workspaceId: "ws-1",
        activeRuns: 0,
        drainingRuns: 0,
        swarmRunning: 0,
        swarmRootCommanderIds: [],
      } as unknown as Parameters<typeof deriveComposerSwarmPillView>[0]["badge"],
      nowMs,
    });
    const clickAfterAllEnded = resolveComposerSwarmPickerSelection({
      selected: { rootCommanderId: "root-A", workspaceId: "ws-1" },
      liveView: liveViewAllEnded,
      currentWorkspaceId: "ws-1",
    });
    assert.deepEqual(clickAfterAllEnded, { action: "close" });

    // Scenario 3 (Wave 6B R4-2-P2 (3)): Even while Swarm is actively enabled, clicking a root
    // that is NO LONGER in live verifiedRootCommanderIds MUST NOT bypass validation!
    // 3a: root-A ended while root-B is still active/draining -> refreshes picker to only [root-B]
    const liveViewActiveSwarmOnlyB = deriveComposerSwarmPillView({
      teamEnabled: true,
      swarmMode: {
        ...inactiveSwarmMode,
        enabled: true,
        activatedAt: nowMs - 1_000,
        expiresAt: nowMs + 60_000,
      },
      badge: {
        workspaceId: "ws-1",
        activeRuns: 0,
        drainingRuns: 1,
        swarmRunning: 0,
        swarmRootCommanderIds: ["root-B"],
      } as unknown as Parameters<typeof deriveComposerSwarmPillView>[0]["badge"],
      nowMs,
    });
    const clickEndedAWhileSwarmActive = resolveComposerSwarmPickerSelection({
      selected: { rootCommanderId: "root-A", workspaceId: "ws-1" },
      liveView: liveViewActiveSwarmOnlyB,
      currentWorkspaceId: "ws-1",
    });
    assert.deepEqual(clickEndedAWhileSwarmActive, {
      action: "refresh",
      candidates: [{ rootCommanderId: "root-B", workspaceId: "ws-1" }],
    });

    // Clicking root-B (which IS in verifiedRootCommanderIds) opens cleanly
    const clickValidBWhileSwarmActive = resolveComposerSwarmPickerSelection({
      selected: { rootCommanderId: "root-B", workspaceId: "ws-1" },
      liveView: liveViewActiveSwarmOnlyB,
      currentWorkspaceId: "ws-1",
    });
    assert.deepEqual(clickValidBWhileSwarmActive, {
      action: "open",
      target: { rootCommanderId: "root-B", workspaceId: "ws-1" },
    });

    // 3b: Swarm is actively enabled, but ALL runs finished (verifiedRootCommanderIds empty) -> closes picker without navigating
    const liveViewActiveSwarmNone = deriveComposerSwarmPillView({
      teamEnabled: true,
      swarmMode: {
        ...inactiveSwarmMode,
        enabled: true,
        activatedAt: nowMs - 1_000,
        expiresAt: nowMs + 60_000,
      },
      badge: {
        workspaceId: "ws-1",
        activeRuns: 0,
        drainingRuns: 0,
        swarmRunning: 0,
        swarmRootCommanderIds: [],
      } as unknown as Parameters<typeof deriveComposerSwarmPillView>[0]["badge"],
      nowMs,
    });
    const clickEndedAWhenAllFinishedActiveSwarm = resolveComposerSwarmPickerSelection({
      selected: { rootCommanderId: "root-A", workspaceId: "ws-1" },
      liveView: liveViewActiveSwarmNone,
      currentWorkspaceId: "ws-1",
    });
    assert.deepEqual(clickEndedAWhenAllFinishedActiveSwarm, { action: "close" });
  });

  it("v0.19.1 Wave 5B [R3-2-P2-7]: SwarmActivityController full reload catch-up applies agentTitles writes and removedAgentTitleIds deletions in page order across board and historical events", async () => {
    const { SwarmActivityController } = await import("../swarm-activity-store.ts");
    const {
      buildSwarmDashboardAgentDisplayPartsMap,
      resolveSwarmEventActorDisplay,
    } = await import("../swarm-dashboard-model.ts");

    const baseTask = {
      taskId: "t-1",
      parentTaskId: null,
      roleId: "backend",
      title: "Fix catch-up titles",
      status: "in_progress" as const,
      isolation: "inherit" as const,
      ownerAgentId: "agent-keep-1111",
      ownerRoleId: "backend",
      workspaceId: "ws-1",
      ownerWorkspaceId: "ws-1",
      ownerNavigable: true,
      attempt: 1,
      dependsOn: [],
      waitingOn: null,
      waitingRefs: [],
      blockerSummary: null,
      needsContractReview: false,
      claimCount: 0,
      reviewSummary: null,
      branchName: null,
      allowLeadSpawn: false,
      integrationStatus: "none" as const,
      updatedAtMs: 1_700_000_000_000,
      version: 1,
    };

    const makeBoard = (
      revision: number,
      eventSeq: number,
      agentTitles: readonly { readonly agentId: string; readonly title: string }[],
      agentTitlesAuthoritative = true,
    ) =>
      ({
        runId: "run-catchup-1",
        generation: 1,
        status: "active" as const,
        revision,
        eventSeq,
        evictedThroughSeq: 0,
        maxDepth: 2,
        snapshotUpdatedAtMs: 1_700_000_000_000 + revision * 1_000,
        authoritativeCapacity: {
          totalCap: 4,
          totalRunning: 1,
          totalStandby: 0,
          totalReserved: 0,
          totalPendingWakeup: 0,
          totalAvailableSlots: 3,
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
          bottleneckReason: "none" as const,
          recommendedAction: "none" as const,
        },
        counts: {
          total: 1,
          pending: 0,
          claimed: 0,
          inProgress: 1,
          blocked: 0,
          done: 0,
          failed: 0,
          cancelled: 0,
        },
        tasks: [baseTask],
        contracts: [],
        fileClaims: [],
        recentMessages: [],
        brief: null,
        agentTitles,
        agentTitlesAuthoritative,
      }) as unknown as Awaited<
        ReturnType<
          ConstructorParameters<typeof SwarmActivityController>[0]["transport"]["getBoardDetail"]
        >
      >["board"];

    let fullLoadCall = 0;
    const changeCalls: number[] = [];

    const controller = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-root-1",
      transport: {
        getBoardDetail: async () => {
          fullLoadCall += 1;
          if (fullLoadCall === 1) {
            // Initial load at rev 1 with agent-old, agent-keep, and agent-history-only
            return {
              ok: true,
              found: true,
              board: makeBoard(1, 2, [
                { agentId: "agent-old-0000", title: "[backend] Stale Deleted Title" },
                { agentId: "agent-keep-1111", title: "[backend] Keep Title" },
                { agentId: "agent-hist-9999", title: "[qa] Retained Older Actor" },
              ]),
            };
          }
          // Second full load: getBoardDetail returns rev 1 baseline BEFORE catch-up to rev 3
          return {
            ok: true,
            found: true,
            board: makeBoard(1, 2, [
              { agentId: "agent-old-0000", title: "[backend] Stale Deleted Title" },
              { agentId: "agent-keep-1111", title: "[backend] Keep Title" },
            ]),
          };
        },
        getEvents: async () => {
          if (fullLoadCall === 1) {
            return {
              ok: true,
              runId: "run-catchup-1",
              generation: 1,
              revision: 1,
              eventSeq: 2,
              evictedThroughSeq: 0,
              events: [
                {
                  seq: 1,
                  atMs: 1_700_000_000_100,
                  kind: "task_created" as const,
                  runId: "run-catchup-1",
                  generation: 1,
                  revision: 1,
                  taskId: "t-1",
                  actorAgentId: "agent-hist-9999",
                  actorRoleId: "qa",
                  summary: "Older page actor created task",
                },
                {
                  seq: 2,
                  atMs: 1_700_000_000_200,
                  kind: "claimed" as const,
                  runId: "run-catchup-1",
                  generation: 1,
                  revision: 1,
                  taskId: "t-1",
                  actorAgentId: "agent-old-0000",
                  actorRoleId: "backend",
                  summary: "Old agent claimed task",
                },
              ],
              hasMore: false,
              nextBeforeSeq: null,
              nextAfterSeq: 2,
              needsResync: false,
            };
          }
          // Second full load: getEvents reports revision 3 / eventSeq 4 -> triggers catch-up loop!
          return {
            ok: true,
            runId: "run-catchup-1",
            generation: 1,
            revision: 3,
            eventSeq: 4,
            evictedThroughSeq: 0,
            events: [
              {
                seq: 2,
                atMs: 1_700_000_000_200,
                kind: "claimed" as const,
                runId: "run-catchup-1",
                generation: 1,
                revision: 1,
                taskId: "t-1",
                actorAgentId: "agent-old-0000",
                actorRoleId: "backend",
                summary: "Old agent claimed task",
              },
            ],
            hasMore: false,
            nextBeforeSeq: null,
            nextAfterSeq: 2,
            needsResync: false,
          };
        },
        getChanges: async (input) => {
          changeCalls.push(input.afterSeq);
          if (input.afterSeq === 2) {
            // Catch-up page 1 (rev 1 -> rev 2): removes agent-old, writes agent-temp & agent-new
            return {
              ok: true,
              runId: "run-catchup-1",
              generation: 1,
              revision: 2,
              eventSeq: 4,
              evictedThroughSeq: 0,
              events: [
                {
                  seq: 3,
                  atMs: 1_700_000_000_300,
                  kind: "reassigned" as const,
                  runId: "run-catchup-1",
                  generation: 1,
                  revision: 2,
                  taskId: "t-1",
                  actorAgentId: "agent-new-2222",
                  actorRoleId: "backend",
                  summary: "Reassigned during catch-up page 1",
                },
              ],
              nextAfterSeq: 3,
              hasMore: true,
              needsResync: false,
              tasks: [baseTask],
              changedSections: ["tasks", "events"],
              agentTitles: [
                { agentId: "agent-temp-3333", title: "[backend] Temp V1" },
                { agentId: "agent-new-2222", title: "[backend] Fresh Worker" },
              ],
              removedAgentTitleIds: ["agent-old-0000"],
            } as unknown as Awaited<
              ReturnType<
                ConstructorParameters<typeof SwarmActivityController>[0]["transport"]["getChanges"]
              >
            >;
          }
          // Catch-up page 2 (rev 2 -> rev 3): deletes agent-temp written in page 1, updates agent-keep
          return {
            ok: true,
            runId: "run-catchup-1",
            generation: 1,
            revision: 3,
            eventSeq: 4,
            evictedThroughSeq: 0,
            events: [
              {
                seq: 4,
                atMs: 1_700_000_000_400,
                kind: "status_changed" as const,
                runId: "run-catchup-1",
                generation: 1,
                revision: 3,
                taskId: "t-1",
                actorAgentId: "agent-keep-1111",
                actorRoleId: "backend",
                summary: "Completed catch-up page 2",
              },
            ],
            nextAfterSeq: 4,
            hasMore: false,
            needsResync: false,
            tasks: [baseTask],
            changedSections: ["tasks", "events"],
            agentTitles: [
              { agentId: "agent-keep-1111", title: "[backend] Keep Updated" },
            ],
            removedAgentTitleIds: ["agent-temp-3333"],
          } as unknown as Awaited<
            ReturnType<
              ConstructorParameters<typeof SwarmActivityController>[0]["transport"]["getChanges"]
            >
          >;
        },
        subscribeUpdates: () => () => {},
      },
    });

    await controller.refreshFull();
    assert.equal(
      controller.getSnapshot().agentTitlesById.get("agent-old-0000"),
      "[backend] Stale Deleted Title",
    );

    // Trigger same-run full reload with 2-page catch-up
    await controller.refreshFull();
    const snap = controller.getSnapshot();

    assert.deepEqual(changeCalls, [2, 3]);
    assert.equal(snap.board?.revision, 3);
    assert.equal(
      snap.agentTitlesById.has("agent-old-0000"),
      false,
      "agent-old deleted in catch-up page 1 MUST be purged from snapshot.agentTitlesById even when still referenced by retained historical events",
    );
    assert.equal(
      snap.agentTitlesById.has("agent-temp-3333"),
      false,
      "agent-temp added in catch-up page 1 and deleted in page 2 MUST be absent after ordered reconciliation",
    );
    assert.equal(
      snap.agentTitlesById.get("agent-new-2222"),
      "[backend] Fresh Worker",
    );
    assert.equal(
      snap.agentTitlesById.get("agent-keep-1111"),
      "[backend] Keep Updated",
    );
    assert.equal(
      snap.agentTitlesById.get("agent-hist-9999"),
      "[qa] Retained Older Actor",
      "Older history-page actor title NOT in removedAgentTitleIds MUST stay protected",
    );

    // Verify board.agentTitles also dropped agent-old and agent-temp
    const boardTitleIds = new Set(
      (
        (snap.board as unknown as { agentTitles?: readonly { agentId: string }[] })
          ?.agentTitles ?? []
      ).map((e) => e.agentId),
    );
    assert.equal(boardTitleIds.has("agent-old-0000"), false);
    assert.equal(boardTitleIds.has("agent-temp-3333"), false);
    assert.equal(boardTitleIds.has("agent-new-2222"), true);

    // Verify historical event actor display for agent-old NO LONGER renders the deleted stale title
    const displayParts = buildSwarmDashboardAgentDisplayPartsMap(
      snap.board,
      snap.events,
      snap.agentTitlesById,
    );
    const oldEvent = snap.events.find((ev) => ev.actorAgentId === "agent-old-0000");
    assert.ok(oldEvent);
    const oldActorDisplay = resolveSwarmEventActorDisplay(oldEvent, displayParts);
    assert.ok(
      !oldActorDisplay.label?.includes("Stale Deleted Title"),
      `Historical event must not display deleted title, got: ${oldActorDisplay.label}`,
    );

    controller.dispose();
  });

  it("[v0.19.2] confirms right-side dashboards using presence and window geometry", () => {
    // Runtime smoke check with exported SWARM_DASHBOARD_PANEL_ID + presence registry + geometry
    const panelId = swarmTaskModelModule.SWARM_DASHBOARD_PANEL_ID;
    const presenceRegistry =
      settingsLayoutModelModule.createSwarmDashboardPresenceRegistry();
    presenceRegistry.upsert("dash-1", {
      workspaceId: "ws-1",
      tabId: "tab-board",
      rootCommanderId: "cmd-root-1",
      rect: { x: 640, y: 40, width: 560, height: 780 },
    });
    const rightVisibleIds =
      settingsLayoutModelModule.listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: {
          focusedPaneId: "pane-left",
          focusedTabId: "tab-chat",
          explorer: { visible: false },
          panes: [
            {
              id: "pane-left",
              kind: "main",
              tabIds: ["tab-chat"],
              activeTabId: "tab-chat",
            },
            {
              id: "pane-right",
              kind: "main",
              tabIds: ["tab-board"],
              activeTabId: "tab-board",
            },
          ],
          tabs: [
            {
              id: "tab-chat",
              paneId: "pane-left",
              panelId: "paseo/agent",
              locations: ["workspace"],
              title: "Commander",
              modified: false,
              params: { agentId: "cmd-root-1" },
            },
            {
              id: "tab-board",
              paneId: "pane-right",
              panelId: `paseo-team-manager/${panelId}`,
              locations: ["workspace", "explorer"],
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-root-1" },
            },
          ],
        },
        panelId,
        workspaceId: "ws-1",
        currentAgentId: "cmd-root-1",
        supportsDesktopSplitPanes: true,
        presenceEntries: presenceRegistry.getWorkspaceEntries("ws-1"),
        pillRect: { x: 120, y: 740, width: 110, height: 28 },
        pillWindowWidth: 1200,
        pillWindowHeight: 840,
        currentWindowWidth: 1200,
        currentWindowHeight: 840,
      });
    assert.deepEqual(rightVisibleIds, ["cmd-root-1"]);

    const key = settingsLayoutModelModule.buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "cmd-root-1",
      swarmActive: true,
      verifiedRootCommanderIds: ["cmd-root-1"],
    });
    assert.equal(
      settingsLayoutModelModule.shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["cmd-root-1"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: key,
        visibleRightDashboardRootIds: rightVisibleIds,
        resolvedTargetCache: {
          key,
          status: "ready",
          target: { rootCommanderId: "cmd-root-1", workspaceId: "ws-1" },
        },
      }),
      true,
    );
    // P2-4 contract: bottom-aligned baseline & strict same-column guard for 1px hidden anchor
    assert.equal(
      settingsLayoutModelModule.isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: { x: 640, y: 40, width: 560, height: 670 },
        pillRect: { x: 16, y: 700, width: 110, height: 32 },
      }),
      false,
    );
    assert.equal(
      settingsLayoutModelModule.isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: { x: 640, y: 40, width: 560, height: 780 },
        pillRect: { x: 640, y: 731, width: 1, height: 1 },
      }),
      false,
    );
    presenceRegistry.clear();
  });

  it("v0.21.0 Wave 2B: formats dispatch style and gives confirmed settings precedence over stale workspace data", () => {
    const nowMs = 1_770_000_000_000;
    const staleWorkspaceSummary = {
      enabled: true,
      active: true,
      expired: false,
      providers: [] as string[],
      providerPolicy: "filter" as const,
      maxDepth: 2 as const,
      concurrencyMode: "target" as const,
      multiplier: 4,
      targetConcurrency: 128,
      durationHours: 6 as const,
      activatedAt: nowMs - 60_000,
      expiresAt: nowMs + 6 * 3_600_000 - 60_000,
      remainingMs: 6 * 3_600_000 - 60_000,
    };

    // Unconfirmed settings: uses workspace snapshot's top-level swarmDispatchStyle (or balanced if legacy server omitted it)
    const legacySource = settingsLayoutModelModule.resolveEffectivePanelSwarmSource({
      scopedSwarmMode: staleWorkspaceSummary,
      confirmedSwarmMode: undefined,
      fallbackSwarmMode: undefined,
      nowMs,
    });
    assert.equal(
      settingsLayoutModelModule.deriveSwarmBannerView(legacySource, nowMs, {
        dispatchStyle: undefined,
      }).dispatchStyle,
      "balanced",
    );
    assert.equal(
      settingsLayoutModelModule.deriveSwarmBannerView(legacySource, nowMs, {
        dispatchStyle: "aggressive",
      }).dispatchStyle,
      "aggressive",
    );

    // Confirmed settings: local aggressive preference overrides stale balanced workspace snapshot
    const confirmedAggressive = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      concurrencyMode: "target",
      targetConcurrency: 128,
      dispatchStyle: "aggressive",
      nowMs,
    });
    const confirmedSource = settingsLayoutModelModule.resolveEffectivePanelSwarmSource({
      scopedSwarmMode: staleWorkspaceSummary,
      confirmedSwarmMode: confirmedAggressive,
      fallbackSwarmMode: confirmedAggressive,
      nowMs,
    });
    const banner = settingsLayoutModelModule.deriveSwarmBannerView(
      confirmedSource,
      nowMs + 10_000,
      { dispatchStyle: "balanced" },
    );
    assert.equal(banner.dispatchStyle, "aggressive");
  });

  it("v0.21.0 Fix Wave 3B P2-1: TeamPanel treats confirmed defaults (swarmMode=undefined) as Off instead of falling back to stale manual high fan-out workspace snapshot", () => {
    const nowMs = 1_770_000_000_000;
    const staleManualHighFanOutSnapshot = {
      enabled: true,
      active: true,
      expired: false,
      providers: [] as string[],
      providerPolicy: "filter" as const,
      maxDepth: 2 as const,
      concurrencyMode: "target" as const,
      multiplier: 4,
      targetConcurrency: 128,
      durationHours: null,
      fixedExpiresAt: null,
      activatedAt: nowMs - 60_000,
      expiresAt: null,
      remainingMs: null,
    };

    const restoredDefaultSource =
      settingsLayoutModelModule.resolveEffectivePanelSwarmSource({
        scopedSwarmMode: staleManualHighFanOutSnapshot,
        confirmedSwarmMode: undefined,
        hasConfirmedSettings: true,
        fallbackSwarmMode: undefined,
        nowMs,
      });
    const restoredBanner = settingsLayoutModelModule.deriveSwarmBannerView(
      restoredDefaultSource,
      nowMs,
      {
        enforceSwarmDispatch: false,
        dispatchStyle: "aggressive",
      },
    );
    assert.equal(restoredBanner.active, false);
    assert.equal(restoredBanner.enabled, false);
    assert.equal(restoredBanner.dispatchStyle, "balanced");
    assert.equal(restoredBanner.enforceSwarmDispatch, true);
    assert.equal(
      settingsLayoutModelModule.shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        boardStatus: null,
        isPanelVisible: true,
        workspaceId: "ws-restore-defaults",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: undefined,
        hasConfirmedSettings: true,
        nowMs,
      }),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// v0.22.0 worker pool: panel card, activity feed, and collaboration view.
// Each view renders once with its real models and wording. Effects do not run,
// except in `createLiveView`.
// ---------------------------------------------------------------------------

interface ViewNode {
  readonly type: unknown;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly unknown[];
}

type ViewLocale = "en" | "zh-CN";
const VIEW_LOCALES: readonly ViewLocale[] = ["en", "zh-CN"];

function readViewLocale(fileName: string): unknown {
  return JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "client", "locales", fileName), "utf8"),
  );
}

const VIEW_WORDING = {
  en: {
    messages: readViewLocale("en.json"),
    swarmMessages: readViewLocale("swarm.en.json"),
  },
  "zh-CN": {
    messages: readViewLocale("zh-CN.json"),
    swarmMessages: readViewLocale("swarm.zh-CN.json"),
  },
} as const;

function readWording(
  resource: unknown,
  key: string,
  params: Readonly<Record<string, unknown>> = {},
): string {
  const text = key
    .split(".")
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      resource,
    );
  assert.ok(typeof text === "string", `Missing wording for ${key}`);
  return text.replace(/\{\{(\w+)\}\}/g, (_placeholder, name: string) => {
    assert.ok(name in params, `${key} needs ${name}`);
    return String(params[name]);
  });
}

/** The component inside a `memo`, or the value itself. */
function readComponent(value: unknown): unknown {
  return typeof value === "object" && value && "compare" in value && "type" in value ? value.type : value;
}

function viewElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): ViewNode {
  const component = readComponent(type);
  if (component !== type) {
    // A memoized row renders in place, so that the tree of a view holds all that it shows.
    const row = (component as (props: unknown) => ViewNode)(props ?? {});
    return { ...row, props: { ...row.props, key: props?.key } };
  }
  return { type, props: props ?? {}, children: children.flat(Number.POSITIVE_INFINITY) };
}

/** Exports to replace, by import specifier. */
type ViewOverrides = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

function loadView<Module>(
  fileName: string,
  locale: ViewLocale,
  overrides: ViewOverrides = {},
): Module {
  const filePath = path.join(REPO_ROOT, "client", fileName);
  const getPalette = () => ({ bg: "#111111", border: "#222222", text: "#eeeeee" });
  const renderer = createRenderer();
  const modules: Readonly<Record<string, object>> = {
    ...renderer.modules,
    react: { ...renderer.react, createElement: viewElement },
    "@getpaseo/plugin/client": {
      useRpc: () => async () => ({ found: false, board: null }),
      useSubscription: () => {},
      useTranslation: (resource: unknown) => ({
        locale,
        t: (key: string, params?: Readonly<Record<string, unknown>>) =>
          readWording(resource, key, params),
      }),
    },
    "@getpaseo/plugin/client/ui": {
      FlatList: "FlatList",
      Icon: "Icon",
      Modal: "Modal",
      ScrollView: "ScrollView",
      useToast: () => ({ show: () => {} }),
    },
    "../shared/contracts.ts": contractsModule,
    "./accent-text.ts": accentTextModule,
    "./messages.ts": VIEW_WORDING[locale],
    "./model-spec-pills.tsx": {
      getSwarmBadgePalette: getPalette,
      getWorktreeBadgePalette: getPalette,
    },
    "./settings-layout-model.ts": settingsLayoutModelModule,
    "./stable-data.ts": stableDataModule,
    "./stable-hooks.ts": stableHooksModule,
    "./swarm-board-model.ts": swarmBoardModelModule,
    "./swarm-dashboard-model.ts": swarmDashboardModelModule,
    "./swarm-task-links.tsx": {
      SwarmTaskDependencyBadges: "SwarmTaskDependencyBadges",
      SwarmTaskMetaBadges: "SwarmTaskMetaBadges",
      SwarmTaskOwnerLink: "SwarmTaskOwnerLink",
    },
    "./swarm-task-model.ts": swarmTaskModelModule,
    "./swarm-translations.ts": VIEW_WORDING[locale],
  };
  const importModule = (specifier: string): object => {
    assert.ok(
      specifier in modules || specifier in overrides,
      `Unexpected import: ${specifier}`,
    );
    return { ...modules[specifier], ...overrides[specifier] };
  };
  const exported = evaluateTsx<Record<string, unknown>>(filePath, importModule, {
    classic: true, react: importModule("react"),
  });
  if (!overrides.react) {
    // Static views intentionally inspect only the first render, before effects run.
    for (const [name, value] of Object.entries(exported)) {
      const component = readComponent(value);
      if (typeof component === "function" && /^[A-Z]/.test(name)) {
        exported[name] = (props: unknown) => renderer.withHooks(name, () => component(props));
      }
    }
  }
  return exported as Module;
}

/** Runs one view with its state and effects. Load the view with `react`. */
function createLiveView() {
  const renderer = createRenderer();
  return {
    react: { ...renderer.react, createElement: viewElement },
    async settle(root?: () => unknown): Promise<unknown> {
      if (root) {
        renderer.withHooks("panel", () => {
          let element = root() as ViewNode;
          while (typeof element.type === "function") element = element.type(element.props) as ViewNode;
          return element;
        });
      }
      await flushReact();
      return renderer.latest("panel");
    },
    unmount: renderer.unmount,
  };
}

function findViewNodes(
  node: unknown,
  matches: (node: ViewNode) => boolean,
): readonly ViewNode[] {
  if (!node || typeof node !== "object") return [];
  const viewNode = node as ViewNode;
  return [
    ...(matches(viewNode) ? [viewNode] : []),
    ...viewNode.children.flatMap((child) => findViewNodes(child, matches)),
  ];
}

function findViewByTestId(node: unknown, testID: string): ViewNode | undefined {
  return findViewNodes(node, ({ props }) => props.testID === testID)[0];
}

function readPlainText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  return (node as ViewNode).children.map(readPlainText).join("");
}

/** What a reader sees below a node, one entry per Text. */
function readTexts(node: unknown): readonly string[] {
  return findViewNodes(node, ({ type }) => type === "Text").map(readPlainText);
}

const VIEW_THEME = {
  colors: {
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    border: "#2e3440",
    foreground: "#e5e9f0",
    foregroundMuted: "#9aa5b1",
    statusDanger: "#ef4444",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    surface0: "#0f172a",
    surface1: "#1e293b",
    surface2: "#334155",
  },
} as unknown as SwarmPanelSectionModule.SwarmPanelSectionProps["theme"];

const POOL_AGENT_PARTS = new Map(
  (
    [
      ["cmd-1", "Commander", null],
      ["agent-b1", "Backend", "#b1"],
      ["agent-b2", "Backend", "#b2"],
      ["agent-qa", "QA", null],
    ] as const
  ).map(([agentId, label, disambiguator]) => [
    agentId,
    {
      label,
      disambiguator,
      fullLabel: disambiguator ? `${label} · ${disambiguator}` : label,
    },
  ]),
);
const POOL_AGENT_LABELS = new Map(
  [...POOL_AGENT_PARTS].map(([agentId, { fullLabel }]) => [agentId, fullLabel]),
);

function makePoolWorker(
  agentId: string,
  state: SwarmPoolWorkerSummary["state"],
): SwarmPoolWorkerSummary {
  return {
    workerId: `worker-${agentId}`,
    agentId,
    roleId: "backend",
    provider: "codex",
    workspaceId: "ws-1",
    state,
    currentClaimId: null,
    currentTaskId: null,
    completedCount: 0,
    lastActiveAtMs: 0,
    idleSinceMs: null,
    retireRequested: false,
  };
}

function makePool(
  overrides: Partial<SwarmPoolProjection> = {},
): SwarmPoolProjection {
  return {
    poolProjectionVersion: 1,
    poolVersion: 1,
    desiredByRole: { backend: 3, qa: 2 },
    workerSummaries: [],
    queueSummary: {
      ready: 0,
      waitingDependency: 0,
      waitingResource: 0,
      waitingRoleCapacity: 0,
      waitingApproval: 0,
      pendingProposals: 0,
    },
    ...overrides,
  };
}

function makePanelProps(
  overrides: Partial<SwarmPanelSectionModule.SwarmPanelSectionProps> = {},
): SwarmPanelSectionModule.SwarmPanelSectionProps {
  return {
    workspaceId: "ws-1",
    rootCommanderId: "cmd-1",
    maxDepth: 2,
    agents: [],
    board: makeBoard({
      counts: { ...makeBoard().counts, pending: 3, blocked: 1 },
    }),
    authoritativeCapacityView: null,
    theme: VIEW_THEME,
    isNarrow: true,
    ...overrides,
  };
}

/** `useRpc` with these answers. Any other request stays open. */
function createUseRpc(
  answers: Readonly<Record<string, (input: never) => Promise<unknown>>>,
) {
  const stayOpen = () => new Promise(() => {});
  // Effects depend on the request function, so it must stay the same one.
  return ({ name }: { readonly name: string }) => answers[name] ?? stayOpen;
}

const BOARD_UNAVAILABLE: SwarmBoardDetailOutput = {
  found: false,
  ok: false,
  board: null,
  error: "swarm-board-unavailable",
};

describe("v0.22.0 SwarmPanelSection worker pool summary", () => {
  function renderPanel(
    overrides: Partial<SwarmPanelSectionModule.SwarmPanelSectionProps>,
    locale: ViewLocale = "en",
  ): unknown {
    const { SwarmPanelSection } = loadView<typeof SwarmPanelSectionModule>(
      "swarm-panel-section.tsx",
      locale,
    );
    return SwarmPanelSection(makePanelProps(overrides));
  }

  const pool = makePool({
    workerSummaries: (
      ["working", "assigned", "idle", "idle", "paused", "retired"] as const
    ).map((state, index) => makePoolWorker(`agent-${index}`, state)),
  });

  it("shows working, idle, and target workers next to the pending and blocked tasks", () => {
    for (const [locale, expected] of [
      [
        "en",
        [
          "Worker Pool · Working 2 · Idle 2 · Target 5",
          "Task Pool · Pending 3 · Blocked 1",
        ],
      ],
      [
        "zh-CN",
        [
          "工人池 · 工作中 2 · 空闲 2 · 目标 5",
          "任务池 · 待领取 3 · 阻塞 1",
        ],
      ],
    ] as const) {
      const tree = renderPanel({ pool }, locale);
      assert.deepEqual(
        readTexts(findViewByTestId(tree, "swarm-panel-pool")),
        expected,
      );
    }
  });

  it("puts the workers that have stopped first, in the warning color", () => {
    const { statusWarning, foregroundMuted } = VIEW_THEME.colors;
    /** The border of the pill, and its text. */
    const colorsOf = (tree: unknown) => {
      const pill = findViewByTestId(tree, "swarm-panel-worker-pool")!;
      const [pillStyle, textStyle] = [pill, pill.children[0] as ViewNode].map(
        ({ props }): { borderColor?: string; color?: string } =>
          Object.assign({}, ...[props.style].flat()),
      );
      return [pillStyle!.borderColor, textStyle!.color];
    };
    const partlyStopped = makePool({
      workerSummaries: [
        { ...makePoolWorker("agent-b1", "working"), pauseReason: "turn_failed" },
        makePoolWorker("agent-b2", "working"),
      ],
    });
    for (const [locale, expected] of [
      ["en", "Worker Pool · Stopped 1 · Working 1 · Idle 0 · Target 5"],
      ["zh-CN", "工人池 · 已停止 1 · 工作中 1 · 空闲 0 · 目标 5"],
    ] as const) {
      const tree = renderPanel({ pool: partlyStopped }, locale);
      assert.deepEqual(
        readTexts(findViewByTestId(tree, "swarm-panel-worker-pool")),
        [expected],
      );
      assert.deepEqual(colorsOf(tree), [statusWarning, statusWarning]);
    }
    const [border, label] = colorsOf(renderPanel({ pool }));
    assert.notEqual(border, statusWarning);
    assert.equal(label, foregroundMuted);
  });

  it("highlights the task pool only while something is blocked", () => {
    const borderColors = (board: WorkspaceSwarmBoardSummary) =>
      [
        findViewByTestId(renderPanel({ pool, board }), "swarm-panel-task-pool")!
          .props.style,
      ]
        .flat()
        .map((style) => (style as { borderColor?: string } | null)?.borderColor);
    const { counts } = makeBoard();
    assert.ok(
      borderColors(makeBoard({ counts: { ...counts, blocked: 1 } })).includes(
        VIEW_THEME.colors.statusWarning,
      ),
    );
    assert.ok(
      !borderColors(makeBoard({ counts: { ...counts, blocked: 0 } })).includes(
        VIEW_THEME.colors.statusWarning,
      ),
    );
  });

  it("leaves the task pool out until the board has loaded", () => {
    const tree = renderPanel({ pool, board: null });
    assert.ok(findViewByTestId(tree, "swarm-panel-worker-pool"));
    assert.equal(findViewByTestId(tree, "swarm-panel-task-pool"), undefined);
  });

  it("changes nothing else in the card, and nothing at all without a pool", () => {
    const poolTexts = readTexts(
      findViewByTestId(renderPanel({ pool }), "swarm-panel-pool"),
    );
    const legacyTexts = readTexts(renderPanel({}));
    assert.deepEqual(
      readTexts(renderPanel({ pool })).filter((text) => !poolTexts.includes(text)),
      legacyTexts,
    );
    for (const absent of [null, undefined]) {
      const tree = renderPanel({ pool: absent });
      assert.equal(findViewByTestId(tree, "swarm-panel-pool"), undefined);
      assert.deepEqual(readTexts(tree), legacyTexts);
    }
  });
});

describe("v0.22.0 SwarmPanelSection in use", () => {
  async function mountPanel(
    t: TestContext,
    {
      locale = "en",
      readDetail = async () => BOARD_UNAVAILABLE,
      events = [],
      ...overrides
    }: Partial<SwarmPanelSectionModule.SwarmPanelSectionProps> & {
      readonly locale?: ViewLocale;
      readonly readDetail?: (
        input: SwarmBoardDetailInput,
      ) => Promise<SwarmBoardDetailOutput>;
      readonly events?: readonly SwarmEvent[];
    },
  ) {
    const view = createLiveView();
    t.after(view.unmount);
    const { SwarmPanelSection } = loadView<typeof SwarmPanelSectionModule>(
      "swarm-panel-section.tsx",
      locale,
      {
        react: view.react,
        "@getpaseo/plugin/client": {
          useRpc: createUseRpc({
            [contractsModule.getSwarmBoardDetailRpc.name]: readDetail,
            [contractsModule.getSwarmEventsRpc.name]: async () => {
              const { runId, generation, revision } = props.board!;
              const eventSeq = events.at(-1)?.seq ?? 0;
              return {
                ok: true,
                runId,
                generation,
                revision,
                eventSeq,
                evictedThroughSeq: 0,
                events,
                nextAfterSeq: eventSeq,
                nextBeforeSeq: null,
                hasMore: false,
                needsResync: false,
              };
            },
          }),
        },
      },
    );
    const props = makePanelProps(overrides);
    let tree = await view.settle(() => SwarmPanelSection(props));
    return {
      readTexts: () => readTexts(tree),
      async press(matches: (node: ViewNode) => boolean): Promise<void> {
        const [button] = findViewNodes(
          tree,
          (node) => node.type === "Pressable" && matches(node),
        );
        await flushReact(button!.props.onPress as () => unknown);
        tree = await view.settle();
      },
    };
  }

  const isTasksTab = ({ props }: ViewNode) => props.key === "swarm-subtab-tasks";
  const isFeedTab = ({ props }: ViewNode) => props.key === "swarm-subtab-feed";
  const isRefreshButton = (node: ViewNode) => readPlainText(node) === "Refresh";

  it("counts the dependencies of a task in both languages", async (t) => {
    const board = makeBoard({
      tasks: [
        makeTask({ taskId: "schema" }),
        makeTask({ taskId: "api", dependsOn: ["schema"] }),
        makeTask({ taskId: "web", dependsOn: ["schema", "api"] }),
        // The badges below the task list these one by one.
        makeTask({
          taskId: "docs",
          dependsOn: ["schema", "api", "web"],
          waitingRefs: [{ kind: "task", taskId: "web" }],
        }),
      ],
    });
    for (const [locale, expected] of [
      ["en", ["Deps: 1", "Deps: 2"]],
      ["zh-CN", ["依赖：1", "依赖：2"]],
    ] as const) {
      const panel = await mountPanel(t, { board, locale });
      await panel.press(isTasksTab);
      const texts = panel.readTexts();
      assert.deepEqual(
        texts.filter((text) => /^(?:Deps|依赖)/.test(text)),
        expected,
      );
      assert.ok(!texts.some((text) => text.includes("{{")));
    }
  });

  it("words what became of a wake, and never shows its code", async (t) => {
    const summaries = ["turn_failed", "BRAND_NEW_CODE", "ACCEPTED", "Please review"];
    const events = summaries.map(
      (summary, index): SwarmEvent => ({
        seq: index + 1,
        revision: 1,
        atMs: 0,
        kind: "peer_wake",
        actorAgentId: "cmd-1",
        targetAgentId: "agent-b1",
        wakeReason: "mention",
        deliveryStatus: "deferred",
        summary,
      }),
    );
    for (const [locale, expected] of [
      ["en", ["The recipient's last turn failed.", "No further details.", "Please review"]],
      ["zh-CN", ["接收方上一轮运行失败。", "暂无更多说明。", "Please review"]],
    ] as const) {
      const panel = await mountPanel(t, { events, locale });
      await panel.press(isFeedTab);
      const texts = panel.readTexts();
      for (const text of expected) assert.ok(texts.includes(text), text);
      for (const code of ["turn_failed", "BRAND_NEW_CODE", "ACCEPTED"]) {
        assert.ok(!texts.some((text) => text.includes(code)), code);
      }
    }
  });

  it("asks for the pool with its own board request, but only a host that has pools", async (t) => {
    const request = { workspaceId: "ws-1", rootCommanderId: "cmd-1" };
    for (const [poolProjectionVersion, expected] of [
      [undefined, request],
      [null, request],
      [1, { ...request, poolProjectionVersion: 1 }],
    ] as const) {
      const requests: SwarmBoardDetailInput[] = [];
      const loaded: Array<WorkspaceSwarmBoardSummary | null> = [];
      const board = makeBoard({ revision: 6 });
      const panel = await mountPanel(t, {
        poolProjectionVersion,
        readDetail: async (input) => {
          requests.push(input);
          return { found: true, ok: true, board };
        },
        onDetailBoardChange: (_scopeKey, detail) => loaded.push(detail),
      });
      assert.deepEqual(requests, []);
      await panel.press(isRefreshButton);
      assert.deepEqual(requests, [expected]);
      assert.equal(loaded.at(-1), board);
    }
  });

  it("still warns about a corrupt run, which has no pool projection", async (t) => {
    const { watchdog } = makeBoard();
    const corruptBoard = makeBoard({
      watchdog: { ...watchdog, errorCount: 1, bottleneckReason: "snapshot_corrupt" },
    });
    const panel = await mountPanel(t, {
      board: null,
      poolProjectionVersion: 1,
      readDetail: async ({ poolProjectionVersion }) =>
        poolProjectionVersion
          ? BOARD_UNAVAILABLE
          : { found: true, ok: true, board: corruptBoard },
    });
    await panel.press(isRefreshButton);
    const word = (key: string) => readWording(VIEW_WORDING.en.messages, key);
    const texts = panel.readTexts();
    assert.ok(texts.includes(word("panel.swarm.snapshotCorruptNotice")));
    assert.ok(!texts.includes(word("panel.swarm.detailUnavailableError")));
  });
});

describe("v0.22.0 TeamPanel worker pool", () => {
  const pool = makePool({
    workerSummaries: [
      makePoolWorker("agent-b1", "working"),
      makePoolWorker("agent-b2", "idle"),
    ],
  });
  const newerPool = makePool({
    workerSummaries: [
      makePoolWorker("agent-b1", "idle"),
      makePoolWorker("agent-b2", "idle"),
    ],
  });

  function makeState(
    board: Partial<WorkspaceSwarmBoardSummary> = {},
    overrides: Partial<WorkspaceTeamStateOutput> = {},
  ): WorkspaceTeamStateOutput {
    const [activePreset] = settingsModule.DEFAULT_TEAM_SETTINGS.presets;
    return {
      workspaceId: "ws-1",
      cwd: "/repo",
      homeDir: "/home/me",
      effectiveEnabled: true,
      decisionSource: "global-default",
      excludedByDirectory: null,
      activePresetId: activePreset!.id,
      activePreset: activePreset!,
      activeCommanderId: "cmd-1",
      poolProjectionVersion: 1,
      sessionMemberOverrides: {},
      resolvedMembers: [],
      agents: [
        {
          ...makeAgent({ agentId: "cmd-1", isCommander: true }),
          agentWorkspaceId: "ws-1",
          cwd: "/repo",
          isExternalWorktree: false,
        },
      ],
      swarmBoard: makeBoard({ eventSeq: 1, ...board }),
      ...overrides,
    };
  }

  function answerWith(
    board: Partial<WorkspaceSwarmBoardSummary>,
  ): SwarmBoardDetailOutput {
    return { found: true, ok: true, board: makeBoard({ eventSeq: 1, ...board }) };
  }

  /** A mounted panel. Change `host` to change what the next request gets. */
  async function mountTeamPanel(
    t: TestContext,
    host: {
      state: WorkspaceTeamStateOutput;
      readDetail: () => Promise<SwarmBoardDetailOutput>;
    },
  ) {
    const requests: SwarmBoardDetailInput[] = [];
    const view = createLiveView();
    t.after(view.unmount);

    const agents: unknown[] = [];
    const workspace = { id: "ws-1", title: "Repo", directory: "/repo" };
    const layoutState = {
      focusedTabId: "team",
      explorer: { visible: true },
      panes: [{ id: "main", kind: "main", activeTabId: "team" }],
      tabs: [{ id: "team", paneId: "main" }],
    };
    const settingsStore = {
      values: settingsModule.DEFAULT_TEAM_SETTINGS,
      revision: "1",
      status: "ready",
      loaded: true,
    };
    const getPalette = () => ({ bg: "#111111", border: "#222222", text: "#eeeeee" });
    const card = loadView<typeof SwarmPanelSectionModule>(
      "swarm-panel-section.tsx",
      "en",
    );
    const { TeamWorkspacePanel } = loadView<typeof TeamPanelModule>(
      "team-panel.tsx",
      "en",
      {
        react: view.react,
        "@getpaseo/plugin/client": {
          useAgents: () => agents,
          useRpc: createUseRpc({
            // Each answer is a new object, even if nothing changed.
            [contractsModule.getWorkspaceTeamStateRpc.name]: async () =>
              structuredClone(host.state),
            [contractsModule.getSwarmBoardDetailRpc.name]: (
              input: SwarmBoardDetailInput,
            ) => {
              requests.push(input);
              return host.readDetail();
            },
          }),
          useWorkspace: (_id: string, select: (value: unknown) => unknown) =>
            select(workspace),
          useWorkspaceLayout: (
            _id: string,
            select = (value: unknown): unknown => value,
          ) => select(layoutState),
        },
        "@getpaseo/plugin/client/ui": {
          Loading: "Loading",
          SettingsSwitch: "SettingsSwitch",
        },
        "../shared/icon.ts": iconModule,
        "../shared/policy.ts": policyModule,
        "../shared/settings.ts": settingsModule,
        "../shared/swarm-mode.ts": swarmModeModule,
        "./model-spec-pills.tsx": {
          getParallelBadgePalette: getPalette,
          getPoolBadgePalette: getPalette,
          ModelPoolPillsList: "ModelPoolPillsList",
        },
        "./session-action-lock.ts": {
          subscribeSessionStateRefresh: () => () => {},
          useIsSessionActionLocked: () => false,
        },
        "./settings-store.ts": { useTeamSettingsStore: () => settingsStore },
        "./swarm-panel-section.tsx": { ...card },
        "./team-state.ts": teamStateModule,
      },
    );

    const props = {
      workspaceId: "ws-1",
      revision: 0,
      tab: { id: "team" },
      host: { id: "host-1" },
      layout: { compact: false },
      navigation: {},
      theme: VIEW_THEME,
    } as unknown as Parameters<typeof TeamWorkspacePanel>[0];
    let tree = await view.settle(() => TeamWorkspacePanel(props));

    const readCardProps = () => {
      const [node] = findViewNodes(
        tree,
        ({ type }) => type === card.SwarmPanelSection,
      );
      return node!
        .props as unknown as SwarmPanelSectionModule.SwarmPanelSectionProps;
    };
    const settle = async () => {
      tree = await view.settle();
    };
    return {
      requests,
      readCardProps,
      readTree: () => tree,
      settle,
      /** The worker line of the card, as a reader sees it. */
      readWorkers: () =>
        readTexts(
          findViewByTestId(
            card.SwarmPanelSection(readCardProps()),
            "swarm-panel-worker-pool",
          ),
        ),
      /** Loads the workspace state again, as an update of the run does. */
      async refresh(state = host.state): Promise<void> {
        host.state = state;
        await flushReact(() => readCardProps().onRefreshBoard!());
        await settle();
      },
    };
  }

  it("reads the pool of the run and shows it in the card", async (t) => {
    const panel = await mountTeamPanel(t, {
      state: makeState(),
      readDetail: async () => answerWith(pool),
    });
    assert.deepEqual(panel.requests, [
      { workspaceId: "ws-1", rootCommanderId: "cmd-1", poolProjectionVersion: 1 },
    ]);
    assert.deepEqual(panel.readCardProps().pool, pool);
    assert.equal(panel.readCardProps().poolProjectionVersion, 1);
    assert.deepEqual(panel.readWorkers(), [
      "Worker Pool · Working 1 · Idle 1 · Target 5",
    ]);
  });

  it("asks a host from before v0.22.0 for nothing new", async (t) => {
    const panel = await mountTeamPanel(t, {
      state: makeState({}, { poolProjectionVersion: undefined }),
      readDetail: async () => answerWith({}),
    });
    await panel.refresh(makeState({ eventSeq: 2 }, { poolProjectionVersion: undefined }));
    assert.deepEqual(panel.requests, []);
    assert.equal(panel.readCardProps().pool, null);
    assert.equal(panel.readCardProps().poolProjectionVersion, null);
    assert.deepEqual(panel.readWorkers(), []);

    // The card can still load a board of its own.
    act(() => panel.readCardProps().onDetailBoardChange!("ws-1:cmd-1", makeBoard({ revision: 6 })));
    await panel.settle();
    assert.equal(panel.readCardProps().pool, null);
  });

  it("reads the pool again once the board moves on, even without a new revision", async (t) => {
    const host = { state: makeState(), readDetail: async () => answerWith(pool) };
    const panel = await mountTeamPanel(t, host);
    await panel.refresh();
    assert.equal(panel.requests.length, 1);

    host.readDetail = async () => answerWith({ ...newerPool, eventSeq: 2 });
    await panel.refresh(makeState({ eventSeq: 2 }));
    assert.equal(panel.requests.length, 2);
    assert.deepEqual(panel.readWorkers(), [
      "Worker Pool · Working 0 · Idle 2 · Target 5",
    ]);
  });

  it("does not ask again for a run without a pool until it moves on", async (t) => {
    const panel = await mountTeamPanel(t, {
      state: makeState(),
      readDetail: async () => answerWith({}),
    });
    await panel.refresh();
    assert.equal(panel.requests.length, 1);
    assert.equal(panel.readCardProps().pool, null);
  });

  it("keeps the last pool through a failed read, which the next refresh repeats", async (t) => {
    const host = { state: makeState(), readDetail: async () => answerWith(pool) };
    const panel = await mountTeamPanel(t, host);
    const failures = [
      async () => BOARD_UNAVAILABLE,
      () => Promise.reject(new Error("offline")),
    ];
    for (const [index, readDetail] of failures.entries()) {
      host.readDetail = readDetail;
      await panel.refresh(makeState({ eventSeq: 2 }));
      assert.equal(panel.requests.length, 2 + index);
      assert.deepEqual(panel.readCardProps().pool, pool);
    }
    host.readDetail = async () => answerWith({ ...newerPool, eventSeq: 2 });
    await panel.refresh();
    assert.equal(panel.requests.length, 4);
    assert.deepEqual(panel.readCardProps().pool, newerPool);
  });

  it("never shows the pool of another run", async (t) => {
    const host = { state: makeState(), readDetail: async () => answerWith(pool) };
    const panel = await mountTeamPanel(t, host);

    const nextRun = { runId: "run-2", generation: 2, revision: 1 };
    let answer = (_detail: SwarmBoardDetailOutput) => {};
    host.readDetail = () => new Promise((resolve) => (answer = resolve));
    await panel.refresh(makeState(nextRun));
    assert.equal(panel.readCardProps().pool, null);

    answer(answerWith({ ...newerPool, ...nextRun }));
    await panel.settle();
    assert.deepEqual(panel.readCardProps().pool, newerPool);

    await panel.refresh(makeState({}, { swarmBoard: undefined }));
    assert.equal(
      findViewNodes(panel.readTree(), ({ props }) => "pool" in props).length,
      0,
    );
  });

  it("ignores an older answer that arrives late", async (t) => {
    const answers: Array<(detail: SwarmBoardDetailOutput) => void> = [];
    const panel = await mountTeamPanel(t, {
      state: makeState(),
      readDetail: () => new Promise((resolve) => answers.push(resolve)),
    });
    await panel.refresh(makeState({ eventSeq: 2 }));
    assert.equal(answers.length, 2);

    answers[1]!(answerWith({ ...newerPool, eventSeq: 2 }));
    await panel.settle();
    answers[0]!(answerWith(pool));
    await panel.settle();
    assert.deepEqual(panel.readCardProps().pool, newerPool);
  });

  it("takes the pool from a board that the card loaded, unless it came without one", async (t) => {
    const panel = await mountTeamPanel(t, {
      state: makeState(),
      readDetail: async () => answerWith(pool),
    });
    const { onDetailBoardChange } = panel.readCardProps();
    act(() => onDetailBoardChange!("ws-1:cmd-1", answerWith({ ...newerPool, eventSeq: 2 }).board));
    await panel.settle();
    assert.deepEqual(panel.readCardProps().pool, newerPool);

    for (const [scopeKey, board] of [
      ["ws-1:cmd-1", { eventSeq: 3 }],
      ["ws-1:cmd-1", null],
      ["ws-1:cmd-2", { ...pool, eventSeq: 4 }],
    ] as const) {
      act(() => onDetailBoardChange!(scopeKey, board && answerWith(board).board));
      await panel.settle();
      assert.deepEqual(panel.readCardProps().pool, newerPool);
    }
  });
});

describe("v0.22.0 SwarmEventFeed worker pool activity", () => {
  type FeedProps = SwarmEventDrawerModule.SwarmEventFeedProps;

  function makeActivity(
    seq: number,
    event: Omit<Partial<SwarmEvent>, "seq"> & Pick<SwarmEvent, "kind">,
  ): SwarmEvent {
    return { seq, revision: seq, atMs: 0, ...event };
  }

  function workerEvent(seq: number, summary: string): SwarmEvent {
    return makeActivity(seq, {
      kind: "worker_changed",
      workerId: "worker-agent-b1",
      ownerAgentId: "agent-b1",
      summary,
    });
  }

  function claimEvent(
    seq: number,
    summary: string,
    overrides: Partial<SwarmEvent> = {},
  ): SwarmEvent {
    return makeActivity(seq, {
      kind: "participant_changed",
      claimId: `claim-${seq}`,
      workerId: "worker-agent-b1",
      ownerAgentId: "agent-b1",
      taskId: "api",
      summary,
      ...overrides,
    });
  }

  /** The event cards, newest first. */
  function renderCards(
    events: readonly SwarmEvent[],
    overrides: Partial<FeedProps> = {},
    locale: ViewLocale = "en",
  ): readonly ViewNode[] {
    const { SwarmEventFeed } = loadView<typeof SwarmEventDrawerModule>(
      "swarm-event-drawer.tsx",
      locale,
    );
    const tree = SwarmEventFeed({
      events,
      totalEventCount: events.length,
      filter: { taskId: null, kind: null },
      evictedThroughSeq: 0,
      needsResync: false,
      hasMoreOlder: false,
      loadingOlder: false,
      agentLabelById: POOL_AGENT_LABELS,
      agentDisplayPartsById: POOL_AGENT_PARTS,
      theme: VIEW_THEME,
      embedded: true,
      onChangeFilter: () => {},
      onLoadOlder: () => {},
      onResync: () => {},
      ...overrides,
    });
    return findViewNodes(tree, ({ props }) =>
      String(props.key ?? "").startsWith("ev-"),
    );
  }

  /** The texts of each event card. */
  const readFeed = (...args: Parameters<typeof renderCards>) =>
    renderCards(...args).map(readTexts);

  it("words every worker state and claim status in both languages, with or without the pool", () => {
    assert.deepEqual(readFeed([workerEvent(1, "working")], {}, "zh-CN"), [
      ["工人变更", "工作中", "#1 · 版本 1", "Backend · #b1"],
    ]);
    assert.deepEqual(readFeed([claimEvent(2, "submitted")], {}, "zh-CN"), [
      ["参与者变更", "已提交", "#2 · 版本 2", "Backend · #b1 提交 api", "任务 api"],
    ]);

    const { pool } = VIEW_WORDING.en.swarmMessages as {
      pool: Record<"workerState" | "participantStatus", Record<string, string>>;
    };
    const params = { worker: "Backend · #b1", taskId: "api" };
    for (const locale of VIEW_LOCALES) {
      const word = (key: string) =>
        readWording(VIEW_WORDING[locale].swarmMessages, key, params);
      const position = locale === "en" ? "#1 · rev 1" : "#1 · 版本 1";
      for (const overrides of [{}, { pool: makePool() }]) {
        for (const state of Object.keys(pool.workerState)) {
          assert.deepEqual(readFeed([workerEvent(1, state)], overrides, locale), [
            [
              word("events.kind.worker_changed"),
              word(`pool.workerState.${state}`),
              position,
              "Backend · #b1",
            ],
          ]);
        }
        for (const status of Object.keys(pool.participantStatus)) {
          assert.deepEqual(readFeed([claimEvent(1, status)], overrides, locale), [
            [
              word("events.kind.participant_changed"),
              word(`pool.participantStatus.${status}`),
              position,
              word(`board.claimEvent.${status}`),
              word("events.taskRefLabel"),
            ],
          ]);
        }
      }
    }
  });

  it("never shows a state it has no wording for", () => {
    for (const locale of VIEW_LOCALES) {
      for (const raw of ["hibernating", "[REDACTED]"]) {
        const [poolCard, claimCard, workerCard] = readFeed(
          [
            workerEvent(1, raw),
            claimEvent(2, raw),
            makeActivity(3, { kind: "pool_changed", summary: raw }),
          ],
          { pool: makePool() },
          locale,
        );
        for (const card of [poolCard!, claimCard!, workerCard!]) {
          assert.ok(!card.join("\n").includes(raw), `${locale} shows ${raw}`);
        }
        assert.equal(workerCard![1], locale === "en" ? "Unknown" : "状态未知");
        assert.equal(claimCard![1], locale === "en" ? "#2 · rev 2" : "#2 · 版本 2");
      }
    }
  });

  it("words why a wake was not delivered, and never shows its code", () => {
    for (const [summary, en, zh] of [
      ["turn_failed", "The recipient's last turn failed.", "接收方上一轮运行失败。"],
      [
        "user_canceled",
        "The recipient's last turn was interrupted by the user.",
        "接收方上一轮被用户中断。",
      ],
      [
        "closed",
        "The recipient's session is closed and can't be reached.",
        "接收方的会话已关闭，联系不上。",
      ],
      [
        "circuit_breaker",
        "Notifications were too frequent or kept failing. They will retry automatically.",
        "通知发得太密或多次没送达，稍后自动重试。",
      ],
      ["BRAND_NEW_CODE", "No further details.", "暂无更多说明。"],
    ] as const) {
      const events = [
        makeActivity(1, {
          kind: "peer_wake",
          actorAgentId: "cmd-1",
          targetAgentId: "agent-qa",
          wakeReason: "mention",
          deliveryStatus: "deferred",
          summary,
        }),
      ];
      assert.deepEqual(readFeed(events), [
        [
          "Peer Wake",
          "Deferred (busy)",
          "#1 · rev 1",
          "Commander → QA · Mention",
          en,
        ],
      ]);
      assert.equal(readFeed(events, {}, "zh-CN")[0]!.at(-1), zh);
    }
  });

  it("says that a worker failed to start in place of the error code", () => {
    const failedStart = makeActivity(1, {
      kind: "watchdog_flagged",
      warningKind: "awaiting_permission",
      severity: "error",
      workerId: "worker-agent-b1",
      summary: "MODE_CEILING_EXCEEDED backend",
    });
    for (const [locale, expected] of [
      ["en", "A worker failed to start."],
      ["zh-CN", "工人启动失败。"],
    ] as const) {
      const [card] = readFeed([failedStart], {}, locale);
      assert.ok(card!.includes(expected));
      assert.ok(!card!.join("\n").includes("MODE_CEILING_EXCEEDED"));
    }
  });

  it("says what the watchdog warns about in the words of the panel, and colors it by severity", () => {
    for (const locale of VIEW_LOCALES) {
      const { messages, swarmMessages } = VIEW_WORDING[locale];
      for (const warningKind of SwarmWarningKindSchema.options) {
        // The watchdog names the worker of the claim as well, if there is one.
        for (const claim of [{}, { claimId: "claim-1", workerId: "worker-agent-b1" }]) {
          const warning = makeActivity(1, {
            kind: "watchdog_flagged",
            warningKind,
            severity: "warn",
            taskId: "api",
            ...claim,
          });
          assert.deepEqual(readFeed([warning], {}, locale), [
            [
              readWording(swarmMessages, "events.kind.watchdog_flagged"),
              locale === "en" ? "#1 · rev 1" : "#1 · 版本 1",
              readWording(messages, `panel.swarm.warningKinds.${warningKind}`),
              readWording(swarmMessages, "events.taskRefLabel", { taskId: "api" }),
            ],
          ]);
        }
      }
    }

    const { statusDanger, statusWarning } = VIEW_THEME.colors;
    for (const [severity, color] of [
      ["info", statusWarning],
      ["warn", statusWarning],
      ["error", statusDanger],
    ] as const) {
      const [card] = renderCards([
        makeActivity(1, {
          kind: "watchdog_flagged",
          warningKind: "suspected_stall",
          severity,
        }),
      ]);
      const [badge] = findViewNodes(card, ({ type }) => type === "Text");
      assert.deepEqual([badge!.props.style].flat().at(-1), { color }, severity);
    }
  });

  it("shows the first two lines of a message, or why it is hidden, and nothing if it is not a recent one", () => {
    const post = (seq: number) =>
      makeActivity(seq, {
        kind: "message_posted",
        messageId: `message-${seq}`,
        actorAgentId: "cmd-1",
      });
    const makeMessage = (id: number, body: string): WorkspaceSwarmMessageSummary => ({
      messageId: `message-${id}`,
      kind: "finding",
      fromAgentId: "cmd-1",
      fromRoleId: "commander",
      toAgentId: null,
      toRoleId: null,
      taskId: null,
      createdAtMs: 0,
      body,
    });
    const body = "The API is ready.\nThe docs follow.\nTests come last.";
    const events = [post(1), post(2), post(3)];
    const recentMessages = [makeMessage(2, "[REDACTED]"), makeMessage(3, body)];

    assert.deepEqual(readFeed(events, { recentMessages }), [
      ["Message", "#3 · rev 3", "Actor: Commander", body],
      [
        "Message",
        "#2 · rev 2",
        "Actor: Commander",
        "Hidden because this message may contain a secret.",
      ],
      ["Message", "#1 · rev 1", "Actor: Commander"],
    ]);
    assert.deepEqual(readFeed(events, { recentMessages }, "zh-CN"), [
      ["协作消息", "#3 · 版本 3", "执行者：Commander", body],
      ["协作消息", "#2 · 版本 2", "执行者：Commander", "这条消息可能含有密钥，正文已隐藏。"],
      ["协作消息", "#1 · 版本 1", "执行者：Commander"],
    ]);
    const [text] = findViewNodes(
      renderCards(events, { recentMessages })[0],
      (node) => node.type === "Text" && readPlainText(node) === body,
    );
    assert.equal(text!.props.numberOfLines, 2);
    // Until the board is there, no message is known.
    for (const overrides of [{}, { recentMessages: null }]) {
      assert.deepEqual(readFeed([post(3)], overrides), [
        ["Message", "#3 · rev 3", "Actor: Commander"],
      ]);
    }
  });

  it("writes the type of an event only once, even if there is nothing more to say", () => {
    for (const locale of VIEW_LOCALES) {
      for (const kind of SwarmEventKindSchema.options) {
        const label = readWording(
          VIEW_WORDING[locale].swarmMessages,
          `events.kind.${kind}`,
        );
        const [card] = readFeed([makeActivity(1, { kind })], {}, locale);
        assert.deepEqual(card!.filter((text) => text === label), [label]);
      }
    }
  });

  it("words the status of a task in both languages, and says when it was cancelled", () => {
    const change = {
      kind: "status_changed",
      taskId: "api",
      fromStatus: "in_progress",
      toStatus: "failed",
    } as const;
    const events = [
      makeActivity(1, change),
      makeActivity(2, { ...change, summary: "drop_task" }),
    ];
    const readChanges = (locale: ViewLocale) =>
      readFeed(events, {}, locale).map((card) => card[2]);
    assert.deepEqual(readChanges("zh-CN"), ["已取消", "进行中 → 失败"]);
    assert.deepEqual(readChanges("en"), ["Cancelled", "In Progress → Failed"]);
  });

  it("recognizes a handoff from the unfiltered events", () => {
    const commit = { revision: 7 };
    const submitted = claimEvent(1, "submitted", { ...commit, taskId: "web" });
    const claimed = claimEvent(2, "claimed", commit);

    assert.deepEqual(readFeed([claimed], { allEvents: [submitted, claimed] }), [
      [
        "Participant Update",
        "Joined",
        "#2 · rev 7",
        "Backend · #b1 finished web and picked up api",
        "Task api",
      ],
    ]);
    // The filtered list alone cannot tell.
    for (const allEvents of [undefined, null]) {
      assert.equal(
        readFeed([claimed], { allEvents })[0]![3],
        "Backend · #b1 claimed api",
      );
    }
  });

  it("marks tasks posted by a worker, and those still awaiting approval", () => {
    const events = [
      makeActivity(1, {
        kind: "task_created",
        taskId: "docs",
        toStatus: "pending",
        actorAgentId: "agent-b1",
      }),
    ];
    const pool = makePool({
      workerSummaries: [makePoolWorker("agent-b1", "working")],
    });
    const readCard = (task: Partial<WorkspaceSwarmTaskSummary>) =>
      readFeed(events, { pool, tasks: [makeTask({ taskId: "docs", ...task })] })[0];

    assert.deepEqual(readCard({ pendingReason: "waiting_approval" }), [
      "Task Created",
      "Worker proposal",
      "#1 · rev 1",
      "Posted by Backend · #b1",
      "Task docs",
    ]);
    assert.equal(readCard({ pendingReason: "ready" })![1], "Posted by worker");
  });

  it("credits a change to its actor, never to the worker the scheduler moved", () => {
    const readActor = (actorAgentId?: string) =>
      readFeed([
        claimEvent(1, "revoked", actorAgentId ? { actorAgentId } : {}),
      ])[0]!.filter((text) => text.startsWith("Actor:"));

    assert.deepEqual(readActor(), []);
    assert.deepEqual(readActor("agent-b1"), []);
    assert.deepEqual(readActor("cmd-1"), ["Actor: Commander"]);
  });

  it("leaves events from before v0.22.0 as they were", () => {
    const events = [
      makeActivity(1, {
        kind: "task_created",
        taskId: "api",
        toStatus: "pending",
        actorAgentId: "cmd-1",
      }),
      makeActivity(2, {
        kind: "status_changed",
        taskId: "api",
        fromStatus: "in_progress",
        toStatus: "done",
        ownerAgentId: "agent-b1",
      }),
      makeActivity(3, {
        kind: "file_claimed",
        taskId: "api",
        path: "src/api.ts",
        actorAgentId: "agent-b1",
      }),
      makeActivity(4, {
        kind: "peer_wake",
        actorAgentId: "cmd-1",
        targetAgentId: "agent-qa",
        wakeReason: "mention",
        deliveryStatus: "queued",
        summary: "Please review",
      }),
    ];
    const expected = [
      [
        "Peer Wake",
        "Queued (pending wake)",
        "#4 · rev 4",
        "Commander → QA · Mention",
        "Please review",
      ],
      ["File Claimed", "#3 · rev 3", "src/api.ts", "Task api", "Actor: Backend", "#b1"],
      [
        "Status Changed",
        "#2 · rev 2",
        "In Progress → Done",
        "Task api",
        "Actor: Backend",
        "#b1",
      ],
      ["Task Created", "#1 · rev 1", "Pending", "Task api", "Actor: Commander"],
    ];
    assert.deepEqual(readFeed(events), expected);
    assert.deepEqual(
      readFeed(events, { allEvents: events, tasks: [], pool: null }),
      expected,
    );
  });
});

describe("v0.22.0 SwarmCollaborationView seats and file occupancy", () => {
  type CollaborationProps =
    SwarmCollaborationModule.SwarmCollaborationViewProps;

  function renderCollaboration(
    overrides: Partial<CollaborationProps>,
    locale: ViewLocale = "en",
  ): unknown {
    const { SwarmCollaborationView } = loadView<typeof SwarmCollaborationModule>(
      "swarm-collaboration.tsx",
      locale,
    );
    return SwarmCollaborationView({
      board: makeBoard(),
      pool: makePool(),
      currentWorkspaceId: "ws-1",
      agentLabelById: POOL_AGENT_LABELS,
      agentDisplayPartsById: POOL_AGENT_PARTS,
      navigation: {},
      theme: VIEW_THEME,
      ...overrides,
    });
  }

  function makeSeat(
    seat: number,
    agentId: string,
    status: SwarmTaskParticipantSummary["status"],
  ): SwarmTaskParticipantSummary {
    return {
      claimId: `claim-${seat}`,
      slotId: `slot-${seat}`,
      workerId: `worker-${agentId}`,
      agentId,
      roleId: "backend",
      status,
      updatedAtMs: 0,
    };
  }

  function makeSharedTask(
    taskId: string,
    overrides: Partial<WorkspaceSwarmTaskSummary> = {},
  ): WorkspaceSwarmTaskSummary {
    return makeTask({
      taskId,
      title: `Title of ${taskId}`,
      status: "in_progress",
      claimMode: "collaborative",
      settlement: "all",
      maxParticipants: 3,
      // The server lists active claims before submissions.
      participants: [
        makeSeat(2, "agent-b2", "in_progress"),
        makeSeat(1, "agent-b1", "submitted"),
      ],
      participantCount: 2,
      submittedCount: 1,
      ...overrides,
    });
  }

  function makeFileClaim(
    overrides: Partial<WorkspaceSwarmFileClaimSummary> = {},
  ): WorkspaceSwarmFileClaimSummary {
    return {
      path: "src/api.ts",
      taskId: "api",
      ownerAgentId: "agent-b1",
      ownerRoleId: "backend",
      isolation: "worktree",
      workspaceId: "ws-b1",
      claimedAtMs: 1,
      ...overrides,
    };
  }

  const readTask = (tree: unknown, taskId: string) =>
    readTexts(findViewByTestId(tree, `swarm-collaboration-task-${taskId}`));

  it("shows each seat, the open ones, and how far the task is from settling", () => {
    const board = makeBoard({ tasks: [makeSharedTask("api")] });

    const tree = renderCollaboration({ board });
    assert.deepEqual(readTask(tree, "api"), [
      "Title of api",
      "Participants 2/3",
      "Everyone submits",
      "Submitted 1/3",
      "Seat 1",
      "Backend",
      "#b1",
      "Submitted",
      "Seat 2",
      "Backend",
      "#b2",
      "Working",
      "Open seat",
    ]);
    const progress = findViewByTestId(tree, "swarm-collaboration-progress-api");
    assert.equal(
      (progress!.children[0] as ViewNode).props.accessibilityLabel,
      "1 of 3 participants submitted, 3 required",
    );

    assert.deepEqual(readTask(renderCollaboration({ board }, "zh-CN"), "api"), [
      "Title of api",
      "参与者 2/3",
      "全员提交",
      "已提交 1/3",
      "席位 1",
      "Backend",
      "#b1",
      "已提交",
      "席位 2",
      "Backend",
      "#b2",
      "进行中",
      "空席位",
    ]);
  });

  it("tells the settlement stages apart and keeps finished tasks last and short", () => {
    const board = makeBoard({
      tasks: [
        makeSharedTask("settled", {
          status: "done",
          settlement: "quorum",
          quorum: 1,
        }),
        makeSharedTask("dropped", { status: "failed", submittedCount: 0 }),
        makeSharedTask("racing", { settlement: "quorum", quorum: 2 }),
        makeSharedTask("reviewing", {
          status: "blocked",
          settlement: "review",
          quorum: 1,
          participants: [makeSeat(1, "agent-b1", "submitted")],
          participantCount: 1,
        }),
        makeTask({ taskId: "solo", claimMode: "exclusive" }),
      ],
    });

    const tree = renderCollaboration({ board });
    const section = findViewByTestId(
      tree,
      "swarm-collaboration-participants-section",
    );
    // People, not seats: the same two members fill every task here.
    assert.equal(readTexts(section)[0], "Participants (2)");
    assert.deepEqual(
      findViewNodes(section, ({ props }) =>
        String(props.testID ?? "").startsWith("swarm-collaboration-task-"),
      ).map(({ props }) => props.key),
      ["racing", "reviewing", "settled", "dropped"],
    );
    assert.deepEqual(readTask(tree, "racing").slice(1, 4), [
      "Participants 2/3",
      "Submitted 1 · Quorum 2",
      "Seat 1",
    ]);
    assert.deepEqual(readTask(tree, "reviewing").slice(1, 6), [
      "Participants 1/3",
      "Manual review",
      "Submitted 1 · Quorum 1",
      "Quorum reached",
      "Seat 1",
    ]);
    assert.deepEqual(readTask(tree, "settled"), [
      "Title of settled",
      "Participants 2/3",
      "Submitted 1 · Quorum 1",
      "Settled",
    ]);
    assert.deepEqual(readTask(tree, "dropped"), [
      "Title of dropped",
      "Participants 2/3",
      "Everyone submits",
      "Submitted 0/3",
      "Failed",
    ]);
  });

  it("opens the task from its participants card", () => {
    const opened: string[] = [];
    const tree = renderCollaboration({
      board: makeBoard({ tasks: [makeSharedTask("api")] }),
      onJumpToTask: (taskId) => opened.push(taskId),
    });
    const [link] = findViewNodes(
      findViewByTestId(tree, "swarm-collaboration-task-api"),
      ({ type }) => type === "Pressable",
    );
    assert.deepEqual(readTexts(link), ["Task api"]);
    (link!.props.onPress as () => void)();
    assert.deepEqual(opened, ["api"]);
  });

  it("gives the same file in separate worktrees a row and a key of its own", () => {
    const fileClaims = [
      makeFileClaim({ claimId: "claim-1" }),
      makeFileClaim({
        claimId: "claim-2",
        ownerAgentId: "agent-b2",
        workspaceId: "ws-b2",
      }),
      // The same claim again after a retry.
      makeFileClaim({ claimId: "claim-2", ownerAgentId: "agent-b2", workspaceId: "ws-b2" }),
    ];
    const readRows = (overrides: Partial<CollaborationProps>) => {
      const tree = renderCollaboration({
        board: makeBoard({ fileClaims }),
        ...overrides,
      });
      assert.ok(readTexts(tree).includes("File Claims (2)"));
      return findViewNodes(
        tree,
        ({ props, children }) =>
          props.key !== undefined &&
          readTexts({ children } as ViewNode)[0] === "src/api.ts",
      );
    };

    const rows = readRows({});
    assert.equal(new Set(rows.map(({ props }) => props.key)).size, 2);
    assert.deepEqual(rows.map(readTexts), [
      ["src/api.ts", "Worktree", "backend (Backend)", "#b1", "Claim claim-1"],
      ["src/api.ts", "Worktree", "backend (Backend)", "#b2", "Claim claim-2"],
    ]);
    // Without a pool only the unique key remains.
    const legacyRows = readRows({ pool: undefined });
    assert.equal(new Set(legacyRows.map(({ props }) => props.key)).size, 2);
    assert.deepEqual(legacyRows.map(readTexts), [
      ["src/api.ts", "Worktree", "backend (Backend)", "#b1"],
      ["src/api.ts", "Worktree", "backend (Backend)", "#b2"],
    ]);
  });

  it("adds nothing without a pool, or while no task is shared", () => {
    const readView = (
      task: WorkspaceSwarmTaskSummary,
      pool: SwarmPoolProjection | null | undefined,
    ) =>
      readTexts(
        renderCollaboration({
          board: makeBoard({ tasks: [task], fileClaims: [makeFileClaim()] }),
          pool,
        }),
      );
    const soloTask = makeTask({ taskId: "api" });
    const legacyTexts = readView(soloTask, undefined);

    assert.ok(legacyTexts.includes("src/api.ts"));
    assert.deepEqual(readView(makeSharedTask("api"), undefined), legacyTexts);
    assert.deepEqual(readView(makeSharedTask("api"), null), legacyTexts);
    assert.deepEqual(readView(soloTask, makePool()), legacyTexts);
    assert.notDeepEqual(readView(makeSharedTask("api"), makePool()), legacyTexts);
  });
});

type Surface = (props: Record<string, unknown>) => unknown;

function action(tree: VNode, label: string) {
  const button = nodes(tree, node => !!node.props.onPress && textContent(node).includes(label)).at(-1);
  assert.ok(button, label);
  return button;
}

function sectionFixture() {
  const { renderer, samples, clock, opened } = sampleWorkspace();
  const { SwarmPanelSection } = renderer.load<{ SwarmPanelSection: Surface }>("swarm-panel-section.tsx");
  const props = samples.SwarmPanelSection[1];
  return {
    renderer, clock, props, opened,
    mount: (overrides: object) => renderer.mount(SwarmPanelSection, { ...props, ...overrides }),
  };
}

it("loads missing details once on expansion, disables refresh and reports the scoped error", async () => {
  const { renderer, mount } = sectionFixture();
  let respond!: (value: unknown) => void;
  const pending = new Promise(resolve => { respond = resolve; });
  const requests: unknown[] = [];
  renderer.state.rpcHandler = async (_, input) => {
    requests.push(input);
    return pending;
  };
  const view = mount({ board: null });
  press(action(view.tree, "collapseDetails"));
  assert.equal(requests.length, 0);
  press(action(view.tree, "expandDetails"));
  assert.deepEqual(requests, [{ workspaceId: "workspace", rootCommanderId: "root" }]);
  assert.equal(action(view.tree, "refreshAction").props.disabled, true);
  await flushReact(() => respond({ ok: false, error: "swarm-board-unavailable" }));
  assert.match(textContent(view.tree), /detailUnavailableError/);
  view.rerender({ workspaceId: "another" });
  assert.doesNotMatch(textContent(view.tree), /detailUnavailableError/);
});

it("shows the parent capacity, watchdog and waiting reason and follows a blocker to its owner", async () => {
  const { mount, props, opened, clock } = sectionFixture();
  const task = props.board.tasks[0]!;
  const board = {
    ...props.board, agentTitles: [{ agentId: "other", title: "Remote reviewer" }],
    watchdog: { ...props.board.watchdog, bottleneckReason: "dependency_wait" },
    tasks: [task, { ...task, taskId: "second", title: "Ship", dependsOn: ["task"], blockerSummary: "Need signoff" }],
    recentMessages: [{ messageId: "msg", fromAgentId: "other", fromRoleId: "backend", kind: "blocker",
      body: "Review", toTaskId: "task", createdAtMs: 1000 }],
  };
  const view = mount({
    board, agents: props.agents.map(agent => ({ ...agent, swarmWaitingOn: "Review pending" })),
    authoritativeCapacityView: { ...deriveSwarmAuthoritativeCapacityView(makeBoard(), null), isEstimated: true },
    onOpenAgent: (id: string) => opened.push(id),
  });
  assert.match(textContent(view.tree), /watchdogSummaryInfo/);
  assert.match(textContent(view.tree), /waitingOnLabel.*Review pending/);
  assert.match(textContent(view.tree), /authoritativeCapacityEstimatedBadge/);
  await flushReact(() => press(action(view.tree, "subtabs.feed")));
  const feed = textContent(view.tree);
  assert.match(feed, /messageKinds.blockerRemote reviewer → collaboration.messageToTaskTarget.*task/);
  press(action(view.tree, "toTaskBadge"));
  assert.match(textContent(view.tree), /Need signoff/);
  assert.match(textContent(view.tree), /taskDeps.*"count":1/);
  const rowStyle = () => nodes(view.tree, node => node.type === "View" && !!node.props.onLayout &&
    textContent(node).includes("Review changes")).at(-1)?.props.style;
  const highlighted = rowStyle();
  clock.advance(5000);
  assert.notDeepEqual(rowStyle(), highlighted);
  press(nodes(view.tree, n => n.props.accessibilityLabel === 'panel.jumpToTaskHint:{"taskId":"task"}')[0]!);
  assert.deepEqual(rowStyle(), highlighted);
  press(action(view.tree, "worker"));
  assert.deepEqual(opened, ["worker"]);
});

it("shows up to three lines of each message in the feed, or why it is hidden", async () => {
  const { mount, props } = sectionFixture();
  const text = "Line 1\nLine 2\nLine 3\nLine 4";
  const message = { messageId: "note", fromAgentId: "worker", fromRoleId: "backend", kind: "contract",
    body: text, toAgentId: "root", createdAtMs: 2000 };
  const view = mount({
    board: { ...props.board, recentMessages: [message,
      { ...message, messageId: "secret", body: "[REDACTED]", createdAtMs: 1000 }] },
  });
  await flushReact(() => press(action(view.tree, "subtabs.feed")));
  assert.deepEqual(
    nodes(view.tree, n => n.type === "Text" && n.props.numberOfLines === 3).map(textContent),
    [text, "board.privateMessagePlaceholder"],
  );
  assert.doesNotMatch(textContent(view.tree), /REDACTED/);
});

it("names the kinds of members in the panel as the dashboard does", () => {
  const ids = { commander: "root", lead: "the-lead", worker: "the-worker", helper: "the-helper" };
  const kinds = Object.keys(ids) as (keyof typeof ids)[];
  for (const [locale, expected] of [
    ["en", ["Commander", "Lead", "Worker", "Helper"]],
    ["zh-CN", ["指挥", "小组长", "成员", "助手"]],
  ] as const) {
    const { renderer, samples } = sampleWorkspace();
    Object.assign(renderer.sdk, { useTranslation: createUseTranslation(locale) });
    /** One text of the row of each member. */
    function readRows(view: { tree: VNode }, isRow: (node: VNode, id: string) => boolean, position: number) {
      return kinds.map(kind => {
        const [row] = nodes(view.tree, node => isRow(node, ids[kind]));
        return textContent(nodes(row!, node => node.type === "Text")[position]!);
      });
    }

    const { SwarmMembersView } = renderer.load<{ SwarmMembersView: Surface }>("swarm-members.tsx");
    const [, { dashboard, ...memberProps }] = samples.SwarmMembersView;
    const members = kinds.map(kind => ({ ...dashboard.members[1]!, agentId: ids[kind], roleKind: kind }));
    const page = renderer.mount(SwarmMembersView, { ...memberProps, dashboard: { ...dashboard, members } });
    const isMemberRow = (node: VNode, id: string) => node.props.testID === `swarm-member-row-${id}`;
    assert.deepEqual(readRows(page, isMemberRow, 2), expected);

    const { SwarmPanelSection } = renderer.load<{ SwarmPanelSection: Surface }>("swarm-panel-section.tsx");
    const [, panelProps] = samples.SwarmPanelSection;
    const agents = kinds.map(kind => ({
      ...panelProps.agents[1]!, agentId: ids[kind], title: ids[kind], isCommander: kind === "commander",
      parentAgentId: kind === "helper" ? ids.lead : ids.commander, swarmRoleKind: kind,
    }));
    const panel = renderer.mount(SwarmPanelSection, { ...panelProps, agents });
    const isPanelRow = (node: VNode, id: string) => node.type === "Pressable" && textContent(node).endsWith(id);
    assert.deepEqual(readRows(panel, isPanelRow, 0), expected);
  }
});

it("refreshes stale picker candidates before selection and bounds the 32-row scroll area", async () => {
  const { mount } = pillFixture();
  const { renderer, samples, opened } = sampleWorkspace();
  const badge = { swarmRootCommanderIds: Array.from({ length: 32 }, (_, i) => "root-" + i) };
  let popover: Surface | undefined;
  const pill = mount({
    store: { subscribe: () => () => {}, getWorkspaceBadge: () => badge },
    resolveDashboardRootTargetDetailed: async () => ({ status: "resolved", target: null }),
    openPopover: (render: Surface) => { popover = render; },
    openDashboardForRootTarget: (target: { rootCommanderId: string }) => opened.push(target.rootCommanderId),
  });
  await flushReact(() => press(nodes(pill.tree, node => node.type === "ComposerPill")[0]!));
  assert.ok(popover);
  const view = renderer.mount(popover, {
    ...samples.TeamWorkspacePanel[1], close: () => opened.push("close"),
  });
  const list = nodes(view.tree, n => n.type === "ScrollView")[0]!;
  assert.notEqual(list.props.scrollEnabled, false);
  assert.equal(list.props.nestedScrollEnabled, true);
  assert.equal((list.props.style as { maxHeight: number }).maxHeight, 320);
  const rows = () => nodes(view.tree, n => n.type === "Pressable");
  assert.equal(rows().length, 32);
  badge.swarmRootCommanderIds = ["fresh", "another"];
  press(rows()[0]!);
  assert.deepEqual(opened, []);
  assert.equal(rows().length, 2);
  press(rows()[0]!);
  assert.deepEqual(opened, ["close", "fresh"]);
});

async function teamFixture() {
  const { renderer, clock, samples, rpcCalls } = sampleWorkspace();
  const state = await renderer.state.rpcHandler({ name: "team.workspace_state" }, {}) as WorkspaceTeamStateOutput;
  rpcCalls.length = 0;
  const store = renderer.load<typeof import("../settings-store.ts")>("settings-store.ts");
  const settings = {
    status: "ready", loaded: true,
    values: { ...settingsModule.DEFAULT_TEAM_SETTINGS, enabled: true, swarmMode: state.swarmMode },
  };
  const saves: unknown[] = [];
  Object.assign(store, {
    useTeamSettingsStore: () => settings,
    patchTeamSettings: async (patch: (values: unknown) => unknown) => {
      saves.push(patch(settings.values));
      return true;
    },
  });
  const subscriptions = new Map<string, { input: unknown; send: (event: SwarmUpdatesEvent) => void }>();
  Object.assign(renderer.sdk, {
    useSubscription(def: { name: string }, input: unknown, send: (event: SwarmUpdatesEvent) => void) {
      renderer.react.useEffect(() => {
        subscriptions.set(def.name, { input, send });
        return () => { subscriptions.delete(def.name); };
      }, [def, input, send]);
      return { status: "live" };
    },
  });
  const model = renderer.load<typeof settingsLayoutModelModule>("settings-layout-model.ts");
  const gate = model.shouldSubscribeSwarmUpdates;
  const gates: Parameters<typeof gate>[0][] = [];
  Object.assign(model, {
    shouldSubscribeSwarmUpdates(input: Parameters<typeof gate>[0]) {
      gates.push(input);
      return gate(input);
    },
  });
  const panels = renderer.load<Record<string, Surface>>("team-panel.tsx");
  const section = renderer.load<{ SwarmPanelSection: Surface }>("swarm-panel-section.tsx");
  const original = section.SwarmPanelSection;
  const rendered: Record<string, unknown>[] = [];
  section.SwarmPanelSection = props => {
    rendered.push(props);
    return renderer.react.createElement(original as React.FunctionComponent, props);
  };
  async function mount(name = "TeamWorkspacePanel") {
    const view = renderer.mount(panels[name]!, samples.TeamWorkspacePanel[1]);
    await flushReact();
    return view;
  }
  return { renderer, clock, state, mount, rendered, gates, settings, subscriptions, rpcCalls, saves };
}

it("subscribes only for the visible team, refreshes the feed immediately and coalesces board updates", async () => {
  const { subscriptions, mount, clock, rpcCalls } = await teamFixture();
  const view = await mount();
  const live = subscriptions.get("team.swarm_updates");
  assert.ok(live);
  assert.deepEqual(live.input, { workspaceId: "workspace", rootCommanderId: "root" });
  await flushReact(() => press(action(view.tree, "subtabs.feed")));
  const count = (name: string) => rpcCalls.filter(call => call === name).length;
  assert.equal(count("team.swarm_events"), 1);
  const emit = (revision: number) => live.send(makeEvent({ rootCommanderId: "root", runId: "run", revision }));
  await flushReact(() => { emit(2); emit(3); });
  assert.equal(count("team.swarm_events"), 2);
  assert.equal(count("team.workspace_state"), 1);
  clock.advance(SWARM_UPDATE_DEBOUNCE_MS);
  await flushReact();
  assert.equal(count("team.workspace_state"), 2);
  act(() => emit(4));
  await flushReact(() => view.rerender({ tab: { id: "hidden" } }));
  assert.ok(!subscriptions.has("team.swarm_updates"));
  clock.advance(1000);
  await flushReact();
  assert.equal(count("team.workspace_state"), 2);
});

it("passes the host abort signal through feed visibility changes and preserves same-run requests", async () => {
  const { renderer, mount, subscriptions } = await teamFixture();
  const signals: AbortSignal[] = [];
  const useRpc = renderer.sdk.useRpc;
  renderer.sdk.useRpc = (def: unknown) => {
    const rpc = useRpc(def);
    return (def as { name: string }).name === "team.swarm_events"
      ? (input: unknown, options?: { signal: AbortSignal }) => {
          assert.ok(input);
          signals.push(options!.signal);
          return new Promise(() => {});
        }
      : rpc;
  };
  const view = await mount();
  press(action(view.tree, "subtabs.feed"));
  assert.equal(signals.length, 1);
  act(() => subscriptions.get("team.swarm_updates")!.send(makeEvent({
    rootCommanderId: "root", runId: "run", revision: 2,
  })));
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);
  await flushReact(() => view.rerender({ tab: { id: "hidden" } }));
  assert.equal(signals[0]!.aborted, true);
});

it("honors confirmed off and disabled sessions even when a stale workspace reports active swarm", async () => {
  const { settings, state, subscriptions, gates, mount } = await teamFixture();
  Object.assign(state, { swarmBoard: null });
  settings.values.swarmMode = undefined;
  const view = await mount();
  assert.doesNotMatch(textContent(view.tree), /statusActiveTimed/);
  assert.equal(subscriptions.has("team.swarm_updates"), false);
  assert.equal(gates.at(-1)?.hasConfirmedSettings, true);
  gates.length = 0;
  await flushReact(() => view.rerender({ workspaceId: "different" }));
  assert.equal(gates[0]?.enabled, false);
  view.unmount();
  settings.values.swarmMode = state.swarmMode;
  Object.assign(state, { effectiveEnabled: false });
  await mount();
  assert.equal(subscriptions.has("team.swarm_updates"), false);
});

it("edits dispatch and depth from the live scope drawer and opens the root dashboard", async () => {
  const { state, settings, saves, mount, renderer } = await teamFixture();
  settings.loaded = false;
  Object.assign(state, {
    swarmMode: { ...state.swarmMode, active: true, expired: false, remainingMs: 7200000 },
    swarmDispatchStyle: "aggressive", swarmEnforceDispatch: false,
  });
  const view = await mount();
  assert.match(textContent(view.tree), /strategyMultiplierShort.* · settings.swarm.dispatchStyleAggressive/);
  press(action(view.tree, "openDashboardAction"));
  assert.deepEqual(renderer.state.layoutOpenCalls, [{ panelId: "swarm-dashboard", params: { agentId: "root" } }]);
  await flushReact(() => press(action(view.tree, "scopeToggle")));
  const toggle = nodes(view.tree, n => n.props.label === "settings.swarm.enforceSwarmDispatchLabel")[0];
  assert.ok(toggle);
  assert.equal(toggle.props.hint, "settings.swarm.enforceSwarmDispatchHint");
  assert.equal(toggle.props.value, false);
  await flushReact(() => (toggle.props.onValueChange as (value: boolean) => void)(true));
  await flushReact(() => press(action(view.tree, "maxDepth1")));
  assert.deepEqual(saves.map(patch => (patch as { swarmMode: object }).swarmMode), [
    { ...settings.values.swarmMode, enforceSwarmDispatch: true }, { ...settings.values.swarmMode, maxDepth: 1 },
  ]);
});

it("renders reserved and available slots from the refreshed board across both panel sections", async () => {
  const { state, mount, renderer, rendered } = await teamFixture();
  const capacity = { ...makeBoard().authoritativeCapacity, byRole: {
    backend: { roleId: "backend", running: 1, reserved: 2, available: 3, effectiveCap: 6 },
    frontend: { roleId: "frontend", running: 2, reserved: 0, available: 4, effectiveCap: 6 },
  } };
  const board = { ...state.swarmBoard, revision: 4, authoritativeCapacity: capacity };
  const rpc = renderer.state.rpcHandler;
  renderer.state.rpcHandler = async (def, input) => (def as { name: string }).name === "team.swarm_board_detail"
    ? { ok: true, found: true, board } : rpc(def, input);
  const view = await mount();
  await flushReact(() => press(action(view.tree, "refreshAction")));
  await flushReact(() => press(action(view.tree, "rosterAccordion")));
  const text = textContent(view.tree);
  assert.equal((rendered.at(-1)!.board as WorkspaceSwarmBoardSummary).revision, 1);
  assert.match(text, /authoritativeCapacityBadge.*"available":9/);
  assert.match(text, /slotSummaryWithReservedAndAvailableBadge:{"running":1,"max":6,"reserved":2,"available":3/);
  assert.match(text, /slotSummaryWithAvailableBadge:{"running":2,"max":6,"available":4/);
});

it("reflects saved rename and swarm preferences on their respective settings tabs", async () => {
  const { renderer, samples } = sampleWorkspace();
  const team = await renderer.state.rpcHandler({ name: "team.workspace_state" }, {}) as WorkspaceTeamStateOutput;
  const values = { ...settingsModule.DEFAULT_TEAM_SETTINGS, allowCommanderSessionRename: true, swarmMode: { ...team.swarmMode, poolEnabled: false } };
  Object.assign(renderer.sdk, { useSettings: () => ({ loaded: true, status: "ready", revision: "1", values }) });
  const { TeamSettingsScreen } = renderer.load<{ TeamSettingsScreen: Surface }>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  await flushReact(() => press(action(view.tree, "tabs.general")));
  const rename = nodes(view.tree, n => n.props.label === "settings.general.allowCommanderSessionRenameLabel")[0];
  assert.ok(rename);
  assert.equal(rename.props.hint, "settings.general.allowCommanderSessionRenameHint");
  assert.equal(rename.props.value, true);
  await flushReact(() => press(action(view.tree, "tabs.swarm")));
  const pool = nodes(view.tree, n => n.props.testID === "swarm-mode-pool-summary")[0];
  assert.match(textContent(pool), /members.workerPool.title · panel.segmentOff/);
  assert.match(textContent(view.tree), /settings.swarm.subtitleActiveTimed.*"remaining":"2h"/);
});

it("disposes the pending board debounce on unmount and preserves explicit dashboard focus", async () => {
  const { subscriptions, clock, mount, rendered, renderer } = await teamFixture();
  const view = await mount();
  const open = rendered.at(-1)!.onOpenDashboard as (focus: object) => void;
  open({ focusContractKey: "api", focusContractVersion: 2 });
  open({ focusTab: "members" });
  assert.deepEqual(renderer.state.layoutOpenCalls, [
    { panelId: "swarm-dashboard", params: { agentId: "root", tab: "overview", contractKey: "api", contractVersion: 2 } },
    { panelId: "swarm-dashboard", params: { agentId: "root", tab: "members" } },
  ]);
  act(() => subscriptions.get("team.swarm_updates")!.send(makeEvent({ rootCommanderId: "root", runId: "run", revision: 2 })));
  assert.ok(clock.delays.includes(SWARM_UPDATE_DEBOUNCE_MS));
  view.unmount();
  assert.equal(clock.size, 0);
});

function pillFixture() {
  const { renderer, samples, clock } = sampleWorkspace();
  const presence = settingsLayoutModelModule.createSwarmDashboardPresenceRegistry();
  const platform = { OS: "web" };
  Object.assign(renderer.modules["react-native"], { Platform: platform });
  Object.assign(renderer.ui, { ComposerPill: "ComposerPill", WorkspaceRowBadge: "WorkspaceRowBadge" });
  const agent = { cwd: "/repo", title: "Root", status: "running", workspaceId: "workspace" };
  const composers = { current: [{ context: "agent", prompt: "hello" }] };
  const layout = {
    focusedPaneId: "left", focusedTabId: "chat",
    panes: [
      { id: "left", kind: "main", activeTabId: "chat", tabIds: ["chat"] },
      { id: "right", kind: "main", activeTabId: "dash", tabIds: ["dash"] },
    ],
    tabs: [
      { id: "chat", paneId: "left", panelId: "paseo/agent", params: { agentId: "root" } },
      { id: "dash", paneId: "right", panelId: "paseo-team-manager/swarm-dashboard", params: { agentId: "root" } },
    ],
  };
  Object.assign(renderer.sdk, {
    useAgent: (_id: string, selector?: (agent: object) => unknown) => selector ? selector(agent) : agent,
    useComposers: () => composers.current,
    useWorkspaceLayout: (_id: string, select?: (layout: object) => unknown) => select ? select(layout) : layout,
  });
  const values = {
    ...settingsModule.DEFAULT_TEAM_SETTINGS, enabled: true,
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { nowMs: clock.globals.Date.now(), durationHours: 2 }),
  };
  const snapshot = () => ({ values });
  Object.assign(renderer.load<object>("settings-store.ts"), {
    useTeamSettingsStore: snapshot, getSettingsStoreSnapshot: snapshot,
  });
  const { ComposerSwarmPill } = renderer.load<{ ComposerSwarmPill: Surface }>("composer-swarm-pill.tsx");
  const target = { rootCommanderId: "root", workspaceId: "workspace" };
  const right = { ...target, tabId: "dash", rect: { x: 640, y: 500, width: 560, height: 300 } };
  let resolutions = 0;
  const rect = { y: 700 };
  function mount(overrides: object = {}) {
    return renderer.mount(ComposerSwarmPill, {
      ...samples.TeamWorkspacePanel[1], agentId: "root", store: null, swarmDashboardPresenceRegistry: presence,
      resolveDashboardRootTarget: async () => null,
      resolveDashboardRootTargetDetailed: async () => {
        resolutions++;
        return { status: "resolved", target };
      },
      ...overrides,
    }, node => {
      const ref = node.props.ref as { current: unknown };
      ref.current = {
        measureInWindow(report: (...args: number[]) => void) { report(16, rect.y, 110, 32); },
      };
    });
  }
  return { renderer, mount, presence, platform, layout, right, agent, composers, values, rect, clock,
    resolutions: () => resolutions };
}

it("hides the pill only for a measured desktop split and rechecks changes in session, policy and composer", async () => {
  const { renderer, platform, mount, presence, right, resolutions, rect, composers, values, agent } = pillFixture();
  presence.upsert("instance", right);
  platform.OS = "ios";
  const view = mount();
  const visible = () => nodes(view.tree, node => node.type === "ComposerPill").length === 1;
  const refresh = () => flushReact(() => view.rerender({}));
  await flushReact();
  assert.ok(visible());
  assert.equal(view.tree.props.collapsable, false);
  platform.OS = "web";
  renderer.state.windowDimensions.width = 599;
  await refresh();
  assert.ok(visible());
  renderer.state.windowDimensions.width = 1200;
  await refresh();
  assert.equal(visible(), false);
  assert.equal(view.tree.props.collapsable, false);
  assert.equal(view.tree.props.pointerEvents, "none");
  assert.equal((view.tree.props.style as { opacity: number }).opacity, 0);
  assert.equal(resolutions(), 1);
  agent.title = "Renamed";
  await refresh();
  assert.equal(resolutions(), 2);
  values.defaultPresetId = "other";
  await refresh();
  assert.equal(resolutions(), 3);
  rect.y = 100;
  composers.current = [{ context: "agent", prompt: "longer\nprompt" }];
  await refresh();
  assert.ok(visible());
});

it("warns on a missing dashboard root", async () => {
  const { renderer, mount } = pillFixture();
  const view = mount({ resolveDashboardRootTargetDetailed: async () => ({ status: "resolved", target: null }) });
  await flushReact();
  const pill = nodes(view.tree, n => n.type === "ComposerPill")[0]!;
  assert.equal(pill.props.icon, "Zap");
  await flushReact(() => press(pill));
  assert.deepEqual(renderer.state.toastCalls, [{ message: "panel.slashDashboardNoRootCommander", variant: "warning" }]);
});

it("keeps a single expiry wakeup while a right-side dashboard hides the pill", async () => {
  const { mount, presence, right, clock } = pillFixture();
  presence.upsert("instance", right);
  const view = mount();
  await flushReact();
  assert.equal(view.tree.props.pointerEvents, "none");
  assert.deepEqual(clock.delays, [7200000]);
  clock.advance(7200000);
  await flushReact();
  assert.equal(view.tree, null);
  assert.equal(clock.size, 0);
});

it("rejects late background resolution after an explicit pill click", async () => {
  const { mount, presence, right } = pillFixture();
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  let finishClick!: (value: unknown) => void;
  const click = new Promise(resolve => { finishClick = resolve; });
  let calls = 0;
  presence.upsert("instance", right);
  const view = mount({
    resolveDashboardRootTargetDetailed: () => ++calls === 1 ? pending : click,
  });
  await flushReact(() => press(nodes(view.tree, n => n.type === "ComposerPill")[0]!));
  assert.equal(calls, 2);
  await flushReact(() => finish({ status: "resolved", target: { rootCommanderId: "root", workspaceId: "workspace" } }));
  assert.equal(nodes(view.tree, n => n.type === "ComposerPill").length, 1);
  await flushReact(() => finishClick({ status: "resolved", target: null }));
});

it("keeps a visible workspace row badge informational", () => {
  const { renderer } = pillFixture();
  const { WorkspaceTeamBadgeItem } = renderer.load<{ WorkspaceTeamBadgeItem: Surface }>("workspace-team-badge.tsx");
  const badge = { activeRuns: 1, running: 0, attention: 0, drainingRuns: 0, warnings: 0, errors: 0, blockedTasks: 0 };
  const view = renderer.mount(WorkspaceTeamBadgeItem, {
    workspaceId: "workspace", store: { getWorkspaceBadge: () => badge, subscribe: () => () => {} },
  });
  assert.equal(view.tree.type, "WorkspaceRowBadge");
  assert.equal(view.tree.props.onPress, undefined);
});

it("keeps the dashboard measured and restartable and separates duplicate owners in tasks and messages", async () => {
  const { renderer, samples, subscriptions } = sampleWorkspace();
  const { SwarmDashboardPanel } = renderer.load<{ SwarmDashboardPanel: Surface }>("swarm-dashboard.tsx");
  const props = samples.SwarmDashboardPanel[1];
  const roots: string[] = [];
  const board = {
    ...samples.SwarmPanelSection[1].board,
    recentMessages: samples.SwarmMessageBoard[1].messages.map(message => ({ ...message, toAgentId: "worker-2" })),
  };
  const transport = {
    ...props.transport,
    getBoardDetail: async ({ rootCommanderId }: { rootCommanderId: string }) => {
      roots.push(rootCommanderId);
      return {
        ...await props.transport.getBoardDetail(), board,
        agentTitles: [{ agentId: "worker", title: "Shared" }, { agentId: "worker-2", title: "Shared" }],
      };
    },
  };
  const view = renderer.mount(SwarmDashboardPanel, { ...props, params: { agentId: "worker" }, transport }, node => {
    if (node.props.collapsable !== false) return;
    (node.props.ref as { current: unknown }).current = {
      measureInWindow(report: (...args: number[]) => void) { report(650, 40, 530, 730); },
    };
  });
  await flushReact();
  assert.deepEqual([...new Set(roots)], ["root"]);
  assert.equal(view.tree.props.collapsable, false);
  const entries = () => props.presenceRegistry.getWorkspaceEntries("workspace");
  assert.deepEqual(entries(), [{
    workspaceId: "workspace", tabId: "tab-1", rootCommanderId: "root",
    rect: { x: 650, y: 40, width: 530, height: 730 },
  }]);
  const labels = nodes(view.tree, n => n.type === "Text" && textContent(n) === "Shared");
  const tags = nodes(view.tree, n => n.type === "Text" && textContent(n) === "worker");
  assert.equal(labels.length, 3);
  assert.equal(tags.length, 2);
  for (const label of labels) assert.equal(label.props.ellipsizeMode, "tail");
  for (const tag of tags) assert.equal((tag.props.style as { flexShrink: number }).flexShrink, 0);
  const wrap = nodes(view.tree, n => n.type === "View" && textContent(n) === "Sharedworker" &&
    (n.props.style as { maxWidth?: string })?.maxWidth === "100%");
  assert.ok(wrap.some(n => (n.props.style as { minWidth: number }).minWidth === 0));
  assert.equal(subscriptions.size, 1);
  await flushReact(() => view.rerender({ tab: { id: "hidden" } }));
  assert.equal(subscriptions.size, 0);
  await flushReact(() => view.rerender({ tab: props.tab }));
  assert.equal(subscriptions.size, 1);
  view.unmount();
  assert.deepEqual(entries(), []);
});

it("loads older events after zero matches and preserves the actor tag beside a truncated title", () => {
  const { renderer, samples } = sampleWorkspace();
  const { SwarmEventFeed } = renderer.load<{ SwarmEventFeed: Surface }>("swarm-event-drawer.tsx");
  let loads = 0;
  const view = renderer.mount<Record<string, unknown>>(SwarmEventFeed, {
    theme: samples.TeamWorkspacePanel[1].theme, events: [], totalEventCount: 1, embedded: true,
    filter: { kind: null, taskId: null }, evictedThroughSeq: 0, hasMoreOlder: true, loadingOlder: false,
    onLoadOlder: () => { loads++; },
    agentDisplayPartsById: new Map([["worker", { label: "Reviewer", disambiguator: "abcd", fullLabel: "Reviewer abcd" }]]),
  });
  press(action(view.tree, "loadOlderAction"));
  assert.equal(loads, 1);
  view.rerender({ events: [{ seq: 1, revision: 1, atMs: 0, kind: "status_changed", actorAgentId: "worker" }] });
  const label = nodes(view.tree, n => n.type === "Text" && textContent(n).includes("Reviewer"))[0]!;
  assert.equal(label.props.ellipsizeMode, "tail");
  const tag = nodes(view.tree, n => n.type === "Text" && textContent(n) === "abcd")[0]!;
  assert.equal((tag.props.style as { flexShrink: number }).flexShrink, 0);
});

it("refreshes a renamed session and submits the explicit commander title action", async () => {
  const { renderer, state, mount, clock, rpcCalls } = await teamFixture();
  Object.assign(state, { sessionTitleManagement: { status: "disabled", capabilityAvailable: true } });
  const root = { ...state.agents[0], id: "root", metadata: {} };
  Object.assign(renderer.sdk, {
    useAgent: (_id: string, select: (agent: object) => unknown) => select(root),
  });
  const requests: unknown[] = [];
  const rpc = renderer.state.rpcHandler;
  renderer.state.rpcHandler = (def, input) => {
    if ((def as { name: string }).name === "team.set_session_title_management") requests.push(input);
    return rpc(def, input);
  };
  const view = await mount("TeamAgentPanel");
  await flushReact(() => press(action(view.tree, "sessionTitle.enableAction")));
  assert.deepEqual(requests, [{ agentId: "root", enabled: true }]);
  clock.advance(500);
  await flushReact();
  rpcCalls.length = 0;
  root.title = "Renamed commander";
  view.rerender({});
  clock.advance(250);
  await flushReact();
  assert.ok(rpcCalls.includes("team.workspace_state"));
});

it("reacts to the title of a workspace agent outside the loaded roster", async () => {
  const { renderer, mount, clock, rpcCalls } = await teamFixture();
  const agent = {
    id: "new", title: "New", status: "running", workspaceId: "workspace",
    parentAgentId: "root", metadata: {}, provider: "codex",
  };
  type Query = { where(agent: object): boolean; groupBy?(agent: object): string };
  const listeners = new Set<() => void>();
  Object.assign(renderer.sdk, {
    useAgents(query: Query) {
      const key = renderer.react.useSyncExternalStore(notify => {
        listeners.add(notify);
        return () => { listeners.delete(notify); };
      }, () => query.where(agent) ? query.groupBy?.(agent) : undefined);
      return renderer.react.useMemo(() => key ? [{ key, items: [{ id: agent.id }] }] : [], [key]);
    },
  });
  await mount();
  clock.advance(500);
  await flushReact();
  rpcCalls.length = 0;
  agent.title = "Changed";
  act(() => { for (const notify of listeners) notify(); });
  clock.advance(250);
  await flushReact();
  assert.deepEqual(rpcCalls, ["team.workspace_state"]);
});

it("counts only foreground workers in estimated target capacity", async () => {
  const { state, mount, settings } = await teamFixture();
  Object.assign(settings.values.swarmMode!, { concurrencyMode: "target", targetConcurrency: 16 });
  Object.assign(state, {
    agents: [...state.agents, { ...state.agents[1], agentId: "background", background: true }],
    resolvedMembers: [{ memberId: "backend", roleId: "backend", runningCount: 1, provider: "codex" }],
  });
  const view = await mount();
  assert.match(textContent(view.tree), /authoritativeCapacityBadge:{"running":1,"reserved":"-","available":15,"cap":16}/);
});

it("limits catalog catch-up to one retry per workspace version and retries after reopening", async () => {
  const { renderer, mount, state } = await teamFixture();
  let version = "1:2";
  const calls: boolean[] = [];
  let release!: () => void;
  const initial = new Promise<void>(resolve => { release = resolve; });
  const rpc = renderer.state.rpcHandler;
  renderer.state.rpcHandler = async (def, input) => {
    const { name } = def as { name: string };
    if (name === "team.workspace_state") return { ...state, catalogVersion: version, catalogFresh: true };
    if (name !== "team.provider_catalog") return rpc(def, input);
    calls.push((input as { refresh: boolean }).refresh);
    if (calls.length === 1) await initial;
    if (calls.length > 4) throw new Error("catalog loop");
    return { providers: [], catalogVersion: "1:1", catalogFresh: true };
  };
  const view = await mount();
  assert.deepEqual(calls, [false]);
  await flushReact(release);
  assert.deepEqual(calls, [false, false]);
  version = "1:3";
  await flushReact(() => press(nodes(view.tree, n => n.type === "Pressable" && textContent(n) === "panel.refreshAction")[0]!));
  assert.deepEqual(calls, [false, false, false]);
  await flushReact(() => press(action(view.tree, "scopeToggle")));
  assert.deepEqual(calls, [false, false, false, false]);
});

it("shows stale catalog feedback, retries manually and updates workspace after recovery", async () => {
  const { renderer, mount, state } = await teamFixture();
  const refreshes: boolean[] = [];
  let reads = 0;
  let recovered = false;
  renderer.state.rpcHandler = async (def, input) => {
    if ((def as { name: string }).name === "team.provider_catalog") {
      refreshes.push((input as { refresh: boolean }).refresh);
      if (!recovered) throw new Error("catalog offline");
      return { providers: [], catalogVersion: "1:2", catalogFresh: true };
    }
    reads++;
    return { ...state, catalogVersion: "1:1", catalogFresh: recovered };
  };
  const view = await mount();
  await flushReact(() => press(action(view.tree, "scopeToggle")));
  assert.match(textContent(view.tree), /catalogLoadFailedHint/);
  assert.equal(refreshes.at(-1), true);
  const before = reads;
  recovered = true;
  await flushReact(() => press(action(view.tree, "retryProvidersAction")));
  assert.equal(reads, before + 1);
  assert.doesNotMatch(textContent(view.tree), /catalogLoadFailedHint/);
});

it("marks a fresh local provider list stale until the workspace agrees", async () => {
  const { renderer, mount, state } = await teamFixture();
  const requests: boolean[] = [];
  renderer.state.rpcHandler = async (def, input) => {
    if ((def as { name: string }).name === "team.provider_catalog") {
      requests.push((input as { refresh: boolean }).refresh);
      return { catalogVersion: "1:2", catalogFresh: true, providers: [] };
    }
    return { ...state, catalogVersion: "1:2", catalogFresh: false };
  };
  const view = await mount();
  await flushReact(() => press(action(view.tree, "scopeToggle")));
  assert.match(textContent(view.tree), /catalogLoadFailedHint/);
  assert.deepEqual(requests, [false, true, true]);
});

it("keeps the confirmed dispatch style for both manual and fixed deadlines", async () => {
  const { settings, clock, mount } = await teamFixture();
  const nowMs = clock.globals.Date.now();
  for (const fixedExpiresAt of [null, nowMs + 3600000]) {
    Object.assign(settings.values, {
      swarmMode: buildSwarmModeTogglePatch(undefined, true, {
        nowMs, durationHours: null, fixedExpiresAt, dispatchStyle: "aggressive",
      }),
    });
    const view = await mount();
    const active = fixedExpiresAt === null ? "statusActiveManual" : "statusActiveUntil";
    assert.match(textContent(view.tree), new RegExp(active + ".*dispatchStyleAggressive"));
    view.unmount();
  }
});

it("truncates a non-navigable owner without hiding the disambiguator", () => {
  const { renderer, samples } = sampleWorkspace();
  const { SwarmTaskOwnerLink } = renderer.load<{ SwarmTaskOwnerLink: Surface }>("swarm-task-links.tsx");
  const view = renderer.mount(SwarmTaskOwnerLink, {
    ...samples.SwarmPanelSection[1], navigation: {},
    task: makeTask({ taskId: "review", ownerAgentId: "archived", ownerNavigable: false }),
    ownerLabel: "Archived reviewer", ownerDisambiguator: "abcd",
  });
  assert.equal(view.tree.props.onPress, undefined);
  const texts = nodes(view.tree, n => n.type === "Text");
  assert.equal(texts[0]!.props.ellipsizeMode, "tail");
  assert.equal(textContent(texts[1]), "abcd");
  assert.equal((texts[1]!.props.style as { flexShrink: number }).flexShrink, 0);
});
