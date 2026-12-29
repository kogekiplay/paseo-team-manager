import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type {
  SwarmBoardDetailInput,
  SwarmBoardDetailOutput,
  SwarmChangesInput,
  SwarmChangesOutput,
  SwarmDashboardProjectionV1,
  SwarmDirectoryUpdatesEvent,
  SwarmDirectoryUpdatesInput,
  SwarmEvent,
  SwarmEventsInput,
  SwarmEventsOutput,
  SwarmPoolDecideInput,
  SwarmPoolDetailInput,
  SwarmPoolDetailOutput,
  SwarmPoolMutateInput,
  SwarmPoolMutateOutput,
  SwarmPoolProjection,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import {
  swarmBoardDetailInputSchema,
  swarmChangesInputSchema,
  swarmDirectoryUpdatesSubscription,
  swarmPoolDecideInputSchema,
  swarmPoolDetailInputSchema,
  swarmPoolMutateInputSchema,
} from "../../shared/contracts.ts";
import {
  buildSwarmActivityScopeKey,
  createClientSwarmActivityTransport,
  extractLatestContiguousEvents,
  filterSwarmEvents,
  SwarmActivityController,
  type SwarmActivityControllerOptions,
  type SwarmActivityTransport,
} from "../swarm-activity-store.ts";

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> = {},
): WorkspaceSwarmTaskSummary {
  return {
    taskId: "t-1",
    parentTaskId: null,
    roleId: "frontend",
    title: "Implement feature",
    status: "pending",
    isolation: "inherit",
    ownerAgentId: "agent-fe-1",
    ownerRoleId: "frontend",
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
    integrationStatus: "none",
    updatedAtMs: 1_700_000_000_000,
    version: 1,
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
    eventSeq: 5,
    evictedThroughSeq: 0,
    maxDepth: 2,
    snapshotUpdatedAtMs: 1_700_000_000_000,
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
      total: 1,
      pending: 1,
      claimed: 0,
      inProgress: 0,
      blocked: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    },
    tasks: [makeTask()],
    recentMessages: [],
    contracts: [],
    fileClaims: [],
    brief: {
      version: 1,
      status: "pending",
      goal: "Execute Wave 5B",
      acceptance: ["Close all Round 2 findings"],
      writePaths: ["client/swarm-activity-store.ts"],
      nonGoals: [],
      updatedAtMs: 1_700_000_000_000,
    },
    ...overrides,
  };
}

function makeEvent(
  seq: number,
  overrides: Partial<SwarmEvent> = {},
): SwarmEvent {
  return {
    seq,
    revision: seq,
    atMs: 1_700_000_000_000 + seq * 1_000,
    kind: "status_changed",
    actorAgentId: "agent-fe-1",
    actorRoleId: "frontend",
    taskId: "t-1",
    summary: `Event #${seq}`,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe("SwarmActivityController (v0.18.0 Fix Wave 5B regressions)", () => {
  it("R2-P1-1: never publishes torn stale tasks + newer revision/counts when full-load catchup exceeds 10 pages, and retries fresh detail cleanly", async () => {
    let detailCall = 0;
    let changeCalls = 0;

    const staleBoard = makeBoard({
      revision: 5,
      eventSeq: 5,
      counts: {
        total: 1,
        pending: 1,
        claimed: 0,
        inProgress: 0,
        blocked: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
      },
      tasks: [makeTask({ taskId: "t-1", status: "pending" })],
    });
    const freshBoard = makeBoard({
      revision: 446,
      eventSeq: 446,
      counts: {
        total: 1,
        pending: 0,
        claimed: 0,
        inProgress: 0,
        blocked: 0,
        done: 1,
        failed: 0,
        cancelled: 0,
      },
      tasks: [makeTask({ taskId: "t-1", status: "done" })],
    });

    const observedSnaps: Array<{
      rev: number;
      doneCount: number;
      taskStatus: string;
    }> = [];

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        detailCall += 1;
        return {
          ok: true,
          found: true,
          board: detailCall === 1 ? staleBoard : freshBoard,
        };
      },
      async getEvents(): Promise<SwarmEventsOutput> {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 446,
          eventSeq: 446,
          evictedThroughSeq: 0,
          events: [makeEvent(445), makeEvent(446)],
          nextAfterSeq: 446,
          nextBeforeSeq: 445,
          hasMore: true,
          needsResync: false,
        };
      },
      async getChanges(input: SwarmChangesInput): Promise<SwarmChangesOutput> {
        changeCalls += 1;
        const pageEnd = input.afterSeq + 40;
        const isLast = pageEnd >= 446;
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 446,
          eventSeq: 446,
          evictedThroughSeq: 0,
          events: [makeEvent(Math.min(pageEnd, 446))],
          nextAfterSeq: Math.min(pageEnd, 446),
          hasMore: !isLast,
          needsResync: false,
          counts: freshBoard.counts,
          tasks: isLast ? freshBoard.tasks : [],
          changedSections: ["tasks"],
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
    });
    ctrl.subscribe(() => {
      const b = ctrl.getSnapshot().board;
      if (b) {
        observedSnaps.push({
          rev: b.revision,
          doneCount: b.counts.done,
          taskStatus: b.tasks[0]?.status ?? "missing",
        });
      }
    });

    ctrl.setVisible(true);
    await flushMicrotasks(30);

    // Every published snapshot MUST be internally consistent (never rev=446 / done=1 with task=pending).
    for (const s of observedSnaps) {
      if (s.doneCount === 1) {
        assert.equal(
          s.taskStatus,
          "done",
          `Detected torn state: rev=${s.rev}, doneCount=${s.doneCount}, taskStatus=${s.taskStatus}`,
        );
      }
    }
    assert.equal(detailCall, 2, "must retry fresh board_detail after 10-page catchup budget");
    assert.equal(changeCalls, 10, "first load stopped at 10 pages and retried fresh detail");
    assert.equal(ctrl.getSnapshot().board?.revision, 446);
    assert.equal(ctrl.getSnapshot().board?.tasks[0]?.status, "done");
    ctrl.dispose();
  });

  it("R2-P1-1: never commits stale detail when getChanges returns { ok: false, needsResync: true } after run switch, and enters degraded resync state if retries exhaust", async () => {
    const initialBoard = makeBoard({ runId: "run-stable", revision: 3, eventSeq: 3 });
    let phase: "stable" | "always_resync" = "stable";
    let detailCalls = 0;

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        detailCalls += 1;
        if (phase === "stable") {
          return { ok: true, found: true, board: initialBoard };
        }
        return {
          ok: true,
          found: true,
          board: makeBoard({ runId: "run-stale-detail", revision: 1, eventSeq: 1 }),
        };
      },
      async getEvents(): Promise<SwarmEventsOutput> {
        if (phase === "stable") {
          return {
            ok: true,
            runId: "run-stable",
            generation: 1,
            revision: 3,
            eventSeq: 3,
            evictedThroughSeq: 0,
            events: [makeEvent(3)],
            nextAfterSeq: 3,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        }
        return {
          ok: false,
          runId: null,
          generation: 0,
          revision: 0,
          eventSeq: 0,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: 0,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: true,
          error: "swarm-board-unavailable",
        };
      },
      async getChanges(): Promise<SwarmChangesOutput> {
        return {
          ok: false,
          runId: null,
          generation: 0,
          revision: 0,
          eventSeq: 0,
          events: [],
          nextAfterSeq: 0,
          hasMore: false,
          needsResync: true,
          tasks: [],
          changedSections: [],
          error: "swarm-board-unavailable",
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().board?.runId, "run-stable");

    // Now switch to persistent { ok: false, needsResync: true }
    phase = "always_resync";
    detailCalls = 0;
    await ctrl.refreshFull();
    await flushMicrotasks();

    // Must retry (initial + 2 retries = 3 detail calls), retain last consistent board, and set needsResync + error.
    assert.equal(detailCalls, 3);
    assert.equal(ctrl.getSnapshot().board?.runId, "run-stable");
    assert.equal(ctrl.getSnapshot().needsResync, true);
    assert.ok(ctrl.getSnapshot().error);
    ctrl.dispose();
  });

  it("R2-P1-2: Brief cancel receipt applies authoritative boardStatus immediately and blocks an earlier in-flight loadFull from rolling back Brief to pending", async () => {
    let resolveHangingEvents: ((out: SwarmEventsOutput) => void) | null = null;
    const rev5Board = makeBoard({
      runId: "run-1",
      generation: 1,
      status: "active",
      revision: 5,
      eventSeq: 5,
    });
    const changeAfterSeqs: number[] = [];

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        return { ok: true, found: true, board: rev5Board };
      },
      async getEvents(): Promise<SwarmEventsOutput> {
        if (resolveHangingEvents === null) {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            nextAfterSeq: 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        }
        return new Promise<SwarmEventsOutput>((resolve) => {
          resolveHangingEvents = resolve;
        });
      },
      async getChanges(input: SwarmChangesInput): Promise<SwarmChangesOutput> {
        changeAfterSeqs.push(input.afterSeq);
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 6,
          eventSeq: 6,
          evictedThroughSeq: 0,
          events: [
            makeEvent(6, {
              kind: "run_status_changed",
              runStatus: "completed",
              summary: "Cancelled via Brief",
            }),
          ],
          nextAfterSeq: 6,
          hasMore: false,
          needsResync: false,
          brief: null,
          tasks: [],
          changedSections: ["brief"],
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().board?.revision, 5);
    assert.equal(ctrl.getSnapshot().board?.status, "active");

    // Start a full refresh whose getEvents hangs in flight at revision 5.
    resolveHangingEvents = () => {};
    const staleRefreshPromise = ctrl.refreshFull();
    await flushMicrotasks();

    // While stale refresh is in flight, user cancels Brief and receives Wave 5A receipt with boardStatus="completed"!
    ctrl.applyExternalBoardPatch({
      runId: "run-1",
      generation: 1,
      revision: 6,
      eventSeq: 6,
      brief: null,
      boardStatus: "completed",
    });

    // Immediately reflects cancelled brief (null) + completed status WITHOUT advancing consumedSeq past 5!
    assert.equal(ctrl.getSnapshot().board?.revision, 6);
    assert.equal(ctrl.getSnapshot().board?.status, "completed");
    assert.equal(ctrl.getSnapshot().board?.brief, null);
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);

    // Now release the earlier stale refresh response (revision 5, brief=pending).
    resolveHangingEvents!({
      ok: true,
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: 5,
      evictedThroughSeq: 0,
      events: [makeEvent(5)],
      nextAfterSeq: 5,
      nextBeforeSeq: null,
      hasMore: false,
      needsResync: false,
    });
    await staleRefreshPromise;
    await flushMicrotasks();

    // Stale refresh MUST NOT revert revision 6 / cancelled / completed back to revision 5 / pending!
    assert.equal(ctrl.getSnapshot().board?.revision, 6);
    assert.equal(ctrl.getSnapshot().board?.status, "completed");
    assert.equal(ctrl.getSnapshot().board?.brief, null);
    // Queued incremental audit catch-up runs from pre-decision consumedSeq=5 and consumes seq=6.
    assert.deepEqual(changeAfterSeqs, [5]);
    assert.equal(ctrl.getSnapshot().consumedSeq, 6);
    ctrl.dispose();
  });

  it("R2-P1-4: catches up updates created before async subscription ready resolves AND handles Wave 5A reason='sync' on transparent reconnect before showing connected", async () => {
    let subHandlers: Array<{
      onEvent: (event: SwarmUpdatesEvent) => void;
      onClosed?: (closed: { error?: Error }) => void;
      resolveReady: () => void;
    }> = [];
    let serverSeq = 5;
    let serverRev = 5;
    let changeCalls = 0;

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        return {
          ok: true,
          found: true,
          board: makeBoard({ revision: serverRev, eventSeq: serverSeq }),
        };
      },
      async getEvents(): Promise<SwarmEventsOutput> {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: serverRev,
          eventSeq: serverSeq,
          evictedThroughSeq: 0,
          events: [makeEvent(serverSeq)],
          nextAfterSeq: serverSeq,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges(input: SwarmChangesInput): Promise<SwarmChangesOutput> {
        changeCalls += 1;
        const events: SwarmEvent[] = [];
        for (let s = input.afterSeq + 1; s <= serverSeq; s += 1) {
          events.push(makeEvent(s));
        }
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: serverRev,
          eventSeq: serverSeq,
          evictedThroughSeq: 0,
          events,
          nextAfterSeq: serverSeq,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: events.length > 0 ? ["tasks"] : [],
        };
      },
      subscribeUpdates(_input, onEvent, options) {
        let resolveReady!: () => void;
        const ready = new Promise<void>((resolve) => {
          resolveReady = resolve;
        });
        subHandlers.push({ onEvent, onClosed: options?.onClosed, resolveReady });
        return Object.assign(() => {}, { ready });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
      reconnectDelaysMs: [],
    });
    ctrl.setVisible(true);
    await flushMicrotasks();

    // Initial load done at seq 5, but ready has not resolved yet -> still connecting.
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);
    assert.equal(ctrl.getSnapshot().subscriptionState, "connecting");
    subHandlers[0]!.resolveReady();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");

    // 1. Disconnect, then manual refreshFull(): loadFull finishes at seq 5, seq 6 happens BEFORE new ready resolves!
    subHandlers[0]!.onClosed?.({});
    assert.equal(ctrl.getSnapshot().subscriptionState, "disconnected");

    const changesBeforeManual = changeCalls;
    await ctrl.refreshFull();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);
    assert.equal(ctrl.getSnapshot().subscriptionState, "reconnecting");

    // Event seq 6 occurs on server right before manual refresh's subscription ready confirms!
    serverSeq = 6;
    serverRev = 6;
    subHandlers[1]!.resolveReady();
    await flushMicrotasks();

    // Must have caught up seq 6 before becoming connected!
    assert.ok(changeCalls > changesBeforeManual);
    assert.equal(ctrl.getSnapshot().consumedSeq, 6);
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");

    // 2. Paseo 0.22.4 transparent reconnect: no onClosed/second ready, server pushes reason="sync" with seq=8!
    serverSeq = 8;
    serverRev = 8;
    const changesBeforeSync = changeCalls;
    subHandlers[1]!.onEvent({
      reason: "sync",
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 8,
      eventSeq: 8,
      evictedThroughSeq: 0,
      status: "active",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      updatedAtMs: 1_700_000_008_000,
    });
    // Immediately shows reconnecting while catching up, NOT falsely connected!
    assert.equal(ctrl.getSnapshot().subscriptionState, "reconnecting");
    await flushMicrotasks();

    assert.equal(changeCalls, changesBeforeSync + 1);
    assert.equal(ctrl.getSnapshot().consumedSeq, 8);
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
    ctrl.dispose();
  });

  it("R2-P1-5: same-run full refresh detects un-evicted history gap (1..40 vs 101..140) and preserves hasMoreOlder + nextBeforeSeq=101 so 41..100 remain pageable", async () => {
    let headSeq = 40;
    const recordedEventInputs: SwarmEventsInput[] = [];

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        return {
          ok: true,
          found: true,
          board: makeBoard({ revision: headSeq, eventSeq: headSeq }),
        };
      },
      async getEvents(input: SwarmEventsInput): Promise<SwarmEventsOutput> {
        recordedEventInputs.push(input);
        const limit = input.limit ?? 40;
        const end = input.beforeSeq ? input.beforeSeq - 1 : headSeq;
        const start = Math.max(1, end - limit + 1);
        const events: SwarmEvent[] = [];
        for (let s = start; s <= end; s += 1) {
          events.push(makeEvent(s));
        }
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: headSeq,
          eventSeq: headSeq,
          evictedThroughSeq: 0,
          events,
          nextAfterSeq: headSeq,
          nextBeforeSeq: start > 1 ? start : null,
          hasMore: start > 1,
          needsResync: false,
        };
      },
      async getChanges(): Promise<SwarmChangesOutput> {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: headSeq,
          eventSeq: headSeq,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: headSeq,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: [],
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
      pageSize: 40,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();

    // Initially holds 1..40, hasMoreOlder=false
    assert.equal(ctrl.getSnapshot().events.length, 40);
    assert.equal(ctrl.getSnapshot().events[0]?.seq, 1);
    assert.equal(ctrl.getSnapshot().hasMoreOlder, false);

    // Server journal advances to 140 (0 evicted). Full refresh returns 101..140.
    headSeq = 140;
    await ctrl.refreshFull();
    await flushMicrotasks();

    const afterRefresh = ctrl.getSnapshot();
    // MUST NOT stitch [1..40, 101..140] and set hasMoreOlder=false!
    assert.equal(afterRefresh.events[0]?.seq, 101);
    assert.equal(afterRefresh.events[afterRefresh.events.length - 1]?.seq, 140);
    assert.equal(afterRefresh.hasMoreOlder, true);
    assert.equal(afterRefresh.nextBeforeSeq, 101);

    // Clicking loadOlder MUST request beforeSeq=101 and fetch 61..100, then 21..60!
    await ctrl.loadOlder();
    await flushMicrotasks();
    assert.equal(recordedEventInputs.at(-1)?.beforeSeq, 101);
    assert.equal(ctrl.getSnapshot().events[0]?.seq, 61);
    assert.equal(ctrl.getSnapshot().hasMoreOlder, true);
    assert.equal(ctrl.getSnapshot().nextBeforeSeq, 61);

    // Unit check helper directly on gapped inputs
    const contiguous = extractLatestContiguousEvents(
      [makeEvent(1), makeEvent(2), makeEvent(10), makeEvent(11)],
      0,
    );
    assert.equal(contiguous.truncatedByGap, true);
    assert.deepEqual(
      contiguous.events.map((e) => e.seq),
      [10, 11],
    );

    ctrl.dispose();
  });

  it("Wave 6B P1-1 (R2-P1-4): schedules bounded single-shot backoff retry when sync catch-up getChanges fails, flips to connected only after catching up, and clears timer on dispose", async () => {
    let onEventFn: ((event: SwarmUpdatesEvent) => void) | null = null;
    let failNextGetChanges = false;
    let reconnectChangeAttempts = 0;
    let serverSeq = 5;
    let serverRev = 5;
    let nextTimerId = 1;
    const scheduled = new Map<number, { fn: () => void; ms: number }>();
    const clearedIds: number[] = [];

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        return {
          ok: true,
          found: true,
          board: makeBoard({ revision: serverRev, eventSeq: serverSeq }),
        };
      },
      async getEvents(): Promise<SwarmEventsOutput> {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: serverRev,
          eventSeq: serverSeq,
          evictedThroughSeq: 0,
          events: [makeEvent(serverSeq)],
          nextAfterSeq: serverSeq,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges(input: SwarmChangesInput): Promise<SwarmChangesOutput> {
        if (serverSeq > 5) {
          reconnectChangeAttempts += 1;
        }
        if (failNextGetChanges) {
          failNextGetChanges = false;
          throw new Error("transient reconnect RPC failure");
        }
        const events =
          serverSeq > input.afterSeq ? [makeEvent(serverSeq)] : [];
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: serverRev,
          eventSeq: serverSeq,
          evictedThroughSeq: 0,
          events,
          nextAfterSeq: serverSeq,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: events.length > 0 ? ["tasks"] : [],
        };
      },
      subscribeUpdates(_input, onEvent) {
        onEventFn = onEvent;
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
      catchupRetryDelaysMs: [250, 500, 1_000, 2_000],
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          scheduled.set(id, { fn, ms });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
          const id = handle as unknown as number;
          scheduled.delete(id);
          clearedIds.push(id);
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    // Initial sync with cursor 5 settles to connected
    onEventFn!({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: 5,
      evictedThroughSeq: 0,
      status: "active",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      reason: "sync",
      updatedAtMs: 1_700_000_000_000,
    });
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
    assert.equal(scheduled.size, 0);

    // Transparent reconnect announces head seq 6; first getChanges rejects!
    serverSeq = 6;
    serverRev = 6;
    failNextGetChanges = true;
    onEventFn!({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 6,
      eventSeq: 6,
      evictedThroughSeq: 0,
      status: "active",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      reason: "sync",
      updatedAtMs: 1_700_000_000_100,
    });
    await flushMicrotasks();

    assert.equal(reconnectChangeAttempts, 1);
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);
    assert.equal(ctrl.getSnapshot().subscriptionState, "reconnecting");
    assert.equal(scheduled.size, 1);
    const [retryEntry] = [...scheduled.entries()];
    assert.equal(retryEntry![1].ms, 250);

    // Fire the single-shot backoff retry -> 2nd getChanges succeeds and catches up to 6!
    scheduled.delete(retryEntry![0]);
    retryEntry![1].fn();
    await flushMicrotasks();

    assert.equal(reconnectChangeAttempts, 2);
    assert.equal(ctrl.getSnapshot().consumedSeq, 6);
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
    assert.equal(ctrl.getSnapshot().subscribed, true);
    assert.equal(ctrl.getSnapshot().error, null);
    assert.equal(scheduled.size, 0);

    // Also verify Wave 6A `rootCommanderId: null` sync event does not crash or pollute bound board.
    onEventFn!({
      rootCommanderId: null,
      runId: null,
      generation: 0,
      revision: 0,
      eventSeq: 0,
      evictedThroughSeq: 0,
      status: null,
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      reason: "sync",
      updatedAtMs: 1_700_000_000_200,
    });
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().board?.runId, "run-1");
    assert.equal(ctrl.getSnapshot().consumedSeq, 6);
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");

    // Verify dispose clears any pending catch-up retry timer.
    serverSeq = 7;
    serverRev = 7;
    failNextGetChanges = true;
    onEventFn!({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 7,
      eventSeq: 7,
      evictedThroughSeq: 0,
      status: "active",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      reason: "sync",
      updatedAtMs: 1_700_000_000_300,
    });
    await flushMicrotasks();
    assert.equal(scheduled.size, 1);
    ctrl.dispose();
    assert.equal(scheduled.size, 0);
    assert.ok(clearedIds.length >= 1);
  });

  it("Wave 6B P1-2 (R2-P1-5): same-run full refresh that invalidates an in-flight loadOlder resets loadingOlder to false so pagination never locks up", async () => {
    let headSeq = 80;
    let resolveHangingOlder: ((value: SwarmEventsOutput) => void) | null = null;
    const requestedBeforeSeqs: Array<number | undefined> = [];

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        return {
          ok: true,
          found: true,
          board: makeBoard({
            revision: headSeq,
            eventSeq: headSeq,
            evictedThroughSeq: 0,
          }),
        };
      },
      async getEvents(input: SwarmEventsInput): Promise<SwarmEventsOutput> {
        requestedBeforeSeqs.push(input.beforeSeq);
        if (input.beforeSeq === 41 && !resolveHangingOlder) {
          // Hang the first loadOlder() request while holding 41..80!
          return new Promise<SwarmEventsOutput>((resolve) => {
            resolveHangingOlder = resolve;
          });
        }
        const limit = input.limit ?? 40;
        const end =
          input.beforeSeq !== undefined
            ? Math.min(headSeq, input.beforeSeq - 1)
            : headSeq;
        const start = Math.max(1, end - limit + 1);
        const events: SwarmEvent[] = [];
        for (let s = start; s <= end; s += 1) {
          events.push(makeEvent(s));
        }
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: headSeq,
          eventSeq: headSeq,
          evictedThroughSeq: 0,
          events,
          nextAfterSeq: headSeq,
          nextBeforeSeq: start > 1 ? start : null,
          hasMore: start > 1,
          needsResync: false,
        };
      },
      async getChanges(): Promise<SwarmChangesOutput> {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: headSeq,
          eventSeq: headSeq,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: headSeq,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: [],
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
      pageSize: 40,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();

    // Local initially holds 41..80 with hasMoreOlder=true, nextBeforeSeq=41
    assert.equal(ctrl.getSnapshot().events[0]?.seq, 41);
    assert.equal(ctrl.getSnapshot().events.at(-1)?.seq, 80);
    assert.equal(ctrl.getSnapshot().hasMoreOlder, true);
    assert.equal(ctrl.getSnapshot().nextBeforeSeq, 41);

    // Kick off loadOlder() (beforeSeq=41) and leave it hanging in flight
    const staleOlderPromise = ctrl.loadOlder();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().loadingOlder, true);
    assert.ok(resolveHangingOlder);

    // Server advances to 180; full refresh commits new contiguous window 141..180
    headSeq = 180;
    await ctrl.refreshFull();
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().events[0]?.seq, 141);
    assert.equal(ctrl.getSnapshot().events.at(-1)?.seq, 180);
    assert.equal(ctrl.getSnapshot().hasMoreOlder, true);
    assert.equal(ctrl.getSnapshot().nextBeforeSeq, 141);
    // MUST clear loadingOlder immediately when invalidating stale historyEpoch!
    assert.equal(ctrl.getSnapshot().loadingOlder, false);

    // Release the stale in-flight loadOlder response (1..40) -> ignored, loadingOlder stays false
    const finishStaleOlder = resolveHangingOlder as
      | ((value: SwarmEventsOutput) => void)
      | null;
    assert.ok(finishStaleOlder);
    finishStaleOlder({
      ok: true,
      runId: "run-1",
      generation: 1,
      revision: 80,
      eventSeq: 80,
      evictedThroughSeq: 0,
      events: Array.from({ length: 40 }, (_, i) => makeEvent(i + 1)),
      nextAfterSeq: 80,
      nextBeforeSeq: null,
      hasMore: false,
      needsResync: false,
    });
    await staleOlderPromise;
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().loadingOlder, false);
    assert.equal(ctrl.getSnapshot().events[0]?.seq, 141);

    // Subsequent loadOlder() MUST NOT be locked out and MUST fetch 101..140!
    await ctrl.loadOlder();
    await flushMicrotasks();
    assert.equal(requestedBeforeSeqs.at(-1), 141);
    assert.equal(ctrl.getSnapshot().loadingOlder, false);
    assert.equal(ctrl.getSnapshot().events[0]?.seq, 101);
    assert.equal(ctrl.getSnapshot().events.at(-1)?.seq, 180);
    assert.equal(ctrl.getSnapshot().hasMoreOlder, true);
    assert.equal(ctrl.getSnapshot().nextBeforeSeq, 101);

    ctrl.dispose();
  });

  it("v0.19.0 Wave 2C: processes same-revision peer_wake eventSeq advances across live push, incremental sync, and full-load stale protection", async () => {
    let pushHandler: ((event: SwarmUpdatesEvent) => void) | null = null;
    let scheduledFlush: (() => void) | null = null;
    let resolveStaleDetail: ((value: SwarmBoardDetailOutput) => void) | null =
      null;
    let hangNextDetail = false;
    let peerWakeEmitted = false;

    const initialBoard = makeBoard({ revision: 5, eventSeq: 5 });
    const baseEvents: SwarmEvent[] = [
      makeEvent(4, { revision: 4 }),
      makeEvent(5, { revision: 5 }),
    ];
    const peerWakeSeq6: SwarmEvent = {
      seq: 6,
      revision: 5,
      atMs: 1_700_000_006_000,
      kind: "peer_wake",
      actorAgentId: "agent-be-1",
      actorRoleId: "backend",
      targetAgentId: "agent-fe-1",
      targetRoleId: "frontend",
      taskId: "t-1",
      wakeReason: "contract",
      deliveryStatus: "queued",
      fromSeq: 5,
      throughSeq: 5,
      count: 1,
      summary: "Contract api-v2 updated",
    };

    const transport: SwarmActivityTransport = {
      async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
        if (!hangNextDetail) {
          return { ok: true, found: true, board: initialBoard };
        }
        // Stale full-load intentionally hangs and returns a stale rev=5, seq=5 snapshot
        return new Promise<SwarmBoardDetailOutput>((resolve) => {
          resolveStaleDetail = resolve;
        });
      },
      async getEvents(): Promise<SwarmEventsOutput> {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 5,
          eventSeq: 5,
          evictedThroughSeq: 0,
          events: baseEvents,
          nextAfterSeq: 5,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges(input: SwarmChangesInput): Promise<SwarmChangesOutput> {
        if (peerWakeEmitted && input.afterSeq === 5) {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: 6,
            evictedThroughSeq: 0,
            events: [peerWakeSeq6],
            nextAfterSeq: 6,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: ["events"],
          };
        }
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 5,
          eventSeq: peerWakeEmitted ? 6 : 5,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: peerWakeEmitted ? 6 : 5,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: [],
        };
      },
      subscribeUpdates(_input, onEvent) {
        pushHandler = onEvent;
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport,
      timers: {
        setTimeout: (fn) => {
          scheduledFlush = fn;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {
          scheduledFlush = null;
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().board?.revision, 5);
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);
    assert.equal(ctrl.getSnapshot().events.length, 2);

    // 1. Live peer_wake push with SAME revision=5, NEW eventSeq=6
    peerWakeEmitted = true;
    assert.ok(pushHandler);
    (pushHandler as (ev: SwarmUpdatesEvent) => void)({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: 6,
      evictedThroughSeq: 0,
      changedSections: ["events"],
      status: "active",
      reason: "peer_wake",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      updatedAtMs: 1_700_000_006_000,
    });
    assert.ok(scheduledFlush, "peer_wake at same revision must schedule incremental flush");
    (scheduledFlush as () => void)();
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().board?.revision, 5);
    assert.equal(ctrl.getSnapshot().board?.eventSeq, 6);
    assert.equal(ctrl.getSnapshot().consumedSeq, 6);
    assert.equal(ctrl.getSnapshot().latestEventSeq, 6);
    assert.equal(ctrl.getSnapshot().events.length, 3);
    assert.equal(ctrl.getSnapshot().events.at(-1)?.kind, "peer_wake");

    // 2. Filtering by kind: "peer_wake" isolates the event cleanly
    ctrl.setFilter({ kind: "peer_wake" });
    assert.equal(ctrl.getSnapshot().filteredEvents.length, 1);
    assert.equal(ctrl.getSnapshot().filteredEvents[0]?.seq, 6);

    // 3. Stale full-load returning rev=5, eventSeq=5 MUST NOT regress consumedSeq or drop peer_wake
    hangNextDetail = true;
    const staleRefreshPromise = ctrl.refreshFull();
    await flushMicrotasks();
    assert.ok(resolveStaleDetail);
    (resolveStaleDetail as (v: SwarmBoardDetailOutput) => void)({
      ok: true,
      found: true,
      board: makeBoard({ revision: 5, eventSeq: 5 }),
    });
    await staleRefreshPromise;
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().consumedSeq, 6);
    assert.equal(ctrl.getSnapshot().board?.eventSeq, 6);
    assert.equal(ctrl.getSnapshot().events.some((e) => e.seq === 6), true);
    ctrl.dispose();
  });

  it("R1-3-P1-1: self-heals same-revision peer_wake across all 3 transient failure paths and exposes degraded state on backoff exhaustion", async () => {
    const peerWakeSeq6: SwarmEvent = {
      seq: 6,
      revision: 5,
      atMs: 1_700_000_006_000,
      kind: "peer_wake",
      actorAgentId: "agent-be-1",
      actorRoleId: "backend",
      targetAgentId: "agent-be-2",
      targetRoleId: "backend",
      wakeReason: "blocker",
      deliveryStatus: "queued",
      fromSeq: 5,
      throughSeq: 5,
      count: 1,
      summary: "Wake peer on blocker",
    };

    const makePeerWakePush = (seq: number): SwarmUpdatesEvent => ({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: seq,
      evictedThroughSeq: 0,
      changedSections: ["events"],
      status: "active",
      reason: "peer_wake",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      updatedAtMs: 1_700_000_006_000,
    });

    const createHarness = (catchupRetryDelaysMs = [250, 500]) => {
      let pushHandler: ((ev: SwarmUpdatesEvent) => void) | null = null;
      let nextTimerId = 1;
      const timers = new Map<number, { fn: () => void; ms: number }>();
      let detailBehavior: "seq5" | "seq6" | "fail" = "seq5";
      let changesBehavior: "seq5" | "seq6" | "fail" | "needs_resync" = "seq5";

      const transport: SwarmActivityTransport = {
        async getBoardDetail(): Promise<SwarmBoardDetailOutput> {
          if (detailBehavior === "fail") {
            throw new Error("transient board detail failure");
          }
          const seq = detailBehavior === "seq6" ? 6 : 5;
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: 5, eventSeq: seq }),
          };
        },
        async getEvents(): Promise<SwarmEventsOutput> {
          if (detailBehavior === "fail") {
            throw new Error("transient getEvents failure");
          }
          const has6 = detailBehavior === "seq6";
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: has6 ? 6 : 5,
            evictedThroughSeq: 0,
            events: has6
              ? [makeEvent(5), peerWakeSeq6]
              : [makeEvent(5)],
            nextAfterSeq: has6 ? 6 : 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges(input: SwarmChangesInput): Promise<SwarmChangesOutput> {
          if (changesBehavior === "fail") {
            throw new Error("transient getChanges failure");
          }
          if (changesBehavior === "needs_resync") {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 5,
              eventSeq: 6,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: input.afterSeq,
              hasMore: false,
              needsResync: true,
              tasks: [],
              changedSections: [],
            };
          }
          const has6 = changesBehavior === "seq6" && input.afterSeq < 6;
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: has6 ? 6 : 5,
            evictedThroughSeq: 0,
            events: has6 ? [peerWakeSeq6] : [],
            nextAfterSeq: has6 ? 6 : 5,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: has6 ? ["events"] : [],
          };
        },
        subscribeUpdates(_input, onEvent) {
          pushHandler = onEvent;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
      };

      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        transport,
        coalesceDelayMs: 100,
        catchupRetryDelaysMs,
        timers: {
          setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, ms });
            return id as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: (handle) => {
            timers.delete(handle as unknown as number);
          },
        },
      });

      const fireNextTimer = () => {
        const entry = timers.entries().next().value as
          | [number, { fn: () => void; ms: number }]
          | undefined;
        assert.ok(entry, "Expected a scheduled timer");
        timers.delete(entry[0]);
        entry[1].fn();
        return entry[1].ms;
      };

      return {
        ctrl,
        timers,
        fireNextTimer,
        push: (ev: SwarmUpdatesEvent) => pushHandler!(ev),
        setDetailBehavior: (b: "seq5" | "seq6" | "fail") => {
          detailBehavior = b;
        },
        setChangesBehavior: (b: "seq5" | "seq6" | "fail" | "needs_resync") => {
          changesBehavior = b;
        },
      };
    };

    // Path (a): connected, eventSeq 5 -> 6 push, incremental getChanges fails, then self-heals on retry
    {
      const h = createHarness();
      h.ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(h.ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(h.ctrl.getSnapshot().subscriptionState, "connected");

      h.setChangesBehavior("fail");
      h.push(makePeerWakePush(6));
      assert.equal(h.ctrl.getSnapshot().latestEventSeq, 6);
      assert.equal(h.fireNextTimer(), 100); // coalesce flush triggers getChanges -> fails
      await flushMicrotasks();

      assert.equal(h.ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(h.ctrl.getSnapshot().latestEventSeq, 6);
      assert.notEqual(h.ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(h.timers.size, 1, "Path (a) must schedule bounded retry");

      h.setChangesBehavior("seq6");
      assert.equal(h.fireNextTimer(), 250);
      await flushMicrotasks();

      assert.equal(h.ctrl.getSnapshot().consumedSeq, 6);
      assert.equal(h.ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(h.ctrl.getSnapshot().subscribed, true);
      assert.equal(h.ctrl.getSnapshot().error, null);
      assert.equal(h.ctrl.getSnapshot().events.at(-1)?.kind, "peer_wake");
      h.ctrl.dispose();
    }

    // Path (b): connected, eventSeq 5 -> 6 push, manual refreshFull cancels pending incremental and fails, then self-heals
    {
      const h = createHarness();
      h.ctrl.setVisible(true);
      await flushMicrotasks();

      h.push(makePeerWakePush(6));
      assert.equal(h.timers.size, 1, "coalesce timer armed");

      h.setDetailBehavior("fail");
      h.setChangesBehavior("seq6");
      await h.ctrl.refreshFull();
      await flushMicrotasks();

      assert.equal(h.ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(h.ctrl.getSnapshot().latestEventSeq, 6);
      assert.notEqual(h.ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(h.timers.size, 1, "Path (b) must retain announced seq=6 and schedule retry");

      assert.equal(h.fireNextTimer(), 250);
      await flushMicrotasks();

      assert.equal(h.ctrl.getSnapshot().consumedSeq, 6);
      assert.equal(h.ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(h.ctrl.getSnapshot().events.at(-1)?.kind, "peer_wake");
      h.ctrl.dispose();
    }

    // Path (c): connected, eventSeq 5 -> 6 push, getChanges returns needsResync, full load fails, then self-heals on full retry
    {
      const h = createHarness();
      h.ctrl.setVisible(true);
      await flushMicrotasks();

      h.setChangesBehavior("needs_resync");
      h.setDetailBehavior("fail");
      h.push(makePeerWakePush(6));
      assert.equal(h.fireNextTimer(), 100);
      await flushMicrotasks();

      assert.equal(h.ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(h.ctrl.getSnapshot().needsResync, true);
      assert.notEqual(h.ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(h.timers.size, 1, "Path (c) must schedule bounded full retry");

      h.setDetailBehavior("seq6");
      assert.equal(h.fireNextTimer(), 250);
      await flushMicrotasks();

      assert.equal(h.ctrl.getSnapshot().consumedSeq, 6);
      assert.equal(h.ctrl.getSnapshot().needsResync, false);
      assert.equal(h.ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(h.ctrl.getSnapshot().events.at(-1)?.kind, "peer_wake");
      h.ctrl.dispose();
    }

    // Backoff exhaustion: surfaces degraded needsResync + subscribed=false instead of reporting connected
    {
      const h = createHarness([250]);
      h.ctrl.setVisible(true);
      await flushMicrotasks();

      h.setChangesBehavior("fail");
      h.push(makePeerWakePush(6));
      assert.equal(h.fireNextTimer(), 100);
      await flushMicrotasks();
      assert.equal(h.timers.size, 1);

      // Exhaust single retry
      assert.equal(h.fireNextTimer(), 250);
      await flushMicrotasks();

      assert.equal(h.timers.size, 0, "no further retries after backoff exhaustion");
      assert.equal(h.ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(h.ctrl.getSnapshot().latestEventSeq, 6);
      assert.equal(h.ctrl.getSnapshot().needsResync, true);
      assert.equal(h.ctrl.getSnapshot().subscribed, false);
      assert.ok(h.ctrl.getSnapshot().error);
      h.ctrl.dispose();
    }
  });

  it("R1-3-P2-3: filterSwarmEvents matches both source taskId and directed toTaskId while handling legacy events without toTaskId", () => {
    const legacyEvent = makeEvent(1, {
      kind: "message_posted",
      taskId: "task-A",
      messageId: "m-legacy",
    });
    const directedBlocker = {
      ...makeEvent(2, {
        kind: "message_posted",
        taskId: "task-A",
        messageId: "m-directed",
      }),
      toTaskId: "task-B",
    } as SwarmEvent;
    const unrelatedEvent = makeEvent(3, {
      kind: "message_posted",
      taskId: "task-C",
      messageId: "m-other",
    });
    const taskBStatus = makeEvent(4, {
      kind: "status_changed",
      taskId: "task-B",
    });

    const events = [legacyEvent, directedBlocker, unrelatedEvent, taskBStatus];

    // Filtering by target task B includes the blocker sent from task A to task B AND task B's own events
    const forB = filterSwarmEvents(events, { taskId: "task-B", kind: null });
    assert.deepEqual(
      forB.map((e) => e.seq),
      [2, 4],
    );

    // Filtering by source task A still matches both legacy and directed events
    const forA = filterSwarmEvents(events, { taskId: "task-A", kind: null });
    assert.deepEqual(
      forA.map((e) => e.seq),
      [1, 2],
    );

    // Combined taskId + kind filter
    const forBMessages = filterSwarmEvents(events, {
      taskId: "task-B",
      kind: "message_posted",
    });
    assert.deepEqual(
      forBMessages.map((e) => e.seq),
      [2],
    );
  });

  it("R2-3-P1-1: preserves unsatisfied announcedHead across ignored sync, retries same-cursor watchdog drift, and ignores older generation pushes", async () => {
    const makePush = (overrides: Partial<SwarmUpdatesEvent>): SwarmUpdatesEvent => ({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 3,
      eventSeq: 5,
      evictedThroughSeq: 0,
      status: "active",
      reason: "sync",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 4,
      totalReserved: 0,
      updatedAtMs: 1_700_000_005_000,
      ...overrides,
    });

    // (a) Consumed seq=5, push seq=6 fails & arms retry, then ignored sync(seq=5) arrives:
    // MUST NOT clear announcedHead or cancel pending backoff timer; recovers to seq=6 when RPC recovers.
    {
      let nextTimerId = 1;
      const timers = new Map<number, { fn: () => void; ms: number }>();
      let onEventCb: ((e: SwarmUpdatesEvent) => void) | null = null;
      const emitEvent = (e: SwarmUpdatesEvent) => {
        onEventCb?.(e);
      };
      let changesMode: "fail" | "seq6" = "fail";
      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        coalesceDelayMs: 100,
        catchupRetryDelaysMs: [250, 500],
        timers: {
          setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, ms });
            return id as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: (handle) => {
            timers.delete(handle as unknown as number);
          },
        },
        transport: {
          getBoardDetail: async () => ({
            ok: true,
            found: true,
            board: makeBoard({ runId: "run-1", generation: 1, revision: 3, eventSeq: 5 }),
          }),
          getEvents: async () => ({
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 3,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            hasMore: false,
            nextBeforeSeq: null,
            nextAfterSeq: 5,
            needsResync: false,
          }),
          getChanges: async () => {
            if (changesMode === "fail") {
              throw new Error("transient changes failure");
            }
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 3,
              eventSeq: 6,
              evictedThroughSeq: 0,
              events: [makeEvent(6, { kind: "peer_wake" })],
              nextAfterSeq: 6,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: ["events"],
            };
          },
          subscribeUpdates: (_input, onEvent) => {
            onEventCb = onEvent;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      });

      const fireFirstTimer = (): number | null => {
        const entry = timers.entries().next().value as
          | [number, { fn: () => void; ms: number }]
          | undefined;
        if (!entry) return null;
        timers.delete(entry[0]);
        entry[1].fn();
        return entry[1].ms;
      };

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(ctrl.getSnapshot().subscriptionState, "connected");

      // Push seq=6 -> coalesce -> incremental fails -> retry timer armed
      emitEvent(makePush({ reason: "peer_wake", eventSeq: 6 }));
      assert.equal(fireFirstTimer(), 100);
      await flushMicrotasks();
      assert.equal(ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(ctrl.getSnapshot().latestEventSeq, 6);
      assert.equal(timers.size, 1, "retry timer armed after seq=6 incremental failure");

      // Inject sync(seq=5) classified as "ignore": MUST preserve retry timer & announcedHead(seq=6)
      emitEvent(makePush({ reason: "sync", eventSeq: 5 }));
      await flushMicrotasks();
      assert.equal(ctrl.getSnapshot().consumedSeq, 5);
      assert.equal(ctrl.getSnapshot().latestEventSeq, 6);
      assert.notEqual(ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(timers.size, 1, "ignored sync(seq=5) must NOT cancel armed catch-up retry timer");

      // RPC recovers -> firing preserved retry timer advances to seq=6 and returns to connected
      changesMode = "seq6";
      assert.equal(fireFirstTimer(), 250);
      await flushMicrotasks();
      assert.equal(ctrl.getSnapshot().consumedSeq, 6);
      assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(ctrl.getSnapshot().subscribed, true);
      ctrl.dispose();
    }

    // (b) Same-cursor (equal eventSeq & revision) watchdog push fails -> retries until recovered
    {
      let nextTimerId = 1;
      const timers = new Map<number, { fn: () => void; ms: number }>();
      let onEventCb: ((e: SwarmUpdatesEvent) => void) | null = null;
      const emitEvent = (e: SwarmUpdatesEvent) => {
        onEventCb?.(e);
      };
      let changesMode: "fail" | "watchdog_ok" = "fail";
      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        coalesceDelayMs: 100,
        catchupRetryDelaysMs: [250, 500],
        timers: {
          setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, ms });
            return id as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: (handle) => {
            timers.delete(handle as unknown as number);
          },
        },
        transport: {
          getBoardDetail: async () => ({
            ok: true,
            found: true,
            board: makeBoard({ runId: "run-1", generation: 1, revision: 3, eventSeq: 5 }),
          }),
          getEvents: async () => ({
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 3,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            hasMore: false,
            nextBeforeSeq: null,
            nextAfterSeq: 5,
            needsResync: false,
          }),
          getChanges: async () => {
            if (changesMode === "fail") {
              throw new Error("watchdog fetch failed");
            }
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 3,
              eventSeq: 5,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 5,
              hasMore: false,
              needsResync: false,
              tasks: [],
              watchdog: {
                evaluatedAtMs: 1_700_000_010_000,
                warnings: [
                  {
                    id: "warn-progress-stale-t-1",
                    kind: "progress_stale",
                    severity: "warn",
                    taskId: "t-1",
                    sinceMs: 1_700_000_000_000,
                    elapsedMs: 500_000,
                    detailCode: "progress_stale",
                  },
                ],
                warningCount: 1,
                errorCount: 0,
                nextDeadlineMs: null,
                bottleneckReason: "capacity_limit",
                recommendedAction: "inspect_stall",
              },
              changedSections: ["watchdog"],
            };
          },
          subscribeUpdates: (_input, onEvent) => {
            onEventCb = onEvent;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      });

      const fireFirstTimer = (): number | null => {
        const entry = timers.entries().next().value as
          | [number, { fn: () => void; ms: number }]
          | undefined;
        if (!entry) return null;
        timers.delete(entry[0]);
        entry[1].fn();
        return entry[1].ms;
      };

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(ctrl.getSnapshot().board?.watchdog.warningCount, 0);

      // Same revision=3, same eventSeq=5, but warningCount drifted 0 -> 1
      emitEvent(
        makePush({
          reason: "watchdog",
          revision: 3,
          eventSeq: 5,
          warningCount: 1,
          changedSections: ["watchdog"],
        }),
      );
      assert.equal(fireFirstTimer(), 100);
      await flushMicrotasks();

      assert.notEqual(ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(
        timers.size,
        1,
        "same-cursor watchdog drift failure MUST schedule catch-up retry",
      );

      changesMode = "watchdog_ok";
      assert.equal(fireFirstTimer(), 250);
      await flushMicrotasks();

      assert.equal(ctrl.getSnapshot().board?.watchdog.warningCount, 1);
      assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(ctrl.getSnapshot().subscribed, true);
      assert.equal(timers.size, 0);
      ctrl.dispose();
    }

    // (c) Older generation push (gen 1 when board is already on gen 2) is dropped strictly
    // without triggering full_refresh, exhausting retry budget, or setting needsResync
    {
      let nextTimerId = 1;
      const timers = new Map<number, { fn: () => void; ms: number }>();
      let onEventCb: ((e: SwarmUpdatesEvent) => void) | null = null;
      const emitEvent = (e: SwarmUpdatesEvent) => {
        onEventCb?.(e);
      };
      let detailCalls = 0;
      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        coalesceDelayMs: 100,
        catchupRetryDelaysMs: [250],
        timers: {
          setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, ms });
            return id as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: (handle) => {
            timers.delete(handle as unknown as number);
          },
        },
        transport: {
          getBoardDetail: async () => {
            detailCalls += 1;
            return {
              ok: true,
              found: true,
              board: makeBoard({ runId: "run-2", generation: 2, revision: 1, eventSeq: 2 }),
            };
          },
          getEvents: async () => ({
            ok: true,
            runId: "run-2",
            generation: 2,
            revision: 1,
            eventSeq: 2,
            evictedThroughSeq: 0,
            events: [makeEvent(2)],
            hasMore: false,
            nextBeforeSeq: null,
            nextAfterSeq: 2,
            needsResync: false,
          }),
          getChanges: async () => ({
            ok: true,
            runId: "run-2",
            generation: 2,
            revision: 1,
            eventSeq: 2,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 2,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
          }),
          subscribeUpdates: (_input, onEvent) => {
            onEventCb = onEvent;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      });

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(ctrl.getSnapshot().board?.runId, "run-2");
      assert.equal(ctrl.getSnapshot().board?.generation, 2);
      assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
      const baselineDetailCalls = detailCalls;

      // Inject stale generation 1 push (both normal and requiresFullRefresh)
      emitEvent(
        makePush({
          runId: "run-1",
          generation: 1,
          revision: 99,
          eventSeq: 99,
          reason: "board",
        }),
      );
      emitEvent(
        makePush({
          runId: "run-1",
          generation: 1,
          revision: 100,
          eventSeq: 100,
          reason: "sync",
          requiresFullRefresh: true,
        }),
      );
      await flushMicrotasks();

      assert.equal(detailCalls, baselineDetailCalls, "older generation push must NOT trigger loadFull");
      assert.equal(timers.size, 0, "older generation push must NOT schedule timers");
      assert.equal(ctrl.getSnapshot().needsResync, false);
      assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(ctrl.getSnapshot().board?.runId, "run-2");
      assert.equal(ctrl.getSnapshot().board?.generation, 2);
      ctrl.dispose();
    }

    // (d) R3-3-P1-1: Defense-in-depth — when current board is terminal `completed` (gen 2),
    // receiving a different runId with `status: "active"` (even at generation 1 after legacy
    // 24h snapshot reset) MUST trigger full_refresh and switch cleanly to the new active Run.
    {
      let nextTimerId = 1;
      const timers = new Map<number, { fn: () => void; ms: number }>();
      let onEventCb: ((e: SwarmUpdatesEvent) => void) | null = null;
      const emitEvent = (e: SwarmUpdatesEvent) => {
        onEventCb?.(e);
      };
      let serverPhase: "completed_gen2" | "new_active_gen1" = "completed_gen2";
      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        coalesceDelayMs: 100,
        catchupRetryDelaysMs: [250],
        timers: {
          setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, ms });
            return id as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: (handle) => {
            timers.delete(handle as unknown as number);
          },
        },
        transport: {
          getBoardDetail: async () => ({
            ok: true,
            found: true,
            board:
              serverPhase === "completed_gen2"
                ? makeBoard({
                    runId: "run-2",
                    generation: 2,
                    status: "completed",
                    revision: 5,
                    eventSeq: 8,
                  })
                : makeBoard({
                    runId: "run-3",
                    generation: 1,
                    status: "active",
                    revision: 1,
                    eventSeq: 1,
                  }),
          }),
          getEvents: async () =>
            serverPhase === "completed_gen2"
              ? {
                  ok: true,
                  runId: "run-2",
                  generation: 2,
                  revision: 5,
                  eventSeq: 8,
                  evictedThroughSeq: 0,
                  events: [makeEvent(8)],
                  hasMore: false,
                  nextBeforeSeq: null,
                  nextAfterSeq: 8,
                  needsResync: false,
                }
              : {
                  ok: true,
                  runId: "run-3",
                  generation: 1,
                  revision: 1,
                  eventSeq: 1,
                  evictedThroughSeq: 0,
                  events: [makeEvent(1)],
                  hasMore: false,
                  nextBeforeSeq: null,
                  nextAfterSeq: 1,
                  needsResync: false,
                },
          getChanges: async () => ({
            ok: true,
            runId: serverPhase === "completed_gen2" ? "run-2" : "run-3",
            generation: serverPhase === "completed_gen2" ? 2 : 1,
            revision: serverPhase === "completed_gen2" ? 5 : 1,
            eventSeq: serverPhase === "completed_gen2" ? 8 : 1,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: serverPhase === "completed_gen2" ? 8 : 1,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
          }),
          subscribeUpdates: (_input, onEvent) => {
            onEventCb = onEvent;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      });

      const fireFirstTimer = (): number | null => {
        const entry = timers.entries().next().value as
          | [number, { fn: () => void; ms: number }]
          | undefined;
        if (!entry) return null;
        timers.delete(entry[0]);
        entry[1].fn();
        return entry[1].ms;
      };

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(ctrl.getSnapshot().board?.runId, "run-2");
      assert.equal(ctrl.getSnapshot().board?.generation, 2);
      assert.equal(ctrl.getSnapshot().board?.status, "completed");

      // Server starts a brand-new active run (`run-3`, generation 1)
      serverPhase = "new_active_gen1";
      emitEvent(
        makePush({
          runId: "run-3",
          generation: 1,
          revision: 1,
          eventSeq: 1,
          status: "active",
          reason: "lifecycle",
        }),
      );
      assert.equal(fireFirstTimer(), 100);
      await flushMicrotasks();

      assert.equal(ctrl.getSnapshot().board?.runId, "run-3");
      assert.equal(ctrl.getSnapshot().board?.generation, 1);
      assert.equal(ctrl.getSnapshot().board?.status, "active");
      assert.equal(ctrl.getSnapshot().consumedSeq, 1);
      assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
      assert.equal(ctrl.getSnapshot().needsResync, false);
      ctrl.dispose();
    }
  });

  it("v0.19.1 Wave 2B: seeds agentTitlesById from initial board, incrementally merges delta agentTitles, and clears on run switch", async () => {
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextTimerId = 1;
    let onEventCb: ((event: SwarmUpdatesEvent) => void) | null = null;
    const emitEvent = (event: SwarmUpdatesEvent) => {
      onEventCb?.(event);
    };
    let phase: "run1_initial" | "run1_delta" | "run2_fresh" = "run1_initial";

    const ctrl = new SwarmActivityController({
      rootCommanderId: "cmd-1",
      workspaceId: "ws-1",
      coalesceDelayMs: 100,
      catchupRetryDelaysMs: [250],
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          timers.set(id, { fn, ms });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
          timers.delete(handle as unknown as number);
        },
      },
      transport: {
        getBoardDetail: async () => ({
          ok: true,
          found: true,
          board:
            phase === "run2_fresh"
              ? ({
                  ...makeBoard({
                    runId: "run-2",
                    generation: 2,
                    revision: 1,
                    eventSeq: 1,
                  }),
                  agentTitles: [
                    {
                      agentId: "agent-new-1",
                      title: "[frontend] #1 Swarm: 新运行前端卡片",
                    },
                  ],
                } as WorkspaceSwarmBoardSummary)
              : ({
                  ...makeBoard({
                    runId: "run-1",
                    generation: 1,
                    revision: 2,
                    eventSeq: 2,
                  }),
                  agentTitles: [
                    {
                      agentId: "agent-be-1",
                      title: "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r2)",
                    },
                  ],
                } as WorkspaceSwarmBoardSummary),
        }),
        getEvents: async () => ({
          ok: true,
          runId: phase === "run2_fresh" ? "run-2" : "run-1",
          generation: phase === "run2_fresh" ? 2 : 1,
          revision: phase === "run2_fresh" ? 1 : 2,
          eventSeq: phase === "run2_fresh" ? 1 : 2,
          evictedThroughSeq: 0,
          events: [makeEvent(phase === "run2_fresh" ? 1 : 2)],
          hasMore: false,
          nextBeforeSeq: null,
          nextAfterSeq: phase === "run2_fresh" ? 1 : 2,
          needsResync: false,
        }),
        getChanges: async () => ({
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 3,
          eventSeq: 3,
          evictedThroughSeq: 0,
          events: [makeEvent(3)],
          nextAfterSeq: 3,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: ["events"],
          agentTitles: [
            {
              agentId: "agent-fe-1",
              title: "[frontend] #3 Swarm: 优化看板真实名称",
            },
            {
              agentId: "agent-be-1",
              title: "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r3)",
            },
          ],
        } as SwarmChangesOutput),
        subscribeUpdates: (_input, onEvent) => {
          onEventCb = onEvent;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
      },
    });

    const fireFirstTimer = (): void => {
      const entry = timers.entries().next().value as
        | [number, { fn: () => void; ms: number }]
        | undefined;
      if (!entry) return;
      timers.delete(entry[0]);
      entry[1].fn();
    };

    ctrl.setVisible(true);
    await flushMicrotasks();

    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("agent-be-1"),
      "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r2)",
    );
    assert.equal(ctrl.getSnapshot().agentTitlesById.size, 1);

    // Incremental delta merges new agent title and updates existing title
    phase = "run1_delta";
    emitEvent({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 3,
      eventSeq: 3,
      evictedThroughSeq: 0,
      status: "active",
      reason: "board",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 4,
      totalReserved: 0,
      updatedAtMs: 1_003,
      requiresFullRefresh: false,
    });
    fireFirstTimer();
    await flushMicrotasks();

    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("agent-be-1"),
      "[backend] #2 Swarm: 修复 DT2W 7 项审查缺陷 (dt2w-r3)",
    );
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("agent-fe-1"),
      "[frontend] #3 Swarm: 优化看板真实名称",
    );
    assert.equal(ctrl.getSnapshot().agentTitlesById.size, 2);

    // Switching to a new run clears stale run-1 titles and loads run-2 titles only
    phase = "run2_fresh";
    emitEvent({
      rootCommanderId: "cmd-1",
      runId: "run-2",
      generation: 2,
      revision: 1,
      eventSeq: 1,
      evictedThroughSeq: 0,
      status: "active",
      reason: "lifecycle",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 4,
      totalReserved: 0,
      updatedAtMs: 1_004,
      requiresFullRefresh: false,
    });
    fireFirstTimer();
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().board?.runId, "run-2");
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-be-1"), false);
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-fe-1"), false);
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("agent-new-1"),
      "[frontend] #1 Swarm: 新运行前端卡片",
    );
    assert.equal(ctrl.getSnapshot().agentTitlesById.size, 1);
    ctrl.dispose();
  });

  it("v0.19.1 Wave 4B [P2-5 & P2-7]: guards agentTitlesById by revision, merges/deletes incrementally without wiping retained history, and handles authoritative vs non-authoritative full reloads & run switches", async () => {
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextTimerId = 1;
    let onEventCb: ((event: SwarmUpdatesEvent) => void) | null = null;
    const emitEvent = (event: SwarmUpdatesEvent) => {
      onEventCb?.(event);
    };
    const fireFirstTimer = () => {
      const entry = timers.entries().next().value as
        | [number, { fn: () => void; ms: number }]
        | undefined;
      assert.ok(entry, "expected a scheduled timer");
      timers.delete(entry[0]);
      entry[1].fn();
    };
    let phase:
      | "initial"
      | "stale_delta"
      | "incremental_delta"
      | "full_reload_timeout"
      | "full_reload_authoritative"
      | "full_reload_new_run" = "initial";

    const historyEvent = makeEvent(1, {
      kind: "message_posted",
      actorAgentId: "agent-history",
    });

    const ctrl = new SwarmActivityController({
      rootCommanderId: "cmd-1",
      workspaceId: "ws-1",
      coalesceDelayMs: 100,
      catchupRetryDelaysMs: [250],
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          timers.set(id, { fn, ms });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
          timers.delete(handle as unknown as number);
        },
      },
      transport: {
        subscribeUpdates: (_input, onEvent) => {
          onEventCb = onEvent;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        getBoardDetail: async () => {
          if (phase === "full_reload_timeout") {
            return {
              ok: true,
              found: true,
              board: {
                ...makeBoard({
                  runId: "run-1",
                  generation: 1,
                  revision: 9,
                  eventSeq: 9,
                }),
                agentTitles: [],
                agentTitlesAuthoritative: false,
              } as WorkspaceSwarmBoardSummary,
            };
          }
          if (phase === "full_reload_authoritative") {
            return {
              ok: true,
              found: true,
              board: {
                ...makeBoard({
                  runId: "run-1",
                  generation: 1,
                  revision: 10,
                  eventSeq: 10,
                }),
                agentTitles: [
                  { agentId: "agent-a", title: "[backend] Task A (v10)" },
                ],
                agentTitlesAuthoritative: true,
              } as WorkspaceSwarmBoardSummary,
            };
          }
          if (phase === "full_reload_new_run") {
            return {
              ok: true,
              found: true,
              board: {
                ...makeBoard({
                  runId: "run-2",
                  generation: 2,
                  revision: 1,
                  eventSeq: 1,
                }),
                agentTitles: [
                  { agentId: "agent-new", title: "[qa] Run 2 Agent" },
                ],
                agentTitlesAuthoritative: true,
              } as WorkspaceSwarmBoardSummary,
            };
          }
          return {
            ok: true,
            found: true,
            board: {
              ...makeBoard({
                runId: "run-1",
                generation: 1,
                revision: 6,
                eventSeq: 6,
              }),
              agentTitles: [
                { agentId: "agent-a", title: "[backend] Task A (v6)" },
                { agentId: "agent-b", title: "[frontend] Task B (v6)" },
                { agentId: "agent-history", title: "[reviewer] Old Page Actor" },
                { agentId: "agent-unused", title: "[qa] Stale Unreferenced" },
              ],
              agentTitlesAuthoritative: true,
            } as WorkspaceSwarmBoardSummary,
          };
        },
        getEvents: async () => ({
          ok: true,
          runId: phase === "full_reload_new_run" ? "run-2" : "run-1",
          generation: phase === "full_reload_new_run" ? 2 : 1,
          revision: phase === "full_reload_new_run" ? 1 : 6,
          eventSeq: phase === "full_reload_new_run" ? 1 : 6,
          evictedThroughSeq: 0,
          events: phase === "full_reload_new_run" ? [] : [historyEvent],
          hasMore: false,
          nextBeforeSeq: null,
          nextAfterSeq: phase === "full_reload_new_run" ? 1 : 6,
          needsResync: false,
        }),
        getChanges: async () => {
          if (phase === "stale_delta") {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 5, // older than current board revision 6!
              eventSeq: 7,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 7,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: ["tasks"],
              agentTitles: [
                { agentId: "agent-a", title: "[backend] STALE v5 TITLE" },
                { agentId: "agent-ghost", title: "Ghost v5" },
              ],
            } as SwarmChangesOutput;
          }
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 7,
            eventSeq: 8,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 8,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: ["tasks"],
            agentTitlesAuthoritative: false,
            agentTitles: [
              { agentId: "agent-a", title: "[backend] Task A (v7)" },
            ],
            removedAgentTitleIds: ["agent-b"],
          } as SwarmChangesOutput;
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-a"), "[backend] Task A (v6)");
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-b"), "[frontend] Task B (v6)");
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-history"), "[reviewer] Old Page Actor");
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-unused"), "[qa] Stale Unreferenced");

    // P2-5: Out-of-order stale revision 5 delta MUST NOT overwrite revision 6 titles
    phase = "stale_delta";
    emitEvent({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 6,
      eventSeq: 7,
      evictedThroughSeq: 0,
      status: "active",
      reason: "board",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 4,
      totalReserved: 0,
      updatedAtMs: 1_005,
      requiresFullRefresh: false,
    });
    fireFirstTimer();
    await flushMicrotasks();

    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("agent-a"),
      "[backend] Task A (v6)",
      "stale revision delta must not overwrite newer agentTitlesById",
    );
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-ghost"), false);

    // P2-7a: Incremental delta merges agent-a & deletes removedAgentTitleIds (agent-b),
    // NEVER wiping retained older-page event actor title (agent-history)
    phase = "incremental_delta";
    emitEvent({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 7,
      eventSeq: 8,
      evictedThroughSeq: 0,
      status: "active",
      reason: "board",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 4,
      totalReserved: 0,
      updatedAtMs: 1_006,
      requiresFullRefresh: false,
    });
    fireFirstTimer();
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-a"), "[backend] Task A (v7)");
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-b"), false);
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("agent-history"),
      "[reviewer] Old Page Actor",
      "incremental delta must not wipe titles of retained history events",
    );

    // P2-7b: Same-run full reload with agentTitlesAuthoritative: false (timeout) MUST NOT wipe cached titles
    phase = "full_reload_timeout";
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().board?.revision, 9);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-a"), "[backend] Task A (v7)");
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-history"), "[reviewer] Old Page Actor");
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-unused"), "[qa] Stale Unreferenced");

    // P2-7c: Same-run full reload with agentTitlesAuthoritative: true prunes unreferenced agent-unused
    // while keeping agent-history (referenced by retained older events) and updating agent-a
    phase = "full_reload_authoritative";
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().board?.revision, 10);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-a"), "[backend] Task A (v10)");
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("agent-history"),
      "[reviewer] Old Page Actor",
      "authoritative same-run reload must keep titles still referenced by retained events",
    );
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.has("agent-unused"),
      false,
      "authoritative same-run reload must prune unreferenced stale titles",
    );

    // P2-7d: Switching to a different Run resets entire title map cleanly
    phase = "full_reload_new_run";
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().board?.runId, "run-2");
    assert.equal(ctrl.getSnapshot().agentTitlesById.size, 1);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-new"), "[qa] Run 2 Agent");
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-a"), false);
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-history"), false);
    ctrl.dispose();
  });
});

function makeDashboardProjection(
  overrides: Partial<SwarmDashboardProjectionV1> = {},
): SwarmDashboardProjectionV1 {
  const members = overrides.members ?? [
    {
      agentId: "cmd-1",
      roleId: null,
      roleKind: "commander",
      parentAgentId: null,
      taskId: null,
      status: "running",
      pendingWakeup: false,
      agentWorkspaceId: "ws-1",
      navigable: true,
    },
    {
      agentId: "agent-fe-1",
      roleId: "frontend",
      roleKind: "worker",
      parentAgentId: "cmd-1",
      taskId: "t-1",
      status: "running",
      pendingWakeup: false,
      agentWorkspaceId: "ws-1",
      navigable: true,
    },
  ];
  const otherAgents = overrides.otherAgents ?? [];
  return {
    version: 1,
    rootCommanderId: "cmd-1",
    runId: "run-1",
    generation: 1,
    revision: 5,
    members,
    otherAgents,
    messageRoutes: [],
    graph: {
      edges: [],
      rootAnnouncementCount: 0,
      retainedMessageCount: 0,
      evictedThroughRevision: 0,
      edgesTruncated: false,
    },
    membersTotal: members.length,
    otherAgentsTotal: otherAgents.length,
    truncated: false,
    directoryComplete: true,
    ...overrides,
  };
}

function makeManualTimers() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const clearedIds: number[] = [];
  return {
    timers,
    clearedIds,
    api: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
        const id = handle as unknown as number;
        timers.delete(id);
        clearedIds.push(id);
      },
    },
    fireNext: () => {
      const entry = timers.entries().next().value as
        | [number, { fn: () => void; ms: number }]
        | undefined;
      assert.ok(entry, "expected a scheduled timer");
      timers.delete(entry[0]);
      entry[1].fn();
      return entry[1].ms;
    },
    fireAll: () => {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, entry] of entries) {
        entry.fn();
      }
    },
  };
}

describe("SwarmActivityController (v0.20.0 Wave 2A: v1 projection, directory updates & atomic sync)", () => {
  it("negotiates dashboardVersion: 1 strictly; legacy servers never receive dashboardVersion input or directory subscription", async () => {
    const legacyDetailInputs: SwarmBoardDetailInput[] = [];
    const legacyChangeInputs: SwarmChangesInput[] = [];
    let legacyDirSubCalls = 0;

    const legacyTransport: SwarmActivityTransport = {
      async getBoardDetail(input) {
        legacyDetailInputs.push(input);
        return {
          ok: true,
          found: true,
          board: makeBoard({ revision: 5, eventSeq: 5 }),
        };
      },
      async getEvents() {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 5,
          eventSeq: 5,
          evictedThroughSeq: 0,
          events: [makeEvent(5)],
          nextAfterSeq: 5,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges(input) {
        legacyChangeInputs.push(input);
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 6,
          eventSeq: 6,
          evictedThroughSeq: 0,
          events: [makeEvent(6)],
          nextAfterSeq: 6,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: ["tasks"],
        };
      },
      subscribeUpdates() {
        return () => {};
      },
      subscribeDirectoryUpdates() {
        legacyDirSubCalls += 1;
        return () => {};
      },
    };

    const legacyCtrl = new SwarmActivityController({
      hostId: "host-a",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: legacyTransport,
    });
    legacyCtrl.setVisible(true);
    await flushMicrotasks();
    await legacyCtrl.syncIncremental();
    await flushMicrotasks();

    assert.equal(legacyDetailInputs.length, 1);
    assert.equal(Object.hasOwn(legacyDetailInputs[0]!, "dashboardVersion"), false);
    assert.equal(legacyChangeInputs.length, 1);
    assert.equal(Object.hasOwn(legacyChangeInputs[0]!, "dashboardVersion"), false);
    assert.equal(legacyDirSubCalls, 0);
    assert.equal(legacyCtrl.getSnapshot().dashboardVersion, null);
    assert.equal(legacyCtrl.getSnapshot().dashboard, null);
    legacyCtrl.dispose();

    // Now test dashboardVersion === 1 negotiated client
    const v1DetailInputs: SwarmBoardDetailInput[] = [];
    const v1ChangeInputs: SwarmChangesInput[] = [];
    const v1DirSubInputs: SwarmDirectoryUpdatesInput[] = [];
    const initialProj = makeDashboardProjection({ revision: 5 });
    const updatedProj = makeDashboardProjection({ revision: 6 });

    const v1Transport: SwarmActivityTransport = {
      async getBoardDetail(input) {
        v1DetailInputs.push(input);
        return {
          ok: true,
          found: true,
          board: makeBoard({ revision: 5, eventSeq: 5 }),
          dashboard: initialProj,
        };
      },
      async getEvents() {
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 5,
          eventSeq: 5,
          evictedThroughSeq: 0,
          events: [makeEvent(5)],
          nextAfterSeq: 5,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges(input) {
        v1ChangeInputs.push(input);
        return {
          ok: true,
          runId: "run-1",
          generation: 1,
          revision: 6,
          eventSeq: 6,
          evictedThroughSeq: 0,
          events: [makeEvent(6)],
          nextAfterSeq: 6,
          hasMore: false,
          needsResync: false,
          tasks: [],
          changedSections: ["tasks"],
          dashboard: updatedProj,
        };
      },
      subscribeUpdates() {
        return () => {};
      },
      subscribeDirectoryUpdates(input) {
        v1DirSubInputs.push(input);
        return () => {};
      },
    };

    const v1Ctrl = new SwarmActivityController({
      hostId: "host-a",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      transport: v1Transport,
    });
    v1Ctrl.setVisible(true);
    await flushMicrotasks();

    assert.equal(v1DetailInputs.length, 1);
    assert.equal(v1DetailInputs[0]?.dashboardVersion, 1);
    assert.deepEqual(v1DirSubInputs, [
      { workspaceId: "ws-1", rootCommanderId: "cmd-1" },
    ]);
    assert.equal(v1Ctrl.getSnapshot().dashboardVersion, 1);
    assert.deepEqual(v1Ctrl.getSnapshot().dashboard, initialProj);

    await v1Ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(v1ChangeInputs.length, 1);
    assert.equal(v1ChangeInputs[0]?.dashboardVersion, 1);
    assert.deepEqual(v1Ctrl.getSnapshot().dashboard, updatedProj);
    v1Ctrl.dispose();

    // Verify createClientSwarmActivityTransport wires subscribeDirectoryUpdates to the frozen subscription
    const subscribedNames: string[] = [];
    let released = false;
    const wiredTransport = createClientSwarmActivityTransport({
      rpc: (async () => ({})) as unknown as Parameters<
        typeof createClientSwarmActivityTransport
      >[0]["rpc"],
      subscribe: ((def: { name: string }) => {
        subscribedNames.push(def.name);
        return Object.assign(
          () => {
            released = true;
          },
          { ready: Promise.resolve() },
        );
      }) as unknown as Parameters<
        typeof createClientSwarmActivityTransport
      >[0]["subscribe"],
    });
    assert.equal(typeof wiredTransport.subscribeDirectoryUpdates, "function");
    const dirHandle = wiredTransport.subscribeDirectoryUpdates!(
      { workspaceId: "ws-1", rootCommanderId: "cmd-1" },
      () => {},
    );
    assert.deepEqual(subscribedNames, [swarmDirectoryUpdatesSubscription.name]);
    dirHandle();
    assert.equal(released, true);
  });

  it("handles authoritative empty run without treating it as a load error, distinguishes read errors, and refreshes on directory dirty via getBoardDetail", async () => {
    const manual = makeManualTimers();
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let detailCalls = 0;
    let changeCalls = 0;
    let phase: "empty_v1" | "empty_dirty" | "read_error" | "empty_timeout" =
      "empty_v1";

    const emptyCap = {
      totalCap: 6,
      totalRunning: 1,
      totalStandby: 1,
      totalReserved: 0,
      totalPendingWakeup: 0,
      totalAvailableSlots: 5,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    };

    const emptyProj1 = makeDashboardProjection({
      runId: null,
      generation: 0,
      revision: 0,
      members: [
        {
          agentId: "cmd-1",
          roleId: null,
          roleKind: "commander",
          parentAgentId: null,
          taskId: null,
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
      otherAgents: [
        {
          agentId: "other-be-1",
          roleId: "backend",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
    });

    const emptyProj2 = makeDashboardProjection({
      runId: null,
      generation: 0,
      revision: 0,
      members: emptyProj1.members,
      otherAgents: [
        {
          agentId: "other-be-1",
          roleId: "backend",
          status: "idle",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
        {
          agentId: "other-qa-2",
          roleId: "qa",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-2",
          navigable: true,
        },
      ],
    });

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      transport: {
        async getBoardDetail(input) {
          detailCalls += 1;
          assert.equal(input.dashboardVersion, 1);
          if (phase === "read_error") {
            return {
              ok: false,
              found: false,
              board: null,
              error: "backend offline",
            };
          }
          if (phase === "empty_timeout") {
            return {
              ok: true,
              found: false,
              board: null,
              dashboard: emptyProj2,
              authoritativeCapacity: emptyCap,
              agentTitles: [],
              agentTitlesAuthoritative: false,
            };
          }
          if (phase === "empty_dirty") {
            return {
              ok: true,
              found: false,
              board: null,
              dashboard: emptyProj2,
              authoritativeCapacity: emptyCap,
              agentTitles: [
                { agentId: "other-be-1", title: "[backend] Renamed Idle" },
                { agentId: "other-qa-2", title: "[qa] New Helper" },
              ],
              agentTitlesAuthoritative: true,
            };
          }
          return {
            ok: true,
            found: false,
            board: null,
            dashboard: emptyProj1,
            authoritativeCapacity: emptyCap,
            agentTitles: [
              { agentId: "other-be-1", title: "[backend] Pre-existing Helper" },
            ],
            agentTitlesAuthoritative: true,
          };
        },
        async getEvents() {
          throw new Error("getEvents must not run on empty run");
        },
        async getChanges() {
          changeCalls += 1;
          throw new Error("getChanges must not run on empty run");
        },
        subscribeUpdates() {
          return () => {};
        },
        subscribeDirectoryUpdates(_input, onEvent) {
          onDirEvent = onEvent;
          return () => {};
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();

    const snap1 = ctrl.getSnapshot();
    assert.equal(snap1.board, null);
    assert.equal(snap1.emptyRun, true);
    assert.equal(snap1.error, null);
    assert.equal(snap1.directoryRevoked, false);
    assert.deepEqual(snap1.dashboard, emptyProj1);
    assert.deepEqual(snap1.authoritativeCapacity, emptyCap);
    assert.equal(
      snap1.agentTitlesById.get("other-be-1"),
      "[backend] Pre-existing Helper",
    );

    // Directory dirty on empty run refreshes via getBoardDetail (not getChanges)
    phase = "empty_dirty";
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 1,
      changedAt: 1_700_000_001_000,
      reason: "dirty",
    });
    assert.equal(manual.fireNext(), 350);
    await flushMicrotasks();

    assert.equal(detailCalls, 2);
    assert.equal(changeCalls, 0);
    const snap2 = ctrl.getSnapshot();
    assert.equal(snap2.emptyRun, true);
    assert.equal(snap2.error, null);
    assert.equal(snap2.dashboard?.otherAgents.length, 2);
    assert.equal(snap2.agentTitlesById.get("other-be-1"), "[backend] Renamed Idle");
    assert.equal(snap2.agentTitlesById.get("other-qa-2"), "[qa] New Helper");

    // Non-authoritative title timeout on same empty run preserves existing titles
    phase = "empty_timeout";
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 2,
      changedAt: 1_700_000_002_000,
      reason: "dirty",
    });
    manual.fireNext();
    await flushMicrotasks();
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("other-be-1"),
      "[backend] Renamed Idle",
    );
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("other-qa-2"),
      "[qa] New Helper",
    );

    // Read error (ok: false) sets error and preserves last committed empty-run dashboard
    phase = "read_error";
    await ctrl.refreshFull();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().error, "backend offline");
    assert.deepEqual(ctrl.getSnapshot().dashboard, emptyProj2);
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("other-be-1"),
      "[backend] Renamed Idle",
    );

    ctrl.dispose();
  });

  it("refreshes members & renames on same revision/eventSeq directory dirty, shares 350ms coalescer, replaces dashboard atomically without accumulating Graph counts, and preserves dashboard when omitted", async () => {
    const manual = makeManualTimers();
    let onUpdateEvent: ((ev: SwarmUpdatesEvent) => void) | null = null;
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let changeCalls = 0;
    let phase:
      | "same_cursor_dirty"
      | "multipage_replace"
      | "omitted_dashboard"
      | "explicit_empty" = "same_cursor_dirty";

    const projInitial = makeDashboardProjection({
      revision: 5,
      otherAgents: [
        {
          agentId: "other-1",
          roleId: "backend",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
      graph: {
        edges: [
          { fromAgentId: "cmd-1", toAgentId: "agent-fe-1", count: 2, lastRevision: 4 },
        ],
        rootAnnouncementCount: 1,
        retainedMessageCount: 3,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    });

    const projSameCursorRefreshed = makeDashboardProjection({
      revision: 5,
      members: [
        projInitial.members[0]!,
        { ...projInitial.members[1]!, status: "idle" },
      ],
      otherAgents: [
        {
          agentId: "other-1",
          roleId: "backend",
          status: "idle",
          pendingWakeup: true,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
      graph: projInitial.graph,
    });

    const projPage1 = makeDashboardProjection({
      revision: 7,
      graph: {
        edges: [
          { fromAgentId: "cmd-1", toAgentId: "agent-fe-1", count: 3, lastRevision: 6 },
        ],
        rootAnnouncementCount: 1,
        retainedMessageCount: 4,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    });
    const projPage2 = makeDashboardProjection({
      revision: 7,
      graph: {
        edges: [
          { fromAgentId: "cmd-1", toAgentId: "agent-fe-1", count: 4, lastRevision: 7 },
        ],
        rootAnnouncementCount: 2,
        retainedMessageCount: 6,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    });
    const projExplicitEmpty = makeDashboardProjection({
      revision: 8,
      otherAgents: [],
      messageRoutes: [],
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    });

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          return {
            ok: true,
            found: true,
            board: {
              ...makeBoard({ revision: 5, eventSeq: 5 }),
              agentTitles: [{ agentId: "other-1", title: "Old Helper Name" }],
            } as WorkspaceSwarmBoardSummary,
            dashboard: projInitial,
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            nextAfterSeq: 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges(input) {
          changeCalls += 1;
          assert.equal(input.dashboardVersion, 1);
          if (phase === "same_cursor_dirty") {
            assert.equal(input.afterSeq, 5);
            return {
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
              changedSections: [],
              dashboard: projSameCursorRefreshed,
              agentTitles: [{ agentId: "other-1", title: "Renamed Helper Name" }],
            };
          }
          if (phase === "multipage_replace") {
            if (input.afterSeq === 5) {
              return {
                ok: true,
                runId: "run-1",
                generation: 1,
                revision: 7,
                eventSeq: 7,
                evictedThroughSeq: 0,
                events: [makeEvent(6)],
                nextAfterSeq: 6,
                hasMore: true,
                needsResync: false,
                tasks: [],
                changedSections: ["messages"],
                dashboard: projPage1,
              };
            }
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 7,
              eventSeq: 7,
              evictedThroughSeq: 0,
              events: [makeEvent(7)],
              nextAfterSeq: 7,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: ["messages"],
              dashboard: projPage2,
            };
          }
          if (phase === "omitted_dashboard") {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 8,
              eventSeq: 8,
              evictedThroughSeq: 0,
              events: [makeEvent(8)],
              nextAfterSeq: 8,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: ["tasks"],
              // dashboard deliberately undefined -> retain committed version
            };
          }
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 8,
            eventSeq: 8,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 8,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
            dashboard: projExplicitEmpty,
          };
        },
        subscribeUpdates(_input, onEvent) {
          onUpdateEvent = onEvent;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates(_input, onEvent) {
          onDirEvent = onEvent;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();

    // Burst of swarm_updates + directory dirty within 350ms shares ONE coalesce timer & ONE getChanges call
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 1,
      changedAt: 1_700_000_001_000,
      reason: "dirty",
    });
    onUpdateEvent!({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: 5,
      evictedThroughSeq: 0,
      status: "active",
      reason: "capacity",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 4,
      totalReserved: 0,
      updatedAtMs: 1_700_000_001_010,
    });
    assert.equal(manual.timers.size, 1, "must share single 350ms coalesce timer");
    assert.equal(manual.fireNext(), 350);
    await flushMicrotasks();

    assert.equal(changeCalls, 1);
    assert.equal(ctrl.getSnapshot().dashboard?.members[1]?.status, "idle");
    assert.equal(ctrl.getSnapshot().dashboard?.otherAgents[0]?.pendingWakeup, true);
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("other-1"),
      "Renamed Helper Name",
    );

    // Multi-page changes: page 1 -> page 2 replaces graph completely (count === 4, NOT 3+4=7!)
    phase = "multipage_replace";
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 2,
      changedAt: 1_700_000_002_000,
      reason: "dirty",
    });
    manual.fireNext();
    await flushMicrotasks(24);
    assert.equal(ctrl.getSnapshot().consumedSeq, 7);
    assert.equal(ctrl.getSnapshot().dashboard?.graph.edges[0]?.count, 4);
    assert.equal(ctrl.getSnapshot().dashboard?.graph.rootAnnouncementCount, 2);

    // Omitted dashboard (undefined) retains last committed dashboard in same scope
    phase = "omitted_dashboard";
    await ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().board?.revision, 8);
    assert.equal(ctrl.getSnapshot().dashboard?.graph.edges[0]?.count, 4);

    // Explicit empty arrays replace & clear collections
    phase = "explicit_empty";
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 3,
      changedAt: 1_700_000_003_000,
      reason: "dirty",
    });
    manual.fireNext();
    await flushMicrotasks();
    assert.deepEqual(ctrl.getSnapshot().dashboard?.otherAgents, []);
    assert.deepEqual(ctrl.getSnapshot().dashboard?.graph.edges, []);
    assert.deepEqual(ctrl.getSnapshot().dashboard?.messageRoutes, []);

    ctrl.dispose();
  });

  it("records in-flight directory invalidation and runs exactly one follow-up pull after the active request completes", async () => {
    const manual = makeManualTimers();
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let resolveFirstChange: ((out: SwarmChangesOutput) => void) | null = null;
    let changeCallCount = 0;

    const projV1 = makeDashboardProjection({ revision: 5 });
    const projV2 = makeDashboardProjection({
      revision: 5,
      otherAgents: [
        {
          agentId: "other-in-flight",
          roleId: "backend",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
    });
    const projV3 = makeDashboardProjection({
      revision: 5,
      otherAgents: [
        {
          agentId: "other-in-flight",
          roleId: "backend",
          status: "idle",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
    });

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: 5, eventSeq: 5 }),
            dashboard: projV1,
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            nextAfterSeq: 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          changeCallCount += 1;
          if (changeCallCount === 1) {
            return new Promise<SwarmChangesOutput>((resolve) => {
              resolveFirstChange = resolve;
            });
          }
          return {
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
            changedSections: [],
            dashboard: projV3,
            agentTitles: [{ agentId: "other-in-flight", title: "Final Followup Name" }],
          };
        },
        subscribeUpdates() {
          return () => {};
        },
        subscribeDirectoryUpdates(_input, onEvent) {
          onDirEvent = onEvent;
          return () => {};
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();

    // Trigger first directory dirty and start in-flight getChanges #1
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 1,
      changedAt: 1_700_000_001_000,
      reason: "dirty",
    });
    manual.fireNext();
    await flushMicrotasks();
    assert.equal(changeCallCount, 1);

    // While getChanges #1 is still in flight, two higher directory revisions arrive!
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 2,
      changedAt: 1_700_000_002_000,
      reason: "dirty",
    });
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 3,
      changedAt: 1_700_000_003_000,
      reason: "dirty",
    });
    assert.equal(changeCallCount, 1, "must not launch overlapping request while in flight");

    // Complete getChanges #1 -> must immediately chain exactly ONE follow-up getChanges #2
    resolveFirstChange!({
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
      changedSections: [],
      dashboard: projV2,
      agentTitles: [{ agentId: "other-in-flight", title: "Intermediate Name" }],
    });
    await flushMicrotasks(24);

    assert.equal(changeCallCount, 2, "must trigger exactly one follow-up pull");
    assert.equal(ctrl.getSnapshot().dashboard?.otherAgents[0]?.status, "idle");
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("other-in-flight"),
      "Final Followup Name",
    );
    ctrl.dispose();
  });

  it("handles directory reason='sync' reconnect catch-up (transparent & after onClosed) and skips duplicate pull on synchronous initial attach", async () => {
    const manual = makeManualTimers();
    const dirSubs: Array<{
      onEvent: (ev: SwarmDirectoryUpdatesEvent) => void;
      onClosed?: (closed: { error?: Error }) => void;
      released: boolean;
    }> = [];
    let detailCalls = 0;
    let changeCalls = 0;
    let latestHelperTitle = "Initial Helper";

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      reconnectDelaysMs: [1_000, 2_000],
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          detailCalls += 1;
          return {
            ok: true,
            found: true,
            board: {
              ...makeBoard({ revision: 5, eventSeq: 5 }),
              agentTitles: [{ agentId: "other-1", title: latestHelperTitle }],
            } as WorkspaceSwarmBoardSummary,
            dashboard: makeDashboardProjection({ revision: 5 }),
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            nextAfterSeq: 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          changeCalls += 1;
          return {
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
            changedSections: [],
            dashboard: makeDashboardProjection({ revision: 5 }),
            agentTitles: [{ agentId: "other-1", title: latestHelperTitle }],
          };
        },
        subscribeUpdates() {
          return () => {};
        },
        subscribeDirectoryUpdates(_input, onEvent, options) {
          const entry = { onEvent, onClosed: options?.onClosed, released: false };
          dirSubs.push(entry);
          // Emit synchronous initial sync handshake on first attach only
          if (dirSubs.length === 1) {
            onEvent({
              workspaceId: "ws-1",
              rootCommanderId: "cmd-1",
              revision: 4,
              changedAt: 1_700_000_000_000,
              reason: "sync",
            });
          }
          return () => {
            entry.released = true;
          };
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(detailCalls, 1, "synchronous initial sync must not duplicate initial loadFull");
    assert.equal(changeCalls, 0);

    // 1. Transparent reconnect pushes reason="sync" (even with reset revision=0) -> immediate pull!
    latestHelperTitle = "Renamed During Transparent Reconnect";
    dirSubs[0]!.onEvent({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 0,
      changedAt: 1_700_000_005_000,
      reason: "sync",
    });
    await flushMicrotasks();
    assert.equal(changeCalls, 1);
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("other-1"),
      "Renamed During Transparent Reconnect",
    );

    // 2. Directory subscription drops via onClosed -> bounded backoff reconnect -> sync triggers pull!
    dirSubs[0]!.onClosed?.({ error: new Error("socket dropped") });
    assert.equal(manual.timers.size, 1);
    assert.equal(manual.fireNext(), 1_000);
    assert.equal(dirSubs.length, 2);

    latestHelperTitle = "Renamed After Reconnect";
    dirSubs[1]!.onEvent({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 1,
      changedAt: 1_700_000_006_000,
      reason: "sync",
    });
    await flushMicrotasks();
    assert.equal(changeCalls, 2);
    assert.equal(
      ctrl.getSnapshot().agentTitlesById.get("other-1"),
      "Renamed After Reconnect",
    );

    ctrl.dispose();
    assert.equal(dirSubs[1]!.released, true);
  });

  it("clears sensitive members, off-board agents, titles, routes, focus & blocks late in-flight RPC resurrection on directory reason='revoked'", async () => {
    const manual = makeManualTimers();
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let resolveInFlightChange: ((out: SwarmChangesOutput) => void) | null = null;
    let changeCalls = 0;

    const activeProj = makeDashboardProjection({
      revision: 5,
      otherAgents: [
        {
          agentId: "secret-helper",
          roleId: "backend",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
      messageRoutes: [
        {
          messageId: "message-4",
          revision: 4,
          toAgentIds: ["agent-fe-1"],
          audience: "direct",
          recipientCount: 1,
          recipientsTruncated: false,
        },
      ],
    });

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          return {
            ok: true,
            found: true,
            board: {
              ...makeBoard({ revision: 5, eventSeq: 5 }),
              agentTitles: [
                { agentId: "agent-fe-1", title: "Sensitive FE Session" },
                { agentId: "secret-helper", title: "Sensitive Off-board Helper" },
              ],
            } as WorkspaceSwarmBoardSummary,
            dashboard: activeProj,
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            nextAfterSeq: 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          changeCalls += 1;
          return new Promise<SwarmChangesOutput>((resolve) => {
            resolveInFlightChange = resolve;
          });
        },
        subscribeUpdates() {
          return () => {};
        },
        subscribeDirectoryUpdates(_input, onEvent) {
          onDirEvent = onEvent;
          return () => {};
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    ctrl.setFocusedMemberId("agent-fe-1");
    ctrl.setFilter({ taskId: "t-1" });
    assert.equal(ctrl.getSnapshot().dashboard?.otherAgents.length, 1);
    assert.equal(ctrl.getSnapshot().agentTitlesById.size, 2);

    // Kick off an in-flight getChanges before revocation arrives
    const inFlightSync = ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(changeCalls, 1);

    // Scope revoked!
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 9,
      changedAt: 1_700_000_009_000,
      reason: "revoked",
    });

    const revokedSnap = ctrl.getSnapshot();
    assert.equal(revokedSnap.directoryRevoked, true);
    assert.equal(revokedSnap.emptyRun, false);
    assert.equal(revokedSnap.board, null);
    assert.equal(revokedSnap.dashboard, null);
    assert.equal(revokedSnap.authoritativeCapacity, null);
    assert.equal(revokedSnap.agentTitlesById.size, 0);
    assert.deepEqual(revokedSnap.events, []);
    assert.equal(revokedSnap.focusedMemberId, null);
    assert.deepEqual(revokedSnap.filter, { taskId: null, kind: null });
    assert.equal(
      revokedSnap.scopeKey,
      buildSwarmActivityScopeKey({
        hostId: "host-1",
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        runId: null,
        generation: 0,
      }),
    );

    // Late in-flight getChanges resolves AFTER revocation -> MUST be dropped!
    resolveInFlightChange!({
      ok: true,
      runId: "run-1",
      generation: 1,
      revision: 6,
      eventSeq: 6,
      evictedThroughSeq: 0,
      events: [makeEvent(6)],
      nextAfterSeq: 6,
      hasMore: false,
      needsResync: false,
      tasks: [],
      changedSections: ["tasks"],
      dashboard: makeDashboardProjection({ revision: 6 }),
      agentTitles: [{ agentId: "secret-helper", title: "Resurrected Secret" }],
    });
    await inFlightSync;
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().directoryRevoked, true);
    assert.equal(ctrl.getSnapshot().board, null);
    assert.equal(ctrl.getSnapshot().dashboard, null);
    assert.equal(ctrl.getSnapshot().agentTitlesById.size, 0);

    // Stale dirty with revision <= 9 is also dropped
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 8,
      changedAt: 1_700_000_008_000,
      reason: "dirty",
    });
    assert.equal(manual.timers.size, 0);
    ctrl.dispose();
  });

  it("drops out-of-order/wrong-scope directory events, stale/mismatched dashboards, enforces title tombstones without board.agentTitles resurrection, and preserves dashboard-referenced titles on authoritative reload", async () => {
    const manual = makeManualTimers();
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let changeCalls = 0;
    let phase:
      | "initial"
      | "stale_delta"
      | "wrong_scope_dashboard"
      | "tombstone_delta"
      | "post_tombstone_delta"
      | "authoritative_reload" = "initial";

    const projInitial = makeDashboardProjection({
      revision: 5,
      otherAgents: [
        {
          agentId: "other-kept",
          roleId: "backend",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
          navigable: true,
        },
      ],
      messageRoutes: [
        {
          messageId: "message-3",
          revision: 3,
          toAgentIds: ["route-recipient"],
          audience: "direct",
          recipientCount: 1,
          recipientsTruncated: false,
        },
      ],
      graph: {
        edges: [
          { fromAgentId: "graph-actor", toAgentId: "agent-fe-1", count: 1, lastRevision: 4 },
        ],
        rootAnnouncementCount: 0,
        retainedMessageCount: 1,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    });

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          if (phase === "authoritative_reload") {
            return {
              ok: true,
              found: true,
              board: {
                ...makeBoard({ revision: 7, eventSeq: 7 }),
                agentTitles: [
                  { agentId: "agent-fe-1", title: "FE Kept" },
                  // Even if board.agentTitles has stale tombstoned entry, top-level tombstone must win!
                  { agentId: "agent-cleared", title: "Should Never Resurrect" },
                ],
                agentTitlesAuthoritative: true,
              } as WorkspaceSwarmBoardSummary,
              removedAgentTitleIds: ["agent-cleared"],
              dashboard: { ...projInitial, revision: 7 },
            };
          }
          return {
            ok: true,
            found: true,
            board: {
              ...makeBoard({ revision: 5, eventSeq: 5 }),
              agentTitles: [
                { agentId: "agent-fe-1", title: "FE Initial" },
                { agentId: "agent-cleared", title: "Cleared Target" },
                { agentId: "other-kept", title: "Off-board Kept" },
                { agentId: "route-recipient", title: "Route Recipient Kept" },
                { agentId: "graph-actor", title: "Graph Actor Kept" },
                { agentId: "truly-unused", title: "Unreferenced Stale" },
              ],
              agentTitlesAuthoritative: true,
            } as WorkspaceSwarmBoardSummary,
            dashboard: projInitial,
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: phase === "authoritative_reload" ? 7 : 5,
            eventSeq: phase === "authoritative_reload" ? 7 : 5,
            evictedThroughSeq: 0,
            events: [makeEvent(phase === "authoritative_reload" ? 7 : 5)],
            nextAfterSeq: phase === "authoritative_reload" ? 7 : 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          changeCalls += 1;
          if (phase === "stale_delta") {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 4, // stale!
              eventSeq: 4,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 5,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: [],
              dashboard: makeDashboardProjection({ revision: 4, otherAgents: [] }),
              agentTitles: [{ agentId: "agent-fe-1", title: "STALE V4" }],
            };
          }
          if (phase === "wrong_scope_dashboard") {
            return {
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
              changedSections: [],
              dashboard: makeDashboardProjection({
                rootCommanderId: "cmd-OTHER",
                revision: 5,
                otherAgents: [],
              }),
            };
          }
          if (phase === "tombstone_delta") {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 6,
              eventSeq: 6,
              evictedThroughSeq: 0,
              events: [makeEvent(6)],
              nextAfterSeq: 6,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: ["tasks"],
              // Same payload carries stale incoming entry alongside tombstone: tombstone MUST win!
              agentTitles: [{ agentId: "agent-cleared", title: "Stale Same-Payload Copy" }],
              removedAgentTitleIds: ["agent-cleared"],
            };
          }
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 7,
            eventSeq: 7,
            evictedThroughSeq: 0,
            events: [makeEvent(7)],
            nextAfterSeq: 7,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: ["tasks"],
          };
        },
        subscribeUpdates() {
          return () => {};
        },
        subscribeDirectoryUpdates(_input, onEvent) {
          onDirEvent = onEvent;
          return () => {};
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();

    // 1. Out-of-scope directory events are ignored
    onDirEvent!({
      workspaceId: "ws-other",
      rootCommanderId: "cmd-1",
      revision: 10,
      changedAt: 1_700_000_001_000,
      reason: "dirty",
    });
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-other",
      revision: 10,
      changedAt: 1_700_000_001_000,
      reason: "dirty",
    });
    assert.equal(manual.timers.size, 0);

    // 2. Monotonic dirty revision drops lower/duplicate revisions
    phase = "stale_delta";
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 5,
      changedAt: 1_700_000_002_000,
      reason: "dirty",
    });
    manual.fireNext();
    await flushMicrotasks();
    assert.equal(changeCalls, 1);
    // Stale rev 4 delta must NOT overwrite dashboard or title
    assert.equal(ctrl.getSnapshot().dashboard?.otherAgents.length, 1);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-fe-1"), "FE Initial");

    // Duplicate rev 5 and lower rev 3 dirty packets are ignored
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 5,
      changedAt: 1_700_000_003_000,
      reason: "dirty",
    });
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 3,
      changedAt: 1_700_000_004_000,
      reason: "dirty",
    });
    assert.equal(manual.timers.size, 0);

    // 3. Mismatched rootCommanderId inside delta.dashboard is ignored
    phase = "wrong_scope_dashboard";
    await ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().dashboard?.rootCommanderId, "cmd-1");
    assert.equal(ctrl.getSnapshot().dashboard?.otherAgents.length, 1);

    // 4. Tombstone removes agent-cleared from BOTH agentTitlesById AND board.agentTitles
    phase = "tombstone_delta";
    await ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-cleared"), false);
    const boardTitlesAfterTombstone = ctrl.getSnapshot().board?.agentTitles ?? [];
    assert.equal(
      boardTitlesAfterTombstone.some((entry) => entry.agentId === "agent-cleared"),
      false,
      "board.agentTitles must strip tombstoned IDs so stale copies cannot resurrect them",
    );

    // 5. Subsequent delta without titles keeps agent-cleared absent
    phase = "post_tombstone_delta";
    await ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("agent-cleared"), false);

    // 6. Authoritative full reload keeps dashboard-referenced titles (otherAgents, messageRoutes, graph)
    //    prunes truly-unused, and honors top-level removedAgentTitleIds over stale board.agentTitles
    phase = "authoritative_reload";
    await ctrl.refreshFull();
    await flushMicrotasks();
    const titles = ctrl.getSnapshot().agentTitlesById;
    assert.equal(titles.get("agent-fe-1"), "FE Kept");
    assert.equal(titles.get("other-kept"), "Off-board Kept");
    assert.equal(titles.get("route-recipient"), "Route Recipient Kept");
    assert.equal(titles.get("graph-actor"), "Graph Actor Kept");
    assert.equal(titles.has("truly-unused"), false);
    assert.equal(titles.has("agent-cleared"), false);
    assert.equal(
      (ctrl.getSnapshot().board?.agentTitles ?? []).some(
        (entry) => entry.agentId === "agent-cleared",
      ),
      false,
    );

    ctrl.dispose();
  });

  it("uses delimiter-safe structured scopeKey, resets focus/filter/titles/directory watermark on scope switch, and cleanly tears down directory subscriptions on hide/Strict Mode/dispose with zero setInterval", async () => {
    // 1. Delimiter ambiguity check for buildSwarmActivityScopeKey
    const keyA = buildSwarmActivityScopeKey({
      hostId: "h:1",
      workspaceId: "ws",
      rootCommanderId: "cmd",
      runId: "r:1",
      generation: 1,
    });
    const keyB = buildSwarmActivityScopeKey({
      hostId: "h",
      workspaceId: "1:ws",
      rootCommanderId: "cmd",
      runId: "r:1",
      generation: 1,
    });
    assert.notEqual(keyA, keyB);

    // 2. Scope switch reset + Strict Mode double-mount + hide/dispose cleanup
    const manual = makeManualTimers();
    let activeDirSubs = 0;
    let totalDirSubs = 0;
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let onDirClosed: ((closed: { error?: Error }) => void) | undefined;
    let currentRun: "run-1" | "run-2" = "run-1";

    const ctrl = new SwarmActivityController({
      hostId: "host:alpha",
      workspaceId: "ws:1",
      rootCommanderId: "cmd:1",
      dashboardVersion: 1,
      reconnectDelaysMs: [1_000],
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          const gen = currentRun === "run-1" ? 1 : 2;
          return {
            ok: true,
            found: true,
            board: {
              ...makeBoard({
                runId: currentRun,
                generation: gen,
                revision: 2,
                eventSeq: 2,
              }),
              agentTitles: [
                {
                  agentId: currentRun === "run-1" ? "a-run1" : "a-run2",
                  title: currentRun === "run-1" ? "Run 1 Agent" : "Run 2 Agent",
                },
              ],
            } as WorkspaceSwarmBoardSummary,
            dashboard: makeDashboardProjection({
              rootCommanderId: "cmd:1",
              runId: currentRun,
              generation: gen,
              revision: 2,
            }),
          };
        },
        async getEvents() {
          const gen = currentRun === "run-1" ? 1 : 2;
          return {
            ok: true,
            runId: currentRun,
            generation: gen,
            revision: 2,
            eventSeq: 2,
            evictedThroughSeq: 0,
            events: [makeEvent(2)],
            nextAfterSeq: 2,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          const gen = currentRun === "run-1" ? 1 : 2;
          return {
            ok: true,
            runId: currentRun,
            generation: gen,
            revision: 2,
            eventSeq: 2,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 2,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
            dashboard: makeDashboardProjection({
              rootCommanderId: "cmd:1",
              runId: currentRun,
              generation: gen,
              revision: 2,
            }),
          };
        },
        subscribeUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates(_input, onEvent, options) {
          activeDirSubs += 1;
          totalDirSubs += 1;
          let released = false;
          const release = () => {
            if (!released) {
              released = true;
              activeDirSubs -= 1;
            }
          };
          onDirEvent = onEvent;
          onDirClosed = (closed) => {
            release();
            options?.onClosed?.(closed);
          };
          return Object.assign(release, { ready: Promise.resolve() });
        },
      },
    });

    // Strict Mode double-mount: visible true -> false -> true
    ctrl.setVisible(true);
    assert.equal(activeDirSubs, 1);
    ctrl.setVisible(false);
    assert.equal(activeDirSubs, 0, "hiding must release directory subscription immediately");
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(activeDirSubs, 1);
    assert.equal(totalDirSubs, 2);

    // Establish focus, filter, and directory revision 5 on run-1
    ctrl.setFocusedMemberId("agent-fe-1");
    ctrl.setFilter({ taskId: "t-1" });
    onDirEvent!({
      workspaceId: "ws:1",
      rootCommanderId: "cmd:1",
      revision: 5,
      changedAt: 1_700_000_005_000,
      reason: "dirty",
    });
    manual.fireNext();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().focusedMemberId, "agent-fe-1");
    assert.equal(ctrl.getSnapshot().filter.taskId, "t-1");
    const run1ScopeKey = ctrl.getScopeKey();

    // Switch to run-2 -> resets scopeKey, focus, filter, titles, and directory watermark
    currentRun = "run-2";
    await ctrl.refreshFull();
    await flushMicrotasks();

    assert.notEqual(ctrl.getScopeKey(), run1ScopeKey);
    assert.equal(ctrl.getSnapshot().focusedMemberId, null);
    assert.deepEqual(ctrl.getSnapshot().filter, { taskId: null, kind: null });
    assert.equal(ctrl.getSnapshot().agentTitlesById.has("a-run1"), false);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("a-run2"), "Run 2 Agent");

    // Because directory watermark reset on scope switch, rev=1 on new scope is accepted
    onDirEvent!({
      workspaceId: "ws:1",
      rootCommanderId: "cmd:1",
      revision: 1,
      changedAt: 1_700_000_006_000,
      reason: "dirty",
    });
    assert.equal(manual.timers.size, 1);

    // Trigger a pending directory reconnect timer, then hide -> timer & subscription fully cleared
    onDirClosed?.({});
    assert.equal(activeDirSubs, 0);
    assert.ok(manual.timers.size >= 1);
    ctrl.setVisible(false);
    assert.equal(manual.timers.size, 0, "hiding must clear all pending timers");
    assert.equal(activeDirSubs, 0);

    // Re-show and dispose -> clean teardown
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(activeDirSubs, 1);
    ctrl.dispose();
    assert.equal(activeDirSubs, 0);
    assert.equal(manual.timers.size, 0);

    // Static guard: zero setInterval usage in swarm-activity-store.ts
    const storeSource = fs.readFileSync(
      path.join(process.cwd(), "client", "swarm-activity-store.ts"),
      "utf8",
    );
    assert.doesNotMatch(storeSource, /\bsetInterval\b/);
  });

  it("Wave 5B P1-1: directory revoked releases the old subscription handle immediately and allows full re-subscribe recovery on refreshFull", async () => {
    const manual = makeManualTimers();
    let dirSubSeq = 0;
    let activeDirSubs = 0;
    const releasedSeqs: number[] = [];
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let phase: "initial" | "recovered" = "initial";

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          const rev = phase === "initial" ? 1 : 2;
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: rev, eventSeq: rev }),
            dashboard: makeDashboardProjection({
              revision: rev,
              members: [
                {
                  agentId: "agent-a",
                  roleId: "frontend",
                  roleKind: "worker",
                  parentAgentId: "cmd-1",
                  taskId: null,
                  status: "running",
                  pendingWakeup: false,
                  agentWorkspaceId: "ws-1",
                  navigable: true,
                },
              ],
            }),
            agentTitles: [
              {
                agentId: "agent-a",
                title: phase === "initial" ? "Worker Initial" : "Worker Recovered",
              },
            ],
          };
        },
        async getEvents() {
          const rev = phase === "initial" ? 1 : 2;
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: rev,
            eventSeq: rev,
            evictedThroughSeq: 0,
            events: [makeEvent(rev)],
            nextAfterSeq: rev,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          const rev = phase === "initial" ? 1 : 2;
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: rev,
            eventSeq: rev,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: rev,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
          };
        },
        subscribeUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates(_input, onEvent) {
          const seq = ++dirSubSeq;
          activeDirSubs += 1;
          let released = false;
          onDirEvent = onEvent;
          return Object.assign(
            () => {
              if (!released) {
                released = true;
                activeDirSubs -= 1;
                releasedSeqs.push(seq);
              }
            },
            { ready: Promise.resolve() },
          );
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(dirSubSeq, 1);
    assert.equal(activeDirSubs, 1);
    assert.equal(ctrl.getSnapshot().directoryRevoked, false);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-a"), "Worker Initial");

    // Revoke access -> MUST release handle #1 immediately and scrub sensitive data
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 9,
      changedAt: 1_700_000_010_000,
      reason: "revoked",
    });

    assert.equal(activeDirSubs, 0, "revoked must release the active directory subscription handle");
    assert.deepEqual(releasedSeqs, [1]);
    assert.equal(ctrl.getSnapshot().directoryRevoked, true);
    assert.equal(ctrl.getSnapshot().dashboard, null);
    assert.equal(ctrl.getSnapshot().agentTitlesById.size, 0);

    // Manual refresh recovery -> MUST re-establish a fresh directory subscription (#2)
    phase = "recovered";
    await ctrl.refreshFull();
    await flushMicrotasks();

    assert.equal(dirSubSeq, 2, "refreshFull must establish a fresh directory subscription after revoked");
    assert.equal(activeDirSubs, 1);
    assert.equal(ctrl.getSnapshot().directoryRevoked, false);
    assert.equal(ctrl.getSnapshot().dashboard?.members.length, 1);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-a"), "Worker Recovered");

    ctrl.dispose();
    assert.equal(activeDirSubs, 0);
    assert.deepEqual(releasedSeqs, [1, 2]);
  });

  it("Wave 5B P1-2: pure directory dirty refresh retains pending revision on transient failure and retries with bounded backoff until applied", async () => {
    const manual = makeManualTimers();
    let onDirEvent: ((ev: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let changesAttempts = 0;

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      coalesceDelayMs: 50,
      catchupRetryDelaysMs: [200, 400],
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: 3, eventSeq: 5 }),
            dashboard: makeDashboardProjection({
              revision: 3,
              members: [
                {
                  agentId: "agent-fe-1",
                  roleId: "frontend",
                  roleKind: "worker",
                  parentAgentId: "cmd-1",
                  taskId: null,
                  status: "running",
                  pendingWakeup: false,
                  agentWorkspaceId: "ws-1",
                  navigable: true,
                },
              ],
            }),
            agentTitles: [{ agentId: "agent-fe-1", title: "Initial Title" }],
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 3,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(5)],
            nextAfterSeq: 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          changesAttempts += 1;
          if (changesAttempts === 1) {
            throw new Error("transient network timeout");
          }
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 3,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 5,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
            dashboard: makeDashboardProjection({
              revision: 3,
              members: [
                {
                  agentId: "agent-fe-1",
                  roleId: "frontend",
                  roleKind: "worker",
                  parentAgentId: "cmd-1",
                  taskId: null,
                  status: "idle",
                  pendingWakeup: false,
                  agentWorkspaceId: "ws-1",
                  navigable: true,
                },
              ],
            }),
            agentTitles: [{ agentId: "agent-fe-1", title: "Renamed After Retry" }],
          };
        },
        subscribeUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates(_input, onEvent) {
          onDirEvent = onEvent;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-fe-1"), "Initial Title");

    // Emit pure directory dirty at same board revision/eventSeq
    onDirEvent!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 4,
      changedAt: 1_700_000_020_000,
      reason: "dirty",
    });

    // Fire 50ms coalesce -> attempt #1 fails transiently
    assert.equal(manual.fireNext(), 50);
    await flushMicrotasks();
    assert.equal(changesAttempts, 1);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-fe-1"), "Initial Title");
    assert.equal(
      manual.timers.size,
      1,
      "transient directory dirty failure must retain pending revision and arm bounded backoff retry",
    );

    // Fire 200ms retry -> attempt #2 succeeds and applies renamed title + updated member status
    assert.equal(manual.fireNext(), 200);
    await flushMicrotasks();
    assert.equal(changesAttempts, 2);
    assert.equal(ctrl.getSnapshot().agentTitlesById.get("agent-fe-1"), "Renamed After Retry");
    assert.equal(ctrl.getSnapshot().dashboard?.members[0]?.status, "idle");
    assert.equal(ctrl.getSnapshot().needsResync, false);
    assert.equal(manual.timers.size, 0);

    ctrl.dispose();
  });

  it("Wave 5B P1-3: stale inner getChanges failure during loadFull is strictly isolated by requestEpoch and never pollutes a newer visible epoch", async () => {
    const manual = makeManualTimers();
    let detailCall = 0;
    const rejectHolder: { fn: ((err: Error) => void) | null } = { fn: null };

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          detailCall += 1;
          // Epoch 1 returns board at eventSeq=2 while getEvents reports eventSeq=4 so loadFull enters inner getChanges catch-up
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: detailCall, eventSeq: detailCall === 1 ? 2 : 5 }),
            dashboard: makeDashboardProjection({ revision: detailCall }),
          };
        },
        async getEvents() {
          if (detailCall === 1) {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 1,
              eventSeq: 4,
              evictedThroughSeq: 0,
              events: [makeEvent(1), makeEvent(2)],
              nextAfterSeq: 2,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          }
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 2,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeEvent(4), makeEvent(5)],
            nextAfterSeq: 5,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        getChanges() {
          return new Promise<SwarmChangesOutput>((_resolve, reject) => {
            rejectHolder.fn = reject;
          });
        },
        subscribeUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
      },
    });

    // Epoch 1 starts loadFull and pauses inside inner getChanges
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.ok(rejectHolder.fn, "epoch 1 should be paused inside inner getChanges");

    // Visibility bounces false -> true -> starts Epoch 2 which settles cleanly at seq 5
    ctrl.setVisible(false);
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);
    assert.equal(ctrl.getSnapshot().needsResync, false);
    assert.equal(ctrl.getSnapshot().error, null);

    // Now stale Epoch 1's inner getChanges rejects late -> MUST be silently ignored!
    rejectHolder.fn(new Error("stale epoch-1 inner catch-up failed"));
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().consumedSeq, 5);
    assert.equal(
      ctrl.getSnapshot().needsResync,
      false,
      "stale inner getChanges rejection must never flip needsResync on the newer epoch",
    );
    assert.equal(
      ctrl.getSnapshot().error,
      null,
      "stale inner getChanges rejection must never overwrite error on the newer epoch",
    );

    ctrl.dispose();
  });

  it("Wave 5B P2-1: degrades projection and unsupported directory subscriptions cleanly without reconnect storms while keeping backoff for transient disconnects", async () => {
    // (a) Server omits `dashboard` AND rejects subscribeDirectoryUpdates as unsupported -> graceful degradation, zero retry timers
    {
      const manual = makeManualTimers();
      let dirSubAttempts = 0;

      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        dashboardVersion: 1,
        timers: manual.api,
        transport: {
          async getBoardDetail() {
            return {
              ok: true,
              found: true,
              board: makeBoard({ revision: 2, eventSeq: 2 }),
              // Omitted dashboard despite dashboardVersion: 1
            };
          },
          async getEvents() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 2,
              eventSeq: 2,
              evictedThroughSeq: 0,
              events: [makeEvent(2)],
              nextAfterSeq: 2,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          },
          async getChanges() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 2,
              eventSeq: 2,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 2,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: [],
            };
          },
          subscribeUpdates() {
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
          subscribeDirectoryUpdates() {
            dirSubAttempts += 1;
            return Object.assign(() => {}, {
              ready: Promise.reject(
                new Error("Unknown subscription: team.swarm_directory_updates not supported"),
              ),
            });
          },
        },
      });

      ctrl.setVisible(true);
      await flushMicrotasks();

      assert.equal(dirSubAttempts, 1);
      assert.equal(ctrl.getSnapshot().projectionDegraded, true);
      assert.equal(ctrl.getSnapshot().directorySubscriptionDegraded, true);
      assert.equal(
        manual.timers.size,
        0,
        "unsupported directory subscription must degrade cleanly without scheduling reconnect timers",
      );
      assert.equal(ctrl.getSnapshot().board?.runId, "run-1");
      ctrl.dispose();
    }

    // (b) Transient directory disconnect -> NOT degraded, schedules bounded backoff reconnect
    {
      const manual = makeManualTimers();
      let dirSubAttempts = 0;
      let triggerClose: ((closed?: { error?: Error }) => void) | null = null;

      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        dashboardVersion: 1,
        reconnectDelaysMs: [300, 600],
        timers: manual.api,
        transport: {
          async getBoardDetail() {
            return {
              ok: true,
              found: true,
              board: makeBoard({ revision: 2, eventSeq: 2 }),
              dashboard: makeDashboardProjection({ revision: 2 }),
            };
          },
          async getEvents() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 2,
              eventSeq: 2,
              evictedThroughSeq: 0,
              events: [makeEvent(2)],
              nextAfterSeq: 2,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          },
          async getChanges() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 2,
              eventSeq: 2,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 2,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: [],
            };
          },
          subscribeUpdates() {
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
          subscribeDirectoryUpdates(_input, _onEvent, options) {
            dirSubAttempts += 1;
            triggerClose = (closed) => options?.onClosed?.(closed ?? {});
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      });

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(dirSubAttempts, 1);
      assert.equal(ctrl.getSnapshot().directorySubscriptionDegraded, false);

      triggerClose!({ error: new Error("socket reset") });
      assert.equal(ctrl.getSnapshot().directorySubscriptionDegraded, false);
      assert.equal(manual.timers.size, 1, "transient disconnect must arm bounded reconnect timer");
      assert.equal(manual.fireNext(), 300);
      await flushMicrotasks();
      assert.equal(dirSubAttempts, 2);
      ctrl.dispose();
    }
  });

  it("Wave 6B R2-2-P1-1: rebuilds directory subscription after revoked recovery via board push, reconnect sync, or empty-run refreshFull", async () => {
    // (a) revoked -> permission restored -> ordinary run `board` push triggers loadFull -> activeDirSubs === 1
    {
      const manual = makeManualTimers();
      let activeDirSubs = 0;
      let totalDirSubCalls = 0;
      let dirEmit: ((event: SwarmDirectoryUpdatesEvent) => void) | null = null;
      let runEmit: ((event: SwarmUpdatesEvent) => void) | null = null;
      let detailCalls = 0;
      let changesCalls = 0;

      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        dashboardVersion: 1,
        coalesceDelayMs: 50,
        timers: manual.api,
        transport: {
          async getBoardDetail() {
            detailCalls += 1;
            const rev = detailCalls === 1 ? 2 : 3;
            return {
              ok: true,
              found: true,
              board: makeBoard({ revision: rev, eventSeq: rev }),
              dashboard: makeDashboardProjection({ revision: rev }),
            };
          },
          async getEvents() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 3,
              eventSeq: 3,
              evictedThroughSeq: 0,
              events: [makeEvent(2), makeEvent(3)],
              nextAfterSeq: 3,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          },
          async getChanges() {
            changesCalls += 1;
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 3,
              eventSeq: 3,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 3,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: [],
              dashboard: makeDashboardProjection({ revision: 4 }),
            };
          },
          subscribeUpdates(_input, onEvent) {
            runEmit = onEvent;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
          subscribeDirectoryUpdates(_input, onEvent) {
            totalDirSubCalls += 1;
            activeDirSubs += 1;
            dirEmit = onEvent;
            let unsubbed = false;
            return Object.assign(
              () => {
                if (!unsubbed) {
                  unsubbed = true;
                  activeDirSubs -= 1;
                }
              },
              { ready: Promise.resolve() },
            );
          },
        },
      });

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(activeDirSubs, 1);
      assert.equal(ctrl.getSnapshot().directoryRevoked, false);
      assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");

      // Step 1: revoke directory authorization -> releases directory subscription
      dirEmit!({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        revision: 2,
        reason: "revoked",
        changedAt: 5_000,
      });
      assert.equal(ctrl.getSnapshot().directoryRevoked, true);
      assert.equal(activeDirSubs, 0);
      assert.equal(ctrl.getSnapshot().directorySubscriptionState, "disconnected");

      // Step 2: permission restored; ordinary run `board` push triggers loadFull recovery
      runEmit!({
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 3,
        eventSeq: 3,
        evictedThroughSeq: 0,
        status: "active",
        reason: "board",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 4,
        totalReserved: 0,
        updatedAtMs: 6_000,
        requiresFullRefresh: false,
      });
      manual.fireAll();
      await flushMicrotasks();

      assert.equal(ctrl.getSnapshot().directoryRevoked, false);
      assert.equal(ctrl.getSnapshot().subscribed, true);
      assert.equal(
        activeDirSubs,
        1,
        "revoked -> board push recovery MUST rebuild exactly one active directory subscription",
      );
      assert.equal(totalDirSubCalls, 2);
      assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");

      // Verify rebuilt directory subscription actively receives dirty invalidations
      const changesBeforeDirty = changesCalls;
      dirEmit!({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        revision: 4,
        reason: "dirty",
        changedAt: 7_000,
      });
      manual.fireAll();
      await flushMicrotasks();
      assert.ok(changesCalls > changesBeforeDirty);

      ctrl.dispose();
      assert.equal(activeDirSubs, 0);
    }

    // (b) revoked -> manual refreshFull recovers to authoritative empty run -> activeDirSubs === 1
    {
      const manual = makeManualTimers();
      let activeDirSubs = 0;
      let dirEmit: ((event: SwarmDirectoryUpdatesEvent) => void) | null = null;
      let mode: "active" | "empty" = "active";

      const ctrl = new SwarmActivityController({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        dashboardVersion: 1,
        timers: manual.api,
        transport: {
          async getBoardDetail() {
            if (mode === "empty") {
              return { ok: true, found: false, board: null };
            }
            return {
              ok: true,
              found: true,
              board: makeBoard({ revision: 1, eventSeq: 1 }),
              dashboard: makeDashboardProjection({ revision: 1 }),
            };
          },
          async getEvents() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 1,
              eventSeq: 1,
              evictedThroughSeq: 0,
              events: [makeEvent(1)],
              nextAfterSeq: 1,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          },
          async getChanges() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 1,
              eventSeq: 1,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 1,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: [],
            };
          },
          subscribeUpdates() {
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
          subscribeDirectoryUpdates(_input, onEvent) {
            activeDirSubs += 1;
            dirEmit = onEvent;
            let unsubbed = false;
            return Object.assign(
              () => {
                if (!unsubbed) {
                  unsubbed = true;
                  activeDirSubs -= 1;
                }
              },
              { ready: Promise.resolve() },
            );
          },
        },
      });

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(activeDirSubs, 1);

      dirEmit!({
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        revision: 1,
        reason: "revoked",
        changedAt: 5_000,
      });
      assert.equal(activeDirSubs, 0);

      mode = "empty";
      await ctrl.refreshFull();
      assert.equal(ctrl.getSnapshot().directoryRevoked, false);
      assert.equal(ctrl.getSnapshot().emptyRun, true);
      assert.equal(activeDirSubs, 1);
      ctrl.dispose();
    }
  });

  it("Wave 6B R2-2-P2-1 & P2-3: tracks directorySubscriptionState across disconnect/reconnect and keeps directoryRevoked intact on failed refreshFull", async () => {
    const manual = makeManualTimers();
    let dirEmit: ((event: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let triggerClose: ((closed?: { error?: Error }) => void) | null = null;
    let failBoardDetail = false;
    let resolveNextReady: (() => void) | null = null;

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      reconnectDelaysMs: [200],
      timers: manual.api,
      transport: {
        async getBoardDetail() {
          if (failBoardDetail) {
            return {
              ok: false,
              found: false,
              board: null,
              error: "permission still revoked",
            };
          }
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: 2, eventSeq: 2 }),
            dashboard: makeDashboardProjection({ revision: 2 }),
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 2,
            eventSeq: 2,
            evictedThroughSeq: 0,
            events: [makeEvent(2)],
            nextAfterSeq: 2,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 2,
            eventSeq: 2,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 2,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
          };
        },
        subscribeUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates(_input, onEvent, options) {
          dirEmit = onEvent;
          triggerClose = (closed) => options?.onClosed?.(closed ?? {});
          const ready =
            resolveNextReady === null
              ? Promise.resolve()
              : new Promise<void>((resolve) => {
                  resolveNextReady = resolve;
                });
          return Object.assign(() => {}, { ready });
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().directorySubscriptionSupported, true);
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");

    // Transient disconnect -> snapshot reflects disconnected -> reconnecting -> connected
    resolveNextReady = () => {};
    triggerClose!({ error: new Error("reset") });
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "disconnected");

    manual.fireNext();
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "reconnecting");

    resolveNextReady!();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");

    // Revoke, then click refresh while still unauthorized -> keeps directoryRevoked=true, loading=false, exposes error
    dirEmit!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 3,
      reason: "revoked",
      changedAt: 8_000,
    });
    assert.equal(ctrl.getSnapshot().directoryRevoked, true);

    failBoardDetail = true;
    const refreshPromise = ctrl.refreshFull();
    assert.equal(
      ctrl.getSnapshot().loading,
      false,
      "refreshFull during directoryRevoked must NOT flip full-screen loading=true",
    );
    await refreshPromise;
    assert.equal(ctrl.getSnapshot().directoryRevoked, true);
    assert.equal(ctrl.getSnapshot().error, "permission still revoked");

    ctrl.dispose();
  });

  it("R3-2-P1-1: synchronous onClosed during directory subscribe after revoked refresh does not retain dead handle or report connected, and reconnect timer restores active subscription to 1", async () => {
    const manual = makeManualTimers();
    let activeDirSubs = 0;
    let totalDirSubCalls = 0;
    let syncCloseNextSubscribe = false;
    let dirEmit: ((event: SwarmDirectoryUpdatesEvent) => void) | null = null;
    let returnEmptyRun = false;

    const emptyDashboard = makeDashboardProjection({
      runId: null,
      generation: 0,
      revision: 0,
      members: [
        {
          agentId: "cmd-1",
          roleId: "commander",
          roleKind: "commander",
          parentAgentId: null,
          taskId: null,
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-1",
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
    });

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      reconnectDelaysMs: [100, 200],
      transport: {
        async getBoardDetail() {
          if (returnEmptyRun) {
            return {
              ok: true,
              found: false,
              board: null,
              dashboard: emptyDashboard,
            };
          }
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: 1, eventSeq: 1 }),
            dashboard: makeDashboardProjection({ revision: 1 }),
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 1,
            eventSeq: 1,
            evictedThroughSeq: 0,
            events: [makeEvent(1)],
            nextAfterSeq: 1,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 1,
            eventSeq: 1,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 1,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
          };
        },
        subscribeUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates(_input, onEvent, options) {
          totalDirSubCalls += 1;
          dirEmit = onEvent;
          let closed = false;
          activeDirSubs += 1;
          const unsub = Object.assign(
            () => {
              if (!closed) {
                closed = true;
                activeDirSubs -= 1;
              }
            },
            { ready: Promise.resolve() },
          );
          if (syncCloseNextSubscribe) {
            syncCloseNextSubscribe = false;
            // Synchronously fire onClosed BEFORE returning the handle!
            options?.onClosed?.({ error: new Error("sync transport drop") });
          }
          return unsub;
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(activeDirSubs, 1);
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");

    // 1. Revoked event drops active directory subscription to 0
    dirEmit!({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 2,
      reason: "revoked",
      changedAt: 9_000,
    });
    assert.equal(activeDirSubs, 0);
    assert.equal(ctrl.getSnapshot().directoryRevoked, true);

    // 2. Manual refresh: subscribeDirectoryUpdates synchronously fires onClosed
    //    before returning handle, while getBoardDetail succeeds with an empty run.
    syncCloseNextSubscribe = true;
    returnEmptyRun = true;
    await ctrl.refreshFull();
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().directoryRevoked, false);
    assert.equal(ctrl.getSnapshot().emptyRun, true);
    assert.equal(
      activeDirSubs,
      0,
      "synchronously closed directory handle must be cleaned up and NOT retained",
    );
    assert.notEqual(
      ctrl.getSnapshot().directorySubscriptionState,
      "connected",
      "snapshot must NOT falsely report directorySubscriptionState='connected' when onClosed fired synchronously",
    );
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "disconnected");

    // 3. Fire the scheduled reconnect timer -> active directory subscriptions recover to 1
    const firedDelay = manual.fireNext();
    assert.equal(firedDelay, 100);
    await flushMicrotasks();

    assert.equal(activeDirSubs, 1);
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");
    assert.equal(totalDirSubCalls, 3);

    ctrl.dispose();
    assert.equal(activeDirSubs, 0);
  });

  it("R3-2-P1-1: async onClosed before handle.ready resolves never flips directorySubscriptionState to connected", async () => {
    const manual = makeManualTimers();
    let activeDirSubs = 0;
    let resolveFirstReady: (() => void) | null = null;
    let triggerFirstClose: ((closed?: { error?: Error }) => void) | null =
      null;
    let subscribeCalls = 0;

    const ctrl = new SwarmActivityController({
      hostId: "host-1",
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      dashboardVersion: 1,
      timers: manual.api,
      reconnectDelaysMs: [150],
      transport: {
        async getBoardDetail() {
          return {
            ok: true,
            found: true,
            board: makeBoard({ revision: 1, eventSeq: 1 }),
            dashboard: makeDashboardProjection({ revision: 1 }),
          };
        },
        async getEvents() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 1,
            eventSeq: 1,
            evictedThroughSeq: 0,
            events: [makeEvent(1)],
            nextAfterSeq: 1,
            nextBeforeSeq: null,
            hasMore: false,
            needsResync: false,
          };
        },
        async getChanges() {
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 1,
            eventSeq: 1,
            evictedThroughSeq: 0,
            events: [],
            nextAfterSeq: 1,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
          };
        },
        subscribeUpdates() {
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        subscribeDirectoryUpdates(_input, _onEvent, options) {
          subscribeCalls += 1;
          let closed = false;
          activeDirSubs += 1;
          const ready =
            subscribeCalls === 1
              ? new Promise<void>((resolve) => {
                  resolveFirstReady = resolve;
                })
              : Promise.resolve();
          if (subscribeCalls === 1) {
            triggerFirstClose = (c) => {
              if (!closed) {
                closed = true;
                activeDirSubs -= 1;
              }
              options?.onClosed?.(c ?? {});
            };
          }
          return Object.assign(
            () => {
              if (!closed) {
                closed = true;
                activeDirSubs -= 1;
              }
            },
            { ready },
          );
        },
      },
    });

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connecting");

    // Fire onClosed BEFORE ready resolves
    triggerFirstClose!({ error: new Error("dropped while connecting") });
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "disconnected");
    assert.equal(activeDirSubs, 0);

    // Late resolution of the dead handle's ready promise must be ignored
    resolveFirstReady!();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "disconnected");
    assert.equal(activeDirSubs, 0);

    // Reconnect timer restores directory subscription cleanly
    assert.equal(manual.fireNext(), 150);
    await flushMicrotasks();
    assert.equal(activeDirSubs, 1);
    assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");

    ctrl.dispose();
  });
});

describe("v0.20.0 Fix Wave 8B: Round 4 #2 regressions", () => {
  it("R4-2-P1-1: synchronous onClosed before subscribeDirectoryUpdates returns swallows subsequent handle.ready rejection (0 unhandledRejection) and recovers on 3rd attempt", async () => {
    const manual = makeManualTimers();
    let dirSubscribeCalls = 0;
    let activeDirSubs = 0;
    const rejectors: Array<(err: Error) => void> = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const ctrl = new SwarmActivityController({
        hostId: "host-1",
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        dashboardVersion: 1,
        timers: manual.api,
        reconnectDelaysMs: [100, 200, 400],
        transport: {
          async getBoardDetail() {
            return {
              ok: true,
              found: true,
              board: makeBoard({ revision: 1, eventSeq: 1 }),
              dashboard: makeDashboardProjection({ revision: 1 }),
            };
          },
          async getEvents() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 1,
              eventSeq: 1,
              evictedThroughSeq: 0,
              events: [makeEvent(1)],
              nextAfterSeq: 1,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          },
          async getChanges() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 1,
              eventSeq: 1,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 1,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: [],
            };
          },
          subscribeUpdates() {
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
          subscribeDirectoryUpdates(_input, _onEvent, options) {
            dirSubscribeCalls += 1;
            let closed = false;
            activeDirSubs += 1;
            const cleanup = () => {
              if (!closed) {
                closed = true;
                activeDirSubs -= 1;
              }
            };
            if (dirSubscribeCalls <= 2) {
              // Synchronously fire onClosed BEFORE returning handle, AND
              // return a handle.ready Promise that rejects afterwards.
              let rejectReady!: (err: Error) => void;
              const ready = new Promise<void>((_resolve, reject) => {
                rejectReady = reject;
              });
              rejectors.push(rejectReady);
              options?.onClosed?.({
                error: new Error(`sync closed attempt ${dirSubscribeCalls}`),
              });
              return Object.assign(cleanup, { ready });
            }
            return Object.assign(cleanup, { ready: Promise.resolve() });
          },
        },
      });

      // Attempt 1: sync onClosed on initial visible
      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(dirSubscribeCalls, 1);
      assert.equal(activeDirSubs, 0);
      assert.equal(ctrl.getSnapshot().directorySubscriptionState, "disconnected");

      // Reject attempt 1's handle.ready AFTER early release -> must NOT leak unhandledRejection
      rejectors[0]!(new Error("ready rejected after sync close #1"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        unhandledRejections.length,
        0,
        "early-released handle.ready rejection must be caught (attempt 1)",
      );

      // Attempt 2 via backoff reconnect timer (100ms): also sync onClosed + ready reject
      assert.equal(manual.fireNext(), 100);
      await flushMicrotasks();
      assert.equal(dirSubscribeCalls, 2);
      assert.equal(activeDirSubs, 0);
      assert.equal(ctrl.getSnapshot().directorySubscriptionState, "disconnected");

      rejectors[1]!(new Error("ready rejected after sync close #2"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        unhandledRejections.length,
        0,
        "early-released handle.ready rejection must be caught (attempt 2)",
      );

      // Attempt 3 via backoff reconnect timer (200ms): succeeds and recovers "connected"
      assert.equal(manual.fireNext(), 200);
      await flushMicrotasks();
      assert.equal(dirSubscribeCalls, 3);
      assert.equal(activeDirSubs, 1);
      assert.equal(ctrl.getSnapshot().directorySubscriptionState, "connected");
      assert.equal(unhandledRejections.length, 0);

      ctrl.dispose();
      assert.equal(activeDirSubs, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("R4-2-P1-1: synchronous onClosed before subscribeUpdates returns also swallows handle.ready rejection and reconnects cleanly", async () => {
    const manual = makeManualTimers();
    let mainSubCalls = 0;
    let activeMainSubs = 0;
    let rejectFirstMainReady: ((err: Error) => void) | null = null;
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const ctrl = new SwarmActivityController({
        hostId: "host-1",
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        dashboardVersion: 1,
        timers: manual.api,
        reconnectDelaysMs: [120],
        transport: {
          async getBoardDetail() {
            return {
              ok: true,
              found: true,
              board: makeBoard({ revision: 1, eventSeq: 1 }),
              dashboard: makeDashboardProjection({ revision: 1 }),
            };
          },
          async getEvents() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 1,
              eventSeq: 1,
              evictedThroughSeq: 0,
              events: [makeEvent(1)],
              nextAfterSeq: 1,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          },
          async getChanges() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 1,
              eventSeq: 1,
              evictedThroughSeq: 0,
              events: [],
              nextAfterSeq: 1,
              hasMore: false,
              needsResync: false,
              tasks: [],
              changedSections: [],
            };
          },
          subscribeUpdates(_input, _onEvent, options) {
            mainSubCalls += 1;
            let closed = false;
            activeMainSubs += 1;
            const cleanup = () => {
              if (!closed) {
                closed = true;
                activeMainSubs -= 1;
              }
            };
            if (mainSubCalls === 1) {
              const ready = new Promise<void>((_resolve, reject) => {
                rejectFirstMainReady = reject;
              });
              options?.onClosed?.({});
              return Object.assign(cleanup, { ready });
            }
            return Object.assign(cleanup, { ready: Promise.resolve() });
          },
          subscribeDirectoryUpdates() {
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      });

      ctrl.setVisible(true);
      await flushMicrotasks();
      assert.equal(mainSubCalls, 1);
      assert.equal(activeMainSubs, 0);
      assert.equal(ctrl.getSnapshot().subscriptionState, "disconnected");

      rejectFirstMainReady!(new Error("main handle.ready rejected after sync close"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(unhandledRejections.length, 0);

      assert.equal(manual.fireNext(), 120);
      await flushMicrotasks();
      assert.equal(mainSubCalls, 2);
      assert.equal(activeMainSubs, 1);
      assert.equal(ctrl.getSnapshot().subscriptionState, "connected");

      ctrl.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

function makePool(
  overrides: Partial<SwarmPoolProjection> = {},
): SwarmPoolProjection {
  return {
    poolProjectionVersion: 1,
    poolVersion: 4,
    desiredByRole: { frontend: 2 },
    workerSummaries: [makePoolWorker("idle")],
    queueSummary: {
      ready: 1,
      waitingDependency: 0,
      waitingResource: 0,
      waitingRoleCapacity: 0,
      waitingApproval: 0,
      pendingProposals: 0,
    },
    coParticipationEdges: [],
    ...overrides,
  };
}

function makePoolWorker(
  state: "idle" | "working",
): SwarmPoolProjection["workerSummaries"][number] {
  return {
    workerId: "worker-1",
    agentId: "agent-fe-1",
    roleId: "frontend",
    provider: "claude",
    workspaceId: "ws-1",
    state,
    currentClaimId: state === "working" ? "claim-1" : null,
    currentTaskId: state === "working" ? "t-1" : null,
    completedCount: 0,
    lastActiveAtMs: 1_700_000_000_000,
    idleSinceMs: null,
    retireRequested: false,
  };
}

function makePoolDetail(
  taskId: string,
  overrides: Partial<SwarmPoolDetailOutput> = {},
): SwarmPoolDetailOutput {
  return {
    ok: true,
    taskId,
    claimMode: "collaborative",
    settlement: "quorum",
    quorum: 2,
    participants: [],
    participations: [],
    ...overrides,
  };
}

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** A controller on a fake server. Change `server` to decide what the next request returns. */
function makePoolHarness(
  overrides: {
    readonly options?: Partial<SwarmActivityControllerOptions>;
    readonly transport?: Partial<SwarmActivityTransport>;
  } = {},
) {
  const manual = makeManualTimers();
  const detailInputs: SwarmBoardDetailInput[] = [];
  const changeInputs: SwarmChangesInput[] = [];
  const server: {
    board: WorkspaceSwarmBoardSummary | null;
    dashboard: SwarmDashboardProjectionV1 | undefined;
    changes: Partial<SwarmChangesOutput>;
  } = { board: makeBoard(makePool()), dashboard: undefined, changes: {} };
  let onUpdate: ((event: SwarmUpdatesEvent) => void) | undefined;

  const page = () => ({
    ok: true,
    runId: server.board?.runId ?? null,
    generation: server.board?.generation ?? 0,
    revision: server.board?.revision ?? 0,
    eventSeq: server.board?.eventSeq ?? 0,
    nextAfterSeq: server.board?.eventSeq ?? 0,
    events: [],
    hasMore: false,
    needsResync: false,
  });
  const ctrl = new SwarmActivityController({
    hostId: "host-1",
    workspaceId: "ws-1",
    rootCommanderId: "cmd-1",
    poolProjectionVersion: 1,
    timers: manual.api,
    ...overrides.options,
    transport: {
      async getBoardDetail(input) {
        detailInputs.push(input);
        const { board, dashboard } = server;
        return { ok: true, found: board !== null, board, dashboard };
      },
      async getEvents() {
        return { ...page(), evictedThroughSeq: 0, nextBeforeSeq: null };
      },
      async getChanges(input) {
        changeInputs.push(input);
        return { ...page(), tasks: [], changedSections: [], ...server.changes };
      },
      subscribeUpdates(_input, onEvent) {
        onUpdate = onEvent;
        return () => {};
      },
      ...overrides.transport,
    },
  });
  return {
    ctrl,
    manual,
    server,
    detailInputs,
    changeInputs,
    async open() {
      ctrl.setVisible(true);
      await flushMicrotasks();
    },
    push(event: Partial<SwarmUpdatesEvent>) {
      assert.ok(onUpdate, "expected an updates subscription");
      onUpdate({
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 5,
        eventSeq: 5,
        status: "active",
        reason: "board",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 5,
        totalReserved: 0,
        updatedAtMs: 1_700_000_000_000,
        ...event,
      });
    },
  };
}

describe("v0.22.0 W4B: worker pool projection sync", () => {
  it("sends poolProjectionVersion only when negotiated, independently of dashboardVersion", async () => {
    const scope = { workspaceId: "ws-1", rootCommanderId: "cmd-1" };
    for (const [versions, expected] of [
      [{}, {}],
      [{ dashboardVersion: 1 }, { dashboardVersion: 1 }],
      [{ poolProjectionVersion: 1 }, { poolProjectionVersion: 1 }],
      [
        { dashboardVersion: 1, poolProjectionVersion: 1 },
        { dashboardVersion: 1, poolProjectionVersion: 1 },
      ],
      // A version this client does not know counts as not negotiated.
      [{ poolProjectionVersion: 2 as unknown as 1 }, {}],
    ] as const) {
      const { ctrl, detailInputs, changeInputs, open } = makePoolHarness({
        options: { poolProjectionVersion: undefined, ...versions },
      });
      await open();
      await ctrl.syncIncremental();

      // Strict equality also proves that a key left out is absent, not undefined.
      assert.deepEqual(detailInputs, [{ ...scope, ...expected }]);
      assert.deepEqual(changeInputs, [
        {
          ...scope,
          runId: "run-1",
          generation: 1,
          afterSeq: 5,
          limit: changeInputs[0]!.limit,
          ...expected,
        },
      ]);
      swarmBoardDetailInputSchema.parse(detailInputs[0]);
      swarmChangesInputSchema.parse(changeInputs[0]);
      assert.equal(
        ctrl.getSnapshot().poolProjectionVersion,
        "poolProjectionVersion" in expected ? 1 : null,
      );
      ctrl.dispose();
    }
  });

  it("keeps a dashboardVersion 1 server on v0.21 behavior: no pool, no pool RPC", async () => {
    let poolCalls = 0;
    const refuse = async () => {
      poolCalls += 1;
      throw new Error("method not found");
    };
    const { ctrl, server, changeInputs, open } = makePoolHarness({
      options: { dashboardVersion: 1, poolProjectionVersion: null },
      transport: {
        mutatePool: refuse,
        decidePool: refuse,
        getPoolDetail: refuse,
      },
    });
    server.board = makeBoard();
    server.dashboard = makeDashboardProjection();
    await open();

    assert.deepEqual(ctrl.getSnapshot().board, {
      ...makeBoard(),
      evictedThroughSeq: 0,
    });
    assert.deepEqual(ctrl.getSnapshot().dashboard, server.dashboard);
    assert.equal(ctrl.getSnapshot().pool, null);

    const target = { taskId: "t-1", expectedVersion: 1 };
    assert.deepEqual(
      await ctrl.mutatePool({ ...target, action: "cancel_task" }),
      { status: "unavailable" },
    );
    assert.deepEqual(
      await ctrl.decidePool({ ...target, decision: "approve_task" }),
      { status: "unavailable" },
    );
    await ctrl.loadPoolDetail("t-1");
    assert.deepEqual(ctrl.getSnapshot().poolDetail, { status: "idle" });
    assert.equal(poolCalls, 0);
    assert.equal(changeInputs.length, 0);

    // A pool that nobody asked for does not turn the feature on.
    server.board = makeBoard(makePool());
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().board?.poolVersion, 4);
    assert.equal(ctrl.getSnapshot().pool, null);
    ctrl.dispose();
  });

  it("finds the pool on the board or the dashboard, in a full load and in a delta", async () => {
    const { ctrl, server, open } = makePoolHarness({
      options: { dashboardVersion: 1 },
    });
    server.board = makeBoard();
    server.dashboard = makeDashboardProjection(makePool({ poolVersion: 4 }));
    await open();
    assert.deepEqual(ctrl.getSnapshot().pool, makePool({ poolVersion: 4 }));

    server.changes = {
      dashboard: makeDashboardProjection(makePool({ poolVersion: 5 })),
    };
    await ctrl.syncIncremental();
    assert.deepEqual(ctrl.getSnapshot().pool, makePool({ poolVersion: 5 }));

    // This delta has the pool beside the dashboard, whose own copy is now older.
    server.changes = makePool({ poolVersion: 6 });
    await ctrl.syncIncremental();
    assert.equal(ctrl.getSnapshot().dashboard?.poolVersion, 5);
    assert.deepEqual(ctrl.getSnapshot().pool, makePool({ poolVersion: 6 }));

    // A dashboard for another Root is refused together with its pool.
    server.changes = {
      dashboard: makeDashboardProjection({
        ...makePool({ poolVersion: 9 }),
        rootCommanderId: "cmd-2",
      }),
    };
    await ctrl.syncIncremental();
    assert.equal(ctrl.getSnapshot().pool?.poolVersion, 6);
    ctrl.dispose();
  });

  it("drops the pool when the run ends or a full load no longer has one", async () => {
    const { ctrl, server, open } = makePoolHarness({
      options: { dashboardVersion: 1 },
    });
    await open();
    assert.equal(ctrl.getSnapshot().pool?.poolVersion, 4);

    server.board = makeBoard();
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().pool, null);

    server.board = makeBoard(makePool());
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().pool?.poolVersion, 4);

    server.board = null;
    const emptyRun = { runId: null, generation: 0 };
    server.dashboard = makeDashboardProjection(emptyRun);
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().emptyRun, true);
    assert.equal(ctrl.getSnapshot().pool, null);

    // Without a board, only the dashboard can carry a pool.
    server.dashboard = makeDashboardProjection({ ...makePool(), ...emptyRun });
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().board, null);
    assert.deepEqual(ctrl.getSnapshot().pool, makePool());
    ctrl.dispose();
  });

  it("follows a worker state change from a pushed event, with one coalesced sync and no timer left behind", async () => {
    const { ctrl, manual, server, changeInputs, open, push } =
      makePoolHarness();
    await open();
    assert.equal(manual.timers.size, 0);
    assert.equal(changeInputs.length, 0);

    // Workers move without a new board revision or pool version.
    const event = makeEvent(6, { kind: "worker_changed", revision: 5 });
    server.changes = {
      eventSeq: 6,
      nextAfterSeq: 6,
      events: [event],
      ...makePool({ workerSummaries: [makePoolWorker("working")] }),
    };
    push({ eventSeq: 6 });
    push({ eventSeq: 6 });
    assert.equal(manual.timers.size, 1);
    assert.equal(manual.fireNext(), 350);
    await flushMicrotasks();

    const { pool, board } = ctrl.getSnapshot();
    assert.equal(changeInputs.length, 1);
    assert.equal(pool?.workerSummaries[0]?.state, "working");
    assert.equal(pool?.poolVersion, 4);
    assert.equal(board?.revision, 5);
    assert.equal(manual.timers.size, 0);
    ctrl.dispose();
  });

  it("publishes only the caught-up pool when a full load falls behind", async () => {
    const newer = makePool({ poolVersion: 5 });
    for (const catchup of [
      newer,
      { dashboard: makeDashboardProjection({ ...newer, revision: 6 }) },
    ]) {
      const { ctrl, server, open } = makePoolHarness({
        options: { dashboardVersion: 1 },
        transport: {
          async getEvents() {
            return {
              ok: true,
              runId: "run-1",
              generation: 1,
              revision: 6,
              eventSeq: 6,
              evictedThroughSeq: 0,
              events: [makeEvent(6)],
              nextAfterSeq: 6,
              nextBeforeSeq: null,
              hasMore: false,
              needsResync: false,
            };
          },
        },
      });
      server.changes = {
        revision: 6,
        eventSeq: 6,
        nextAfterSeq: 6,
        ...catchup,
      };
      const published = new Set<number | undefined>();
      ctrl.subscribe(() => published.add(ctrl.getSnapshot().pool?.poolVersion));

      await open();
      assert.deepEqual([...published], [undefined, 5]);
      ctrl.dispose();
    }
  });
});

describe("v0.22.0 W4B: worker pool writes", () => {
  const SCALE = {
    action: "scale_pool",
    pool: [{ roleId: "frontend", count: 5 }],
    expectedVersion: 4,
  } as const satisfies Partial<SwarmPoolMutateInput>;
  const scaleRequest = () => ({ ...SCALE, pool: [...SCALE.pool] });

  it("returns applied, proposed and rejected receipts, and syncs once after each", async () => {
    for (const mode of ["applied", "proposed", "rejected"] as const) {
      const receipt: SwarmPoolMutateOutput = {
        ok: mode !== "rejected",
        mode,
        ...(mode === "rejected" && { code: "VERSION_CONFLICT" }),
        // Deliberately not what the sync returns: receipts never patch the pool.
        poolVersion: 99,
      };
      const inputs: SwarmPoolMutateInput[] = [];
      const { ctrl, manual, server, changeInputs, open } = makePoolHarness({
        transport: {
          async mutatePool(input) {
            inputs.push(input);
            return receipt;
          },
        },
      });
      await open();
      server.changes = makePool({ poolVersion: 5 });

      const result = await ctrl.mutatePool({
        ...scaleRequest(),
        operationId: "op-1",
      });
      await flushMicrotasks();

      assert.deepEqual(result, { status: mode, operationId: "op-1", receipt });
      assert.deepEqual(inputs, [
        {
          ...scaleRequest(),
          workspaceId: "ws-1",
          rootCommanderId: "cmd-1",
          runId: "run-1",
          generation: 1,
          operationId: "op-1",
        },
      ]);
      swarmPoolMutateInputSchema.parse(inputs[0]);
      assert.equal(changeInputs.length, 1, `${mode} syncs once`);
      assert.equal(ctrl.getSnapshot().pool?.poolVersion, 5);
      assert.equal(manual.timers.size, 0);
      ctrl.dispose();
    }
  });

  it("decides proposals by task version and authorizations by pool version, with a generated operation ID", async () => {
    const inputs: SwarmPoolDecideInput[] = [];
    const { ctrl, changeInputs, open } = makePoolHarness({
      transport: {
        async decidePool(input) {
          inputs.push(input);
          return input.taskId
            ? { ok: true, mode: "applied" }
            : { ok: false, mode: "rejected", code: "VERSION_CONFLICT" };
        },
      },
    });
    await open();

    const approved = await ctrl.decidePool({
      decision: "approve_task",
      taskId: "t-1",
      expectedVersion: 1,
    });
    const refused = await ctrl.decidePool({
      decision: "reject_authorization",
      authorizationId: "worker-1",
      expectedVersion: 4,
      reason: "Not needed",
    });
    await flushMicrotasks();

    assert.equal(approved.status, "applied");
    assert.ok(refused.status === "rejected");
    assert.equal(refused.receipt.code, "VERSION_CONFLICT");
    for (const input of inputs) swarmPoolDecideInputSchema.parse(input);
    assert.deepEqual(
      inputs.map((input) => input.expectedVersion),
      [1, 4],
    );
    assert.notEqual(inputs[0]?.operationId, inputs[1]?.operationId);
    assert.equal(changeInputs.length, 2);
    ctrl.dispose();
  });

  it("never reports a refused write as applied", async () => {
    const { ctrl, open } = makePoolHarness({
      transport: {
        async mutatePool() {
          return { ok: false, mode: "applied", code: "UNAUTHORIZED" };
        },
      },
    });
    await open();
    assert.equal((await ctrl.mutatePool(scaleRequest())).status, "rejected");
    ctrl.dispose();
  });

  it("reports a lost response as failed, syncs to find out, and can retry with the same operation ID", async () => {
    const operationIds: string[] = [];
    const { ctrl, changeInputs, open } = makePoolHarness({
      transport: {
        async mutatePool(input) {
          operationIds.push(input.operationId);
          if (operationIds.length === 1) throw new Error("connection lost");
          return { ok: true, mode: "applied", replayed: true };
        },
      },
    });
    await open();

    const lost = await ctrl.mutatePool(scaleRequest());
    await flushMicrotasks();
    assert.equal(lost.status, "failed");
    assert.ok(lost.status === "failed");
    assert.equal(lost.error, "connection lost");
    assert.equal(changeInputs.length, 1);

    const retried = await ctrl.mutatePool({
      ...scaleRequest(),
      operationId: lost.operationId,
    });
    assert.equal(retried.status, "applied");
    assert.deepEqual(operationIds, [lost.operationId, lost.operationId]);
    ctrl.dispose();
  });

  it("writes to the run the caller names, else to the current one, else to none", async () => {
    const inputs: SwarmPoolMutateInput[] = [];
    const { ctrl, server, open } = makePoolHarness({
      options: { dashboardVersion: 1 },
      transport: {
        async mutatePool(input) {
          inputs.push(input);
          return { ok: true, mode: "applied" };
        },
      },
    });
    await open();
    await ctrl.mutatePool({ ...scaleRequest(), runId: "run-0", generation: 7 });
    await ctrl.mutatePool(scaleRequest());

    server.board = null;
    server.dashboard = makeDashboardProjection({ runId: null, generation: 0 });
    await ctrl.refreshFull();
    await ctrl.mutatePool(scaleRequest());

    assert.deepEqual(
      inputs.map(({ runId, generation }) => [runId, generation]),
      [
        ["run-0", 7],
        ["run-1", 1],
        [undefined, undefined],
      ],
    );
    for (const input of inputs) swarmPoolMutateInputSchema.parse(input);
    ctrl.dispose();
  });

  it("keeps every write in the controller's own workspace and Root", async () => {
    const inputs: SwarmPoolMutateInput[] = [];
    const { ctrl, open } = makePoolHarness({
      transport: {
        async mutatePool(input) {
          inputs.push(input);
          return { ok: true, mode: "applied" };
        },
      },
    });
    await open();

    // The members page builds complete inputs, which also fit the request type.
    const complete: SwarmPoolMutateInput = {
      ...scaleRequest(),
      operationId: "op-1",
      workspaceId: "ws-2",
      rootCommanderId: "cmd-2",
    };
    await ctrl.mutatePool(complete);
    assert.equal(inputs[0]?.workspaceId, "ws-1");
    assert.equal(inputs[0]?.rootCommanderId, "cmd-1");
    ctrl.dispose();
  });

  it("syncs again after a sync that was already running when the receipt arrived", async () => {
    const running = defer<void>();
    let changeCalls = 0;
    const { ctrl, open } = makePoolHarness({
      transport: {
        async getChanges() {
          changeCalls += 1;
          const poolVersion = changeCalls === 1 ? 4 : 5;
          if (changeCalls === 1) await running.promise;
          return {
            ok: true,
            runId: "run-1",
            generation: 1,
            revision: 5,
            eventSeq: 5,
            events: [],
            nextAfterSeq: 5,
            hasMore: false,
            needsResync: false,
            tasks: [],
            changedSections: [],
            ...makePool({ poolVersion }),
          };
        },
        async mutatePool() {
          return { ok: true, mode: "applied" };
        },
      },
    });
    await open();
    void ctrl.syncIncremental();
    await ctrl.mutatePool(scaleRequest());
    assert.equal(changeCalls, 1);

    running.resolve();
    await flushMicrotasks(30);
    assert.equal(changeCalls, 2);
    assert.equal(ctrl.getSnapshot().pool?.poolVersion, 5);
    ctrl.dispose();
  });

  it("still returns the receipt after hide or dispose, and leaves the sync to the next show", async () => {
    const receipts = [
      defer<SwarmPoolMutateOutput>(),
      defer<SwarmPoolMutateOutput>(),
    ];
    let writes = 0;
    const { ctrl, changeInputs, open } = makePoolHarness({
      transport: { mutatePool: () => receipts[writes++]!.promise },
    });
    await open();

    const hidden = ctrl.mutatePool(scaleRequest());
    ctrl.setVisible(false);
    receipts[0]!.resolve({ ok: true, mode: "applied" });
    assert.equal((await hidden).status, "applied");
    assert.equal(changeInputs.length, 0);

    await open();
    assert.equal(changeInputs.length, 1);

    const disposed = ctrl.mutatePool(scaleRequest());
    ctrl.dispose();
    receipts[1]!.resolve({ ok: true, mode: "applied" });
    assert.equal((await disposed).status, "applied");
    assert.equal(changeInputs.length, 1);
    assert.deepEqual(await ctrl.mutatePool(scaleRequest()), {
      status: "unavailable",
    });
    assert.equal(writes, 2);
  });
});

describe("v0.22.0 W4B: collaboration detail", () => {
  /** Every request stays open until the test settles it. */
  function makeDetailHarness(
    options?: Partial<SwarmActivityControllerOptions>,
  ) {
    const requests: Array<{
      readonly input: SwarmPoolDetailInput;
      readonly response: ReturnType<typeof defer<SwarmPoolDetailOutput>>;
    }> = [];
    const harness = makePoolHarness({
      options,
      transport: {
        getPoolDetail(input) {
          const response = defer<SwarmPoolDetailOutput>();
          requests.push({ input, response });
          return response.promise;
        },
      },
    });
    return {
      ...harness,
      requests,
      state: () => harness.ctrl.getSnapshot().poolDetail,
      async respond(index: number, detail: SwarmPoolDetailOutput) {
        requests[index]!.response.resolve(detail);
        await flushMicrotasks();
      },
    };
  }

  it("goes from idle through loading to ready, and back to idle on close", async () => {
    const { ctrl, open, requests, respond, state } = makeDetailHarness();
    await open();
    assert.deepEqual(state(), { status: "idle" });

    void ctrl.loadPoolDetail("t-1", { includeLateProposals: true });
    const target = { taskId: "t-1", includeLateProposals: true };
    assert.deepEqual(state(), { ...target, status: "loading", detail: null });
    assert.deepEqual(requests[0]?.input, {
      ...target,
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
    });
    swarmPoolDetailInputSchema.parse(requests[0]?.input);

    const detail = makePoolDetail("t-1");
    await respond(0, detail);
    assert.deepEqual(state(), { ...target, status: "ready", detail });

    ctrl.closePoolDetail();
    assert.deepEqual(state(), { status: "idle" });
    ctrl.dispose();
  });

  it("tells a refusal from a failed request, and keeps the last detail through both", async () => {
    const { ctrl, open, requests, respond, state } = makeDetailHarness();
    await open();
    const detail = makePoolDetail("t-1");
    const target = { taskId: "t-1", includeLateProposals: false };

    void ctrl.loadPoolDetail("t-1");
    await respond(0, detail);
    void ctrl.loadPoolDetail("t-1");
    assert.deepEqual(state(), { ...target, status: "loading", detail });
    await respond(
      1,
      makePoolDetail("t-1", { ok: false, code: "TASK_NOT_FOUND" }),
    );
    assert.deepEqual(state(), {
      ...target,
      status: "error",
      detail,
      code: "TASK_NOT_FOUND",
      error: null,
    });

    void ctrl.loadPoolDetail("t-1");
    requests[2]!.response.reject(new Error("connection lost"));
    await flushMicrotasks();
    assert.deepEqual(state(), {
      ...target,
      status: "error",
      detail,
      code: null,
      error: "connection lost",
    });
    // Neither failure is a board error.
    assert.equal(ctrl.getSnapshot().error, null);
    ctrl.dispose();
  });

  it("ignores the answer for a task that was replaced or closed", async () => {
    const { ctrl, open, respond, state } = makeDetailHarness();
    await open();

    const loading = {
      includeLateProposals: false,
      status: "loading",
      detail: null,
    };
    void ctrl.loadPoolDetail("t-1");
    void ctrl.loadPoolDetail("t-2");
    await respond(0, makePoolDetail("t-1"));
    assert.deepEqual(state(), { ...loading, taskId: "t-2" });
    await respond(1, makePoolDetail("t-2"));
    const current = state();
    assert.ok(current.status === "ready");
    assert.equal(current.detail.taskId, "t-2");

    // The other task's content is never shown while this one loads.
    void ctrl.loadPoolDetail("t-1");
    assert.deepEqual(state(), { ...loading, taskId: "t-1" });
    ctrl.closePoolDetail();
    await respond(2, makePoolDetail("t-1"));
    assert.deepEqual(state(), { status: "idle" });
    ctrl.dispose();
  });

  it("reloads the open detail when an event names its task, not for other tasks", async () => {
    const { ctrl, server, open, requests, respond, state } =
      makeDetailHarness();
    const syncEvent = async (seq: number, taskId: string) => {
      const event = makeEvent(seq, { kind: "participant_changed", taskId });
      server.changes = { eventSeq: seq, nextAfterSeq: seq, events: [event] };
      await ctrl.syncIncremental();
      assert.equal(ctrl.getSnapshot().consumedSeq, seq);
    };
    await open();
    void ctrl.loadPoolDetail("t-1", { includeLateProposals: true });
    await respond(0, makePoolDetail("t-1"));

    await syncEvent(6, "t-9");
    assert.equal(requests.length, 1);

    await syncEvent(7, "t-1");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.input.includeLateProposals, true);
    const fresh = makePoolDetail("t-1", { quorum: 3 });
    await respond(1, fresh);
    const reloaded = state();
    assert.ok(reloaded.status === "ready");
    assert.deepEqual(reloaded.detail, fresh);

    // A full load may have skipped events, so it reloads as well.
    server.board = makeBoard({ ...makePool(), eventSeq: 7 });
    await ctrl.refreshFull();
    assert.equal(requests.length, 3);

    ctrl.closePoolDetail();
    await syncEvent(8, "t-1");
    assert.equal(requests.length, 3);
    ctrl.dispose();
  });

  it("resets on a run switch and drops the late answer", async () => {
    const { ctrl, server, open, respond, state } = makeDetailHarness();
    await open();
    void ctrl.loadPoolDetail("t-1");

    // The next run has a task with the same ID.
    server.board = makeBoard({ ...makePool(), runId: "run-2", generation: 2 });
    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().board?.runId, "run-2");
    assert.deepEqual(state(), { status: "idle" });

    await respond(0, makePoolDetail("t-1"));
    assert.deepEqual(state(), { status: "idle" });
    ctrl.dispose();
  });

  it("clears pool and detail on revoke, and stays closed when access to the same run returns", async () => {
    const { ctrl, server, open, respond, state } = makeDetailHarness({
      dashboardVersion: 1,
    });
    server.dashboard = makeDashboardProjection(makePool());
    await open();
    void ctrl.loadPoolDetail("t-1");

    ctrl.handleDirectoryUpdateEvent({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      revision: 1,
      changedAt: 1_700_000_000_000,
      reason: "revoked",
    });
    assert.equal(ctrl.getSnapshot().pool, null);
    assert.deepEqual(state(), { status: "idle" });

    await ctrl.refreshFull();
    assert.equal(ctrl.getSnapshot().pool?.poolVersion, 4);
    await respond(0, makePoolDetail("t-1"));
    assert.deepEqual(state(), { status: "idle" });
    ctrl.dispose();
  });

  it("drops an answer that arrives while hidden and asks again once shown", async () => {
    const { ctrl, open, requests, respond, state } = makeDetailHarness();
    await open();
    void ctrl.loadPoolDetail("t-1");

    ctrl.setVisible(false);
    await respond(0, makePoolDetail("t-1", { quorum: 2 }));
    assert.equal(state().status, "loading");

    await open();
    assert.equal(requests.length, 2);
    await respond(1, makePoolDetail("t-1", { quorum: 3 }));
    const shown = state();
    assert.ok(shown.status === "ready");
    assert.equal(shown.detail.quorum, 3);

    // A detail that finished loading needs no new request.
    ctrl.setVisible(false);
    await open();
    assert.equal(requests.length, 2);
    ctrl.dispose();
  });

  it("calls the three pool RPCs through the client transport", async () => {
    const names: string[] = [];
    const transport = createClientSwarmActivityTransport({
      rpc: (async (contract: { readonly name: string }) => {
        names.push(contract.name);
        return { ok: true };
      }) as unknown as Parameters<
        typeof createClientSwarmActivityTransport
      >[0]["rpc"],
      subscribe: (() => () => {}) as unknown as Parameters<
        typeof createClientSwarmActivityTransport
      >[0]["subscribe"],
    });
    const scope = { workspaceId: "ws-1", rootCommanderId: "cmd-1" };
    const write = {
      ...scope,
      operationId: "op-1",
      expectedVersion: 1,
      taskId: "t-1",
    };
    await transport.mutatePool?.({ ...write, action: "cancel_task" });
    await transport.decidePool?.({ ...write, decision: "approve_task" });
    await transport.getPoolDetail?.({ ...scope, taskId: "t-1" });
    assert.deepEqual(names, [
      "team.swarm_pool_mutate",
      "team.swarm_pool_decide",
      "team.swarm_pool_detail",
    ]);
  });
});
