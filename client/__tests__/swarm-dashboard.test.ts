import assert from "node:assert/strict";
import { createUseTranslation } from "./helpers/app.ts";
import { sampleWorkspace } from "./helpers/samples.ts";
import { afterEach, describe, it } from "node:test";
import {
  settle as flushDashMicrotasks, createRenderer, createTestTheme, createVNode as createDashVNode, findNodeByTestId, collectNodesByPredicate,
  act, press, textContent,
  type VNode as DashVNode, type VChild as DashVChild,
} from "./helpers/renderer.ts";
import {
  swarmBriefDecisionInputSchema,
  swarmPoolDecideInputSchema,
  swarmPoolDetailInputSchema,
  swarmPoolDetailOutputSchema,
  swarmPoolMutateInputSchema,
  SwarmPoolProjectionSchema,
  type SwarmBoardDetailInput,
  type SwarmBoardDetailOutput,
  type SwarmChangesInput,
  type SwarmChangesOutput,
  type SwarmDashboardProjectionV1,
  type SwarmEventsInput,
  type SwarmEventsOutput,
  type SwarmPoolDecideInput,
  type SwarmPoolDecideOutput,
  type SwarmPoolDetailInput,
  type SwarmPoolDetailOutput,
  type SwarmPoolMutateInput,
  type SwarmPoolMutateOutput,
  type SwarmPoolProjection,
  type SwarmTaskParticipantSummary,
  type SwarmUpdatesEvent,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import type { SwarmEvent } from "../../shared/swarm-events.ts";
import { createSwarmDashboardPresenceRegistry } from "../settings-layout-model.ts";
import {
  buildSwarmActivityScopeKey,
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
});

// ---------------------------------------------------------------------------
// v0.20.0 Fix Wave 7B: Real-component React + RN virtual-tree regression tests
// Covers R3-2-P1-2 (SwarmCollaborationView file claims), R3-2-P2-1
// (SwarmDashboardPanel commit-phase useLayoutEffect presence cleanup before
// passive effects), and R3-2-P2-2 (narrow Overview contract deep-link & Board
// jump pending scroll on layout ready).
// ---------------------------------------------------------------------------

const {
  state: dashHarness, load, expandTree: expandDashTree,
  readComponents: readDashComponents, unmount: unmountDashboard, onNextLayout,
} = createRenderer();
const collaborationModule = load<{ SwarmCollaborationView: (props: Record<string, unknown>) => DashVNode }>(
  "swarm-collaboration.tsx",
);
const dashboardModule = load<{ SwarmDashboardPanel: (props: Record<string, unknown>) => DashVNode }>(
  "swarm-dashboard.tsx",
);

describe("v0.20.0 Fix Wave 7B: Round 3 #2 real-component regressions", () => {
  it("R3-2-P1-2: SwarmCollaborationView renders static non-interactive label for file claim owner absent from v1 directory with 0 openAgent calls, and uses resolved v1 workspaceId for present navigable owner", () => {
    unmountDashboard();

    const openAgentCalls: Array<{ agentId: string }> = [];
    const openWorkspaceCalls: Array<{ workspaceId: string }> = [];
    const dashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: "run-1",
      generation: 1,
      revision: 5,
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
          agentWorkspaceId: "ws-live-dir",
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

    const board = makeBoard({
      runId: "run-1",
      generation: 1,
      status: "active",
      revision: 5,
      tasks: [
        makeTask({ taskId: "task-1", ownerAgentId: "agent-removed" }),
        makeTask({ taskId: "task-2", ownerAgentId: "agent-live" }),
      ],
      fileClaims: [
        {
          path: "src/removed.ts",
          ownerAgentId: "agent-removed",
          ownerRoleId: "backend",
          taskId: "task-1",
          workspaceId: "ws-1",
          isolation: "inherit",
          claimedAtMs: 1_000,
        },
        {
          path: "src/live.ts",
          ownerAgentId: "agent-live",
          ownerRoleId: "frontend",
          taskId: "task-2",
          workspaceId: "ws-stale-claim",
          isolation: "worktree",
          claimedAtMs: 1_000,
        },
      ],
      contracts: [],
      recentMessages: [],
      brief: null,
    });

    const tree = expandDashTree(
      createDashVNode(collaborationModule.SwarmCollaborationView, {
        board,
        currentWorkspaceId: "ws-1",
        agentLabelById: new Map([
          ["agent-removed", "Removed Backend"],
          ["agent-live", "Live Frontend"],
        ]),
        dashboard,
        directoryRevoked: false,
        navigation: {
          openAgent: (opts: { agentId: string }) => {
            openAgentCalls.push(opts);
          },
          openWorkspace: (opts: { workspaceId: string }) => {
            openWorkspaceCalls.push(opts);
          },
        },
        theme: createTestTheme(),
      }),
      "collab-root",
      {},
    );

    // 1. Removed owner MUST render as static View (NOT Pressable, NO accessibilityRole="button")
    const staticOwnerNode = findNodeByTestId(
      tree,
      "swarm-claim-owner-static-task-1-src/removed.ts",
    );
    assert.ok(
      staticOwnerNode,
      "missing v1 directory claim owner must render static non-interactive badge",
    );
    assert.equal(staticOwnerNode.type, "View");
    assert.notEqual(staticOwnerNode.props.accessibilityRole, "button");
    assert.equal(
      findNodeByTestId(tree, "swarm-claim-owner-link-task-1-src/removed.ts"),
      null,
    );
    const pressablesForRemoved = collectNodesByPredicate(
      staticOwnerNode,
      (n) => n.type === "Pressable",
    );
    assert.equal(pressablesForRemoved.length, 0);
    assert.equal(openAgentCalls.length, 0);

    // 2. Live navigable owner renders Pressable and invokes openAgent({ agentId: "agent-live" })
    const liveOwnerNode = findNodeByTestId(
      tree,
      "swarm-claim-owner-link-task-2-src/live.ts",
    );
    assert.ok(liveOwnerNode, "live v1 directory claim owner should render Pressable");
    assert.equal(liveOwnerNode.type, "Pressable");
    assert.equal(liveOwnerNode.props.accessibilityRole, "button");
    (liveOwnerNode.props.onPress as () => void)();
    assert.deepEqual(openAgentCalls, [{ agentId: "agent-live" }]);

    // 3. Cross-workspace openWorkspace fallback uses v1 directory workspaceId ("ws-live-dir"), NOT stale claim.workspaceId ("ws-stale-claim")
    unmountDashboard();
    const fallbackTree = expandDashTree(
      createDashVNode(collaborationModule.SwarmCollaborationView, {
        board,
        currentWorkspaceId: "ws-1",
        agentLabelById: new Map([
          ["agent-removed", "Removed Backend"],
          ["agent-live", "Live Frontend"],
        ]),
        dashboard,
        directoryRevoked: false,
        navigation: {
          openWorkspace: (opts: { workspaceId: string }) => {
            openWorkspaceCalls.push(opts);
          },
        },
        theme: createTestTheme(),
      }),
      "collab-fallback-root",
      {},
    );
    const fallbackLiveNode = findNodeByTestId(
      fallbackTree,
      "swarm-claim-owner-link-task-2-src/live.ts",
    );
    assert.ok(fallbackLiveNode);
    (fallbackLiveNode.props.onPress as () => void)();
    assert.deepEqual(openWorkspaceCalls, [{ workspaceId: "ws-live-dir" }]);
  });

  it("R3-2-P2-1: SwarmDashboardPanel synchronously unregisters scope A from shared presence registry during commit-phase useLayoutEffect BEFORE passive useEffect runs on scope switch and unmount", async () => {
    unmountDashboard();
    dashHarness.tabStateStore.clear();
    dashHarness.windowDimensions = { width: 1200, height: 800 };

    const presenceRegistry = createSwarmDashboardPresenceRegistry();
    const pendingMeasurements: Array<
      (x: number, y: number, w: number, h: number) => void
    > = [];
    let measureMode: "immediate" | "pending" = "immediate";

    const rootViewMock = {
      measureInWindow(
        cb: (x: number, y: number, w: number, h: number) => void,
      ) {
        if (measureMode === "immediate") {
          cb(600, 40, 520, 760);
        } else {
          pendingMeasurements.push(cb);
        }
      },
    };

    const transport: SwarmActivityTransport = {
      async getBoardDetail() {
        return { ok: true, found: false, board: null, dashboard: null };
      },
      async getEvents() {
        return {
          ok: true,
          runId: "r",
          generation: 1,
          revision: 0,
          eventSeq: 0,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: 0,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges() {
        return {
          ok: true,
          runId: "r",
          generation: 1,
          revision: 0,
          eventSeq: 0,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: 0,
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

    dashHarness.rpcHandler = async (_def, input) => {
      const ws = (input as { workspaceId?: string })?.workspaceId;
      const cmdId = ws === "ws-A" ? "cmd-A" : "cmd-B";
      return {
        workspaceId: ws ?? "ws-A",
        activeCommanderId: cmdId,
        dashboardVersion: 1,
        agents: [
          {
            agentId: cmdId,
            role: "commander",
            swarmRootCommanderId: cmdId,
          },
        ],
      };
    };

    let currentProps: Record<string, unknown> = {
      workspaceId: "ws-A",
      params: { agentId: "cmd-A", rootCommanderId: "cmd-A" },
      revision: 0,
      tab: { id: "tab-1" },
      theme: createTestTheme(),
      host: { id: "host-1" },
      layout: { compact: false },
      navigation: {},
      transport,
      presenceRegistry,
    };

    const renderPanel = (props: Record<string, unknown>) => {
      const tree = expandDashTree(
        createDashVNode(dashboardModule.SwarmDashboardPanel, props),
        "dash-root",
        {
          onRootViewRef: (refObj) => {
            refObj.current = rootViewMock;
          },
        },
      );
      return tree;
    };

    // 1. Mount scope A -> commit layout effects + passive effects -> A registered at x=600
    renderPanel(currentProps);
    await flushDashMicrotasks();
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-A").length, 1);
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-A")[0]?.rect?.x, 600);
    assert.equal(
      presenceRegistry.getWorkspaceEntries("ws-A")[0]?.rootCommanderId,
      "cmd-A",
    );

    // 2. Switch to scope B (with B's measureInWindow pending, NOT completed yet).
    // Check presence from the following sibling’s layout effect, before passive effects.
    measureMode = "pending";
    currentProps = {
      ...currentProps,
      workspaceId: "ws-B",
      params: { agentId: "cmd-B", rootCommanderId: "cmd-B" },
    };
    const publishedBeforeMeasurement: number[] = [];
    const unsubscribe = presenceRegistry.subscribe(() => {
      for (const { rect } of presenceRegistry.getWorkspaceEntries("ws-B")) {
        if (rect) publishedBeforeMeasurement.push(rect.x);
      }
    });
    let checkedSwitch = false;
    onNextLayout(() => {
      // CRITICAL ASSERTION (R3-2-P2-1): BEFORE passive useEffect runs, scope A's
      // stale entry MUST already be unregistered and NOT visible under A or B!
      assert.equal(
        presenceRegistry.getWorkspaceEntries("ws-A").length,
        0,
        "scope A presence entry must be synchronously unregistered during commit useLayoutEffect before passive effects run",
      );
      assert.equal(
        presenceRegistry.getWorkspaceEntries("ws-B").length,
        0,
        "scope B must not inherit scope A's cached rect before B finishes measuring",
      );
      checkedSwitch = true;
    });
    renderPanel(currentProps);
    assert.ok(checkedSwitch);

    // Complete B's measurement after passive effects -> B registers at x=120
    await flushDashMicrotasks();
    unsubscribe();
    assert.deepEqual(publishedBeforeMeasurement, []);
    assert.ok(pendingMeasurements.length >= 1);
    pendingMeasurements[pendingMeasurements.length - 1]!(120, 40, 520, 760);
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-B").length, 1);
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-B")[0]?.rect?.x, 120);

    // 3. Observe the deletion commit before passive cleanups.
    let checkedUnmount = false;
    onNextLayout(() => {
      assert.equal(
        presenceRegistry.getWorkspaceEntries("ws-B").length,
        0,
        "unmount must synchronously unregister presence entry in commit-phase useLayoutEffect before passive effects",
      );
      checkedUnmount = true;
    });
    unmountDashboard();
    assert.ok(checkedUnmount);
  });

  it("R3-2-P2-2: narrow Overview contract deep-link scrolls outer ScrollView to exact summed Y offset once collaboration and contract card layouts report", async () => {
    unmountDashboard();
    dashHarness.tabStateStore.clear();
    dashHarness.windowDimensions = { width: 420, height: 780 };

    const scrollCalls: Array<{ y: number; animated?: boolean }> = [];
    const scrollViewMock = {
      scrollTo(opts: { y: number; animated?: boolean }) {
        scrollCalls.push(opts);
      },
    };

    const board = makeBoard({
      runId: "run-narrow",
      generation: 1,
      status: "active",
      revision: 3,
      eventSeq: 3,
      tasks: [
        makeTask({ taskId: "task-1", title: "Task 1", status: "in_progress" }),
        makeTask({ taskId: "task-2", title: "Task 2", status: "in_progress" }),
        makeTask({ taskId: "task-3", title: "Task 3", status: "pending" }),
      ],
      contracts: [
        {
          contractKey: "auth-api",
          version: 1,
          status: "accepted",
          breaking: false,
          summary: "Auth v1",
          taskId: "task-1",
          updatedAtMs: 1_000,
        },
        {
          contractKey: "payments-api",
          version: 2,
          status: "proposed",
          breaking: true,
          summary: "Payments v2",
          taskId: "task-2",
          updatedAtMs: 2_000,
        },
      ],
      fileClaims: [],
      recentMessages: [],
      brief: null,
    });

    const dashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-narrow",
      runId: "run-narrow",
      generation: 1,
      revision: 3,
      directoryComplete: true,
      truncated: false,
      membersTotal: 1,
      otherAgentsTotal: 0,
      members: [
        {
          agentId: "cmd-narrow",
          roleId: "commander",
          roleKind: "commander",
          parentAgentId: null,
          taskId: null,
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-narrow",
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

    const transport: SwarmActivityTransport = {
      async getBoardDetail() {
        return { ok: true, found: true, board, dashboard };
      },
      async getEvents() {
        return {
          ok: true,
          runId: "run-narrow",
          generation: 1,
          revision: 3,
          eventSeq: 3,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: 3,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges() {
        return {
          ok: true,
          runId: "run-narrow",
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
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
      subscribeDirectoryUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    dashHarness.rpcHandler = async () => ({
      workspaceId: "ws-narrow",
      activeCommanderId: "cmd-narrow",
      dashboardVersion: 1,
      agents: [
        {
          agentId: "cmd-narrow",
          role: "commander",
          swarmRootCommanderId: "cmd-narrow",
        },
      ],
    });

    // Start on the Board tab, then arrive via contract deep-link to Overview -> Collaboration
    dashHarness.tabStateStore.set("tab-1", {
      version: 2,
      activeTab: "board",
      sideRailTab: "activity",
      taskFilter: "all",
      doneExpanded: false,
    });

    const props: Record<string, unknown> = {
      workspaceId: "ws-narrow",
      params: {
        agentId: "cmd-narrow",
        rootCommanderId: "cmd-narrow",
        contractKey: "payments-api",
        contractVersion: 2,
      },
      revision: 1,
      tab: { id: "tab-1" },
      theme: createTestTheme(),
      host: { id: "host-1" },
      layout: { compact: true },
      navigation: {},
      transport,
    };

    let latestTree: DashVChild = null;
    const renderAndFlush = async () => {
      for (let pass = 0; pass < 4; pass += 1) {
        latestTree = expandDashTree(
          createDashVNode(dashboardModule.SwarmDashboardPanel, props),
          "dash-narrow-root",
          {
            onScrollViewRef: (refObj) => {
              refObj.current = scrollViewMock;
            },
          },
        );
        await flushDashMicrotasks();
      }
    };

    await renderAndFlush();

    // Verify retarget switched to Overview + Collaboration and mounted the target contract card
    const narrowContainer = findNodeByTestId(
      latestTree,
      "swarm-overview-narrow-container",
    );
    const sidePanels = findNodeByTestId(
      latestTree,
      "swarm-overview-side-panels",
    );
    const collabWrap = findNodeByTestId(
      latestTree,
      "swarm-overview-collaboration-wrap",
    );
    const contractsSection = findNodeByTestId(
      latestTree,
      "swarm-collaboration-contracts-section",
    );
    const contractsList = findNodeByTestId(
      latestTree,
      "swarm-collaboration-contracts-list",
    );
    const targetCard = findNodeByTestId(
      latestTree,
      "swarm-contract-card-payments-api-v2",
    );

    assert.ok(narrowContainer, "narrow Overview container must be mounted");
    assert.ok(sidePanels, "Overview side panels must be mounted");
    assert.ok(collabWrap, "Collaboration wrapper must be mounted");
    assert.ok(contractsSection, "Contracts section must be mounted");
    assert.ok(contractsList, "Contracts list must be mounted");
    assert.ok(targetCard, "Target contract card payments-api v2 must be mounted");
    assert.equal(
      scrollCalls.length,
      0,
      "scroll must wait until all required layout offsets are reported",
    );

    // Fire layouts out of order (child card BEFORE parent containers!) to verify order-independence
    (targetCard.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 96 } },
    });
    (contractsList.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 28 } },
    });
    (contractsSection.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 130 } },
    });
    (collabWrap.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 44 } },
    });
    (sidePanels.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 540 } },
    });
    assert.equal(
      scrollCalls.length,
      0,
      "still waiting for narrow Overview container offset",
    );

    // Final container reports layout -> outer ScrollView scrolls to exact summed Y offset!
    (narrowContainer.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 120 } },
    });

    const expectedY = 120 + 540 + 44 + 130 + 28 + 96 - 16;
    assert.deepEqual(scrollCalls, [{ y: expectedY, animated: true }]);

    // Subsequent layout jitter after consumption does NOT scroll again
    (narrowContainer.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 124 } },
    });
    assert.equal(scrollCalls.length, 1);

    // Clean unmount
    unmountDashboard();
  });
});

describe("v0.20.0 Fix Wave 8B: Round 4 #2 real-component regressions", () => {
  it("R4-2-P1-2: SwarmCollaborationView fails closed (static label, 0 openAgent) on v1 server when dashboard is null, and keeps legacy fallback when isLegacyServer=true", () => {
    unmountDashboard();

    const board = makeBoard({
      runId: "run-null-dash",
      generation: 1,
      status: "active",
      revision: 3,
      tasks: [makeTask({ taskId: "task-1", ownerAgentId: "agent-claimant" })],
      fileClaims: [
        {
          path: "src/api.ts",
          ownerAgentId: "agent-claimant",
          ownerRoleId: "backend",
          taskId: "task-1",
          workspaceId: "ws-1",
          isolation: "inherit",
          claimedAtMs: 1_000,
        },
      ],
      contracts: [],
      recentMessages: [],
      brief: null,
    });

    // 1. v1 server (isLegacyServer: false) with dashboard: null -> static label, 0 openAgent
    const v1OpenCalls: Array<{ agentId: string }> = [];
    const v1Tree = expandDashTree(
      createDashVNode(collaborationModule.SwarmCollaborationView, {
        board,
        currentWorkspaceId: "ws-1",
        agentLabelById: new Map([["agent-claimant", "Backend Agent"]]),
        agentDisplayPartsById: new Map(),
        dashboard: null,
        directoryRevoked: false,
        isLegacyServer: false,
        navigation: {
          openAgent: (arg: { agentId: string }) => v1OpenCalls.push(arg),
          openWorkspace: () => {},
        },
        theme: createTestTheme(),
      }),
      "collab-r4-v1",
      {},
    );

    const v1StaticNode = findNodeByTestId(
      v1Tree,
      "swarm-claim-owner-static-task-1-src/api.ts",
    );
    const v1LinkNode = findNodeByTestId(
      v1Tree,
      "swarm-claim-owner-link-task-1-src/api.ts",
    );
    assert.ok(
      v1StaticNode,
      "v1 server with dashboard=null must render claim owner as static View",
    );
    assert.equal(v1StaticNode.type, "View");
    assert.equal(
      v1LinkNode,
      null,
      "v1 server with dashboard=null must NOT render clickable Pressable link",
    );
    assert.equal(v1OpenCalls.length, 0);

    // 2. Legacy server (isLegacyServer: true) with dashboard: null -> clickable link works
    const legacyOpenCalls: Array<{ agentId: string }> = [];
    const legacyTree = expandDashTree(
      createDashVNode(collaborationModule.SwarmCollaborationView, {
        board,
        currentWorkspaceId: "ws-1",
        agentLabelById: new Map([["agent-claimant", "Backend Agent"]]),
        agentDisplayPartsById: new Map(),
        dashboard: null,
        directoryRevoked: false,
        isLegacyServer: true,
        navigation: {
          openAgent: (arg: { agentId: string }) => legacyOpenCalls.push(arg),
          openWorkspace: () => {},
        },
        theme: createTestTheme(),
      }),
      "collab-r4-legacy",
      {},
    );

    const legacyLinkNode = findNodeByTestId(
      legacyTree,
      "swarm-claim-owner-link-task-1-src/api.ts",
    );
    assert.ok(
      legacyLinkNode,
      "legacy server with dashboard=null must keep clickable claim owner link",
    );
    assert.equal(legacyLinkNode.type, "Pressable");
    (legacyLinkNode.props.onPress as () => void)();
    assert.deepEqual(legacyOpenCalls, [{ agentId: "agent-claimant" }]);
  });

  it("R4-2-P2-1: leaving Overview or Collaboration cancels pending contract scroll (0 scrollTo on return), while fresh Board -> Contract jump still scrolls accurately to Y=942", async () => {
    unmountDashboard();
    dashHarness.tabStateStore.clear();
    dashHarness.windowDimensions = { width: 640, height: 900 };

    const scrollCalls: Array<{ y: number; animated?: boolean }> = [];
    const scrollViewMock = {
      scrollTo(opts: { y: number; animated?: boolean }) {
        scrollCalls.push(opts);
      },
    };

    const board = makeBoard({
      runId: "run-p2-1",
      generation: 1,
      status: "active",
      revision: 3,
      tasks: [makeTask({ taskId: "task-1", ownerAgentId: "cmd-p2-1" })],
      fileClaims: [],
      contracts: [
        {
          contractKey: "payments-api",
          version: 2,
          status: "proposed",
          breaking: true,
          summary: "Payments v2",
          taskId: "task-1",
          updatedAtMs: 2_000,
        },
      ],
      recentMessages: [],
      brief: null,
    });

    const dashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-p2-1",
      runId: "run-p2-1",
      generation: 1,
      revision: 3,
      directoryComplete: true,
      truncated: false,
      membersTotal: 1,
      otherAgentsTotal: 0,
      members: [
        {
          agentId: "cmd-p2-1",
          roleId: "commander",
          roleKind: "commander",
          parentAgentId: null,
          taskId: null,
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-p2-1",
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

    const transport: SwarmActivityTransport = {
      async getBoardDetail() {
        return { ok: true, found: true, board, dashboard };
      },
      async getEvents() {
        return {
          ok: true,
          runId: "run-p2-1",
          generation: 1,
          revision: 3,
          eventSeq: 3,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: 3,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges() {
        return {
          ok: true,
          runId: "run-p2-1",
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
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
      subscribeDirectoryUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    dashHarness.rpcHandler = async () => ({
      workspaceId: "ws-p2-1",
      activeCommanderId: "cmd-p2-1",
      dashboardVersion: 1,
      agents: [
        {
          agentId: "cmd-p2-1",
          role: "commander",
          swarmRootCommanderId: "cmd-p2-1",
        },
      ],
    });

    dashHarness.tabStateStore.set("tab-1", {
      version: 2,
      activeTab: "overview",
      sideRailTab: "collaboration",
      taskFilter: "all",
      doneExpanded: false,
    });

    const props: Record<string, unknown> = {
      workspaceId: "ws-p2-1",
      params: {
        agentId: "cmd-p2-1",
        rootCommanderId: "cmd-p2-1",
        contractKey: "payments-api",
        contractVersion: 2,
      },
      revision: 1,
      tab: { id: "tab-1" },
      theme: createTestTheme(),
      host: { id: "host-1" },
      layout: { compact: true },
      navigation: {},
      transport,
    };

    let latestTree: DashVChild = null;
    const renderAndFlush = async () => {
      for (let pass = 0; pass < 4; pass += 1) {
        latestTree = expandDashTree(
          createDashVNode(dashboardModule.SwarmDashboardPanel, props),
          "dash-p2-1-root",
          {
            onScrollViewRef: (refObj) => {
              refObj.current = scrollViewMock;
            },
          },
        );
        await flushDashMicrotasks();
      }
    };

    const fireAllContractLayouts = (tree: DashVChild) => {
      const narrow = findNodeByTestId(tree, "swarm-overview-narrow-container");
      const side = findNodeByTestId(tree, "swarm-overview-side-panels");
      const collab = findNodeByTestId(tree, "swarm-overview-collaboration-wrap");
      const section = findNodeByTestId(
        tree,
        "swarm-collaboration-contracts-section",
      );
      const list = findNodeByTestId(tree, "swarm-collaboration-contracts-list");
      const card = findNodeByTestId(tree, "swarm-contract-card-payments-api-v2");
      assert.ok(narrow && side && collab && section && list && card);
      (card.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 96 } },
      });
      (list.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 28 } },
      });
      (section.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 130 } },
      });
      (collab.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 44 } },
      });
      (side.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 540 } },
      });
      (narrow.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 120 } },
      });
    };

    const findTabPressableByKey = (
      node: DashVChild,
      targetKey: string,
    ): DashVNode | null => {
      if (!node || typeof node !== "object") return null;
      if (node.type === "Pressable" && node.props.key === targetKey) {
        return node;
      }
      for (const child of node.children) {
        const hit = findTabPressableByKey(child, targetKey);
        if (hit) return hit;
      }
      return null;
    };

    const findTabPressableContainingText = (
      node: DashVChild,
      needle: string,
    ): DashVNode | null => {
      const collectText = (n: DashVChild): string => {
        if (typeof n === "string" || typeof n === "number") return String(n);
        if (!n || typeof n !== "object") return "";
        return n.children.map(collectText).join("");
      };
      if (!node || typeof node !== "object") return null;
      if (
        node.type === "Pressable" &&
        node.props.accessibilityRole === "tab" &&
        collectText(node).includes(needle)
      ) {
        return node;
      }
      for (const child of node.children) {
        const hit = findTabPressableContainingText(child, needle);
        if (hit) return hit;
      }
      return null;
    };

    // 1. Deep-link arms pending contract scroll; BEFORE layouts arrive, user clicks Graph tab
    await renderAndFlush();
    assert.equal(scrollCalls.length, 0);

    const graphTabBtn = findTabPressableByKey(latestTree, "tab-graph");
    assert.ok(graphTabBtn, "Graph tab button must be rendered");
    (graphTabBtn.props.onPress as () => void)();
    await renderAndFlush();

    // User clicks back to Overview and all layouts arrive -> pending scroll was cancelled -> 0 scrollTo!
    const overviewTabBtn = findTabPressableByKey(latestTree, "tab-overview");
    assert.ok(overviewTabBtn, "Overview tab button must be rendered");
    (overviewTabBtn.props.onPress as () => void)();
    await renderAndFlush();
    fireAllContractLayouts(latestTree);
    assert.equal(
      scrollCalls.length,
      0,
      "switching away to Graph before measurement must cancel pending contract scroll",
    );

    // 2. Also verify switching away from collaboration sub-tab to Activity BEFORE measurement cancels pending scroll
    // Reset Overview layout measurements by toggling via Graph -> Overview (simulating fresh unmeasured mount)
    (findTabPressableByKey(latestTree, "tab-graph")!.props.onPress as () => void)();
    await renderAndFlush();
    (findTabPressableByKey(latestTree, "tab-overview")!.props.onPress as () => void)();
    await renderAndFlush();

    props.revision = 2;
    await renderAndFlush();
    assert.equal(scrollCalls.length, 0, "must wait for layouts before scrolling");
    const activityTabBtn = findTabPressableContainingText(
      latestTree,
      "dashboard.tabActivity",
    );
    assert.ok(activityTabBtn, "Activity segment tab button must be rendered");
    (activityTabBtn.props.onPress as () => void)();
    await renderAndFlush();

    const collabTabBtn = findTabPressableContainingText(
      latestTree,
      "dashboard.tabCollaboration",
    );
    assert.ok(collabTabBtn, "Collaboration segment tab button must be rendered");
    (collabTabBtn.props.onPress as () => void)();
    await renderAndFlush();
    fireAllContractLayouts(latestTree);
    assert.equal(
      scrollCalls.length,
      0,
      "switching sideRailTab away from collaboration before measurement must cancel pending contract scroll",
    );

    // 3. Jumping into Overview + Collaboration from Board still executes scrollTo({ y: 942 })
    const boardTabBtn = findTabPressableByKey(latestTree, "tab-board");
    assert.ok(boardTabBtn, "Board tab button must be rendered");
    (boardTabBtn.props.onPress as () => void)();
    await renderAndFlush();

    props.revision = 3;
    await renderAndFlush();
    fireAllContractLayouts(latestTree);
    assert.deepEqual(scrollCalls, [{ y: 942, animated: true }]);

    unmountDashboard();
  });

  it("R4-2-P2-2: switching Run A -> Run B with identical dimensions remounts scope-keyed Overview measurement subtree, discards stale Run A onLayout, and accurately scrolls Run B contract deep-link", async () => {
    unmountDashboard();
    dashHarness.tabStateStore.clear();
    dashHarness.windowDimensions = { width: 640, height: 900 };

    const scrollCalls: Array<{ y: number; animated?: boolean }> = [];
    const scrollViewMock = {
      scrollTo(opts: { y: number; animated?: boolean }) {
        scrollCalls.push(opts);
      },
    };

    const makeRunFixture = (
      runId: string,
      wsId: string,
      cmdId: string,
      contractKey: string,
      contractVersion: number,
    ) => {
      const board = makeBoard({
        runId,
        generation: 1,
        status: "active",
        revision: 3,
        tasks: [makeTask({ taskId: `${runId}-t1`, ownerAgentId: cmdId })],
        fileClaims: [],
        contracts: [
          {
            contractKey,
            version: contractVersion,
            status: "proposed",
            breaking: false,
            summary: `${contractKey} v${contractVersion}`,
            taskId: `${runId}-t1`,
            updatedAtMs: 2_000,
          },
        ],
        recentMessages: [],
        brief: null,
      });
      const dashboard: SwarmDashboardProjectionV1 = {
        version: 1,
        rootCommanderId: cmdId,
        runId,
        generation: 1,
        revision: 3,
        directoryComplete: true,
        truncated: false,
        membersTotal: 1,
        otherAgentsTotal: 0,
        members: [
          {
            agentId: cmdId,
            roleId: "commander",
            roleKind: "commander",
            parentAgentId: null,
            taskId: null,
            status: "running",
            pendingWakeup: false,
            agentWorkspaceId: wsId,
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
      return { board, dashboard };
    };

    const runA = makeRunFixture("run-a", "ws-a", "cmd-a", "payments-api", 2);
    const runB = makeRunFixture("run-b", "ws-b", "cmd-b", "billing-api", 1);

    const transport: SwarmActivityTransport = {
      async getBoardDetail(input) {
        const chosen = input.workspaceId === "ws-b" ? runB : runA;
        return {
          ok: true,
          found: true,
          board: chosen.board,
          dashboard: chosen.dashboard,
        };
      },
      async getEvents(input) {
        const runId = input.workspaceId === "ws-b" ? "run-b" : "run-a";
        return {
          ok: true,
          runId,
          generation: 1,
          revision: 3,
          eventSeq: 3,
          evictedThroughSeq: 0,
          events: [],
          nextAfterSeq: 3,
          nextBeforeSeq: null,
          hasMore: false,
          needsResync: false,
        };
      },
      async getChanges(input) {
        const runId = input.workspaceId === "ws-b" ? "run-b" : "run-a";
        return {
          ok: true,
          runId,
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
        };
      },
      subscribeUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
      subscribeDirectoryUpdates() {
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    };

    dashHarness.rpcHandler = async (_def, input) => {
      const wsId = (input as { workspaceId?: string } | undefined)?.workspaceId ?? "ws-a";
      const cmdId = wsId === "ws-b" ? "cmd-b" : "cmd-a";
      return {
        workspaceId: wsId,
        activeCommanderId: cmdId,
        dashboardVersion: 1,
        agents: [
          {
            agentId: cmdId,
            role: "commander",
            swarmRootCommanderId: cmdId,
          },
        ],
      };
    };

    dashHarness.tabStateStore.set("tab-1", {
      version: 2,
      activeTab: "overview",
      sideRailTab: "collaboration",
      taskFilter: "all",
      doneExpanded: false,
    });

    const props: Record<string, unknown> = {
      workspaceId: "ws-a",
      params: {
        agentId: "cmd-a",
        rootCommanderId: "cmd-a",
        contractKey: "payments-api",
        contractVersion: 2,
      },
      revision: 1,
      tab: { id: "tab-1" },
      theme: createTestTheme(),
      host: { id: "host-1" },
      layout: { compact: true },
      navigation: {},
      transport,
    };

    let latestTree: DashVChild = null;
    const renderAndFlush = async () => {
      for (let pass = 0; pass < 4; pass += 1) {
        latestTree = expandDashTree(
          createDashVNode(dashboardModule.SwarmDashboardPanel, props),
          "dash-p2-2-root",
          {
            onScrollViewRef: (refObj) => {
              refObj.current = scrollViewMock;
            },
          },
        );
        await flushDashMicrotasks();
      }
    };

    // 1. Run A deep-link scrolls accurately
    await renderAndFlush();
    const narrowA = findNodeByTestId(latestTree, "swarm-overview-narrow-container");
    const sideA = findNodeByTestId(latestTree, "swarm-overview-side-panels");
    const collabA = findNodeByTestId(latestTree, "swarm-overview-collaboration-wrap");
    const sectionA = findNodeByTestId(latestTree, "swarm-collaboration-contracts-section");
    const listA = findNodeByTestId(latestTree, "swarm-collaboration-contracts-list");
    const cardA = findNodeByTestId(latestTree, "swarm-contract-card-payments-api-v2");
    assert.ok(narrowA && sideA && collabA && sectionA && listA && cardA);
    const keyNarrowA = narrowA.props.key;
    const keySideA = sideA.props.key;
    const keyCollabA = collabA.props.key;

    (cardA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 96 } },
    });
    (listA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 28 } },
    });
    (sectionA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 130 } },
    });
    (collabA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 44 } },
    });
    (sideA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 540 } },
    });
    (narrowA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 120 } },
    });
    assert.deepEqual(scrollCalls, [{ y: 942, animated: true }]);

    // 2. Switch to Run B (identical dimensions!) with second contract deep-link
    props.workspaceId = "ws-b";
    props.params = {
      agentId: "cmd-b",
      rootCommanderId: "cmd-b",
      contractKey: "billing-api",
      contractVersion: 1,
    };
    props.revision = 2;
    await renderAndFlush();

    const narrowB = findNodeByTestId(latestTree, "swarm-overview-narrow-container");
    const sideB = findNodeByTestId(latestTree, "swarm-overview-side-panels");
    const collabB = findNodeByTestId(latestTree, "swarm-overview-collaboration-wrap");
    const sectionB = findNodeByTestId(latestTree, "swarm-collaboration-contracts-section");
    const listB = findNodeByTestId(latestTree, "swarm-collaboration-contracts-list");
    const cardB = findNodeByTestId(latestTree, "swarm-contract-card-billing-api-v1");
    assert.ok(narrowB && sideB && collabB && sectionB && listB && cardB);

    // Keys MUST change with scopeKey so RN mounts fresh nodes and re-dispatches onLayout even with identical dimensions
    assert.notEqual(narrowB.props.key, keyNarrowA);
    assert.notEqual(sideB.props.key, keySideA);
    assert.notEqual(collabB.props.key, keyCollabA);

    // Late stale onLayout from Run A's unmounting nodes MUST be discarded
    (narrowA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 9999 } },
    });
    (sideA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 9999 } },
    });
    (collabA.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 9999 } },
    });
    assert.equal(scrollCalls.length, 1, "stale Run A layouts must not trigger scroll");

    // Fresh Run B nodes fire identical-dimension layouts -> Run B deep-link scrolls accurately!
    (cardB.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 96 } },
    });
    (listB.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 28 } },
    });
    (sectionB.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 130 } },
    });
    (collabB.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 44 } },
    });
    (sideB.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 540 } },
    });
    (narrowB.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
      nativeEvent: { layout: { y: 120 } },
    });

    assert.deepEqual(scrollCalls, [
      { y: 942, animated: true },
      { y: 942, animated: true },
    ]);

    unmountDashboard();
  });
});

// ---------------------------------------------------------------------------
// v0.22.0 W4C: the worker pool on the four pages
// ---------------------------------------------------------------------------

const EMPTY_POOL_QUEUE: SwarmPoolProjection["queueSummary"] = {
  ready: 0,
  waitingDependency: 0,
  waitingResource: 0,
  waitingRoleCapacity: 0,
  waitingApproval: 0,
  pendingProposals: 0,
};

/** The pool fields, which sit directly on a board next to its tasks. */
function makePool(
  overrides: Partial<SwarmPoolProjection> = {},
): SwarmPoolProjection {
  return SwarmPoolProjectionSchema.parse({
    poolProjectionVersion: 1,
    // Differs from the board revision (4) and from every task version, so that
    // a write that names the wrong version fails its test.
    poolVersion: 7,
    desiredByRole: { backend: 2 },
    workerSummaries: [],
    queueSummary: EMPTY_POOL_QUEUE,
    ...overrides,
  });
}

function makePoolWorker(
  id: string,
  state: SwarmPoolProjection["workerSummaries"][number]["state"],
): SwarmPoolProjection["workerSummaries"][number] {
  const holdsTask = state === "assigned" || state === "working";
  return {
    workerId: `worker-${id}`,
    agentId: `a-${id}`,
    roleId: "backend",
    provider: "claude",
    workspaceId: "ws-1",
    state,
    currentClaimId: holdsTask ? `claim-${id}` : null,
    currentTaskId: holdsTask ? "t-1" : null,
    completedCount: 0,
    lastActiveAtMs: 1_700_000_000_000,
    idleSinceMs: null,
    retireRequested: false,
  };
}

/** A worker that can't start until the user approves its permissions. */
function makeWaitingPoolWorker(
  id: string,
): SwarmPoolProjection["workerSummaries"][number] {
  return {
    ...makePoolWorker(id, "provisioning"),
    pauseReason: "MODE_CEILING_UNVERIFIED",
  };
}

/** One worker still at work, and two that have stopped on the same task. */
function makePartlyStoppedPool(): SwarmPoolProjection {
  return makePool({
    workerSummaries: [
      { ...makePoolWorker("1", "working"), pauseReason: "turn_failed" },
      makePoolWorker("2", "working"),
      // Its session is not in the directory anymore.
      { ...makePoolWorker("gone", "working"), pauseReason: "closed" },
    ],
  });
}

function makeParticipant(
  id: string,
  overrides: Partial<SwarmTaskParticipantSummary> = {},
): SwarmTaskParticipantSummary {
  return {
    claimId: `claim-${id}`,
    workerId: `worker-${id}`,
    agentId: `a-${id}`,
    roleId: "backend",
    workspaceId: "ws-1",
    status: "in_progress",
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

/** The directory lists the commander, `a-1`, and `a-2`. */
function makePoolDashboard(
  overrides: Partial<SwarmDashboardProjectionV1> = {},
): SwarmDashboardProjectionV1 {
  return {
    version: 1,
    rootCommanderId: "cmd-1",
    runId: "run-1",
    generation: 1,
    revision: 4,
    directoryComplete: true,
    truncated: false,
    membersTotal: 3,
    otherAgentsTotal: 0,
    members: (["cmd-1", "a-1", "a-2"] as const).map((agentId) => ({
      agentId,
      roleId: agentId === "cmd-1" ? "commander" : "backend",
      roleKind: agentId === "cmd-1" ? "commander" : "worker",
      parentAgentId: null,
      taskId: null,
      status: "running",
      pendingWakeup: false,
      agentWorkspaceId: agentId === "a-2" ? "ws-2" : "ws-1",
      navigable: true,
    })),
    otherAgents: [],
    messageRoutes: [],
    graph: {
      edges: [],
      rootAnnouncementCount: 0,
      retainedMessageCount: 0,
      evictedThroughRevision: 0,
      edgesTruncated: false,
    },
    ...overrides,
  };
}

function collectDashText(node: DashVChild): string {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node !== "object") return String(node);
  return node.children.map(collectDashText).join("");
}

function flattenDashStyle(style: unknown): Record<string, unknown> {
  return Array.isArray(style)
    ? Object.assign({}, ...style.map(flattenDashStyle))
    : { ...(style as Record<string, unknown> | null) };
}

function unmountDash(): void {
  unmountDashboard();
}

interface PoolDashboardOptions {
  readonly board?: Partial<WorkspaceSwarmBoardSummary>;
  readonly dashboard?: Partial<SwarmDashboardProjectionV1>;
  readonly events?: readonly SwarmEvent[];
  readonly workspaceState?: Record<string, unknown>;
  readonly transport?: Partial<SwarmActivityTransport>;
  /** The actions Paseo provides. By default it can open sessions, as in `openedAgents`. */
  readonly navigation?: Record<string, unknown>;
  readonly tab?: "overview" | "board" | "members" | "graph";
  readonly compact?: boolean;
}

/**
 * Opens the real panel on a fake server. Set the fields of `server` to decide
 * what the next request returns. Every action renders the panel again.
 */
async function openPoolDashboard({
  board,
  dashboard,
  events = [],
  workspaceState = { poolProjectionVersion: 1 },
  transport,
  navigation,
  tab = "overview",
  compact = false,
}: PoolDashboardOptions = {}) {
  unmountDash();
  dashHarness.toastCalls = [];
  dashHarness.layoutOpenCalls = [];
  dashHarness.tabStateStore.set("tab-1", {
    version: 2,
    activeTab: tab,
    sideRailTab: "collaboration",
    taskFilter: "all",
    doneExpanded: false,
  });
  dashHarness.rpcHandler = async () => ({
    workspaceId: "ws-1",
    activeCommanderId: "cmd-1",
    dashboardVersion: 1,
    agents: [
      { agentId: "cmd-1", role: "commander", swarmRootCommanderId: "cmd-1" },
    ],
    ...workspaceState,
  });

  const server = {
    board: makeBoard({ brief: null, ...makePool(), ...board }),
    dashboard: makePoolDashboard(dashboard),
    changes: {} as Partial<SwarmChangesOutput>,
    mutate: async (): Promise<SwarmPoolMutateOutput> => ({
      ok: true,
      mode: "applied",
    }),
    decide: async (): Promise<SwarmPoolDecideOutput> => ({
      ok: true,
      mode: "applied",
    }),
    detail: async (): Promise<SwarmPoolDetailOutput> => ({
      ok: false,
      taskId: "t-1",
      claimMode: "exclusive",
      participants: [],
      participations: [],
    }),
  };
  const sent = {
    board: [] as SwarmBoardDetailInput[],
    mutate: [] as SwarmPoolMutateInput[],
    decide: [] as SwarmPoolDecideInput[],
    detail: [] as SwarmPoolDetailInput[],
  };
  const page = () => ({
    ok: true,
    runId: server.board.runId,
    generation: server.board.generation,
    revision: server.board.revision,
    eventSeq: server.board.eventSeq ?? 0,
    evictedThroughSeq: 0,
    nextAfterSeq: server.board.eventSeq ?? 0,
    hasMore: false,
    needsResync: false,
  });
  const subscribe = () => Object.assign(() => {}, { ready: Promise.resolve() });
  const fakeTransport: SwarmActivityTransport = {
    async getBoardDetail(input) {
      sent.board.push(input);
      return {
        ok: true,
        found: true,
        board: server.board,
        dashboard: server.dashboard,
      };
    },
    async getEvents() {
      return { ...page(), events: [...events], nextBeforeSeq: null };
    },
    async getChanges() {
      return {
        ...page(),
        events: [],
        tasks: [],
        changedSections: [],
        ...server.changes,
      };
    },
    // Like the real server, these refuse input that breaks the contract.
    async mutatePool(input) {
      sent.mutate.push(input);
      swarmPoolMutateInputSchema.parse(input);
      return server.mutate();
    },
    async decidePool(input) {
      sent.decide.push(input);
      swarmPoolDecideInputSchema.parse(input);
      return server.decide();
    },
    async getPoolDetail(input) {
      sent.detail.push(input);
      swarmPoolDetailInputSchema.parse(input);
      return swarmPoolDetailOutputSchema.parse(await server.detail());
    },
    subscribeUpdates: subscribe,
    subscribeDirectoryUpdates: subscribe,
    ...transport,
  };

  const openedAgents: unknown[] = [];
  const scrolls: unknown[] = [];
  const scrollView = { scrollTo: (target: unknown) => scrolls.push(target) };
  const props = {
    workspaceId: "ws-1",
    params: { agentId: "cmd-1", rootCommanderId: "cmd-1" },
    revision: 1,
    tab: { id: "tab-1" },
    theme: createTestTheme(),
    host: { id: "host-1" },
    layout: { compact },
    navigation: navigation ?? {
      openAgent: (target: unknown) => openedAgents.push(target),
    },
    transport: fakeTransport,
  };

  let tree: DashVChild = null;
  const render = async (): Promise<void> => {
    for (let pass = 0; pass < 4; pass += 1) {
      tree = expandDashTree(
        createDashVNode(dashboardModule.SwarmDashboardPanel, props),
        "pool-dash",
        {
          onScrollViewRef: (ref) => {
            ref.current = scrollView;
          },
        },
      );
      await flushDashMicrotasks();
    }
  };

  const get = (testID: string): DashVNode => {
    const node = findNodeByTestId(tree, testID);
    assert.ok(node, `${testID} should be on the page`);
    return node;
  };
  const pressNode = async (node: DashVNode, name: string): Promise<void> => {
    assert.equal(node.type, "Pressable", `${name} should be a button`);
    assert.ok(!node.props.disabled, `${name} should be enabled`);
    (node.props.onPress as () => void)();
    await render();
  };

  await render();
  return {
    server,
    sent,
    openedAgents,
    scrolls,
    /** The props of the first component of each name on the page. */
    get components() {
      return readDashComponents();
    },
    render,
    get,
    has: (testID: string) => findNodeByTestId(tree, testID) !== null,
    text: (testID: string) => collectDashText(get(testID)),
    testIds: () =>
      collectNodesByPredicate(
        tree,
        (node) => typeof node.props.testID === "string",
      ).map((node) => String(node.props.testID)),
    press: (testID: string) => pressNode(get(testID), testID),
    /** Presses the first button or tab whose text starts with `label`. */
    async pressText(label: string) {
      const [node] = collectNodesByPredicate(
        tree,
        (candidate) =>
          candidate.type === "Pressable" &&
          collectDashText(candidate).startsWith(label),
      );
      assert.ok(node, `${label} should be on the page`);
      await pressNode(node, label);
    },
    async type(testID: string, value: string) {
      const node = get(testID);
      assert.equal(node.type, "TextInput");
      assert.notEqual(node.props.editable, false);
      (node.props.onChangeText as (text: string) => void)(value);
      await render();
    },
  };
}

type PoolDashboard = Awaited<ReturnType<typeof openPoolDashboard>>;

async function fillPoolDraft(ui: PoolDashboard, title: string): Promise<void> {
  await ui.press("swarm-overview-pool-enqueue");
  await ui.type("swarm-pool-draft-1-title", title);
  await ui.type("swarm-pool-draft-1-goal", `${title} works`);
}

describe("v0.22.0 W4C: worker pool on the four pages", () => {
  afterEach(unmountDash);

  it("asks for the pool only when the server offers version 1 of it", async () => {
    for (const [workspaceState, expected] of [
      [{ poolProjectionVersion: 1 }, 1],
      [{}, undefined],
      [{ poolProjectionVersion: 2 }, undefined],
    ] as const) {
      const ui = await openPoolDashboard({ workspaceState });
      assert.ok(ui.sent.board.length > 0);
      for (const input of ui.sent.board) {
        assert.equal(input.dashboardVersion, 1);
        assert.equal("poolProjectionVersion" in input, expected === 1);
        assert.equal(input.poolProjectionVersion, expected);
      }
      assert.equal(ui.has("swarm-overview-pool"), expected === 1);
    }
  });

  it("gives every view the pool of the store, never the older copy on the dashboard", async () => {
    const ui = await openPoolDashboard({
      dashboard: {
        ...makePool({ poolVersion: 3, desiredByRole: { backend: 9 } }),
        otherAgentsTotal: 1,
        otherAgents: [{ agentId: "guest", roleId: "qa", status: "idle", pendingWakeup: false,
          agentWorkspaceId: "ws-1", navigable: true }],
      },
      events: [makeEvent(3), makeEvent(4, { taskId: "t-2" })],
    });
    const pools = new Set<unknown>();
    const checkPool = (name: string): Record<string, unknown> => {
      const props = ui.components.get(name);
      assert.ok(props, `${name} should be on the page`);
      assert.equal((props.pool as SwarmPoolProjection)?.poolVersion, 7, name);
      pools.add(props.pool);
      return props;
    };

    checkPool("SwarmCollaborationView");
    await ui.pressText("dashboard.tabActivity");
    const { onChangeFilter } = checkPool("SwarmEventFeed");
    await flushDashMicrotasks(() => (onChangeFilter as (filter: { taskId: string }) => void)({ taskId: "t-2" }));
    await ui.render();
    for (const name of ["SwarmEventFeed", "SwarmEventDrawer"]) {
      const { events, allEvents, tasks } = checkPool(name);
      assert.deepEqual(
        (events as SwarmEvent[]).map(({ seq }) => seq),
        [4],
      );
      assert.deepEqual(
        (allEvents as SwarmEvent[]).map(({ seq }) => seq),
        [3, 4],
      );
      assert.deepEqual(tasks, ui.server.board.tasks);
    }

    await ui.pressText("dashboard.tabMessagesBoard");
    const messageBoard = checkPool("SwarmMessageBoard");
    assert.equal(messageBoard.scopeKey, buildSwarmActivityScopeKey({
      hostId: "host-1", workspaceId: "ws-1", rootCommanderId: "cmd-1", runId: "run-1", generation: 1,
    }));
    assert.equal((messageBoard.navigableByAgentId as Map<string, boolean>).get("guest"), true);
    assert.equal((messageBoard.roleKindByAgentId as Map<string, string>).get("cmd-1"), "commander");

    await ui.pressText("dashboard.tabMembers");
    const members = checkPool("SwarmMembersView");
    assert.equal(members.runId, "run-1");
    assert.equal(members.generation, 1);
    assert.equal(
      ui.text("swarm-pool-headcount"),
      'members.workerPool.headcount:{"actual":0,"target":2}',
    );

    await ui.pressText("dashboard.tabGraph");
    checkPool("SwarmGraph");
    assert.ok(ui.has("swarm-graph-relation-kinds"));

    assert.equal(pools.size, 1, "every view gets the same object");
  });

  it("sums up tasks, workers, and the queue on Overview, wide and narrow", async () => {
    const pool = makePool({
      desiredByRole: { backend: 3, frontend: 1 },
      workerSummaries: [
        makePoolWorker("1", "working"),
        makePoolWorker("2", "assigned"),
        makePoolWorker("3", "idle"),
        makePoolWorker("4", "blocked"),
      ],
      queueSummary: {
        ...EMPTY_POOL_QUEUE,
        ready: 2,
        waitingApproval: 1,
        pendingProposals: 1,
      },
    });
    const counts = {
      total: 9,
      pending: 3,
      claimed: 0,
      inProgress: 2,
      blocked: 1,
      done: 3,
      failed: 0,
      cancelled: 0,
    };
    for (const compact of [false, true]) {
      const ui = await openPoolDashboard({
        board: { ...pool, counts },
        compact,
      });
      assert.equal(ui.has("swarm-overview-narrow-container"), compact);
      assert.equal(
        ui.text("swarm-overview-pool-tasks"),
        [
          "overview.taskPoolTitle",
          'dashboard.overviewMetricsProgress:{"done":3,"total":9}',
          'dashboard.filterBlocked:{"count":1}',
          'dashboard.filterPending:{"count":3}',
        ].join(""),
      );
      assert.equal(
        ui.text("swarm-overview-pool-workers"),
        [
          "members.workerPool.title",
          'members.workerPool.target:{"count":4}',
          'members.workerPool.working:{"count":2}',
          'members.workerPool.idle:{"count":1}',
        ].join(""),
      );
      assert.equal(
        ui.text("swarm-overview-pool-queue"),
        'overview.queue.ready:{"count":2} · overview.queue.waitingApproval:{"count":1}',
      );
      assert.equal(
        ui.text("swarm-overview-pool-enqueue"),
        "pool.action.enqueue",
      );
      assert.equal(
        ui.text("swarm-overview-pool-scale"),
        "pool.action.scale_pool",
      );
      assert.equal(
        ui.text("swarm-overview-pool-approvals"),
        'pool.approval.title:{"count":1}',
      );
    }
  });

  it("points out stopped workers at the top of Overview, and leads to them on Members", async () => {
    for (const compact of [false, true]) {
      const ui = await openPoolDashboard({
        board: makePartlyStoppedPool(),
        compact,
      });
      assert.equal(
        ui.text("swarm-overview-stopped-workers"),
        'members.workerPool.stoppedTitle:{"count":2}',
      );
      const testIds = ui.testIds();
      assert.ok(
        testIds.indexOf("swarm-overview-stopped-workers") <
          testIds.indexOf("swarm-overview-pool"),
      );
      assert.equal(
        ui.text("swarm-overview-pool-workers"),
        [
          "members.workerPool.title",
          'members.workerPool.target:{"count":2}',
          'members.workerPool.working:{"count":1}',
          'members.workerPool.idle:{"count":0}',
          'members.workerPool.stopped:{"count":2}',
        ].join(""),
      );

      await ui.press("swarm-overview-stopped-workers");
      assert.deepEqual(ui.scrolls, [{ y: 0, animated: true }]);
      assert.deepEqual(
        ui
          .testIds()
          .filter((testID) => /^swarm-(?:member|pool-worker)-row-/.test(testID)),
        [
          "swarm-member-row-a-1",
          "swarm-pool-worker-row-worker-gone",
          "swarm-member-row-cmd-1",
          "swarm-member-row-a-2",
        ],
      );
    }
  });

  it("says nothing about stopped workers while there are none", async () => {
    const ui = await openPoolDashboard({
      board: makePool({
        workerSummaries: [
          { ...makePoolWorker("1", "working"), pauseReason: "circuit_breaker" },
          { ...makePoolWorker("2", "retiring"), pauseReason: "turn_failed" },
        ],
      }),
    });
    assert.ok(!ui.has("swarm-overview-stopped-workers"));
    assert.ok(!ui.has("swarm-task-stopped-t-1-worker-1"));
    assert.doesNotMatch(ui.text("swarm-overview-pool-workers"), /stopped/);
  });

  it("names the workers that have stopped on their task, and leads to each of them", async () => {
    const openOverview = () =>
      openPoolDashboard({
        board: {
          ...makePartlyStoppedPool(),
          tasks: [
            makeTask({
              taskId: "t-1",
              status: "in_progress",
              claimMode: "collaborative",
              participants: ["1", "2", "gone"].map((id) => makeParticipant(id)),
            }),
            makeTask({ taskId: "t-2" }),
          ],
        },
      });
    const ui = await openOverview();
    assert.deepEqual(
      ui
        .testIds()
        .filter((testID) => testID.startsWith("swarm-task-stopped-"))
        .map((testID) => [testID, ui.text(testID)]),
      [
        [
          "swarm-task-stopped-t-1-worker-1",
          'overview.taskWorkerStopped:{"worker":"backend · a-1"}' +
            "members.workerPool.pauseReason.turn_failed",
        ],
        [
          "swarm-task-stopped-t-1-worker-gone",
          'overview.taskWorkerStopped:{"worker":"backend · a-gone"}' +
            "members.workerPool.pauseReason.closed",
        ],
      ],
    );

    await ui.press("swarm-task-stopped-t-1-worker-1");
    const members = ui.components.get("SwarmMembersView");
    assert.equal(members?.focusedMemberId, "a-1");
    assert.equal(members?.scrollTargetMemberId, "a-1");

    // Without a member row to focus, the page opens at the top, where this one is listed.
    const again = await openOverview();
    await again.press("swarm-task-stopped-t-1-worker-gone");
    assert.deepEqual(again.scrolls, [{ y: 0, animated: true }]);
    assert.ok(again.has("swarm-pool-worker-stopped-worker-gone"));
  });

  it("tells the user to open a stopped worker's session only where Paseo can open it", async () => {
    const opened: unknown[] = [];
    const openAgent = (target: unknown) => opened.push(target);
    const openWorkspace = (target: unknown) => opened.push(target);
    for (const [id, navigation, session] of [
      // In another workspace, out of reach for the layout of this one.
      ["2", { openAgent }, { agentId: "a-2", serverId: "host-1" }],
      ["2", {}, null],
      ["2", { openWorkspace }, null],
      // In the workspace of the panel.
      ["1", {}, { panelId: "paseo/agent", params: { agentId: "a-1" } }],
    ] as const) {
      const ui = await openPoolDashboard({
        board: makePool({
          workerSummaries: [
            { ...makePoolWorker(id, "working"), pauseReason: "turn_failed" },
          ],
        }),
        navigation,
        tab: "members",
      });
      assert.equal(
        ui.text(`swarm-member-stopped-a-${id}`),
        "members.workerPool.pauseReason.turn_failed" +
          `members.workerPool.nextStep.${session ? "turn_failed" : "unreachable"}`,
      );
      const openButton = `swarm-member-open-a-${id}`;
      assert.equal(ui.has(openButton), session !== null);
      // The line that names the other workspace promises to open the session too.
      assert.equal(
        ui
          .text(`swarm-member-row-a-${id}`)
          .includes("members.crossWorkspaceOpenHint"),
        id === "2" && session !== null,
      );

      if (session) await ui.press(openButton);
      assert.deepEqual(
        [...opened.splice(0), ...dashHarness.layoutOpenCalls],
        session ? [session] : [],
      );
      assert.deepEqual(dashHarness.toastCalls, []);
    }
  });

  it("leaves the session button of any other worker as it was", async () => {
    const ui = await openPoolDashboard({
      board: makePool({ workerSummaries: [makePoolWorker("2", "working")] }),
      navigation: {},
      tab: "members",
    });
    assert.match(
      ui.text("swarm-member-row-a-2"),
      /members\.crossWorkspaceOpenHint/,
    );
    await ui.press("swarm-member-open-a-2");
    assert.deepEqual(dashHarness.toastCalls, [
      { message: "panel.ownerNavigationUnavailableToast", variant: "warning" },
    ]);
  });

  it("colors P9 as the most urgent priority and P0 as the least", async () => {
    const tasks = Array.from({ length: 10 }, (_, priority) =>
      makeTask({ taskId: `p-${priority}`, priority }),
    );
    const ui = await openPoolDashboard({ board: { tasks } });
    // Of the border, since text has the normal color where the accent can't be read.
    const muted = "#333";
    const accent = "#3b82f648";
    const warning = "#f59e0b48";
    const danger = "#ef444448";
    assert.deepEqual(
      tasks.map(({ taskId }) => {
        const badge = ui.get(`swarm-task-priority-${taskId}`);
        return [
          collectDashText(badge),
          flattenDashStyle(badge.props.style).borderColor,
        ];
      }),
      [
        ["P0", muted],
        ["P1", muted],
        ["P2", muted],
        ["P3", accent],
        ["P4", accent],
        ["P5", accent],
        ["P6", warning],
        ["P7", warning],
        ["P8", danger],
        ["P9", danger],
      ],
    );
  });

  it("says why a pending task waits, and only for pending tasks", async () => {
    const reasons = {
      ready: "#22c55e",
      waiting_dependency: "#999",
      waiting_resource: "#999",
      waiting_role_capacity: "#f59e0b",
      waiting_approval: "#f59e0b",
    } as const;
    const pendingReasons = Object.keys(reasons) as (keyof typeof reasons)[];
    const ui = await openPoolDashboard({
      board: {
        tasks: [
          ...pendingReasons.map((pendingReason) =>
            makeTask({ taskId: pendingReason, pendingReason }),
          ),
          makeTask({
            taskId: "running",
            status: "in_progress",
            pendingReason: "ready",
            priority: 9,
          }),
        ],
      },
    });
    for (const reason of pendingReasons) {
      const badge = ui.get(`swarm-task-pending-reason-${reason}`);
      const [label] = badge.children as DashVNode[];
      assert.equal(collectDashText(label), `pool.pendingReason.${reason}`);
      assert.equal(
        label.props.accessibilityHint,
        `pool.pendingReasonHint.${reason}`,
      );
      assert.equal(flattenDashStyle(label.props.style).color, reasons[reason]);
    }
    assert.ok(!ui.has("swarm-task-pending-reason-running"));
    assert.ok(!ui.has("swarm-task-priority-running"));
  });

  it("shows three participants, opens their sessions, and keeps unlisted agents static", async () => {
    const ui = await openPoolDashboard({
      board: {
        tasks: [
          makeTask({
            taskId: "t-9",
            status: "in_progress",
            claimMode: "collaborative",
            maxParticipants: 5,
            settlement: "quorum",
            quorum: 3,
            submittedCount: 1,
            participants: [
              makeParticipant("1"),
              makeParticipant("2", { workspaceId: "ws-2" }),
              makeParticipant("gone"),
              makeParticipant("4"),
              makeParticipant("5"),
            ],
          }),
        ],
      },
    });

    await ui.press("swarm-task-participant-claim-1");
    await ui.press("swarm-task-participant-claim-2");
    assert.deepEqual(ui.openedAgents, [
      { agentId: "a-1", serverId: "host-1" },
      { agentId: "a-2", serverId: "host-1" },
    ]);
    const unlisted = ui.get("swarm-task-participant-claim-gone");
    assert.equal(unlisted.type, "View");
    assert.equal(unlisted.props.onPress, undefined);
    assert.match(String(unlisted.props.accessibilityLabel), /a-gone/);

    assert.ok(!ui.has("swarm-task-participant-claim-4"));
    assert.equal(
      ui.text("swarm-task-participants-overflow-t-9"),
      'board.recipientsOverflowBadge:{"count":2}',
    );
    assert.equal(
      ui.text("swarm-task-participants-toggle-t-9"),
      'overview.participantCount:{"count":5,"max":5}',
    );
    assert.equal(
      ui.text("swarm-task-participants-progress-t-9"),
      'overview.quorumProgress:{"submitted":1,"quorum":3}',
    );
    // A collaborative task has participants instead of one owner.
    assert.ok(!ui.components.has("SwarmTaskOwnerLink"));
  });

  it("loads who delivered what on demand, late results included", async () => {
    const ui = await openPoolDashboard({
      board: {
        tasks: [
          makeTask({
            taskId: "t-9",
            status: "in_progress",
            attempt: 2,
            claimMode: "collaborative",
            maxParticipants: 2,
            settlement: "all",
            participants: [makeParticipant("1")],
          }),
        ],
      },
    });
    assert.deepEqual(ui.sent.detail, [], "nothing loads before it is opened");

    let reply!: (detail: SwarmPoolDetailOutput) => void;
    ui.server.detail = () =>
      new Promise((resolve) => {
        reply = resolve;
      });
    await ui.press("swarm-task-participants-toggle-t-9");
    assert.deepEqual(ui.sent.detail, [
      {
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        runId: "run-1",
        generation: 1,
        taskId: "t-9",
        includeLateProposals: true,
      },
    ]);
    assert.ok(
      ui.has("swarm-task-participation-claim-1"),
      "the participants of the board fill the wait",
    );
    assert.match(
      ui.text("swarm-task-participation-detail-t-9"),
      /events\.loadingOlderAction/,
    );

    reply({
      ok: true,
      taskId: "t-9",
      claimMode: "collaborative",
      settlement: "all",
      participants: [makeParticipant("1")],
      participations: [
        {
          ...makeParticipant("2"),
          status: "submitted",
          summary: "Parser split in two",
          taskAttempt: 1,
        },
      ],
      lateProposals: [
        {
          authorAgentId: "a-2",
          attempt: 2,
          status: "done",
          summary: "Benchmark numbers",
          createdAtMs: 1_700_000_000_000,
          revision: 12,
        },
      ],
    });
    await ui.render();
    assert.match(
      ui.text("swarm-task-participation-claim-2"),
      /Parser split in two/,
    );
    assert.equal(
      ui.text("swarm-task-participation-claim-2-attempt"),
      'dashboard.taskAttemptBadge:{"attempt":1}',
    );
    assert.ok(!ui.has("swarm-task-participation-claim-1-attempt"));
    assert.match(ui.text("swarm-task-late-result-12"), /Benchmark numbers/);
    const [icon, lateIcon] = [
      "swarm-task-participation-claim-2",
      "swarm-task-late-result-12",
    ].map(
      (testID) =>
        collectNodesByPredicate(
          ui.get(testID),
          ({ type }) => type === "Icon",
        )[0]?.props.name,
    );
    assert.equal(lateIcon, icon, "a late result shows its author's role");
    assert.ok(
      !ui.has("swarm-task-late-result-12-attempt"),
      "only earlier attempts need a label",
    );
    assert.doesNotMatch(
      ui.text("swarm-task-participation-detail-t-9"),
      /events\.loadingOlderAction/,
    );

    await ui.press("swarm-task-participants-toggle-t-9");
    assert.ok(!ui.has("swarm-task-participation-detail-t-9"));
    assert.equal(ui.sent.detail.length, 1, "closing loads nothing");
  });

  it("says in words why a participant left, and never repeats its status", async () => {
    const ui = await openPoolDashboard({
      board: {
        tasks: [makeTask({ taskId: "t-9", claimMode: "collaborative" })],
      },
    });
    const summaries = {
      "1": "REASSIGNED",
      "2": "DROPPED",
      "3": "CANCELLED",
      "4": "revoked",
      "5": "Out of time, half done",
    };
    ui.server.detail = async () => ({
      ok: true,
      taskId: "t-9",
      claimMode: "collaborative",
      participants: [],
      participations: Object.entries(summaries).map(([id, summary]) => ({
        ...makeParticipant(id),
        status: "revoked",
        summary,
        taskAttempt: 1,
      })),
    });
    await ui.press("swarm-task-participants-toggle-t-9");
    assert.deepEqual(
      Object.keys(summaries).map(
        (id) =>
          ui
            .text(`swarm-task-participation-claim-${id}`)
            .split("pool.participantStatus.revoked")[1],
      ),
      [
        "panel.taskNote.reassigned",
        "panel.taskNote.cancelled",
        "panel.taskNote.cancelled",
        "",
        "Out of time, half done",
      ],
    );
  });

  it("says why the participation details failed to load, and retries", async () => {
    const ui = await openPoolDashboard({
      board: {
        tasks: [makeTask({ taskId: "t-9", claimMode: "collaborative" })],
      },
    });
    ui.server.detail = async () => ({
      ok: false,
      taskId: "t-9",
      claimMode: "collaborative",
      participants: [],
      participations: [],
      code: "VERSION_CONFLICT",
    });
    await ui.press("swarm-task-participants-toggle-t-9");
    assert.match(
      ui.text("swarm-task-participation-error-t-9"),
      /pool\.error\.VERSION_CONFLICT/,
    );

    ui.server.detail = async () => {
      throw new Error("connection lost");
    };
    await ui.press("swarm-task-participation-retry-t-9");
    assert.match(
      ui.text("swarm-task-participation-error-t-9"),
      /pool\.requestFailed:\{"error":"connection lost"\}/,
    );

    ui.server.detail = async () => ({
      ok: true,
      taskId: "t-9",
      claimMode: "collaborative",
      participants: [],
      participations: [],
    });
    await ui.press("swarm-task-participation-retry-t-9");
    assert.ok(!ui.has("swarm-task-participation-error-t-9"));
    assert.equal(
      ui.text("swarm-task-participation-detail-t-9"),
      "board.openSeat",
    );
    assert.equal(ui.sent.detail.length, 3);
  });

  it("adds a batch of tasks to the pool version on screen", async () => {
    const ui = await openPoolDashboard({
      board: makePool({ desiredByRole: { backend: 2, frontend: 1 } }),
    });
    await ui.press("swarm-overview-pool-enqueue");
    await ui.press("swarm-pool-enqueue-submit");
    assert.ok(ui.has("swarm-pool-enqueue-incomplete"));
    assert.equal(ui.sent.mutate.length, 0);

    await ui.type("swarm-pool-draft-1-title", "  Parse the log ");
    await ui.type("swarm-pool-draft-1-goal", "Every line has a type");
    await ui.press("swarm-pool-draft-1-role-frontend");
    await ui.press("swarm-pool-draft-1-priority-9");
    await ui.press("swarm-pool-draft-1-claim-mode-collaborative");
    await ui.press("swarm-pool-draft-1-participants-3");
    await ui.press("swarm-pool-draft-1-settlement-quorum");
    await ui.press("swarm-pool-draft-1-depends-on");
    assert.ok(
      !ui.has("swarm-pool-draft-1-depends-on-t-3"),
      "a finished task holds nothing up",
    );
    await ui.press("swarm-pool-draft-1-depends-on-t-1");
    await ui.type(
      "swarm-pool-draft-1-write-paths",
      "client/a.ts\n client/b.ts，client/c.ts;",
    );
    await ui.press("swarm-pool-enqueue-add-row");
    await ui.type("swarm-pool-draft-2-title", "Write the docs");
    await ui.type("swarm-pool-draft-2-goal", "One page");
    await ui.press("swarm-pool-draft-2-role-backend");
    assert.ok(!ui.has("swarm-pool-enqueue-incomplete"));
    await ui.press("swarm-pool-enqueue-submit");

    assert.equal(ui.sent.mutate.length, 1);
    const { operationId, ...input } = ui.sent.mutate[0];
    assert.ok(operationId);
    assert.deepEqual(input, {
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      expectedVersion: 7,
      action: "enqueue",
      tasks: [
        {
          roleId: "frontend",
          title: "Parse the log",
          goal: "Every line has a type",
          priority: 9,
          claimMode: "collaborative",
          maxParticipants: 3,
          settlement: "quorum",
          quorum: 2,
          isolation: "worktree",
          dependsOn: ["t-1"],
          writePaths: ["client/a.ts", "client/b.ts", "client/c.ts"],
        },
        {
          roleId: "backend",
          title: "Write the docs",
          goal: "One page",
          priority: 5,
          claimMode: "exclusive",
        },
      ],
    });
  });

  it("reports each outcome of adding tasks, and keeps the form unless they were accepted", async () => {
    const lost = async (): Promise<never> => {
      throw new Error("connection lost");
    };
    const cases: readonly {
      readonly mutate?: () => Promise<SwarmPoolMutateOutput>;
      readonly transport?: Partial<SwarmActivityTransport>;
      readonly toast?: { readonly message: string; readonly variant: string };
      readonly notice?: string;
    }[] = [
      {
        mutate: async () => ({ ok: true, mode: "applied", enqueued: 1 }),
        toast: {
          message: 'pool.enqueueForm.addedToast:{"count":1}',
          variant: "success",
        },
      },
      {
        mutate: async () => ({ ok: true, mode: "proposed" }),
        toast: { message: "pool.result.proposed", variant: "info" },
      },
      {
        mutate: async () => ({
          ok: false,
          mode: "rejected",
          code: "VERSION_CONFLICT",
        }),
        notice: 'pool.rejectedReason:{"reason":"pool.error.VERSION_CONFLICT"}',
      },
      {
        mutate: async () => ({
          ok: false,
          mode: "rejected",
          code: "COMMANDER_WAKE_FAILED",
        }),
        notice: "pool.error.COMMANDER_WAKE_FAILED",
      },
      {
        mutate: async () => ({
          ok: false,
          mode: "rejected",
          code: "INVALID_INPUT",
        }),
        notice: 'pool.rejectedReason:{"reason":"pool.error.INVALID_REQUEST"}',
      },
      {
        // A newer server can refuse with a code that has no wording here.
        mutate: async () => ({
          ok: false,
          mode: "rejected",
          code: "BRAND_NEW_CODE",
        }),
        notice:
          'pool.rejectedReason:{"reason":"pool.error.unknown:{\\"code\\":\\"BRAND_NEW_CODE\\"}"}',
      },
      {
        mutate: async () => ({ ok: false, mode: "rejected" }),
        notice: "pool.result.rejected",
      },
      {
        mutate: lost,
        notice: 'pool.requestFailed:{"error":"connection lost"}',
      },
      {
        transport: { mutatePool: undefined },
        notice: "pool.notice.unavailable",
      },
    ];
    for (const { mutate, transport, toast, notice } of cases) {
      const ui = await openPoolDashboard({ transport });
      if (mutate) ui.server.mutate = mutate;
      await fillPoolDraft(ui, "Parse the log");
      await ui.press("swarm-pool-enqueue-submit");

      assert.deepEqual(dashHarness.toastCalls, toast ? [toast] : []);
      assert.equal(ui.has("swarm-pool-enqueue-form"), notice !== undefined);
      if (notice === undefined) {
        assert.ok(!ui.has("swarm-overview-pool-notice"));
        await ui.press("swarm-overview-pool-enqueue");
        assert.equal(ui.get("swarm-pool-draft-1-title").props.value, "");
      } else {
        assert.equal(ui.text("swarm-overview-pool-notice"), notice);
        assert.equal(
          ui.get("swarm-pool-draft-1-title").props.value,
          "Parse the log",
        );
      }
    }
  });

  it("repeats a lost write under its operation ID and version, and changed content under new ones", async () => {
    const ui = await openPoolDashboard();
    ui.server.mutate = async () => {
      throw new Error("connection lost");
    };
    await fillPoolDraft(ui, "Parse the log");
    // The lost write went through after all, so the next sync moves the pool on.
    ui.server.changes = makePool({ poolVersion: 8 });
    await ui.press("swarm-pool-enqueue-submit");
    await ui.press("swarm-pool-enqueue-submit");
    await ui.type("swarm-pool-draft-1-title", "Parse both logs");
    ui.server.mutate = async () => ({
      ok: false,
      mode: "rejected",
      code: "VERSION_CONFLICT",
    });
    await ui.press("swarm-pool-enqueue-submit");
    // A receipt settles the write, so pressing again asks anew.
    await ui.press("swarm-pool-enqueue-submit");

    const [lost, retry, changed, again] = ui.sent.mutate;
    assert.deepEqual(retry, lost);
    assert.equal(lost.expectedVersion, 7);
    assert.equal(changed.expectedVersion, 8);
    assert.equal(
      new Set([lost, changed, again].map(({ operationId }) => operationId))
        .size,
      3,
    );
  });

  it("sends one write for a double press, and locks the form until the receipt", async () => {
    const ui = await openPoolDashboard();
    let reply!: (receipt: SwarmPoolMutateOutput) => void;
    ui.server.mutate = () =>
      new Promise((resolve) => {
        reply = resolve;
      });
    await fillPoolDraft(ui, "Parse the log");
    const submit = ui.get("swarm-pool-enqueue-submit").props
      .onPress as () => void;
    submit();
    submit();
    await ui.render();

    assert.equal(ui.sent.mutate.length, 1);
    assert.equal(
      ui.text("swarm-pool-enqueue-submit"),
      "pool.enqueueForm.submittingAction",
    );
    assert.equal(ui.get("swarm-pool-enqueue-submit").props.disabled, true);
    assert.equal(ui.get("swarm-pool-draft-1-title").props.editable, false);

    reply({ ok: true, mode: "applied" });
    await ui.render();
    assert.ok(!ui.has("swarm-pool-enqueue-form"));
  });

  it("keeps an unsent draft across tabs but not across runs", async () => {
    const ui = await openPoolDashboard();
    await fillPoolDraft(ui, "Parse the log");
    await ui.pressText("dashboard.tabMembers");
    await ui.pressText("dashboard.tabOverview");
    assert.equal(
      ui.get("swarm-pool-draft-1-title").props.value,
      "Parse the log",
    );

    let reply!: (receipt: SwarmPoolMutateOutput) => void;
    ui.server.mutate = () =>
      new Promise((resolve) => {
        reply = resolve;
      });
    await ui.press("swarm-pool-enqueue-submit");
    const nextRun = { runId: "run-2", generation: 2 };
    ui.server.board = makeBoard({ brief: null, ...makePool(), ...nextRun });
    ui.server.dashboard = makePoolDashboard(nextRun);
    await ui.pressText("dashboard.refreshAction");
    assert.ok(!ui.has("swarm-pool-enqueue-form"));

    reply({ ok: true, mode: "applied" });
    await ui.render();
    assert.deepEqual(
      dashHarness.toastCalls,
      [],
      "a receipt for the last run says nothing about this one",
    );
    await ui.press("swarm-overview-pool-enqueue");
    assert.equal(ui.get("swarm-pool-draft-1-title").props.value, "");
    assert.ok(!ui.get("swarm-pool-enqueue-submit").props.disabled);
  });

  it("decides proposals by their own version", async () => {
    const proposal = (taskId: string, version: number) =>
      makeTask({
        taskId,
        version,
        title: `Proposal ${taskId}`,
        pendingReason: "waiting_approval",
        priority: 8,
      });
    const ui = await openPoolDashboard({
      board: {
        tasks: [
          proposal("p-1", 2),
          proposal("p-2", 3),
          makeTask({ taskId: "t-1", pendingReason: "ready" }),
        ],
        queueSummary: {
          ...EMPTY_POOL_QUEUE,
          ready: 1,
          waitingApproval: 2,
          pendingProposals: 2,
        },
      },
      events: [
        makeEvent(3, {
          kind: "task_created",
          taskId: "p-1",
          actorAgentId: "a-1",
        }),
      ],
    });
    await ui.press("swarm-overview-pool-approvals");
    assert.ok(!ui.has("swarm-pool-proposal-t-1"));
    assert.match(ui.text("swarm-pool-proposal-p-1"), /Proposal p-1/);
    assert.match(
      ui.text("swarm-pool-proposal-p-1"),
      /overview\.priorityBadge:\{"priority":8\}/,
    );
    assert.match(
      ui.text("swarm-pool-proposal-p-1"),
      /pool\.approval\.proposedBy/,
    );
    assert.doesNotMatch(
      ui.text("swarm-pool-proposal-p-2"),
      /pool\.approval\.proposedBy/,
      "the events no longer say who proposed it",
    );

    await ui.press("swarm-pool-approve-p-1");
    await ui.press("swarm-pool-reject-p-2");
    assert.equal(
      ui.sent.decide.length,
      1,
      "a rejection asks for a reason first",
    );
    await ui.type("swarm-pool-reject-reason-p-2", " Already done ");
    ui.server.decide = async () => ({
      ok: false,
      mode: "rejected",
      code: "VERSION_CONFLICT",
    });
    await ui.press("swarm-pool-reject-confirm-p-2");
    assert.equal(
      ui.text("swarm-overview-pool-notice"),
      'pool.rejectedReason:{"reason":"pool.error.VERSION_CONFLICT"}',
    );
    assert.equal(
      ui.get("swarm-pool-reject-reason-p-2").props.value,
      " Already done ",
      "a refused decision keeps the reason",
    );
    ui.server.decide = async () => ({ ok: true, mode: "applied" });
    await ui.press("swarm-pool-reject-confirm-p-2");
    assert.ok(!ui.has("swarm-pool-reject-reason-p-2"));
    assert.ok(!ui.has("swarm-overview-pool-notice"));

    const scope = {
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
    };
    const rejection = {
      ...scope,
      decision: "reject_task",
      taskId: "p-2",
      expectedVersion: 3,
      reason: "Already done",
    };
    assert.deepEqual(
      ui.sent.decide.map(({ operationId: _, ...input }) => input),
      [
        {
          ...scope,
          decision: "approve_task",
          taskId: "p-1",
          expectedVersion: 2,
        },
        rejection,
        rejection,
      ],
    );
    assert.equal(
      new Set(ui.sent.decide.map(({ operationId }) => operationId)).size,
      3,
    );
    assert.deepEqual(dashHarness.toastCalls, [
      { message: "pool.approval.approvedToast", variant: "success" },
      { message: "pool.approval.rejectedToast", variant: "success" },
    ]);
  });

  it("marks the button of a proposal as busy while its decision is on its way", async () => {
    const ui = await openPoolDashboard({
      board: {
        tasks: [makeTask({ taskId: "p-1", pendingReason: "waiting_approval" })],
        queueSummary: { ...EMPTY_POOL_QUEUE, waitingApproval: 1, pendingProposals: 1 },
      },
    });
    let reply!: (receipt: SwarmPoolDecideOutput) => void;
    ui.server.decide = () =>
      new Promise((resolve) => {
        reply = resolve;
      });
    const readState = (testID: string) => {
      const { disabled, busy } = ui.get(testID).props.accessibilityState as {
        disabled?: boolean;
        busy?: boolean;
      };
      return { disabled, busy };
    };
    await ui.press("swarm-overview-pool-approvals");
    for (const [button, open] of [
      ["swarm-pool-approve-p-1", null],
      ["swarm-pool-reject-confirm-p-1", "swarm-pool-reject-p-1"],
    ] as const) {
      if (open) await ui.press(open);
      assert.deepEqual(readState(button), { disabled: false, busy: false });
      await ui.press(button);
      assert.deepEqual(readState(button), { disabled: true, busy: true });
      reply({ ok: false, mode: "rejected", code: "COMMANDER_WAKE_FAILED" });
      await ui.render();
      assert.deepEqual(readState(button), { disabled: false, busy: false });
      assert.equal(
        ui.text("swarm-overview-pool-notice"),
        "pool.error.COMMANDER_WAKE_FAILED",
      );
    }
  });

  it("offers no decision on tasks that only wait for the Brief", async () => {
    const waiting = ["t-1", "t-2"].map((taskId) =>
      makeTask({ taskId, pendingReason: "waiting_approval" }),
    );
    const { brief } = makeBoard();
    for (const [pendingProposals, message, proposalCount] of [
      [0, "pool.approval.empty", 0],
      [1, "pool.error.BRIEF_CONFIRMATION_REQUIRED", 0],
      [2, null, 2],
    ] as const) {
      const ui = await openPoolDashboard({
        board: {
          brief,
          tasks: waiting,
          queueSummary: {
            ...EMPTY_POOL_QUEUE,
            waitingApproval: 2,
            pendingProposals,
          },
        },
      });
      await ui.press("swarm-overview-pool-approvals");
      if (message) assert.equal(ui.text("swarm-pool-approvals"), message);
      assert.equal(
        ui.testIds().filter((id) => id.startsWith("swarm-pool-approve-"))
          .length,
        proposalCount,
      );
    }
  });

  it("resizes the pool from Members and reports the outcome there", async () => {
    const ui = await openPoolDashboard();
    await ui.press("swarm-overview-pool-scale");
    assert.deepEqual(dashHarness.tabStateStore.get("tab-1"), {
      version: 2,
      activeTab: "members",
      sideRailTab: "collaboration",
      taskFilter: "all",
      doneExpanded: false,
    });
    assert.deepEqual(ui.scrolls.at(-1), { y: 0, animated: true });

    let reply!: (receipt: SwarmPoolMutateOutput) => void;
    ui.server.mutate = () =>
      new Promise((resolve) => {
        reply = resolve;
      });
    await ui.press("swarm-pool-increase-backend");
    await ui.press("swarm-pool-scale-confirm");
    assert.equal(
      ui.components.get("SwarmMembersView")?.poolActionPending,
      true,
    );
    const { operationId, ...input } = ui.sent.mutate[0];
    assert.ok(operationId);
    assert.deepEqual(input, {
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
      expectedVersion: 7,
      action: "scale_pool",
      pool: [{ roleId: "backend", count: 3 }],
    });

    reply({ ok: true, mode: "proposed" });
    await ui.render();
    assert.equal(
      ui.components.get("SwarmMembersView")?.poolActionPending,
      false,
    );
    assert.equal(ui.text("swarm-pool-notice"), "pool.result.proposed");
    assert.deepEqual(dashHarness.toastCalls, []);

    await ui.pressText("dashboard.tabOverview");
    assert.ok(!ui.has("swarm-overview-pool-notice"));
    await ui.pressText("dashboard.tabMembers");
    assert.ok(
      !ui.has("swarm-pool-notice"),
      "an old outcome does not come back",
    );
  });

  it("says on Members when the pool cannot be changed", async () => {
    const ui = await openPoolDashboard({
      tab: "members",
      transport: { mutatePool: undefined },
    });
    await ui.press("swarm-pool-decrease-backend");
    await ui.press("swarm-pool-scale-confirm");
    assert.deepEqual(ui.components.get("SwarmMembersView")?.poolActionNotice, {
      kind: "failed",
      text: "pool.notice.unavailable",
    });
  });

  it("decides authorizations from Members by the pool version, and repeats a lost decision as the same operation", async () => {
    const ui = await openPoolDashboard({
      tab: "members",
      board: makePool({
        workerSummaries: [makeWaitingPoolWorker("7"), makeWaitingPoolWorker("8")],
      }),
    });
    const approve = "swarm-pool-worker-approve-worker-7";
    const reject = "swarm-pool-worker-reject-worker-8";
    assert.equal(ui.text(approve), "pool.action.approve_authorization");
    assert.equal(ui.text(reject), "pool.action.reject_authorization");

    // The pool moves on for another reason while the first decision gets lost.
    ui.server.decide = async () => {
      throw new Error("connection lost");
    };
    ui.server.changes = makePool({
      poolVersion: 8,
      workerSummaries: [makeWaitingPoolWorker("7"), makeWaitingPoolWorker("8")],
    });
    await ui.press(approve);
    assert.equal(
      ui.text("swarm-pool-notice"),
      'pool.requestFailed:{"error":"connection lost"}',
    );
    assert.deepEqual(dashHarness.toastCalls, []);

    ui.server.decide = async () => ({ ok: true, mode: "applied" });
    ui.server.changes = makePool({
      poolVersion: 9,
      workerSummaries: [makePoolWorker("7", "opening"), makeWaitingPoolWorker("8")],
    });
    await ui.press(approve);
    assert.ok(!ui.has("swarm-pool-notice"));
    assert.ok(!ui.has(approve), "the sync shows that the worker is starting");
    assert.equal(
      ui.text("swarm-pool-worker-status-worker-7"),
      "pool.workerState.opening",
    );

    // A rejected worker retires, and its role keeps one worker fewer.
    ui.server.changes = makePool({
      poolVersion: 10,
      desiredByRole: { backend: 1 },
      workerSummaries: [
        makePoolWorker("7", "opening"),
        { ...makePoolWorker("8", "retired"), retireRequested: true },
      ],
    });
    await ui.press(reject);
    assert.ok(!ui.has("swarm-pool-worker-row-worker-8"));
    assert.equal(
      ui.text("swarm-pool-headcount"),
      'members.workerPool.headcount:{"actual":1,"target":1}',
    );

    const scope = {
      workspaceId: "ws-1",
      rootCommanderId: "cmd-1",
      runId: "run-1",
      generation: 1,
    };
    const [lost, retry, rejection] = ui.sent.decide;
    assert.equal(ui.sent.decide.length, 3);
    assert.ok(lost.operationId);
    assert.deepEqual(lost, {
      ...scope,
      decision: "approve_authorization",
      authorizationId: "worker-7",
      expectedVersion: 7,
      operationId: lost.operationId,
    });
    assert.deepEqual(retry, lost);
    assert.notEqual(rejection.operationId, lost.operationId);
    assert.deepEqual(rejection, {
      ...scope,
      decision: "reject_authorization",
      authorizationId: "worker-8",
      expectedVersion: 9,
      operationId: rejection.operationId,
    });
    assert.deepEqual(dashHarness.toastCalls, [
      {
        message: "pool.approval.authorizationApprovedToast",
        variant: "success",
      },
      {
        message: "pool.approval.authorizationRejectedToast",
        variant: "success",
      },
    ]);
  });

  it("keeps approval feedback visible when a recheck still needs attention", async () => {
    const ui = await openPoolDashboard({
      tab: "members",
      board: makePool({ workerSummaries: [makeWaitingPoolWorker("7")] }),
    });
    for (const [code, expected] of [
      ["MODE_CEILING_UNVERIFIED", "permissionStillUnverified"],
      ["SETTINGS_CHANGED", "settingsChangedAgain"],
      ["ROLE_REMOVED", "roleRemoved"],
      ["UNRESOLVED_MODEL", "missingModel"],
    ] as const) {
      const applied = code === "MODE_CEILING_UNVERIFIED" || code === "SETTINGS_CHANGED";
      ui.server.decide = async () => ({ ok: applied, mode: applied ? "applied" : "rejected", code });
      await ui.press("swarm-pool-worker-approve-worker-7");
      assert.equal(ui.text("swarm-pool-notice"), "pool.approval." + expected);
      assert.deepEqual(dashHarness.toastCalls, []);
      assert.ok(!ui.get("swarm-pool-worker-reject-worker-7").props.disabled);
    }
  });

  it("sends one decision for a double press, and says on Members alone why it was refused", async () => {
    const ui = await openPoolDashboard({
      tab: "members",
      board: makePool({ workerSummaries: [makeWaitingPoolWorker("7")] }),
    });
    let reply!: (receipt: SwarmPoolDecideOutput) => void;
    ui.server.decide = () =>
      new Promise((resolve) => {
        reply = resolve;
      });
    const approve = "swarm-pool-worker-approve-worker-7";
    const reject = "swarm-pool-worker-reject-worker-7";
    const buttons = [approve, reject].map((testID) => ui.get(testID));
    for (const { props } of [...buttons, ...buttons]) {
      (props.onPress as () => void)();
    }
    await ui.render();
    assert.deepEqual(
      ui.sent.decide.map(({ decision }) => decision),
      ["approve_authorization"],
    );
    assert.equal(ui.text(approve), "pool.submittingAction");
    for (const testID of [approve, reject, "swarm-pool-increase-backend"]) {
      assert.equal(ui.get(testID).props.disabled, true, testID);
    }

    reply({ ok: false, mode: "rejected", code: "VERSION_CONFLICT" });
    await ui.render();
    assert.equal(
      ui.text("swarm-pool-notice"),
      'pool.rejectedReason:{"reason":"pool.error.VERSION_CONFLICT"}',
    );
    assert.deepEqual(dashHarness.toastCalls, []);
    assert.equal(ui.text(approve), "pool.action.approve_authorization");
    assert.ok(!ui.get(approve).props.disabled);

    await ui.pressText("dashboard.tabOverview");
    assert.ok(!ui.has("swarm-overview-pool-notice"));
    await ui.pressText("dashboard.tabMembers");
    assert.ok(
      !ui.has("swarm-pool-notice"),
      "an old outcome does not come back",
    );
  });

  it("offers decisions on Members only with a pool that can still change", async () => {
    const workers = makePool({ workerSummaries: [makeWaitingPoolWorker("7")] });
    for (const [options, isOffered] of [
      [{ board: workers }, true],
      [{ board: { ...workers, status: "draining" } }, false],
      [{ board: { ...workers, status: "completed" } }, false],
      [{ workspaceState: {} }, false],
    ] as const) {
      const ui = await openPoolDashboard({ ...options, tab: "members" });
      assert.equal(
        ui.components.get("SwarmMembersView")?.onDecideAuthorization !==
          undefined,
        isOffered,
      );
      assert.equal(ui.has("swarm-pool-worker-approve-worker-7"), isOffered);
      assert.equal(ui.has("swarm-pool-worker-reject-worker-7"), isOffered);
    }
  });

  it("locks the pool while the run winds down", async () => {
    const ui = await openPoolDashboard({
      board: {
        status: "draining",
        tasks: [makeTask({ taskId: "p-1", pendingReason: "waiting_approval" })],
      },
    });
    assert.ok(ui.has("swarm-overview-pool-draining"));
    assert.equal(ui.get("swarm-overview-pool-enqueue").props.disabled, true);
    await ui.press("swarm-overview-pool-approvals");
    assert.equal(ui.get("swarm-pool-approve-p-1").props.disabled, true);
    assert.equal(ui.get("swarm-pool-reject-p-1").props.disabled, true);
  });

  it("leaves the four pages as they were when the server has no pool", async () => {
    for (const compact of [false, true]) {
      for (const tab of ["overview", "board", "members", "graph"] as const) {
        const ui = await openPoolDashboard({
          workspaceState: {},
          tab,
          compact,
          board: {
            tasks: [
              makeTask({
                taskId: "t-1",
                status: "in_progress",
                ownerAgentId: "a-1",
                claimMode: "collaborative",
                participants: [makeParticipant("1")],
              }),
              makeTask({ taskId: "t-2", pendingReason: "ready", priority: 9 }),
            ],
          },
        });
        assert.deepEqual(
          ui
            .testIds()
            .filter((id) =>
              /pool|participa|pending-reason|priority|relation-kind/.test(id),
            ),
          [],
          `${tab} compact=${compact}`,
        );
        for (const [name, componentProps] of ui.components) {
          assert.equal(componentProps.pool ?? null, null, name);
        }
        assert.equal(
          ui.components.has("SwarmTaskOwnerLink"),
          tab === "overview",
        );
      }
    }
  });
});

function dashboardScenario() {
  const workspace = sampleWorkspace();
  const { renderer, samples } = workspace;
  const [, props] = samples.SwarmDashboardPanel;
  const { dashboard, board } = samples.SwarmMembersView[1];
  const { messages, messageRoutes } = samples.SwarmMessageBoard[1];
  const { SwarmDashboardPanel } = renderer.load<{
    SwarmDashboardPanel: (props: Record<string, unknown>) => unknown;
  }>("swarm-dashboard.tsx");
  const scrolls: number[] = [];
  function mount(params: Record<string, unknown> = {}) {
    const view = renderer.mount(SwarmDashboardPanel, {
      ...props, params: { ...props.params, ...params },
    }, node => {
      if (node.type === "ScrollView") {
        (node.props.ref as { current: unknown }).current = {
          scrollTo: ({ y }: { y: number }) => scrolls.push(y),
        };
      }
    });
    const find = (id: string) => findNodeByTestId(view.tree, id);
    function get(id: string) {
      const node = find(id);
      assert.ok(node, id);
      return node;
    }
    function button(label: string) {
      const [node] = collectNodesByPredicate(view.tree, item =>
        item.type === "Pressable" && textContent(item).startsWith(label));
      assert.ok(node, label);
      return node;
    }
    const tap = (id: string) => flushDashMicrotasks(() => press(find(id) ?? button(id)));
    function layout(node: DashVNode, y: number) {
      const { onLayout } = node.props;
      assert.ok(typeof onLayout === "function");
      act(() => onLayout({ nativeEvent: { layout: { y } } }));
    }
    function wrapper(id: string) {
      const containers = collectNodesByPredicate(view.tree, node =>
        typeof node.props.onLayout === "function" && node.children.some(child =>
          child && typeof child === "object" && child.props.testID === id));
      assert.equal(containers.length, 1, id);
      return containers[0];
    }
    async function switchRun(runId: string) {
      const { transport } = props;
      const detail = await transport.getBoardDetail();
      const events = await transport.getEvents();
      transport.getBoardDetail = async () => ({
        ...detail, board: { ...detail.board, runId }, dashboard: { ...detail.dashboard, runId },
      });
      transport.getEvents = async () => ({ ...events, runId });
      await tap("dashboard.refreshAction");
    }
    return { view, get, find, button, tap, layout, wrapper, switchRun };
  }
  function addMessage(message: Record<string, unknown> = {}) {
    Object.assign(board, { recentMessages: [{ ...messages[0], taskId: "task", ...message }] });
    Object.assign(dashboard, { messageRoutes });
  }
  return { ...workspace, board, dashboard, props, mount, scrolls, addMessage };
}

describe("dashboard navigation and live updates", () => {
  it("accepts current and legacy links and migrates saved activity tabs", () => {
    const { SwarmDashboardParamsSchema, DashboardTabStateSchema } =
      load<typeof import("../swarm-dashboard.tsx")>("swarm-dashboard.tsx");
    for (const tab of ["overview", "board", "members", "graph", "activity", "collaboration"]) {
      assert.deepEqual(SwarmDashboardParamsSchema.parse({ tab }), { tab });
    }
    assert.equal(SwarmDashboardParamsSchema.safeParse({ tab: "unknown" }).success, false);
    assert.deepEqual(DashboardTabStateSchema.parse({ activeTab: "activity", taskFilter: "blocked" }), {
      version: 2, activeTab: "overview", taskFilter: "blocked", sideRailTab: "activity", doneExpanded: false,
    });
  });

  it("negotiates directory support and defers member links until the first board arrives", async () => {
    for (const version of [1, 2, undefined]) {
      const { renderer, props, mount, directorySubscriptions } = dashboardScenario();
      const rpc = renderer.state.rpcHandler;
      renderer.state.rpcHandler = async (def, input) => ({
        ...await rpc(def, input) as object, dashboardVersion: version,
      });
      const detail = props.transport.getBoardDetail;
      const requests: unknown[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      Object.assign(props.transport, {
        async getBoardDetail(input: unknown) {
          requests.push(input);
          await gate;
          return detail();
        },
      });
      const { view, find, get, tap } = mount({ tab: "members", memberId: "worker", viewVersion: 2 });
      await flushDashMicrotasks();
      assert.equal(collectNodesByPredicate(view.tree, node => node.type === "Loading").length, 1);
      assert.equal(find("swarm-members-view"), null);
      assert.equal(requests.length, 1);
      const request = requests[0] as Record<string, unknown>;
      if (version === 1) assert.equal(request.dashboardVersion, 1);
      else assert.ok(!Object.hasOwn(request, "dashboardVersion"));
      await flushDashMicrotasks(release);
      get("swarm-members-view");
      assert.equal(Boolean(find("swarm-members-legacy-notice")), version !== 1);
      assert.equal(directorySubscriptions.size, version === 1 ? 1 : 0);
      await tap("dashboard.tabMessagesBoard");
      assert.equal(Boolean(find("swarm-message-board-legacy-banner")), version !== 1);
      view.unmount();
      assert.equal(directorySubscriptions.size, 0);
    }
  });

  it("retries a failed board request and restores updates after hiding the tab", async () => {
    const { props, renderer, mount, subscriptions } = dashboardScenario();
    const detail = props.transport.getBoardDetail;
    let visible = true;
    const layout = renderer.sdk.useWorkspaceLayout;
    Object.assign(renderer.sdk, {
      useWorkspaceLayout: (id: string, selector?: unknown) => selector ? visible : layout(id),
    });
    props.transport.getBoardDetail = async () => { throw new Error("Board unavailable"); };
    const { view, tap } = mount();
    await flushDashMicrotasks();
    assert.match(textContent(view.tree), /dashboard.loadErrorTitleBoard unavailable/);
    props.transport.getBoardDetail = detail;
    await tap("dashboard.retryAction");
    assert.match(textContent(view.tree), /Review changes/);
    for (visible of [false, true]) {
      view.rerender({});
      await flushDashMicrotasks();
      assert.equal(subscriptions.size, visible ? 1 : 0);
    }
  });

  it("keeps other agents out of member counts and carries focus between members, graph and board", async () => {
    const { dashboard, mount, addMessage } = dashboardScenario();
    addMessage();
    Object.assign(dashboard, {
      otherAgents: [{ agentId: "guest", roleId: "qa", status: "running", pendingWakeup: false,
        agentWorkspaceId: "workspace", navigable: true }],
      otherAgentsTotal: 1,
    });
    const { get, tap, find, button } = mount();
    await flushDashMicrotasks();
    button('dashboard.overviewMetricsMembers:{"count":2}');
    button('dashboard.overviewMetricsOtherAgents:{"count":1}');
    get("swarm-other-summary-open-guest");
    await tap("dashboard.overviewMetricsMembers");
    get("swarm-member-row-worker");
    assert.equal(find("swarm-member-row-guest"), null);
    await tap("swarm-member-graph-worker");
    assert.match(textContent(get("swarm-graph-focus-banner")), /backend · worker/);
    await tap("swarm-graph-detail-view-messages");
    assert.match(textContent(get("swarm-message-board-focus-banner")), /backend · worker/);
    await tap("swarm-message-board-clear-focus");
    await tap("dashboard.tabMembers");
    await tap("swarm-member-messages-worker");
    assert.match(textContent(get("swarm-message-board-focus-banner")), /backend · worker/);
  });

  it("filters announcements from the graph and resets the board filter on run change", async () => {
    const { dashboard, mount } = dashboardScenario();
    dashboard.graph.rootAnnouncementCount = 2;
    const { tap, get, switchRun } = mount();
    await flushDashMicrotasks();
    await tap("dashboard.tabGraph");
    await tap("swarm-graph-announcement-pill");
    await tap("swarm-graph-announcement-filter-action");
    assert.deepEqual(get("board-filter-scope-announcement").props.accessibilityState, { selected: true });
    await switchRun("next");
    assert.deepEqual(get("board-filter-scope-all").props.accessibilityState, { selected: true });
  });

  it("cancels a pending task jump when another run reuses the same task ID", async () => {
    const { mount, scrolls, clock } = dashboardScenario();
    const { tap, view, layout, switchRun } = mount({ taskId: "task" });
    await flushDashMicrotasks();
    assert.ok(clock.delays.includes(90));
    await switchRun("next");
    assert.ok(!clock.delays.includes(90));
    const containers = collectNodesByPredicate(view.tree, node =>
      node.type === "View" && node.props.collapsable !== false &&
      typeof node.props.onLayout === "function" && textContent(node).includes("Review changes"));
    assert.ok(containers.length > 0);
    for (const node of containers) layout(node, 100);
    clock.advance(100);
    assert.deepEqual(scrolls, []);
  });

  it("retries a jump to a task once, and leaves no timer behind when it closes", async () => {
    for (const [params, button] of [
      [{ taskId: "task" }],
      [{ tab: "members", viewVersion: 2 }, "swarm-member-task-worker-task"],
    ] as const) {
      const { mount, scrolls, clock } = dashboardScenario();
      const { view, tap } = mount(params);
      await flushDashMicrotasks();
      if (button) await tap(button);
      assert.ok(clock.delays.includes(90));
      // The retry finds that the page has not reported a layout yet either.
      clock.advance(90);
      assert.deepEqual(scrolls, []);
      view.unmount();
      assert.equal(clock.size, 0);
    }
  });

  it("waits for fresh board layout on every task message jump", async () => {
    const { mount, addMessage, scrolls } = dashboardScenario();
    addMessage();
    const { tap, layout, get, wrapper } = mount();
    await flushDashMicrotasks();
    for (const y of [100, 220]) {
      await tap("overview.viewTaskMessages");
      assert.match(textContent(get("board-active-chip-task")), /task/);
      layout(get("board-message-card-note"), 20);
      layout(get("swarm-message-board-list"), 20);
      const before = y === 100 ? [] : [112];
      assert.deepEqual(scrolls, before);
      layout(wrapper("swarm-message-board"), y);
      assert.deepEqual(scrolls, [...before, y + 12]);
      await tap("dashboard.tabOverview");
    }
  });

  it("shows up to three lines of each message and contract on the overview, or why it is hidden", async () => {
    const { mount, addMessage, board } = dashboardScenario();
    const text = "Line 1\nLine 2\nLine 3\nLine 4";
    addMessage({ body: text, toAgentId: "worker" });
    const [message] = board.recentMessages as readonly object[];
    const contract = {
      contractKey: "api", version: 1, status: "accepted", summary: text, taskId: null, breaking: false,
      updatedAtMs: 1000,
    };
    Object.assign(board, {
      recentMessages: [message, { ...message, messageId: "secret", body: "[REDACTED]" }],
      contracts: [contract, { ...contract, version: 2, summary: "[REDACTED]" }],
    });
    const { view } = mount();
    await flushDashMicrotasks();
    const texts = collectNodesByPredicate(view.tree, node =>
      node.type === "Text" && node.props.numberOfLines === 3).map(textContent);
    const placeholder = "board.privateMessagePlaceholder";
    assert.deepEqual(texts, [text, placeholder, text, placeholder]);
    assert.doesNotMatch(textContent(view.tree), /REDACTED/);
  });

  it("skips redacted task messages and disables a revoked owner", async () => {
    const { mount, addMessage, dashboard, board, scrolls, samples } = dashboardScenario();
    addMessage({ body: "[REDACTED]" });
    const { messages, messageRoutes } = samples.SwarmMessageBoard[1];
    Object.assign(board, {
      recentMessages: [
        { ...messages[0], messageId: "public", taskId: "task", createdAtMs: 500 },
        ...board.recentMessages,
      ],
    });
    Object.assign(dashboard, {
      messageRoutes: [{ ...messageRoutes[0], messageId: "public", recipientCount: 0 }, ...dashboard.messageRoutes],
    });
    dashboard.members[1].navigable = false;
    Object.assign(board.tasks[0], { ownerNavigable: true, ownerWorkspaceId: "workspace" });
    const { view, get, tap, layout, wrapper } = mount();
    await flushDashMicrotasks();
    const owner = get("swarm-task-owner-static-task");
    assert.equal(owner.type, "View");
    assert.match(textContent(owner), /backend · worker/);
    assert.equal(collectNodesByPredicate(view.tree, node =>
      node.type === "Pressable" && textContent(node) === textContent(owner)).length, 0);
    await tap("overview.viewTaskMessages");
    layout(get("board-message-card-note"), 20);
    layout(get("swarm-message-board-list"), 20);
    layout(wrapper("swarm-message-board"), 100);
    assert.deepEqual(scrolls, []);
    layout(get("board-message-card-public"), 60);
    assert.deepEqual(scrolls, [152]);
    await tap("board-participant-from-worker");
    assert.match(textContent(get("board-active-chip-participant")), /worker/);
  });

  it("scrolls to a focused worker once per request from graph and the Members tab", async () => {
    const { mount, scrolls } = dashboardScenario();
    const { tap, get, layout, wrapper } = mount({ tab: "graph", memberId: "worker", viewVersion: 2 });
    await flushDashMicrotasks();
    function measureWorker() {
      for (const id of ["swarm-member-row-worker", "swarm-members-group-list-workers",
        "swarm-members-group-workers", "swarm-members-official-groups", "swarm-members-official-section"]) {
        layout(get(id), 20);
      }
    }
    for (const action of ["swarm-graph-detail-view-in-members", "dashboard.tabMembers"]) {
      const previous = [...scrolls];
      await tap(action);
      measureWorker();
      assert.deepEqual(scrolls, previous);
      const y = 100 + previous.length * 50;
      layout(wrapper("swarm-members-view"), y);
      layout(get("swarm-member-row-worker"), 40);
      assert.deepEqual(scrolls, [...previous, y + 88]);
      if (!previous.length) await tap("dashboard.tabGraph");
    }
    await tap("dashboard.tabMembers");
    assert.deepEqual(scrolls, [188, 238, 258]);
    await tap("dashboard.tabGraph");
    await tap("swarm-graph-clear-focus");
    await tap("dashboard.tabMembers");
    layout(wrapper("swarm-members-view"), 150);
    measureWorker();
    assert.deepEqual(scrolls, [188, 238, 258]);
  });

  it("shows the revoked notice and badge across all tabs after a directory revocation", async () => {
    const { mount, directorySubscriptions } = dashboardScenario();
    const { view, tap, get } = mount();
    await flushDashMicrotasks();
    const [revoke] = directorySubscriptions as Set<(event: object) => void>;
    await flushDashMicrotasks(() => revoke({
      workspaceId: "workspace", rootCommanderId: "root", revision: 9, changedAt: 1000, reason: "revoked",
    }));
    for (const tab of ["Overview", "MessagesBoard", "Members", "Graph"]) {
      await tap("dashboard.tab" + tab);
      const banner = textContent(get("swarm-dashboard-revoked-banner"));
      assert.match(banner, /dashboard.revokedTitle/);
      assert.match(banner, /dashboard.revokedBody/);
      const page = textContent(view.tree);
      assert.doesNotMatch(page, /dashboard.unresolvedRoot/);
      assert.match(page, /dashboard.revokedBadge/);
      assert.doesNotMatch(page, /Review changes/);
    }
  });
});

describe("dashboard integration", () => {
  it("puts the codes that hold or close a task into words here and in the session panel, and leaves what people wrote", async () => {
    const notes = [
      ["AWAITING_REVIEW", "等待你验收", "Waiting for your review"],
      ["DEPENDENCY_FAILED", "前置任务没有完成", "A task it depends on didn't finish"],
      ["WORKSPACE_RETIRED", "工作区已停用", "Its workspace is no longer in use"],
      ["INSUFFICIENT_PARTICIPANTS", "达不到法定人数", "Can't reach the quorum"],
      ["CLAIM_FAILED", "执行失败，没有说明原因", "Failed without giving a reason"],
      ["REJECTED", "没有通过审批", "Not approved"],
      ["CANCELLED", "已取消", "Cancelled"],
      ["等 API 确认", "等 API 确认", "等 API 确认"],
    ] as const;
    for (const [locale, column, prefix, tasksTab] of [
      ["zh-CN", 1, "阻塞：", "任务"],
      ["en", 2, "Blocker: ", "Tasks"],
    ] as const) {
      const { renderer, samples, board, mount } = dashboardScenario();
      Object.assign(renderer.sdk, { useTranslation: createUseTranslation(locale) });
      const [task] = board.tasks;
      Object.assign(board, { tasks: notes.map(([blockerSummary], index) =>
        ({ ...task, taskId: `task-${index}`, status: "blocked", blockerSummary })) });
      const readBlockers = (tree: DashVNode) =>
        collectNodesByPredicate(tree, node => node.type === "Text").map(textContent)
          .filter(text => text.startsWith(prefix)).map(text => text.slice(prefix.length));
      const expected = notes.map(note => note[column]);

      const { view } = mount();
      await flushDashMicrotasks();
      assert.deepEqual(readBlockers(view.tree), expected, `the dashboard in ${locale}`);
      view.unmount();

      const [file, props] = samples.SwarmPanelSection;
      const { SwarmPanelSection } = renderer.load<{
        SwarmPanelSection: (props: object) => unknown;
      }>(`${file}.tsx`);
      const panel = renderer.mount(SwarmPanelSection, props);
      const [tab] = collectNodesByPredicate(panel.tree, node =>
        node.type === "Pressable" && textContent(node).startsWith(tasksTab));
      await flushDashMicrotasks(() => press(tab ?? null));
      assert.deepEqual(readBlockers(panel.tree), expected, `the panel in ${locale}`);
      panel.unmount();
    }
  });

  it("opens peer wake activity from the board and shows the author and recipient of a blocker", async () => {
    const { mount, board, props, addMessage } = dashboardScenario();
    addMessage();
    Object.assign(board.recentMessages[0], { kind: "blocker", toTaskId: "task" });
    board.eventSeq = 2;
    Object.assign(props.transport, {
      getEvents: async () => makeEventsOutput({
        runId: board.runId, revision: 1, eventSeq: 2, nextAfterSeq: 2, nextBeforeSeq: 2,
        events: [makeEvent(2, {
          kind: "peer_wake", revision: 1, actorAgentId: "root", actorRoleId: "commander",
          targetAgentId: "worker", targetRoleId: "backend", wakeReason: "mention", deliveryStatus: "queued",
        })],
      }),
    });
    const { tap, view } = mount();
    await flushDashMicrotasks();
    assert.ok(textContent(view.tree).includes(
      'collaboration.messageKind.blockerbackend · worker → collaboration.messageToTaskTarget:{"taskId":"task"}',
    ));
    await tap("dashboard.tabBoard");
    await tap("swarm-message-board-load-older");
    assert.equal(collectNodesByPredicate(view.tree, node => node.type === "Modal" && node.props.open === true).length, 1);
    await tap("events.kind.peer_wake");
    assert.match(textContent(view.tree), /events.deliveryStatus.queued/);
    assert.match(textContent(view.tree), /events.peerWakeRoute:.*commander · root.*backend · worker.*events.wakeReason.mention/);
  });

  it("says in the activity feed what a message says and what the watchdog warns about", async () => {
    const { mount, board, props, addMessage } = dashboardScenario();
    addMessage({ messageId: "message-1", body: "The API is ready" });
    board.eventSeq = 3;
    const flagged = { kind: "watchdog_flagged", warningKind: "progress_stale", severity: "warn" } as const;
    Object.assign(props.transport, {
      getEvents: async () => makeEventsOutput({
        runId: board.runId, revision: 1, eventSeq: 3, nextAfterSeq: 3, nextBeforeSeq: null, hasMore: false,
        events: [
          makeEvent(2, { revision: 1, kind: "message_posted", messageId: "message-1", summary: undefined }),
          makeEvent(3, { revision: 1, ...flagged, summary: undefined }),
        ],
      }),
    });
    const { tap, view } = mount();
    await flushDashMicrotasks();
    await tap("dashboard.tabActivity");
    const texts = collectNodesByPredicate(view.tree, node => node.type === "Text").map(textContent);
    for (const text of ["The API is ready", "panel.swarm.warningKinds.progress_stale"]) {
      assert.equal(texts.filter(shown => shown === text).length, 1, text);
    }
  });

  it("reports an unsupported directory stream without blocking the board", async () => {
    const { props, mount } = dashboardScenario();
    props.transport.subscribeDirectoryUpdates = () => { throw new Error("unsupported subscription"); };
    const { view, get } = mount();
    await flushDashMicrotasks();
    assert.match(textContent(get("swarm-dashboard-directory-degraded-notice")), /dashboard.directoryDegradedNotice/);
    assert.match(textContent(view.tree), /Review changes/);
  });

  it("ignores a late brief decision after leaving a run and returning to the same scope", async () => {
    const { renderer, board, mount } = dashboardScenario();
    Object.assign(board, { brief: makeBoard().brief });
    const rpc = renderer.state.rpcHandler;
    const decisions: Array<(result: object) => void> = [];
    renderer.state.rpcHandler = (def, input) => (input as { decision?: string }).decision
      ? new Promise(resolve => decisions.push(resolve))
      : rpc(def, input);
    const { tap, button, switchRun } = mount();
    await flushDashMicrotasks();
    await tap("dashboard.brief.confirmAction");
    await switchRun("second");
    await switchRun("run");
    await tap("dashboard.brief.confirmAction");
    assert.equal(decisions.length, 2);
    await flushDashMicrotasks(() => decisions[0]({ ok: false, error: "old" }));
    assert.equal(renderer.state.toastCalls.length, 0);
    assert.equal(button("dashboard.brief.confirmingAction").props.disabled, true);
    await flushDashMicrotasks(() => decisions[1]({ ok: false, error: "current" }));
    assert.match(renderer.state.toastCalls[0].message, /current/);
    assert.equal(button("dashboard.brief.confirmAction").props.disabled, false);
  });

  it("shows which button of the Brief is at work, and what to do about a sleeping commander", async () => {
    const { renderer, board, mount } = dashboardScenario();
    Object.assign(board, { brief: makeBoard().brief });
    const rpc = renderer.state.rpcHandler;
    let answer!: (result: object) => void;
    renderer.state.rpcHandler = (def, input) => (input as { decision?: string }).decision
      ? new Promise(resolve => { answer = resolve; })
      : rpc(def, input);
    const { tap, button } = mount();
    await flushDashMicrotasks();
    for (const [pressed, sending, other] of [
      ["confirmAction", "confirmingAction", "cancelAction"],
      ["cancelAction", "cancellingAction", "confirmAction"],
    ]) {
      await tap("dashboard.brief." + pressed);
      assert.deepEqual(button("dashboard.brief." + sending).props.accessibilityState, { disabled: true, busy: true });
      assert.deepEqual(button("dashboard.brief." + other).props.accessibilityState, { disabled: true, busy: false });
      await flushDashMicrotasks(() => answer({ ok: false, error: "COMMANDER_WAKE_FAILED" }));
      assert.deepEqual(renderer.state.toastCalls.splice(0), [
        { message: "pool.error.COMMANDER_WAKE_FAILED", variant: "error" },
      ]);
      assert.deepEqual(button("dashboard.brief." + pressed).props.accessibilityState, { disabled: false, busy: false });
    }
  });

  for (const mode of ["measured", "relative", "dragged"]) {
    it("scrolls to a task dependency inside the workspace panel: " + mode, async () => {
      const { renderer, samples } = sampleWorkspace();
      const { board } = samples.SwarmPanelSection[1];
      board.tasks.push({ ...board.tasks[0], taskId: "next", title: "Dependent", dependsOn: [] });
      Object.assign(board.tasks[1], { dependsOn: ["task"] });
      board.counts.total = 2;
      const { TeamWorkspacePanel } = renderer.load<Record<string, (props: object) => unknown>>("team-panel.tsx");
      const scrolls: number[] = [];
      const container = {};
      const view = renderer.mount(TeamWorkspacePanel, samples.TeamWorkspacePanel[1], node => {
        const ref = node.props.ref;
        if (typeof ref === "function") {
          ref(mode === "measured" ? {
            measureLayout(parent: unknown, done: (x: number, y: number) => void) {
              assert.equal(parent, container);
              done(0, 540);
            },
          } : {});
        } else {
          (ref as { current: unknown }).current = node.type === "ScrollView"
            ? { scrollTo: ({ y }: { y: number }) => scrolls.push(y) } : container;
        }
      });
      const tap = (label: string) => flushDashMicrotasks(() => press(collectNodesByPredicate(view.tree,
        node => node.type === "Pressable" && textContent(node).startsWith(label))[0]));
      await flushDashMicrotasks();
      await tap("panel.swarm.subtabs.tasks");
      const [outer, list, ...rows] = collectNodesByPredicate(view.tree,
        node => node.type === "View" && typeof node.props.onLayout === "function" &&
          textContent(node).includes("panel.swarm.taskStatuses"));
      function layout(node: DashVNode, y: number) {
        const { onLayout } = node.props;
        assert.ok(typeof onLayout === "function");
        act(() => onLayout({ nativeEvent: { layout: { y } } }));
      }
      layout(list, 50);
      for (const row of rows) layout(row, 40);
      await tap("task");
      if (mode === "dragged") {
        const [scroll] = collectNodesByPredicate(view.tree, node => node.type === "ScrollView");
        const { onScrollBeginDrag } = scroll.props;
        assert.ok(typeof onScrollBeginDrag === "function");
        act(() => onScrollBeginDrag());
      }
      layout(outer, 300);
      assert.deepEqual(scrolls, mode === "measured" ? [528] : mode === "dragged" ? [78] : [78, 378]);
    });
  }
});

describe("dashboard integration across hosts", () => {
  it("binds both dashboard and badge subscriptions to each contribution and cleans them up independently", async t => {
    const { renderer, samples } = sampleWorkspace();
    Object.assign(renderer.sdk, {
      defineTranslations: (resource: object) => ({ ...resource, message: (key: string) => key }),
      settingsRpc: (name: string) => ({ name }),
    });
    const { default: contribute } = renderer.load<{ default: (client: object) => () => void }>("../index.client.tsx");
    const { transport } = samples.SwarmDashboardPanel[1];
    const surface = samples.TeamWorkspacePanel[1];
    type Surface = (props: typeof surface) => ReturnType<typeof renderer.react.createElement>;
    function register() {
      const components = new Map<string, Surface>();
      const streams = new Set<string>();
      const client = new Proxy({
        async rpc({ name }: { name: string }) {
          if (name === "team.swarm_board_detail") return transport.getBoardDetail();
          if (name === "team.swarm_events") return transport.getEvents();
          return {};
        },
        subscribe({ name }: { name: string }) {
          streams.add(name);
          return Object.assign(() => streams.delete(name), { ready: Promise.resolve() });
        },
      }, {
        get(target, key) {
          if (typeof key !== "string" || !key.startsWith("add")) return Reflect.get(target, key);
          return ({ id, Component }: { id: string; Component?: Surface }) => {
            if (Component) components.set(id, Component);
            return () => components.delete(id);
          };
        },
      });
      const dispose = contribute(client);
      t.after(dispose);
      function pair() {
        return ["swarm-dashboard", "workspace-team-badge"].map(id => {
          const Component = components.get(id);
          assert.ok(Component, id);
          return renderer.react.createElement(Component, { ...surface, key: id });
        });
      }
      return { pair, streams, dispose };
    }
    const first = register();
    const second = register();
    const { createElement, Fragment } = renderer.react;
    const view = renderer.mount(({ both }) => createElement(Fragment, null,
      both && createElement(Fragment, { key: "first" }, first.pair()),
      createElement(Fragment, { key: "second" }, second.pair())), { both: true });
    await flushDashMicrotasks();
    const expected = new Set(["team.swarm_updates", "team.swarm_directory_updates", "team.workspace_badges"]);
    assert.deepEqual(first.streams, expected);
    assert.deepEqual(second.streams, expected);
    view.rerender({ both: false });
    first.dispose();
    assert.equal(first.streams.size, 0);
    assert.deepEqual(second.streams, expected);
    view.unmount();
    second.dispose();
    assert.equal(second.streams.size, 0);
  });

  it("keeps separate panel rectangles and ignores out-of-order measurements after a resize", async () => {
    const { renderer, samples } = sampleWorkspace();
    const props = samples.SwarmDashboardPanel[1];
    const { SwarmDashboardPanel } = renderer.load<{
      SwarmDashboardPanel: (input: typeof props) => ReturnType<typeof renderer.react.createElement>;
    }>("swarm-dashboard.tsx");
    const { createElement, Fragment } = renderer.react;
    const measurements: Array<(x: number, y: number, w: number, h: number) => void> = [];
    const view = renderer.mount(() => createElement(Fragment, null,
      createElement(SwarmDashboardPanel, props), createElement(SwarmDashboardPanel, props)), {}, node => {
      if (node.props.collapsable === false) {
        (node.props.ref as { current: unknown }).current = {
          measureInWindow: (cb: typeof measurements[number]) => measurements.push(cb),
        };
      }
    });
    await flushDashMicrotasks();
    const roots = collectNodesByPredicate(view.tree, node => node.props.collapsable === false);
    assert.equal(roots.length, 2);
    measurements.length = 0;
    for (const node of [roots[0], roots[1], roots[0]]) {
      const { onLayout } = node.props;
      assert.ok(typeof onLayout === "function");
      act(() => onLayout({ nativeEvent: { layout: { width: 1024 } } }));
    }
    measurements[2](300, 0, 300, 100);
    measurements[1](200, 0, 300, 100);
    measurements[0](100, 0, 300, 100);
    const entries = () => props.presenceRegistry.getWorkspaceEntries(props.workspaceId);
    assert.deepEqual(entries().map(entry => entry.rect?.x).sort(), [200, 300]);
    view.unmount();
    assert.equal(entries().length, 0);
  });
});
