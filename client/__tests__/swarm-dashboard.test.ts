import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  swarmBriefDecisionInputSchema,
  type SwarmBoardDetailOutput,
  type SwarmChangesInput,
  type SwarmChangesOutput,
  type SwarmEventsInput,
  type SwarmEventsOutput,
  type SwarmUpdatesEvent,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import type { SwarmEvent } from "../../shared/swarm-events.ts";
import {
  filterSwarmEvents,
  SwarmActivityController,
  type SwarmActivityTransport,
} from "../swarm-activity-store.ts";
import {
  applySwarmChangesToBoard,
  buildSwarmBriefDecisionInput,
  classifySwarmDashboardLayout,
  classifySwarmUpdateEvent,
  computeDashboardTaskScrollY,
  createSwarmBriefOperationId,
  groupDashboardTasks,
  isSwarmBriefPendingConfirmation,
  matchesFocusedContract,
} from "../swarm-dashboard-model.ts";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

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
    revision: 4,
    eventSeq: 4,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 8,
      totalRunning: 2,
      totalStandby: 0,
      totalReserved: 1,
      totalPendingWakeup: 0,
      totalAvailableSlots: 5,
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
    tasks: [
      makeTask({ taskId: "t-1", status: "in_progress", ownerAgentId: "a-1" }),
      makeTask({ taskId: "t-2", status: "pending", dependsOn: ["t-1"] }),
      makeTask({ taskId: "t-3", status: "done", ownerAgentId: "a-2" }),
    ],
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
    brief: {
      version: 1,
      status: "pending",
      goal: "Ship v0.18.0 dashboard",
      acceptance: ["Tests pass"],
      writePaths: ["client/**"],
      nonGoals: ["No server rewrite"],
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
    taskId: "t-1",
    actorAgentId: "a-1",
    actorRoleId: "backend",
    summary: `Event #${seq}`,
    ...overrides,
  };
}

function makeEventsOutput(
  overrides: Partial<SwarmEventsOutput> = {},
): SwarmEventsOutput {
  return {
    ok: true,
    runId: "run-1",
    generation: 1,
    revision: 4,
    eventSeq: 4,
    evictedThroughSeq: 0,
    events: [makeEvent(3), makeEvent(4)],
    hasMore: true,
    nextAfterSeq: 4,
    nextBeforeSeq: 3,
    needsResync: false,
    ...overrides,
  };
}

function makeChangesOutput(
  overrides: Partial<SwarmChangesOutput> = {},
): SwarmChangesOutput {
  return {
    ok: true,
    needsResync: false,
    runId: "run-1",
    generation: 1,
    revision: 5,
    eventSeq: 5,
    evictedThroughSeq: 0,
    changedSections: ["tasks"],
    hasMore: false,
    nextAfterSeq: 5,
    events: [makeEvent(5)],
    tasks: [],
    ...overrides,
  };
}

function makeFakeTransport(initialBoard: WorkspaceSwarmBoardSummary | null) {
  let board = initialBoard;
  let fullCalls = 0;
  let changeCalls = 0;
  let recentCalls = 0;
  let subscribeCalls = 0;
  let unsubscribes = 0;
  const recentInputs: SwarmEventsInput[] = [];
  const changeInputs: SwarmChangesInput[] = [];

  let recentResponse: SwarmEventsOutput = makeEventsOutput({
    runId: initialBoard?.runId ?? null,
    generation: initialBoard?.generation ?? 1,
    revision: initialBoard?.revision ?? 0,
    eventSeq: initialBoard?.eventSeq ?? initialBoard?.revision ?? 0,
    events: [makeEvent(3), makeEvent(4)],
    hasMore: true,
    nextBeforeSeq: 3,
  });

  let customRecentHandler:
    | ((input: SwarmEventsInput) => Promise<SwarmEventsOutput>)
    | null = null;
  let customBoardHandler: (() => Promise<SwarmBoardDetailOutput>) | null = null;
  let customChangesHandler:
    | ((input: SwarmChangesInput) => Promise<SwarmChangesOutput>)
    | null = null;
  let subscribeError: Error | null = null;

  const activeSubs: Array<{
    onEvent: (event: SwarmUpdatesEvent) => void;
    onClosed?: (closed: { error?: Error }) => void;
    active: boolean;
  }> = [];

  const transport: SwarmActivityTransport = {
    async getBoardDetail() {
      fullCalls += 1;
      if (customBoardHandler) {
        return customBoardHandler();
      }
      return { ok: true, found: board !== null, board };
    },
    async getEvents(input) {
      recentCalls += 1;
      recentInputs.push(input);
      if (customRecentHandler) {
        return customRecentHandler(input);
      }
      if (input.beforeSeq === 3) {
        return makeEventsOutput({
          runId: board?.runId ?? null,
          generation: board?.generation ?? 1,
          revision: board?.revision ?? 0,
          eventSeq: board?.eventSeq ?? board?.revision ?? 0,
          events: [makeEvent(1), makeEvent(2)],
          hasMore: false,
          nextBeforeSeq: null,
        });
      }
      return recentResponse;
    },
    async getChanges(input) {
      changeCalls += 1;
      changeInputs.push(input);
      if (customChangesHandler) {
        return customChangesHandler(input);
      }
      return makeChangesOutput({
        runId: board?.runId ?? null,
        generation: board?.generation ?? 1,
        revision: (board?.revision ?? 0) + 1,
        eventSeq: input.afterSeq + 1,
        nextAfterSeq: input.afterSeq + 1,
        events: [makeEvent(input.afterSeq + 1, { taskId: "t-2" })],
        tasks: board?.tasks ?? [],
        counts: board?.counts,
      });
    },
    subscribeUpdates(_input, onEvent, options) {
      subscribeCalls += 1;
      if (subscribeError) {
        throw subscribeError;
      }
      const record = { onEvent, onClosed: options?.onClosed, active: true };
      activeSubs.push(record);
      return () => {
        if (record.active) {
          record.active = false;
          unsubscribes += 1;
        }
      };
    },
  };

  return {
    transport,
    setBoard(next: WorkspaceSwarmBoardSummary | null) {
      board = next;
    },
    setRecentResponse(next: SwarmEventsOutput) {
      recentResponse = next;
    },
    setRecentHandler(
      fn: ((input: SwarmEventsInput) => Promise<SwarmEventsOutput>) | null,
    ) {
      customRecentHandler = fn;
    },
    setBoardHandler(fn: (() => Promise<SwarmBoardDetailOutput>) | null) {
      customBoardHandler = fn;
    },
    setChangesHandler(
      fn: ((input: SwarmChangesInput) => Promise<SwarmChangesOutput>) | null,
    ) {
      customChangesHandler = fn;
    },
    setSubscribeError(err: Error | null) {
      subscribeError = err;
    },
    emit(event: SwarmUpdatesEvent) {
      for (const sub of [...activeSubs]) {
        if (sub.active) {
          sub.onEvent(event);
        }
      }
    },
    closeStream(error?: Error) {
      for (const sub of [...activeSubs]) {
        if (sub.active) {
          sub.active = false;
          sub.onClosed?.({ error });
        }
      }
    },
    getRecentInputs: () => recentInputs,
    getChangeInputs: () => changeInputs,
    stats: () => ({
      fullCalls,
      changeCalls,
      recentCalls,
      subscribeCalls,
      unsubscribes,
      activeSubCount: activeSubs.filter((s) => s.active).length,
    }),
  };
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe("swarm-dashboard-model (v0.18.0 Wave 2B + Fix Wave 4B)", () => {
  it("classifies responsive layouts cleanly across wide/medium/narrow breakpoints", () => {
    assert.equal(classifySwarmDashboardLayout(1000, false), "wide");
    assert.equal(classifySwarmDashboardLayout(720, false), "medium");
    assert.equal(classifySwarmDashboardLayout(480, false), "narrow");
    assert.equal(classifySwarmDashboardLayout(1200, true), "narrow");
  });

  it("groups tasks into active/blocked/pending/done buckets with accurate counts", () => {
    const grouped = groupDashboardTasks([
      makeTask({ taskId: "a", status: "in_progress" }),
      makeTask({ taskId: "b", status: "claimed" }),
      makeTask({ taskId: "c", status: "blocked" }),
      makeTask({ taskId: "d", status: "pending" }),
      makeTask({ taskId: "e", status: "done" }),
      makeTask({ taskId: "f", status: "failed" }),
    ]);

    assert.deepEqual(
      grouped.active.map((t) => t.taskId),
      ["a", "b"],
    );
    assert.deepEqual(
      grouped.blocked.map((t) => t.taskId),
      ["c"],
    );
    assert.deepEqual(
      grouped.pending.map((t) => t.taskId),
      ["d"],
    );
    assert.deepEqual(
      grouped.done.map((t) => t.taskId),
      ["e", "f"],
    );
    assert.deepEqual(grouped.counts, {
      all: 6,
      active: 2,
      blocked: 1,
      pending: 1,
      done: 2,
    });
  });

  it("P2-10: builds fixed-length operationId that passes swarmBriefDecisionInputSchema even with 240-char runId", () => {
    const longRunId = `run-${"a".repeat(236)}`;
    assert.equal(longRunId.length, 240);

    const board = makeBoard({ runId: longRunId });
    assert.equal(isSwarmBriefPendingConfirmation(board.brief), true);

    const opId = createSwarmBriefOperationId(
      longRunId,
      3,
      "confirm",
      1_700_000_000_000,
    );
    assert.ok(
      opId.length <= 96,
      `operationId must be short fixed length, got ${opId.length}`,
    );

    const confirmInput = buildSwarmBriefDecisionInput({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      board,
      decision: "confirm",
    });
    assert.ok(confirmInput);
    assert.equal(confirmInput.decision, "confirm");
    assert.equal(confirmInput.expectedVersion, 4);
    assert.equal(confirmInput.briefVersion, 1);
    assert.ok(confirmInput.operationId.length <= 96);

    const parsed = swarmBriefDecisionInputSchema.safeParse(confirmInput);
    assert.equal(parsed.success, true);

    const confirmedBoard = makeBoard({
      brief: { ...board.brief!, status: "confirmed" },
    });
    assert.equal(isSwarmBriefPendingConfirmation(confirmedBoard.brief), false);
  });

  it("P2-3: classifies same-(revision, eventSeq) capacity/watchdog drift as incremental rather than ignore", () => {
    const board = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 4,
      eventSeq: 4,
      watchdog: {
        evaluatedAtMs: 1_700_000_000_000,
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
    });

    assert.equal(
      classifySwarmUpdateEvent(board, {
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 4,
        eventSeq: 4,
        status: "active",
        reason: "board",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 5,
        totalReserved: 1,
        updatedAtMs: 1_000,
      }),
      "ignore",
    );

    // Same (revision, eventSeq) but totalAvailableSlots changed -> incremental!
    assert.equal(
      classifySwarmUpdateEvent(board, {
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 4,
        eventSeq: 4,
        status: "active",
        reason: "capacity",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 3,
        totalReserved: 2,
        updatedAtMs: 2_000,
      }),
      "incremental",
    );

    // Same (revision, eventSeq) but watchdog warningCount changed -> incremental!
    assert.equal(
      classifySwarmUpdateEvent(board, {
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        revision: 4,
        eventSeq: 4,
        status: "active",
        reason: "watchdog",
        warningCount: 2,
        errorCount: 0,
        totalAvailableSlots: 5,
        totalReserved: 1,
        updatedAtMs: 2_000,
      }),
      "incremental",
    );

    // Generation changed -> full_refresh
    assert.equal(
      classifySwarmUpdateEvent(board, {
        rootCommanderId: "cmd-1",
        runId: "run-2",
        generation: 2,
        revision: 1,
        eventSeq: 1,
        status: "active",
        reason: "board",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: 5,
        totalReserved: 0,
        updatedAtMs: 2_000,
      }),
      "full_refresh",
    );
  });

  it("P2-4: computeDashboardTaskScrollY accumulates column & container offsets and returns null when unmeasured", () => {
    const columnY = new Map([
      ["active" as const, 20],
      ["done" as const, 480],
    ]);
    const taskListY = new Map([
      ["active" as const, 36],
      ["done" as const, 36],
    ]);
    const taskOffsets = new Map([
      ["t-1", { group: "active" as const, y: 12 }],
      ["t-3", { group: "done" as const, y: 84 }],
    ]);

    assert.equal(
      computeDashboardTaskScrollY("t-3", {
        layoutMode: "wide",
        wideSplitY: 120,
        wideMainY: 10,
        taskBoardY: 0,
        columnsGridY: 60,
        columnYByGroup: columnY,
        taskListYByGroup: taskListY,
        taskOffsetById: taskOffsets,
      }),
      120 + 10 + 0 + 60 + 480 + 36 + 84,
    );

    assert.equal(
      computeDashboardTaskScrollY("t-3", {
        layoutMode: "narrow",
        wideSplitY: 120,
        wideMainY: 10,
        taskBoardY: 140,
        columnsGridY: 50,
        columnYByGroup: columnY,
        taskListYByGroup: taskListY,
        taskOffsetById: taskOffsets,
      }),
      140 + 50 + 480 + 36 + 84,
    );

    assert.equal(
      computeDashboardTaskScrollY("t-missing", {
        layoutMode: "wide",
        wideSplitY: 120,
        wideMainY: 10,
        taskBoardY: 0,
        columnsGridY: 60,
        columnYByGroup: columnY,
        taskListYByGroup: taskListY,
        taskOffsetById: taskOffsets,
      }),
      null,
    );
  });

  it("P2-5: matchesFocusedContract matches exact (contractKey, version) and does not highlight sibling versions", () => {
    assert.equal(
      matchesFocusedContract(
        { contractKey: "auth-api", version: 2 },
        { contractKey: "auth-api", version: 2 },
      ),
      true,
    );
    assert.equal(
      matchesFocusedContract(
        { contractKey: "auth-api", version: 1 },
        { contractKey: "auth-api", version: 2 },
      ),
      false,
    );
    assert.equal(
      matchesFocusedContract(
        { contractKey: "auth-api", version: 1 },
        { contractKey: "auth-api", version: null },
      ),
      true,
    );
    assert.equal(
      matchesFocusedContract({ contractKey: "auth-api", version: 1 }, null),
      false,
    );
  });

  it("filters events by taskId and kind cleanly", () => {
    const events = [
      makeEvent(1, { taskId: "t-1", kind: "status_changed" }),
      makeEvent(2, { taskId: "t-2", kind: "file_claimed" }),
      makeEvent(3, { taskId: "t-1", kind: "brief" }),
    ];

    assert.equal(
      filterSwarmEvents(events, { taskId: "t-1", kind: null }).length,
      2,
    );
    assert.equal(
      filterSwarmEvents(events, { taskId: null, kind: "file_claimed" })
        .length,
      1,
    );
    assert.equal(
      filterSwarmEvents(events, { taskId: "t-1", kind: "brief" }).length,
      1,
    );
  });

  it("P1-3: applySwarmChangesToBoard uses nextAfterSeq (not eventSeq) when hasMore=true", () => {
    const board = makeBoard({ revision: 4, eventSeq: 4 });
    const next = applySwarmChangesToBoard(
      board,
      makeChangesOutput({
        revision: 8,
        eventSeq: 12,
        hasMore: true,
        nextAfterSeq: 6,
        events: [makeEvent(5), makeEvent(6)],
      }),
    );
    assert.equal(next?.eventSeq, 6);
    assert.equal(next?.revision, 8);
  });
});

describe("SwarmActivityController (v0.18.0 Wave 2B + Fix Wave 4B)", () => {
  it("P1-2: survives React Strict Mode double-mount (setVisible true -> false -> true) cleanly", async () => {
    const fake = makeFakeTransport(makeBoard());
    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });

    // Strict Mode mount #1 -> cleanup -> remount #2
    ctrl.setVisible(true);
    ctrl.setVisible(false);
    ctrl.setVisible(true);
    await flushMicrotasks();

    const snap = ctrl.getSnapshot();
    assert.equal(snap.subscribed, true);
    assert.equal(snap.subscriptionState, "connected");
    assert.equal(snap.board?.runId, "run-1");
    assert.equal(fake.stats().activeSubCount, 1);

    await ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);

    ctrl.dispose();
  });

  it("P1-3: paginates multi-page getChanges via nextAfterSeq without skipping intermediate pages", async () => {
    const fake = makeFakeTransport(makeBoard({ revision: 4, eventSeq: 4 }));
    fake.setRecentResponse(
      makeEventsOutput({
        events: [makeEvent(3), makeEvent(4)],
        hasMore: false,
        nextBeforeSeq: null,
      }),
    );

    fake.setChangesHandler(async (input) => {
      if (input.afterSeq === 4) {
        return makeChangesOutput({
          revision: 10,
          eventSeq: 10,
          hasMore: true,
          nextAfterSeq: 6,
          events: [makeEvent(5), makeEvent(6)],
        });
      }
      if (input.afterSeq === 6) {
        return makeChangesOutput({
          revision: 10,
          eventSeq: 10,
          hasMore: true,
          nextAfterSeq: 8,
          events: [makeEvent(7), makeEvent(8)],
        });
      }
      return makeChangesOutput({
        revision: 10,
        eventSeq: 10,
        hasMore: false,
        nextAfterSeq: 10,
        events: [makeEvent(9), makeEvent(10)],
      });
    });

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();

    await ctrl.syncIncremental();
    await flushMicrotasks(14);

    assert.deepEqual(
      fake.getChangeInputs().map((c) => c.afterSeq),
      [4, 6, 8],
    );
    assert.deepEqual(
      ctrl.getSnapshot().events.map((e) => e.seq),
      [3, 4, 5, 6, 7, 8, 9, 10],
    );
    assert.equal(ctrl.getSnapshot().consumedSeq, 10);
    assert.equal(ctrl.getSnapshot().latestEventSeq, 10);

    ctrl.dispose();
  });

  it("P1-3: preserves queued full refresh priority when an incremental update arrives during in-flight sync", async () => {
    let resolveFirstChange: ((val: SwarmChangesOutput) => void) | null = null;
    const fake = makeFakeTransport(makeBoard({ revision: 4, eventSeq: 4 }));

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();
    const initialFullCalls = fake.stats().fullCalls;

    fake.setChangesHandler(
      () =>
        new Promise<SwarmChangesOutput>((resolve) => {
          resolveFirstChange = resolve;
        }),
    );

    const syncPromise = ctrl.syncIncremental();
    await flushMicrotasks();

    const fullRefreshPromise = ctrl.refreshFull();
    fake.emit({
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      revision: 6,
      eventSeq: 6,
      status: "active",
      reason: "board",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: 5,
      totalReserved: 0,
      updatedAtMs: 3_000,
    });

    fake.setChangesHandler(null);
    resolveFirstChange!(
      makeChangesOutput({
        revision: 5,
        eventSeq: 5,
        hasMore: false,
        nextAfterSeq: 5,
        events: [makeEvent(5)],
      }),
    );

    await Promise.all([syncPromise, fullRefreshPromise]);
    await flushMicrotasks();

    assert.ok(fake.stats().fullCalls > initialFullCalls);

    ctrl.dispose();
  });

  it("P1-4: loadFull catches up from board_detail baseline and never mixes prior-generation events into a new run", async () => {
    const run1Board = makeBoard({
      runId: "run-1",
      generation: 1,
      revision: 4,
      eventSeq: 4,
    });
    const run2Board = makeBoard({
      runId: "run-2",
      generation: 2,
      revision: 2,
      eventSeq: 2,
      tasks: [makeTask({ taskId: "t-new", status: "in_progress" })],
    });

    const fake = makeFakeTransport(run1Board);
    fake.setRecentResponse(
      makeEventsOutput({
        runId: "run-1",
        generation: 1,
        events: [
          makeEvent(3, { summary: "run1-ev3" }),
          makeEvent(4, { summary: "run1-ev4" }),
        ],
        hasMore: false,
        nextBeforeSeq: null,
      }),
    );

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().board?.runId, "run-1");

    fake.setBoard(run2Board);
    fake.setRecentResponse(
      makeEventsOutput({
        runId: "run-2",
        generation: 2,
        revision: 4,
        eventSeq: 4,
        events: [
          makeEvent(1, { taskId: "t-new", summary: "run2-ev1" }),
          makeEvent(2, { taskId: "t-new", summary: "run2-ev2" }),
          makeEvent(3, { taskId: "t-new", summary: "run2-ev3" }),
          makeEvent(4, { taskId: "t-new", summary: "run2-ev4" }),
        ],
        hasMore: false,
        nextBeforeSeq: null,
      }),
    );
    fake.setChangesHandler(async (input) => {
      assert.equal(input.afterSeq, 2);
      return makeChangesOutput({
        runId: "run-2",
        generation: 2,
        revision: 4,
        eventSeq: 4,
        hasMore: false,
        nextAfterSeq: 4,
        tasks: [makeTask({ taskId: "t-new", status: "done" })],
        events: [
          makeEvent(3, { taskId: "t-new", summary: "run2-ev3" }),
          makeEvent(4, { taskId: "t-new", summary: "run2-ev4" }),
        ],
      });
    });

    await ctrl.refreshFull();
    await flushMicrotasks();

    const snap = ctrl.getSnapshot();
    assert.equal(snap.board?.runId, "run-2");
    assert.equal(snap.board?.generation, 2);
    assert.equal(snap.board?.revision, 4);
    assert.equal(snap.board?.tasks[0]?.status, "done");
    assert.equal(snap.consumedSeq, 4);
    assert.ok(
      snap.events.every((e) => (e.summary ?? "").startsWith("run2-")),
      "no run-1 events may mix into run-2",
    );

    ctrl.dispose();
  });

  it("P1-5: Brief receipt validates (runId, generation, revision), does not advance consumedSeq, and catches up audit + cancel status", async () => {
    const fake = makeFakeTransport(
      makeBoard({ revision: 4, eventSeq: 4, status: "active" }),
    );
    fake.setRecentResponse(
      makeEventsOutput({
        events: [makeEvent(3), makeEvent(4)],
        hasMore: false,
        nextBeforeSeq: null,
      }),
    );

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();

    assert.equal(ctrl.getSnapshot().consumedSeq, 4);

    // 1. Mismatched runId/generation or stale revision MUST be rejected!
    ctrl.applyExternalBoardPatch({
      runId: "run-OTHER",
      generation: 1,
      revision: 99,
      eventSeq: 99,
      brief: { ...makeBoard().brief!, status: "confirmed" },
    });
    assert.equal(ctrl.getSnapshot().board?.brief?.status, "pending");

    ctrl.applyExternalBoardPatch({
      runId: "run-1",
      generation: 1,
      revision: 3, // stale revision (< 4)
      eventSeq: 6,
      brief: { ...makeBoard().brief!, status: "confirmed" },
    });
    assert.equal(ctrl.getSnapshot().board?.brief?.status, "pending");

    // 2. Valid cancel receipt updates brief & revision, sets latestEventSeq=6,
    //    but MUST keep consumedSeq=4 so audit events #5 and #6 are NOT skipped!
    ctrl.applyExternalBoardPatch({
      runId: "run-1",
      generation: 1,
      revision: 5,
      eventSeq: 6,
      brief: null,
    });
    assert.equal(ctrl.getSnapshot().board?.brief, null);
    assert.equal(ctrl.getSnapshot().consumedSeq, 4);
    assert.equal(ctrl.getSnapshot().latestEventSeq, 6);

    // 3. Subsequent syncIncremental fetches from afterSeq=4, gets brief + run_status_changed (runStatus: completed),
    //    and transitions empty cancelled run from active -> completed!
    fake.setChangesHandler(async (input) => {
      assert.equal(input.afterSeq, 4);
      return makeChangesOutput({
        runId: "run-1",
        generation: 1,
        revision: 6,
        eventSeq: 6,
        hasMore: false,
        nextAfterSeq: 6,
        events: [
          makeEvent(5, { kind: "brief", summary: "Brief cancelled" }),
          makeEvent(6, {
            kind: "run_status_changed",
            runStatus: "completed",
            summary: "Run completed",
          }),
        ],
      });
    });

    await ctrl.syncIncremental();
    await flushMicrotasks();

    const snap = ctrl.getSnapshot();
    assert.equal(snap.board?.status, "completed");
    assert.equal(snap.consumedSeq, 6);
    assert.ok(snap.events.some((e) => e.kind === "brief"));
    assert.ok(snap.events.some((e) => e.kind === "run_status_changed"));

    ctrl.dispose();
  });

  it("P1-7: tracks honest subscriptionState, auto-reconnects on onClosed with catch-up, and re-subscribes on manual refreshFull", async () => {
    const timers: Array<{ fn: () => void; delay: number }> = [];
    const fake = makeFakeTransport(makeBoard({ revision: 4, eventSeq: 4 }));

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
      reconnectDelaysMs: [100, 200],
      timers: {
        setTimeout: (fn, delay) => {
          timers.push({ fn, delay });
          return timers.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      },
    });

    assert.equal(ctrl.getSnapshot().subscriptionState, "disconnected");

    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
    assert.equal(ctrl.getSnapshot().subscribed, true);

    // 1. Stream drops -> immediately honest "disconnected" + schedules bounded single-shot timer
    fake.closeStream();
    assert.equal(ctrl.getSnapshot().subscribed, false);
    assert.equal(ctrl.getSnapshot().subscriptionState, "disconnected");
    assert.equal(timers.length, 1);

    // 2. Timer fires -> re-subscribes AND catches up incrementally from consumedSeq!
    const changesBeforeReconnect = fake.stats().changeCalls;
    timers.shift()!.fn();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
    assert.equal(ctrl.getSnapshot().subscribed, true);
    assert.ok(fake.stats().changeCalls > changesBeforeReconnect);

    // 3. Exhaust reconnect attempts -> remains honest "disconnected"
    fake.setSubscribeError(new Error("host offline"));
    fake.closeStream();
    while (timers.length > 0) {
      timers.shift()!.fn();
      await flushMicrotasks();
    }
    assert.equal(ctrl.getSnapshot().subscriptionState, "disconnected");
    assert.equal(ctrl.getSnapshot().subscribed, false);

    // 4. Host recovers; manual refreshFull() MUST re-establish subscription!
    fake.setSubscribeError(null);
    await ctrl.refreshFull();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().subscriptionState, "connected");
    assert.equal(ctrl.getSnapshot().subscribed, true);

    ctrl.dispose();
  });

  it("P2-1: loadOlder uses independent history token so concurrent live incremental sync never leaves loadingOlder stuck", async () => {
    let resolveOlder: ((out: SwarmEventsOutput) => void) | null = null;
    const fake = makeFakeTransport(makeBoard({ revision: 4, eventSeq: 4 }));

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();

    fake.setRecentHandler(
      () =>
        new Promise<SwarmEventsOutput>((resolve) => {
          resolveOlder = resolve;
        }),
    );

    const olderPromise = ctrl.loadOlder();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().loadingOlder, true);

    // Live incremental sync runs while loadOlder is in flight!
    await ctrl.syncIncremental();
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().consumedSeq, 5);

    resolveOlder!(
      makeEventsOutput({
        eventSeq: 5,
        events: [makeEvent(1), makeEvent(2)],
        hasMore: false,
        nextBeforeSeq: null,
      }),
    );
    await olderPromise;
    await flushMicrotasks();

    const snap = ctrl.getSnapshot();
    assert.equal(snap.loadingOlder, false);
    assert.deepEqual(
      snap.events.map((e) => e.seq),
      [1, 2, 3, 4, 5],
    );

    ctrl.dispose();
  });

  it("P2-2: filtered loadOlder keeps unfiltered server cursor so clearing filter never loses intermediate events", async () => {
    const fake = makeFakeTransport(makeBoard({ revision: 4, eventSeq: 4 }));

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();

    ctrl.setFilter({ taskId: "t-2" });
    assert.equal(ctrl.getSnapshot().filteredEvents.length, 0);

    await ctrl.loadOlder();
    await flushMicrotasks();

    const lastInput = fake.getRecentInputs()[fake.getRecentInputs().length - 1]!;
    assert.equal(lastInput.beforeSeq, 3);
    assert.equal(lastInput.taskId, undefined);
    assert.equal(lastInput.kind, undefined);

    ctrl.setFilter({ taskId: null });
    assert.deepEqual(
      ctrl.getSnapshot().filteredEvents.map((e) => e.seq),
      [1, 2, 3, 4],
    );

    ctrl.dispose();
  });

  it("P2-3: incremental empty-events page applies evictedThroughSeq and prunes evicted events", async () => {
    const fake = makeFakeTransport(makeBoard({ revision: 4, eventSeq: 4 }));
    fake.setRecentResponse(
      makeEventsOutput({
        events: [makeEvent(1), makeEvent(2), makeEvent(3), makeEvent(4)],
        hasMore: false,
        nextBeforeSeq: null,
      }),
    );

    const ctrl = new SwarmActivityController({
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      transport: fake.transport,
    });
    ctrl.setVisible(true);
    await flushMicrotasks();
    assert.equal(ctrl.getSnapshot().events.length, 4);

    fake.setChangesHandler(async () =>
      makeChangesOutput({
        revision: 4,
        eventSeq: 4,
        evictedThroughSeq: 2,
        hasMore: false,
        nextAfterSeq: 4,
        events: [],
      }),
    );

    await ctrl.syncIncremental();
    await flushMicrotasks();

    const snap = ctrl.getSnapshot();
    assert.equal(snap.evictedThroughSeq, 2);
    assert.deepEqual(
      snap.events.map((e) => e.seq),
      [3, 4],
    );

    ctrl.dispose();
  });

  it("P1-1: removes global mutable client singletons from stores and binds per-contribution instances in index.client.tsx", () => {
    const activityStoreSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-activity-store.ts"),
      "utf8",
    );
    const badgeStoreSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "workspace-badge-store.ts"),
      "utf8",
    );
    const entrySrc = fs.readFileSync(
      path.join(REPO_ROOT, "index.client.tsx"),
      "utf8",
    );

    assert.doesNotMatch(activityStoreSrc, /bindSwarmActivityClient/);
    assert.doesNotMatch(activityStoreSrc, /boundActivityClient/);
    assert.doesNotMatch(badgeStoreSrc, /bindWorkspaceBadgeClient/);
    assert.doesNotMatch(badgeStoreSrc, /disposeAllWorkspaceBadgeStores/);
    assert.match(entrySrc, /createWorkspaceBadgeRegistry/);
    assert.match(entrySrc, /createSwarmDashboardPanel/);
    assert.match(entrySrc, /createWorkspaceTeamBadgeItem/);
  });
});
