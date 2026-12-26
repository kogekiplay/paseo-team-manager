import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type {
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
  WorkspaceTeamAgent,
} from "../../shared/contracts.ts";
import {
  buildSwarmHierarchyTree,
  deriveSwarmAuthoritativeCapacityView,
  deriveSwarmWatchdogBanner,
  shouldSubscribeSwarmUpdates,
  SWARM_PANEL_SUBTABS,
} from "../settings-layout-model.ts";
import type * as SwarmPanelSectionModule from "../swarm-panel-section.tsx";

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
>;

function loadPureSwarmPanelHelpers(): PureSwarmPanelHelpers {
  const src = fs.readFileSync(
    path.join(REPO_ROOT, "client", "swarm-panel-section.tsx"),
    "utf8",
  );
  const startMarker =
    "// --- Pure Swarm Panel Helpers (zero React/RN runtime dependencies) ---";
  const endMarker = "// --- End Pure Swarm Panel Helpers ---";
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx >= 0 && endIdx > startIdx,
    "Expected pure helper markers in client/swarm-panel-section.tsx",
  );
  const pureSlice = src.slice(startIdx, endIdx);
  const transpiled = ts.transpileModule(pureSlice, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const runner = new Function("exports", transpiled.outputText);
  runner(exportsObj);
  return exportsObj as unknown as PureSwarmPanelHelpers;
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

  it("verifies Wave 3C component wiring: conditional bridge mount, maxDepth drawer switcher, zero setInterval and zero HTML tags", () => {
    const swarmSectionSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-panel-section.tsx"),
      "utf8",
    );
    const teamPanelSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "team-panel.tsx"),
      "utf8",
    );

    // Zero setInterval and zero HTML DOM tags
    for (const [name, src] of [
      ["swarm-panel-section.tsx", swarmSectionSrc],
      ["team-panel.tsx", teamPanelSrc],
    ] as const) {
      assert.equal(src.includes("setInterval"), false, `${name} must not use setInterval`);
      assert.doesNotMatch(
        src,
        /<(?:div|span|button|section|ul|li|p|h[1-6])\b/i,
        `${name} must use React Native primitives only`,
      );
    }

    // SwarmLiveUpdatesBridge uses useSubscription(swarmUpdatesSubscription, ...)
    assert.match(
      swarmSectionSrc,
      /useSubscription\(\s*swarmUpdatesSubscription\b/,
    );
    // team-panel.tsx gates SwarmLiveUpdatesBridge strictly behind scopedState + shouldSubscribeSwarm
    assert.match(teamPanelSrc, /shouldSubscribeSwarmUpdates\(/);
    assert.match(teamPanelSrc, /enabled:\s*Boolean\(scopedState\?\.effectiveEnabled\)/);
    assert.doesNotMatch(teamPanelSrc, /enabled:\s*Boolean\(state\?\.effectiveEnabled\)/);
    assert.match(
      teamPanelSrc,
      /\{shouldSubscribeSwarm && scopedSwarmWorkspaceId \?\s*\(\s*<SwarmLiveUpdatesBridge\b/,
    );
    assert.match(teamPanelSrc, /workspaceId=\{scopedSwarmWorkspaceId\}/);
    assert.match(teamPanelSrc, /boardVersionToken=\{swarmBoardVersionToken\}/);
    assert.match(teamPanelSrc, /swarmCoalescerLifecycleRef/);
    assert.match(teamPanelSrc, /createSwarmUpdateCoalescerLifecycle/);
    assert.match(teamPanelSrc, /effectiveSwarmBoard/);
    assert.match(teamPanelSrc, /authoritativeCapacityView=\{unifiedSwarmCapacityView\}/);
    assert.match(teamPanelSrc, /onDetailBoardChange=\{handleSwarmDetailBoardChange\}/);
    assert.match(teamPanelSrc, /<SwarmPanelSection\b/);
    assert.match(teamPanelSrc, /SWARM_MAX_DEPTH_VALUES/);
    assert.match(teamPanelSrc, /maxDepth:\s*option\.id/);

    // Fix #6, #8, #9 + Round 2 P2-5/P2-6 wiring
    assert.match(swarmSectionSrc, /\{watchdogBanner\.visible \?/);
    assert.match(swarmSectionSrc, /panel\.swarm\.watchdogSummaryInfo/);
    assert.match(swarmSectionSrc, /panel\.swarm\.waitingOnLabel/);
    assert.match(swarmSectionSrc, /panel\.swarm\.taskDeps/);
    assert.match(swarmSectionSrc, /panel\.swarm\.authoritativeCapacityEstimatedBadge/);
    assert.match(swarmSectionSrc, /resolveSwarmBoardDetailErrorKey\(scopedDetailError\)/);
    assert.match(swarmSectionSrc, /scopedDetailLoading/);
    assert.match(swarmSectionSrc, /scopedDetailError/);
    assert.equal(swarmSectionSrc.includes("deps: {"), false);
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

    // Verify client/swarm-panel-section.tsx calls setDetailsExpanded(nextExpanded) with NO side-effect inside updater
    const swarmSectionSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-panel-section.tsx"),
      "utf8",
    );
    assert.match(swarmSectionSrc, /const nextExpanded = !detailsExpanded;/);
    assert.match(swarmSectionSrc, /setDetailsExpanded\(nextExpanded\);/);
    assert.match(swarmSectionSrc, /shouldTriggerSwarmDetailLoadOnExpand\(/);
    assert.equal(
      /setDetailsExpanded\(\(prev\)\s*=>\s*\{[\s\S]*?loadBoardDetail/.test(
        swarmSectionSrc,
      ),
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

    // 4. Verify team-panel.tsx passes raw scopedState.swarmBoard (NOT effectiveSwarmBoard) to SwarmPanelSection,
    //    and SwarmPanelSection consumes parent authoritativeCapacityView unconditionally (no effectiveBoard === board guard)
    const teamPanelSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "team-panel.tsx"),
      "utf8",
    );
    const swarmSectionSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-panel-section.tsx"),
      "utf8",
    );
    assert.match(teamPanelSrc, /board=\{scopedState\.swarmBoard \?\? null\}/);
    assert.equal(teamPanelSrc.includes("board={effectiveSwarmBoard}"), false);
    assert.match(
      teamPanelSrc,
      /panel\.slotSummaryWithReservedAndAvailableBadge/,
    );
    assert.match(teamPanelSrc, /panel\.slotSummaryWithAvailableBadge/);
    assert.equal(
      swarmSectionSrc.includes("deriveSwarmAuthoritativeCapacityView"),
      false,
    );
    assert.match(
      swarmSectionSrc,
      /readonly authoritativeCapacityView:\s*SwarmAuthoritativeCapacityView \| null;/,
    );
    assert.match(
      swarmSectionSrc,
      /const authoritativeCapacity = authoritativeCapacityView;/,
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
});
