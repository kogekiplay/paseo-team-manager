import type { PluginHostSummary } from "@getpaseo/plugin/client";
import type {
  SwarmBriefDecisionInput,
  SwarmChangesInput,
  SwarmChangesOutput,
  SwarmDashboardMember,
  SwarmDashboardProjectionV1,
  SwarmPoolDetailOutput,
  SwarmPoolProjection,
  SwarmPoolWorkerSummary,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmContractSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import type { SwarmBriefSummary } from "../shared/swarm-brief.ts";
import {
  MAX_SWARM_EVENT_PAGE,
  type SwarmDeliveryStatus,
  type SwarmEvent,
  type SwarmEventKind,
  type SwarmWakeReason,
} from "../shared/swarm-events.ts";
import type {
  SwarmDashboardPresenceRegistry,
  SwarmDashboardWindowRect,
} from "./settings-layout-model.ts";
import { isRedactedSwarmText } from "./swarm-board-model.ts";
import { classifySwarmTaskGroup, type SwarmTaskGroupKey } from "./swarm-task-model.ts";

export const SWARM_DASHBOARD_TABS = [
  "overview",
  "board",
  "members",
  "graph",
] as const;
export type SwarmDashboardTab = (typeof SWARM_DASHBOARD_TABS)[number];

export const SWARM_DASHBOARD_LEGACY_TABS = [
  "collaboration",
  "activity",
] as const;
export type SwarmDashboardLegacyTab =
  (typeof SWARM_DASHBOARD_LEGACY_TABS)[number];

export const SWARM_DASHBOARD_ACCEPTED_PARAM_TABS = [
  "overview",
  "board",
  "members",
  "graph",
  "collaboration",
  "activity",
] as const;
export type SwarmDashboardParamTab =
  (typeof SWARM_DASHBOARD_ACCEPTED_PARAM_TABS)[number];

export const SWARM_DASHBOARD_BOARD_SECTIONS = [
  "messages",
  "contracts",
  "claims",
  "activity",
] as const;
export type SwarmDashboardBoardSection =
  (typeof SWARM_DASHBOARD_BOARD_SECTIONS)[number];

export type SwarmDashboardSideRailTab = "collaboration" | "activity";

export const SWARM_DASHBOARD_STATE_VERSION = 2 as const;

export type SwarmDashboardLayoutMode = "wide" | "medium" | "narrow";

export type SwarmDashboardTaskFilter =
  | "all"
  | "active"
  | "pending"
  | "blocked"
  | "done";

export type SwarmDashboardPersistedTabState = {
  readonly version: typeof SWARM_DASHBOARD_STATE_VERSION;
  readonly activeTab: SwarmDashboardTab;
  readonly sideRailTab: SwarmDashboardSideRailTab;
  readonly taskFilter: SwarmDashboardTaskFilter;
  readonly doneExpanded: boolean;
};

export const DEFAULT_SWARM_DASHBOARD_TAB_STATE: SwarmDashboardPersistedTabState =
  {
    version: SWARM_DASHBOARD_STATE_VERSION,
    activeTab: "overview",
    sideRailTab: "collaboration",
    taskFilter: "all",
    doneExpanded: false,
  };

const VALID_TASK_FILTERS: ReadonlySet<string> = new Set<SwarmDashboardTaskFilter>([
  "all",
  "active",
  "pending",
  "blocked",
  "done",
]);

const VALID_V2_TABS: ReadonlySet<string> = new Set<SwarmDashboardTab>(
  SWARM_DASHBOARD_TABS,
);

/**
 * Normalizes persisted v1 (pre-v0.20.0) or v2 dashboard tab state without
 * dropping `taskFilter` / `doneExpanded`. Resolves the v1 vs v2 `"board"`
 * naming collision via `version === 2`:
 * - v1 `activeTab: "board"` -> `"overview"`
 * - v1 `activeTab: "collaboration"` -> `"board"`
 * - v1 `activeTab: "activity"` -> `"overview"` + `sideRailTab: "activity"`
 */
export function normalizeSwarmDashboardTabState(
  raw: unknown,
): SwarmDashboardPersistedTabState {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_SWARM_DASHBOARD_TAB_STATE;
  }
  const obj = raw as Record<string, unknown>;
  const version = obj.version;
  const rawTab = typeof obj.activeTab === "string" ? obj.activeTab : null;
  const rawSideRail =
    obj.sideRailTab === "activity" || obj.sideRailTab === "collaboration"
      ? obj.sideRailTab
      : "collaboration";
  const taskFilter: SwarmDashboardTaskFilter =
    typeof obj.taskFilter === "string" && VALID_TASK_FILTERS.has(obj.taskFilter)
      ? (obj.taskFilter as SwarmDashboardTaskFilter)
      : "all";
  const doneExpanded =
    typeof obj.doneExpanded === "boolean" ? obj.doneExpanded : false;

  let activeTab: SwarmDashboardTab = "overview";
  let sideRailTab: SwarmDashboardSideRailTab = rawSideRail;

  if (version === SWARM_DASHBOARD_STATE_VERSION) {
    if (rawTab && VALID_V2_TABS.has(rawTab)) {
      activeTab = rawTab as SwarmDashboardTab;
    } else if (rawTab === "collaboration") {
      activeTab = "board";
    } else if (rawTab === "activity") {
      activeTab = "overview";
      sideRailTab = "activity";
    }
  } else {
    if (rawTab === "board") {
      activeTab = "overview";
    } else if (rawTab === "collaboration") {
      activeTab = "board";
    } else if (rawTab === "activity") {
      activeTab = "overview";
      sideRailTab = "activity";
    } else if (rawTab && VALID_V2_TABS.has(rawTab)) {
      activeTab = rawTab as SwarmDashboardTab;
    }
  }

  return {
    version: SWARM_DASHBOARD_STATE_VERSION,
    activeTab,
    sideRailTab,
    taskFilter,
    doneExpanded,
  };
}

export interface SwarmDashboardRetargetParams {
  readonly taskId?: string;
  readonly tab?: SwarmDashboardParamTab;
  readonly viewVersion?: number;
  readonly section?: SwarmDashboardBoardSection;
  readonly messageId?: string;
  readonly memberId?: string;
  readonly contractKey?: string;
  readonly contractVersion?: number;
}

export interface SwarmDashboardRetargetResolution {
  readonly nextTabState: SwarmDashboardPersistedTabState;
  readonly focusContract: FocusedContractTarget | null;
  readonly jumpTaskId: string | null;
  readonly jumpMessageId: string | null;
  readonly focusMemberId: string | null;
  readonly shouldOpenActivityFeed: boolean;
  readonly hasAction: boolean;
}

/**
 * Resolves incoming deep-link / retarget params into a single atomic tab state
 * update and optional jump/focus actions, preserving full backwards compatibility
 * with legacy `tab: "collaboration"` and `tab: "activity"` callers.
 */
export function resolveSwarmDashboardRetarget(
  currentState: SwarmDashboardPersistedTabState,
  params: SwarmDashboardRetargetParams,
): SwarmDashboardRetargetResolution {
  const incomingTaskId = params.taskId?.trim() || null;
  const incomingContractKey = params.contractKey?.trim() || null;
  const incomingContractVersion =
    typeof params.contractVersion === "number" &&
    Number.isFinite(params.contractVersion)
      ? Math.trunc(params.contractVersion)
      : null;
  const incomingMessageId = params.messageId?.trim() || null;
  const incomingMemberId = params.memberId?.trim() || null;
  const incomingTab = params.tab;
  const incomingSection = params.section;

  // Task jump takes precedence when taskId is supplied (Blueprint §3.2).
  if (incomingTaskId) {
    return {
      nextTabState: {
        ...currentState,
        activeTab: "overview",
      },
      focusContract: null,
      jumpTaskId: incomingTaskId,
      jumpMessageId: null,
      focusMemberId: incomingMemberId,
      shouldOpenActivityFeed: false,
      hasAction: true,
    };
  }

  // Contract jump focuses Overview's agreements/contracts section unconditionally.
  if (incomingContractKey) {
    return {
      nextTabState: applyContractJumpToTabState(currentState),
      focusContract: {
        contractKey: incomingContractKey,
        version: incomingContractVersion,
      },
      jumpTaskId: null,
      jumpMessageId: null,
      focusMemberId: null,
      shouldOpenActivityFeed: false,
      hasAction: true,
    };
  }

  // Message jump activates Board and triggers a message jump request.
  if (incomingMessageId) {
    return {
      nextTabState: {
        ...currentState,
        activeTab: "board",
      },
      focusContract: null,
      jumpTaskId: null,
      jumpMessageId: incomingMessageId,
      focusMemberId: incomingMemberId,
      shouldOpenActivityFeed: false,
      hasAction: true,
    };
  }

  // Explicit tab retarget (supports v2 four-tab names + legacy collaboration/activity).
  if (incomingTab) {
    let nextActiveTab: SwarmDashboardTab = currentState.activeTab;
    let nextSideRailTab: SwarmDashboardSideRailTab = currentState.sideRailTab;
    let shouldOpenActivityFeed = false;

    if (incomingTab === "collaboration") {
      if (incomingSection === "contracts" || incomingSection === "claims") {
        nextActiveTab = "overview";
        nextSideRailTab = "collaboration";
      } else if (incomingSection === "activity") {
        nextActiveTab = "overview";
        nextSideRailTab = "activity";
        shouldOpenActivityFeed = true;
      } else {
        nextActiveTab = "board";
      }
    } else if (incomingTab === "activity") {
      nextActiveTab = "overview";
      nextSideRailTab = "activity";
      shouldOpenActivityFeed = true;
    } else if (incomingTab === "board") {
      nextActiveTab = params.viewVersion === 1 ? "overview" : "board";
    } else {
      nextActiveTab = incomingTab;
    }

    return {
      nextTabState: {
        ...currentState,
        activeTab: nextActiveTab,
        sideRailTab: nextSideRailTab,
      },
      focusContract: null,
      jumpTaskId: null,
      jumpMessageId: null,
      focusMemberId: incomingMemberId,
      shouldOpenActivityFeed,
      hasAction: true,
    };
  }

  // Member deep-link without explicit tab routes to Members.
  if (incomingMemberId) {
    return {
      nextTabState: {
        ...currentState,
        activeTab: "members",
      },
      focusContract: null,
      jumpTaskId: null,
      jumpMessageId: null,
      focusMemberId: incomingMemberId,
      shouldOpenActivityFeed: false,
      hasAction: true,
    };
  }

  return {
    nextTabState: currentState,
    focusContract: null,
    jumpTaskId: null,
    jumpMessageId: null,
    focusMemberId: null,
    shouldOpenActivityFeed: false,
    hasAction: false,
  };
}

export interface SwarmDashboardRetargetReadinessInput {
  readonly resolved: SwarmDashboardRetargetResolution;
  readonly rootStatus: "loading" | "resolved" | "unresolved" | "error";
  readonly hasController: boolean;
  readonly snapshotLoading: boolean;
  readonly hasBoard: boolean;
  readonly emptyRun: boolean;
  readonly directoryRevoked: boolean;
  readonly scopeKey: string | null;
}

/**
 * Determines whether an incoming deep-link / retarget revision can be safely
 * applied and marked consumed without being dropped by pending root resolution
 * or an impending initial `scopeKey` transition (Wave 5B P1-6).
 */
export function canConsumeSwarmDashboardRetarget(
  input: SwarmDashboardRetargetReadinessInput,
): boolean {
  if (!input.resolved.hasAction) {
    return true;
  }
  if (input.rootStatus === "loading") {
    return false;
  }
  if (input.rootStatus !== "resolved") {
    return (
      !input.resolved.jumpTaskId &&
      !input.resolved.jumpMessageId &&
      !input.resolved.focusContract &&
      !input.resolved.focusMemberId
    );
  }
  if (!input.hasController || !input.scopeKey) {
    return false;
  }
  if (input.snapshotLoading) {
    return false;
  }
  if (input.directoryRevoked) {
    return false;
  }
  if (input.resolved.jumpTaskId && !input.hasBoard) {
    return false;
  }
  const scopeSettled = input.hasBoard || input.emptyRun;
  if (!scopeSettled) {
    return false;
  }
  return true;
}

type SwarmAgentPlace = Pick<
  SwarmDashboardMember,
  "agentId" | "agentWorkspaceId" | "navigable"
>;

/** Where every agent is, which is all that opening a session needs from a dashboard. */
export interface SwarmAgentDirectory {
  readonly members: readonly SwarmAgentPlace[];
  readonly otherAgents: readonly SwarmAgentPlace[];
}

export function readSwarmAgentDirectory({
  members,
  otherAgents,
}: SwarmAgentDirectory): SwarmAgentDirectory {
  const readPlace = ({
    agentId,
    agentWorkspaceId,
    navigable,
  }: SwarmAgentPlace) => ({ agentId, agentWorkspaceId, navigable });
  return {
    members: members.map(readPlace),
    otherAgents: otherAgents.map(readPlace),
  };
}

export interface SwarmAgentNavigationResolution {
  readonly navigable: boolean;
  readonly workspaceId: string | null;
}

export interface ResolveSwarmAgentNavigationInput {
  readonly agentId: string | null | undefined;
  readonly directoryRevoked?: boolean;
  readonly dashboard?: SwarmDashboardProjectionV1 | SwarmAgentDirectory | null;
  readonly fallbackOwnerNavigable?: boolean | null;
  readonly fallbackWorkspaceId?: string | null;
}

/**
 * Unified authoritative navigation eligibility resolver (Wave 5B P1-4 / Wave 6B R2-2-P1-4):
 * - Strictly denies navigation when `directoryRevoked` is true or `agentId` is blank.
 * - Whenever a v1 `dashboard` projection is present (regardless of whether
 *   `dashboard.truncated` is true for edges/messages), live membership in
 *   `dashboard.members` or `dashboard.otherAgents` is strictly authoritative:
 *   any ID absent from the v1 directory fails closed (`navigable: false`) and
 *   NEVER falls back to stale task `ownerNavigable` metadata.
 * - Only when no v1 `dashboard` projection exists (legacy server or degraded
 *   projection) does it check explicit `fallbackOwnerNavigable === true` AND a
 *   non-null `fallbackWorkspaceId`.
 */
export function resolveSwarmAgentNavigation(
  input: ResolveSwarmAgentNavigationInput,
): SwarmAgentNavigationResolution {
  const trimmedId = input.agentId?.trim() || null;
  if (!trimmedId || input.directoryRevoked) {
    return { navigable: false, workspaceId: null };
  }

  const dashboard = input.dashboard ?? null;
  if (dashboard) {
    for (const member of dashboard.members) {
      if (member.agentId === trimmedId) {
        const wsId = member.agentWorkspaceId?.trim() || null;
        return {
          navigable: member.navigable === true && wsId !== null,
          workspaceId: wsId,
        };
      }
    }
    for (const other of dashboard.otherAgents) {
      if (other.agentId === trimmedId) {
        const wsId = other.agentWorkspaceId?.trim() || null;
        return {
          navigable: other.navigable === true && wsId !== null,
          workspaceId: wsId,
        };
      }
    }
    return { navigable: false, workspaceId: null };
  }

  const fallbackWs = input.fallbackWorkspaceId?.trim() || null;
  if (input.fallbackOwnerNavigable === true && fallbackWs !== null) {
    return { navigable: true, workspaceId: fallbackWs };
  }
  return { navigable: false, workspaceId: null };
}

export function isSwarmTaskOwnerInteractive(params: {
  readonly ownerAgentId: string | null | undefined;
  readonly ownerNavigable?: boolean;
  readonly crossWorkspace: boolean;
  readonly hasOpenAgent: boolean;
  readonly hasOpenWorkspace: boolean;
  readonly hasWorkspaceLayoutOpen: boolean;
}): boolean {
  const trimmedId = params.ownerAgentId?.trim() || null;
  if (!trimmedId || params.ownerNavigable === false) {
    return false;
  }
  if (params.crossWorkspace) {
    return params.hasOpenAgent || params.hasOpenWorkspace;
  }
  return params.hasOpenAgent || params.hasWorkspaceLayoutOpen;
}

export interface SwarmFileClaimOwnerNavigation {
  readonly navigable: boolean;
  readonly workspaceId: string | null;
  readonly crossWorkspace: boolean;
}

/**
 * Unified v1-directory-checked navigation resolver for Overview collaboration
 * file claim owners (R3-2-P1-2 / R4-2-P1-2). Reuses
 * `resolveSwarmAgentNavigation` and `isSwarmTaskOwnerInteractive` so claim
 * owners absent from v1 `dashboard`, on a v1 server with `dashboard: null`
 * (projection missing/degraded), or lacking navigation capabilities render as
 * static labels and never invoke `openAgent`. Only legacy servers
 * (`isLegacyServer: true` with `dashboard == null`) fall back to
 * `claimWorkspaceId`.
 */
export function resolveSwarmFileClaimOwnerNavigation(params: {
  readonly ownerAgentId: string | null | undefined;
  readonly claimWorkspaceId: string | null | undefined;
  readonly currentWorkspaceId: string;
  readonly directoryRevoked?: boolean;
  readonly dashboard?: SwarmDashboardProjectionV1 | SwarmAgentDirectory | null;
  readonly isLegacyServer?: boolean;
  readonly hasOpenAgent: boolean;
  readonly hasOpenWorkspace: boolean;
  readonly hasWorkspaceLayoutOpen: boolean;
}): SwarmFileClaimOwnerNavigation {
  const isLegacyServer = params.isLegacyServer === true;
  if (params.directoryRevoked) {
    return {
      navigable: false,
      workspaceId: null,
      crossWorkspace: false,
    };
  }
  if (!params.dashboard && !isLegacyServer) {
    return {
      navigable: false,
      workspaceId: null,
      crossWorkspace: false,
    };
  }
  const resolved = resolveSwarmAgentNavigation({
    agentId: params.ownerAgentId,
    directoryRevoked: params.directoryRevoked,
    dashboard: params.dashboard,
    fallbackOwnerNavigable: !params.dashboard && isLegacyServer ? true : null,
    fallbackWorkspaceId:
      !params.dashboard && isLegacyServer
        ? (params.claimWorkspaceId ?? null)
        : null,
  });
  const targetWorkspaceId = resolved.workspaceId;
  const crossWorkspace = Boolean(
    targetWorkspaceId &&
      params.currentWorkspaceId &&
      targetWorkspaceId !== params.currentWorkspaceId,
  );
  const interactive =
    resolved.navigable &&
    isSwarmTaskOwnerInteractive({
      ownerAgentId: params.ownerAgentId,
      ownerNavigable: resolved.navigable,
      crossWorkspace,
      hasOpenAgent: params.hasOpenAgent,
      hasOpenWorkspace: params.hasOpenWorkspace,
      hasWorkspaceLayoutOpen: params.hasWorkspaceLayoutOpen,
    });
  return {
    navigable: interactive,
    workspaceId: interactive ? targetWorkspaceId : null,
    crossWorkspace,
  };
}

export interface PendingContractScrollRequest {
  readonly contractKey: string;
  readonly version: number | null;
  readonly seq: number;
  readonly scopeKey: string | null;
  readonly scopeToken: number;
}

export function buildSwarmContractOffsetKey(
  contractKey: string,
  version: number,
): string {
  return `${contractKey.trim()}\0${version}`;
}

/**
 * Computes the outer ScrollView Y offset for a focused contract card in narrow
 * Overview layout by summing the narrow Overview container, side panels
 * container, collaboration view wrapper, and contract card Y offset inside
 * `SwarmCollaborationView` (R3-2-P2-2). Returns `null` until all required
 * layout offsets are reported and finite.
 */
export function computeDashboardContractScrollY(params: {
  readonly target: FocusedContractTarget;
  readonly contracts: readonly WorkspaceSwarmContractSummary[];
  readonly narrowOverviewOffsetY: number | null;
  readonly sideSectionOffsetY: number | null;
  readonly collaborationOffsetY: number | null;
  readonly cardOffsetsInCollaboration: ReadonlyMap<string, number>;
  readonly topPadding?: number;
}): number | null {
  const {
    target,
    contracts,
    narrowOverviewOffsetY,
    sideSectionOffsetY,
    collaborationOffsetY,
    cardOffsetsInCollaboration,
    topPadding = 16,
  } = params;
  if (
    narrowOverviewOffsetY === null ||
    sideSectionOffsetY === null ||
    collaborationOffsetY === null ||
    !Number.isFinite(narrowOverviewOffsetY) ||
    !Number.isFinite(sideSectionOffsetY) ||
    !Number.isFinite(collaborationOffsetY)
  ) {
    return null;
  }
  const matched = contracts.find((contract) =>
    matchesFocusedContract(contract, target),
  );
  if (!matched) {
    return null;
  }
  const cardOffsetY = cardOffsetsInCollaboration.get(
    buildSwarmContractOffsetKey(matched.contractKey, matched.version),
  );
  if (cardOffsetY === undefined || !Number.isFinite(cardOffsetY)) {
    return null;
  }
  return Math.max(
    0,
    narrowOverviewOffsetY +
      sideSectionOffsetY +
      collaborationOffsetY +
      cardOffsetY -
      topPadding,
  );
}

export interface SwarmTaskMessageLinkInfo {
  readonly count: number;
  readonly latestMessageId: string;
}

/**
 * Indexes recent jumpable board messages by associated task ID (`msg.taskId` and
 * `msg.toTaskId`) so Overview task cards link straight to Board filtered by that
 * task and jump to the latest message. Redacted messages have nothing to jump to.
 */
export function buildSwarmTaskMessageLinkMap(
  messages: readonly WorkspaceSwarmMessageSummary[] | null | undefined,
): ReadonlyMap<string, SwarmTaskMessageLinkInfo> {
  const map = new Map<
    string,
    { count: number; latestMessageId: string; latestCreatedAt: number }
  >();
  if (!messages || messages.length === 0) {
    return new Map();
  }
  const record = (
    taskId: string | null | undefined,
    msg: WorkspaceSwarmMessageSummary,
  ) => {
    const trimmedTaskId = taskId?.trim();
    const trimmedMsgId = msg.messageId?.trim();
    if (!trimmedTaskId || !trimmedMsgId) return;
    const prev = map.get(trimmedTaskId);
    if (!prev) {
      map.set(trimmedTaskId, {
        count: 1,
        latestMessageId: trimmedMsgId,
        latestCreatedAt: msg.createdAtMs,
      });
      return;
    }
    prev.count += 1;
    if (msg.createdAtMs >= prev.latestCreatedAt) {
      prev.latestCreatedAt = msg.createdAtMs;
      prev.latestMessageId = trimmedMsgId;
    }
  };
  for (const msg of messages) {
    if (isRedactedSwarmText(msg.body)) continue;
    const sourceTaskId = msg.taskId?.trim() || null;
    const targetTaskId = msg.toTaskId?.trim() || null;
    if (sourceTaskId) {
      record(sourceTaskId, msg);
    }
    if (targetTaskId && targetTaskId !== sourceTaskId) {
      record(targetTaskId, msg);
    }
  }
  const result = new Map<string, SwarmTaskMessageLinkInfo>();
  for (const [taskId, info] of map.entries()) {
    result.set(taskId, {
      count: info.count,
      latestMessageId: info.latestMessageId,
    });
  }
  return result;
}

export type SwarmDashboardLiveBadgeTone = "danger" | "warning" | "success";

export type SwarmDashboardLiveBadgeLabelKey =
  | "dashboard.revokedBadge"
  | "dashboard.liveStale"
  | "dashboard.liveDisconnected"
  | "dashboard.liveReconnecting"
  | "dashboard.liveSyncing"
  | "dashboard.directoryReconnectingBadge"
  | "dashboard.liveConnected";

export interface SwarmDashboardLiveBadgeState {
  readonly tone: SwarmDashboardLiveBadgeTone;
  readonly labelKey: SwarmDashboardLiveBadgeLabelKey;
}

export type SwarmDashboardSubscriptionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

/**
 * Resolves the authoritative header live-connection badge across run updates,
 * directory subscription status, and revocation state (R2-2-P2-1 / R2-2-P2-3).
 */
export function resolveSwarmDashboardLiveBadge(input: {
  /** The app's connection to the host of the dashboard. Undefined if it doesn't tell. */
  readonly hostStatus?: PluginHostSummary["status"];
  readonly directoryRevoked: boolean;
  readonly needsResync: boolean;
  readonly subscriptionState: SwarmDashboardSubscriptionStatus;
  readonly syncing: boolean;
  readonly latestEventSeq: number;
  readonly consumedSeq: number;
  readonly error: string | null;
  readonly subscribed: boolean;
  readonly isLegacyServer: boolean;
  readonly directorySubscriptionSupported?: boolean;
  readonly directorySubscriptionDegraded?: boolean;
  readonly directorySubscriptionState?: SwarmDashboardSubscriptionStatus;
}): SwarmDashboardLiveBadgeState {
  if (input.directoryRevoked) {
    return { tone: "danger", labelKey: "dashboard.revokedBadge" };
  }
  // The subscriptions stay open when the app loses the host, and look as if all were well.
  if (input.hostStatus === "offline" || input.hostStatus === "error") {
    return { tone: "danger", labelKey: "dashboard.liveDisconnected" };
  }
  if (input.hostStatus === "connecting") {
    return { tone: "warning", labelKey: "dashboard.liveReconnecting" };
  }
  if (input.needsResync) {
    return { tone: "danger", labelKey: "dashboard.liveStale" };
  }
  if (input.subscriptionState === "disconnected") {
    return { tone: "danger", labelKey: "dashboard.liveDisconnected" };
  }
  if (
    input.subscriptionState === "reconnecting" ||
    input.subscriptionState === "connecting"
  ) {
    return { tone: "warning", labelKey: "dashboard.liveReconnecting" };
  }
  if (input.syncing) {
    return { tone: "warning", labelKey: "dashboard.liveSyncing" };
  }
  if (input.latestEventSeq > input.consumedSeq || input.error !== null) {
    return { tone: "danger", labelKey: "dashboard.liveStale" };
  }
  if (input.subscribed) {
    const directorySubActiveRequired =
      !input.isLegacyServer &&
      input.directorySubscriptionSupported !== false &&
      input.directorySubscriptionDegraded !== true &&
      input.directorySubscriptionState !== undefined;
    if (
      directorySubActiveRequired &&
      input.directorySubscriptionState !== "connected"
    ) {
      return {
        tone: "warning",
        labelKey: "dashboard.directoryReconnectingBadge",
      };
    }
    return { tone: "success", labelKey: "dashboard.liveConnected" };
  }
  return { tone: "danger", labelKey: "dashboard.liveDisconnected" };
}

export type SwarmDashboardRenderBranch = "loading" | "error" | "shell";

/**
 * Determines the top-level render branch after Root resolution succeeds.
 * `directoryRevoked` strictly takes precedence over loading/error early returns
 * so the 4-tab shell and revoked banner stay visible even when clicking Refresh
 * returns `ok: false` (R2-2-P2-3).
 */
export function resolveSwarmDashboardRenderBranch(input: {
  readonly directoryRevoked: boolean;
  readonly loading: boolean;
  readonly hasError: boolean;
  readonly hasBoard: boolean;
  readonly emptyRun: boolean;
}): SwarmDashboardRenderBranch {
  if (input.directoryRevoked) {
    return "shell";
  }
  if (input.loading && !input.hasBoard && !input.emptyRun) {
    return "loading";
  }
  if (input.hasError && !input.hasBoard && !input.emptyRun) {
    return "error";
  }
  return "shell";
}

export interface SwarmDashboardDegradationNotices {
  readonly showProjectionDegradedNotice: boolean;
  readonly showDirectorySubscriptionDegradedNotice: boolean;
  readonly showDirectoryIncompleteNotice: boolean;
  readonly showProjectionTruncatedNotice: boolean;
}

/**
 * Determines which degradation/compatibility banners to render in the dashboard
 * shell across legacy servers, projection degradation, and directory
 * subscription degradation (R2-2-P2-1).
 */
export function resolveSwarmDashboardDegradationNotices(input: {
  readonly directoryRevoked: boolean;
  readonly isLegacyServer: boolean;
  readonly projectionDegraded: boolean;
  readonly directorySubscriptionDegraded: boolean;
  readonly hasDashboard: boolean;
  readonly directoryComplete: boolean;
  readonly truncated: boolean;
}): SwarmDashboardDegradationNotices {
  if (input.directoryRevoked) {
    return {
      showProjectionDegradedNotice: false,
      showDirectorySubscriptionDegradedNotice: false,
      showDirectoryIncompleteNotice: false,
      showProjectionTruncatedNotice: false,
    };
  }
  const projectionLimited = input.isLegacyServer || input.projectionDegraded;
  return {
    showProjectionDegradedNotice: projectionLimited,
    showDirectorySubscriptionDegradedNotice:
      !input.isLegacyServer && input.directorySubscriptionDegraded,
    showDirectoryIncompleteNotice:
      !projectionLimited && input.hasDashboard && !input.directoryComplete,
    showProjectionTruncatedNotice:
      !projectionLimited && input.hasDashboard && input.truncated,
  };
}

export interface SwarmScopeCapture<TController> {
  readonly controller: TController | null;
  readonly scopeKey: string | null;
  readonly token: number;
}

export interface SwarmDashboardScopeGuard<TController> {
  syncRender(scopeKey: string | null, controller: TController | null): boolean;
  capture(): SwarmScopeCapture<TController>;
  isCurrent(captured: SwarmScopeCapture<TController>): boolean;
  invalidate(): void;
  getToken(): number;
  getAuthoritativeScopeKey(): string | null;
  getActiveController(): TController | null;
}

/**
 * Synchronous render-phase scope & controller guard for async Brief receipts
 * and task scroll retry timers, eliminating the race window before React's
 * passive `useEffect` runs (R2-2-P2-4).
 */
export function createSwarmDashboardScopeGuard<
  TController,
>(): SwarmDashboardScopeGuard<TController> {
  let authoritativeScopeKey: string | null = null;
  let activeController: TController | null = null;
  let token = 0;

  return {
    syncRender(scopeKey, controller) {
      const changed =
        (authoritativeScopeKey !== null && scopeKey !== authoritativeScopeKey) ||
        (activeController !== null && controller !== activeController);
      authoritativeScopeKey = scopeKey;
      activeController = controller;
      if (changed) {
        token += 1;
      }
      return changed;
    },
    capture() {
      return {
        controller: activeController,
        scopeKey: authoritativeScopeKey,
        token,
      };
    },
    isCurrent(captured) {
      return (
        captured.controller === activeController &&
        captured.scopeKey === authoritativeScopeKey &&
        captured.token === token
      );
    },
    invalidate() {
      token += 1;
    },
    getToken() {
      return token;
    },
    getAuthoritativeScopeKey() {
      return authoritativeScopeKey;
    },
    getActiveController() {
      return activeController;
    },
  };
}

export interface SwarmDashboardPresenceTracker {
  /**
   * Synchronously tracks scope transitions. When `scopeKey` changes, clears
   * the cached measured rect, advances measurement generation, and unregisters
   * the old rect from `registry` so scope A's rect is NEVER registered under B
   * before B completes a fresh `measureInWindow` (R2-2-P2-5).
   */
  syncScope(params: {
    readonly scopeKey: string;
    readonly registry?: SwarmDashboardPresenceRegistry | null;
    readonly instanceId: string;
  }): boolean;
  /** Starts a new measurement generation and returns a scoped commit function. */
  beginMeasure(params: {
    readonly workspaceId: string;
    readonly tabId: string | null;
    readonly rootCommanderId: string;
    readonly registry?: SwarmDashboardPresenceRegistry | null;
    readonly instanceId: string;
  }): {
    readonly seq: number;
    readonly scopeKey: string;
    readonly commit: (rect: SwarmDashboardWindowRect | null) => boolean;
  };
  getLastMeasuredRect(): SwarmDashboardWindowRect | null;
  getMeasureSeq(): number;
  getScopeKey(): string | null;
  dispose(
    registry?: SwarmDashboardPresenceRegistry | null,
    instanceId?: string,
  ): void;
}

export function createSwarmDashboardPresenceTracker(): SwarmDashboardPresenceTracker {
  let currentScopeKey: string | null = null;
  let lastMeasuredRect: SwarmDashboardWindowRect | null = null;
  let measureSeq = 0;
  let disposed = false;

  return {
    syncScope({ scopeKey, registry, instanceId }) {
      const changed = currentScopeKey !== null && currentScopeKey !== scopeKey;
      currentScopeKey = scopeKey;
      if (changed) {
        lastMeasuredRect = null;
        measureSeq += 1;
        if (instanceId) {
          registry?.remove(instanceId);
        }
      }
      return changed;
    },
    beginMeasure({ workspaceId, tabId, rootCommanderId, registry, instanceId }) {
      measureSeq += 1;
      const capturedSeq = measureSeq;
      const capturedScopeKey = currentScopeKey ?? "";
      return {
        seq: capturedSeq,
        scopeKey: capturedScopeKey,
        commit(rect) {
          if (
            disposed ||
            capturedSeq !== measureSeq ||
            capturedScopeKey !== currentScopeKey
          ) {
            return false;
          }
          lastMeasuredRect = rect;
          if (!registry || !rootCommanderId.trim() || !instanceId) {
            return true;
          }
          registry.upsert(instanceId, {
            workspaceId,
            tabId,
            rootCommanderId,
            rect,
          });
          return true;
        },
      };
    },
    getLastMeasuredRect() {
      return lastMeasuredRect;
    },
    getMeasureSeq() {
      return measureSeq;
    },
    getScopeKey() {
      return currentScopeKey;
    },
    dispose(registry, instanceId) {
      disposed = true;
      measureSeq += 1;
      lastMeasuredRect = null;
      if (instanceId) {
        registry?.remove(instanceId);
      }
    },
  };
}

export const SWARM_DASHBOARD_WIDE_MIN_WIDTH = 960;
export const SWARM_DASHBOARD_MEDIUM_MIN_WIDTH = 560;

export function classifySwarmDashboardLayout(
  width: number,
  compact?: boolean,
): SwarmDashboardLayoutMode {
  if (
    compact === true ||
    !Number.isFinite(width) ||
    width < SWARM_DASHBOARD_MEDIUM_MIN_WIDTH
  ) {
    return "narrow";
  }
  if (width >= SWARM_DASHBOARD_WIDE_MIN_WIDTH) {
    return "wide";
  }
  return "medium";
}

export interface SwarmDashboardGroupedTasks {
  readonly active: readonly WorkspaceSwarmTaskSummary[];
  readonly pending: readonly WorkspaceSwarmTaskSummary[];
  readonly blocked: readonly WorkspaceSwarmTaskSummary[];
  readonly done: readonly WorkspaceSwarmTaskSummary[];
  readonly counts: {
    readonly all: number;
    readonly active: number;
    readonly pending: number;
    readonly blocked: number;
    readonly done: number;
  };
}

export function groupDashboardTasks(
  tasks: readonly WorkspaceSwarmTaskSummary[],
): SwarmDashboardGroupedTasks {
  const active: WorkspaceSwarmTaskSummary[] = [];
  const pending: WorkspaceSwarmTaskSummary[] = [];
  const blocked: WorkspaceSwarmTaskSummary[] = [];
  const done: WorkspaceSwarmTaskSummary[] = [];

  for (const task of tasks) {
    const group = classifySwarmTaskGroup(task.status);
    if (group === "active") active.push(task);
    else if (group === "pending") pending.push(task);
    else if (group === "blocked") blocked.push(task);
    else done.push(task);
  }

  return {
    active,
    pending,
    blocked,
    done,
    counts: {
      all: tasks.length,
      active: active.length,
      pending: pending.length,
      blocked: blocked.length,
      done: done.length,
    },
  };
}

export interface FocusedContractTarget {
  readonly contractKey: string;
  readonly version: number | null;
}

/**
 * Matches a contract card against a focused contract target.
 * When `focused.version` is specified, only the exact `(contractKey, version)`
 * pair matches so older/newer versions of the same key do not co-highlight.
 */
export function matchesFocusedContract(
  contract: Pick<WorkspaceSwarmContractSummary, "contractKey" | "version">,
  focused: FocusedContractTarget | null | undefined,
): boolean {
  const key = focused?.contractKey?.trim();
  if (!key) return false;
  if (contract.contractKey !== key) return false;
  if (focused?.version !== null && focused?.version !== undefined) {
    return contract.version === focused.version;
  }
  return true;
}

export interface DashboardScrollHierarchyOffsets {
  readonly layoutMode: SwarmDashboardLayoutMode;
  readonly wideSplitY: number;
  readonly wideMainY: number;
  readonly taskBoardY: number;
  readonly columnsGridY: number;
  readonly columnYByGroup: ReadonlyMap<SwarmTaskGroupKey, number>;
  readonly taskListYByGroup: ReadonlyMap<SwarmTaskGroupKey, number>;
  readonly taskOffsetById: ReadonlyMap<
    string,
    { readonly group: SwarmTaskGroupKey; readonly y: number }
  >;
}

/**
 * Computes the cumulative Y offset of a task card relative to the dashboard's
 * outer ScrollView content container by summing every ancestor layout offset.
 */
export function computeDashboardTaskScrollY(
  taskId: string,
  offsets: DashboardScrollHierarchyOffsets,
): number | null {
  const entry = offsets.taskOffsetById.get(taskId);
  if (!entry || !Number.isFinite(entry.y)) {
    return null;
  }
  const colY = offsets.columnYByGroup.get(entry.group);
  const listY = offsets.taskListYByGroup.get(entry.group);
  if (
    typeof colY !== "number" ||
    !Number.isFinite(colY) ||
    typeof listY !== "number" ||
    !Number.isFinite(listY)
  ) {
    return null;
  }
  const wideOffset =
    offsets.layoutMode === "wide" ? offsets.wideSplitY + offsets.wideMainY : 0;
  return (
    wideOffset +
    offsets.taskBoardY +
    offsets.columnsGridY +
    colY +
    listY +
    entry.y
  );
}

/**
 * Prunes cached scroll offsets ONLY for task groups that are no longer mounted
 * after a filter or collapse change, preserving valid coordinates for still-visible
 * columns and task cards that will not re-fire `onLayout`.
 */
export function pruneDashboardScrollOffsetsForFilter(
  refs: {
    readonly columnYByGroup: Map<SwarmTaskGroupKey, number>;
    readonly taskListYByGroup: Map<SwarmTaskGroupKey, number>;
    readonly taskOffsetById: Map<
      string,
      { readonly group: SwarmTaskGroupKey; readonly y: number }
    >;
  },
  taskFilter: SwarmDashboardTaskFilter,
  doneExpanded: boolean,
): void {
  const isGroupMounted = (group: SwarmTaskGroupKey): boolean => {
    if (taskFilter !== "all" && taskFilter !== group) {
      return false;
    }
    return true;
  };
  const isTaskListMounted = (group: SwarmTaskGroupKey): boolean => {
    if (!isGroupMounted(group)) return false;
    if (group === "done" && taskFilter !== "done" && !doneExpanded) {
      return false;
    }
    return true;
  };

  for (const group of [...refs.columnYByGroup.keys()]) {
    if (!isGroupMounted(group)) {
      refs.columnYByGroup.delete(group);
    }
  }
  for (const group of [...refs.taskListYByGroup.keys()]) {
    if (!isTaskListMounted(group)) {
      refs.taskListYByGroup.delete(group);
    }
  }
  for (const [taskId, entry] of [...refs.taskOffsetById.entries()]) {
    if (!isTaskListMounted(entry.group)) {
      refs.taskOffsetById.delete(taskId);
    }
  }
}

/**
 * Computes the panel-relative scroll offset for a Swarm panel task card ONLY
 * once both the tasks list container offset and the task card offset have been
 * measured, preventing premature 0-offset scrolls when child `onLayout` fires
 * before its parent container.
 */
export function resolvePanelTaskScrollOffset(
  tasksListOffsetY: number | null,
  taskCardOffsetY: number | undefined,
): number | null {
  if (
    tasksListOffsetY === null ||
    !Number.isFinite(tasksListOffsetY) ||
    typeof taskCardOffsetY !== "number" ||
    !Number.isFinite(taskCardOffsetY)
  ) {
    return null;
  }
  return tasksListOffsetY + taskCardOffsetY;
}

/**
 * Applies a contract jump to dashboard tab state unconditionally across both
 * `activeTab` (`"overview"`) and `sideRailTab` (`"collaboration"`) so responsive
 * measurement changes (`>=960` to `<960`) never strand the highlighted contract
 * on an inactive tab.
 */
export function applyContractJumpToTabState<
  T extends {
    readonly activeTab: SwarmDashboardTab;
    readonly sideRailTab: SwarmDashboardSideRailTab;
  },
>(state: T): T {
  return {
    ...state,
    activeTab: "overview",
    sideRailTab: "collaboration",
  };
}

export function isSwarmBriefPendingConfirmation(
  brief: SwarmBriefSummary | null | undefined,
): boolean {
  return Boolean(brief && brief.status === "pending");
}

let briefOpCounter = 0;

/**
 * Strict constant character length of every generated Brief `operationId`:
 * `brief-` (6) + tag (3) + `-` (1) + runHash (16) + `-v` (2) + verHex (8)
 * + `-` (1) + tsHex (12) + `-` (1) + seqHex (8) = 58 chars.
 */
export const SWARM_BRIEF_OPERATION_ID_LENGTH = 58;

function hashRunIdShort(runId: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < runId.length; i += 1) {
    const ch = runId.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")
  );
}

/**
 * Produces a strictly fixed-length (58-char) `operationId` independent of
 * `runId.length`, `briefVersion` digit width, timestamp width, or counter width,
 * guaranteeing schema compliance even for 240-char `runId` values.
 */
export function createSwarmBriefOperationId(
  runId: string,
  briefVersion: number,
  decision: "confirm" | "cancel",
  nowMs = Date.now(),
): string {
  briefOpCounter = (briefOpCounter + 1) >>> 0;
  const runHash = hashRunIdShort(runId);
  const safeVer = (Math.max(0, Math.trunc(briefVersion)) >>> 0)
    .toString(16)
    .padStart(8, "0");
  const safeNow = Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0;
  const tsHex = (safeNow % 0x1_0000_0000_0000).toString(16).padStart(12, "0");
  const seqHex = briefOpCounter.toString(16).padStart(8, "0");
  const tag = decision === "confirm" ? "cfm" : "cxl";
  return `brief-${tag}-${runHash}-v${safeVer}-${tsHex}-${seqHex}`;
}

export function buildSwarmBriefDecisionInput(params: {
  readonly workspaceId: string;
  readonly rootCommanderId: string;
  readonly board: WorkspaceSwarmBoardSummary;
  readonly decision: "confirm" | "cancel";
  readonly operationId?: string;
}): SwarmBriefDecisionInput | null {
  const brief = params.board.brief;
  if (!brief) {
    return null;
  }
  const operationId =
    params.operationId?.trim() ||
    createSwarmBriefOperationId(
      params.board.runId,
      brief.version,
      params.decision,
    );
  return {
    workspaceId: params.workspaceId,
    rootCommanderId: params.rootCommanderId,
    runId: params.board.runId,
    generation: params.board.generation,
    expectedVersion: params.board.revision,
    briefVersion: brief.version,
    operationId,
    decision: params.decision,
  };
}

/**
 * Creates the ID of one worker pool write. Retrying with the same ID never
 * applies the write twice, so keep it until the write has a receipt. The random
 * part keeps two devices that write in the same millisecond apart.
 */
export function createSwarmPoolOperationId(): string {
  const time = Date.now().toString(16).padStart(12, "0");
  const random = Math.floor(Math.random() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, "0");
  return `pool-${time}-${random}`;
}

const SWARM_POOL_FIELDS: readonly (keyof SwarmPoolProjection)[] = [
  "poolProjectionVersion",
  "poolVersion",
  "desiredByRole",
  "workerSummaries",
  "queueSummary",
  "coParticipationEdges",
];

/**
 * Reads the pool projection from a board or dashboard. Returns null unless every
 * required field is there, as for a run without a pool or a server before v0.22.
 */
export function readSwarmPoolProjection(
  source: Partial<SwarmPoolProjection> | null | undefined,
): SwarmPoolProjection | null {
  if (!source) return null;
  const {
    poolProjectionVersion,
    poolVersion,
    desiredByRole,
    workerSummaries,
    queueSummary,
    coParticipationEdges,
  } = source;
  if (
    poolProjectionVersion === undefined ||
    poolVersion === undefined ||
    !desiredByRole ||
    !workerSummaries ||
    !queueSummary
  ) {
    return null;
  }
  return {
    poolProjectionVersion,
    poolVersion,
    desiredByRole,
    workerSummaries,
    queueSummary,
    ...(coParticipationEdges && { coParticipationEdges }),
  };
}

/**
 * Merges newer pool fields of the same run into the board.
 *
 * - A complete projection replaces the old one, including edges it leaves out.
 * - A partial one changes only the fields it carries.
 * - One with an older `poolVersion` is ignored. An equal version still applies,
 *   because a worker can change state without a new pool version.
 *
 * Returns `board` itself when there is nothing to merge, so a board from a
 * server without the pool keeps exactly its v0.21 fields.
 */
export function mergeSwarmPoolIntoBoard(
  board: WorkspaceSwarmBoardSummary,
  incoming: Partial<SwarmPoolProjection> | null | undefined,
): WorkspaceSwarmBoardSummary {
  if (
    !incoming ||
    SWARM_POOL_FIELDS.every((field) => incoming[field] === undefined)
  ) {
    return board;
  }
  if (
    incoming.poolVersion !== undefined &&
    board.poolVersion !== undefined &&
    incoming.poolVersion < board.poolVersion
  ) {
    return board;
  }
  const isComplete = readSwarmPoolProjection(incoming) !== null;
  return {
    ...board,
    poolProjectionVersion:
      incoming.poolProjectionVersion ?? board.poolProjectionVersion,
    poolVersion: incoming.poolVersion ?? board.poolVersion,
    desiredByRole: incoming.desiredByRole ?? board.desiredByRole,
    workerSummaries: incoming.workerSummaries ?? board.workerSummaries,
    queueSummary: incoming.queueSummary ?? board.queueSummary,
    coParticipationEdges:
      incoming.coParticipationEdges ??
      (isComplete ? undefined : board.coParticipationEdges),
  };
}

/** Why a worker has stopped: its turn failed, the user canceled it, or its session is gone. */
export type SwarmWorkerStopReason = "turn_failed" | "user_canceled" | "closed";

/** A pause that has its own wording. Any other code reads as `unknown`. */
export type SwarmWorkerPauseReason =
  | SwarmWorkerStopReason
  | "circuit_breaker"
  | "awaiting_authorization"
  | "settings_changed"
  | "unknown";

/** Turns the server's pause code into one the UI has words for. Null without a pause. */
export function resolveSwarmWorkerPauseReason({
  pauseReason,
}: Pick<SwarmPoolWorkerSummary, "pauseReason">): SwarmWorkerPauseReason | null {
  switch (pauseReason) {
    case undefined:
    case "":
      return null;
    case "turn_failed":
    case "user_canceled":
    case "closed":
    case "circuit_breaker":
      return pauseReason;
    case "MODE_CEILING_UNVERIFIED":
      return "awaiting_authorization";
    case "SETTINGS_CHANGED":
      return "settings_changed";
    default:
      return "unknown";
  }
}

/**
 * The one definition of a stopped worker, for every count, row, and notice. The
 * server keeps such a worker in its old state, often `working`. Null while the
 * worker runs, waits for an automatic retry, or is leaving the pool.
 */
export function resolveSwarmWorkerStopReason(
  worker: Pick<SwarmPoolWorkerSummary, "state" | "pauseReason">,
): SwarmWorkerStopReason | null {
  if (worker.state === "retiring" || worker.state === "retired") return null;
  const reason = resolveSwarmWorkerPauseReason(worker);
  return reason === "turn_failed" ||
    reason === "user_canceled" ||
    reason === "closed"
    ? reason
    : null;
}

/** Headline numbers of a run with a worker pool. */
export interface SwarmPoolMetrics {
  readonly totalTasks: number;
  readonly doneTasks: number;
  readonly blockedTasks: number;
  /**
   * Every task nobody has claimed, including those that cannot be claimed yet.
   * `queueSummary` splits them by reason.
   */
  readonly pendingTasks: number;
  /** Target headcount over all roles. */
  readonly desiredWorkers: number;
  /** Workers that hold a task and have not stopped: `assigned` or `working`. */
  readonly workingWorkers: number;
  readonly idleWorkers: number;
  /** Workers that have stopped, whatever state the server still reports for them. */
  readonly stoppedWorkers: number;
  /** Proposals waiting for a decision. They also count as pending tasks. */
  readonly pendingProposals: number;
}

/**
 * Returns null without a pool, so the view can keep its v0.21 header. Workers in
 * other states, such as starting, blocked or retiring, count as neither working
 * nor idle.
 */
export function buildSwarmPoolMetrics(
  board: Pick<WorkspaceSwarmBoardSummary, "counts"> | null | undefined,
  pool: SwarmPoolProjection | null | undefined,
): SwarmPoolMetrics | null {
  if (!pool) return null;
  let workingWorkers = 0;
  let idleWorkers = 0;
  let stoppedWorkers = 0;
  for (const worker of pool.workerSummaries) {
    const { state } = worker;
    if (resolveSwarmWorkerStopReason(worker)) stoppedWorkers += 1;
    else if (state === "assigned" || state === "working") workingWorkers += 1;
    else if (state === "idle") idleWorkers += 1;
  }
  const counts = board?.counts;
  return {
    totalTasks: counts?.total ?? 0,
    doneTasks: counts?.done ?? 0,
    blockedTasks: counts?.blocked ?? 0,
    pendingTasks: counts?.pending ?? 0,
    desiredWorkers: Object.values(pool.desiredByRole).reduce(
      (sum, count) => sum + count,
      0,
    ),
    workingWorkers,
    idleWorkers,
    stoppedWorkers,
    pendingProposals: pool.queueSummary.pendingProposals,
  };
}

interface SwarmPoolDetailTarget {
  readonly taskId: string;
  readonly includeLateProposals: boolean;
}

/**
 * Loading state of the open collaboration detail: who took part in one task and
 * what each of them submitted. Only one detail is open at a time, so compare
 * `taskId` before showing it. `detail` keeps the last loaded content during a
 * reload and after a failed one.
 */
export type SwarmPoolDetailState =
  | { readonly status: "idle" }
  | (SwarmPoolDetailTarget & {
      readonly status: "loading";
      readonly detail: SwarmPoolDetailOutput | null;
    })
  | (SwarmPoolDetailTarget & {
      readonly status: "ready";
      readonly detail: SwarmPoolDetailOutput;
    })
  | (SwarmPoolDetailTarget & {
      readonly status: "error";
      readonly detail: SwarmPoolDetailOutput | null;
      /** Why the server refused, or null when the request itself failed. */
      readonly code: string | null;
      /** What went wrong with the request, or null when the server refused. */
      readonly error: string | null;
    });

export const IDLE_SWARM_POOL_DETAIL: SwarmPoolDetailState = { status: "idle" };

export type SwarmUpdateDecision = "ignore" | "incremental" | "full_refresh";

function hasSameCursorBoardDrift(
  currentBoard: WorkspaceSwarmBoardSummary,
  event: SwarmUpdatesEvent,
  localEvictedThroughSeq?: number,
): boolean {
  const effectiveEvicted = Math.max(
    currentBoard.evictedThroughSeq ?? 0,
    localEvictedThroughSeq ?? 0,
  );
  return (
    event.status !== currentBoard.status ||
    event.warningCount !== (currentBoard.watchdog?.warningCount ?? 0) ||
    event.errorCount !== (currentBoard.watchdog?.errorCount ?? 0) ||
    event.totalReserved !==
      (currentBoard.authoritativeCapacity?.totalReserved ?? 0) ||
    event.totalAvailableSlots !==
      (currentBoard.authoritativeCapacity?.totalAvailableSlots ?? 0) ||
    (typeof event.evictedThroughSeq === "number" &&
      event.evictedThroughSeq > effectiveEvicted) ||
    (event.changedSections !== undefined && event.changedSections.length > 0) ||
    (event.changedTaskIds !== undefined && event.changedTaskIds.length > 0)
  );
}

/**
 * Defense-in-depth for cross-generation transitions: when the locally held board
 * is already in terminal `completed` state and an update announces a DIFFERENT
 * `runId` that is actively running (`active` or `draining`), never discard it as
 * an older generation even if a legacy server restarted generations at 1 after
 * 24h snapshot cleanup.
 */
export function isNewActiveRunAfterCompletedBoard(
  currentBoard: WorkspaceSwarmBoardSummary | null,
  event: Pick<SwarmUpdatesEvent, "runId" | "status">,
): boolean {
  return (
    currentBoard !== null &&
    currentBoard.status === "completed" &&
    event.runId !== null &&
    event.runId !== currentBoard.runId &&
    (event.status === "active" || event.status === "draining")
  );
}

/**
 * Classifies an incoming `team.swarm_updates` event (including `reason: "sync"`
 * handshakes emitted on subscribe and Paseo 0.22.4 transparent reconnect) against
 * the currently held board and consumed cursor.
 */
export function classifySwarmUpdateEvent(
  currentBoard: WorkspaceSwarmBoardSummary | null,
  event: SwarmUpdatesEvent,
  localCursor?: {
    readonly consumedSeq?: number;
    readonly evictedThroughSeq?: number;
  },
): SwarmUpdateDecision {
  // Wave 6A contract: workspace with no active Root emits `rootCommanderId: null`
  // on initial `reason: "sync"` handshake. Ignore it first so it never triggers a
  // bogus resync or pollutes an already-bound Root board/cursor.
  if (event.rootCommanderId === null) {
    return "ignore";
  }
  if (!currentBoard) {
    if (event.reason === "sync" && event.runId === null) {
      return "ignore";
    }
    return "full_refresh";
  }
  if (
    event.runId !== null &&
    event.generation < currentBoard.generation &&
    !isNewActiveRunAfterCompletedBoard(currentBoard, event)
  ) {
    return "ignore";
  }
  if (event.requiresFullRefresh === true) {
    return "full_refresh";
  }
  if (
    event.runId === null ||
    event.runId !== currentBoard.runId ||
    event.generation !== currentBoard.generation
  ) {
    return "full_refresh";
  }

  const currentSeq = localCursor?.consumedSeq ?? (currentBoard.eventSeq ?? 0);
  if (
    typeof event.evictedThroughSeq === "number" &&
    event.evictedThroughSeq > currentSeq
  ) {
    return "full_refresh";
  }

  if (event.revision < currentBoard.revision) {
    return "ignore";
  }

  const incomingSeq = event.eventSeq;
  if (event.revision === currentBoard.revision) {
    if (typeof incomingSeq === "number") {
      if (incomingSeq > currentSeq) {
        return "incremental";
      }
      if (incomingSeq < currentSeq) {
        return "ignore";
      }
      // Same revision AND same eventSeq: still sync if capacity/watchdog/status/eviction drifted
      return hasSameCursorBoardDrift(
        currentBoard,
        event,
        localCursor?.evictedThroughSeq,
      )
        ? "incremental"
        : "ignore";
    }
    if (event.reason === "peer_wake") {
      return "incremental";
    }
    return hasSameCursorBoardDrift(
      currentBoard,
      event,
      localCursor?.evictedThroughSeq,
    )
      ? "incremental"
      : "ignore";
  }

  // Strictly newer revision
  return "incremental";
}

function getMaxEventSeq(events: readonly { readonly seq: number }[]): number {
  let max = 0;
  for (const ev of events) {
    if (ev.seq > max) max = ev.seq;
  }
  return max;
}

/**
 * Merges a `getSwarmChangesRpc` delta response into the existing board summary
 * without requiring a full `team.workspace_state` fetch.
 *
 * When `delta.hasMore` is `true`, advances `board.eventSeq` only to the consumed
 * page cursor (`delta.nextAfterSeq` / last event in page) rather than jumping
 * to the journal head `delta.eventSeq`.
 *
 * Pool fields follow `mergeSwarmPoolIntoBoard`.
 */
export function applySwarmChangesToBoard(
  currentBoard: WorkspaceSwarmBoardSummary | null,
  delta: SwarmChangesOutput,
): WorkspaceSwarmBoardSummary | null {
  if (!currentBoard || !delta.ok) {
    return currentBoard;
  }
  if (
    delta.runId !== currentBoard.runId ||
    delta.generation !== currentBoard.generation
  ) {
    return currentBoard;
  }

  const currentSeq = currentBoard.eventSeq ?? 0;
  const pageMaxSeq = getMaxEventSeq(delta.events);
  const incomingMaxSeq = Math.max(delta.eventSeq, pageMaxSeq);
  if (delta.revision < currentBoard.revision) {
    return currentBoard;
  }
  if (delta.revision === currentBoard.revision && incomingMaxSeq < currentSeq) {
    return currentBoard;
  }

  let nextTasks = currentBoard.tasks;
  if (delta.tasks.length > 0) {
    const taskMap = new Map<string, WorkspaceSwarmTaskSummary>();
    const order: string[] = [];
    for (const existing of currentBoard.tasks) {
      taskMap.set(existing.taskId, existing);
      order.push(existing.taskId);
    }
    for (const updated of delta.tasks) {
      if (!taskMap.has(updated.taskId)) {
        order.push(updated.taskId);
      }
      taskMap.set(updated.taskId, updated);
    }
    nextTasks = order
      .map((id) => taskMap.get(id))
      .filter((t): t is WorkspaceSwarmTaskSummary => t !== undefined);
  }

  const nextStatus = deriveRunStatusFromDelta(currentBoard.status, delta);
  const appliedSeq = delta.hasMore
    ? Math.max(currentSeq, delta.nextAfterSeq, pageMaxSeq)
    : Math.max(currentSeq, delta.nextAfterSeq, delta.eventSeq, pageMaxSeq);
  const nextEvictedThrough = Math.max(
    currentBoard.evictedThroughSeq ?? 0,
    delta.evictedThroughSeq ?? 0,
  );

  const currentTitles = (
    currentBoard as WorkspaceSwarmBoardSummary & WithOptionalAgentTitles
  ).agentTitles;
  const deltaWithTitles = delta as SwarmChangesOutput &
    WithOptionalAgentTitles & {
      readonly removedAgentTitleIds?: readonly string[];
    };
  const deltaTitles = deltaWithTitles.agentTitles;
  const deltaRemovedTitleIds = deltaWithTitles.removedAgentTitleIds;
  let mergedAgentTitles: readonly SwarmAgentTitleEntry[] | undefined =
    currentTitles;
  if (
    (deltaTitles && deltaTitles.length > 0) ||
    (deltaRemovedTitleIds && deltaRemovedTitleIds.length > 0)
  ) {
    // Incremental swarm_changes deltas never replace the whole title map (which
    // would wipe titles for previously loaded older history pages); they merge
    // incoming titles and remove explicitly deleted IDs only.
    const baseMap = mergeSwarmAgentTitles(
      new Map<string, string>(),
      currentTitles,
    );
    const reconciledMap = reconcileSwarmAgentTitles({
      existing: baseMap,
      incoming: deltaTitles,
      removedIds: deltaRemovedTitleIds,
      authoritative: false,
      resetAll: false,
    });
    mergedAgentTitles = [...reconciledMap.entries()].map(
      ([agentId, title]) => ({
        agentId,
        title,
      }),
    );
  }

  const nextBoard = {
    ...currentBoard,
    status: nextStatus,
    revision: Math.max(currentBoard.revision, delta.revision),
    eventSeq: appliedSeq,
    evictedThroughSeq: nextEvictedThrough,
    tasks: nextTasks,
    counts: delta.counts ?? currentBoard.counts,
    authoritativeCapacity:
      delta.authoritativeCapacity !== undefined
        ? delta.authoritativeCapacity
        : currentBoard.authoritativeCapacity,
    watchdog:
      delta.watchdog !== undefined ? delta.watchdog : currentBoard.watchdog,
    recentMessages:
      delta.recentMessages !== undefined
        ? delta.recentMessages
        : currentBoard.recentMessages,
    brief: delta.brief !== undefined ? delta.brief : currentBoard.brief,
    contracts:
      delta.contracts !== undefined ? delta.contracts : currentBoard.contracts,
    fileClaims:
      delta.fileClaims !== undefined
        ? delta.fileClaims
        : currentBoard.fileClaims,
    ...(mergedAgentTitles !== undefined
      ? { agentTitles: mergedAgentTitles }
      : {}),
  } as WorkspaceSwarmBoardSummary;
  return mergeSwarmPoolIntoBoard(nextBoard, delta);
}

/** Events that also change the session rows, which only the whole workspace state has. */
const SESSION_ROW_EVENT_KINDS: ReadonlySet<SwarmEventKind> = new Set([
  "brief",
  "reserved",
  "bound",
  "reassigned",
  "review_rejected",
  "binding_reverted",
  "reservation_released",
  "run_status_changed",
]);
const MAX_BOARD_CHANGE_PAGES = 3;

export interface SwarmBoardChanges {
  readonly board: WorkspaceSwarmBoardSummary;
  /** Whether a member was sent a message, which can now wait for that member. */
  readonly hasWakes: boolean;
}

/**
 * Brings the board of a workspace state up to date with `team.swarm_changes`. Returns null
 * when it takes the whole state to tell what changed, and also when a request fails.
 */
export async function readSwarmBoardChanges(
  board: WorkspaceSwarmBoardSummary,
  scope: Pick<
    SwarmChangesInput,
    | "workspaceId"
    | "rootCommanderId"
    | "poolProjectionVersion"
    | "includeReviewRulings"
  >,
  fetchChanges: (input: SwarmChangesInput) => Promise<SwarmChangesOutput>,
): Promise<SwarmBoardChanges | null> {
  const { runId, generation } = board;
  let next = board;
  let hasWakes = false;
  for (let page = 0; page < MAX_BOARD_CHANGE_PAGES; page += 1) {
    const changes = await fetchChanges({
      ...scope,
      runId,
      generation,
      afterSeq: next.eventSeq ?? 0,
      limit: MAX_SWARM_EVENT_PAGE,
    }).catch(() => null);
    if (
      !changes?.ok ||
      changes.needsResync ||
      changes.runId !== runId ||
      changes.generation !== generation ||
      (changes.recentMessages === undefined && changes.events.some(({ kind }) => kind === "finding_ruled")) ||
      changes.events.some(({ kind }) => SESSION_ROW_EVENT_KINDS.has(kind))
    ) {
      return null;
    }
    if (changes.events.some(({ kind }) => kind === "peer_wake")) {
      // Without a worker pool, the rows also show who is about to wake up.
      if (!changes.workerSummaries) return null;
      hasWakes = true;
    }
    next = applySwarmChangesToBoard(next, changes) ?? next;
    if (!changes.hasMore) return { board: next, hasWakes };
  }
  return null;
}

function deriveRunStatusFromDelta(
  currentStatus: WorkspaceSwarmBoardSummary["status"],
  delta: SwarmChangesOutput,
): WorkspaceSwarmBoardSummary["status"] {
  for (let i = delta.events.length - 1; i >= 0; i -= 1) {
    const ev = delta.events[i];
    if (ev?.kind === "run_status_changed" && ev.runStatus) {
      return ev.runStatus;
    }
  }
  return currentStatus;
}

export const PEER_WAKE_REASON_LABEL_KEYS: Readonly<
  Record<
    SwarmWakeReason,
    | "events.wakeReason.mention"
    | "events.wakeReason.contract"
    | "events.wakeReason.dependency"
    | "events.wakeReason.completion"
    | "events.wakeReason.blocker"
    | "events.wakeReason.stall"
  >
> = {
  mention: "events.wakeReason.mention",
  contract: "events.wakeReason.contract",
  dependency: "events.wakeReason.dependency",
  completion: "events.wakeReason.completion",
  blocker: "events.wakeReason.blocker",
  stall: "events.wakeReason.stall",
};

export const PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS: Readonly<
  Record<
    SwarmDeliveryStatus,
    | "events.deliveryStatus.queued"
    | "events.deliveryStatus.deferred"
    | "events.deliveryStatus.failed"
    | "events.deliveryStatus.suppressed"
  >
> = {
  queued: "events.deliveryStatus.queued",
  deferred: "events.deliveryStatus.deferred",
  failed: "events.deliveryStatus.failed",
  suppressed: "events.deliveryStatus.suppressed",
};

/**
 * What each summary code of a wake event means. A lowercase pause code is about the
 * recipient, and an uppercase alert code is about the sender.
 */
const PEER_WAKE_DETAIL_BY_CODE = {
  turn_failed: "recipientTurnFailed",
  user_canceled: "recipientCanceled",
  closed: "recipientClosed",
  UNREACHABLE: "recipientClosed",
  INACTIVE: "recipientInactive",
  BUSY: "recipientBusy",
  circuit_breaker: "onHold",
  CIRCUIT_BREAKER: "onHold",
  RATE_LIMIT: "onHold",
  NOT_ENQUEUED: "unconfirmed",
  DELIVERY_UNKNOWN: "unconfirmed",
  STALE_INTENT: "unneeded",
  DUPLICATE: "unneeded",
  DELIVERY_OWNER: "unneeded",
  PARENT_ALERT_SUMMARY: "combined",
  PARENT_ALERT_OVERFLOW: "combined",
  NO_SAFE_ACTOR: "noRecipient",
  directed_request: "needsAttention",
  continue_work: "needsAttention",
  dispatch_ready: "needsAttention",
  unblock_task: "needsAttention",
  review: "needsAttention",
  stalled_lead: "needsAttention",
  orphan_task: "needsAttention",
  TURN_FAILED: "senderTurnFailed",
  TURN_ERROR_OUTPUT: "senderTurnFailed",
  TURN_LOST: "senderTurnFailed",
  TURN_CANCELED: "senderCanceled",
  AGENT_EXITED_UNSUBMITTED: "senderUnfinished",
  LEAD_EXITED_WITH_CHILDREN: "senderUnfinished",
  DISPATCH_FAILED: "dispatchFailed",
  DISPATCH_OUTCOME_UNKNOWN: "dispatchFailed",
  RESERVATION_TIMEOUT: "dispatchFailed",
  TASK_FAILED: "taskFailed",
  TASK_BLOCKED: "taskBlocked",
  TASK_STALLED: "taskStalled",
  ORPHAN_TASK: "taskStalled",
  CAPACITY_STARVED: "capacityFull",
} as const;

type PeerWakeCode = keyof typeof PEER_WAKE_DETAIL_BY_CODE;

export type PeerWakeDetailKey =
  `events.wakeDetail.${(typeof PEER_WAKE_DETAIL_BY_CODE)[PeerWakeCode] | "unknown"}`;

function isPeerWakeCode(code: string): code is PeerWakeCode {
  return Object.hasOwn(PEER_WAKE_DETAIL_BY_CODE, code);
}

/**
 * Puts the summary code of a wake event into words. A code without its own wording
 * gets a general note, and a summary that is not a code stays as it is. Null when
 * the event has nothing to add to its delivery status.
 */
export function describePeerWakeSummary(
  summary: string | null,
  t: (key: PeerWakeDetailKey) => string,
): string | null {
  if (!summary || summary === "ACCEPTED") return null;
  if (isPeerWakeCode(summary)) {
    return t(`events.wakeDetail.${PEER_WAKE_DETAIL_BY_CODE[summary]}`);
  }
  return /^\w+$/.test(summary) ? t("events.wakeDetail.unknown") : summary;
}

/** What each code says that the server writes where someone would explain a task. */
const TASK_NOTE_BY_CODE = {
  AWAITING_REVIEW: "awaitingReview",
  DEPENDENCY_FAILED: "dependencyFailed",
  WORKSPACE_RETIRED: "workspaceRetired",
  INSUFFICIENT_PARTICIPANTS: "quorumMissed",
  CLAIM_FAILED: "failed",
  ACCEPTED: "accepted",
  REJECTED: "rejected",
  REASSIGNED: "reassigned",
  CANCELLED: "cancelled",
  DROPPED: "cancelled",
  drop_task: "cancelled",
} as const;

type TaskNoteCode = keyof typeof TASK_NOTE_BY_CODE;

export type SwarmTaskNoteKey =
  `panel.taskNote.${(typeof TASK_NOTE_BY_CODE)[TaskNoteCode]}`;

function isTaskNoteCode(note: string): note is TaskNoteCode {
  return Object.hasOwn(TASK_NOTE_BY_CODE, note);
}

/**
 * Puts a code into words that says why a task is held or closed, or why a participant
 * left it. Any other note was written by someone and stays as it is.
 */
export function describeSwarmTaskNote(
  note: string,
  t: (key: SwarmTaskNoteKey) => string,
): string {
  return isTaskNoteCode(note)
    ? t(`panel.taskNote.${TASK_NOTE_BY_CODE[note]}`)
    : note;
}

export const SWARM_TASK_STATUS_LABEL_KEYS = {
  pending: "dashboard.taskStatusPending",
  claimed: "dashboard.taskStatusClaimed",
  in_progress: "dashboard.taskStatusInProgress",
  blocked: "dashboard.taskStatusBlocked",
  done: "dashboard.taskStatusDone",
  failed: "dashboard.taskStatusFailed",
} as const satisfies Record<WorkspaceSwarmTaskSummary["status"], string>;

export const SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS: Readonly<
  Record<
    WorkspaceSwarmMessageSummary["kind"],
    | "collaboration.messageKind.finding"
    | "collaboration.messageKind.contract"
    | "collaboration.messageKind.mention"
    | "collaboration.messageKind.evidence"
    | "collaboration.messageKind.blocker"
  >
> = {
  finding: "collaboration.messageKind.finding",
  contract: "collaboration.messageKind.contract",
  mention: "collaboration.messageKind.mention",
  evidence: "collaboration.messageKind.evidence",
  blocker: "collaboration.messageKind.blocker",
};

export interface PeerWakeDisplayModel {
  readonly sourceLabel: string | null;
  readonly targetLabel: string | null;
  readonly wakeReason: SwarmWakeReason | null;
  readonly deliveryStatus: SwarmDeliveryStatus | null;
  readonly count: number | null;
  readonly fromSeq: number | null;
  readonly throughSeq: number | null;
  readonly hasSeqRange: boolean;
  readonly summary: string | null;
}

export function formatShortAgentIdTag(agentId: string): string {
  return agentId.length <= 16
    ? agentId
    : `${agentId.slice(0, 6)}…${agentId.slice(-4)}`;
}

function buildDistinctIdFragments(
  ids: readonly string[],
): ReadonlyMap<string, string> {
  const uniqueIds = [...new Set(ids)];
  const result = new Map<string, string>();
  if (uniqueIds.length <= 1) {
    for (const id of uniqueIds) {
      result.set(id, formatShortAgentIdTag(id));
    }
    return result;
  }

  // First try compact head…tail tags if all unique.
  const shortTags = new Map<string, string>();
  const shortCounts = new Map<string, number>();
  for (const id of uniqueIds) {
    const tag = formatShortAgentIdTag(id);
    shortTags.set(id, tag);
    shortCounts.set(tag, (shortCounts.get(tag) ?? 0) + 1);
  }
  if ([...shortCounts.values()].every((count) => count === 1)) {
    return shortTags;
  }

  // Find longest common prefix across the colliding group to pick a compact
  // distinguishing slice around the first differing character, falling back to
  // full IDs whenever compact slices would still collide or IDs are already concise.
  let prefixLen = uniqueIds[0]!.length;
  for (let i = 1; i < uniqueIds.length; i += 1) {
    const candidate = uniqueIds[i]!;
    let j = 0;
    const limit = Math.min(prefixLen, candidate.length);
    while (j < limit && uniqueIds[0]![j] === candidate[j]) {
      j += 1;
    }
    prefixLen = j;
  }

  const fragmentCounts = new Map<string, number>();
  const fragments = new Map<string, string>();
  for (const id of uniqueIds) {
    let frag: string;
    if (id.length <= 28) {
      frag = id;
    } else {
      const start = Math.max(0, prefixLen - 2);
      const end = Math.min(id.length, prefixLen + 10);
      const lead = start > 0 ? "…" : "";
      const tail = end < id.length ? "…" : "";
      frag = `${lead}${id.slice(start, end)}${tail}`;
    }
    fragments.set(id, frag);
    fragmentCounts.set(frag, (fragmentCounts.get(frag) ?? 0) + 1);
  }

  for (const id of uniqueIds) {
    const frag = fragments.get(id)!;
    result.set(id, (fragmentCounts.get(frag) ?? 0) === 1 ? frag : id);
  }
  return result;
}

/**
 * Ensures no two distinct agent IDs share the same display label in a lookup map
 * (e.g., when long agent IDs collide under the `prefix…suffix` short tag).
 */
export interface SwarmAgentDisplayParts {
  /** Base display title that may truncate cleanly with tail ellipsis. */
  readonly label: string;
  /** Independent non-truncating disambiguator shown when 2+ agents share `label`. */
  readonly disambiguator: string | null;
  /** Combined plain-text representation for accessibility labels and single-string views. */
  readonly fullLabel: string;
}

export function deduplicateSwarmAgentDisplayPartsMap(
  rawMap: ReadonlyMap<string, string>,
): ReadonlyMap<string, SwarmAgentDisplayParts> {
  const byLabel = new Map<string, string[]>();
  for (const [agentId, label] of rawMap) {
    const bucket = byLabel.get(label);
    if (bucket) {
      bucket.push(agentId);
    } else {
      byLabel.set(label, [agentId]);
    }
  }
  const parts = new Map<string, SwarmAgentDisplayParts>();
  for (const [agentId, label] of rawMap) {
    parts.set(agentId, { label, disambiguator: null, fullLabel: label });
  }

  let hasCollision = false;
  for (const ids of byLabel.values()) {
    if (ids.length > 1) {
      hasCollision = true;
      break;
    }
  }
  if (!hasCollision) {
    return parts;
  }

  for (const [label, ids] of byLabel) {
    if (ids.length <= 1) continue;
    const distinctTags = buildDistinctIdFragments(ids);
    for (const id of ids) {
      const shortTag = formatShortAgentIdTag(id);
      const suffix = ` · ${shortTag}`;
      const base = label.endsWith(suffix)
        ? label.slice(0, -suffix.length)
        : label;
      const tag = distinctTags.get(id) ?? id;
      parts.set(id, {
        label: base,
        disambiguator: tag,
        fullLabel: `${base} · ${tag}`,
      });
    }
  }

  // Final safety pass: if replacing a colliding label accidentally matched an
  // existing unrelated entry, fall back to full agentId for any remaining pair.
  const verifyByFullLabel = new Map<string, string[]>();
  for (const [agentId, entry] of parts) {
    const bucket = verifyByFullLabel.get(entry.fullLabel);
    if (bucket) {
      bucket.push(agentId);
    } else {
      verifyByFullLabel.set(entry.fullLabel, [agentId]);
    }
  }
  for (const [fullLabel, ids] of verifyByFullLabel) {
    if (ids.length <= 1) continue;
    for (const id of ids) {
      const existing = parts.get(id);
      parts.set(id, {
        label: existing?.label ?? fullLabel,
        disambiguator: id,
        fullLabel: `${fullLabel} (${id})`,
      });
    }
  }
  return parts;
}

export function deduplicateSwarmAgentLabelMap(
  rawMap: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const byLabel = new Map<string, string[]>();
  for (const [agentId, label] of rawMap) {
    const bucket = byLabel.get(label);
    if (bucket) {
      bucket.push(agentId);
    } else {
      byLabel.set(label, [agentId]);
    }
  }
  let hasCollision = false;
  for (const ids of byLabel.values()) {
    if (ids.length > 1) {
      hasCollision = true;
      break;
    }
  }
  if (!hasCollision) {
    return rawMap;
  }
  const parts = deduplicateSwarmAgentDisplayPartsMap(rawMap);
  const next = new Map<string, string>();
  for (const [agentId, entry] of parts) {
    next.set(agentId, entry.fullLabel);
  }
  return next;
}

export interface SwarmAgentTitleEntry {
  readonly agentId: string;
  readonly title: string;
}

type WithOptionalAgentTitles = {
  readonly agentTitles?: readonly SwarmAgentTitleEntry[];
};

const EMPTY_AGENT_TITLE_MAP: ReadonlyMap<string, string> = new Map();

/**
 * Replaces the cached title lookup map atomically with an authoritative title
 * list from the server (full board reload or authoritative delta). Stale
 * entries absent from `incoming` are cleared; empty/omitted input clears all.
 */
export function replaceSwarmAgentTitles(
  incoming: readonly SwarmAgentTitleEntry[] | null | undefined,
): ReadonlyMap<string, string> {
  if (!incoming || incoming.length === 0) {
    return EMPTY_AGENT_TITLE_MAP;
  }
  const next = new Map<string, string>();
  for (const entry of incoming) {
    const id = entry.agentId?.trim();
    const title = entry.title?.trim();
    if (!id || !title) continue;
    next.set(id, title);
  }
  return next.size > 0 ? next : EMPTY_AGENT_TITLE_MAP;
}

/**
 * Collects every agent ID currently referenced by the committed board (including
 * its worker pool) or retained event stream so authoritative full-reload pruning
 * never drops titles still needed by loaded historical events.
 */
export function collectReferencedSwarmAgentIds(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
): ReadonlySet<string> {
  const refs = new Set<string>();
  const add = (id: string | null | undefined) => {
    const trimmed = id?.trim();
    if (trimmed) refs.add(trimmed);
  };
  if (board) {
    for (const task of board.tasks) {
      add(task.ownerAgentId);
      for (const participant of task.participants ?? []) {
        add(participant.agentId);
      }
    }
    for (const claim of board.fileClaims ?? []) {
      add(claim.ownerAgentId);
    }
    for (const msg of board.recentMessages) {
      add(msg.fromAgentId);
      add(msg.toAgentId);
      add(msg.ruling?.decidedByAgentId);
    }
    for (const worker of board.workerSummaries ?? []) {
      add(worker.agentId);
    }
  }
  for (const ev of events) {
    add(ev.actorAgentId);
    add(ev.targetAgentId);
    add(ev.ownerAgentId);
  }
  return refs;
}

/**
 * Reconciles cached `agentTitlesById` against a full reload or incremental delta:
 * - On Run change (`resetAll: true`), clears previous run titles and rebuilds
 *   from `incoming` (excluding any explicitly removed IDs).
 * - On same-Run incremental delta (`authoritative: false`), ONLY deletes
 *   `removedIds` and merges `incoming`, preserving titles for retained older
 *   history pages (and never clearing on server lookup timeouts).
 * - On same-Run full reload with `authoritative: true`, deletes `removedIds`,
 *   merges `incoming`, and prunes stale keys no longer present in `incoming`
 *   AND no longer referenced by any retained board participant or event.
 */
export function reconcileSwarmAgentTitles(params: {
  readonly existing: ReadonlyMap<string, string>;
  readonly incoming?: readonly SwarmAgentTitleEntry[] | null;
  readonly removedIds?: readonly string[] | null;
  readonly authoritative?: boolean;
  readonly resetAll?: boolean;
  readonly referencedAgentIds?: ReadonlySet<string> | null;
}): ReadonlyMap<string, string> {
  const removedSet = new Set<string>();
  if (params.removedIds) {
    for (const rawId of params.removedIds) {
      const trimmed = rawId?.trim();
      if (trimmed) removedSet.add(trimmed);
    }
  }

  if (params.resetAll) {
    if (!params.incoming || params.incoming.length === 0) {
      return EMPTY_AGENT_TITLE_MAP;
    }
    const rebuilt = new Map<string, string>();
    for (const entry of params.incoming) {
      const id = entry.agentId?.trim();
      const title = entry.title?.trim();
      if (!id || !title) continue;
      rebuilt.set(id, title);
    }
    return rebuilt.size > 0 ? rebuilt : EMPTY_AGENT_TITLE_MAP;
  }

  let next: Map<string, string> | null = null;

  for (const removedId of removedSet) {
    if ((next ?? params.existing).has(removedId)) {
      if (!next) {
        next = new Map(params.existing);
      }
      next.delete(removedId);
    }
  }

  const incomingIds = new Set<string>();
  if (params.incoming) {
    for (const entry of params.incoming) {
      const id = entry.agentId?.trim();
      const title = entry.title?.trim();
      if (!id || !title) continue;
      incomingIds.add(id);
      if ((next ?? params.existing).get(id) !== title) {
        if (!next) {
          next = new Map(params.existing);
        }
        next.set(id, title);
      }
    }
  }

  if (params.authoritative === true) {
    const currentView = next ?? params.existing;
    for (const existingId of [...currentView.keys()]) {
      if (incomingIds.has(existingId)) continue;
      if (params.referencedAgentIds?.has(existingId)) continue;
      if (!next) {
        next = new Map(params.existing);
      }
      next.delete(existingId);
    }
  }

  if (!next) {
    return params.existing;
  }
  return next.size > 0 ? next : EMPTY_AGENT_TITLE_MAP;
}

export interface SwarmAgentTitleDeltaEntry {
  readonly incoming?: readonly SwarmAgentTitleEntry[] | null;
  readonly removedIds?: readonly string[] | null;
}

/**
 * Reconciles `agentTitlesById` for a full board reload that may have executed
 * one or more sequential catch-up `getChanges` pages after `getBoardDetail`:
 * 1. Applies the full-load baseline (`baselineIncoming`, `baselineRemovedIds`,
 *    `baselineAuthoritative`, `resetAll`, `referencedAgentIds`).
 * 2. Applies each catch-up page's `incoming` writes and `removedIds` deletions
 *    in exact page order (`authoritative: false`, preserving older history-page
 *    actor titles while ensuring explicit deletions in catch-up pages are never
 *    dropped on same-run reloads).
 */
export function reconcileSwarmFullLoadAgentTitles(params: {
  readonly existing: ReadonlyMap<string, string>;
  readonly baselineIncoming?: readonly SwarmAgentTitleEntry[] | null;
  readonly baselineRemovedIds?: readonly string[] | null;
  readonly baselineAuthoritative?: boolean;
  readonly resetAll?: boolean;
  readonly referencedAgentIds?: ReadonlySet<string> | null;
  readonly catchupDeltas?: readonly SwarmAgentTitleDeltaEntry[] | null;
}): ReadonlyMap<string, string> {
  let current = reconcileSwarmAgentTitles({
    existing: params.existing,
    incoming: params.baselineIncoming,
    removedIds: params.baselineRemovedIds,
    authoritative: params.baselineAuthoritative,
    resetAll: params.resetAll,
    referencedAgentIds: params.referencedAgentIds,
  });
  if (params.catchupDeltas && params.catchupDeltas.length > 0) {
    for (const delta of params.catchupDeltas) {
      current = reconcileSwarmAgentTitles({
        existing: current,
        incoming: delta.incoming,
        removedIds: delta.removedIds,
        authoritative: false,
        resetAll: false,
      });
    }
  }
  return current;
}

/**
 * Incrementally merges incoming `(agentId, title)` entries into an existing
 * immutable lookup map, returning the original reference when nothing changes.
 */
export function mergeSwarmAgentTitles(
  existing: ReadonlyMap<string, string>,
  incoming: readonly SwarmAgentTitleEntry[] | null | undefined,
): ReadonlyMap<string, string> {
  if (!incoming || incoming.length === 0) {
    return existing;
  }
  let next: Map<string, string> | null = null;
  for (const entry of incoming) {
    const id = entry.agentId?.trim();
    const title = entry.title?.trim();
    if (!id || !title) continue;
    if ((next ?? existing).get(id) === title) continue;
    if (!next) {
      next = new Map(existing);
    }
    next.set(id, title);
  }
  return next ?? existing;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Formats a real session title for Swarm UI display.
 *
 * When the title starts with a redundant `[roleId]` prefix (case-insensitive,
 * tolerant of surrounding spaces) and still has a non-empty body after stripping
 * it, formats it cleanly as `${roleId} · ${body}` so the role is never shown
 * twice. Titles without that matching prefix are preserved intact.
 */
export function formatSwarmAgentDisplayTitle(
  title: string,
  roleId?: string | null,
): string {
  const trimmedTitle = title.trim();
  if (!trimmedTitle) {
    return "";
  }
  const trimmedRole = roleId?.trim() || "";
  if (!trimmedRole) {
    return trimmedTitle;
  }
  const prefixRe = new RegExp(
    `^\\[\\s*${escapeRegExp(trimmedRole)}\\s*\\]\\s*`,
    "i",
  );
  if (!prefixRe.test(trimmedTitle)) {
    return trimmedTitle;
  }
  const body = trimmedTitle.replace(prefixRe, "").trim();
  if (!body) {
    return trimmedTitle;
  }
  return `${trimmedRole} · ${body}`;
}

/**
 * Builds the deduplicated `agentId -> display label` map for the full-width
 * Swarm Dashboard from board participants, loaded journal events, and resolved
 * real session titles (from `agentTitlesById` and `board.agentTitles`).
 */
function buildRawSwarmDashboardAgentLabelMap(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
  agentTitlesById?: ReadonlyMap<string, string> | null,
  dashboard?: SwarmDashboardProjectionV1 | null,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!board && !dashboard && (!agentTitlesById || agentTitlesById.size === 0)) {
    return map;
  }

  const resolvedTitles = new Map<string, string>();
  if (board) {
    const boardTitles = (
      board as WorkspaceSwarmBoardSummary & WithOptionalAgentTitles
    ).agentTitles;
    if (boardTitles) {
      for (const entry of boardTitles) {
        const id = entry.agentId?.trim();
        const title = entry.title?.trim();
        if (id && title) {
          resolvedTitles.set(id, title);
        }
      }
    }
  }
  if (agentTitlesById) {
    for (const [rawId, rawTitle] of agentTitlesById) {
      const id = rawId.trim();
      const title = rawTitle.trim();
      if (id && title) {
        resolvedTitles.set(id, title);
      }
    }
  }

  const register = (id: string | null | undefined, role?: string | null) => {
    const trimmedId = id?.trim();
    if (!trimmedId || map.has(trimmedId)) return;
    const trimmedRole = role?.trim();
    const realTitle = resolvedTitles.get(trimmedId);
    if (realTitle) {
      const formatted = formatSwarmAgentDisplayTitle(realTitle, trimmedRole);
      if (formatted) {
        map.set(trimmedId, formatted);
        return;
      }
    }
    map.set(
      trimmedId,
      trimmedRole
        ? `${trimmedRole} · ${formatShortAgentIdTag(trimmedId)}`
        : trimmedId,
    );
  };
  if (board) {
    for (const task of board.tasks) {
      register(task.ownerAgentId, task.ownerRoleId ?? task.roleId);
    }
    for (const claim of board.fileClaims ?? []) {
      register(claim.ownerAgentId, claim.ownerRoleId);
    }
    for (const msg of board.recentMessages) {
      register(msg.fromAgentId, msg.fromRoleId);
      register(msg.toAgentId, msg.toRoleId);
      if (msg.ruling) {
        register(msg.ruling.decidedByAgentId, msg.ruling.decidedByRoleId);
      }
    }
  }
  if (dashboard) {
    for (const member of dashboard.members) {
      register(member.agentId, member.roleId);
    }
    for (const other of dashboard.otherAgents) {
      register(other.agentId, other.roleId);
    }
    register(dashboard.rootCommanderId, null);
  }
  if (board) {
    // Pool workers can be missing above, for instance when the directory is truncated.
    for (const worker of board.workerSummaries ?? []) {
      register(worker.agentId, worker.roleId);
    }
    for (const task of board.tasks) {
      for (const participant of task.participants ?? []) {
        register(participant.agentId, participant.roleId);
      }
    }
  }
  for (const ev of events) {
    register(ev.actorAgentId, ev.actorRoleId);
    register(ev.targetAgentId, ev.targetRoleId);
  }
  for (const id of resolvedTitles.keys()) {
    register(id, null);
  }
  return map;
}

/**
 * Builds structured `{ label, disambiguator, fullLabel }` display entries so
 * components can keep `disambiguator` outside the truncated `<Text>` node and
 * never clip colliding same-title agent tags under narrow widths.
 */
export function buildSwarmDashboardAgentDisplayPartsMap(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
  agentTitlesById?: ReadonlyMap<string, string> | null,
  dashboard?: SwarmDashboardProjectionV1 | null,
): ReadonlyMap<string, SwarmAgentDisplayParts> {
  const rawMap = buildRawSwarmDashboardAgentLabelMap(
    board,
    events,
    agentTitlesById,
    dashboard,
  );
  return deduplicateSwarmAgentDisplayPartsMap(rawMap);
}

/**
 * Builds the deduplicated `agentId -> display label` map for the full-width
 * Swarm Dashboard from board participants, loaded journal events, dashboard
 * directory members/otherAgents, and resolved real session titles.
 */
export function buildSwarmDashboardAgentLabelMap(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
  agentTitlesById?: ReadonlyMap<string, string> | null,
  dashboard?: SwarmDashboardProjectionV1 | null,
): ReadonlyMap<string, string> {
  const rawMap = buildRawSwarmDashboardAgentLabelMap(
    board,
    events,
    agentTitlesById,
    dashboard,
  );
  return deduplicateSwarmAgentLabelMap(rawMap);
}

function disambiguateDistinctEndpointLabels(params: {
  readonly firstId: string | null;
  readonly secondId: string | null;
  readonly firstLabel: string | null;
  readonly secondLabel: string | null;
}): readonly [string | null, string | null] {
  const { firstId, secondId, firstLabel, secondLabel } = params;
  if (
    !firstId ||
    !secondId ||
    firstId === secondId ||
    !firstLabel ||
    !secondLabel ||
    firstLabel !== secondLabel
  ) {
    return [firstLabel, secondLabel];
  }
  const distinctTags = buildDistinctIdFragments([firstId, secondId]);
  const firstTag = distinctTags.get(firstId) ?? firstId;
  const secondTag = distinctTags.get(secondId) ?? secondId;
  const firstShortSuffix = ` · ${formatShortAgentIdTag(firstId)}`;
  const secondShortSuffix = ` · ${formatShortAgentIdTag(secondId)}`;
  if (
    firstLabel.endsWith(firstShortSuffix) &&
    secondLabel.endsWith(secondShortSuffix)
  ) {
    const firstBase = firstLabel.slice(0, -firstShortSuffix.length);
    const secondBase = secondLabel.slice(0, -secondShortSuffix.length);
    const candA = `${firstBase} · ${firstTag}`;
    const candB = `${secondBase} · ${secondTag}`;
    if (candA !== candB) {
      return [candA, candB];
    }
  }
  return [`${firstLabel} (${firstTag})`, `${secondLabel} (${secondTag})`];
}

function resolveDirectedParticipantLabel(params: {
  readonly agentId?: string | null;
  readonly roleId?: string | null;
  readonly agentLabelById?: ReadonlyMap<string, string>;
  readonly disambiguateWithAgentId?: boolean;
}): string | null {
  const agentId = params.agentId?.trim() || null;
  const roleId = params.roleId?.trim() || null;
  if (agentId) {
    const mapped = params.agentLabelById?.get(agentId)?.trim() || null;
    if (mapped) {
      return mapped;
    }
    if (roleId) {
      return params.disambiguateWithAgentId ? `${roleId} (${agentId})` : roleId;
    }
    return agentId;
  }
  return roleId;
}

export interface SwarmEventActorDisplay {
  readonly label: string | null;
  readonly disambiguator: string | null;
}

/**
 * Resolves the display label and non-shrinking short-ID disambiguator for a
 * non-`peer_wake` activity event:
 * 1. Prioritizes `actorAgentId` via `agentDisplayPartsById` / `agentLabelById`
 *    so two same-role, same-title members always keep their real title and
 *    distinct short-ID tag even when `actorRoleId` is present.
 * 2. Falls back to `actorRoleId` only when `actorAgentId` is absent.
 * 3. Finally falls back to `ownerAgentId` (also through display maps).
 */
export function resolveSwarmEventActorDisplay(
  event: Pick<SwarmEvent, "actorAgentId" | "actorRoleId" | "ownerAgentId">,
  agentDisplayPartsById?: ReadonlyMap<string, SwarmAgentDisplayParts>,
  agentLabelById?: ReadonlyMap<string, string>,
): SwarmEventActorDisplay {
  const actorAgentId = event.actorAgentId?.trim() || null;
  const actorRoleId = event.actorRoleId?.trim() || null;
  if (actorAgentId) {
    const parts = agentDisplayPartsById?.get(actorAgentId);
    if (parts) {
      return { label: parts.label, disambiguator: parts.disambiguator };
    }
    const mapped = agentLabelById?.get(actorAgentId)?.trim() || null;
    if (mapped) {
      return { label: mapped, disambiguator: null };
    }
    if (actorRoleId) {
      return {
        label: actorRoleId,
        disambiguator: formatShortAgentIdTag(actorAgentId),
      };
    }
    return { label: actorAgentId, disambiguator: null };
  }
  if (actorRoleId) {
    return { label: actorRoleId, disambiguator: null };
  }
  const ownerAgentId = event.ownerAgentId?.trim() || null;
  if (ownerAgentId) {
    const ownerParts = agentDisplayPartsById?.get(ownerAgentId);
    if (ownerParts) {
      return {
        label: ownerParts.label,
        disambiguator: ownerParts.disambiguator,
      };
    }
    const mappedOwner = agentLabelById?.get(ownerAgentId)?.trim() || null;
    return {
      label: mappedOwner ?? ownerAgentId,
      disambiguator: null,
    };
  }
  return { label: null, disambiguator: null };
}

export function buildPeerWakeDisplayModel(
  event: SwarmEvent,
  agentLabelById?: ReadonlyMap<string, string>,
): PeerWakeDisplayModel | null {
  if (event.kind !== "peer_wake") {
    return null;
  }
  const actorAgentId = event.actorAgentId?.trim() || null;
  const targetAgentId = event.targetAgentId?.trim() || null;
  const actorRoleId = event.actorRoleId?.trim() || null;
  const targetRoleId = event.targetRoleId?.trim() || null;
  const sameRoleDistinctAgents = Boolean(
    actorRoleId &&
      targetRoleId &&
      actorRoleId === targetRoleId &&
      actorAgentId &&
      targetAgentId &&
      actorAgentId !== targetAgentId,
  );
  const rawSourceLabel = resolveDirectedParticipantLabel({
    agentId: actorAgentId,
    roleId: actorRoleId,
    agentLabelById,
    disambiguateWithAgentId: sameRoleDistinctAgents,
  });
  const rawTargetLabel = resolveDirectedParticipantLabel({
    agentId: targetAgentId,
    roleId: targetRoleId,
    agentLabelById,
    disambiguateWithAgentId: sameRoleDistinctAgents,
  });
  const [sourceLabel, targetLabel] = disambiguateDistinctEndpointLabels({
    firstId: actorAgentId,
    secondId: targetAgentId,
    firstLabel: rawSourceLabel,
    secondLabel: rawTargetLabel,
  });
  const fromSeq = typeof event.fromSeq === "number" ? event.fromSeq : null;
  const throughSeq =
    typeof event.throughSeq === "number" ? event.throughSeq : null;
  const count =
    typeof event.count === "number" && event.count > 0 ? event.count : null;
  return {
    sourceLabel,
    targetLabel,
    wakeReason: event.wakeReason ?? null,
    deliveryStatus: event.deliveryStatus ?? null,
    count,
    fromSeq,
    throughSeq,
    hasSeqRange:
      fromSeq !== null && throughSeq !== null && throughSeq >= fromSeq,
    summary: event.summary ?? null,
  };
}

export interface SwarmCollaborationMessageRoute {
  readonly fromLabel: string;
  readonly toDirectLabel: string | null;
  readonly directedTaskId: string | null;
  readonly sourceTaskId: string | null;
  readonly isBroadcast: boolean;
  readonly isBlocker: boolean;
}

export function formatSwarmCollaborationMessageRoute(
  msg: WorkspaceSwarmMessageSummary,
  agentLabelById?: ReadonlyMap<string, string>,
): SwarmCollaborationMessageRoute {
  const fromAgentId = msg.fromAgentId?.trim() || null;
  const toAgentId = msg.toAgentId?.trim() || null;
  const fromRoleId = msg.fromRoleId?.trim() || null;
  const toRoleId = msg.toRoleId?.trim() || null;
  const sameRoleDistinctAgents = Boolean(
    fromRoleId &&
      toRoleId &&
      fromRoleId === toRoleId &&
      fromAgentId &&
      toAgentId &&
      fromAgentId !== toAgentId,
  );
  const rawFromLabel =
    resolveDirectedParticipantLabel({
      agentId: fromAgentId,
      roleId: fromRoleId,
      agentLabelById,
      disambiguateWithAgentId: sameRoleDistinctAgents,
    }) ??
    msg.fromRoleId ??
    msg.fromAgentId;
  const rawToDirectLabel = resolveDirectedParticipantLabel({
    agentId: toAgentId,
    roleId: toRoleId,
    agentLabelById,
    disambiguateWithAgentId: sameRoleDistinctAgents,
  });
  const [resolvedFromLabel, toDirectLabel] = disambiguateDistinctEndpointLabels(
    {
      firstId: fromAgentId,
      secondId: toAgentId,
      firstLabel: rawFromLabel,
      secondLabel: rawToDirectLabel,
    },
  );
  const fromLabel = resolvedFromLabel ?? rawFromLabel;
  const directedTaskId = msg.toTaskId?.trim() || null;
  const sourceTaskId = msg.taskId?.trim() || null;
  return {
    fromLabel,
    toDirectLabel,
    directedTaskId,
    sourceTaskId,
    isBroadcast: toDirectLabel === null && directedTaskId === null,
    isBlocker: msg.kind === "blocker",
  };
}

export function formatSwarmMessageRouteText(
  route: SwarmCollaborationMessageRoute,
  labels: {
    readonly toTaskTarget: (taskId: string) => string;
    readonly broadcast: string;
  },
): string {
  const target = route.toDirectLabel
    ? route.toDirectLabel
    : route.directedTaskId
      ? labels.toTaskTarget(route.directedTaskId)
      : labels.broadcast;
  return `${route.fromLabel} → ${target}`;
}
