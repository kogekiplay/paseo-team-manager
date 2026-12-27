import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  SwarmBoardDetailOutput,
  SwarmChangesInput,
  SwarmChangesOutput,
  SwarmEvent,
  SwarmEventsInput,
  SwarmEventsOutput,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import {
  extractLatestContiguousEvents,
  filterSwarmEvents,
  SwarmActivityController,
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
