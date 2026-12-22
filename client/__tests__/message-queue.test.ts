import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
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

describe("v0.13.0 compliance guards (docs, RN primitives, compatibility, wiring)", () => {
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

  it("ensures client/ contains zero HTML JSX tags and never uses SidebarFooterIcon", () => {
    const collectLowercaseJsxTags = (filePath: string, sourceText: string): string[] => {
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const found: string[] = [];
      const visit = (node: ts.Node) => {
        if (
          ts.isJsxOpeningElement(node) ||
          ts.isJsxSelfClosingElement(node) ||
          ts.isJsxClosingElement(node)
        ) {
          const tagName = node.tagName.getText(sourceFile);
          if (/^[a-z]/.test(tagName)) {
            found.push(tagName);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      return found;
    };

    const clientFiles = fs
      .readdirSync(CLIENT_DIR)
      .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"));

    for (const fileName of clientFiles) {
      const fullPath = path.join(CLIENT_DIR, fileName);
      const content = fs.readFileSync(fullPath, "utf8");
      assert.equal(
        content.includes("SidebarFooterIcon"),
        false,
        `client/${fileName} must not reference SidebarFooterIcon`,
      );
      if (fileName.endsWith(".tsx")) {
        assert.deepEqual(
          collectLowercaseJsxTags(fullPath, content),
          [],
          `client/${fileName} must not contain HTML JSX tags`,
        );
      }
    }

    const entryPath = path.join(REPO_ROOT, "index.client.tsx");
    const entryContent = fs.readFileSync(entryPath, "utf8");
    assert.equal(
      entryContent.includes("SidebarFooterIcon"),
      false,
      "index.client.tsx must not reference SidebarFooterIcon",
    );
    assert.deepEqual(
      collectLowercaseJsxTags(entryPath, entryContent),
      [],
      "index.client.tsx must not contain HTML JSX tags",
    );
  });

  it("verifies read-only queue wiring in team-panel.tsx and roster-timeline.tsx without setInterval or write controls", () => {
    const teamPanel = fs.readFileSync(
      path.join(CLIENT_DIR, "team-panel.tsx"),
      "utf8",
    );
    assert.ok(teamPanel.includes("useWorkspaceLayout"));
    assert.ok(teamPanel.includes("isPanelTabVisible"));
    assert.ok(teamPanel.includes("deriveAgentQueueBadge"));
    assert.ok(teamPanel.includes("describeAgentQueueBadge"));
    assert.ok(teamPanel.includes("hasEligibleBusyQueueMembers"));
    assert.ok(teamPanel.includes("shouldPollWorkspaceMessageQueues"));
    assert.ok(teamPanel.includes("createWorkspaceQueuePoller"));
    assert.ok(teamPanel.includes("createScopedPanelLoader"));
    assert.ok(teamPanel.includes("createPanelActionScopeGuard"));
    assert.ok(teamPanel.includes("buildPanelActionScopeKey"));
    assert.ok(teamPanel.includes("captureToken"));
    assert.ok(teamPanel.includes("isTokenActive"));
    assert.ok(teamPanel.includes("resolveEffectiveParentAgentId"));
    assert.ok(teamPanel.includes("syncActiveScope"));
    assert.equal(
      teamPanel.includes("workspaceQueueDisplaySignature"),
      false,
      "team-panel.tsx must not retain unused dead workspaceQueueDisplaySignature memo",
    );
    assert.equal(
      teamPanel.includes("setInterval"),
      false,
      "team-panel.tsx must use single-shot setTimeout chain, never setInterval",
    );
    assert.equal(
      /queue\.(?:clear|remove|delete|cancel|hold|resume|pause|edit|reorder)/i.test(
        teamPanel,
      ),
      false,
      "team-panel.tsx must remain strictly read-only for message queues",
    );

    const rosterTimeline = fs.readFileSync(
      path.join(CLIENT_DIR, "roster-timeline.tsx"),
      "utf8",
    );
    assert.ok(rosterTimeline.includes("deriveAgentQueueBadge"));
    assert.ok(rosterTimeline.includes("describeAgentQueueBadge"));
    assert.ok(rosterTimeline.includes("getAgentQueueBadgeTone"));
  });
});
