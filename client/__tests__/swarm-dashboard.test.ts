import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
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

  it("v0.20.0 Wave 3B: wires four-tab shell, v1 capability negotiation, empty-run/revoked guards, cross-tab linkages, and strict UI hygiene", () => {
    const dashboardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard.tsx"),
      "utf8",
    );
    const dashboardModelSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard-model.ts"),
      "utf8",
    );

    // 1. Four-tab params & legacy Zod union schema compatibility
    assert.match(dashboardSrc, /SWARM_DASHBOARD_ACCEPTED_PARAM_TABS/);
    assert.match(dashboardSrc, /DashboardTabStateLegacyV1Schema/);
    assert.match(dashboardSrc, /normalizeSwarmDashboardTabState/);
    assert.match(dashboardSrc, /resolveSwarmDashboardRetarget/);

    // 2. Capability negotiation (dashboardVersion === 1 ? 1 : null) & host isolation
    assert.match(
      dashboardSrc,
      /workspaceState\.dashboardVersion === 1 \? 1 : null/,
    );
    assert.match(dashboardSrc, /hostId:\s*host\.id/);
    assert.match(dashboardSrc, /dashboardVersion:\s*effectiveDashboardVersion/);
    assert.match(dashboardSrc, /isLegacyServer = effectiveDashboardVersion !== 1/);

    // 3. Authoritative empty run & directoryRevoked & scopeKey reset
    assert.match(dashboardSrc, /resolveSwarmDashboardRenderBranch\(/);
    assert.match(dashboardSrc, /if \(renderBranch === "loading"\)/);
    assert.match(dashboardSrc, /if \(renderBranch === "error"\)/);
    assert.match(dashboardSrc, /snapshot\.directoryRevoked/);
    assert.match(dashboardSrc, /snapshot\.scopeKey/);
    assert.match(dashboardSrc, /setBoardFilter\(DEFAULT_BOARD_MESSAGE_FILTER\)/);

    // 4. Strict official vs otherAgents metrics isolation + 4-tab view mounting
    assert.match(dashboardSrc, /buildOfficialMembersModel/);
    assert.match(dashboardSrc, /buildOtherAgentsModel/);
    assert.match(dashboardSrc, /buildSwarmHeaderMetricsSummary/);
    assert.match(dashboardSrc, /<SwarmOtherAgentsSummaryCard/);
    assert.match(dashboardSrc, /<SwarmMessageBoard/);
    assert.match(dashboardSrc, /<SwarmMembersView/);
    assert.match(dashboardSrc, /<SwarmGraph/);

    // 5. Cross-tab linkages
    assert.match(dashboardSrc, /handleFilterBoardByMember/);
    assert.match(dashboardSrc, /handleFilterBoardAnnouncements/);
    assert.match(dashboardSrc, /handleFocusMemberInGraph/);
    assert.match(dashboardSrc, /handleJumpToActivityEvent/);
    assert.match(dashboardSrc, /handleOpenMembersTab/);
    assert.match(dashboardSrc, /controller\?\.setFocusedMemberId/);

    // 6. Strict hygiene: zero setInterval, zero HTML/SVG tags, zero em-dash, zero controller.dispose
    for (const [name, src] of [
      ["swarm-dashboard.tsx", dashboardSrc],
      ["swarm-dashboard-model.ts", dashboardModelSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /\bsetInterval\s*\(/,
        `${name} must never use setInterval`,
      );
      assert.doesNotMatch(
        src,
        /<(?:div|span|button|input|svg|path|circle|rect|table|tr|td|ul|li|h[1-6]|p|a)\b/i,
        `${name} must use RN primitives only (zero HTML/SVG)`,
      );
      assert.ok(
        !src.includes("\u2014"),
        `${name} must contain zero em-dash characters`,
      );
    }
    assert.doesNotMatch(dashboardSrc, /controller\.dispose\(\)/);
  });

  it("v0.20.0 Wave 5B: enforces P1-4/P1-5/P1-6 and P2-2/P2-3/P2-4/P2-5 invariants in swarm-dashboard.tsx", () => {
    const dashboardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard.tsx"),
      "utf8",
    );

    // P1-4: unified live-directory navigation guard for task owners, board participants, and open-agent handler
    assert.match(dashboardSrc, /resolveSwarmAgentNavigation\(/);
    assert.match(dashboardSrc, /canNavigateAgent=\{canNavigateAgent\}/);
    assert.match(dashboardSrc, /task=\{resolvedOwnerTask\}/);

    // P1-5: Overview task card -> Board task messages jump + external scroll contract
    assert.match(dashboardSrc, /overview\.viewTaskMessages/);
    assert.match(dashboardSrc, /handleViewTaskMessages/);
    assert.match(dashboardSrc, /boardContainerYRef/);
    assert.match(
      dashboardSrc,
      /onRequestExternalScroll=\{handleRequestBoardExternalScroll\}/,
    );

    // P1-6: deep-link consumption gated on root resolution + settled scope
    assert.match(dashboardSrc, /canConsumeSwarmDashboardRetarget\(/);

    // P2-2: Graph -> Members cross-tab jump & external member card scroll contract
    assert.match(
      dashboardSrc,
      /onViewMemberInMembers=\{handleViewMemberInMembers\}/,
    );
    assert.match(dashboardSrc, /membersContainerYRef/);
    assert.match(
      dashboardSrc,
      /scrollTargetMemberId=\{membersScrollRequest\?\.memberId \?\? null\}/,
    );
    assert.match(
      dashboardSrc,
      /scrollRequestSeq=\{membersScrollRequest\?\.seq \?\? 0\}/,
    );
    assert.match(
      dashboardSrc,
      /onScrollMemberHandled=\{handleMembersScrollHandled\}/,
    );
    assert.match(
      dashboardSrc,
      /onRequestExternalScroll=\{handleRequestMembersExternalScroll\}/,
    );

    // P2-3: unified 4-tab directoryRevoked banner & liveBadge precedence
    assert.match(dashboardSrc, /testID="swarm-dashboard-revoked-banner"/);
    assert.match(dashboardSrc, /resolveSwarmDashboardLiveBadge\(/);

    // P2-4: monotonic scope token + synchronous render-phase authoritative refs
    assert.match(dashboardSrc, /scopeTokenRef/);
    assert.match(dashboardSrc, /activeBriefTokenRef/);
    assert.match(dashboardSrc, /authoritativeScopeKeyRef/);
    assert.match(dashboardSrc, /activeControllerRef/);
    assert.match(dashboardSrc, /opToken === scopeTokenRef\.current/);
    assert.match(dashboardSrc, /jumpScopeToken === scopeTokenRef\.current/);

    // P2-5: Strict-Mode safe instance ID via useId() + measureSeqRef/presenceScopeKeyRef guard
    assert.doesNotMatch(dashboardSrc, /nextSwarmDashboardInstanceSeq/);
    assert.match(dashboardSrc, /useId\(\)/);
    assert.match(dashboardSrc, /measureSeqRef/);
    assert.match(dashboardSrc, /presenceScopeKeyRef/);
  });

  it("v0.20.0 Wave 6B: verifies Round 2 #2/#3 UI contracts in swarm-dashboard.tsx and swarm-task-links.tsx", () => {
    const dashboardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard.tsx"),
      "utf8",
    );
    const taskLinksSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-task-links.tsx"),
      "utf8",
    );

    // R2-2-P1-4: non-navigable task owner renders static View/Text (not Pressable)
    assert.match(taskLinksSrc, /isSwarmTaskOwnerInteractive\(/);
    assert.match(taskLinksSrc, /if \(!navigable\)/);
    assert.match(taskLinksSrc, /swarm-task-owner-static-/);

    // R2-2-P1-5 & P2-2: Board & Members externalScrollLayoutVersion + ref reset + top tab Members scroll
    assert.match(dashboardSrc, /boardExternalLayoutVersion/);
    assert.match(
      dashboardSrc,
      /externalScrollLayoutVersion=\{boardExternalLayoutVersion\}/,
    );
    assert.match(dashboardSrc, /membersExternalLayoutVersion/);
    assert.match(
      dashboardSrc,
      /externalScrollLayoutVersion=\{membersExternalLayoutVersion\}/,
    );
    assert.match(dashboardSrc, /handleSelectTab\(item\.id\)/);
    assert.match(dashboardSrc, /if \(nextTab === "members"\)/);
    assert.match(dashboardSrc, /boardContainerYRef\.current = null/);
    assert.match(dashboardSrc, /membersContainerYRef\.current = null/);

    // R2-2-P2-1 & P2-3: dedicated revoked/degraded/reconnecting keys & no unresolvedRootTitle reuse
    assert.match(dashboardSrc, /dashboard\.revokedTitle/);
    assert.match(dashboardSrc, /dashboard\.revokedBody/);
    assert.match(dashboardSrc, /dashboard\.directoryDegradedNotice/);
    assert.match(dashboardSrc, /resolveSwarmDashboardDegradationNotices\(/);
    assert.doesNotMatch(
      dashboardSrc,
      /swarm-dashboard-revoked-banner[\s\S]{0,400}dashboard\.unresolvedRootTitle/,
    );

    // R2-2-P2-5: never republishes cached rect from previous scope
    assert.match(dashboardSrc, /lastMeasuredRectRef\.current = null/);
    assert.doesNotMatch(
      dashboardSrc,
      /publishPresence\(latestPresenceRectRef\.current\)/,
    );

    // R2-3-P2-2: Overview task message links pass messageRoutes to skip private messages
    assert.match(
      dashboardSrc,
      /buildSwarmTaskMessageLinkMap\(\s*board\?\.recentMessages,\s*effectiveDashboard\?\.messageRoutes \?\? null/,
    );

    // Compliance: zero `as any`, zero `setInterval`, zero HTML/SVG tags
    for (const [name, src] of [
      ["swarm-dashboard.tsx", dashboardSrc],
      ["swarm-task-links.tsx", taskLinksSrc],
    ] as const) {
      assert.doesNotMatch(src, /\bas\s+any\b/, `${name} must have zero 'as any'`);
      assert.doesNotMatch(src, /\bsetInterval\s*\(/, `${name} must have zero setInterval`);
      assert.doesNotMatch(
        src,
        /<(?:div|span|button|input|svg|path|circle|rect|table|tr|td|ul|li|h[1-6]|p|a)\b/i,
        `${name} must use RN primitives only`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// v0.20.0 Fix Wave 7B: Real-component React + RN virtual-tree regression tests
// Covers R3-2-P1-2 (SwarmCollaborationView file claims), R3-2-P2-1
// (SwarmDashboardPanel commit-phase useLayoutEffect presence cleanup before
// passive effects), and R3-2-P2-2 (narrow Overview contract deep-link & Board
// jump pending scroll on layout ready).
// ---------------------------------------------------------------------------

interface DashVNode {
  readonly type: string | ((props: Record<string, unknown>) => unknown);
  readonly props: Record<string, unknown>;
  readonly children: readonly DashVChild[];
}

type DashVChild = DashVNode | string | number | boolean | null | undefined;

interface ComponentInstanceState {
  hookIndex: number;
  hooks: unknown[];
  pendingLayoutEffects: Array<{
    index: number;
    deps: readonly unknown[] | undefined;
    create: () => void | (() => void);
  }>;
  pendingPassiveEffects: Array<{
    index: number;
    deps: readonly unknown[] | undefined;
    create: () => void | (() => void);
  }>;
  layoutCleanups: Map<number, (() => void) | undefined>;
  layoutDeps: Map<number, readonly unknown[] | undefined>;
  passiveCleanups: Map<number, (() => void) | undefined>;
  passiveDeps: Map<number, readonly unknown[] | undefined>;
}

interface DashHarnessState {
  instances: Map<string, ComponentInstanceState>;
  activeInstance: ComponentInstanceState | null;
  mountedKeysInRender: Set<string>;
  unmountedKeys: Set<string>;
  idSeq: number;
  windowDimensions: { width: number; height: number };
  rpcHandler: (rpcDef: unknown, input: unknown) => Promise<unknown>;
  tabStateStore: Map<string, unknown>;
  toastCalls: Array<{ message: string; variant: string | undefined }>;
  /** What the panel opened through the layout of its workspace. */
  layoutOpenCalls: unknown[];
  onUpdate: (() => void) | null;
}

function createDashHarnessState(): DashHarnessState {
  return {
    instances: new Map(),
    activeInstance: null,
    mountedKeysInRender: new Set(),
    unmountedKeys: new Set(),
    idSeq: 0,
    windowDimensions: { width: 1200, height: 800 },
    rpcHandler: async () => ({}),
    tabStateStore: new Map(),
    toastCalls: [],
    layoutOpenCalls: [],
    onUpdate: null,
  };
}

const dashHarness = createDashHarnessState();

function dashDepsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function normalizeDashChildren(raw: unknown): DashVChild[] {
  if (raw === undefined || raw === null || typeof raw === "boolean") return [];
  if (Array.isArray(raw)) {
    const out: DashVChild[] = [];
    for (const item of raw) {
      out.push(...normalizeDashChildren(item));
    }
    return out;
  }
  return [raw as DashVChild];
}

function createDashVNode(
  type: DashVNode["type"],
  props: Record<string, unknown> | null,
  ...extraChildren: unknown[]
): DashVNode {
  const safeProps = props ? { ...props } : {};
  const children =
    extraChildren.length > 0
      ? normalizeDashChildren(extraChildren)
      : normalizeDashChildren(safeProps.children);
  return { type, props: safeProps, children };
}

function getActiveInst(): ComponentInstanceState {
  const inst = dashHarness.activeInstance;
  if (!inst) {
    throw new Error("React hook called outside component render");
  }
  return inst;
}

const DASH_REACT_SHIMS = {
  useState<T>(
    initial: T | (() => T),
  ): [T, (next: T | ((prev: T) => T)) => void] {
    const inst = getActiveInst();
    const idx = inst.hookIndex++;
    if (!(idx in inst.hooks)) {
      inst.hooks[idx] =
        typeof initial === "function" ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const prev = inst.hooks[idx] as T;
      const value =
        typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      if (!Object.is(prev, value)) {
        inst.hooks[idx] = value;
        dashHarness.onUpdate?.();
      }
    };
    return [inst.hooks[idx] as T, setState];
  },
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const inst = getActiveInst();
    const idx = inst.hookIndex++;
    const existing = inst.hooks[idx] as
      | { value: T; deps: readonly unknown[] | undefined }
      | undefined;
    if (!existing || dashDepsChanged(existing.deps, deps)) {
      const value = factory();
      inst.hooks[idx] = { value, deps };
      return value;
    }
    return existing.value;
  },
  useCallback<T extends (...args: never[]) => unknown>(
    fn: T,
    deps?: readonly unknown[],
  ): T {
    return DASH_REACT_SHIMS.useMemo(() => fn, deps);
  },
  useRef<T>(initial: T): { current: T } {
    const inst = getActiveInst();
    const idx = inst.hookIndex++;
    if (!(idx in inst.hooks)) {
      inst.hooks[idx] = { current: initial };
    }
    return inst.hooks[idx] as { current: T };
  },
  useId(): string {
    const inst = getActiveInst();
    const idx = inst.hookIndex++;
    if (!(idx in inst.hooks)) {
      dashHarness.idSeq += 1;
      inst.hooks[idx] = `:r${dashHarness.idSeq}:`;
    }
    return inst.hooks[idx] as string;
  },
  useEffect(
    create: () => void | (() => void),
    deps?: readonly unknown[],
  ): void {
    const inst = getActiveInst();
    const idx = inst.hookIndex++;
    inst.pendingPassiveEffects.push({ index: idx, deps, create });
  },
  useLayoutEffect(
    create: () => void | (() => void),
    deps?: readonly unknown[],
  ): void {
    const inst = getActiveInst();
    const idx = inst.hookIndex++;
    inst.pendingLayoutEffects.push({ index: idx, deps, create });
  },
  useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T {
    const inst = getActiveInst();
    const idx = inst.hookIndex++;
    const snap = getSnapshot();
    const rec = inst.hooks[idx] as
      | { subscribe: typeof subscribe; unsub?: () => void }
      | undefined;
    if (!rec || rec.subscribe !== subscribe) {
      rec?.unsub?.();
      const unsub = subscribe(() => {
        dashHarness.onUpdate?.();
      });
      inst.hooks[idx] = { subscribe, unsub };
    }
    return snap;
  },
};

function installDashTestHooks(): void {
  const bag = globalThis as Record<string, unknown>;
  bag.__SWARM_DASH_TEST_REACT__ = {
    ...DASH_REACT_SHIMS,
    Fragment: "Fragment",
    createElement: createDashVNode,
  };
  bag.__SWARM_DASH_TEST_HARNESS__ = dashHarness;

  const prefix = "swarm-dash-test-stub:";
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "react" ||
        specifier === "react/jsx-runtime" ||
        specifier === "react-native" ||
        specifier === "@getpaseo/plugin/client" ||
        specifier === "@getpaseo/plugin/client/ui"
      ) {
        return { url: `${prefix}${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === `${prefix}react`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            const R = globalThis.__SWARM_DASH_TEST_REACT__;
            export const useState = (...a) => R.useState(...a);
            export const useMemo = (...a) => R.useMemo(...a);
            export const useCallback = (...a) => R.useCallback(...a);
            export const useRef = (...a) => R.useRef(...a);
            export const useId = (...a) => R.useId(...a);
            export const useEffect = (...a) => R.useEffect(...a);
            export const useLayoutEffect = (...a) => R.useLayoutEffect(...a);
            export const useSyncExternalStore = (...a) => R.useSyncExternalStore(...a);
            export const Fragment = R.Fragment;
            export const createElement = (...a) => R.createElement(...a);
            export default R;
          `,
        };
      }
      if (url === `${prefix}react/jsx-runtime`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            const R = globalThis.__SWARM_DASH_TEST_REACT__;
            export const Fragment = R.Fragment;
            export function jsx(type, props, key) { return R.createElement(type, key !== undefined ? { ...props, key } : props); }
            export function jsxs(type, props, key) { return R.createElement(type, key !== undefined ? { ...props, key } : props); }
          `,
        };
      }
      if (url === `${prefix}react-native`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export const View = "View";
            export const Text = "Text";
            export const Pressable = "Pressable";
            export const StyleSheet = { create: (s) => s };
            export function useWindowDimensions() {
              return globalThis.__SWARM_DASH_TEST_HARNESS__.windowDimensions;
            }
          `,
        };
      }
      if (url === `${prefix}@getpaseo/plugin/client`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            const R = globalThis.__SWARM_DASH_TEST_REACT__;
            export function defineTranslations(x) { return x; }
            // The SDK throws for these two mistakes as well, which takes the whole panel down.
            function checkMessage({ resources: { en } }, key, params) {
              const find = (path) => path.split(".").reduce((node, name) => node?.[name], en);
              const text = find(key) ?? find(key + "_other");
              if (typeof text !== "string") throw new Error("Unknown translation key: " + key);
              for (const [, name] of text.matchAll(/{{-?\\s*([^},\\s]+)/g)) {
                if (params?.[name] === undefined) {
                  throw new Error("Missing translation value: " + name + " (" + key + ")");
                }
              }
            }
            export function useTranslation(messages) {
              const t = (key, params) => {
                checkMessage(messages, key, params);
                return params ? key + ":" + JSON.stringify(params) : key;
              };
              return { locale: "en", t };
            }
            export function useRpc(rpcDef) {
              return R.useCallback((input) => globalThis.__SWARM_DASH_TEST_HARNESS__.rpcHandler(rpcDef, input), [rpcDef]);
            }
            export function useWorkspaceLayout(_workspaceId, selector) {
              const state = {
                panes: [
                  {
                    tabs: [
                      { id: "tab-1", active: true },
                      { id: "tab-narrow", active: true },
                    ],
                    activeTabId: "tab-1",
                  },
                ],
              };
              if (typeof selector === "function") return selector(state);
              const open = (target) => {
                globalThis.__SWARM_DASH_TEST_HARNESS__.layoutOpenCalls.push(target);
              };
              return { open };
            }
            export function useTabState(tab, _schema, initial) {
              const key = (tab && tab.id) || "default-tab";
              const store = globalThis.__SWARM_DASH_TEST_HARNESS__.tabStateStore;
              const [val, setVal] = R.useState(() => store.has(key) ? store.get(key) : initial);
              const update = R.useCallback((next) => {
                store.set(key, next);
                setVal(next);
              }, [key]);
              return [val, update];
            }
          `,
        };
      }
      if (url === `${prefix}@getpaseo/plugin/client/ui`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export const Icon = "Icon";
            export const Loading = "Loading";
            export const ScrollView = "ScrollView";
            export const TextInput = "TextInput";
            export const Modal = "Modal";
            export const FlatList = "FlatList";
            export function useToast() {
              const show = (message, options) => {
                globalThis.__SWARM_DASH_TEST_HARNESS__.toastCalls.push({ message, variant: options?.variant });
              };
              return { show, info: () => {}, error: () => {}, success: () => {} };
            }
          `,
        };
      }
      if (url.endsWith(".json")) {
        const filePath = fileURLToPath(url);
        return {
          format: "json",
          shortCircuit: true,
          source: fs.readFileSync(filePath, "utf8"),
        };
      }
      if (url.endsWith(".tsx")) {
        const filePath = fileURLToPath(url);
        const rawSource = fs.readFileSync(filePath, "utf8");
        const transpiled = ts.transpileModule(rawSource, {
          fileName: filePath,
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        return {
          format: "module",
          shortCircuit: true,
          source: transpiled.outputText,
        };
      }
      return nextLoad(url, context);
    },
  });
}

installDashTestHooks();

const collaborationModule = (await import(
  pathToFileURL(path.join(REPO_ROOT, "client", "swarm-collaboration.tsx")).href
)) as {
  SwarmCollaborationView: (props: Record<string, unknown>) => DashVNode;
};

const dashboardModule = (await import(
  pathToFileURL(path.join(REPO_ROOT, "client", "swarm-dashboard.tsx")).href
)) as {
  SwarmDashboardPanel: (props: Record<string, unknown>) => DashVNode;
};

function createTestTheme(): Record<string, unknown> {
  return {
    colors: {
      background: "#111",
      surface0: "#161616",
      surface1: "#1c1c1c",
      surface2: "#222",
      border: "#333",
      foreground: "#eee",
      foregroundMuted: "#999",
      accent: "#3b82f6",
      accentForeground: "#fff",
      statusSuccess: "#22c55e",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
    },
  };
}

function expandDashTree(
  node: DashVChild,
  pathKey: string,
  refBindings: {
    readonly onScrollViewRef?: (refObj: { current: unknown }) => void;
    readonly onRootViewRef?: (refObj: { current: unknown }) => void;
    /** Reports every component the tree renders, since the result keeps only host nodes. */
    readonly onComponent?: (
      name: string,
      props: Record<string, unknown>,
    ) => void;
  },
): DashVChild {
  if (!node || typeof node !== "object") return node;
  if (typeof node.type === "function") {
    const fnName = node.type.name || "Anon";
    refBindings.onComponent?.(fnName, node.props);
    const keyProp = node.props.key !== undefined ? String(node.props.key) : "";
    const instanceKey = `${pathKey}/${fnName}${keyProp ? `:${keyProp}` : ""}`;
    let inst = dashHarness.instances.get(instanceKey);
    if (!inst) {
      inst = {
        hookIndex: 0,
        hooks: [],
        pendingLayoutEffects: [],
        pendingPassiveEffects: [],
        layoutCleanups: new Map(),
        layoutDeps: new Map(),
        passiveCleanups: new Map(),
        passiveDeps: new Map(),
      };
      dashHarness.instances.set(instanceKey, inst);
    }
    dashHarness.mountedKeysInRender.add(instanceKey);
    const prevActive = dashHarness.activeInstance;
    dashHarness.activeInstance = inst;
    inst.hookIndex = 0;
    inst.pendingLayoutEffects = [];
    inst.pendingPassiveEffects = [];
    let rendered: unknown;
    try {
      rendered = node.type(node.props);
    } finally {
      dashHarness.activeInstance = prevActive;
    }
    return expandDashTree(rendered as DashVChild, instanceKey, refBindings);
  }

  // Attach host refs for ScrollView and root View
  const rawRef = node.props.ref as { current: unknown } | undefined;
  if (rawRef && typeof rawRef === "object") {
    if (node.type === "ScrollView") {
      refBindings.onScrollViewRef?.(rawRef);
    } else if (node.type === "View" && node.props.collapsable === false) {
      refBindings.onRootViewRef?.(rawRef);
    }
  }

  const hostKeyProp =
    node.props.key !== undefined ? `:k=${String(node.props.key)}` : "";
  const hostPathKey = `${pathKey}${hostKeyProp}`;
  const expandedChildren = node.children.map((child, idx) =>
    expandDashTree(child, `${hostPathKey}.${idx}`, refBindings),
  );
  return {
    type: node.type,
    props: node.props,
    children: expandedChildren,
  };
}

function flushDashLayoutEffects(): void {
  // Run layout cleanups for unmounted instances first
  for (const key of dashHarness.unmountedKeys) {
    const inst = dashHarness.instances.get(key);
    if (!inst) continue;
    for (const cleanup of inst.layoutCleanups.values()) {
      cleanup?.();
    }
    inst.layoutCleanups.clear();
  }
  // Then run changed layout effects on mounted instances
  for (const inst of dashHarness.instances.values()) {
    const pending = inst.pendingLayoutEffects.splice(0);
    for (const eff of pending) {
      const prevDeps = inst.layoutDeps.get(eff.index);
      if (
        !inst.layoutDeps.has(eff.index) ||
        dashDepsChanged(prevDeps, eff.deps)
      ) {
        inst.layoutCleanups.get(eff.index)?.();
        inst.layoutDeps.set(eff.index, eff.deps);
        const cleanup = eff.create();
        inst.layoutCleanups.set(
          eff.index,
          typeof cleanup === "function" ? cleanup : undefined,
        );
      }
    }
  }
}

function flushDashPassiveEffects(): void {
  for (const key of dashHarness.unmountedKeys) {
    const inst = dashHarness.instances.get(key);
    if (!inst) continue;
    for (const cleanup of inst.passiveCleanups.values()) {
      cleanup?.();
    }
    inst.passiveCleanups.clear();
    dashHarness.instances.delete(key);
  }
  dashHarness.unmountedKeys.clear();
  for (const inst of dashHarness.instances.values()) {
    const pending = inst.pendingPassiveEffects.splice(0);
    for (const eff of pending) {
      const prevDeps = inst.passiveDeps.get(eff.index);
      if (
        !inst.passiveDeps.has(eff.index) ||
        dashDepsChanged(prevDeps, eff.deps)
      ) {
        inst.passiveCleanups.get(eff.index)?.();
        inst.passiveDeps.set(eff.index, eff.deps);
        const cleanup = eff.create();
        inst.passiveCleanups.set(
          eff.index,
          typeof cleanup === "function" ? cleanup : undefined,
        );
      }
    }
  }
}

function findNodeByTestId(node: DashVChild, testID: string): DashVNode | null {
  if (!node || typeof node !== "object") return null;
  if (node.props.testID === testID) return node;
  for (const child of node.children) {
    const found = findNodeByTestId(child, testID);
    if (found) return found;
  }
  return null;
}

function collectNodesByPredicate(
  node: DashVChild,
  pred: (n: DashVNode) => boolean,
  out: DashVNode[] = [],
): DashVNode[] {
  if (!node || typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  for (const child of node.children) {
    collectNodesByPredicate(child, pred, out);
  }
  return out;
}

async function flushDashMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("v0.20.0 Fix Wave 7B: Round 3 #2 real-component regressions", () => {
  it("R3-2-P1-2: SwarmCollaborationView renders static non-interactive label for file claim owner absent from v1 directory with 0 openAgent calls, and uses resolved v1 workspaceId for present navigable owner", () => {
    dashHarness.instances.clear();
    dashHarness.unmountedKeys.clear();
    dashHarness.onUpdate = null;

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

    dashHarness.mountedKeysInRender = new Set();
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
    dashHarness.instances.clear();
    dashHarness.mountedKeysInRender = new Set();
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
    dashHarness.instances.clear();
    dashHarness.unmountedKeys.clear();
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
      const prevMounted = new Set(dashHarness.instances.keys());
      dashHarness.mountedKeysInRender = new Set();
      const tree = expandDashTree(
        createDashVNode(dashboardModule.SwarmDashboardPanel, props),
        "dash-root",
        {
          onRootViewRef: (refObj) => {
            refObj.current = rootViewMock;
          },
        },
      );
      for (const key of prevMounted) {
        if (!dashHarness.mountedKeysInRender.has(key)) {
          dashHarness.unmountedKeys.add(key);
        }
      }
      return tree;
    };

    // 1. Mount scope A -> commit layout effects + passive effects -> A registered at x=600
    renderPanel(currentProps);
    flushDashLayoutEffects();
    flushDashPassiveEffects();
    await flushDashMicrotasks();
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-A").length, 1);
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-A")[0]?.rect?.x, 600);
    assert.equal(
      presenceRegistry.getWorkspaceEntries("ws-A")[0]?.rootCommanderId,
      "cmd-A",
    );

    // 2. Switch to scope B (with B's measureInWindow pending, NOT completed yet).
    //    Flush ONLY commit-phase useLayoutEffect — do NOT flush passive useEffect!
    measureMode = "pending";
    currentProps = {
      ...currentProps,
      workspaceId: "ws-B",
      params: { agentId: "cmd-B", rootCommanderId: "cmd-B" },
    };
    renderPanel(currentProps);
    flushDashLayoutEffects();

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

    // Now flush passive effects and complete B's measurement -> B registers at x=120
    flushDashPassiveEffects();
    await flushDashMicrotasks();
    assert.ok(pendingMeasurements.length >= 1);
    pendingMeasurements[pendingMeasurements.length - 1]!(120, 40, 520, 760);
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-B").length, 1);
    assert.equal(presenceRegistry.getWorkspaceEntries("ws-B")[0]?.rect?.x, 120);

    // 3. Unmount: flush ONLY commit-phase layout cleanups -> B unregistered BEFORE passive effects!
    for (const key of dashHarness.instances.keys()) {
      dashHarness.unmountedKeys.add(key);
    }
    flushDashLayoutEffects();
    assert.equal(
      presenceRegistry.getWorkspaceEntries("ws-B").length,
      0,
      "unmount must synchronously unregister presence entry in commit-phase useLayoutEffect before passive effects",
    );
    flushDashPassiveEffects();
  });

  it("R3-2-P2-2: narrow Overview contract deep-link scrolls outer ScrollView to exact summed Y offset once collaboration and contract card layouts report", async () => {
    dashHarness.instances.clear();
    dashHarness.unmountedKeys.clear();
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
        const prevMounted = new Set(dashHarness.instances.keys());
        dashHarness.mountedKeysInRender = new Set();
        latestTree = expandDashTree(
          createDashVNode(dashboardModule.SwarmDashboardPanel, props),
          "dash-narrow-root",
          {
            onScrollViewRef: (refObj) => {
              refObj.current = scrollViewMock;
            },
          },
        );
        for (const key of prevMounted) {
          if (!dashHarness.mountedKeysInRender.has(key)) {
            dashHarness.unmountedKeys.add(key);
          }
        }
        flushDashLayoutEffects();
        flushDashPassiveEffects();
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
    for (const key of dashHarness.instances.keys()) {
      dashHarness.unmountedKeys.add(key);
    }
    flushDashLayoutEffects();
    flushDashPassiveEffects();
  });
});

describe("v0.20.0 Fix Wave 8B: Round 4 #2 real-component regressions", () => {
  it("R4-2-P1-2: SwarmCollaborationView fails closed (static label, 0 openAgent) on v1 server when dashboard is null, and keeps legacy fallback when isLegacyServer=true", () => {
    dashHarness.instances.clear();
    dashHarness.unmountedKeys.clear();
    dashHarness.onUpdate = null;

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
    dashHarness.instances.clear();
    dashHarness.unmountedKeys.clear();
    dashHarness.tabStateStore.clear();
    dashHarness.onUpdate = null;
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
        const prevMounted = new Set(dashHarness.instances.keys());
        dashHarness.mountedKeysInRender = new Set();
        latestTree = expandDashTree(
          createDashVNode(dashboardModule.SwarmDashboardPanel, props),
          "dash-p2-1-root",
          {
            onScrollViewRef: (refObj) => {
              refObj.current = scrollViewMock;
            },
          },
        );
        for (const key of prevMounted) {
          if (!dashHarness.mountedKeysInRender.has(key)) {
            dashHarness.unmountedKeys.add(key);
          }
        }
        flushDashLayoutEffects();
        flushDashPassiveEffects();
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

    for (const key of dashHarness.instances.keys()) {
      dashHarness.unmountedKeys.add(key);
    }
    flushDashLayoutEffects();
    flushDashPassiveEffects();
  });

  it("R4-2-P2-2: switching Run A -> Run B with identical dimensions remounts scope-keyed Overview measurement subtree, discards stale Run A onLayout, and accurately scrolls Run B contract deep-link", async () => {
    dashHarness.instances.clear();
    dashHarness.unmountedKeys.clear();
    dashHarness.tabStateStore.clear();
    dashHarness.onUpdate = null;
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
        const prevMounted = new Set(dashHarness.instances.keys());
        dashHarness.mountedKeysInRender = new Set();
        latestTree = expandDashTree(
          createDashVNode(dashboardModule.SwarmDashboardPanel, props),
          "dash-p2-2-root",
          {
            onScrollViewRef: (refObj) => {
              refObj.current = scrollViewMock;
            },
          },
        );
        for (const key of prevMounted) {
          if (!dashHarness.mountedKeysInRender.has(key)) {
            dashHarness.unmountedKeys.add(key);
          }
        }
        flushDashLayoutEffects();
        flushDashPassiveEffects();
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

    for (const key of dashHarness.instances.keys()) {
      dashHarness.unmountedKeys.add(key);
    }
    flushDashLayoutEffects();
    flushDashPassiveEffects();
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
  for (const key of dashHarness.instances.keys()) {
    dashHarness.unmountedKeys.add(key);
  }
  flushDashLayoutEffects();
  flushDashPassiveEffects();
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
  dashHarness.onUpdate = null;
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
  /** The props of the first component of each name in the last render. */
  const components = new Map<string, Record<string, unknown>>();
  const render = async (): Promise<void> => {
    for (let pass = 0; pass < 4; pass += 1) {
      const mounted = [...dashHarness.instances.keys()];
      dashHarness.mountedKeysInRender = new Set();
      components.clear();
      tree = expandDashTree(
        createDashVNode(dashboardModule.SwarmDashboardPanel, props),
        "pool-dash",
        {
          onScrollViewRef: (ref) => {
            ref.current = scrollView;
          },
          onComponent: (name, componentProps) => {
            if (!components.has(name)) components.set(name, componentProps);
          },
        },
      );
      for (const key of mounted) {
        if (!dashHarness.mountedKeysInRender.has(key)) {
          dashHarness.unmountedKeys.add(key);
        }
      }
      flushDashLayoutEffects();
      flushDashPassiveEffects();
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
    components,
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
      dashboard: makePool({ poolVersion: 3, desiredByRole: { backend: 9 } }),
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
    (onChangeFilter as (filter: { taskId: string }) => void)({ taskId: "t-2" });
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
    checkPool("SwarmMessageBoard");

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
    // Nothing on the page depends on this one yet, so look at the source.
    const source = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-dashboard.tsx"),
      "utf8",
    );
    assert.match(
      source,
      /buildOfficialMembersModel\(\{[^}]*\bpool: snapshot\.pool,/,
    );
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
    const muted = "#999";
    const accent = "#3b82f6";
    const warning = "#f59e0b";
    const danger = "#ef4444";
    assert.deepEqual(
      tasks.map(({ taskId }) => {
        const badge = ui.get(`swarm-task-priority-${taskId}`);
        const [label] = badge.children as DashVNode[];
        return [
          collectDashText(label),
          flattenDashStyle(label.props.style).color,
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
