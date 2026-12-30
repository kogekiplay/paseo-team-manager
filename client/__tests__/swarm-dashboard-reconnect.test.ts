import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import * as contractsModule from "../../shared/contracts.ts";
import type {
  SwarmChangesInput,
  SwarmDashboardProjectionV1,
  SwarmDirectoryUpdatesEvent,
  SwarmEvent,
  SwarmEventsInput,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
} from "../../shared/contracts.ts";
import type {
  SwarmActivityTransport,
  SwarmSyncProblem,
} from "../swarm-activity-store.ts";
import type * as SwarmDashboardModule from "../swarm-dashboard.tsx";
import type * as SwarmTranslationsModule from "../swarm-translations.ts";
import {
  createUseTranslation,
  readTexts,
  readWording,
  setAppState,
  type Locale,
} from "./helpers/app.ts";
import {
  act,
  collectNodesByPredicate,
  createRenderer,
  createTestTheme,
  findNodeByTestId,
  press,
  settle,
  type VChild,
  type VNode,
} from "./helpers/renderer.ts";

// ---------------------------------------------------------------------------
// How the dashboard gets current again after it lost the host, and what it says until
// then. It runs with its real store against a host in memory, on a mocked clock.
// ---------------------------------------------------------------------------

const START_MS = Date.parse("2026-12-31T08:00:00.000Z");
/** How far the clock moves before the view shows what changed. */
const STEP_MS = 50;
const LATENCY_MS = 40;
/** Longer than all automatic reconnects take together. */
const GIVE_UP_MS = 40_000;

const WORKSPACE_ID = "ws-1";
const COMMANDER_ID = "cmd-1";
const TAB_ID = "dashboard";
const RUN = { runId: "run-1", generation: 1 };
const OLD_TITLE = "Write the docs";
const NEW_TITLE = "Fix the login";

const UPDATES = contractsModule.swarmUpdatesSubscription.name;
const DIRECTORY = contractsModule.swarmDirectoryUpdatesSubscription.name;

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

const TIMEOUT = "Request timed out";
const UNAVAILABLE = "swarm-board-unavailable";
/** What went wrong in the words of the host and of the store. Nobody should have to read it. */
const RAW_ERROR = new RegExp(`${TIMEOUT}|${UNAVAILABLE}|requires? resync|resync required`, "i");

const wait = (durationMs: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, durationMs));

/** One run with one task. Every change of the task is one event. */
function createHost({ eventCount = 1 }: { readonly eventCount?: number } = {}) {
  interface Stream {
    readonly name: string;
    readonly send: (reason: "sync" | "dirty" | "revoked") => void;
    readonly close: () => void;
  }

  const streams = new Set<Stream>();
  const refused = new Set<string>();
  let problem: SwarmSyncProblem | null = null;
  let taskTitle = OLD_TITLE;
  let lastSeq = eventCount;
  let readCount = 0;
  let openCount = 0;

  function readBoard(): WorkspaceSwarmBoardSummary {
    return {
      ...RUN,
      status: "active",
      revision: lastSeq,
      eventSeq: lastSeq,
      evictedThroughSeq: 0,
      snapshotUpdatedAtMs: Date.now(),
      maxDepth: 1,
      authoritativeCapacity: {
        totalCap: 4,
        totalRunning: 0,
        totalStandby: 0,
        totalReserved: 0,
        totalPendingWakeup: 0,
        totalAvailableSlots: 4,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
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
      tasks: [
        {
          taskId: "task-1",
          parentTaskId: null,
          roleId: "frontend",
          title: taskTitle,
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
          updatedAtMs: Date.now(),
          version: lastSeq,
        },
      ],
      recentMessages: [],
      watchdog: {
        evaluatedAtMs: Date.now(),
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
      contracts: [],
      fileClaims: [],
    };
  }

  const readDashboard = (): SwarmDashboardProjectionV1 => ({
    ...RUN,
    version: 1,
    rootCommanderId: COMMANDER_ID,
    revision: lastSeq,
    members: [],
    otherAgents: [],
    messageRoutes: [],
    graph: {
      edges: [],
      rootAnnouncementCount: 0,
      retainedMessageCount: 0,
      evictedThroughRevision: 0,
      edgesTruncated: false,
    },
    membersTotal: 0,
    otherAgentsTotal: 0,
    truncated: false,
    directoryComplete: true,
  });

  /** The events after `afterSeq`, up to and including `throughSeq`. */
  function readPage(afterSeq: number, throughSeq: number) {
    const events = Array.from(
      { length: throughSeq - afterSeq },
      (_, index): SwarmEvent => {
        const seq = afterSeq + index + 1;
        const atMs = START_MS + seq;
        return { seq, revision: seq, atMs, kind: "task_updated", taskId: "task-1" };
      },
    );
    return {
      ok: true,
      ...RUN,
      revision: lastSeq,
      eventSeq: lastSeq,
      evictedThroughSeq: 0,
      events,
      nextAfterSeq: throughSeq,
      hasMore: false,
      needsResync: false,
    };
  }

  /** What the server answers for every reason that keeps it from reading the board. */
  const missingPage = {
    ...readPage(0, 0),
    ok: false,
    runId: null,
    generation: 0,
    revision: 0,
    eventSeq: 0,
    needsResync: true,
    error: UNAVAILABLE,
  };

  function readDetail() {
    return contractsModule.swarmBoardDetailOutputSchema.parse(
      problem === "unavailable"
        ? { found: false, ok: false, board: null, error: UNAVAILABLE }
        : { found: true, ok: true, board: readBoard(), dashboard: readDashboard() },
    );
  }

  function readEvents({ beforeSeq, limit = 40 }: SwarmEventsInput) {
    // The board changes during every read.
    if (problem === "behind") lastSeq += 1;
    const throughSeq = (beforeSeq ?? lastSeq + 1) - 1;
    const afterSeq = Math.max(0, throughSeq - limit);
    return contractsModule.swarmEventsOutputSchema.parse(
      problem === "unavailable"
        ? { ...missingPage, nextBeforeSeq: null }
        : {
            ...readPage(afterSeq, throughSeq),
            hasMore: afterSeq > 0,
            nextBeforeSeq: afterSeq > 0 ? afterSeq + 1 : null,
          },
    );
  }

  function readChanges({ afterSeq }: SwarmChangesInput) {
    return contractsModule.swarmChangesOutputSchema.parse({
      ...(problem === "unavailable" ? missingPage : readPage(afterSeq, lastSeq)),
      // The changes are gone before anyone can read them.
      ...(problem === "behind" ? { events: [], needsResync: true } : {}),
      tasks: problem ? [] : readBoard().tasks,
      changedSections: ["tasks", "events"],
      ...(problem ? {} : { dashboard: readDashboard() }),
    });
  }

  async function answer<Answer>(read: () => Answer): Promise<Answer> {
    readCount += 1;
    await wait(LATENCY_MS);
    if (problem === "disconnected" || problem === "noResponse") throw new Error(TIMEOUT);
    return structuredClone(read());
  }

  /** The host greets each subscriber that it accepts. */
  function open(name: string, send: Stream["send"], onClosed?: () => void) {
    openCount += 1;
    let isReleased = false;
    const stream: Stream = {
      name,
      send,
      close() {
        streams.delete(stream);
        onClosed?.();
      },
    };
    const ready = wait(LATENCY_MS).then(() => {
      if (problem === "disconnected" || refused.has(name)) throw new Error(TIMEOUT);
      if (isReleased) return;
      streams.add(stream);
      send("sync");
    });
    const release = () => {
      isReleased = true;
      streams.delete(stream);
    };
    return Object.assign(release, { ready });
  }

  const readUpdate = (isSync: boolean): SwarmUpdatesEvent => ({
    ...RUN,
    rootCommanderId: COMMANDER_ID,
    status: "active",
    revision: lastSeq,
    eventSeq: lastSeq,
    evictedThroughSeq: 0,
    reason: isSync ? "sync" : "board",
    warningCount: 0,
    errorCount: 0,
    totalAvailableSlots: 4,
    totalReserved: 0,
    updatedAtMs: Date.now(),
  });

  const readDirectoryUpdate = (
    reason: SwarmDirectoryUpdatesEvent["reason"],
  ): SwarmDirectoryUpdatesEvent => ({
    workspaceId: WORKSPACE_ID,
    rootCommanderId: COMMANDER_ID,
    revision: 1,
    changedAt: Date.now(),
    reason,
  });

  const transport: SwarmActivityTransport = {
    getBoardDetail: () => answer(readDetail),
    getChanges: (input) => answer(() => readChanges(input)),
    getEvents: (input) => answer(() => readEvents(input)),
    subscribeUpdates: (_input, onEvent, options) =>
      open(
        UPDATES,
        (reason) => onEvent(readUpdate(reason === "sync")),
        () => options?.onClosed?.({}),
      ),
    subscribeDirectoryUpdates: (_input, onEvent, options) =>
      open(
        DIRECTORY,
        (reason) => onEvent(readDirectoryUpdate(reason)),
        () => options?.onClosed?.({}),
      ),
  };

  const closeStreams = (names: readonly string[]) =>
    act(() => {
      for (const stream of [...streams]) if (names.includes(stream.name)) stream.close();
    });
  const send = (name: string, reason: "dirty" | "revoked") =>
    act(() => {
      for (const stream of streams) if (stream.name === name) stream.send(reason);
    });

  return {
    transport,
    /** From now on, a read or a subscription runs into this problem. */
    break(next: SwarmSyncProblem): void {
      problem = next;
      if (next === "disconnected") closeStreams([UPDATES, DIRECTORY]);
    },
    repair(): void {
      problem = null;
      refused.clear();
    },
    /** Ends only this subscription, and accepts it no more. */
    stop(name: string): void {
      refused.add(name);
      closeStreams([name]);
    },
    revoke: () => send(DIRECTORY, "revoked"),
    renameTask(title: string): void {
      taskTitle = title;
      lastSeq += 1;
      send(UPDATES, "dirty");
    },
    /** `team.workspace_state`, which tells whose dashboard this is. */
    readTeam: () =>
      answer(() => ({
        workspaceId: WORKSPACE_ID,
        activeCommanderId: COMMANDER_ID,
        dashboardVersion: 1,
        agents: [],
      })),
    countReads: () => readCount,
    countOpened: () => openCount,
  };
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

const createLayout = (activeTabId: string) => ({
  focusedTabId: activeTabId,
  explorer: { visible: true },
  panes: [{ id: "main", kind: "main", activeTabId }],
  tabs: [TAB_ID, "other"].map((id) => ({ id, paneId: "main" })),
});

function findButton(root: VChild, label: string): VNode | undefined {
  return collectNodesByPredicate(root, ({ type }) => type === "Pressable").find((node) =>
    readTexts(node).includes(label),
  );
}

function pressButton(root: VChild, label: string): void {
  const button = findButton(root, label);
  assert.ok(button, `There is no button "${label}"`);
  press(button);
}

type HostStatus = PluginHostSummary["status"];

/** The hosts of the app, as `useHosts` tells of them. The dashboard belongs to the first. */
function createHostList({ useSyncExternalStore }: ReturnType<typeof createRenderer>["react"]) {
  const other: PluginHostSummary = { serverId: "host-2", label: "Other", status: "offline" };
  const listeners = new Set<() => void>();
  let hosts: readonly PluginHostSummary[] = [];
  function setStatus(status: HostStatus | null): void {
    hosts = status ? [other, { serverId: "host-1", label: "Mine", status }] : [other];
    for (const listener of listeners) listener();
  }
  setStatus("online");
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { setStatus, useHosts: () => useSyncExternalStore(subscribe, () => hosts) };
}

interface DashboardOptions {
  /** Whether the app has `useHosts`. */
  readonly tellsHosts?: boolean;
  readonly locale?: Locale;
  readonly eventCount?: number;
  readonly isReachable?: boolean;
}

/** Opens the dashboard and lets it load. */
async function openDashboard(
  t: TestContext,
  { locale = "en", isReachable = true, tellsHosts = true, ...hostOptions }: DashboardOptions = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: START_MS });
  const host = createHost(hostOptions);
  if (!isReachable) host.break("disconnected");
  const renderer = createRenderer();
  const { useTabState } = renderer.sdk;
  let layoutState = createLayout(TAB_ID);
  const hostList = createHostList(renderer.react);
  Object.assign(renderer.sdk, {
    useHosts: tellsHosts ? hostList.useHosts : undefined,
    useRpc: () => host.readTeam,
    // Shows the events next to the board from the start.
    useTabState: (tab: { id: string }, schema: unknown, initial: object) =>
      useTabState(tab, schema, { ...initial, sideRailTab: "activity" }),
    useTranslation: createUseTranslation(locale),
    useWorkspaceLayout: (_id: string, select?: (state: unknown) => unknown) =>
      select ? select(layoutState) : { open: () => {} },
  });
  const { swarmMessages } = renderer.load<typeof SwarmTranslationsModule>(
    "swarm-translations.ts",
  );
  const say = (key: string, params?: Readonly<Record<string, unknown>>) =>
    readWording(swarmMessages.resources[locale], key, params);

  const { SwarmDashboardPanel } = renderer.load<typeof SwarmDashboardModule>(
    "swarm-dashboard.tsx",
  );
  const props = {
    workspaceId: WORKSPACE_ID,
    params: { agentId: COMMANDER_ID },
    revision: 0,
    tab: { id: TAB_ID },
    host: { id: "host-1" },
    layout: { compact: false },
    navigation: {},
    theme: createTestTheme(),
    transport: host.transport,
  } as unknown as SwarmDashboardModule.SwarmDashboardPanelProps;
  const view = renderer.mount(SwarmDashboardPanel, props);

  /** Lets the clock run, and the view keep up with it. */
  async function advance(durationMs: number): Promise<void> {
    for (let passed = 0; passed < durationMs; passed += STEP_MS) {
      await settle(() => t.mock.timers.tick(STEP_MS));
    }
  }
  await advance(1_000);

  const findDrawer = () =>
    collectNodesByPredicate(
      view.tree,
      ({ type, props: { title } }) => type === "Modal" && title === say("events.drawerTitle"),
    )[0];

  const dashboard = {
    say,
    advance,
    setAppState: (next: "active" | "background") => setAppState(renderer, next),
    close: view.unmount,
    async setTabVisible(isVisible: boolean): Promise<void> {
      layoutState = createLayout(isVisible ? TAB_ID : "other");
      view.rerender({});
      await settle();
    },
    readTexts: () => readTexts(view.tree),
    /** Changes the connection of the app to the host, and tells what that draws again. */
    setHostStatus(status: HostStatus | null) {
      renderer.renders.clear();
      act(() => hostList.setStatus(status));
      return Object.fromEntries(renderer.renders);
    },
    /** What the badge says about the connection, and its color. */
    readConnection() {
      const labels = ["Connected", "Syncing", "Reconnecting", "Disconnected", "Stale"]
        .map((state) => say(`dashboard.live${state}`))
        .concat(say("dashboard.revokedBadge"));
      const [badge, ...others] = collectNodesByPredicate(view.tree, (node) =>
        node.type === "Text" && labels.includes(readTexts(node).join("")),
      );
      assert.ok(badge && others.length === 0, "There is not one badge");
      const { color } = badge.props.style as { color: unknown };
      const { statusSuccess, statusWarning, statusDanger } = props.theme.colors;
      const tones = { [statusSuccess]: "good", [statusWarning]: "wait", [statusDanger]: "bad" };
      return [readTexts(badge).join(""), tones[String(color)]];
    },
    hasButton: (key: string) => findButton(view.tree, say(key)) !== undefined,
    press: (key: string) => pressButton(view.tree, say(key)),
    /** The texts of the line that tells why the dashboard is out of date. */
    readNotice: () => readTexts(findNodeByTestId(view.tree, "swarm-dashboard-sync-problem")),
    /** The events as the page shows them, or as the drawer over the page does. */
    async renderEvents(place: "page" | "drawer"): Promise<VNode> {
      if (place === "drawer") {
        // The button also gives the number of events.
        const label = say("dashboard.openEventsAction", { count: "" });
        const shown = readTexts(view.tree).find((text) => text.replace(/\d+/, "") === label);
        pressButton(view.tree, shown ?? label);
        await settle();
        assert.equal(findDrawer()?.props.open, true);
      }
      const events =
        place === "page"
          ? findNodeByTestId(view.tree, "swarm-overview-side-panels")
          : findDrawer();
      assert.ok(events);
      return events;
    },
    /** Shows the latest title of the task, and says that it is live. */
    assertCurrent(title: string): void {
      const texts = readTexts(view.tree);
      assert.ok(texts.includes(title), `The task is not called "${title}"`);
      assert.ok(texts.includes(say("dashboard.liveConnected")), "It is not live");
      assert.deepEqual(dashboard.readNotice(), []);
    },
  };
  return { host, dashboard };
}

// ---------------------------------------------------------------------------
// Return to the app
// ---------------------------------------------------------------------------

/** Loses the host for so long that no automatic reconnect is left. */
async function loseHost({
  host,
  dashboard,
}: Awaited<ReturnType<typeof openDashboard>>): Promise<void> {
  dashboard.setAppState("background");
  host.break("disconnected");
  await dashboard.advance(GIVE_UP_MS);
}

describe("dashboard on return to the app", () => {
  it("reconnects by itself after all automatic reconnects are used up", async (t) => {
    const opened = await openDashboard(t);
    const { host, dashboard } = opened;
    dashboard.assertCurrent(OLD_TITLE);
    await loseHost(opened);

    host.repair();
    host.renameTask(NEW_TITLE);
    const subscriptions = host.countOpened();
    await dashboard.advance(60_000);
    assert.equal(host.countOpened(), subscriptions, "went on in the background");

    // One return can tell about itself more than once.
    dashboard.setAppState("active");
    dashboard.setAppState("active");
    await dashboard.advance(1_000);
    dashboard.assertCurrent(NEW_TITLE);
    assert.equal(host.countOpened(), subscriptions + 2, "subscribed more than once");
  });

  it("reads the board again if it could not before", async (t) => {
    const { host, dashboard } = await openDashboard(t);
    host.break("noResponse");
    host.renameTask(NEW_TITLE);
    await dashboard.advance(GIVE_UP_MS);
    host.repair();
    const subscriptions = host.countOpened();
    dashboard.setAppState("active");
    dashboard.setAppState("active");
    await dashboard.advance(1_000);
    dashboard.assertCurrent(NEW_TITLE);
    assert.equal(host.countOpened(), subscriptions + 2, "subscribed more than once");
  });

  it("reconnects as well when its window gets the focus", async (t) => {
    const appWindow = new EventTarget();
    Object.assign(globalThis, { window: appWindow });
    t.after(() => Reflect.deleteProperty(globalThis, "window"));
    const { host, dashboard } = await openDashboard(t);
    host.break("disconnected");
    await dashboard.advance(GIVE_UP_MS);
    host.repair();
    host.renameTask(NEW_TITLE);
    act(() => appWindow.dispatchEvent(new Event("focus")));
    await dashboard.advance(1_000);
    dashboard.assertCurrent(NEW_TITLE);
  });

  it("does not wait for the next automatic reconnect", async (t) => {
    const { host, dashboard } = await openDashboard(t);
    host.break("disconnected");
    // The next one comes after 15 more seconds.
    await dashboard.advance(18_500);
    host.repair();
    dashboard.setAppState("active");
    await dashboard.advance(1_000);
    dashboard.assertCurrent(OLD_TITLE);
  });

  it("asks for nothing while it is connected", async (t) => {
    const { host, dashboard } = await openDashboard(t);
    const reads = host.countReads();
    const subscriptions = host.countOpened();
    for (let turn = 0; turn < 3; turn += 1) {
      dashboard.setAppState("background");
      await dashboard.advance(10_000);
      dashboard.setAppState("active");
      await dashboard.advance(10_000);
    }
    assert.equal(host.countReads(), reads);
    assert.equal(host.countOpened(), subscriptions);
    dashboard.assertCurrent(OLD_TITLE);
  });

  it("gets all automatic reconnects again if the host is still away", async (t) => {
    const opened = await openDashboard(t);
    const { host, dashboard } = opened;
    await loseHost(opened);
    const subscriptions = host.countOpened();
    dashboard.setAppState("active");
    await dashboard.advance(GIVE_UP_MS);
    // Two subscriptions, each at once and five more times.
    assert.equal(host.countOpened(), subscriptions + 12);

    dashboard.setAppState("active");
    await dashboard.advance(5_000);
    host.repair();
    await dashboard.advance(5_000);
    dashboard.assertCurrent(OLD_TITLE);
  });

  it("does nothing once it is hidden or closed", async (t) => {
    const opened = await openDashboard(t);
    const { host, dashboard } = opened;
    await loseHost(opened);
    host.repair();
    const reads = host.countReads();
    const subscriptions = host.countOpened();

    await dashboard.setTabVisible(false);
    assert.deepEqual(dashboard.readNotice(), []);
    dashboard.setAppState("active");
    await dashboard.advance(1_000);
    assert.equal(host.countReads(), reads);
    assert.equal(host.countOpened(), subscriptions);

    await dashboard.setTabVisible(true);
    await dashboard.advance(1_000);
    dashboard.assertCurrent(OLD_TITLE);

    await loseHost(opened);
    host.repair();
    const lastReads = host.countReads();
    const lastSubscriptions = host.countOpened();
    dashboard.close();
    dashboard.setAppState("active");
    await dashboard.advance(1_000);
    assert.equal(host.countReads(), lastReads);
    assert.equal(host.countOpened(), lastSubscriptions);
  });

  it("does not ask again for a team that it may no longer see", async (t) => {
    const { host, dashboard } = await openDashboard(t);
    host.revoke();
    await dashboard.advance(1_000);
    assert.ok(dashboard.readTexts().includes(dashboard.say("dashboard.revokedTitle")));
    const reads = host.countReads();
    const subscriptions = host.countOpened();
    dashboard.setAppState("active");
    await dashboard.advance(1_000);
    assert.equal(host.countReads(), reads);
    assert.equal(host.countOpened(), subscriptions);
  });

  it("opens the dashboard that it could not open before", async (t) => {
    const { host, dashboard } = await openDashboard(t, { isReachable: false });
    assert.ok(dashboard.readTexts().includes(dashboard.say("dashboard.loadErrorTitle")));
    host.repair();
    dashboard.setAppState("active");
    await dashboard.advance(1_000);
    dashboard.assertCurrent(OLD_TITLE);
  });
});

// ---------------------------------------------------------------------------
// What it says while it is out of date
// ---------------------------------------------------------------------------

const PROBLEMS: readonly SwarmSyncProblem[] = [
  "noResponse",
  "unavailable",
  "disconnected",
  "behind",
];

describe("dashboard that cannot get current", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    for (const problem of PROBLEMS) {
      it(`gives the reason and a retry: ${problem}, ${locale}`, async (t) => {
        const { host, dashboard } = await openDashboard(t, { locale });
        const { say } = dashboard;
        host.break(problem);
        host.renameTask(NEW_TITLE);
        await dashboard.advance(GIVE_UP_MS);

        const reason = say(`dashboard.syncProblem.${problem}`);
        const retry = say("dashboard.retryAction");
        assert.deepEqual(dashboard.readNotice(), [reason, retry]);
        assert.ok(dashboard.readTexts().includes(OLD_TITLE), "The board is gone");
        assert.doesNotMatch(dashboard.readTexts().join("\n"), RAW_ERROR);
        assert.equal(dashboard.hasButton("dashboard.resyncAction"), false);

        // The drawer covers the notice of the page, so it gives the reason itself.
        const drawer = await dashboard.renderEvents("drawer");
        assert.ok(readTexts(drawer).includes(reason));
        assert.ok(findButton(drawer, retry));
        assert.doesNotMatch(readTexts(drawer).join("\n"), RAW_ERROR);
        const feed = await dashboard.renderEvents("page");
        assert.ok(!readTexts(feed).includes(reason));
        assert.ok(!readTexts(feed).includes(say("events.needsResyncNotice")));

        // The reason stays for as long as a retry does not help.
        dashboard.press("dashboard.retryAction");
        for (let passed = 0; passed < 10_000; passed += STEP_MS) {
          await dashboard.advance(STEP_MS);
          assert.equal(dashboard.readNotice()[0], reason, `gone after ${passed} ms`);
        }
        host.repair();
        dashboard.press("dashboard.retryAction");
        await dashboard.advance(1_000);
        dashboard.assertCurrent(NEW_TITLE);
      });
    }
  }

  it("says nothing while it still reconnects by itself", async (t) => {
    const { host, dashboard } = await openDashboard(t);
    host.break("disconnected");
    for (let second = 0; second < 30; second += 1) {
      await dashboard.advance(1_000);
      assert.deepEqual(dashboard.readNotice(), [], `after ${second + 1} seconds`);
    }
    host.repair();
    await dashboard.advance(GIVE_UP_MS - 30_000);
    dashboard.assertCurrent(OLD_TITLE);
  });

  for (const name of [UPDATES, DIRECTORY]) {
    it(`also says so when it only lost ${name}`, async (t) => {
      const { host, dashboard } = await openDashboard(t);
      host.stop(name);
      await dashboard.advance(GIVE_UP_MS);
      assert.equal(
        dashboard.readNotice()[0],
        dashboard.say("dashboard.syncProblem.disconnected"),
      );
      host.repair();
      dashboard.setAppState("active");
      await dashboard.advance(1_000);
      dashboard.assertCurrent(OLD_TITLE);
    });
  }
});

describe("dashboard whose host goes away", () => {
  // Its subscriptions stay open, so nothing but the app knows that the host is gone.
  for (const [locale, live, reconnecting, disconnected] of [
    ["en", "Live", "Reconnecting", "Disconnected"],
    ["zh-CN", "实时", "重连中", "已断开"],
  ] as const) {
    it(`says so at once, and says when it is back: ${locale}`, async (t) => {
      const { dashboard } = await openDashboard(t, { locale });
      assert.deepEqual(dashboard.readConnection(), [live, "good"]);
      for (const [status, label, tone] of [
        ["offline", disconnected, "bad"],
        ["connecting", reconnecting, "wait"],
        ["error", disconnected, "bad"],
        ["online", live, "good"],
      ] as const) {
        const renders = dashboard.setHostStatus(status);
        assert.deepEqual(dashboard.readConnection(), [label, tone], status);
        assert.deepEqual(renders, { LiveBadge: 1 }, `${status} drew more than the badge`);
      }
    });
  }

  it("goes by its own connection while the host is there or unknown", async (t) => {
    const { host, dashboard } = await openDashboard(t);
    // The app has not tried to connect yet, or it no longer lists the host.
    for (const status of ["idle", null] as const) {
      dashboard.setHostStatus(status);
      assert.deepEqual(dashboard.readConnection(), ["Live", "good"], String(status));
    }
    dashboard.setHostStatus("online");
    host.break("disconnected");
    await dashboard.advance(1_000);
    assert.deepEqual(dashboard.readConnection(), ["Reconnecting", "wait"]);
  });

  it("goes by its own connection in an app that does not tell of its hosts", async (t) => {
    const { dashboard } = await openDashboard(t, { tellsHosts: false });
    assert.deepEqual(dashboard.readConnection(), ["Live", "good"]);
  });

  it("asks for no resync that could not work, and still says that it may not show the team", async (t) => {
    const { host, dashboard } = await openDashboard(t);
    host.break("behind");
    host.renameTask(NEW_TITLE);
    await dashboard.advance(GIVE_UP_MS);
    assert.deepEqual(dashboard.readConnection(), ["Resync needed", "bad"]);
    dashboard.setHostStatus("offline");
    assert.deepEqual(dashboard.readConnection(), ["Disconnected", "bad"]);

    dashboard.setHostStatus("online");
    host.repair();
    host.revoke();
    await dashboard.advance(1_000);
    dashboard.setHostStatus("offline");
    assert.deepEqual(dashboard.readConnection(), [
      dashboard.say("dashboard.revokedBadge"),
      "bad",
    ]);
  });
});

// ---------------------------------------------------------------------------
// What it says when it may no longer show the team
// ---------------------------------------------------------------------------

const TABS = ["Overview", "MessagesBoard", "Members", "Graph"];

describe("dashboard that may no longer show its team", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    it(`gives one reason on every tab, and returns with a refresh: ${locale}`, async (t) => {
      const { host, dashboard } = await openDashboard(t, { locale });
      const { say } = dashboard;
      host.break("unavailable");
      host.revoke();
      await dashboard.advance(1_000);

      // The notice is above the tabs, so a tab with a reason of its own would differ.
      const [page = [], ...others] = TABS.map((tab) => {
        dashboard.press(`dashboard.tab${tab}`);
        return dashboard.readTexts();
      });
      for (const key of ["revokedBadge", "revokedTitle", "revokedBody"]) {
        const text = say(`dashboard.${key}`);
        assert.deepEqual(page.filter((shown) => shown === text), [text]);
      }
      assert.ok(!page.includes(OLD_TITLE), "The board is still there");
      for (const other of others) assert.deepEqual(other, page);

      const refresh = async () => {
        dashboard.press("dashboard.refreshAction");
        await dashboard.advance(1_000);
      };
      await refresh();
      assert.deepEqual(dashboard.readTexts(), page);
      host.break("noResponse");
      await refresh();
      const noResponse = say("dashboard.syncProblem.noResponse");
      assert.deepEqual(dashboard.readTexts().filter((shown) => !page.includes(shown)), [noResponse]);

      host.repair();
      await refresh();
      dashboard.press("dashboard.tabOverview");
      dashboard.assertCurrent(OLD_TITLE);
      assert.ok(!dashboard.readTexts().includes(say("dashboard.revokedTitle")));
    });
  }
});

// ---------------------------------------------------------------------------
// Older events
// ---------------------------------------------------------------------------

describe("older events that cannot be loaded", () => {
  for (const problem of ["noResponse", "unavailable"] as const) {
    it(`says so next to the button, which tries again: ${problem}`, async (t) => {
      const { host, dashboard } = await openDashboard(t, { eventCount: 100 });
      const { say } = dashboard;
      const failure = say("events.loadOlderFailed");
      const retry = say("dashboard.retryAction");
      const countShown = (count: number) => say("dashboard.openEventsAction", { count });
      assert.ok(dashboard.readTexts().includes(countShown(40)));

      host.break(problem);
      pressButton(await dashboard.renderEvents("page"), say("events.loadOlderAction"));
      await dashboard.advance(1_000);
      const feed = await dashboard.renderEvents("page");
      assert.ok(readTexts(feed).includes(failure));
      // The dashboard itself is still current.
      dashboard.assertCurrent(OLD_TITLE);
      assert.equal(dashboard.hasButton("dashboard.resyncAction"), false);

      host.repair();
      pressButton(feed, retry);
      await dashboard.advance(1_000);
      assert.ok(dashboard.readTexts().includes(countShown(80)));
      const loaded = await dashboard.renderEvents("page");
      assert.ok(!readTexts(loaded).includes(failure));
      assert.ok(findButton(loaded, say("events.loadOlderAction")));
    });
  }
});
