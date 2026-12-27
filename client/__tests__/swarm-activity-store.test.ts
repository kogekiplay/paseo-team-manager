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
});
