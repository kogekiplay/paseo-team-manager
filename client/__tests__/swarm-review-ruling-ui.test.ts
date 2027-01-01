import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  getSwarmBoardDetailRpc,
  getSwarmChangesRpc,
  getSwarmEventsRpc,
  swarmBoardDetailInputSchema,
  swarmChangesInputSchema,
  swarmEventsInputSchema,
  swarmPoolDecideInputSchema,
  type SwarmBoardDetailInput,
  type SwarmChangesInput,
  type SwarmChangesOutput,
  type SwarmDashboardProjectionV1,
  type SwarmEventsInput,
  type SwarmEventsOutput,
  type SwarmPoolDecideInput,
  type SwarmPoolDecideOutput,
  type SwarmPoolProjection,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmMessageSummary,
  type WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import type { SwarmEvent } from "../../shared/swarm-events.ts";
import {
  createSwarmBoard,
  postSwarmMessage,
  ruleSwarmFinding,
  type SwarmBoard,
} from "../../shared/swarm-board.ts";
import {
  SwarmActivityController,
  type SwarmActivityTransport,
} from "../swarm-activity-store.ts";
import {
  buildBoardMessageIndex,
  buildBoardMessagePresentation,
  groupReviewRulingMessages,
} from "../swarm-board-model.ts";
import { readSwarmBoardChanges } from "../swarm-dashboard-model.ts";
import type * as SwarmDashboardModule from "../swarm-dashboard.tsx";
import type * as SwarmEventDrawerModule from "../swarm-event-drawer.tsx";
import type * as SwarmPanelSectionModule from "../swarm-panel-section.tsx";
import type * as TeamPanelModule from "../team-panel.tsx";
import { createUseTranslation, readTexts } from "./helpers/app.ts";
import { createClock } from "./helpers/clock.ts";
import {
  act,
  collectNodesByPredicate,
  createRenderer,
  createTestTheme,
  findNodeByTestId,
  input as typeInput,
  press,
  settle,
  textContent,
  type VNode,
} from "./helpers/renderer.ts";
import { sampleWorkspace } from "./helpers/samples.ts";

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> & { readonly taskId: string },
): WorkspaceSwarmTaskSummary {
  return {
    parentTaskId: null,
    roleId: "backend",
    title: overrides.taskId,
    status: "in_progress",
    ownerAgentId: "agent-be",
    ownerRoleId: "backend",
    dependsOn: [],
    isolation: "inherit",
    workspaceId: "ws-1",
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    integrationStatus: "none",
    updatedAtMs: 1_700_000_000_000,
    version: 1,
    ...overrides,
  };
}

function makePool(
  overrides: Partial<SwarmPoolProjection> = {},
): SwarmPoolProjection {
  return {
    poolProjectionVersion: 1,
    poolVersion: 4,
    desiredByRole: { backend: 1, reviewer: 1 },
    workerSummaries: [],
    queueSummary: {
      ready: 0,
      waitingDependency: 0,
      waitingResource: 0,
      waitingRoleCapacity: 0,
      waitingApproval: 1,
      pendingProposals: 1,
    },
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<WorkspaceSwarmMessageSummary> & {
    readonly messageId: string;
  },
): WorkspaceSwarmMessageSummary {
  return {
    kind: "blocker",
    fromAgentId: "agent-reviewer",
    fromRoleId: "reviewer",
    toAgentId: "cmd-1",
    toRoleId: "commander",
    taskId: "task-api",
    createdAtMs: 1_700_000_010_000,
    body: "Retry can duplicate writes on rollback.",
    ...overrides,
  };
}

function makeBoard(
  overrides: Partial<WorkspaceSwarmBoardSummary> = {},
): WorkspaceSwarmBoardSummary {
  return {
    runId: "run-ruling",
    generation: 1,
    status: "active",
    revision: 10,
    eventSeq: 10,
    evictedThroughSeq: 0,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 8,
      totalRunning: 2,
      totalStandby: 0,
      totalReserved: 0,
      totalPendingWakeup: 0,
      totalAvailableSlots: 6,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    },
    counts: {
      total: 2,
      pending: 1,
      claimed: 0,
      inProgress: 1,
      blocked: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    },
    tasks: [
      makeTask({ taskId: "task-api", title: "API retry guard" }),
      makeTask({
        taskId: "task-prop",
        title: "Proposed follow-up",
        status: "pending",
        pendingReason: "waiting_approval",
        ownerAgentId: null,
        ownerRoleId: null,
      }),
    ],
    recentMessages: [],
    watchdog: {
      evaluatedAtMs: 1_700_000_010_000,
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

function makeDashboardProjection(
  board: WorkspaceSwarmBoardSummary,
  overrides: Partial<SwarmDashboardProjectionV1> = {},
): SwarmDashboardProjectionV1 {
  return {
    version: 1,
    rootCommanderId: "cmd-1",
    runId: board.runId,
    generation: board.generation,
    revision: board.revision,
    directoryComplete: true,
    truncated: false,
    membersTotal: 3,
    otherAgentsTotal: 0,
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
      {
        agentId: "agent-reviewer",
        roleId: "reviewer",
        roleKind: "worker",
        parentAgentId: "cmd-1",
        taskId: "task-api",
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: "ws-1",
        navigable: true,
      },
      {
        agentId: "agent-advisor",
        roleId: "advisor",
        roleKind: "worker",
        parentAgentId: "cmd-1",
        taskId: "task-api",
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: "ws-1",
        navigable: true,
      },
    ],
    otherAgents: [],
    messageRoutes: board.recentMessages.map((msg, idx) => ({
      messageId: msg.messageId,
      revision: msg.revision ?? idx + 1,
      toAgentIds: msg.toAgentId ? [msg.toAgentId] : [],
      audience: msg.toAgentId ? "direct" : "scoped",
      recipientCount: msg.toAgentId ? 1 : 0,
      recipientsTruncated: false,
    })),
    graph: {
      edges: [],
      rootAnnouncementCount: 0,
      retainedMessageCount: board.recentMessages.length,
      evictedThroughRevision: 0,
      edgesTruncated: false,
    },
    ...overrides,
  };
}

function makeFindingRuledEvent(
  seq: number,
  summary: "ACCEPTED" | "REJECTED",
  overrides: Partial<SwarmEvent> = {},
): SwarmEvent {
  return {
    seq,
    revision: seq,
    atMs: 1_700_000_020_000 + seq * 1_000,
    kind: "finding_ruled",
    messageId: "message-4",
    taskId: "task-api",
    actorAgentId: "cmd-1",
    actorRoleId: "commander",
    summary,
    ...overrides,
  };
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

describe("v0.24.0 Review Ruling UI: capability negotiation", () => {
  it("omits includeReviewRulings when unsupported and sends includeReviewRulings: true across detail/changes/events/loadOlder when supported", async () => {
    const scope = { workspaceId: "ws-1", rootCommanderId: "cmd-1" };

    for (const includeReviewRulings of [undefined, false, true] as const) {
      const detailInputs: SwarmBoardDetailInput[] = [];
      const changeInputs: SwarmChangesInput[] = [];
      const eventInputs: SwarmEventsInput[] = [];
      const decideInputs: SwarmPoolDecideInput[] = [];

      const board = makeBoard({ revision: 5, eventSeq: 5 });
      const transport: SwarmActivityTransport = {
        async getBoardDetail(input) {
          detailInputs.push(input);
          swarmBoardDetailInputSchema.parse(input);
          return {
            ok: true,
            found: true,
            board,
            dashboard: makeDashboardProjection(board),
          };
        },
        async getEvents(input) {
          eventInputs.push(input);
          swarmEventsInputSchema.parse(input);
          if (input.beforeSeq) {
            return {
              ok: true,
              runId: board.runId,
              generation: board.generation,
              revision: 5,
              eventSeq: 5,
              evictedThroughSeq: 0,
              events: [],
              hasMore: false,
              nextAfterSeq: 5,
              nextBeforeSeq: null,
              needsResync: false,
            };
          }
          return {
            ok: true,
            runId: board.runId,
            generation: board.generation,
            revision: 5,
            eventSeq: 5,
            evictedThroughSeq: 0,
            events: [makeFindingRuledEvent(4, "ACCEPTED")],
            hasMore: true,
            nextAfterSeq: 5,
            nextBeforeSeq: 4,
            needsResync: false,
          };
        },
        async getChanges(input) {
          changeInputs.push(input);
          swarmChangesInputSchema.parse(input);
          return {
            ok: true,
            needsResync: false,
            runId: board.runId,
            generation: board.generation,
            revision: 5,
            eventSeq: 5,
            evictedThroughSeq: 0,
            changedSections: [],
            hasMore: false,
            nextAfterSeq: 5,
            events: [],
            tasks: [],
          };
        },
        subscribeUpdates: () =>
          Object.assign(() => {}, { ready: Promise.resolve() }),
        async decidePool(input) {
          decideInputs.push(input);
          swarmPoolDecideInputSchema.parse(input);
          return { ok: true, mode: "applied" };
        },
      };

      const ctrl = new SwarmActivityController({
        ...scope,
        dashboardVersion: 1,
        // Intentionally omit poolProjectionVersion to prove non-pooled runs can still rule findings.
        poolProjectionVersion: null,
        includeReviewRulings,
        transport,
      });

      ctrl.setVisible(true);
      await settle();
      await ctrl.syncIncremental();
      await ctrl.loadOlder();

      const expectedPresent = includeReviewRulings === true;
      assert.ok(detailInputs.length >= 1);
      assert.ok(changeInputs.length >= 1);
      assert.ok(eventInputs.some((e) => e.beforeSeq === undefined));
      assert.ok(eventInputs.some((e) => e.beforeSeq === 4));

      for (const input of [...detailInputs, ...changeInputs, ...eventInputs]) {
        assert.equal(
          "includeReviewRulings" in input,
          expectedPresent,
          `includeReviewRulings key presence mismatch for option=${String(includeReviewRulings)}`,
        );
        if (expectedPresent) {
          assert.equal(input.includeReviewRulings, true);
        }
      }

      const rulingResult = await ctrl.decidePool({
        decision: "accept_finding",
        messageId: "message-4",
        reason: "Verified rollback risk",
        expectedVersion: 4,
      });
      if (expectedPresent) {
        assert.equal(rulingResult.status, "applied");
        assert.equal(decideInputs.length, 1);
        assert.equal("taskId" in decideInputs[0]!, false);
        assert.equal("authorizationId" in decideInputs[0]!, false);
        assert.equal(decideInputs[0]!.expectedVersion, 4);
      } else {
        assert.equal(rulingResult.status, "unavailable");
        assert.equal(decideInputs.length, 0);
      }

      // Pool-only task approval remains gated on poolProjectionVersion even when review rulings are enabled.
      const taskApprovalResult = await ctrl.decidePool({
        decision: "approve_task",
        taskId: "task-prop",
        expectedVersion: 1,
      });
      assert.equal(taskApprovalResult.status, "unavailable");

      ctrl.dispose();
    }
  });

  it("readSwarmBoardChanges forwards includeReviewRulings only when provided and resyncs if finding_ruled lacks recentMessages", async () => {
    const board = makeBoard({ revision: 5, eventSeq: 5 });
    const received: SwarmChangesInput[] = [];

    const okResult = await readSwarmBoardChanges(
      board,
      {
        workspaceId: "ws-1",
        rootCommanderId: "cmd-1",
        includeReviewRulings: true,
      },
      async (input): Promise<SwarmChangesOutput> => {
        received.push(input);
        swarmChangesInputSchema.parse(input);
        return {
          ok: true,
          needsResync: false,
          runId: board.runId,
          generation: board.generation,
          revision: 6,
          eventSeq: 6,
          evictedThroughSeq: 0,
          changedSections: ["messages"],
          hasMore: false,
          nextAfterSeq: 6,
          events: [makeFindingRuledEvent(6, "ACCEPTED")],
          recentMessages: [
            makeMessage({
              messageId: "message-4",
              revision: 4,
              ruling: {
                decision: "accepted",
                reason: "Confirmed fix",
                decidedByAgentId: "cmd-1",
                decidedByRoleId: "commander",
                decidedAtMs: 1_700_000_030_000,
                revision: 6,
              },
            }),
          ],
          tasks: [],
        };
      },
    );
    assert.ok(okResult);
    assert.equal(received[0]?.includeReviewRulings, true);
    assert.equal(okResult.board.recentMessages[0]?.ruling?.decision, "accepted");

    const legacyReceived: SwarmChangesInput[] = [];
    const resyncResult = await readSwarmBoardChanges(
      board,
      { workspaceId: "ws-1", rootCommanderId: "cmd-1" },
      async (input): Promise<SwarmChangesOutput> => {
        legacyReceived.push(input);
        return {
          ok: true,
          needsResync: false,
          runId: board.runId,
          generation: board.generation,
          revision: 6,
          eventSeq: 6,
          evictedThroughSeq: 0,
          changedSections: [],
          hasMore: false,
          nextAfterSeq: 6,
          events: [makeFindingRuledEvent(6, "REJECTED")],
          tasks: [],
        };
      },
    );
    assert.equal("includeReviewRulings" in legacyReceived[0]!, false);
    assert.equal(resyncResult, null);
  });
});

describe("v0.24.0 Review Ruling UI: Dashboard Overview rulings panel & Board inline rulings", () => {
  let activeUnmount: (() => void) | null = null;

  afterEach(() => {
    activeUnmount?.();
    activeUnmount = null;
  });

  async function mountDashboard(options: {
    readonly workspaceState?: Record<string, unknown>;
    readonly board: WorkspaceSwarmBoardSummary;
    readonly events?: readonly SwarmEvent[];
    readonly tab?: "overview" | "board";
    readonly locale?: "en" | "zh-CN";
    readonly decideHandler?: (
      input: SwarmPoolDecideInput,
    ) => Promise<SwarmPoolDecideOutput>;
  }) {
    const clock = createClock();
    const renderer = createRenderer(clock.globals);
    Object.assign(renderer.sdk, {
      useTranslation: createUseTranslation(options.locale ?? "zh-CN"),
    });
    renderer.state.tabStateStore.set("tab-1", {
      version: 2,
      activeTab: options.tab ?? "overview",
      sideRailTab: "collaboration",
      taskFilter: "all",
      doneExpanded: false,
    });
    renderer.state.rpcHandler = async () => ({
      workspaceId: "ws-1",
      activeCommanderId: "cmd-1",
      dashboardVersion: 1,
      poolProjectionVersion: 1,
      reviewRulingsSupported: true,
      agents: [
        {
          agentId: "cmd-1",
          title: "Alice",
          roleId: "commander",
          swarmRootCommanderId: "cmd-1",
        },
      ],
      ...options.workspaceState,
    });

    const sent = {
      detail: [] as SwarmBoardDetailInput[],
      changes: [] as SwarmChangesInput[],
      events: [] as SwarmEventsInput[],
      decide: [] as SwarmPoolDecideInput[],
    };
    const server = {
      board: options.board,
      events: [...(options.events ?? [])],
    };
    const updateListeners = new Set<
      (event: {
        readonly rootCommanderId: string | null;
        readonly runId: string | null;
        readonly generation: number;
        readonly revision: number;
        readonly eventSeq?: number;
        readonly status: WorkspaceSwarmBoardSummary["status"] | null;
        readonly reason: "board" | "capacity" | "watchdog" | "sync";
        readonly warningCount: number;
        readonly errorCount: number;
        readonly totalAvailableSlots: number;
        readonly totalReserved: number;
        readonly updatedAtMs: number;
      }) => void
    >();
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

    const transport: SwarmActivityTransport = {
      async getBoardDetail(input) {
        sent.detail.push(input);
        swarmBoardDetailInputSchema.parse(input);
        return {
          ok: true,
          found: true,
          board: server.board,
          dashboard: makeDashboardProjection(server.board),
          agentTitles: [
            { agentId: "cmd-1", title: "Alice" },
            { agentId: "agent-reviewer", title: "Code Reviewer" },
            { agentId: "agent-advisor", title: "Tech Advisor" },
          ],
        };
      },
      async getEvents(input) {
        sent.events.push(input);
        swarmEventsInputSchema.parse(input);
        return { ...page(), events: server.events, nextBeforeSeq: null };
      },
      async getChanges(input) {
        sent.changes.push(input);
        swarmChangesInputSchema.parse(input);
        return {
          ...page(),
          events: [],
          tasks: [],
          recentMessages: server.board.recentMessages,
          changedSections: ["messages"],
        };
      },
      async decidePool(input) {
        sent.decide.push(input);
        swarmPoolDecideInputSchema.parse(input);
        return options.decideHandler
          ? options.decideHandler(input)
          : { ok: true, mode: "applied" };
      },
      subscribeUpdates: (_input, onEvent) => {
        updateListeners.add(onEvent);
        return Object.assign(
          () => {
            updateListeners.delete(onEvent);
          },
          { ready: Promise.resolve() },
        );
      },
      subscribeDirectoryUpdates: () =>
        Object.assign(() => {}, { ready: Promise.resolve() }),
    };

    const { SwarmDashboardPanel } =
      renderer.load<typeof SwarmDashboardModule>("swarm-dashboard.tsx");
    const view = renderer.mount(SwarmDashboardPanel, {
      workspaceId: "ws-1",
      params: { agentId: "cmd-1", rootCommanderId: "cmd-1" },
      revision: 1,
      tab: { id: "tab-1" },
      theme: createTestTheme(),
      host: { id: "host-1" },
      layout: { compact: false },
      navigation: { openAgent() {} },
      transport,
    } as unknown as SwarmDashboardModule.SwarmDashboardPanelProps);
    activeUnmount = () => view.unmount();

    const flush = async () => {
      for (let i = 0; i < 6; i += 1) await settle();
    };
    await flush();

    return {
      view,
      renderer,
      sent,
      server,
      flush,
      get(testID: string): VNode {
        const node = findNodeByTestId(view.tree, testID);
        assert.ok(node, `Expected testID "${testID}" to exist`);
        return node;
      },
      has(testID: string): boolean {
        return findNodeByTestId(view.tree, testID) !== null;
      },
      async press(testID: string) {
        const node = findNodeByTestId(view.tree, testID);
        assert.ok(node, `Expected pressable "${testID}"`);
        await settle(() => press(node));
        await flush();
      },
      async type(testID: string, value: string) {
        const node = findNodeByTestId(view.tree, testID);
        assert.ok(node, `Expected TextInput "${testID}"`);
        await settle(() => typeInput(node, value));
        await flush();
      },
      async pushConcurrentBoardUpdate(
        nextBoard: WorkspaceSwarmBoardSummary,
        newEvents: readonly SwarmEvent[] = [],
      ) {
        server.board = nextBoard;
        if (newEvents.length > 0) {
          server.events = [...server.events, ...newEvents];
        }
        act(() => {
          for (const listener of updateListeners) {
            listener({
              rootCommanderId: "cmd-1",
              runId: nextBoard.runId,
              generation: nextBoard.generation,
              revision: nextBoard.revision,
              eventSeq: nextBoard.eventSeq ?? nextBoard.revision,
              status: nextBoard.status,
              reason: "board",
              warningCount: 0,
              errorCount: 0,
              totalAvailableSlots: 6,
              totalReserved: 0,
              updatedAtMs: 1_700_000_090_000,
            });
          }
        });
        // Advance past the 350ms update coalescer inside act() so getChanges runs cleanly.
        for (let round = 0; round < 6; round += 1) {
          await settle();
          act(() => clock.advance(100));
        }
        await flush();
      },
    };
  }

  it("hides ruling actions and shows compatibility notice when server omits reviewRulingsSupported, without altering approvals count", async () => {
    const board = makeBoard({
      ...makePool(),
      recentMessages: [
        makeMessage({ messageId: "message-4", kind: "blocker" }),
      ],
    });
    const ui = await mountDashboard({
      workspaceState: { poolProjectionVersion: 1, reviewRulingsSupported: undefined },
      board,
      tab: "overview",
    });

    assert.equal(ui.sent.detail.length > 0, true);
    for (const req of [...ui.sent.detail, ...ui.sent.events]) {
      assert.equal("includeReviewRulings" in req, false);
    }
    assert.equal(ui.has("swarm-overview-pool-rulings"), false);
    assert.equal(ui.has("swarm-overview-pool-rulings-unsupported"), true);
    assert.match(
      textContent(ui.get("swarm-overview-pool-rulings-unsupported")),
      /暂不支持审查裁决/,
    );
    // Existing approvals count remains intact.
    assert.equal(textContent(ui.get("swarm-overview-pool-approvals")), "待审批（1）");
  });

  it("groups pending vs ruled findings, enforces required reason, sends accept/reject/override with expectedVersion=ruling?.revision ?? revision, and retries with same operationId", async () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      // 1. Pending blocker -> counted
      makeMessage({
        messageId: "message-4",
        revision: 4,
        kind: "blocker",
        fromAgentId: "agent-reviewer",
        fromRoleId: "reviewer",
        taskId: "task-api",
        body: "Rollback leaks write locks",
      }),
      // 2. Pending reviewer finding -> counted
      makeMessage({
        messageId: "message-5",
        revision: 5,
        kind: "finding",
        fromAgentId: "agent-reviewer",
        fromRoleId: "reviewer",
        taskId: "task-api",
        body: "Missing idempotency key check",
      }),
      // 3. Pending advisor finding -> counted
      makeMessage({
        messageId: "message-6",
        revision: 6,
        kind: "finding",
        fromAgentId: "agent-advisor",
        fromRoleId: "advisor",
        body: "Consider narrowing transaction scope",
      }),
      // 4. Backend finding -> NOT counted in pending
      makeMessage({
        messageId: "message-7",
        revision: 7,
        kind: "finding",
        fromAgentId: "agent-be",
        fromRoleId: "backend",
        body: "General implementation note",
      }),
      // 5. Already ruled blocker -> in Ruled group, supports override with ruling.revision = 9
      makeMessage({
        messageId: "message-8",
        revision: 8,
        kind: "blocker",
        fromAgentId: "agent-reviewer",
        fromRoleId: "reviewer",
        taskId: "task-api",
        body: "Legacy timeout mismatch",
        ruling: {
          decision: "rejected",
          reason: "Timeout already covered by gateway",
          decidedByAgentId: "cmd-1",
          decidedByRoleId: "commander",
          decidedAtMs: 1_700_000_018_000,
          revision: 9,
        },
      }),
      // 6. Blocker missing revision -> ignored
      makeMessage({
        messageId: "message-9",
        kind: "blocker",
        fromAgentId: "agent-reviewer",
        fromRoleId: "reviewer",
      }),
    ];

    let failFirstAccept = true;
    const ui = await mountDashboard({
      board: makeBoard({ ...makePool(), recentMessages: messages }),
      tab: "overview",
      decideHandler: async (input) => {
        if (input.messageId === "message-4" && failFirstAccept) {
          failFirstAccept = false;
          throw new Error("network hiccup");
        }
        return { ok: true, mode: "applied" };
      },
    });

    // Capability negotiation sent includeReviewRulings: true
    assert.equal(ui.sent.detail[0]?.includeReviewRulings, true);
    assert.equal(ui.sent.events[0]?.includeReviewRulings, true);

    // Pending count is 3 (message-4, message-5, message-6), approvals count untouched at 1
    assert.equal(textContent(ui.get("swarm-overview-pool-approvals")), "待审批（1）");
    const rulingsBtn = ui.get("swarm-overview-pool-rulings");
    assert.equal(textContent(rulingsBtn), "审查裁决（3）");
    // Highlighted with warning tint when pending > 0
    const btnStyle = flattenStyle(rulingsBtn.props.style);
    assert.equal(btnStyle.borderColor, "#f59e0b48");

    // Open rulings panel
    await ui.press("swarm-overview-pool-rulings");
    assert.equal(ui.has("swarm-pool-rulings-pending-group"), true);
    assert.equal(ui.has("swarm-pool-rulings-ruled-group"), true);
    assert.equal(ui.has("swarm-pool-ruling-message-4"), true);
    assert.equal(ui.has("swarm-pool-ruling-message-5"), true);
    assert.equal(ui.has("swarm-pool-ruling-message-6"), true);
    assert.equal(ui.has("swarm-pool-ruling-message-7"), false);
    assert.equal(ui.has("swarm-pool-ruling-message-8"), true);
    assert.equal(ui.has("swarm-pool-ruling-message-9"), false);

    // Accept message-4: empty/whitespace reason must disable submit and never send RPC
    await ui.press("swarm-pool-ruling-accept-message-4");
    assert.equal(ui.get("swarm-pool-ruling-confirm-message-4").props.disabled, true);
    await ui.type("swarm-pool-ruling-reason-message-4", "   \n  ");
    assert.equal(ui.get("swarm-pool-ruling-confirm-message-4").props.disabled, true);
    // Programmatically invoking onPress with whitespace must still not send
    act(() => {
      (ui.get("swarm-pool-ruling-confirm-message-4").props.onPress as () => void)();
    });
    await ui.flush();
    assert.equal(ui.sent.decide.length, 0);

    // Enter valid reason -> first submit fails, retry reuses exact operationId & expectedVersion=4
    await ui.type("swarm-pool-ruling-reason-message-4", "  Fix rollback lock release  ");
    assert.equal(ui.get("swarm-pool-ruling-confirm-message-4").props.disabled, false);
    await ui.press("swarm-pool-ruling-confirm-message-4");
    assert.equal(ui.sent.decide.length, 1);
    assert.equal(ui.has("swarm-overview-pool-notice"), true);
    // Form stays open on failed write so user can retry cleanly
    assert.equal(ui.has("swarm-pool-ruling-form-message-4"), true);

    await ui.press("swarm-pool-ruling-confirm-message-4");
    assert.equal(ui.sent.decide.length, 2);
    assert.equal(ui.sent.decide[1]!.operationId, ui.sent.decide[0]!.operationId);
    assert.equal(ui.sent.decide[1]!.decision, "accept_finding");
    assert.equal(ui.sent.decide[1]!.messageId, "message-4");
    assert.equal(ui.sent.decide[1]!.reason, "Fix rollback lock release");
    assert.equal(ui.sent.decide[1]!.expectedVersion, 4);
    assert.equal("taskId" in ui.sent.decide[1]!, false);
    assert.equal("authorizationId" in ui.sent.decide[1]!, false);
    assert.equal(ui.has("swarm-pool-ruling-form-message-4"), false);

    // Override (改判) already-ruled message-8: default flips rejected -> accept_finding and uses ruling.revision=9
    await ui.press("swarm-pool-ruling-change-message-8");
    await ui.type("swarm-pool-ruling-reason-message-8", "Re-evaluated: gateway timeout is longer");
    await ui.press("swarm-pool-ruling-confirm-message-8");
    assert.equal(ui.sent.decide.length, 3);
    assert.equal(ui.sent.decide[2]!.decision, "accept_finding");
    assert.equal(ui.sent.decide[2]!.messageId, "message-8");
    assert.equal(ui.sent.decide[2]!.expectedVersion, 9);
    assert.equal(ui.sent.decide[2]!.reason, "Re-evaluated: gateway timeout is longer");

    // Task jump button exists and works
    assert.equal(ui.has("swarm-pool-ruling-task-message-5-task-api"), true);
  });

  it("renders BoardMessageCard ruling states, structured ruling block, and inline ruling form on BOTH non-pooled and pooled active runs", async () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-4",
        revision: 4,
        kind: "blocker",
        fromAgentId: "agent-reviewer",
        fromRoleId: "reviewer",
        body: "Race condition in cache invalidation",
      }),
      makeMessage({
        messageId: "message-5",
        revision: 5,
        kind: "finding",
        fromAgentId: "agent-advisor",
        fromRoleId: "advisor",
        body: "Split write lock scope",
        ruling: {
          decision: "accepted",
          reason: "Agreed, split lock per partition",
          decidedByAgentId: "cmd-1",
          decidedByRoleId: "commander",
          decidedAtMs: 1_700_000_040_000,
          revision: 9,
        },
      }),
    ];

    // Pure model verification: BoardMessagePresentation exposes revision, ruling, canRule
    const index = buildBoardMessageIndex(messages, null, null, null, "cmd-1");
    const pendingPres = buildBoardMessagePresentation(
      index.byMessageId.get("message-4")!,
      { canRuleFindings: true, rootCommanderId: "cmd-1" },
    );
    assert.equal(pendingPres.revision, 4);
    assert.equal(pendingPres.ruling, null);
    assert.equal(pendingPres.canRule, true);
    assert.equal(pendingPres.showRulingStatus, true);

    const ruledPres = buildBoardMessagePresentation(
      index.byMessageId.get("message-5")!,
      { canRuleFindings: true, rootCommanderId: "cmd-1" },
    );
    assert.equal(ruledPres.revision, 5);
    assert.equal(ruledPres.ruling?.decision, "accepted");
    assert.equal(ruledPres.ruling?.revision, 9);
    assert.equal(ruledPres.canRule, true);

    const readOnlyPres = buildBoardMessagePresentation(
      index.byMessageId.get("message-5")!,
      { canRuleFindings: false, rootCommanderId: "cmd-1" },
    );
    assert.equal(readOnlyPres.canRule, false);
    assert.equal(readOnlyPres.ruling?.decision, "accepted");

    // Mount non-pooled active run (poolProjectionVersion omitted, board has NO pool)
    let resolvePendingWrite: ((value: SwarmPoolDecideOutput) => void) | null =
      null;
    const ui = await mountDashboard({
      workspaceState: {
        poolProjectionVersion: undefined,
        reviewRulingsSupported: true,
      },
      board: makeBoard({ recentMessages: messages }),
      tab: "board",
      decideHandler: (input) =>
        new Promise<SwarmPoolDecideOutput>((resolve) => {
          if (input.messageId === "message-4") {
            resolvePendingWrite = resolve;
          } else {
            resolve({ ok: true, mode: "applied" });
          }
        }),
    });

    // Status capsules and structured ruling block
    assert.equal(textContent(ui.get("board-ruling-status-message-4")), "待裁决");
    assert.equal(textContent(ui.get("board-ruling-status-message-5")), "已采纳");
    assert.equal(ui.has("board-ruling-block-message-5"), true);
    const rulingBlockText = textContent(ui.get("board-ruling-block-message-5"));
    assert.match(rulingBlockText, /裁决：已采纳/);
    assert.match(rulingBlockText, /Alice/);
    assert.match(rulingBlockText, /commander/);
    assert.match(rulingBlockText, /Agreed, split lock per partition/);
    assert.equal(ui.has("board-ruling-time-message-5"), true);

    // Inline reject on pending message-4 in a NON-POOLED run
    await ui.press("board-ruling-reject-message-4");
    assert.equal(ui.get("board-ruling-submit-message-4").props.disabled, true);
    await ui.type("board-ruling-input-message-4", "   ");
    assert.equal(ui.get("board-ruling-submit-message-4").props.disabled, true);
    await ui.type("board-ruling-input-message-4", "Cache invalidation is serialized");
    assert.equal(ui.get("board-ruling-submit-message-4").props.disabled, false);

    // Trigger submit and verify anti-duplicate lock disables change button on message-5 while in flight
    const submitNode = ui.get("board-ruling-submit-message-4");
    await settle(() => press(submitNode));
    assert.equal(ui.sent.decide.length, 1);
    assert.equal(ui.sent.decide[0]!.decision, "reject_finding");
    assert.equal(ui.sent.decide[0]!.messageId, "message-4");
    assert.equal(ui.sent.decide[0]!.expectedVersion, 4);
    assert.equal(ui.sent.decide[0]!.reason, "Cache invalidation is serialized");
    assert.equal(ui.get("board-ruling-change-message-5").props.disabled, true);

    // Finish write -> lock releases and override on message-5 sends expectedVersion=9
    resolvePendingWrite!({ ok: true, mode: "applied" });
    await ui.flush();
    assert.equal(ui.get("board-ruling-change-message-5").props.disabled, false);

    await ui.press("board-ruling-change-message-5");
    await ui.type("board-ruling-input-message-5", "Revert to single lock for simplicity");
    await ui.press("board-ruling-submit-message-5");
    assert.equal(ui.sent.decide.length, 2);
    assert.equal(ui.sent.decide[1]!.decision, "reject_finding");
    assert.equal(ui.sent.decide[1]!.messageId, "message-5");
    assert.equal(ui.sent.decide[1]!.expectedVersion, 9);

    // Pooled active run ALSO supports inline Board rulings through decidePool
    const pooledUi = await mountDashboard({
      workspaceState: { reviewRulingsSupported: true, poolProjectionVersion: 1 },
      board: makeBoard({ ...makePool(), recentMessages: messages }),
      tab: "board",
    });
    await pooledUi.press("board-ruling-accept-message-4");
    await pooledUi.type("board-ruling-input-message-4", "Confirmed race in pool run");
    await pooledUi.press("board-ruling-submit-message-4");
    assert.equal(pooledUi.sent.decide.length, 1);
    assert.equal(pooledUi.sent.decide[0]!.decision, "accept_finding");
    assert.equal(pooledUi.sent.decide[0]!.messageId, "message-4");
    assert.equal(pooledUi.sent.decide[0]!.expectedVersion, 4);

    // Draining run hides inline ruling actions while preserving ruling block
    const drainingUi = await mountDashboard({
      workspaceState: { reviewRulingsSupported: true, poolProjectionVersion: 1 },
      board: makeBoard({ ...makePool(), status: "draining", recentMessages: messages }),
      tab: "board",
    });
    assert.equal(drainingUi.has("board-ruling-block-message-5"), true);
    assert.equal(drainingUi.has("board-ruling-accept-message-4"), false);
    assert.equal(drainingUi.has("board-ruling-change-message-5"), false);
  });

  it("regression (b): freezes expectedVersion when opening PoolReviewRulings and SwarmMessageCard forms so concurrent updates trigger CAS instead of silent overwrite", async () => {
    const initialMsg = makeMessage({
      messageId: "message-4",
      revision: 4,
      kind: "blocker",
      fromAgentId: "agent-reviewer",
      fromRoleId: "reviewer",
      taskId: "task-api",
      body: "Retry lock leak on rollback",
    });
    const concurrentlyRuledMsg = makeMessage({
      ...initialMsg,
      ruling: {
        decision: "rejected",
        reason: "Other commander already ruled",
        decidedByAgentId: "cmd-1",
        decidedByRoleId: "commander",
        decidedAtMs: 1_700_000_050_000,
        revision: 12,
      },
    });

    // 1. Overview PoolReviewRulings: form opened on rev 4, concurrent ruling advances to rev 12
    const overviewUi = await mountDashboard({
      board: makeBoard({
        ...makePool(),
        revision: 10,
        eventSeq: 10,
        recentMessages: [initialMsg],
      }),
      tab: "overview",
      decideHandler: async (input) =>
        input.expectedVersion === 4
          ? { ok: false, mode: "rejected", code: "VERSION_CONFLICT" }
          : { ok: true, mode: "applied" },
    });

    await overviewUi.press("swarm-overview-pool-rulings");
    await overviewUi.press("swarm-pool-ruling-accept-message-4");
    await overviewUi.type(
      "swarm-pool-ruling-reason-message-4",
      "Accept based on rev 4 snapshot",
    );

    // Concurrent ruling arrives (4 -> 12) while form is still open
    await overviewUi.pushConcurrentBoardUpdate(
      makeBoard({
        ...makePool(),
        revision: 12,
        eventSeq: 12,
        recentMessages: [concurrentlyRuledMsg],
      }),
      [makeFindingRuledEvent(12, "REJECTED", { messageId: "message-4" })],
    );
    assert.equal(overviewUi.has("swarm-pool-ruling-form-message-4"), true);

    // Submitting original draft MUST send frozen expectedVersion=4 (not 12)
    await overviewUi.press("swarm-pool-ruling-confirm-message-4");
    assert.equal(overviewUi.sent.decide.length, 1);
    assert.equal(overviewUi.sent.decide[0]!.expectedVersion, 4);
    assert.equal(overviewUi.sent.decide[0]!.decision, "accept_finding");
    assert.equal(overviewUi.has("swarm-overview-pool-notice"), true);

    // Cancelling and re-opening now snapshots the latest ruling.revision=12
    await overviewUi.press("swarm-pool-ruling-cancel-message-4");
    await overviewUi.press("swarm-pool-ruling-change-message-4");
    await overviewUi.type(
      "swarm-pool-ruling-reason-message-4",
      "Override after reviewing rev 12",
    );
    await overviewUi.press("swarm-pool-ruling-confirm-message-4");
    assert.equal(overviewUi.sent.decide.length, 2);
    assert.equal(overviewUi.sent.decide[1]!.expectedVersion, 12);

    // 2. Board SwarmMessageCard: form opened on rev 4, concurrent ruling advances to rev 12
    const boardUi = await mountDashboard({
      workspaceState: {
        poolProjectionVersion: undefined,
        reviewRulingsSupported: true,
      },
      board: makeBoard({
        revision: 10,
        eventSeq: 10,
        recentMessages: [initialMsg],
      }),
      tab: "board",
      decideHandler: async (input) =>
        input.expectedVersion === 4
          ? { ok: false, mode: "rejected", code: "VERSION_CONFLICT" }
          : { ok: true, mode: "applied" },
    });

    await boardUi.press("board-ruling-reject-message-4");
    await boardUi.type(
      "board-ruling-input-message-4",
      "Reject based on rev 4 snapshot",
    );

    await boardUi.pushConcurrentBoardUpdate(
      makeBoard({
        revision: 12,
        eventSeq: 12,
        recentMessages: [concurrentlyRuledMsg],
      }),
      [makeFindingRuledEvent(12, "REJECTED", { messageId: "message-4" })],
    );
    assert.equal(boardUi.has("board-ruling-form-message-4"), true);

    await boardUi.press("board-ruling-submit-message-4");
    assert.equal(boardUi.sent.decide.length, 1);
    assert.equal(boardUi.sent.decide[0]!.expectedVersion, 4);
    assert.equal(boardUi.sent.decide[0]!.decision, "reject_finding");
    assert.equal(boardUi.has("swarm-message-board-ruling-notice"), true);
  });

  it("regression (message-65): isolates retry keys by expectedVersion with real ruleSwarmFinding across Overview and Board", async () => {
    const identity = {
      serverId: "host-1",
      rootCommanderId: "cmd-1",
      runId: "run-ruling",
      generation: 1,
    };
    const commanderActor = {
      ...identity,
      agentId: "cmd-1",
      roleId: "commander",
      bound: true,
    };
    const reviewerActor = {
      ...identity,
      agentId: "agent-reviewer",
      roleId: "reviewer",
      bound: true,
    };

    const createRealBoardFixture = () => {
      let nowMs = 1_700_000_000_000;
      const created = createSwarmBoard({ ...identity, nowMs });
      assert.equal(created.ok, true);
      nowMs += 1_000;
      const posted = postSwarmMessage(created.board, {
        actor: reviewerActor,
        kind: "blocker",
        summary: "Rollback risk",
        body: "Rollback leaks write lock",
        operationId: "post-blocker-1",
        nowMs,
      });
      assert.equal(posted.ok, true);
      let liveBoard: SwarmBoard = posted.board;
      assert.equal(liveBoard.messages[0]?.messageId, "message-1");
      assert.equal(liveBoard.messages[0]?.revision, 1);

      const project = (includePool: boolean): WorkspaceSwarmBoardSummary =>
        makeBoard({
          ...(includePool ? makePool() : {}),
          runId: liveBoard.runId,
          generation: liveBoard.generation,
          revision: liveBoard.revision,
          eventSeq: liveBoard.revision,
          recentMessages: liveBoard.messages.map((m) => ({
            messageId: m.messageId,
            kind: m.kind,
            revision: m.revision,
            ...(m.ruling ? { ruling: m.ruling } : {}),
            fromAgentId: m.authorAgentId,
            fromRoleId: m.authorRoleId,
            toAgentId: m.toAgentIds[0] ?? null,
            toRoleId: m.toRoleIds[0] ?? null,
            taskId: m.taskId ?? null,
            createdAtMs: m.createdAtMs,
            body: m.body,
          })),
        });

      const applyRuling = (input: {
        readonly messageId: string;
        readonly decision: "accepted" | "rejected";
        readonly reason: string;
        readonly expectedVersion: number;
        readonly operationId: string;
      }) => {
        nowMs += 1_000;
        const result = ruleSwarmFinding(liveBoard, {
          actor: commanderActor,
          messageId: input.messageId,
          decision: input.decision,
          reason: input.reason,
          expectedVersion: input.expectedVersion,
          operationId: input.operationId,
          nowMs,
        });
        if (result.ok) {
          liveBoard = result.board;
        }
        return result;
      };

      return {
        getBoard: () => liveBoard,
        project,
        applyRuling,
      };
    };

    const sameReason = "Fix rollback lock release before merge";

    for (const surface of ["overview", "board"] as const) {
      const ids =
        surface === "overview"
          ? {
              accept: "swarm-pool-ruling-accept-message-1",
              change: "swarm-pool-ruling-change-message-1",
              input: "swarm-pool-ruling-reason-message-1",
              submit: "swarm-pool-ruling-confirm-message-1",
              cancel: "swarm-pool-ruling-cancel-message-1",
              form: "swarm-pool-ruling-form-message-1",
            }
          : {
              accept: "board-ruling-accept-message-1",
              change: "board-ruling-change-message-1",
              input: "board-ruling-input-message-1",
              submit: "board-ruling-submit-message-1",
              cancel: "board-ruling-cancel-message-1",
              form: "board-ruling-form-message-1",
            };

      // Part 1: Receipt lost on v1 -> external reject to v3 -> close old draft ->
      // reopen override on v3 with identical reason -> fresh opId & expectedVersion=3 -> board becomes accepted
      {
        const fixture = createRealBoardFixture();
        let dropFirstReceipt = true;
        const replayedFlags: boolean[] = [];

        const ui = await mountDashboard({
          workspaceState: {
            reviewRulingsSupported: true,
            poolProjectionVersion: surface === "overview" ? 1 : undefined,
          },
          board: fixture.project(surface === "overview"),
          tab: surface,
          decideHandler: async (input) => {
            const res = fixture.applyRuling({
              messageId: input.messageId!,
              decision:
                input.decision === "accept_finding" ? "accepted" : "rejected",
              reason: input.reason!,
              expectedVersion: input.expectedVersion,
              operationId: input.operationId,
            });
            if (!res.ok) {
              return { ok: false, mode: "rejected", code: res.code };
            }
            replayedFlags.push(res.replayed);
            if (dropFirstReceipt) {
              dropFirstReceipt = false;
              throw new Error("connection lost after commit");
            }
            return { ok: true, mode: "applied" };
          },
        });

        if (surface === "overview") {
          await ui.press("swarm-overview-pool-rulings");
        }
        await ui.press(ids.accept);
        await ui.type(ids.input, sameReason);
        await ui.press(ids.submit);

        // First submit committed on server (rev=2, accepted), but receipt was lost.
        assert.equal(ui.sent.decide.length, 1);
        assert.equal(ui.sent.decide[0]!.expectedVersion, 1);
        assert.equal(fixture.getBoard().revision, 2);
        assert.equal(fixture.getBoard().messages[0]?.ruling?.decision, "accepted");
        assert.equal(ui.has(ids.form), true);

        // External ruling rejects message-1 at rev=3.
        const externalReject = fixture.applyRuling({
          messageId: "message-1",
          decision: "rejected",
          reason: "Externally rejected at rev 3",
          expectedVersion: 2,
          operationId: "external-reject-op",
        });
        assert.equal(externalReject.ok, true);
        assert.equal(fixture.getBoard().revision, 3);
        assert.equal(fixture.getBoard().messages[0]?.ruling?.decision, "rejected");
        assert.equal(fixture.getBoard().messages[0]?.ruling?.revision, 3);

        // Sync updated rev=3 board into UI, then close old draft and reopen override on rev=3.
        await ui.pushConcurrentBoardUpdate(
          fixture.project(surface === "overview"),
          [makeFindingRuledEvent(3, "REJECTED", { revision: 3, messageId: "message-1" })],
        );
        await ui.press(ids.cancel);
        assert.equal(ui.has(ids.form), false);

        await ui.press(ids.change);
        await ui.type(ids.input, sameReason);
        await ui.press(ids.submit);

        // Must send a BRAND NEW operationId and expectedVersion=3 (never replay v1 opId).
        assert.equal(ui.sent.decide.length, 2);
        assert.notEqual(
          ui.sent.decide[1]!.operationId,
          ui.sent.decide[0]!.operationId,
          `${surface}: new draft on v3 must not replay lost v1 operationId`,
        );
        assert.equal(ui.sent.decide[1]!.expectedVersion, 3);
        assert.equal(ui.sent.decide[1]!.decision, "accept_finding");
        assert.equal(ui.sent.decide[1]!.reason, sameReason);
        assert.deepEqual(replayedFlags, [false, false]);
        assert.equal(fixture.getBoard().revision, 4);
        assert.equal(fixture.getBoard().messages[0]?.ruling?.decision, "accepted");
        assert.equal(fixture.getBoard().messages[0]?.ruling?.revision, 4);
        assert.equal(fixture.getBoard().messages[0]?.ruling?.reason, sameReason);
      }

      // Part 2: Same open draft retried directly after dropped receipt still reuses opId & expectedVersion=1
      {
        const fixture = createRealBoardFixture();
        let dropFirstReceipt = true;
        const replayedFlags: boolean[] = [];

        const ui = await mountDashboard({
          workspaceState: {
            reviewRulingsSupported: true,
            poolProjectionVersion: surface === "overview" ? 1 : undefined,
          },
          board: fixture.project(surface === "overview"),
          tab: surface,
          decideHandler: async (input) => {
            const res = fixture.applyRuling({
              messageId: input.messageId!,
              decision:
                input.decision === "accept_finding" ? "accepted" : "rejected",
              reason: input.reason!,
              expectedVersion: input.expectedVersion,
              operationId: input.operationId,
            });
            if (!res.ok) {
              return { ok: false, mode: "rejected", code: res.code };
            }
            replayedFlags.push(res.replayed);
            if (dropFirstReceipt) {
              dropFirstReceipt = false;
              throw new Error("connection lost after commit");
            }
            return { ok: true, mode: "applied" };
          },
        });

        if (surface === "overview") {
          await ui.press("swarm-overview-pool-rulings");
        }
        await ui.press(ids.accept);
        await ui.type(ids.input, sameReason);
        await ui.press(ids.submit);
        assert.equal(ui.sent.decide.length, 1);
        assert.equal(ui.has(ids.form), true);

        // Retry directly without closing the open draft -> idempotent replay on v1
        await ui.press(ids.submit);
        assert.equal(ui.sent.decide.length, 2);
        assert.equal(
          ui.sent.decide[1]!.operationId,
          ui.sent.decide[0]!.operationId,
          `${surface}: direct retry on open draft must reuse operationId`,
        );
        assert.equal(ui.sent.decide[1]!.expectedVersion, 1);
        assert.deepEqual(replayedFlags, [false, true]);
        assert.equal(ui.has(ids.form), false);
        assert.equal(fixture.getBoard().revision, 2);
        assert.equal(fixture.getBoard().messages[0]?.ruling?.decision, "accepted");
      }
    }
  });
});

describe("v0.24.0 Review Ruling UI: finding_ruled activity stream & sidebar panel", () => {
  it("renders finding_ruled with ACCEPTED green / REJECTED orange tones, localized labels, readable copy, and zero raw English tokens", async () => {
    const theme = createTestTheme();
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-4",
        revision: 4,
        ruling: {
          decision: "accepted",
          reason: "Fix retry lock leak",
          decidedByAgentId: "cmd-1",
          decidedByRoleId: "commander",
          decidedAtMs: 1_700_000_030_000,
          revision: 11,
        },
      }),
    ];
    const events: SwarmEvent[] = [
      makeFindingRuledEvent(11, "ACCEPTED", { messageId: "message-4" }),
      makeFindingRuledEvent(12, "REJECTED", { messageId: "message-7" }),
    ];

    for (const locale of ["zh-CN", "en"] as const) {
      const clock = createClock();
    const renderer = createRenderer(clock.globals);
      Object.assign(renderer.sdk, {
        useTranslation: createUseTranslation(locale),
      });
      const { SwarmEventFeed } =
        renderer.load<typeof SwarmEventDrawerModule>("swarm-event-drawer.tsx");
      const view = renderer.mount(SwarmEventFeed, {
        events,
        recentMessages: messages,
        totalEventCount: events.length,
        filter: { taskId: null, kind: null },
        evictedThroughSeq: 0,
        needsResync: false,
        hasMoreOlder: false,
        loadingOlder: false,
        theme: theme as never,
        embedded: true,
        onChangeFilter() {},
        onLoadOlder() {},
        onResync() {},
      });

      const acceptedCard = findNodeByTestId(view.tree, "swarm-event-item-11");
      const rejectedCard = findNodeByTestId(view.tree, "swarm-event-item-12");
      assert.ok(acceptedCard);
      assert.ok(rejectedCard);

      const acceptedTexts = readTexts(acceptedCard).join(" ");
      const rejectedTexts = readTexts(rejectedCard).join(" ");

      // Never expose raw protocol identifiers
      for (const combined of [acceptedTexts, rejectedTexts]) {
        assert.doesNotMatch(combined, /\b(ACCEPTED|REJECTED|finding_ruled)\b/);
      }

      if (locale === "zh-CN") {
        assert.match(acceptedTexts, /审查裁决/);
        assert.match(acceptedTexts, /已采纳/);
        assert.match(acceptedTexts, /已采纳审查意见 #4：Fix retry lock leak/);
        assert.match(rejectedTexts, /审查裁决/);
        assert.match(rejectedTexts, /已驳回/);
        assert.match(rejectedTexts, /已驳回审查意见 #7/);
      } else {
        assert.match(acceptedTexts, /Review decision/);
        assert.match(acceptedTexts, /Accepted/);
        assert.match(acceptedTexts, /Accepted review finding #4: Fix retry lock leak/);
        assert.match(rejectedTexts, /Review decision/);
        assert.match(rejectedTexts, /Rejected/);
        assert.match(rejectedTexts, /Rejected review finding #7/);
      }

      // Verify badge border/background tone colors: ACCEPTED = green (#22c55e), REJECTED = orange (#f59e0b)
      const acceptedBadges = collectNodesByPredicate(acceptedCard, (node) => {
        const s = flattenStyle(node.props.style);
        return s.borderColor === "#22c55e55";
      });
      assert.ok(acceptedBadges.length >= 1, "ACCEPTED event should use green statusSuccess tone");

      const rejectedBadges = collectNodesByPredicate(rejectedCard, (node) => {
        const s = flattenStyle(node.props.style);
        return s.borderColor === "#f59e0b55";
      });
      assert.ok(rejectedBadges.length >= 1, "REJECTED event should use orange statusWarning tone");

      view.unmount();
    }
  });

  it("regression (a): does not leak latest override ruling.reason onto historical finding_ruled events of the same finding", () => {
    const theme = createTestTheme();
    // message-4 was accepted at rev 6, then overridden to rejected at rev 12.
    const latestReason = "Reverted after load test regression";
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-4",
        revision: 4,
        ruling: {
          decision: "rejected",
          reason: latestReason,
          decidedByAgentId: "cmd-1",
          decidedByRoleId: "commander",
          decidedAtMs: 1_700_000_050_000,
          revision: 12,
        },
      }),
    ];
    const events: SwarmEvent[] = [
      makeFindingRuledEvent(6, "ACCEPTED", {
        revision: 6,
        messageId: "message-4",
      }),
      makeFindingRuledEvent(12, "REJECTED", {
        revision: 12,
        messageId: "message-4",
      }),
    ];

    for (const locale of ["zh-CN", "en"] as const) {
      const clock = createClock();
    const renderer = createRenderer(clock.globals);
      Object.assign(renderer.sdk, {
        useTranslation: createUseTranslation(locale),
      });
      const { SwarmEventFeed } =
        renderer.load<typeof SwarmEventDrawerModule>("swarm-event-drawer.tsx");
      const view = renderer.mount(SwarmEventFeed, {
        events,
        recentMessages: messages,
        totalEventCount: events.length,
        filter: { taskId: null, kind: null },
        evictedThroughSeq: 0,
        needsResync: false,
        hasMoreOlder: false,
        loadingOlder: false,
        theme: theme as never,
        embedded: true,
        onChangeFilter() {},
        onLoadOlder() {},
        onResync() {},
      });

      const historicalAccepted = findNodeByTestId(view.tree, "swarm-event-item-6");
      const latestRejected = findNodeByTestId(view.tree, "swarm-event-item-12");
      assert.ok(historicalAccepted);
      assert.ok(latestRejected);

      const historicalText = readTexts(historicalAccepted).join(" ");
      const latestText = readTexts(latestRejected).join(" ");

      // Historical ACCEPTED event must NOT show the newer override rejection reason.
      assert.equal(historicalText.includes(latestReason), false);
      // Latest REJECTED event matches ruling.revision === 12 and MUST show its reason.
      assert.equal(latestText.includes(latestReason), true);
      if (locale === "zh-CN") {
        assert.match(historicalText, /已采纳审查意见 #4/);
        assert.match(latestText, /已驳回审查意见 #4：Reverted after load test regression/);
      } else {
        assert.match(historicalText, /Accepted review finding #4/);
        assert.match(latestText, /Rejected review finding #4: Reverted after load test regression/);
      }

      view.unmount();
    }
  });

  it("regression (c): hydrates sidebar ruling capsules on first Feed open without manual refresh, and avoids extra detail RPCs on unsupported or finding-free boards", async () => {
    const strippedBoard = makeBoard({
      revision: 6,
      eventSeq: 6,
      snapshotUpdatedAtMs: 1_700_000_060_000,
      recentMessages: [
        // workspace_state strips revision and ruling per contract v3
        makeMessage({
          messageId: "message-4",
          kind: "blocker",
        }),
      ],
    });
    const hydratedBoard = makeBoard({
      revision: 6,
      eventSeq: 6,
      snapshotUpdatedAtMs: 1_700_000_060_000,
      recentMessages: [
        makeMessage({
          messageId: "message-4",
          revision: 4,
          kind: "blocker",
          ruling: {
            decision: "accepted",
            reason: "Confirmed fix",
            decidedByAgentId: "cmd-1",
            decidedByRoleId: "commander",
            decidedAtMs: 1_700_000_055_000,
            revision: 6,
          },
        }),
      ],
    });
    const mentionOnlyBoard = makeBoard({
      revision: 6,
      eventSeq: 6,
      recentMessages: [
        makeMessage({
          messageId: "message-5",
          kind: "mention",
          body: "Ping teammate",
        }),
      ],
    });

    // 1. Standalone SwarmPanelSection: supported + unhydrated blocker -> auto-hydrates on first Feed open (no manual refresh)
    {
      const detailInputs: SwarmBoardDetailInput[] = [];
      const { renderer, samples } = sampleWorkspace();
      Object.assign(renderer.sdk, {
        useTranslation: createUseTranslation("zh-CN"),
      });
      renderer.state.rpcHandler = async (def, input) => {
        if (def === getSwarmBoardDetailRpc) {
          detailInputs.push(input as SwarmBoardDetailInput);
          swarmBoardDetailInputSchema.parse(input);
          return { ok: true, found: true, board: hydratedBoard };
        }
        if (def === getSwarmEventsRpc) {
          return {
            ok: true,
            runId: strippedBoard.runId,
            generation: strippedBoard.generation,
            revision: strippedBoard.revision,
            eventSeq: strippedBoard.eventSeq ?? 0,
            evictedThroughSeq: 0,
            events: [],
            hasMore: false,
            nextAfterSeq: strippedBoard.eventSeq ?? 0,
            nextBeforeSeq: null,
            needsResync: false,
          };
        }
        return {};
      };

      const { SwarmPanelSection } =
        renderer.load<typeof SwarmPanelSectionModule>("swarm-panel-section.tsx");
      const [, sampleProps] = samples.SwarmPanelSection;
      const view = renderer.mount(SwarmPanelSection, {
        ...sampleProps,
        board: strippedBoard,
        rootCommanderId: "cmd-1",
        reviewRulingsSupported: true,
      } as unknown as SwarmPanelSectionModule.SwarmPanelSectionProps);
      for (let i = 0; i < 4; i += 1) await settle();

      // Still on Tree subtab -> 0 detail calls yet
      assert.equal(detailInputs.length, 0);

      // Open Feed subtab for the first time (no manual Refresh click!)
      const feedTab = collectNodesByPredicate(
        view.tree,
        (node) =>
          node.type === "Pressable" && /动态|Feed/i.test(textContent(node)),
      )[0];
      assert.ok(feedTab);
      await settle(() => press(feedTab));
      for (let i = 0; i < 6; i += 1) await settle();

      assert.equal(detailInputs.length, 1);
      assert.equal(detailInputs[0]!.includeReviewRulings, true);
      const capsule = findNodeByTestId(view.tree, "swarm-feed-ruling-message-4");
      assert.ok(capsule, "Ruling capsule must appear on first Feed open without manual refresh");
      assert.equal(textContent(capsule), "已采纳");
      view.unmount();
    }

    // 2. Unsupported legacy server OR board without blocker/finding -> 0 extra detail requests on Feed open
    for (const [reviewRulingsSupported, board] of [
      [false, strippedBoard],
      [true, mentionOnlyBoard],
    ] as const) {
      const detailInputs: SwarmBoardDetailInput[] = [];
      const { renderer, samples } = sampleWorkspace();
      Object.assign(renderer.sdk, {
        useTranslation: createUseTranslation("zh-CN"),
      });
      renderer.state.rpcHandler = async (def, input) => {
        if (def === getSwarmBoardDetailRpc) {
          detailInputs.push(input as SwarmBoardDetailInput);
          return { ok: true, found: true, board: hydratedBoard };
        }
        if (def === getSwarmEventsRpc) {
          return {
            ok: true,
            runId: board.runId,
            generation: board.generation,
            revision: board.revision,
            eventSeq: board.eventSeq ?? 0,
            evictedThroughSeq: 0,
            events: [],
            hasMore: false,
            nextAfterSeq: board.eventSeq ?? 0,
            nextBeforeSeq: null,
            needsResync: false,
          };
        }
        return {};
      };

      const { SwarmPanelSection } =
        renderer.load<typeof SwarmPanelSectionModule>("swarm-panel-section.tsx");
      const [, sampleProps] = samples.SwarmPanelSection;
      const view = renderer.mount(SwarmPanelSection, {
        ...sampleProps,
        board,
        rootCommanderId: "cmd-1",
        reviewRulingsSupported,
      } as unknown as SwarmPanelSectionModule.SwarmPanelSectionProps);
      for (let i = 0; i < 4; i += 1) await settle();

      const feedTab = collectNodesByPredicate(
        view.tree,
        (node) =>
          node.type === "Pressable" && /动态|Feed/i.test(textContent(node)),
      )[0];
      assert.ok(feedTab);
      await settle(() => press(feedTab));
      for (let i = 0; i < 4; i += 1) await settle();

      assert.equal(detailInputs.length, 0);
      view.unmount();
    }

    // 3. TeamWorkspacePanel: auto-fetched hydrated detailBoard is preserved and forwarded so first Feed open renders capsule with 0 duplicate detail calls
    {
      const detailInputs: SwarmBoardDetailInput[] = [];
      const { renderer, samples } = sampleWorkspace();
      Object.assign(renderer.sdk, {
        useTranslation: createUseTranslation("zh-CN"),
      });
      const baseHandler = renderer.state.rpcHandler;
      renderer.state.rpcHandler = async (def, input) => {
        if (def === getSwarmBoardDetailRpc) {
          detailInputs.push(input as SwarmBoardDetailInput);
          swarmBoardDetailInputSchema.parse(input);
          return {
            ok: true,
            found: true,
            board: {
              ...hydratedBoard,
              ...makePool(),
              recentMessages: [
                makeMessage({
                  messageId: "message-4",
                  revision: 4,
                  kind: "blocker",
                  ruling: {
                    decision: "rejected",
                    reason: "Covered by gateway",
                    decidedByAgentId: "cmd-1",
                    decidedByRoleId: "commander",
                    decidedAtMs: 1_700_000_055_000,
                    revision: 6,
                  },
                }),
              ],
            },
          };
        }
        if (def === getSwarmEventsRpc) {
          return {
            ok: true,
            runId: strippedBoard.runId,
            generation: strippedBoard.generation,
            revision: strippedBoard.revision,
            eventSeq: strippedBoard.eventSeq ?? 0,
            evictedThroughSeq: 0,
            events: [],
            hasMore: false,
            nextAfterSeq: strippedBoard.eventSeq ?? 0,
            nextBeforeSeq: null,
            needsResync: false,
          };
        }
        const res = await baseHandler(def, input);
        if (res && typeof res === "object" && "workspaceId" in res) {
          return {
            ...(res as Record<string, unknown>),
            poolProjectionVersion: 1,
            reviewRulingsSupported: true,
            swarmBoard: strippedBoard,
          };
        }
        return res;
      };

      const { TeamWorkspacePanel } =
        renderer.load<typeof TeamPanelModule>("team-panel.tsx");
      const [, sampleProps] = samples.TeamWorkspacePanel;
      const view = renderer.mount(
        TeamWorkspacePanel,
        sampleProps as unknown as Parameters<
          typeof TeamPanelModule.TeamWorkspacePanel
        >[0],
      );
      for (let i = 0; i < 6; i += 1) await settle();
      assert.equal(detailInputs.length, 1);
      assert.equal(detailInputs[0]!.includeReviewRulings, true);

      const feedTab = collectNodesByPredicate(
        view.tree,
        (node) =>
          node.type === "Pressable" && /动态|Feed/i.test(textContent(node)),
      )[0];
      assert.ok(feedTab);
      await settle(() => press(feedTab));
      for (let i = 0; i < 4; i += 1) await settle();

      const capsule = findNodeByTestId(view.tree, "swarm-feed-ruling-message-4");
      assert.ok(capsule, "TeamWorkspacePanel should immediately show hydrated ruling capsule on first Feed open");
      assert.equal(textContent(capsule), "已驳回");
      assert.equal(detailInputs.length, 1, "Should reuse hydrated detailBoard without duplicate detail RPC");
      view.unmount();
    }
  });

  it("negotiates includeReviewRulings in SwarmPanelSection and TeamWorkspacePanel and displays ruling capsules in sidebar feed", async () => {
    for (const supported of [false, true] as const) {
      const detailInputs: SwarmBoardDetailInput[] = [];
      const eventInputs: SwarmEventsInput[] = [];
      const changeInputs: SwarmChangesInput[] = [];

      const { renderer, samples } = sampleWorkspace();
      Object.assign(renderer.sdk, {
        useTranslation: createUseTranslation("zh-CN"),
      });
      const baseBoard = makeBoard({
        recentMessages: [
          makeMessage({
            messageId: "message-4",
            revision: 4,
            ruling: supported
              ? {
                  decision: "accepted",
                  reason: "Confirmed fix",
                  decidedByAgentId: "cmd-1",
                  decidedByRoleId: "commander",
                  decidedAtMs: 1_700_000_030_000,
                  revision: 6,
                }
              : undefined,
          }),
        ],
      });

      renderer.state.rpcHandler = async (def, input) => {
        if (def === getSwarmBoardDetailRpc) {
          detailInputs.push(input as SwarmBoardDetailInput);
          swarmBoardDetailInputSchema.parse(input);
          return { ok: true, found: true, board: baseBoard };
        }
        if (def === getSwarmEventsRpc) {
          eventInputs.push(input as SwarmEventsInput);
          swarmEventsInputSchema.parse(input);
          return {
            ok: true,
            runId: baseBoard.runId,
            generation: baseBoard.generation,
            revision: baseBoard.revision,
            eventSeq: baseBoard.eventSeq ?? 0,
            evictedThroughSeq: 0,
            events: [],
            hasMore: false,
            nextAfterSeq: baseBoard.eventSeq ?? 0,
            nextBeforeSeq: null,
            needsResync: false,
          };
        }
        if (def === getSwarmChangesRpc) {
          changeInputs.push(input as SwarmChangesInput);
          swarmChangesInputSchema.parse(input);
          return {
            ok: true,
            needsResync: false,
            runId: baseBoard.runId,
            generation: baseBoard.generation,
            revision: baseBoard.revision,
            eventSeq: baseBoard.eventSeq ?? 0,
            evictedThroughSeq: 0,
            changedSections: [],
            hasMore: false,
            nextAfterSeq: baseBoard.eventSeq ?? 0,
            events: [],
            tasks: [],
          };
        }
        return {};
      };

      const { SwarmPanelSection } =
        renderer.load<typeof SwarmPanelSectionModule>("swarm-panel-section.tsx");
      const [, sampleProps] = samples.SwarmPanelSection;
      const panelProps = {
        ...sampleProps,
        board: baseBoard,
        rootCommanderId: "cmd-1",
        reviewRulingsSupported: supported,
        boardVersionToken: 1,
      } as unknown as SwarmPanelSectionModule.SwarmPanelSectionProps;
      const view = renderer.mount(SwarmPanelSection, panelProps);
      for (let i = 0; i < 4; i += 1) await settle();

      // Trigger manual refresh -> exercises loadBoardDetail RPC
      const refreshBtn = collectNodesByPredicate(
        view.tree,
        (node) =>
          node.type === "Pressable" &&
          /刷新|Refresh/i.test(textContent(node)),
      )[0];
      assert.ok(refreshBtn, "Sidebar Refresh button should exist");
      await settle(() => press(refreshBtn));
      for (let i = 0; i < 4; i += 1) await settle();

      assert.ok(detailInputs.length >= 1);
      assert.equal("includeReviewRulings" in detailInputs[0]!, supported);
      if (supported) {
        assert.equal(detailInputs[0]!.includeReviewRulings, true);
      }

      // Switch to sidebar Feed subtab -> exercises getEvents RPC and renders ruling capsule
      const feedTab = collectNodesByPredicate(
        view.tree,
        (node) =>
          node.type === "Pressable" &&
          /动态|Feed/i.test(textContent(node)),
      )[0];
      assert.ok(feedTab, "Sidebar Feed subtab should exist");
      await settle(() => press(feedTab));
      for (let i = 0; i < 4; i += 1) await settle();

      // Bump boardVersionToken -> exercises incremental getChanges RPC
      view.rerender({
        ...panelProps,
        boardVersionToken: 2,
      });
      for (let i = 0; i < 4; i += 1) await settle();

      assert.ok(eventInputs.length >= 1);
      assert.equal("includeReviewRulings" in eventInputs[0]!, supported);
      assert.ok(changeInputs.length >= 1);
      assert.equal("includeReviewRulings" in changeInputs[0]!, supported);
      if (supported) {
        assert.equal(eventInputs[0]!.includeReviewRulings, true);
        assert.equal(changeInputs[0]!.includeReviewRulings, true);
        const capsule = findNodeByTestId(view.tree, "swarm-feed-ruling-message-4");
        assert.ok(capsule, "Sidebar feed should show ruling status capsule");
        assert.equal(textContent(capsule), "已采纳");
      } else {
        assert.equal(
          findNodeByTestId(view.tree, "swarm-feed-ruling-message-4"),
          null,
        );
      }
      view.unmount();
    }
  });

  it("TeamWorkspacePanel forwards reviewRulingsSupported from workspace_state into SwarmPanelSection and board detail RPC", async () => {
    const detailInputs: SwarmBoardDetailInput[] = [];
    const { renderer, samples } = sampleWorkspace();
    const baseHandler = renderer.state.rpcHandler;
    renderer.state.rpcHandler = async (def, input) => {
      if (def === getSwarmBoardDetailRpc) {
        detailInputs.push(input as SwarmBoardDetailInput);
        swarmBoardDetailInputSchema.parse(input);
      }
      const res = await baseHandler(def, input);
      if (res && typeof res === "object" && "workspaceId" in res) {
        return {
          ...(res as Record<string, unknown>),
          poolProjectionVersion: 1,
          reviewRulingsSupported: true,
        };
      }
      return res;
    };

    const { TeamWorkspacePanel } =
      renderer.load<typeof TeamPanelModule>("team-panel.tsx");
    const [, sampleProps] = samples.TeamWorkspacePanel;
    const view = renderer.mount(
      TeamWorkspacePanel,
      sampleProps as unknown as Parameters<
        typeof TeamPanelModule.TeamWorkspacePanel
      >[0],
    );
    for (let i = 0; i < 6; i += 1) await settle();

    assert.ok(detailInputs.length >= 1);
    assert.equal(
      detailInputs.every((input) => input.includeReviewRulings === true),
      true,
    );
    view.unmount();
  });

  it("groupReviewRulingMessages excludes self-authored commander blockers and non-review findings from pending", () => {
    const grouped = groupReviewRulingMessages(
      [
        makeMessage({
          messageId: "message-1",
          revision: 1,
          kind: "blocker",
          fromAgentId: "cmd-1",
          fromRoleId: "commander",
        }),
        makeMessage({
          messageId: "message-2",
          revision: 2,
          kind: "finding",
          fromAgentId: "worker-1",
          fromRoleId: "frontend",
        }),
        makeMessage({
          messageId: "message-3",
          revision: 3,
          kind: "finding",
          fromAgentId: "rev-1",
          fromRoleId: "reviewer",
        }),
      ],
      "cmd-1",
    );
    assert.deepEqual(
      grouped.pending.map((m) => m.messageId),
      ["message-3"],
    );
    assert.deepEqual(grouped.ruled, []);
  });
});
