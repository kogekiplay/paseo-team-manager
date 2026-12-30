import { sampleWorkspace } from "./helpers/samples.ts";
import { settle as flushReact, byText, byAccessibility, collectNodesByPredicate, press, textContent } from "./helpers/renderer.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import type { WorkspaceTeamAgent } from "../../shared/contracts.ts";
import type { AgentMessageQueueSummary } from "../../shared/message-queue.ts";
import {
  buildAgentDisplaySignature,
  buildPanelActionScopeKey,
  buildPanelAgentGroupKey,
  buildSessionPillRefreshSignature,
  buildWorkspaceQueueDisplaySignature,
  computeQueuePollDelayMs,
  createPanelActionScopeGuard,
  createScopedPanelLoader,
  createWorkspaceQueuePoller,
  deriveAgentQueueBadge,
  describeAgentQueueBadge,
  isPanelTabVisible,
  resolveEffectiveParentAgentId,
  shouldPollWorkspaceMessageQueues,
  WORKSPACE_QUEUE_POLL_BASE_MS,
  WORKSPACE_QUEUE_POLL_MAX_MS,
  type WorkspaceQueuePollOutcome,
} from "../settings-layout-model.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  LABEL_KEYS,
  METADATA_KEYS,
  PARENT_AGENT_ID_LABEL,
} from "../../shared/settings.ts";
import { hasEligibleBusyQueueMembers } from "../team-state.ts";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(CURRENT_DIR, "..");
const REPO_ROOT = path.resolve(CLIENT_DIR, "..");

const enLocale = JSON.parse(
  fs.readFileSync(path.join(CLIENT_DIR, "locales", "en.json"), "utf8"),
) as Record<string, unknown>;
const zhLocale = JSON.parse(
  fs.readFileSync(path.join(CLIENT_DIR, "locales", "zh-CN.json"), "utf8"),
) as Record<string, unknown>;

function lookupLocale(
  resource: Record<string, unknown>,
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  let cursor: unknown = resource;
  for (const segment of key.split(".")) {
    assert.ok(
      cursor !== null && typeof cursor === "object" && segment in cursor,
      `Missing locale key "${key}"`,
    );
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  assert.equal(typeof cursor, "string", `Locale key "${key}" must be string`);
  let text = cursor as string;
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{{${name}}}`, String(value));
    }
  }
  return text;
}

function renderLocalizedQueue(
  summary: AgentMessageQueueSummary | null | undefined,
  resource: Record<string, unknown>,
): { readonly label: string; readonly detail: string | null } | null {
  const badge = deriveAgentQueueBadge(summary);
  if (!badge) return null;
  const { label, detailParts } = describeAgentQueueBadge(badge);
  const labelText =
    "params" in label
      ? lookupLocale(resource, label.key, label.params)
      : lookupLocale(resource, label.key);
  const detailText =
    detailParts.length > 0
      ? detailParts
          .map((part) =>
            "params" in part
              ? lookupLocale(resource, part.key, part.params)
              : lookupLocale(resource, part.key),
          )
          .join(" · ")
      : null;
  return { label: labelText, detail: detailText };
}

function makeQueue(
  overrides: Partial<AgentMessageQueueSummary> = {},
): AgentMessageQueueSummary {
  return {
    queuedCount: 0,
    commanderQueuedCount: 0,
    humanQueuedCount: 0,
    dispatchingCount: 0,
    held: false,
    oldestWaitMs: null,
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<WorkspaceTeamAgent> & { readonly agentId: string },
): WorkspaceTeamAgent {
  return {
    title: overrides.agentId,
    roleId: null,
    presetId: "default-fullstack",
    parentAgentId: null,
    provider: "codex",
    model: "gpt-6.3-astra",
    modeId: null,
    thinkingOptionId: "xhigh",
    status: "idle",
    agentWorkspaceId: "ws-1",
    cwd: "/repo",
    isExternalWorktree: false,
    isCommander: false,
    background: false,
    updatedAt: "2026-12-22T12:00:00.000Z",
    ...overrides,
  };
}

interface ScheduledTask {
  readonly id: number;
  readonly delay: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakeTimerHarness() {
  let nextId = 1;
  const tasks: ScheduledTask[] = [];
  return {
    scheduleTimeout(fn: () => void, ms: number): number {
      const task: ScheduledTask = {
        id: nextId++,
        delay: ms,
        fn,
        cancelled: false,
      };
      tasks.push(task);
      return task.id;
    },
    cancelTimeout(id: number): void {
      const task = tasks.find((entry) => entry.id === id);
      if (task) task.cancelled = true;
    },
    pending(): ScheduledTask[] {
      return tasks.filter((entry) => !entry.cancelled);
    },
    fireNext(): ScheduledTask {
      const next = tasks.find((entry) => !entry.cancelled);
      assert.ok(next, "Expected a pending timeout to fire");
      next.cancelled = true;
      next.fn();
      return next;
    },
  };
}

describe("v0.13.0 queue badge derivation and bilingual formatting matrix", () => {
  it("covers undefined, null, zero, neutral queued, warning commander/wait, held, and human + wait combinations", () => {
    assert.equal(deriveAgentQueueBadge(undefined), null);
    assert.equal(deriveAgentQueueBadge(makeQueue()), null);

    // Unknown state (query failed / unsupported / timed out)
    const unknownBadge = deriveAgentQueueBadge(null);
    assert.deepEqual(unknownBadge, { kind: "unknown", tone: "muted" });
    assert.deepEqual(renderLocalizedQueue(null, enLocale), {
      label: "Queue unknown",
      detail: null,
    });
    assert.deepEqual(renderLocalizedQueue(null, zhLocale), {
      label: "队列未知",
      detail: null,
    });

    // Queued (neutral, no commander backlog, <1m wait)
    const neutralQueued = makeQueue({
      queuedCount: 1,
      commanderQueuedCount: 0,
      humanQueuedCount: 0,
      oldestWaitMs: 25_000,
    });
    assert.deepEqual(deriveAgentQueueBadge(neutralQueued), {
      kind: "queued",
      tone: "neutral",
      queuedCount: 1,
      commanderQueuedCount: 0,
      humanQueuedCount: 0,
      waitMinutes: "<1",
    });
    assert.deepEqual(renderLocalizedQueue(neutralQueued, enLocale), {
      label: "Queued 1",
      detail: "Oldest <1m",
    });
    assert.deepEqual(renderLocalizedQueue(neutralQueued, zhLocale), {
      label: "排队 1",
      detail: "最早等待 <1 分钟",
    });

    // Queued with 1 commander message (still neutral under 2m)
    const singleCommander = makeQueue({
      queuedCount: 1,
      commanderQueuedCount: 1,
      oldestWaitMs: 60_000,
    });
    assert.equal(deriveAgentQueueBadge(singleCommander)?.tone, "neutral");
    assert.deepEqual(renderLocalizedQueue(singleCommander, enLocale), {
      label: "Queued 1 · Cmd 1",
      detail: "Oldest 1m",
    });
    assert.deepEqual(renderLocalizedQueue(singleCommander, zhLocale), {
      label: "排队 1 · 指挥 1",
      detail: "最早等待 1 分钟",
    });

    // Queued with commanderQueuedCount >= 2 escalates to warning
    const commanderWarning = makeQueue({
      queuedCount: 3,
      commanderQueuedCount: 2,
      humanQueuedCount: 1,
      oldestWaitMs: 15_000,
    });
    assert.deepEqual(deriveAgentQueueBadge(commanderWarning), {
      kind: "queued",
      tone: "warning",
      queuedCount: 3,
      commanderQueuedCount: 2,
      humanQueuedCount: 1,
      waitMinutes: "<1",
    });
    assert.deepEqual(renderLocalizedQueue(commanderWarning, enLocale), {
      label: "Queued 3 · Cmd 2",
      detail: "Human 1 · Oldest <1m",
    });
    assert.deepEqual(renderLocalizedQueue(commanderWarning, zhLocale), {
      label: "排队 3 · 指挥 2",
      detail: "人类 1 · 最早等待 <1 分钟",
    });

    // Queued with oldestWaitMs >= 2 minutes escalates to warning even with 0 commander messages
    const waitWarning = makeQueue({
      queuedCount: 1,
      commanderQueuedCount: 0,
      humanQueuedCount: 1,
      oldestWaitMs: 7 * 60_000 + 12_000,
    });
    assert.deepEqual(deriveAgentQueueBadge(waitWarning), {
      kind: "queued",
      tone: "warning",
      queuedCount: 1,
      commanderQueuedCount: 0,
      humanQueuedCount: 1,
      waitMinutes: "7",
    });
    assert.deepEqual(renderLocalizedQueue(waitWarning, enLocale), {
      label: "Queued 1",
      detail: "Human 1 · Oldest 7m",
    });
    assert.deepEqual(renderLocalizedQueue(waitWarning, zhLocale), {
      label: "排队 1",
      detail: "人类 1 · 最早等待 7 分钟",
    });

    // Human queued with null wait time
    const humanNoWait = makeQueue({
      queuedCount: 2,
      humanQueuedCount: 2,
      oldestWaitMs: null,
    });
    assert.deepEqual(renderLocalizedQueue(humanNoWait, enLocale), {
      label: "Queued 2",
      detail: "Human 2",
    });
    assert.deepEqual(renderLocalizedQueue(humanNoWait, zhLocale), {
      label: "排队 2",
      detail: "人类 2",
    });

    // Held with 0 queued
    const heldEmpty = makeQueue({ held: true, queuedCount: 0 });
    assert.deepEqual(deriveAgentQueueBadge(heldEmpty), {
      kind: "held",
      tone: "warning",
      queuedCount: 0,
      commanderQueuedCount: 0,
      humanQueuedCount: 0,
      waitMinutes: null,
    });
    assert.deepEqual(renderLocalizedQueue(heldEmpty, enLocale), {
      label: "Queue paused",
      detail: null,
    });
    assert.deepEqual(renderLocalizedQueue(heldEmpty, zhLocale), {
      label: "队列暂停",
      detail: null,
    });

    // Held with queued items + human + 7m wait
    const heldWithItems = makeQueue({
      held: true,
      queuedCount: 4,
      commanderQueuedCount: 2,
      humanQueuedCount: 1,
      oldestWaitMs: 420_000,
    });
    assert.deepEqual(deriveAgentQueueBadge(heldWithItems), {
      kind: "held",
      tone: "warning",
      queuedCount: 4,
      commanderQueuedCount: 2,
      humanQueuedCount: 1,
      waitMinutes: "7",
    });
    assert.deepEqual(renderLocalizedQueue(heldWithItems, enLocale), {
      label: "Queue paused · 4",
      detail: "Human 1 · Oldest 7m",
    });
    assert.deepEqual(renderLocalizedQueue(heldWithItems, zhLocale), {
      label: "队列暂停 · 4",
      detail: "人类 1 · 最早等待 7 分钟",
    });
  });
});

describe("v0.13.0 workspace queue display signature", () => {
  it("tracks 0 -> 3 -> 0 transitions and never confuses null unknown with zero or undefined", () => {
    const zeroAgents = [
      makeAgent({ agentId: "be-1", messageQueue: makeQueue({ queuedCount: 0 }) }),
      makeAgent({ agentId: "fe-1", messageQueue: undefined }),
    ];
    const threeAgents = [
      makeAgent({
        agentId: "be-1",
        messageQueue: makeQueue({
          queuedCount: 3,
          commanderQueuedCount: 2,
          oldestWaitMs: 90_000,
        }),
      }),
      makeAgent({ agentId: "fe-1", messageQueue: undefined }),
    ];
    const zeroAgain = [
      makeAgent({ agentId: "fe-1", messageQueue: undefined }),
      makeAgent({ agentId: "be-1", messageQueue: makeQueue({ queuedCount: 0 }) }),
    ];
    const unknownAgents = [
      makeAgent({ agentId: "be-1", messageQueue: null }),
      makeAgent({ agentId: "fe-1", messageQueue: undefined }),
    ];
    const unqueriedAgents = [
      makeAgent({ agentId: "be-1", messageQueue: undefined }),
      makeAgent({ agentId: "fe-1", messageQueue: undefined }),
    ];

    const sigZero = buildWorkspaceQueueDisplaySignature(zeroAgents);
    const sigThree = buildWorkspaceQueueDisplaySignature(threeAgents);
    const sigZeroAgain = buildWorkspaceQueueDisplaySignature(zeroAgain);
    const sigUnknown = buildWorkspaceQueueDisplaySignature(unknownAgents);
    const sigUnqueried = buildWorkspaceQueueDisplaySignature(unqueriedAgents);

    assert.notEqual(sigZero, sigThree);
    assert.equal(sigZero, sigZeroAgain);
    assert.notEqual(sigZero, sigUnknown);
    assert.notEqual(sigZero, sigUnqueried);
    assert.notEqual(sigUnknown, sigUnqueried);
    assert.ok(sigUnknown.includes("unknown"));
    assert.ok(sigUnqueried.includes("unqueried"));
  });
});

describe("v0.13.0 panel visibility, eligibility gating, and bounded polling", () => {
  it("evaluates panel visibility accurately across multi-pane desktop, Explorer drawer, phone overlay, and missing layout", () => {
    // Missing or empty layout degrades conservatively to false
    assert.equal(isPanelTabVisible(null, "tab-team"), false);
    assert.equal(isPanelTabVisible(undefined, "tab-team"), false);
    assert.equal(
      isPanelTabVisible(
        {
          panes: [],
          tabs: [],
          focusedPaneId: null,
          focusedTabId: null,
          explorer: { visible: false },
        },
        "tab-team",
      ),
      false,
    );

    // Split multi-pane desktop: unfocused main pane still visible
    const splitLayout: PluginWorkspaceLayoutState = {
      panes: [
        { id: "pane-1", kind: "main", tabIds: ["tab-chat"], activeTabId: "tab-chat" },
        {
          id: "pane-2",
          kind: "main",
          tabIds: ["tab-team", "tab-other"],
          activeTabId: "tab-team",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-1",
          panelId: "paseo/agent",
          params: {},
          locations: ["workspace"],
          title: "Chat",
          modified: false,
        },
        {
          id: "tab-team",
          paneId: "pane-2",
          panelId: "paseo-team-manager/team-status",
          params: { agentId: "cmd-1" },
          locations: ["workspace", "explorer"],
          title: "Team Status",
          modified: false,
        },
      ],
      focusedPaneId: "pane-1",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
    };
    assert.equal(isPanelTabVisible(splitLayout, "tab-team"), true);
    assert.equal(isPanelTabVisible(splitLayout, "tab-other"), false);
    assert.equal(isPanelTabVisible(splitLayout, ""), false);

    // Desktop Explorer shown vs hidden
    const explorerShown: PluginWorkspaceLayoutState = {
      panes: [
        { id: "pane-1", kind: "main", tabIds: ["tab-chat"], activeTabId: "tab-chat" },
        { id: "pane-exp", kind: "explorer", tabIds: ["tab-team"], activeTabId: "tab-team" },
      ],
      tabs: [
        {
          id: "tab-team",
          paneId: "pane-exp",
          panelId: "paseo-team-manager/team-status",
          params: {},
          locations: ["explorer"],
          title: "Team Status",
          modified: false,
        },
      ],
      focusedPaneId: "pane-1",
      focusedTabId: "tab-chat",
      explorer: { visible: true },
    };
    assert.equal(isPanelTabVisible(explorerShown, "tab-team"), true);
    assert.equal(
      isPanelTabVisible(
        { ...explorerShown, explorer: { visible: false } },
        "tab-team",
      ),
      false,
    );
    assert.equal(
      isPanelTabVisible(
        {
          ...explorerShown,
          panes: [explorerShown.panes[0]],
          explorer: { visible: false },
        },
        "tab-team",
      ),
      false,
    );

    // Mobile phone overlay tab (paneId: null) takes strict visibility precedence over occluded underlying panes
    const phoneOverlay: PluginWorkspaceLayoutState = {
      panes: [
        { id: "pane-main", kind: "main", tabIds: ["tab-chat"], activeTabId: "tab-chat" },
        { id: "pane-exp", kind: "explorer", tabIds: ["tab-exp"], activeTabId: "tab-exp" },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-main",
          panelId: "paseo/agent",
          params: {},
          locations: ["workspace"],
          title: "Chat",
          modified: false,
        },
        {
          id: "tab-exp",
          paneId: "pane-exp",
          panelId: "paseo-team-manager/team-status",
          params: {},
          locations: ["explorer"],
          title: "Explorer Team Status",
          modified: false,
        },
        {
          id: "tab-team",
          paneId: null,
          panelId: "paseo-team-manager/team-status",
          params: {},
          locations: ["workspace", "explorer"],
          title: "Team Status",
          modified: false,
        },
      ],
      focusedPaneId: "pane-main",
      focusedTabId: "tab-team",
      explorer: { visible: true },
    };
    assert.equal(isPanelTabVisible(phoneOverlay, "tab-team"), true);
    assert.equal(isPanelTabVisible(phoneOverlay, "tab-chat"), false);
    assert.equal(isPanelTabVisible(phoneOverlay, "tab-exp"), false);
    assert.equal(
      isPanelTabVisible({ ...phoneOverlay, focusedTabId: "tab-chat" }, "tab-team"),
      false,
    );
    assert.equal(
      isPanelTabVisible({ ...phoneOverlay, focusedTabId: "tab-chat" }, "tab-chat"),
      true,
    );
    assert.equal(
      isPanelTabVisible({ ...phoneOverlay, focusedTabId: "tab-chat" }, "tab-exp"),
      true,
    );
  });

  it("gates polling strictly on visible && effectiveEnabled && hasEligibleBusyMembers", () => {
    assert.equal(
      shouldPollWorkspaceMessageQueues({
        visible: true,
        effectiveEnabled: true,
        hasEligibleBusyMembers: true,
      }),
      true,
    );
    assert.equal(
      shouldPollWorkspaceMessageQueues({
        visible: false,
        effectiveEnabled: true,
        hasEligibleBusyMembers: true,
      }),
      false,
    );
    assert.equal(
      shouldPollWorkspaceMessageQueues({
        visible: true,
        effectiveEnabled: false,
        hasEligibleBusyMembers: true,
      }),
      false,
    );
    assert.equal(
      shouldPollWorkspaceMessageQueues({
        visible: true,
        effectiveEnabled: true,
        hasEligibleBusyMembers: false,
      }),
      false,
    );

    // Multi-commander workspace without explicit agentId does not blindly poll;
    // title-only / unsampled busy member (messageQueue: undefined) does NOT trigger polling,
    // while unknown (null) and sampled summary objects DO trigger polling.
    const multiCommanderState = {
      activeCommanderId: null,
      agents: [
        makeAgent({
          agentId: "cmd-1",
          isCommander: true,
          sessionKind: "root-commander",
        }),
        makeAgent({
          agentId: "cmd-2",
          isCommander: true,
          sessionKind: "root-commander",
        }),
        makeAgent({
          agentId: "be-1",
          roleId: "backend",
          parentAgentId: "cmd-1",
          sessionKind: "team-member",
          status: "running",
          messageQueue: makeQueue({ queuedCount: 0 }),
        }),
        makeAgent({
          agentId: "fe-title-only",
          roleId: "frontend",
          parentAgentId: "cmd-2",
          sessionKind: "team-member",
          status: "running",
          messageQueue: undefined,
        }),
      ],
    };
    assert.equal(hasEligibleBusyQueueMembers(multiCommanderState, undefined), false);
    assert.equal(hasEligibleBusyQueueMembers(multiCommanderState, "cmd-1"), true);
    assert.equal(hasEligibleBusyQueueMembers(multiCommanderState, "cmd-2"), false);

    // Unknown queue (messageQueue: null) retains recovery polling
    const unknownQueueState = {
      activeCommanderId: "cmd-2",
      agents: [
        multiCommanderState.agents[1],
        makeAgent({
          agentId: "fe-unknown",
          roleId: "frontend",
          parentAgentId: "cmd-2",
          sessionKind: "team-member",
          status: "running",
          messageQueue: null,
        }),
      ],
    };
    assert.equal(hasEligibleBusyQueueMembers(unknownQueueState, "cmd-2"), true);
  });

  it("applies exponential backoff (10s -> 20s -> 40s -> 60s cap), resets on success, skips overlap, and stops immediately on hide/idle/unmount", async () => {
    assert.equal(computeQueuePollDelayMs(0), WORKSPACE_QUEUE_POLL_BASE_MS);
    assert.equal(computeQueuePollDelayMs(1), 20_000);
    assert.equal(computeQueuePollDelayMs(2), 40_000);
    assert.equal(computeQueuePollDelayMs(3), WORKSPACE_QUEUE_POLL_MAX_MS);
    assert.equal(computeQueuePollDelayMs(8), WORKSPACE_QUEUE_POLL_MAX_MS);
    assert.equal(computeQueuePollDelayMs(-2), WORKSPACE_QUEUE_POLL_BASE_MS);
    assert.equal(computeQueuePollDelayMs(Number.NaN), WORKSPACE_QUEUE_POLL_BASE_MS);

    const timers = createFakeTimerHarness();
    const outcomes: WorkspaceQueuePollOutcome[] = [
      "error",
      "error",
      "error",
      "skipped",
      "ok",
    ];
    let calls = 0;
    const poller = createWorkspaceQueuePoller({
      runSilentRefresh: async () => {
        calls += 1;
        return outcomes.shift() ?? "ok";
      },
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
    });

    poller.setActive(true);
    assert.equal(timers.pending().length, 1);
    assert.equal(timers.pending()[0]?.delay, 10_000);

    // 1st failure -> backoff to 20s
    timers.fireNext();
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.equal(poller.getState().consecutiveFailures, 1);
    assert.equal(timers.pending()[0]?.delay, 20_000);

    // 2nd failure -> backoff to 40s
    timers.fireNext();
    await Promise.resolve();
    assert.equal(poller.getState().consecutiveFailures, 2);
    assert.equal(timers.pending()[0]?.delay, 40_000);

    // 3rd failure -> capped at 60s
    timers.fireNext();
    await Promise.resolve();
    assert.equal(poller.getState().consecutiveFailures, 3);
    assert.equal(timers.pending()[0]?.delay, 60_000);

    // Skipped overlap does not increase failures
    timers.fireNext();
    await Promise.resolve();
    assert.equal(poller.getState().consecutiveFailures, 3);
    assert.equal(timers.pending()[0]?.delay, 60_000);

    // Success resets delay back to 10s
    timers.fireNext();
    await Promise.resolve();
    assert.equal(poller.getState().consecutiveFailures, 0);
    assert.equal(timers.pending()[0]?.delay, 10_000);

    // Hide / all-idle stops timer immediately
    poller.setActive(false);
    assert.equal(timers.pending().length, 0);
    assert.equal(poller.getState().hasPendingTimer, false);

    // Re-activate while in-flight, then dispose before resolution -> never reschedules
    let resolveInFlight!: (value: WorkspaceQueuePollOutcome) => void;
    const timers2 = createFakeTimerHarness();
    const poller2 = createWorkspaceQueuePoller({
      runSilentRefresh: () =>
        new Promise<WorkspaceQueuePollOutcome>((resolve) => {
          resolveInFlight = resolve;
        }),
      scheduleTimeout: timers2.scheduleTimeout,
      cancelTimeout: timers2.cancelTimeout,
    });
    poller2.setActive(true);
    assert.equal(timers2.pending().length, 1);
    timers2.fireNext();
    assert.equal(poller2.getState().running, true);
    poller2.dispose();
    resolveInFlight("ok");
    await Promise.resolve();
    assert.equal(timers2.pending().length, 0);
    assert.equal(poller2.getState().hasPendingTimer, false);
  });

  it("resets timers on scope switch and discards late responses from an old commander scope", async () => {
    const timers = createFakeTimerHarness();
    let activeScope = "ws-1:cmd-A";
    let reqId = 0;
    const committed: string[] = [];
    const deferredByScope = new Map<string, () => void>();

    const runScopedFetch = (scope: string) => {
      const currentReq = ++reqId;
      return new Promise<WorkspaceQueuePollOutcome>((resolve) => {
        deferredByScope.set(scope, () => {
          if (reqId !== currentReq || activeScope !== scope) {
            resolve("skipped");
            return;
          }
          committed.push(scope);
          resolve("ok");
        });
      });
    };

    const poller = createWorkspaceQueuePoller({
      runSilentRefresh: () => runScopedFetch(activeScope),
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
    });

    poller.setActive(true);
    timers.fireNext(); // starts fetch for ws-1:cmd-A

    // User switches from commander A to commander B before A resolves
    activeScope = "ws-1:cmd-B";
    poller.resetScope();
    assert.equal(timers.pending().length, 0);
    const fetchB = runScopedFetch(activeScope);
    deferredByScope.get("ws-1:cmd-B")?.();
    assert.equal(await fetchB, "ok");

    // Late response from A settles now -> must NOT overwrite B or reschedule A's timer
    deferredByScope.get("ws-1:cmd-A")?.();
    await Promise.resolve();

    assert.deepEqual(committed, ["ws-1:cmd-B"]);
    assert.equal(timers.pending().length, 0);
    poller.dispose();
  });

  it("reschedules generation 2 when panel hides and quickly re-shows while generation 1 is in-flight (P1 #4 regression)", async () => {
    for (const staleOutcome of ["error", "ok"] as const) {
      const timers = createFakeTimerHarness();
      const pendingResolvers: Array<(value: WorkspaceQueuePollOutcome) => void> = [];
      let callCount = 0;

      const poller = createWorkspaceQueuePoller({
        runSilentRefresh: () => {
          callCount += 1;
          return new Promise<WorkspaceQueuePollOutcome>((resolve) => {
            pendingResolvers.push(resolve);
          });
        },
        scheduleTimeout: timers.scheduleTimeout,
        cancelTimeout: timers.cancelTimeout,
      });

      // Gen 1 starts and enters in-flight state
      poller.setActive(true);
      timers.fireNext();
      assert.equal(callCount, 1);
      assert.equal(poller.getState().running, true);
      assert.equal(poller.getState().hasPendingTimer, false);

      // Hide (gen 1 -> gen 2) and quickly show again while gen 1 is still in-flight
      poller.setActive(false);
      poller.setActive(true);
      assert.equal(poller.getState().active, true);
      assert.equal(poller.getState().running, true);
      assert.equal(poller.getState().hasPendingTimer, false);

      // Gen 1 settles -> must NOT stall polling and must NOT pollute gen 2 consecutiveFailures
      pendingResolvers.shift()?.(staleOutcome);
      await Promise.resolve();
      await Promise.resolve();

      assert.deepEqual(poller.getState(), {
        active: true,
        running: false,
        consecutiveFailures: 0,
        hasPendingTimer: true,
      });
      assert.equal(timers.pending().length, 1);
      assert.equal(timers.pending()[0]?.delay, WORKSPACE_QUEUE_POLL_BASE_MS);

      // Gen 2 timer fires normally
      timers.fireNext();
      assert.equal(callCount, 2);
      assert.equal(poller.getState().running, true);
      pendingResolvers.shift()?.("ok");
      await Promise.resolve();
      await Promise.resolve();

      assert.deepEqual(poller.getState(), {
        active: true,
        running: false,
        consecutiveFailures: 0,
        hasPendingTimer: true,
      });
      poller.dispose();
    }
  });

  it("prevents stale scope A async callback from polluting scope B reqId or stranding loading=true (P1 #5 regression)", async () => {
    let committedState: string | null = null;
    let loading = true;
    let refreshing = false;
    let error: string | null = null;
    let externalSuccesses = 0;

    const loader = createScopedPanelLoader<string>("ws-1:cmd-A", {
      onState: (next) => {
        committedState = next;
      },
      onLoadingChange: (nextLoading) => {
        loading = nextLoading;
      },
      onRefreshingChange: (nextRefreshing) => {
        refreshing = nextRefreshing;
      },
      onErrorChange: (nextError) => {
        error = nextError;
      },
      onExternalSuccess: () => {
        externalSuccesses += 1;
      },
    });

    // Initial load for scope A completes
    const outcomeA = await loader.load(
      "ws-1:cmd-A",
      async () => "state-A",
      { silent: false, source: "auto" },
    );
    assert.equal(outcomeA, "ok");
    assert.equal(committedState, "state-A");
    assert.equal(loading, false);
    assert.equal(externalSuccesses, 1);

    // User switches panel from commander A to commander B
    loader.syncActiveScope("ws-1:cmd-B");

    // Even before switchScope effect runs, a stale callback from scope A must be rejected at entry
    let staleBeforeSwitchCalled = 0;
    const staleBeforeSwitch = await loader.load(
      "ws-1:cmd-A",
      async () => {
        staleBeforeSwitchCalled += 1;
        return "stale-A-0";
      },
      { silent: true, source: "auto" },
    );
    assert.equal(staleBeforeSwitch, "skipped");
    assert.equal(staleBeforeSwitchCalled, 0);

    // Effect runs switchScope("ws-1:cmd-B") and begins loading scope B
    loader.switchScope("ws-1:cmd-B");
    assert.equal(committedState, null);
    assert.equal(loading, true);

    let resolveB!: (value: string) => void;
    const loadBPromise = loader.load(
      "ws-1:cmd-B",
      () =>
        new Promise<string>((resolve) => {
          resolveB = resolve;
        }),
      { silent: false, source: "auto" },
    );
    const reqIdForB = loader.getSnapshot().reqId;
    assert.equal(loader.getSnapshot().inFlightScope, "ws-1:cmd-B");

    // While B is in-flight, an old async action callback from A finishes and invokes A's loadState
    let staleDuringBCalled = 0;
    const staleDuringB = await loader.load(
      "ws-1:cmd-A",
      async () => {
        staleDuringBCalled += 1;
        return "stale-A-1";
      },
      { silent: true, source: "auto" },
    );
    assert.equal(staleDuringB, "skipped");
    assert.equal(staleDuringBCalled, 0);
    assert.equal(loader.getSnapshot().reqId, reqIdForB);
    assert.equal(loader.getSnapshot().inFlightScope, "ws-1:cmd-B");
    assert.equal(loader.getSnapshot().hasPendingRefresh, false);
    assert.equal(loader.isScopeActive("ws-1:cmd-A"), false);
    assert.equal(loader.isScopeActive("ws-1:cmd-B"), true);

    // B's fetch settles -> commits cleanly with state !== null and loading === false
    resolveB("state-B");
    const outcomeB = await loadBPromise;
    assert.equal(outcomeB, "ok");
    assert.equal(committedState, "state-B");
    assert.equal(loading, false);
    assert.equal(refreshing, false);
    assert.equal(error, null);
    assert.equal(externalSuccesses, 2);

    // Unmounted panel rejects subsequent loads at entry without touching reqId
    const reqIdBeforeUnmount = loader.getSnapshot().reqId;
    loader.setMounted(false);
    let postUnmountCalls = 0;
    const postUnmount = await loader.load(
      "ws-1:cmd-B",
      async () => {
        postUnmountCalls += 1;
        return "state-B-2";
      },
      { silent: true, source: "poll" },
    );
    assert.equal(postUnmount, "skipped");
    assert.equal(postUnmountCalls, 0);
    assert.equal(loader.getSnapshot().reqId, reqIdBeforeUnmount);
  });

  it("guards workspace-panel async button actions when implicit commander switches A -> B (P1-2 regression)", async () => {
    const scopeA = buildPanelActionScopeKey("ws-1", undefined, "cmd-A");
    const scopeB = buildPanelActionScopeKey("ws-1", undefined, "cmd-B");
    assert.notEqual(scopeA, scopeB);
    assert.equal(scopeA, "ws-1::cmd-A");
    assert.equal(scopeB, "ws-1::cmd-B");

    for (const mode of ["resolve", "reject"] as const) {
      const guard = createPanelActionScopeGuard(scopeA);
      let busyAction = false;
      const toasts: string[] = [];
      const reloads: string[] = [];
      const notifications: string[] = [];

      let settleActionA!: () => void;
      const actionAPromise = guard.runScopedAction(scopeA, {
        onStart: () => {
          busyAction = true;
        },
        execute: () =>
          new Promise<{ readonly ok: boolean }>((resolve, reject) => {
            settleActionA = () => {
              if (mode === "resolve") {
                resolve({ ok: true });
              } else {
                reject(new Error("RPC timeout on A"));
              }
            };
          }),
        onAlwaysAfterSuccess: () => {
          notifications.push("notify:cmd-A:ok");
        },
        onScopedSuccess: () => {
          toasts.push("toast:cmd-A:success");
          reloads.push("reload:cmd-A");
        },
        onAlwaysAfterError: () => {
          notifications.push("notify:cmd-A:err");
        },
        onScopedError: (err) => {
          toasts.push(`toast:cmd-A:error:${String(err)}`);
        },
        onScopedFinally: () => {
          busyAction = false;
        },
      });

      assert.equal(busyAction, true);

      // Workspace panel (no explicit agentId) switches inferred commander A -> B
      guard.syncActionScope(scopeB);
      // Reset transient busy flag on scope change, then B starts its own in-flight action
      busyAction = false;
      let resolveActionB!: () => void;
      const actionBPromise = guard.runScopedAction(scopeB, {
        onStart: () => {
          busyAction = true;
        },
        execute: () =>
          new Promise<void>((resolve) => {
            resolveActionB = resolve;
          }),
        onScopedSuccess: () => {
          toasts.push("toast:cmd-B:success");
          reloads.push("reload:cmd-B");
        },
        onScopedFinally: () => {
          busyAction = false;
        },
      });
      assert.equal(busyAction, true);

      // A's stale action now settles -> must NOT touch B's busy state, pop toast, or trigger reload
      settleActionA();
      await actionAPromise;

      assert.equal(busyAction, true, "Stale action A must not clear B's busyAction");
      assert.deepEqual(toasts, []);
      assert.deepEqual(reloads, []);
      assert.deepEqual(notifications, [
        mode === "resolve" ? "notify:cmd-A:ok" : "notify:cmd-A:err",
      ]);

      // B's action finishes normally
      resolveActionB();
      await actionBPromise;
      assert.equal(busyAction, false);
      assert.deepEqual(toasts, ["toast:cmd-B:success"]);
      assert.deepEqual(reloads, ["reload:cmd-B"]);
    }
  });

  it("isolates A -> B -> A return-to-same-scope via monotonic generation tokens (P1 ABA regression)", async () => {
    const scopeA = buildPanelActionScopeKey("ws-1", undefined, "cmd-A");
    const scopeB = buildPanelActionScopeKey("ws-1", undefined, "cmd-B");

    for (const staleOutcome of ["resolve", "reject"] as const) {
      const guard = createPanelActionScopeGuard(scopeA);
      let busyAction = false;
      const toasts: string[] = [];
      const reloads: string[] = [];
      const notifications: string[] = [];

      // Gen 0 on A: capture token and start action 1
      const tokenA1 = guard.captureToken(scopeA);
      assert.equal(tokenA1.generation, 0);
      let settleAction1!: () => void;
      const action1Promise = guard.runScopedAction(tokenA1, {
        onStart: () => {
          busyAction = true;
        },
        execute: () =>
          new Promise<{ readonly ok: boolean }>((resolve, reject) => {
            settleAction1 = () => {
              if (staleOutcome === "resolve") {
                resolve({ ok: true });
              } else {
                reject(new Error("old A action 1 failed"));
              }
            };
          }),
        onAlwaysAfterSuccess: () => {
          notifications.push("notify:cmd-A:1:ok");
        },
        onScopedSuccess: () => {
          toasts.push("toast:A1:success");
          reloads.push("reload:A1");
        },
        onAlwaysAfterError: () => {
          notifications.push("notify:cmd-A:1:err");
        },
        onScopedError: () => {
          toasts.push("toast:A1:error");
        },
        onScopedFinally: () => {
          busyAction = false;
        },
      });
      assert.equal(busyAction, true);

      // Switch A -> B (gen 1), then switch back B -> A (gen 2)
      guard.syncActionScope(scopeB);
      assert.equal(guard.getSnapshot().generation, 1);
      guard.syncActionScope(scopeA);
      assert.equal(guard.getSnapshot().generation, 2);

      // Same string scopeA, yet old tokenA1 MUST be inactive due to generation mismatch
      assert.equal(guard.isActionScopeActive(scopeA), true);
      assert.equal(guard.isTokenActive(tokenA1), false);

      // Reset transient busy on transition and start new action 2 on A (gen 2)
      busyAction = false;
      const tokenA2 = guard.captureToken(scopeA);
      assert.equal(tokenA2.generation, 2);
      assert.equal(guard.isTokenActive(tokenA2), true);

      let resolveAction2!: () => void;
      const action2Promise = guard.runScopedAction(tokenA2, {
        onStart: () => {
          busyAction = true;
        },
        execute: () =>
          new Promise<void>((resolve) => {
            resolveAction2 = resolve;
          }),
        onScopedSuccess: () => {
          toasts.push("toast:A2:success");
          reloads.push("reload:A2");
        },
        onScopedFinally: () => {
          busyAction = false;
        },
      });
      assert.equal(busyAction, true);

      // Old action 1 settles while new action 2 is still running on A -> must NOT clear busyAction, toast, or reload
      settleAction1();
      await action1Promise;
      assert.equal(
        busyAction,
        true,
        "Old A action 1 must not clear new A action 2 busyAction after A -> B -> A",
      );
      assert.deepEqual(toasts, []);
      assert.deepEqual(reloads, []);
      assert.deepEqual(notifications, [
        staleOutcome === "resolve" ? "notify:cmd-A:1:ok" : "notify:cmd-A:1:err",
      ]);

      // New action 2 completes cleanly
      resolveAction2();
      await action2Promise;
      assert.equal(busyAction, false);
      assert.deepEqual(toasts, ["toast:A2:success"]);
      assert.deepEqual(reloads, ["reload:A2"]);

      // Unmount bumps generation so pre-unmount tokens stay dead even if re-mounted
      const preUnmountToken = guard.captureToken(scopeA);
      guard.setMounted(false);
      assert.equal(guard.isTokenActive(preUnmountToken), false);
      guard.setMounted(true);
      assert.equal(guard.isTokenActive(preUnmountToken), false);
    }
  });

  it("includes roleSource and parentServerId in member refresh and display signatures (P2-1 regression)", () => {
    const titleMatchedAgent = {
      id: "sub-1",
      status: "running",
      workspaceId: "ws-1",
      cwd: "/repo",
      provider: "codex",
      model: "gpt-6.3-astra",
      title: "[backend] API",
      parentAgentId: "cmd-1",
      labels: {
        [PARENT_AGENT_ID_LABEL]: "cmd-1",
      },
      metadata: {},
    };

    const metadataMatchedAgent = {
      ...titleMatchedAgent,
      metadata: {
        [METADATA_KEYS.roleId]: "backend",
      },
    };

    const labelMatchedAgent = {
      ...titleMatchedAgent,
      labels: {
        ...titleMatchedAgent.labels,
        [LABEL_KEYS.role]: "backend",
      },
    };

    const remoteParentServerAgent = {
      ...metadataMatchedAgent,
      labels: {
        ...metadataMatchedAgent.labels,
        "paseo.parent-server-id": "srv_remote",
      },
    };

    // roleSource transition: title -> metadata -> label must change all signatures
    assert.notEqual(
      buildPanelAgentGroupKey(titleMatchedAgent),
      buildPanelAgentGroupKey(metadataMatchedAgent),
    );
    assert.notEqual(
      buildAgentDisplaySignature(titleMatchedAgent),
      buildAgentDisplaySignature(metadataMatchedAgent),
    );
    assert.notEqual(
      buildSessionPillRefreshSignature(titleMatchedAgent),
      buildSessionPillRefreshSignature(metadataMatchedAgent),
    );
    assert.notEqual(
      buildPanelAgentGroupKey(metadataMatchedAgent),
      buildPanelAgentGroupKey(labelMatchedAgent),
    );
    assert.notEqual(
      buildAgentDisplaySignature(metadataMatchedAgent),
      buildAgentDisplaySignature(labelMatchedAgent),
    );

    // parentServerId transition: null -> "srv_remote" must change all signatures
    assert.notEqual(
      buildPanelAgentGroupKey(metadataMatchedAgent),
      buildPanelAgentGroupKey(remoteParentServerAgent),
    );
    assert.notEqual(
      buildAgentDisplaySignature(metadataMatchedAgent),
      buildAgentDisplaySignature(remoteParentServerAgent),
    );
    assert.notEqual(
      buildSessionPillRefreshSignature(metadataMatchedAgent),
      buildSessionPillRefreshSignature(remoteParentServerAgent),
    );
  });

  it("distinguishes explicit server parentAgentId: null from missing server record (P2-2 regression)", () => {
    const fallbackIdentity = { parentAgentId: "cmd-remote-host" };

    // Server returned this agent record with parentAgentId explicitly cleared to null -> must stay null
    assert.equal(
      resolveEffectiveParentAgentId(
        { parentAgentId: null },
        fallbackIdentity,
      ),
      null,
    );

    // Server returned this agent record with a local parentAgentId -> uses server value
    assert.equal(
      resolveEffectiveParentAgentId(
        { parentAgentId: "cmd-local" },
        fallbackIdentity,
      ),
      "cmd-local",
    );

    // Server record missing (undefined or null) -> falls back to client sessionIdentity
    assert.equal(
      resolveEffectiveParentAgentId(undefined, fallbackIdentity),
      "cmd-remote-host",
    );
    assert.equal(
      resolveEffectiveParentAgentId(null, fallbackIdentity),
      "cmd-remote-host",
    );
    assert.equal(resolveEffectiveParentAgentId(undefined, null), null);
  });
});

describe("v0.13.0 overview compliance", () => {
  it("keeps OVERVIEW.md free of em-dashes and both overview files free of install commands", () => {
    const overviewEn = fs.readFileSync(path.join(REPO_ROOT, "OVERVIEW.md"), "utf8");
    const overviewZh = fs.readFileSync(
      path.join(REPO_ROOT, "OVERVIEW.zh-CN.md"),
      "utf8",
    );

    assert.equal(
      overviewEn.includes("—"),
      false,
      "OVERVIEW.md must not contain em-dash (—)",
    );
    assert.ok(overviewEn.includes("v0.13.0"));
    assert.ok(overviewZh.includes("v0.13.0"));

    const installCommandPattern =
      /\b(?:npm\s+install|pnpm\s+(?:add|install)|yarn\s+add|paseo\s+plugin\s+install|npx\s+)\b/i;
    assert.equal(
      installCommandPattern.test(overviewEn),
      false,
      "OVERVIEW.md must not contain install commands",
    );
    assert.equal(
      installCommandPattern.test(overviewZh),
      false,
      "OVERVIEW.zh-CN.md must not contain install commands",
    );
  });

});

it("expands a roster with held human messages and replaces full capacity with unknown on scan failure", t => {
  const { renderer, samples } = sampleWorkspace();
  const { TeamRosterTimelineCard } = renderer.load<Record<string, (props: object) => unknown>>("roster-timeline.tsx");
  const snapshot = {
    presetId: "team", enabled: true, agentListError: null as string | null,
    members: [{ enabled: true, roleId: "backend", name: "Dev", provider: "codex", model: "main", modeId: "",
      thinkingOptionId: "", availableSlots: 0, runningCount: 2, maxConcurrency: 2, baseMaxConcurrency: 1 }],
    agents: [{ agentId: "dev", provider: "codex", title: "Dev", status: "running",
      messageQueue: makeQueue({ queuedCount: 3, humanQueuedCount: 3, held: true }) }],
    swarmCapacity: { capacityKnown: true, totalRunning: 5, totalCap: 5, totalAvailableSlots: 0 },
  };
  const data = { status: "completed", callId: "call", embeddedSnapshot: snapshot };
  const view = renderer.mount(TeamRosterTimelineCard, {
    ...samples.TeamSettingsScreen[1], agentId: "root", item: { data }, timestamp: 0,
  });
  t.after(view.unmount);
  assert.doesNotMatch(textContent(view.tree), /queueHeldCountBadge/);
  press(byAccessibility(view.tree, { accessibilityRole: "button" })[0]);
  const visible = textContent(view.tree);
  assert.ok(visible.includes('panel.queueHeldCountBadge:{"count":3}'));
  assert.ok(visible.includes('panel.queueHumanDetail:{"count":3}'));
  assert.ok(visible.includes('swarmTotalCapacityBadge:{"running":5,"cap":5,"available":0}'));
  assert.match(visible, /slotSummaryBadge/);
  const held = byText(view.tree, 'panel.queueHeldCountBadge:{"count":3}')[0];
  assert.partialDeepStrictEqual(held.props.style, [{ color: "#f59e0b" }]);
  const reserved = { ...snapshot, swarmCapacity: { ...snapshot.swarmCapacity, totalAvailableSlots: 1, totalRunning: 4 },
    members: [{ ...snapshot.members[0], runningCount: 1 }] };
  view.rerender({ item: { data: { ...data, embeddedSnapshot: reserved } } });
  const slot = byText(view.tree, 'rosterTimeline.slotSummaryBadge:{"running":1,"max":2,"idle":0}')[0];
  assert.partialDeepStrictEqual(slot.props.style, [{ color: "#f59e0b" }]);
  view.rerender({ item: { data: { ...data, embeddedSnapshot: { ...snapshot, agentListError: "scan failed" } } } });
  const unknown = textContent(view.tree);
  assert.match(unknown, /swarmTotalCapacityUnknownBadge/);
  assert.match(unknown, /slotSummaryUnknownBadge/);
  assert.doesNotMatch(unknown, /swarmTotalCapacityBadge|slotSummaryBadge/);
});

for (const foreground of [true, false]) {
  it("refreshes an expired live roster once despite timestamp changes, foreground=" + foreground, async t => {
    const { renderer, samples, clock } = sampleWorkspace();
    const { TeamRosterTimelineCard } = renderer.load<Record<string, (props: object) => unknown>>("roster-timeline.tsx");
    // Keep the translator stable so loading state alone cannot restart the expiry effect.
    const translate = renderer.sdk.useTranslation;
    const translation = translate(renderer.load<{ messages: Parameters<typeof translate>[0] }>("messages.ts").messages);
    renderer.sdk.useTranslation = () => translation;
    const now = clock.globals.Date.now();
    const listeners = new Set<() => void>();
    Object.assign(clock.globals.globalThis, { window: {
      addEventListener(name: string, fn: () => void) { if (name === "focus") listeners.add(fn); },
      removeEventListener(_name: string, fn: () => void) { listeners.delete(fn); },
    } });
    let requests = 0;
    renderer.state.rpcHandler = async () => ({
      source: "live-fallback", recordedAt: new Date(now + Math.min(++requests, 2)).toISOString(), error: null,
      snapshot: {
        presetId: "team", enabled: true, agents: [], agentListError: null,
        members: [{ enabled: true, name: "Dev", roleId: "backend", provider: "codex", model: "main",
          thinkingOptionId: "", modeId: "", runningCount: 1, baseMaxConcurrency: 2, maxConcurrency: 8 }],
        swarmExpiresAt: new Date(now + 1000).toISOString(),
        swarmCapacity: { capacityKnown: true, totalRunning: 5, totalCap: 5, totalAvailableSlots: 0 },
      },
    });
    const data = { status: "completed", callId: "live", embeddedSnapshot: null, embeddedText: null, errorText: null };
    const view = renderer.mount(TeamRosterTimelineCard, {
      ...samples.TeamSettingsScreen[1], agentId: "root", item: { data }, timestamp: now,
    });
    t.after(view.unmount);
    press(byAccessibility(view.tree, { accessibilityRole: "button" })[0]);
    assert.ok(view.tree);
    await flushReact();
    assert.match(textContent(view.tree), /swarmTotalCapacityBadge/);
    assert.equal(requests, 1);
    assert.ok(textContent(view.tree).includes('parallelBadge:{"count":8}'));
    if (foreground) {
      clock.globals.Date.now = () => now + 1000;
      await flushReact(() => listeners.forEach(fn => fn()));
    } else {
      clock.advance(1000);
    }
    assert.ok(textContent(view.tree).includes('parallelBadge:{"count":2}'));
    assert.doesNotMatch(textContent(view.tree), /swarmTotalCapacityBadge/);
    await flushReact();
    assert.doesNotMatch(textContent(view.tree), /swarmTotalCapacityBadge/);
    assert.equal(requests, 2);
  });
}

for (const status of ["idle", "closed", "running"]) {
  it("shows queue counts and gates panel reload for a " + status + " agent", async t => {
    const { renderer, samples } = sampleWorkspace();
    const { TeamAgentPanel } = renderer.load<Record<string, (props: object) => unknown>>("team-panel.tsx");
    const fallback = renderer.state.rpcHandler;
    const writes: unknown[] = [];
    renderer.state.rpcHandler = async (def, input) => {
      const { name } = def as { name: string };
      if (name === "team.set_session_mode") {
        writes.push(input);
        return { ok: true, reloaded: true };
      }
      const result = await fallback(def, input);
      if (name !== "team.workspace_state") return result;
      const team = result as { agents: WorkspaceTeamAgent[] };
      const count = writes.length ? 1 : 3;
      const messageQueue = makeQueue({ held: true, queuedCount: count, humanQueuedCount: count });
      return { ...team, agents: team.agents.map(agent =>
        agent.agentId === "root" ? { ...agent, status } : { ...agent, messageQueue }) };
    };
    const view = renderer.mount(TeamAgentPanel, samples.TeamWorkspacePanel[1]);
    t.after(view.unmount);
    await flushReact();
    const reload = collectNodesByPredicate(view.tree, node =>
      typeof node.props.onPress === "function" && textContent(node) === "panel.compactReloadAction")[0];
    assert.ok(textContent(view.tree).includes('panel.queueHeldCountBadge:{"count":3}'));
    assert.ok(textContent(view.tree).includes('panel.queueHumanDetail:{"count":3}'));
    assert.equal(reload.props.disabled, status === "running");
    if (status !== "running") {
      press(reload);
      press(reload);
      await flushReact();
      assert.deepEqual(writes, [{ agentId: "root", action: "reload_if_idle" }]);
      assert.ok(textContent(view.tree).includes('panel.queueHeldCountBadge:{"count":1}'));
    }
  });
}

async function panelSample() {
  const { renderer, samples, clock } = sampleWorkspace();
  const fallback = renderer.state.rpcHandler;
  const team = await fallback({ name: "team.workspace_state" }, {}) as {
    agents: WorkspaceTeamAgent[];
    swarmMode: object;
    swarmBoard: object;
  };
  const [commander, member] = team.agents;
  const root = { ...commander, sessionKind: "root-commander" as const };
  const worker = { ...member, sessionKind: "team-member" as const };
  const panel = () => renderer.load<Record<string, (props: object) => unknown>>("team-panel.tsx");
  const props = samples.TeamWorkspacePanel[1];
  function respond(state: () => object) {
    renderer.state.rpcHandler = async (def, input) =>
      (def as { name: string }).name === "team.workspace_state" ? { ...team, ...state() } : fallback(def, input);
  }
  return { renderer, clock, root, worker, team, panel, props, respond };
}

function expandRoster(tree: Parameters<typeof textContent>[0]) {
  press(collectNodesByPredicate(tree, node =>
    typeof node.props.onPress === "function" && textContent(node).startsWith("panel.rosterAccordionTitle"))[0]);
}

it("refreshes the visible busy worker queue after the polling delay", async t => {
  const { renderer, clock, root, worker, panel, props, respond } = await panelSample();
  let queued = 1;
  respond(() => ({ agents: [root, { ...worker, messageQueue: makeQueue({
    held: true, queuedCount: queued, humanQueuedCount: queued,
  }) }] }));
  const view = renderer.mount(panel().TeamWorkspacePanel, props);
  t.after(view.unmount);
  await flushReact();
  const counts = () => textContent(view.tree).match(/panel\.queueHeldCountBadge:[^}]+}/g);
  assert.deepEqual(counts(), ['panel.queueHeldCountBadge:{"count":1}']);
  queued = 4;
  clock.advance(9999);
  await flushReact();
  assert.deepEqual(counts(), ['panel.queueHeldCountBadge:{"count":1}']);
  clock.advance(1);
  await flushReact();
  assert.deepEqual(counts(), ['panel.queueHeldCountBadge:{"count":4}']);
  assert.ok(textContent(view.tree).includes('panel.queueHumanDetail:{"count":4}'));
});

for (const capacityKnown of [true, false]) {
  it("shows the same capacity in the header and expanded roster, known=" + capacityKnown, async t => {
    const { renderer, panel, props, team, respond } = await panelSample();
    const authoritativeCapacity = {
      totalCap: 8, totalRunning: 3, totalStandby: 1, totalAvailableSlots: 5,
      capacityKnown, totalReserved: 0, totalPendingWakeup: 0, byRole: {},
    };
    respond(() => ({ swarmBoard: { ...team.swarmBoard, authoritativeCapacity } }));
    const view = renderer.mount(panel().TeamWorkspacePanel, props);
    t.after(view.unmount);
    await flushReact();
    const label = capacityKnown
      ? 'panel.swarm.totalCapacityBadge:{"running":3,"cap":8,"available":5}'
      : 'panel.swarm.totalCapacityUnknownBadge:{"cap":8}';
    const badges = () => textContent(view.tree).match(/panel\.swarm\.totalCapacity\w*Badge:[^}]+}/g);
    assert.deepEqual(badges(), [label]);
    expandRoster(view.tree);
    assert.deepEqual(badges(), [label, label]);
  });
}

it("an explicit null parent clears stale membership and sibling slots in a multi-commander panel", async t => {
  const { renderer, panel, props, root, worker, respond } = await panelSample();
  const stale = { ...worker, id: worker.agentId, labels: { [LABEL_KEYS.role]: "backend" }, metadata: {} };
  Object.assign(renderer.sdk, { useAgent: (_id: string, select: (row: typeof stale) => unknown) => select(stale) });
  respond(() => ({ agents: [
    root, { ...root, agentId: "another", title: "another" },
    { ...worker, agentId: "sibling" }, { ...worker, parentAgentId: null },
  ] }));
  const view = renderer.mount(panel().TeamAgentPanel, { ...props, params: { agentId: worker.agentId } });
  t.after(view.unmount);
  await flushReact();
  const before = textContent(view.tree);
  assert.ok(before.includes('panel.memberSessionHint:{"role":"backend"}'));
  assert.doesNotMatch(before, /memberSessionHint:[^}]+}panel\.parentAssociationLabel/);
  expandRoster(view.tree);
  const slots = textContent(view.tree).match(/panel\.slotSummary\w*Badge:[^}]+}/g);
  assert.ok(slots?.length);
  for (const slot of slots) assert.match(slot, /"running":0/);
});

for (const resume of [true, false]) {
  it("updates panel expiry on " + (resume ? "foreground" : "the deadline tick"), async t => {
    const { renderer, clock, panel, props, respond } = await panelSample();
    const start = clock.globals.Date.now();
    const listeners = new Set<() => void>();
    Object.assign(clock.globals.globalThis, { window: {
      addEventListener(name: string, fn: () => void) { if (name === "focus") listeners.add(fn); },
      removeEventListener(_name: string, fn: () => void) { listeners.delete(fn); },
    } });
    respond(() => ({ swarmMode: { enabled: true, activatedAt: start, expiresAt: start + 1000, fixedExpiresAt: start + 1000 } }));
    const view = renderer.mount(panel().TeamWorkspacePanel, props);
    t.after(view.unmount);
    await flushReact();
    assert.match(textContent(view.tree), /panel.swarm.statusActive/);
    if (resume) {
      clock.globals.Date.now = () => start + 1100;
      await flushReact(() => listeners.forEach(listener => listener()));
    } else {
      clock.advance(1000);
      await flushReact();
    }
    assert.match(textContent(view.tree), /panel.swarm.statusExpired/);
  });
}

it("shows saturation when live child counts fill the shared pool", async t => {
  const { renderer, panel, props, root, worker, team, respond } = await panelSample();
  const children = Array.from({ length: 4 }, (_, i) => ({ ...worker, agentId: "dev-" + i }));
  respond(() => ({
    agents: [root, ...children],
    swarmMode: { ...team.swarmMode, concurrencyMode: "target", targetConcurrency: 4 },
    resolvedMembers: [{ memberId: "backend", poolModels: [], runningCount: 4 }],
  }));
  const view = renderer.mount(panel().TeamWorkspacePanel, props);
  t.after(view.unmount);
  await flushReact();
  assert.ok(textContent(view.tree).includes('totalCapacityBadge:{"running":4,"cap":4,"available":0}'));
  expandRoster(view.tree);
  const slot = collectNodesByPredicate(view.tree, node =>
    node.type === "Text" && textContent(node).startsWith("panel.slotSummary"))[0];
  assert.partialDeepStrictEqual(slot.props.style, { color: "#f59e0b" });
});

for (const expired of [false, true]) {
  it("uses confirmed expiry when saving the panel toggle, expired=" + expired, async t => {
    const { renderer, panel, props, clock } = await panelSample();
    const now = clock.globals.Date.now();
    const values = { ...DEFAULT_TEAM_SETTINGS, swarmMode: {
      ...DEFAULT_TEAM_SETTINGS.swarmMode, enabled: true, activatedAt: now - 10_000,
      fixedExpiresAt: now + (expired ? -1000 : 60_000), expiresAt: now + (expired ? -1000 : 60_000),
    } };
    const patches: unknown[] = [];
    Object.assign(renderer.modules, { "./settings-store.ts": {
      useTeamSettingsStore: () => ({ values, revision: "1", loaded: true, status: "ready" }),
      getBoundClient: () => null,
      patchTeamSettings: async (patch: (current: typeof values) => unknown) => {
        try {
          patches.push(patch(values));
          return true;
        } catch {
          return false;
        }
      },
    } });
    const view = renderer.mount(panel().TeamWorkspacePanel, props);
    t.after(view.unmount);
    await flushReact();
    const action = collectNodesByPredicate(view.tree, node => typeof node.props.onPress === "function" &&
      /^panel\.swarm\.(?:disable|enable|reenable)Action$/.test(textContent(node)))[0];
    await flushReact(() => press(action));
    if (expired) {
      assert.deepEqual(patches, []);
      assert.equal(renderer.state.toastCalls.at(-1)?.message, "panel.swarm.fixedExpiryExpiredReenableToast");
    } else {
      assert.partialDeepStrictEqual(patches[0], { swarmMode: { enabled: false } });
    }
  });
}

function panelAction(tree: Parameters<typeof textContent>[0], label: string) {
  return collectNodesByPredicate(tree, node =>
    typeof node.props.onPress === "function" && textContent(node) === label)[0];
}

it("offers catalog retry when the workspace invalidates a still-ready panel catalog", async t => {
  const { renderer, panel, props, respond } = await panelSample();
  respond(() => ({ catalogFresh: false, catalogVersion: "1:1" }));
  const view = renderer.mount(panel().TeamWorkspacePanel, props);
  t.after(view.unmount);
  await flushReact();
  press(panelAction(view.tree, "panel.swarm.scopeToggleAction"));
  await flushReact();
  assert.match(textContent(view.tree), /panel.swarm.catalogLoadFailedHint/);
  assert.ok(panelAction(view.tree, "panel.swarm.retryProvidersAction"));
});

it("stops live updates on session off before the workspace snapshot catches up", async t => {
  const { renderer, panel, props, root, respond } = await panelSample();
  respond(() => ({ agents: [root] }));
  const fallback = renderer.state.rpcHandler;
  renderer.state.rpcHandler = async (def, input) =>
    (def as { name: string }).name === "team.set_session_mode" ? { ok: true } : fallback(def, input);
  const view = renderer.mount(panel().TeamAgentPanel, props);
  t.after(view.unmount);
  await flushReact();
  const subscribed = () => [...renderer.subscriptions].some(item =>
    (item as { def?: { name?: string } }).def?.name === "team.swarm_updates");
  assert.ok(subscribed());
  await flushReact(() => press(panelAction(view.tree, "panel.segmentOff")));
  assert.equal(subscribed(), false);
});

it("refreshes tracked worktree children and keeps equal roles under distinct commanders", async t => {
  const { renderer, panel, props, clock, root, worker, respond } = await panelSample();
  const other = { ...root, agentId: "other", title: "Other commander" };
  const children = [root, other].flatMap(parent => [1, 2].map(index => ({
    ...worker, parentAgentId: parent.agentId, agentId: parent.agentId + index, title: parent.agentId + index,
  })));
  let title = "Before";
  respond(() => ({ agents: [root, other, ...children, { ...worker, title }] }));
  const external = { ...worker, workspaceId: "linked", id: worker.agentId, metadata: {}, labels: {} };
  Object.assign(renderer.sdk, {
    useAgents: (query: {
      where?: (row: typeof external) => boolean;
      groupBy?: (row: typeof external) => string;
    }) => query?.groupBy && query.where?.(external)
      ? [{ key: query.groupBy({ ...external, title }), items: [external] }] : [],
  });
  const view = renderer.mount(panel().TeamWorkspacePanel, props);
  t.after(view.unmount);
  await flushReact();
  assert.match(textContent(view.tree), /Before/);
  const groups = collectNodesByPredicate(view.tree, node =>
    node.props.key != null && textContent(node).includes("×") && textContent(node).includes("backend"));
  const groupKeys = groups.filter(node => textContent(node).includes("root1") || textContent(node).includes("other1"))
    .map(node => node.props.key);
  assert.equal(groupKeys.length, 2);
  assert.equal(new Set(groupKeys).size, 2);
  title = "After";
  view.rerender({});
  clock.advance(250);
  await flushReact();
  assert.match(textContent(view.tree), /After/);
});

it("uses local member identity until the server lists that agent", async t => {
  const { renderer, root, worker, respond, panel, props } = await panelSample();
  const row = { ...worker, id: worker.agentId, labels: { [LABEL_KEYS.role]: "backend" }, metadata: {} };
  Object.assign(renderer.sdk, { useAgent: (_id: string, select: (value: typeof row) => unknown) => select(row) });
  respond(() => ({ agents: [root] }));
  const view = renderer.mount(panel().TeamAgentPanel, { ...props, params: { agentId: worker.agentId } });
  t.after(view.unmount);
  await flushReact();
  assert.ok(textContent(view.tree).includes('panel.memberSessionHint:{"role":"backend"}'));
  assert.ok(textContent(view.tree).includes('panel.parentAssociationLabel:{"parent":"root"}'));
});

it("does not show a previous commander's reload receipt after switching agents", async t => {
  const { renderer, panel, props, root, respond } = await panelSample();
  const second = { ...root, agentId: "second", title: "Second" };
  respond(() => ({ agents: [root, second].map(agent => ({ ...agent, status: "idle" })) }));
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const fallback = renderer.state.rpcHandler;
  renderer.state.rpcHandler = async (def, input) => {
    if ((def as { name: string }).name === "team.set_session_mode") {
      await pending;
      return { ok: true, reloaded: true };
    }
    return fallback(def, input);
  };
  const view = renderer.mount(panel().TeamAgentPanel, { ...props, params: { agentId: root.agentId } });
  t.after(view.unmount);
  await flushReact();
  press(panelAction(view.tree, "panel.compactReloadAction"));
  assert.equal(panelAction(view.tree, "panel.compactReloadAction").props.disabled, true);
  view.rerender({ params: { agentId: second.agentId } });
  await flushReact();
  assert.equal(panelAction(view.tree, "panel.compactReloadAction").props.disabled, false);
  await flushReact(finish);
  assert.equal(renderer.state.toastCalls.some(item => item.message === "panel.reloadedToast"), false);
});
