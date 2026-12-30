// How much of the dashboard an update draws again, in a run as large as a run can be. The blocks
// and the rows are memoized, and one prop that is a new object every time would silently undo that.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SwarmActivityTransport } from "../swarm-activity-store.ts";
import type * as SwarmDashboardModule from "../swarm-dashboard.tsx";
import { createLargeRun } from "./helpers/large-run.ts";
import {
  act,
  collectNodesByPredicate,
  createTestTheme,
  press,
  settle,
  textContent,
  type VNode,
} from "./helpers/renderer.ts";
import { sampleWorkspace } from "./helpers/samples.ts";

/** How often each component renders. */
type Renders = Readonly<Record<string, number>>;
/** A worker rests or stops, another agent gets to work, a message comes in, or a task moves on. */
type Change = "rest" | "stop" | "otherAgent" | "message" | "task";

interface Page {
  readonly activeTab: "overview" | "board" | "members" | "graph";
  readonly sideRailTab?: "collaboration" | "activity";
  /** The ID of a button that opens one more part of the page. */
  readonly opens?: string;
  /** What each change draws, next to `FRAME` and `SYNC`. */
  readonly draws: Readonly<Record<Change, Renders>>;
}

const once = (...names: readonly string[]): Renders =>
  Object.fromEntries(names.map((name) => [name, 1]));

/** These two can show that a sync is on its way, and then that it is done. */
const SYNC: Renders = { LiveBadge: 3, RefreshButton: 2 };
const PANEL = once("SwarmDashboardPanel");
const PANEL_AND_HEADER = once("SwarmDashboardPanel", "SwarmDashboardHeader");
/** The panel hands out the news, and the header has the numbers of the run. */
const FRAME: Page["draws"] = {
  rest: PANEL_AND_HEADER,
  stop: PANEL,
  otherAgent: PANEL,
  message: PANEL_AND_HEADER,
  task: PANEL_AND_HEADER,
};

const POOL_SECTION: Renders = {
  ...once("SwarmOverview", "SwarmPoolSection"),
  PoolButton: 3,
};
const TASK_CARD = once(
  "SwarmOverview",
  "SwarmTaskBoard",
  "TaskColumn",
  "SwarmTaskCard",
  "SwarmTaskDependencyBadges",
  "SwarmTaskMetaBadges",
  "SwarmTaskOwnerLink",
  "SwarmTaskPoolBadges",
);
const OVERVIEW: Page = {
  activeTab: "overview",
  draws: {
    rest: POOL_SECTION,
    // The pool section and the card both have the notice.
    stop: { ...POOL_SECTION, ...TASK_CARD, StoppedNotice: 2 },
    otherAgent: once("SwarmOverview", "SwarmOtherAgentsSummaryCard", "OtherAgentRow"),
    message: once(
      "SwarmOverview",
      "SwarmOverviewSidePanels",
      "SwarmCollaborationView",
      "CollaborationMessage",
    ),
    task: { ...TASK_CARD, ...once("SwarmOverviewSidePanels") },
  },
};
const ACTIVITY_FEED = once("SwarmOverviewSidePanels", "SwarmEventFeed", "SwarmEventItem");

const MESSAGE_BOARD: Page = {
  activeTab: "board",
  draws: {
    rest: {},
    stop: {},
    otherAgent: {},
    message: once("SwarmMessageBoard", "SwarmMessageCard"),
    task: {},
  },
};

const MEMBER_ROW = [
  "OfficialMemberRow",
  "StatusPill",
  "TaskHistory",
  "WorkerAuthorization",
  "WorkerProgress",
  "WorkerStopNotice",
];
const BUSY_MEMBER_ROW = [...MEMBER_ROW, "TaskPill"];
const ROLE_ROW: Renders = { ...once("WorkerPoolCard", "PoolRoleRow"), StepButton: 2 };

const GRAPH: Page = {
  activeTab: "graph",
  draws: {
    rest: once("SwarmGraph", "SwarmGraphCanvas", "GraphNode"),
    stop: once("SwarmGraph"),
    otherAgent: {},
    // Two lines with their arrowheads: that of the message, and one that now fits as well.
    message: { ...once("SwarmGraph", "SwarmGraphCanvas"), GraphSegment: 6, GraphBadge: 2 },
    task: once("SwarmGraph"),
  },
};

const PAGES: Readonly<Record<string, Page>> = {
  overview: OVERVIEW,
  "overview with the activity feed": {
    activeTab: "overview",
    sideRailTab: "activity",
    draws: {
      ...OVERVIEW.draws,
      message: { ...once("SwarmOverview"), ...ACTIVITY_FEED },
      task: { ...TASK_CARD, ...ACTIVITY_FEED },
    },
  },
  "overview with the form for new tasks": {
    ...OVERVIEW,
    opens: "swarm-overview-pool-enqueue",
  },
  "overview with the approvals": { ...OVERVIEW, opens: "swarm-overview-pool-approvals" },
  "message board": MESSAGE_BOARD,
  members: {
    activeTab: "members",
    draws: {
      rest: { ...once("SwarmMembersView", ...MEMBER_ROW), ...ROLE_ROW },
      stop: { ...once("SwarmMembersView", ...BUSY_MEMBER_ROW), ...ROLE_ROW },
      otherAgent: once("SwarmMembersView", "OtherAgentRow"),
      // Both the sender and the receiver have a message count.
      message: {
        ...once("SwarmMembersView"),
        ...Object.fromEntries(BUSY_MEMBER_ROW.map((name) => [name, 2])),
      },
      task: once("SwarmMembersView", ...BUSY_MEMBER_ROW),
    },
  },
  graph: GRAPH,
  "graph with a selected member": {
    ...GRAPH,
    opens: "swarm-graph-node-agent-5",
    draws: {
      ...GRAPH.draws,
      message: {
        ...once("SwarmGraph", "SwarmGraphCanvas", "SwarmGraphDetail", "DetailEdgeRow"),
        GraphSegment: 3,
        GraphBadge: 1,
      },
    },
  },
};

async function openDashboard({ activeTab, sideRailTab = "collaboration", opens }: Page) {
  const { clock, renderer, samples } = sampleWorkspace();
  const run = createLargeRun(() => clock.globals.Date.now());
  // Every event at once, so that a page opened later has no fewer than one that is kept open.
  const getEvents: SwarmActivityTransport["getEvents"] = (input) =>
    run.transport.getEvents({ ...input, limit: 1_000 });
  const answerRpc = renderer.state.rpcHandler;
  renderer.state.rpcHandler = async (def, input) => ({
    ...((await answerRpc(def, input)) as object),
    poolProjectionVersion: 1,
  });
  renderer.state.tabStateStore.set("tab-1", {
    version: 2,
    activeTab,
    sideRailTab,
    taskFilter: "all",
    doneExpanded: false,
  });

  const { SwarmDashboardPanel } =
    renderer.load<typeof SwarmDashboardModule>("swarm-dashboard.tsx");
  const [, sample] = samples.SwarmDashboardPanel;
  const transport = { ...run.transport, getEvents };
  /** Always the same, but in new objects, since the host may build them anew at any time. */
  const createProps = () =>
    ({
      ...sample,
      transport,
      params: { ...sample.params },
      tab: { ...sample.tab },
      host: { ...sample.host },
      layout: { ...sample.layout },
      navigation: { openAgent() {} },
      theme: createTestTheme(),
    }) as unknown as SwarmDashboardModule.SwarmDashboardPanelProps;

  async function finishSync(): Promise<void> {
    for (let round = 0; round < 6; round += 1) {
      await settle();
      act(() => clock.advance(100));
    }
    await settle();
  }

  let view: ReturnType<typeof renderer.mount<SwarmDashboardModule.SwarmDashboardPanelProps>>;
  const read = () => readPage(view.tree);
  /** Takes the ID of a button or what it says. */
  function pressButton(target: string): void {
    const [button = null] = collectNodesByPredicate(
      view.tree,
      (node) =>
        node.type === "Pressable" &&
        (node.props.testID === target || textContent(node).startsWith(target)),
    );
    press(button);
  }
  async function open(): Promise<void> {
    view = renderer.mount(SwarmDashboardPanel, createProps());
    await finishSync();
    if (!opens) return;
    pressButton(opens);
    await finishSync();
  }
  await open();

  return {
    run,
    read,
    press: pressButton,
    rerender: () => void view.rerender(createProps()),
    /** Lets an update run to its end, and counts how often each component renders. */
    async countRenders(update: () => void): Promise<Renders> {
      renderer.renders.clear();
      act(update);
      await finishSync();
      return Object.fromEntries(renderer.renders);
    },
    /** A block that skips too much would still show something from before. */
    async assertUpToDate(prepare?: () => void): Promise<void> {
      const shown = read();
      view.unmount();
      await open();
      prepare?.();
      assert.deepEqual(shown, read());
    },
  };
}

/** What is on the page. That is without a closed drawer, and without the owner of an element. */
function readPage(tree: VNode): unknown {
  return JSON.parse(
    JSON.stringify(tree, (key, value) =>
      key === "_owner" || (value?.type === "Modal" && !value.props.open) ? null : value,
    ),
  );
}

/** What is in `drawn` has to render, what is in `allowed` may, and neither more than it says. */
function assertRenders(
  renders: Renders,
  { update, drawn = {}, allowed }: { update: string; drawn?: Renders; allowed: Renders },
): void {
  const limits = { ...allowed, ...drawn };
  const excess = Object.entries(renders).filter(([name, count]) => count > (limits[name] ?? 0));
  const missing = Object.keys(drawn).filter((name) => !renders[name]);
  assert.deepEqual(
    { excess: Object.fromEntries(excess), missing },
    { excess: {}, missing: [] },
    `Unexpected renders: ${update}`,
  );
}

describe("SwarmDashboardPanel with 128 workers and 512 tasks", () => {
  for (const [name, page] of Object.entries(PAGES)) {
    it(`draws only what has changed: ${name}`, async () => {
      const dashboard = await openDashboard(page);
      const { run } = dashboard;

      // An update can also leave a render behind that only comes with the next one.
      for (const round of [0, 1]) {
        for (const [change, update] of [
          ["rest", () => run.restWorker(20 + round)],
          ["stop", () => run.stopWorker(40 + round)],
          ["otherAgent", () => run.wakeOtherAgent(1 + round)],
          ["message", () => run.postMessage(5 - round, 6 - round)],
          ["task", () => run.startTask(3 + round)],
        ] as const) {
          assertRenders(await dashboard.countRenders(update), {
            update: change,
            drawn: { ...FRAME[change], ...page.draws[change] },
            allowed: SYNC,
          });
        }
      }

      const before = dashboard.read();
      for (const [name, update, drawn] of [
        ["refresh", () => dashboard.press("dashboard.refreshAction"), {}],
        ["news that is not about the run", run.announceDirectory, {}],
        ["the same props in new objects", dashboard.rerender, PANEL],
      ] as const) {
        const renders = await dashboard.countRenders(update);
        assertRenders(renders, { update: name, drawn, allowed: SYNC });
        assert.deepEqual(dashboard.read(), before, name);
      }
      await dashboard.assertUpToDate();

      const showDiagnostics = () => dashboard.press("dashboard.diagnosticsToggleShow");
      assertRenders(await dashboard.countRenders(showDiagnostics), {
        update: "diagnostics",
        drawn: { ...PANEL_AND_HEADER, ...once("RunPosition") },
        allowed: {},
      });
    });
  }

  it("leaves a closed drawer alone, and has the latest events in an open one", async () => {
    const dashboard = await openDashboard(MESSAGE_BOARD);
    const { run } = dashboard;
    const openDrawer = () => dashboard.press("dashboard.openEventsAction");
    await dashboard.countRenders(() => run.postMessage(5, 6));
    openDrawer();
    await dashboard.assertUpToDate(openDrawer);

    const drawer = once("SwarmEventDrawer", "Modal", "SwarmEventFeed");
    for (const [change, update] of [
      ["message", () => run.postMessage(5, 6)],
      ["task", () => run.startTask(3)],
    ] as const) {
      assertRenders(await dashboard.countRenders(update), {
        update: change,
        drawn: { ...FRAME[change], ...MESSAGE_BOARD.draws[change], ...drawer },
        allowed: SYNC,
      });
    }
    const refresh = () => dashboard.press("dashboard.refreshAction");
    const renders = await dashboard.countRenders(refresh);
    assertRenders(renders, { update: "refresh", allowed: SYNC });
    await dashboard.assertUpToDate(openDrawer);
  });
});
