import {
  useRpc,
  useTabState,
  useTranslation,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
  type PluginHostNavigationActions,
  type PluginWorkspaceLayout,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type { ComponentProps, ComponentType, ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AppState,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import { z } from "zod";
import {
  decideSwarmBriefRpc,
  getWorkspaceTeamStateRpc,
  type SwarmDashboardProjectionVersion,
  type SwarmPoolMutateInput,
  type SwarmPoolProjectionVersion,
  type SwarmRoleKind,
  type WorkspaceSwarmMessageSummary,
  type WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import {
  isPanelTabVisible,
  subscribeSwarmVisibilityRefresh,
  type SwarmDashboardPresenceRegistry,
  type SwarmDashboardWindowRect,
} from "./settings-layout-model.ts";
import {
  useStableCallback,
  useStableMemo,
  useStableValue,
} from "./stable-hooks.ts";
import { useSwarmActivity } from "./swarm-activity-hooks.tsx";
import {
  SwarmActivityController,
  type SwarmActivityFilter,
  type SwarmActivitySnapshot,
  type SwarmActivityTransport,
  type SwarmPoolWriteResult,
} from "./swarm-activity-store.ts";
import {
  DEFAULT_BOARD_MESSAGE_FILTER,
  getReviewRulingExpectedVersion,
  type BoardMessageFilter,
  type BoardOutOfWindowActivityClue,
} from "./swarm-board-model.ts";
import {
  DashboardProblem,
  SwarmDashboardHeader,
  SwarmDashboardNotices,
} from "./swarm-dashboard-header.tsx";
import {
  applyContractJumpToTabState,
  buildSwarmBriefDecisionInput,
  buildSwarmContractOffsetKey,
  buildSwarmDashboardAgentDisplayPartsMap,
  buildSwarmTaskMessageLinkMap,
  canConsumeSwarmDashboardRetarget,
  classifySwarmDashboardLayout,
  computeDashboardContractScrollY,
  computeDashboardTaskScrollY,
  DEFAULT_SWARM_DASHBOARD_TAB_STATE,
  isSwarmBriefPendingConfirmation,
  normalizeSwarmDashboardTabState,
  pruneDashboardScrollOffsetsForFilter,
  readSwarmAgentDirectory,
  resolveSwarmAgentNavigation,
  resolveSwarmDashboardDegradationNotices,
  resolveSwarmDashboardRenderBranch,
  resolveSwarmDashboardRetarget,
  SWARM_DASHBOARD_ACCEPTED_PARAM_TABS,
  SWARM_DASHBOARD_BOARD_SECTIONS,
  SWARM_DASHBOARD_STATE_VERSION,
  SWARM_DASHBOARD_TABS,
  type FocusedContractTarget,
  type PendingContractScrollRequest,
  type SwarmDashboardSideRailTab,
  type SwarmDashboardTab,
  type SwarmDashboardTaskFilter,
} from "./swarm-dashboard-model.ts";
import {
  SwarmOverview,
  type SwarmOverviewActions,
  type SwarmOverviewLayout,
} from "./swarm-dashboard-overview.tsx";
import { createDashboardStyles } from "./swarm-dashboard-parts.tsx";
import {
  describePoolWriteResult,
  isMembersPoolWrite,
  sendRetryablePoolWrite,
  type PoolActionNotice,
  type PoolAuthorization,
  type PoolFindingDecision,
  type PoolPanel,
  type PoolTaskDecision,
  type PoolTaskDraft,
  type PoolTaskSpecs,
  type PoolWrite,
  type UnconfirmedPoolWrite,
} from "./swarm-dashboard-pool.tsx";
import {
  SwarmEventDrawer,
  type SwarmEventFeedProps,
} from "./swarm-event-drawer.tsx";
import { SwarmGraph } from "./swarm-graph.tsx";
import {
  buildOfficialMembersModel,
  buildOtherAgentsModel,
  buildSwarmHeaderMetricsSummary,
  type SwarmMemberItem,
  type SwarmPoolWorkerItem,
} from "./swarm-members-model.ts";
import { SwarmMembersView } from "./swarm-members.tsx";
import {
  SwarmMessageBoard,
  type SwarmMessageBoardJumpRequest,
} from "./swarm-message-board.tsx";
import {
  canOpenSwarmAgentSession,
  clearTaskHighlightIfMatching,
  INITIAL_TASK_HIGHLIGHT_STATE,
  navigateToSwarmAgent,
  resolveTaskJumpTarget,
  SWARM_TASK_HIGHLIGHT_DURATION_MS,
  triggerTaskHighlight,
  type SwarmNavigationCapabilities,
  type SwarmTaskGroupKey,
  type TaskHighlightState,
} from "./swarm-task-model.ts";
import { swarmMessages } from "./swarm-translations.ts";
import { resolveSwarmRootCommanderId } from "./team-state.ts";

export const SwarmDashboardParamsSchema = z.object({
  taskId: z.string().optional(),
  tab: z.enum(SWARM_DASHBOARD_ACCEPTED_PARAM_TABS).optional(),
  viewVersion: z.number().int().positive().optional(),
  section: z.enum(SWARM_DASHBOARD_BOARD_SECTIONS).optional(),
  messageId: z.string().optional(),
  memberId: z.string().optional(),
  contractKey: z.string().optional(),
  contractVersion: z.number().int().positive().optional(),
});

export type SwarmDashboardParams = z.infer<typeof SwarmDashboardParamsSchema>;

const DashboardTabStateV2Schema = z.object({
  version: z.literal(SWARM_DASHBOARD_STATE_VERSION),
  activeTab: z.enum(SWARM_DASHBOARD_TABS),
  sideRailTab: z.enum(["collaboration", "activity"]),
  taskFilter: z.enum(["all", "active", "pending", "blocked", "done"]),
  doneExpanded: z.boolean(),
});

const DashboardTabStateLegacyV1Schema = z.object({
  activeTab: z.enum(["board", "collaboration", "activity"]),
  taskFilter: z.enum(["all", "active", "pending", "blocked", "done"]),
  sideRailTab: z.enum(["collaboration", "activity"]).optional(),
  doneExpanded: z.boolean().optional(),
});

export const DashboardTabStateSchema = z
  .union([DashboardTabStateV2Schema, DashboardTabStateLegacyV1Schema])
  .transform((raw) => normalizeSwarmDashboardTabState(raw));

const NO_MESSAGES: readonly WorkspaceSwarmMessageSummary[] = [];
const NO_TASKS: readonly WorkspaceSwarmTaskSummary[] = [];
const NO_WORKERS: readonly SwarmPoolWorkerItem[] = [];

/**
 * What the panel reads of the activity store. The state of the connection and of a
 * sync is not part of it: the header follows both itself, since they change even when
 * there is no news to show.
 */
function selectPanelActivity(snapshot: SwarmActivitySnapshot) {
  const { board } = snapshot;
  const directoryRevoked = Boolean(snapshot.directoryRevoked);
  return {
    scopeKey: snapshot.scopeKey ?? null,
    board,
    dashboard: directoryRevoked ? null : (snapshot.dashboard ?? null),
    // The only source of pool data. The copy on `dashboard` can be older.
    pool: snapshot.pool,
    poolDetail: snapshot.poolDetail,
    capacity:
      snapshot.authoritativeCapacity ?? board?.authoritativeCapacity ?? null,
    agentTitlesById: snapshot.agentTitlesById,
    focusedMemberId: snapshot.focusedMemberId ?? null,
    events: snapshot.events,
    filteredEvents: snapshot.filteredEvents,
    filter: snapshot.filter,
    evictedThroughSeq: snapshot.evictedThroughSeq,
    hasMoreOlder: snapshot.hasMoreOlder,
    loadingOlder: snapshot.loadingOlder,
    olderFailed: snapshot.olderFailed,
    needsResync: snapshot.needsResync,
    syncProblem: snapshot.syncProblem,
    loading: snapshot.loading,
    error: snapshot.error,
    emptyRun: Boolean(snapshot.emptyRun),
    directoryRevoked,
    projectionDegraded: Boolean(snapshot.projectionDegraded),
    directorySubscriptionDegraded: Boolean(
      snapshot.directorySubscriptionDegraded,
    ),
  };
}

/** Whose session can be opened where, according to the tasks. Older servers send no directory. */
function readTaskOwnerPlaces(tasks: readonly WorkspaceSwarmTaskSummary[]) {
  const map = new Map<
    string,
    { readonly ownerNavigable: boolean; readonly ownerWorkspaceId: string | null }
  >();
  for (const task of tasks) {
    const ownerId = task.ownerAgentId?.trim();
    if (!ownerId) continue;
    const existing = map.get(ownerId);
    const taskWs = task.ownerWorkspaceId?.trim() || null;
    const taskNav = task.ownerNavigable === true && taskWs !== null;
    if (!existing) {
      map.set(ownerId, {
        ownerNavigable: taskNav,
        ownerWorkspaceId: taskWs,
      });
    } else if (task.ownerNavigable === false) {
      map.set(ownerId, {
        ownerNavigable: false,
        ownerWorkspaceId: existing.ownerWorkspaceId ?? taskWs,
      });
    } else if (!existing.ownerNavigable && taskNav) {
      map.set(ownerId, {
        ownerNavigable: true,
        ownerWorkspaceId: taskWs,
      });
    }
  }
  return map;
}

function sortByAgentId<Value>(
  lookup: ReadonlyMap<string, Value>,
): ReadonlyMap<string, Value> {
  return new Map([...lookup].sort(([a], [b]) => (a < b ? -1 : 1)));
}

export interface SwarmDashboardPanelProps
  extends PluginAgentPanelProps<SwarmDashboardParams> {
  readonly transport?: SwarmActivityTransport;
  readonly presenceRegistry?: SwarmDashboardPresenceRegistry;
}

export function SwarmDashboardPanel({
  workspaceId,
  params,
  revision,
  tab,
  theme: hostTheme,
  host,
  layout,
  navigation,
  transport,
  presenceRegistry,
}: SwarmDashboardPanelProps) {
  const { t } = useTranslation(swarmMessages);
  const toast = useToast();
  const theme = useStableValue(hostTheme);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const decideBriefRpc = useRpc(decideSwarmBriefRpc);
  const fetchWorkspaceTeamState = useRpc(getWorkspaceTeamStateRpc);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const isTabVisible = useWorkspaceLayout(
    workspaceId,
    useCallback(
      (state: PluginWorkspaceLayoutState) => isPanelTabVisible(state, tab?.id),
      [tab?.id],
    ),
  );

  const [tabState, setTabState] = useTabState(
    tab,
    DashboardTabStateSchema,
    DEFAULT_SWARM_DASHBOARD_TAB_STATE,
  );
  const [panelWidth, setPanelWidth] = useState<number>(
    layout.compact ? 420 : 1024,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);
  const [focusedContract, setFocusedContract] =
    useState<FocusedContractTarget | null>(null);
  const [boardFilter, setBoardFilter] = useState<BoardMessageFilter>(
    DEFAULT_BOARD_MESSAGE_FILTER,
  );
  const [boardJumpRequest, setBoardJumpRequest] =
    useState<SwarmMessageBoardJumpRequest | null>(null);
  const [membersScrollRequest, setMembersScrollRequest] = useState<{
    readonly memberId: string;
    readonly seq: number;
  } | null>(null);
  const [boardExternalLayoutVersion, setBoardExternalLayoutVersion] =
    useState(0);
  const [membersExternalLayoutVersion, setMembersExternalLayoutVersion] =
    useState(0);
  const [highlightState, setHighlightState] = useState<TaskHighlightState>(
    INITIAL_TASK_HIGHLIGHT_STATE,
  );
  const [briefBusyAction, setBriefBusyAction] = useState<
    "confirm" | "cancel" | null
  >(null);
  const [openPoolPanel, setOpenPoolPanel] = useState<PoolPanel | null>(null);
  const [poolWrite, setPoolWrite] = useState<PoolWrite | null>(null);
  const [poolNotice, setPoolNotice] = useState<{
    readonly source: PoolWrite["kind"];
    readonly notice: PoolActionNotice;
  } | null>(null);
  const [rootResolveNonce, setRootResolveNonce] = useState(0);
  const [rootResolution, setRootResolution] = useState<{
    readonly scopeKey: string;
    readonly status: "loading" | "resolved" | "unresolved" | "error";
    readonly rootCommanderId: string | null;
    readonly dashboardVersion: SwarmDashboardProjectionVersion | null;
    readonly poolProjectionVersion: SwarmPoolProjectionVersion | null;
    readonly reviewRulingsSupported: boolean;
    readonly error: string | null;
  }>({
    scopeKey: "",
    status: "loading",
    rootCommanderId: null,
    dashboardVersion: null,
    poolProjectionVersion: null,
    reviewRulingsSupported: false,
    error: null,
  });

  const resolutionScopeKey = `${host.id}:${workspaceId}:${params.agentId}`;

  useEffect(() => {
    let cancelled = false;
    setRootResolution({
      scopeKey: resolutionScopeKey,
      status: "loading",
      rootCommanderId: null,
      dashboardVersion: null,
      poolProjectionVersion: null,
      reviewRulingsSupported: false,
      error: null,
    });

    void fetchWorkspaceTeamState({
      workspaceId,
      agentId: params.agentId,
    })
      .then((workspaceState) => {
        if (cancelled) return;
        const resolved = resolveSwarmRootCommanderId({
          agentId: params.agentId,
          workspaceState,
        });
        const negotiatedDashboardVersion: SwarmDashboardProjectionVersion | null =
          workspaceState.dashboardVersion === 1 ? 1 : null;
        setRootResolution({
          scopeKey: resolutionScopeKey,
          status: resolved ? "resolved" : "unresolved",
          rootCommanderId: resolved,
          dashboardVersion: negotiatedDashboardVersion,
          poolProjectionVersion:
            workspaceState.poolProjectionVersion === 1 ? 1 : null,
          reviewRulingsSupported:
            workspaceState.reviewRulingsSupported === true,
          error: null,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setRootResolution({
          scopeKey: resolutionScopeKey,
          status: "error",
          rootCommanderId: null,
          dashboardVersion: null,
          poolProjectionVersion: null,
          reviewRulingsSupported: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [
    fetchWorkspaceTeamState,
    params.agentId,
    resolutionScopeKey,
    rootResolveNonce,
    workspaceId,
  ]);

  const activeRootResolution =
    rootResolution.scopeKey === resolutionScopeKey
      ? rootResolution
      : {
          scopeKey: resolutionScopeKey,
          status: "loading" as const,
          rootCommanderId: null,
          dashboardVersion: null as SwarmDashboardProjectionVersion | null,
          poolProjectionVersion: null as SwarmPoolProjectionVersion | null,
          reviewRulingsSupported: false,
          error: null,
        };
  const effectiveRootCommanderId = activeRootResolution.rootCommanderId;
  const effectiveDashboardVersion = activeRootResolution.dashboardVersion;
  const effectivePoolProjectionVersion =
    activeRootResolution.poolProjectionVersion;
  const effectiveReviewRulingsSupported =
    activeRootResolution.reviewRulingsSupported;
  const isLegacyServer = effectiveDashboardVersion !== 1;
  const presenceRootCommanderId =
    effectiveRootCommanderId?.trim() || params.agentId.trim();
  const reactInstanceId = useId();
  const instanceIdRef = useRef<string>(`swarm-dashboard-${reactInstanceId}`);
  const mountedRef = useRef(true);
  const rootViewRef = useRef<View | null>(null);
  const lastMeasuredRectRef = useRef<SwarmDashboardWindowRect | null>(null);
  const measureSeqRef = useRef(0);
  const presenceScopeKeyRef = useRef<string | null>(null);
  const committedPresenceScopeKeyRef = useRef<string | null>(null);

  const briefBusyRef = useRef(false);
  const scopeTokenRef = useRef(0);
  const activeBriefTokenRef = useRef<number | null>(null);
  // Same as `poolWrite`, but up to date at once, so a double press sends only one.
  const activePoolWriteRef = useRef<PoolWrite | null>(null);
  const unconfirmedPoolWritesRef = useRef(
    new Map<string, UnconfirmedPoolWrite>(),
  );
  const poolDraftsRef = useRef<readonly PoolTaskDraft[] | null>(null);
  const authoritativeScopeKeyRef = useRef<string | null>(null);
  const activeControllerRef = useRef<SwarmActivityController | null>(null);
  const lastCommittedControllerRef = useRef<SwarmActivityController | null>(
    null,
  );
  const scrollViewRef = useRef<NativeScrollView | null>(null);
  const boardContainerYRef = useRef<number | null>(null);
  const membersContainerYRef = useRef<number | null>(null);
  const membersScrollSeqRef = useRef(0);
  const wideSplitOffsetYRef = useRef<number>(0);
  const wideMainOffsetYRef = useRef<number>(0);
  const taskBoardOffsetYRef = useRef<number>(0);
  const columnsGridOffsetYRef = useRef<number>(0);
  const narrowOverviewContainerOffsetYRef = useRef<number | null>(null);
  const overviewSideSectionOffsetYRef = useRef<number | null>(null);
  const collaborationViewOffsetYRef = useRef<number | null>(null);
  const contractCardOffsetsRef = useRef<Map<string, number>>(new Map());
  const pendingContractScrollRef = useRef<PendingContractScrollRequest | null>(
    null,
  );
  const contractScrollSeqRef = useRef<number>(0);
  const lastRenderedTabLocationRef = useRef<{
    readonly activeTab: SwarmDashboardTab;
    readonly sideRailTab: SwarmDashboardSideRailTab;
  }>({
    activeTab: tabState.activeTab,
    sideRailTab: tabState.sideRailTab,
  });
  const columnOffsetYRef = useRef<Map<SwarmTaskGroupKey, number>>(new Map());
  const columnTaskListOffsetYRef = useRef<Map<SwarmTaskGroupKey, number>>(
    new Map(),
  );
  const taskOffsetsRef = useRef<
    Map<string, { readonly group: SwarmTaskGroupKey; readonly y: number }>
  >(new Map());
  const pendingScrollTaskIdRef = useRef<string | null>(null);
  const scrollRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const handledRevisionRef = useRef<number>(-1);
  const boardJumpNonceRef = useRef<number>(0);
  const lastScopeKeyRef = useRef<string | null>(null);

  // Create controller per (host.id, workspaceId, effectiveRootCommanderId, negotiated versions, transport)
  const controller = useMemo(() => {
    if (!transport || !effectiveRootCommanderId) return null;
    return new SwarmActivityController({
      workspaceId,
      rootCommanderId: effectiveRootCommanderId,
      hostId: host.id,
      dashboardVersion: effectiveDashboardVersion,
      // A server that did not offer the pool must never be asked for it.
      poolProjectionVersion: effectivePoolProjectionVersion ?? undefined,
      includeReviewRulings: effectiveReviewRulingsSupported,
      transport,
    });
  }, [
    workspaceId,
    effectiveRootCommanderId,
    host.id,
    effectiveDashboardVersion,
    effectivePoolProjectionVersion,
    effectiveReviewRulingsSupported,
    transport,
  ]);

  // Symmetric setup/cleanup: React Strict Mode cleanup calls restartable
  // `setVisible(false)` rather than permanently disposing the memoized controller.
  useEffect(() => {
    if (!controller) return;
    controller.setVisible(isTabVisible);
    return () => {
      controller.setVisible(false);
    };
  }, [controller, isTabVisible]);

  // Leaving the app does not hide this tab, so a connection lost meanwhile would
  // stay down once its automatic reconnects are used up.
  const rootResolveFailed = activeRootResolution.status === "error";
  useEffect(() => {
    if (!isTabVisible) return;
    return subscribeSwarmVisibilityRefresh(
      () => {
        if (rootResolveFailed) {
          setRootResolveNonce((n) => n + 1);
        } else {
          controller?.reconnectIfNeeded();
        }
      },
      undefined,
      { appState: AppState },
    );
  }, [controller, isTabVisible, rootResolveFailed]);

  // Auto-clear task highlight outside React state updaters; cleans up on unmount or re-trigger.
  useEffect(() => {
    if (!highlightState.taskId || highlightState.nonce === 0) return;
    const targetNonce = highlightState.nonce;
    const timer = setTimeout(() => {
      setHighlightState((prev) =>
        clearTaskHighlightIfMatching(prev, targetNonce),
      );
    }, SWARM_TASK_HIGHLIGHT_DURATION_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [highlightState.taskId, highlightState.nonce]);

  // Clean up any pending scroll retry timer and invalidate in-flight scope ops on unmount.
  useEffect(() => {
    return () => {
      scopeTokenRef.current += 1;
      activeBriefTokenRef.current = null;
      briefBusyRef.current = false;
      if (scrollRetryTimerRef.current !== null) {
        clearTimeout(scrollRetryTimerRef.current);
        scrollRetryTimerRef.current = null;
      }
      pendingScrollTaskIdRef.current = null;
      pendingContractScrollRef.current = null;
    };
  }, []);

  const activity = useSwarmActivity(controller, selectPanelActivity);
  const {
    scopeKey,
    board,
    dashboard,
    pool,
    capacity,
    events,
    focusedMemberId,
    directoryRevoked,
    emptyRun,
  } = activity;

  // Synchronously update authoritative scope/controller refs during render so
  // in-flight Brief receipts or scroll retry timers firing before passive
  // `useEffect` immediately observe scope invalidation (R2-2-P2-4).
  const scopeOrControllerChangedInRender =
    (authoritativeScopeKeyRef.current !== null &&
      scopeKey !== authoritativeScopeKeyRef.current) ||
    (activeControllerRef.current !== null &&
      controller !== activeControllerRef.current);
  authoritativeScopeKeyRef.current = scopeKey;
  activeControllerRef.current = controller;
  if (scopeOrControllerChangedInRender) {
    scopeTokenRef.current += 1;
    activeBriefTokenRef.current = null;
    briefBusyRef.current = false;
    activePoolWriteRef.current = null;
    poolDraftsRef.current = null;
    boardContainerYRef.current = null;
    membersContainerYRef.current = null;
    narrowOverviewContainerOffsetYRef.current = null;
    overviewSideSectionOffsetYRef.current = null;
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
    pendingContractScrollRef.current = null;
    if (scrollRetryTimerRef.current !== null) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
    pendingScrollTaskIdRef.current = null;
  }
  if (directoryRevoked) {
    pendingContractScrollRef.current = null;
    narrowOverviewContainerOffsetYRef.current = null;
    overviewSideSectionOffsetYRef.current = null;
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
  }
  const wasInOverviewCollab =
    lastRenderedTabLocationRef.current.activeTab === "overview" &&
    lastRenderedTabLocationRef.current.sideRailTab === "collaboration";
  const isInOverviewCollab =
    tabState.activeTab === "overview" &&
    tabState.sideRailTab === "collaboration";
  lastRenderedTabLocationRef.current = {
    activeTab: tabState.activeTab,
    sideRailTab: tabState.sideRailTab,
  };
  if (wasInOverviewCollab && !isInOverviewCollab) {
    pendingContractScrollRef.current = null;
  }
  if (tabState.activeTab !== "board") {
    boardContainerYRef.current = null;
  }
  if (tabState.activeTab !== "members") {
    membersContainerYRef.current = null;
  }
  if (tabState.activeTab !== "overview") {
    narrowOverviewContainerOffsetYRef.current = null;
    overviewSideSectionOffsetYRef.current = null;
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
  } else if (tabState.sideRailTab !== "collaboration") {
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
  }

  // Synchronously clear cached presence rect and advance measure generation on
  // any workspace/commander/scopeKey transition so scope A's rect is NEVER
  // registered under scope B before B completes a fresh measurement (R2-2-P2-5).
  const presenceScopeKey = `${host.id}:${workspaceId}:${tab?.id ?? ""}:${presenceRootCommanderId}:${scopeKey ?? ""}`;
  if (
    presenceScopeKeyRef.current !== null &&
    presenceScopeKeyRef.current !== presenceScopeKey
  ) {
    measureSeqRef.current += 1;
    lastMeasuredRectRef.current = null;
  }
  presenceScopeKeyRef.current = presenceScopeKey;

  const publishPresence = useCallback(
    (rect: SwarmDashboardWindowRect | null) => {
      lastMeasuredRectRef.current = rect;
      if (
        !presenceRegistry ||
        !presenceRootCommanderId ||
        !instanceIdRef.current
      ) {
        return;
      }
      presenceRegistry.upsert(instanceIdRef.current, {
        workspaceId,
        tabId: tab?.id ?? null,
        rootCommanderId: presenceRootCommanderId,
        rect,
      });
    },
    [presenceRegistry, presenceRootCommanderId, tab?.id, workspaceId],
  );

  const measureRootWindowRect = useCallback(() => {
    if (!presenceRegistry) {
      return;
    }
    const seq = ++measureSeqRef.current;
    const capturedInstanceId = instanceIdRef.current;
    const capturedScopeKey = presenceScopeKeyRef.current;
    const node = rootViewRef.current as
      | (View & {
          measureInWindow?: (
            cb: (x: number, y: number, width: number, height: number) => void,
          ) => void;
        })
      | null;
    if (!node || typeof node.measureInWindow !== "function") {
      publishPresence(null);
      return;
    }
    try {
      node.measureInWindow((x, y, width, height) => {
        if (
          !mountedRef.current ||
          seq !== measureSeqRef.current ||
          capturedInstanceId !== instanceIdRef.current ||
          capturedScopeKey !== presenceScopeKeyRef.current
        ) {
          return;
        }
        const nextRect: SwarmDashboardWindowRect | null =
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          Number.isFinite(width) &&
          Number.isFinite(height) &&
          width > 0 &&
          height > 0
            ? { x, y, width, height }
            : null;
        publishPresence(nextRect);
      });
    } catch {
      if (
        mountedRef.current &&
        seq === measureSeqRef.current &&
        capturedInstanceId === instanceIdRef.current &&
        capturedScopeKey === presenceScopeKeyRef.current
      ) {
        publishPresence(null);
      }
    }
  }, [presenceRegistry, publishPresence]);

  // Commit-phase (`useLayoutEffect`) mount/unmount lifecycle so unmounting or
  // changing presence registry synchronously unregisters the old rect before
  // paint and before any passive effect runs (R3-2-P2-1).
  useLayoutEffect(() => {
    mountedRef.current = true;
    const instanceId = instanceIdRef.current;
    return () => {
      mountedRef.current = false;
      measureSeqRef.current += 1;
      lastMeasuredRectRef.current = null;
      if (instanceId) {
        presenceRegistry?.remove(instanceId);
      }
    };
  }, [presenceRegistry]);

  // Commit-phase (`useLayoutEffect`) scope presence registration: switching
  // scope synchronously unregisters the previous scope's entry during commit
  // cleanup (and setup) before passive effects or paint can observe a stale
  // rect from the old scope (R3-2-P2-1).
  useLayoutEffect(() => {
    const prevCommittedScope = committedPresenceScopeKeyRef.current;
    const scopeChanged =
      prevCommittedScope !== null && prevCommittedScope !== presenceScopeKey;
    committedPresenceScopeKeyRef.current = presenceScopeKey;
    presenceScopeKeyRef.current = presenceScopeKey;
    measureSeqRef.current += 1;
    const capturedScopeKey = presenceScopeKey;
    const instanceId = instanceIdRef.current;
    if (!presenceRegistry) {
      return;
    }
    if (scopeChanged || !presenceRootCommanderId) {
      lastMeasuredRectRef.current = null;
      if (instanceId) {
        presenceRegistry.remove(instanceId);
      }
    }
    if (!presenceRootCommanderId) {
      return;
    }
    measureRootWindowRect();
    return () => {
      if (
        !mountedRef.current ||
        presenceScopeKeyRef.current !== capturedScopeKey
      ) {
        measureSeqRef.current += 1;
        lastMeasuredRectRef.current = null;
        if (instanceId) {
          presenceRegistry.remove(instanceId);
        }
      }
    };
  }, [
    isTabVisible,
    measureRootWindowRect,
    presenceRegistry,
    presenceRootCommanderId,
    presenceScopeKey,
    tab?.id,
    windowHeight,
    windowWidth,
    workspaceId,
  ]);

  // Reset transient cross-tab UI state, in-flight Brief state, and pending
  // scroll timers whenever the authoritative scope or controller switches.
  useEffect(() => {
    const scopeChanged =
      lastScopeKeyRef.current !== null &&
      scopeKey !== null &&
      lastScopeKeyRef.current !== scopeKey;
    const controllerChanged =
      lastCommittedControllerRef.current !== null &&
      controller !== lastCommittedControllerRef.current;
    if (scopeChanged || controllerChanged) {
      activeBriefTokenRef.current = null;
      briefBusyRef.current = false;
      setBriefBusyAction(null);
      setOpenPoolPanel(null);
      setPoolWrite(null);
      setPoolNotice(null);
      boardContainerYRef.current = null;
      membersContainerYRef.current = null;
      narrowOverviewContainerOffsetYRef.current = null;
      overviewSideSectionOffsetYRef.current = null;
      collaborationViewOffsetYRef.current = null;
      contractCardOffsetsRef.current.clear();
      pendingContractScrollRef.current = null;
      if (scrollRetryTimerRef.current !== null) {
        clearTimeout(scrollRetryTimerRef.current);
        scrollRetryTimerRef.current = null;
      }
      pendingScrollTaskIdRef.current = null;
      setBoardFilter(DEFAULT_BOARD_MESSAGE_FILTER);
      setBoardJumpRequest(null);
      setMembersScrollRequest(null);
      setFocusedContract(null);
      setHighlightState(INITIAL_TASK_HIGHLIGHT_STATE);
      setDrawerOpen(false);
      setDiagnosticsExpanded(false);
    }
    if (scopeKey !== null) {
      lastScopeKeyRef.current = scopeKey;
    }
    lastCommittedControllerRef.current = controller;
  }, [controller, scopeKey]);

  // The views below render again only for a new reference, so everything they get stays
  // the same object for as long as it says the same.
  const agentDisplayPartsById = useStableMemo(
    () =>
      buildSwarmDashboardAgentDisplayPartsMap(
        board,
        events,
        activity.agentTitlesById,
        dashboard,
      ),
    [board, events, activity.agentTitlesById, dashboard],
  );
  const agentLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, parts] of agentDisplayPartsById) {
      map.set(id, parts.fullLabel);
    }
    return map;
  }, [agentDisplayPartsById]);

  const officialMembers = useMemo(
    () =>
      buildOfficialMembersModel({
        members: dashboard?.members ?? [],
        rootCommanderId: effectiveRootCommanderId,
        membersTotal: dashboard?.membersTotal,
        truncated: dashboard?.truncated,
        tasks: board?.tasks ?? [],
        graph: dashboard?.graph ?? null,
        recentMessages: board?.recentMessages ?? [],
        currentWorkspaceId: workspaceId,
        agentDisplayMap: agentDisplayPartsById,
        pool,
      }),
    [
      board,
      dashboard,
      effectiveRootCommanderId,
      pool,
      workspaceId,
      agentDisplayPartsById,
    ],
  );

  // These three are in the order of the IDs. A member that only moves in the list, such as
  // one that stops, then leaves them as they are.
  const officialMemberIds = useStableMemo(
    () => new Set<string>([...officialMembers.byAgentId.keys()].sort()),
    [officialMembers],
  );

  const roleKindByAgentId = useStableMemo(() => {
    const map = new Map<string, SwarmRoleKind>();
    for (const [id, item] of officialMembers.byAgentId) {
      map.set(id, item.roleKind);
    }
    return sortByAgentId(map);
  }, [officialMembers]);

  const navigableByAgentId = useStableMemo(() => {
    const map = new Map<string, boolean>();
    if (directoryRevoked) {
      return map;
    }
    const { items: otherAgents } = buildOtherAgentsModel({
      otherAgents: dashboard?.otherAgents ?? [],
      otherAgentsTotal: dashboard?.otherAgentsTotal,
      truncated: dashboard?.truncated,
      rootCommanderId: effectiveRootCommanderId,
      officialMemberIds,
      currentWorkspaceId: workspaceId,
      agentDisplayMap: agentDisplayPartsById,
    });
    for (const [id, item] of officialMembers.byAgentId) {
      map.set(id, item.navigable && item.agentWorkspaceId !== null);
    }
    for (const item of otherAgents) {
      if (!map.has(item.agentId)) {
        map.set(item.agentId, item.navigable && item.agentWorkspaceId !== null);
      }
    }
    return sortByAgentId(map);
  }, [
    agentDisplayPartsById,
    dashboard,
    directoryRevoked,
    effectiveRootCommanderId,
    officialMemberIds,
    officialMembers,
    workspaceId,
  ]);

  const headerMetrics = useMemo(
    () =>
      buildSwarmHeaderMetricsSummary({
        board,
        dashboard,
        authoritativeCapacity: capacity,
      }),
    [board, dashboard, capacity],
  );

  const agentDirectory = useStableMemo(
    () => dashboard && readSwarmAgentDirectory(dashboard),
    [dashboard],
  );
  const taskOwnerPlaces = useStableMemo(
    () =>
      readTaskOwnerPlaces(
        dashboard || directoryRevoked ? NO_TASKS : (board?.tasks ?? NO_TASKS),
      ),
    [board?.tasks, dashboard, directoryRevoked],
  );

  const canNavigateAgent = useCallback(
    (agentId: string): boolean => {
      const trimmedId = agentId.trim();
      if (!trimmedId) return false;
      const fallback = taskOwnerPlaces.get(trimmedId);
      return resolveSwarmAgentNavigation({
        agentId: trimmedId,
        directoryRevoked,
        dashboard: agentDirectory,
        fallbackOwnerNavigable: fallback?.ownerNavigable ?? null,
        fallbackWorkspaceId: fallback?.ownerWorkspaceId ?? null,
      }).navigable;
    },
    [agentDirectory, directoryRevoked, taskOwnerPlaces],
  );

  const layoutMode = classifySwarmDashboardLayout(panelWidth, layout.compact);
  const messageBoardLayoutMode: "compact" | "medium" | "wide" =
    layoutMode === "narrow" ? "compact" : layoutMode;
  const styles = useMemo(
    () => createDashboardStyles(theme, layoutMode),
    [layoutMode, theme],
  );

  // Full-clear cached scroll offsets only when the layout tree structure itself changes.
  useEffect(() => {
    columnOffsetYRef.current.clear();
    columnTaskListOffsetYRef.current.clear();
    taskOffsetsRef.current.clear();
  }, [layoutMode]);

  // When filtering or collapsing, prune ONLY hidden/unmounted groups so still-visible
  // columns and task cards keep their valid coordinates without requiring a new `onLayout`.
  useEffect(() => {
    pruneDashboardScrollOffsetsForFilter(
      {
        columnYByGroup: columnOffsetYRef.current,
        taskListYByGroup: columnTaskListOffsetYRef.current,
        taskOffsetById: taskOffsetsRef.current,
      },
      tabState.taskFilter,
      tabState.doneExpanded,
    );
  }, [tabState.taskFilter, tabState.doneExpanded]);

  useEffect(() => {
    if (tabState.activeTab !== "overview") {
      columnOffsetYRef.current.clear();
      columnTaskListOffsetYRef.current.clear();
      taskOffsetsRef.current.clear();
    }
    if (tabState.activeTab !== "board") {
      boardContainerYRef.current = null;
    }
    if (tabState.activeTab !== "members") {
      membersContainerYRef.current = null;
      setPoolNotice((prev) =>
        prev && isMembersPoolWrite(prev.source) ? null : prev,
      );
    }
  }, [tabState.activeTab]);

  const openAgent = useStableCallback(
    (input: Parameters<PluginHostNavigationActions["openAgent"]>[0]) =>
      navigation?.openAgent(input),
  );
  const openWorkspace = useStableCallback(
    (input: Parameters<PluginHostNavigationActions["openWorkspace"]>[0]) =>
      navigation?.openWorkspace(input),
  );
  const openTab = useStableCallback(
    (...args: Parameters<PluginWorkspaceLayout["open"]>) =>
      workspaceLayout.open(...args),
  );
  const canOpenAgent = typeof navigation?.openAgent === "function";
  const canOpenWorkspace = typeof navigation?.openWorkspace === "function";
  const canOpenTab = typeof workspaceLayout?.open === "function";
  const navCapabilities = useMemo<SwarmNavigationCapabilities>(
    () => ({
      openAgent: canOpenAgent ? openAgent : undefined,
      openWorkspace: canOpenWorkspace ? openWorkspace : undefined,
      workspaceLayout: canOpenTab ? { open: openTab } : undefined,
      serverId: host.id,
    }),
    [
      canOpenAgent,
      canOpenTab,
      canOpenWorkspace,
      host.id,
      openAgent,
      openTab,
      openWorkspace,
    ],
  );

  const showInfoToast = useStableCallback((message: string) => {
    toast.show(message, { variant: "info" });
  });

  const handleOpenAgentById = useStableCallback(
    (agentId: string, targetWorkspaceId?: string | null) => {
      const trimmedId = agentId.trim();
      if (!trimmedId || directoryRevoked) {
        return;
      }
      const label = agentLabelById.get(trimmedId) ?? trimmedId;
      const fallback = taskOwnerPlaces.get(trimmedId);
      const navResolution = resolveSwarmAgentNavigation({
        agentId: trimmedId,
        directoryRevoked,
        dashboard,
        fallbackOwnerNavigable: fallback?.ownerNavigable ?? null,
        fallbackWorkspaceId:
          targetWorkspaceId ?? fallback?.ownerWorkspaceId ?? null,
      });
      if (!navResolution.navigable) {
        toast.show(t("panel.ownerNotNavigableToast", { owner: label }), {
          variant: "warning",
        });
        return;
      }
      const result = navigateToSwarmAgent(
        {
          agentId: trimmedId,
          ownerWorkspaceId: navResolution.workspaceId,
          ownerNavigable: true,
          currentWorkspaceId: workspaceId,
        },
        navCapabilities,
      );
      if (result.ok) {
        if (result.degradedToWorkspace) {
          toast.show(
            t("panel.ownerNavigationWorkspaceFallbackToast", { owner: label }),
            { variant: "info" },
          );
        }
        return;
      }
      if (result.reason === "navigation_unavailable") {
        toast.show(t("panel.ownerNavigationUnavailableToast"), {
          variant: "warning",
        });
      } else if (result.reason === "error") {
        toast.show(
          t("panel.ownerNavigationFailedToast", {
            owner: label,
            error: result.detail ?? "unknown error",
          }),
          { variant: "error" },
        );
      }
    },
  );
  const handleOpenGraphMember = useStableCallback((member: SwarmMemberItem) =>
    handleOpenAgentById(member.agentId, member.agentWorkspaceId),
  );

  /** Whether `handleOpenAgentById` would open the session of a navigable member. */
  const canOpenAgentById = useCallback(
    (agentId: string, targetWorkspaceId: string | null) =>
      canOpenSwarmAgentSession(
        {
          agentId,
          ownerWorkspaceId: targetWorkspaceId,
          currentWorkspaceId: workspaceId,
        },
        navCapabilities,
      ),
    [navCapabilities, workspaceId],
  );

  const clearScrollRetryTimer = useCallback(() => {
    if (scrollRetryTimerRef.current !== null) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
  }, []);

  const attemptScrollToTask = (taskId: string): boolean => {
    const y = computeDashboardTaskScrollY(taskId, {
      layoutMode,
      wideSplitY: wideSplitOffsetYRef.current,
      wideMainY: wideMainOffsetYRef.current,
      taskBoardY: taskBoardOffsetYRef.current,
      columnsGridY: columnsGridOffsetYRef.current,
      columnYByGroup: columnOffsetYRef.current,
      taskListYByGroup: columnTaskListOffsetYRef.current,
      taskOffsetById: taskOffsetsRef.current,
    });
    if (y === null) {
      return false;
    }
    scrollViewRef.current?.scrollTo({
      y: Math.max(0, y - 24),
      animated: true,
    });
    return true;
  };

  const flushPendingTaskScroll = useStableCallback(() => {
    const pendingId = pendingScrollTaskIdRef.current;
    if (!pendingId) return;
    if (attemptScrollToTask(pendingId)) {
      pendingScrollTaskIdRef.current = null;
      clearScrollRetryTimer();
    }
  });

  const handleJumpToTask = useStableCallback((targetTaskId: string) => {
    const resolution = resolveTaskJumpTarget(
      board?.tasks ?? NO_TASKS,
      targetTaskId,
    );
    if (!resolution.found) {
      toast.show(t("panel.dependencyTargetMissing", { taskId: targetTaskId }), {
        variant: "warning",
      });
      return;
    }

    setDrawerOpen(false);
    setFocusedContract(null);
    clearScrollRetryTimer();

    const needsTabSwitch = tabState.activeTab !== "overview";
    const needsFilterReset =
      tabState.taskFilter !== "all" &&
      resolution.targetGroup !== null &&
      tabState.taskFilter !== resolution.targetGroup;
    const needsExpandDone =
      resolution.shouldExpandFinished &&
      !tabState.doneExpanded &&
      tabState.taskFilter !== "done";
    const requiresRelayout =
      needsTabSwitch || needsFilterReset || needsExpandDone;

    if (requiresRelayout) {
      setTabState({
        ...tabState,
        activeTab: "overview",
        taskFilter: needsFilterReset ? "all" : tabState.taskFilter,
        doneExpanded: needsExpandDone ? true : tabState.doneExpanded,
      });
    }

    setHighlightState((prev) => triggerTaskHighlight(prev, resolution.taskId));
    pendingScrollTaskIdRef.current = resolution.taskId;
    const capturedController = controller;
    const capturedScopeKey = authoritativeScopeKeyRef.current;
    const jumpScopeToken = scopeTokenRef.current;
    const isJumpScopeCurrent = (): boolean =>
      mountedRef.current &&
      capturedController === activeControllerRef.current &&
      capturedScopeKey === authoritativeScopeKeyRef.current &&
      jumpScopeToken === scopeTokenRef.current;

    if (requiresRelayout) {
      taskOffsetsRef.current.delete(resolution.taskId);
      // Fallback retry in case layout events already fired before state flushed.
      scrollRetryTimerRef.current = setTimeout(() => {
        scrollRetryTimerRef.current = null;
        if (!isJumpScopeCurrent()) {
          return;
        }
        flushPendingTaskScroll();
      }, 90);
    } else if (attemptScrollToTask(resolution.taskId)) {
      pendingScrollTaskIdRef.current = null;
    } else {
      scrollRetryTimerRef.current = setTimeout(() => {
        scrollRetryTimerRef.current = null;
        if (!isJumpScopeCurrent()) {
          return;
        }
        flushPendingTaskScroll();
      }, 90);
    }
  });

  const flushPendingContractScroll = useStableCallback((): boolean => {
    const pending = pendingContractScrollRef.current;
    if (!pending) {
      return false;
    }
    if (
      directoryRevoked ||
      pending.scopeKey !== authoritativeScopeKeyRef.current ||
      pending.scopeToken !== scopeTokenRef.current
    ) {
      pendingContractScrollRef.current = null;
      return false;
    }
    if (
      layoutMode === "wide" ||
      tabState.activeTab !== "overview" ||
      tabState.sideRailTab !== "collaboration"
    ) {
      return false;
    }
    const targetY = computeDashboardContractScrollY({
      target: {
        contractKey: pending.contractKey,
        version: pending.version,
      },
      contracts: board?.contracts ?? [],
      narrowOverviewOffsetY: narrowOverviewContainerOffsetYRef.current,
      sideSectionOffsetY: overviewSideSectionOffsetYRef.current,
      collaborationOffsetY: collaborationViewOffsetYRef.current,
      cardOffsetsInCollaboration: contractCardOffsetsRef.current,
    });
    if (targetY === null || !scrollViewRef.current) {
      return false;
    }
    pendingContractScrollRef.current = null;
    scrollViewRef.current.scrollTo({
      y: targetY,
      animated: true,
    });
    return true;
  });

  useEffect(() => {
    if (
      !directoryRevoked &&
      layoutMode !== "wide" &&
      tabState.activeTab === "overview" &&
      tabState.sideRailTab === "collaboration" &&
      pendingContractScrollRef.current !== null
    ) {
      flushPendingContractScroll();
    }
  }, [
    board?.contracts,
    directoryRevoked,
    flushPendingContractScroll,
    focusedContract,
    layoutMode,
    tabState.activeTab,
    tabState.sideRailTab,
  ]);

  const handleJumpToContract = useStableCallback(
    (contractKey: string, version: number | null = null) => {
      if (directoryRevoked) {
        return;
      }
      setFocusedContract({ contractKey, version });
      setTabState(applyContractJumpToTabState(tabState));
      if (layoutMode !== "wide") {
        contractScrollSeqRef.current += 1;
        pendingContractScrollRef.current = {
          contractKey,
          version,
          seq: contractScrollSeqRef.current,
          scopeKey: authoritativeScopeKeyRef.current,
          scopeToken: scopeTokenRef.current,
        };
        flushPendingContractScroll();
      } else {
        pendingContractScrollRef.current = null;
      }
    },
  );

  const handleJumpToActivityEvent = useStableCallback(
    (clue?: BoardOutOfWindowActivityClue | null) => {
      pendingContractScrollRef.current = null;
      setTabState({
        ...tabState,
        activeTab: "overview",
        sideRailTab: "activity",
      });
      if (clue?.taskId) {
        controller?.setFilter({ taskId: clue.taskId, kind: null });
      }
      setDrawerOpen(true);
    },
  );

  const handleFocusMember = useStableCallback((agentId: string | null) =>
    controller?.setFocusedMemberId(agentId),
  );
  const handleClearFocusMember = useStableCallback(() =>
    handleFocusMember(null),
  );

  const handleFilterBoardByMember = useStableCallback((agentId: string) => {
    const trimmed = agentId.trim();
    if (!trimmed) return;
    pendingContractScrollRef.current = null;
    controller?.setFocusedMemberId(trimmed);
    setBoardFilter(DEFAULT_BOARD_MESSAGE_FILTER);
    setTabState({
      ...tabState,
      activeTab: "board",
    });
  });

  const handleFilterBoardAnnouncements = useStableCallback(() => {
    pendingContractScrollRef.current = null;
    controller?.setFocusedMemberId(null);
    setBoardFilter({
      ...DEFAULT_BOARD_MESSAGE_FILTER,
      scope: "announcement",
    });
    setTabState({
      ...tabState,
      activeTab: "board",
    });
  });

  const handleFocusMemberInGraph = useStableCallback((agentId: string) => {
    const trimmed = agentId.trim();
    if (!trimmed) return;
    pendingContractScrollRef.current = null;
    controller?.setFocusedMemberId(trimmed);
    setTabState({
      ...tabState,
      activeTab: "graph",
    });
  });

  const handleSelectTab = useStableCallback((nextTab: SwarmDashboardTab) => {
    if (nextTab !== "overview") {
      pendingContractScrollRef.current = null;
    }
    if (nextTab === "members") {
      const focusedId = focusedMemberId?.trim() || null;
      if (focusedId) {
        membersScrollSeqRef.current += 1;
        setMembersScrollRequest({
          memberId: focusedId,
          seq: membersScrollSeqRef.current,
        });
      }
    }
    setTabState({
      ...tabState,
      activeTab: nextTab,
    });
  });

  const handleOpenMembersTab = useStableCallback(() => {
    handleSelectTab("members");
  });

  const handleOpenWorkerPool = useStableCallback(() => {
    pendingContractScrollRef.current = null;
    setMembersScrollRequest(null);
    setTabState({
      ...tabState,
      activeTab: "members",
    });
    // Stopped workers and the pool come first on Members, above any focused member.
    scrollViewRef.current?.scrollTo({ y: 0, animated: true });
  });

  const handleViewMemberInMembers = useStableCallback((agentId: string) => {
    const trimmed = agentId.trim();
    if (!trimmed) return;
    pendingContractScrollRef.current = null;
    controller?.setFocusedMemberId(trimmed);
    membersScrollSeqRef.current += 1;
    setMembersScrollRequest({
      memberId: trimmed,
      seq: membersScrollSeqRef.current,
    });
    setTabState({
      ...tabState,
      activeTab: "members",
    });
  });

  const handleMembersScrollHandled = useCallback((seq: number) => {
    setMembersScrollRequest((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleRequestBoardExternalScroll = useCallback(
    (offsetYInBoard: number): boolean => {
      if (
        !scrollViewRef.current ||
        boardContainerYRef.current === null ||
        !Number.isFinite(boardContainerYRef.current) ||
        !Number.isFinite(offsetYInBoard)
      ) {
        return false;
      }
      scrollViewRef.current.scrollTo({
        y: Math.max(0, boardContainerYRef.current + offsetYInBoard - 12),
        animated: true,
      });
      return true;
    },
    [],
  );

  const handleRequestMembersExternalScroll = useCallback(
    (offsetYInMembers: number): boolean => {
      if (
        !scrollViewRef.current ||
        membersContainerYRef.current === null ||
        !Number.isFinite(membersContainerYRef.current) ||
        !Number.isFinite(offsetYInMembers)
      ) {
        return false;
      }
      scrollViewRef.current.scrollTo({
        y: Math.max(0, membersContainerYRef.current + offsetYInMembers - 12),
        animated: true,
      });
      return true;
    },
    [],
  );

  const handleViewTaskMessages = useStableCallback((taskId: string) => {
    const trimmed = taskId.trim();
    if (!trimmed || directoryRevoked) return;
    controller?.setFocusedMemberId(null);
    setBoardFilter({
      ...DEFAULT_BOARD_MESSAGE_FILTER,
      taskId: trimmed,
    });
    const linkInfo = buildSwarmTaskMessageLinkMap(board?.recentMessages).get(
      trimmed,
    );
    if (linkInfo?.latestMessageId) {
      boardJumpNonceRef.current += 1;
      setBoardJumpRequest({
        kind: "messageId",
        messageId: linkInfo.latestMessageId,
        nonce: boardJumpNonceRef.current,
      });
    } else {
      setBoardJumpRequest(null);
    }
    setTabState({
      ...tabState,
      activeTab: "board",
    });
  });

  const handleOpenTaskEvents = useStableCallback((taskId: string) => {
    controller?.setFilter({ taskId });
    setDrawerOpen(true);
  });

  // React to incoming retarget params (`taskId`, `tab`, `viewVersion`, `section`,
  // `messageId`, `memberId`, `contractKey`, `contractVersion`) when `revision` bumps.
  // Keep deep links pending until root resolution and the controller's initial
  // scope have stabilized so scopeKey resets cannot wipe the target (Wave 5B P1-6).
  useEffect(() => {
    if (handledRevisionRef.current === revision) return;

    const resolved = resolveSwarmDashboardRetarget(tabState, params);

    const readyToConsume = canConsumeSwarmDashboardRetarget({
      resolved,
      rootStatus: activeRootResolution.status,
      hasController: controller !== null,
      snapshotLoading: activity.loading,
      hasBoard: board !== null,
      emptyRun,
      directoryRevoked,
      scopeKey,
    });
    if (!readyToConsume) {
      return;
    }

    handledRevisionRef.current = revision;

    if (!resolved.hasAction) {
      return;
    }

    if (resolved.jumpTaskId) {
      if (resolved.focusMemberId) {
        controller?.setFocusedMemberId(resolved.focusMemberId);
      }
      handleJumpToTask(resolved.jumpTaskId);
      return;
    }

    if (resolved.focusContract) {
      handleJumpToContract(
        resolved.focusContract.contractKey,
        resolved.focusContract.version,
      );
      return;
    }

    if (
      resolved.nextTabState.activeTab !== tabState.activeTab ||
      resolved.nextTabState.sideRailTab !== tabState.sideRailTab
    ) {
      setTabState(resolved.nextTabState);
    }

    if (resolved.focusMemberId) {
      controller?.setFocusedMemberId(resolved.focusMemberId);
      if (resolved.nextTabState.activeTab === "members") {
        membersScrollSeqRef.current += 1;
        setMembersScrollRequest({
          memberId: resolved.focusMemberId,
          seq: membersScrollSeqRef.current,
        });
      }
    }

    if (resolved.jumpMessageId) {
      boardJumpNonceRef.current += 1;
      setBoardJumpRequest({
        kind: "messageId",
        messageId: resolved.jumpMessageId,
        nonce: boardJumpNonceRef.current,
      });
    }

    if (resolved.shouldOpenActivityFeed) {
      if (
        layoutMode !== "wide" &&
        overviewSideSectionOffsetYRef.current !== null
      ) {
        scrollViewRef.current?.scrollTo({
          y: Math.max(0, overviewSideSectionOffsetYRef.current - 16),
          animated: true,
        });
      }
    }
  }, [
    activeRootResolution.status,
    activity.loading,
    board,
    controller,
    directoryRevoked,
    emptyRun,
    handleJumpToContract,
    handleJumpToTask,
    layoutMode,
    params,
    revision,
    scopeKey,
    setTabState,
    tabState,
  ]);

  const handleBriefDecision = useStableCallback(
    async (decision: "confirm" | "cancel") => {
      if (
        !board ||
        !effectiveRootCommanderId ||
        !isSwarmBriefPendingConfirmation(board.brief)
      ) {
        return;
      }
      if (briefBusyRef.current) {
        return;
      }
      const input = buildSwarmBriefDecisionInput({
        workspaceId,
        rootCommanderId: effectiveRootCommanderId,
        board,
        decision,
      });
      if (!input) {
        return;
      }

      const opToken = scopeTokenRef.current;
      const opController = controller;
      const opScopeKey = authoritativeScopeKeyRef.current;
      const isOpScopeCurrent = (): boolean =>
        mountedRef.current &&
        opController !== null &&
        opController === activeControllerRef.current &&
        opScopeKey === authoritativeScopeKeyRef.current &&
        opToken === scopeTokenRef.current;
      activeBriefTokenRef.current = opToken;
      briefBusyRef.current = true;
      setBriefBusyAction(decision);
      try {
        const result = await decideBriefRpc(input);
        if (!isOpScopeCurrent()) {
          return;
        }
        if (result.ok) {
          opController?.applyExternalBoardPatch({
            runId: input.runId,
            generation: input.generation,
            revision: result.revision,
            eventSeq: result.eventSeq,
            brief: result.brief,
            boardStatus: result.boardStatus,
          });
          toast.show(
            decision === "confirm"
              ? t("dashboard.brief.confirmSuccess")
              : t("dashboard.brief.cancelSuccess"),
            { variant: decision === "confirm" ? "success" : "info" },
          );
          // Sync incrementally from the pre-decision consumed cursor for BOTH
          // confirm and cancel so `brief` and `run_status_changed` events arrive
          // and empty-run cancellations immediately transition board status.
          void opController?.syncIncremental();
        } else if (result.error === "COMMANDER_WAKE_FAILED") {
          toast.error(t("pool.error.COMMANDER_WAKE_FAILED"));
        } else {
          const errText = result.error ?? "unknown error";
          const isConflict = /version|conflict|stale|mismatch/i.test(errText);
          toast.show(
            isConflict
              ? t("dashboard.brief.versionConflict")
              : t("dashboard.brief.actionFailed", { error: errText }),
            { variant: isConflict ? "warning" : "error" },
          );
          void opController?.refreshFull();
        }
      } catch (err) {
        if (!isOpScopeCurrent()) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(t("dashboard.brief.actionFailed", { error: msg }));
        void opController?.refreshFull();
      } finally {
        if (isOpScopeCurrent() && activeBriefTokenRef.current === opToken) {
          activeBriefTokenRef.current = null;
          briefBusyRef.current = false;
          setBriefBusyAction(null);
        }
      }
    },
  );

  /**
   * Sends one pool write at a time, because each one changes the version that the
   * next has to name. Resolves to whether the server accepted it.
   */
  const runPoolWrite = async (
    write: PoolWrite,
    send: () => Promise<SwarmPoolWriteResult>,
  ): Promise<boolean> => {
    if (activePoolWriteRef.current) {
      return false;
    }
    activePoolWriteRef.current = write;
    setPoolWrite(write);
    setPoolNotice(null);
    const result = await send();
    // A new run has already reset the pool UI, so this result has no place there.
    if (!mountedRef.current || activePoolWriteRef.current !== write) {
      return false;
    }
    activePoolWriteRef.current = null;
    setPoolWrite(null);
    const notice = describePoolWriteResult(result, write.appliedText, t);
    const accepted = notice.kind === "applied" || notice.kind === "proposed";
    if (accepted && write.kind !== "scale") {
      toast.show(notice.text, {
        variant: notice.kind === "applied" ? "success" : "info",
      });
    } else {
      setPoolNotice({ source: write.kind, notice });
    }
    return accepted;
  };

  const handleScalePool = useStableCallback(
    async (input: SwarmPoolMutateInput) => {
      if (!controller) return;
      await runPoolWrite(
        { kind: "scale", appliedText: t("members.scale.appliedToast") },
        () => controller.mutatePool(input),
      );
    },
  );

  const handleEnqueueTasks = useStableCallback(
    async (tasks: PoolTaskSpecs) => {
      if (!controller || !board || !pool) return;
      const accepted = await runPoolWrite(
        {
          kind: "enqueue",
          appliedText: t("pool.enqueueForm.addedToast", {
            count: tasks.length,
          }),
        },
        () =>
          sendRetryablePoolWrite({
            unconfirmed: unconfirmedPoolWritesRef.current,
            target: "enqueue",
            content: {
              action: "enqueue" as const,
              runId: board.runId,
              generation: board.generation,
              tasks,
            },
            expectedVersion: pool.poolVersion,
            send: (request) => controller.mutatePool(request),
          }),
      );
      if (accepted) {
        poolDraftsRef.current = null;
        setOpenPoolPanel((prev) => (prev === "enqueue" ? null : prev));
      }
    },
  );

  const handleDecideProposal = useStableCallback(
    async (
      task: WorkspaceSwarmTaskSummary,
      decision: PoolTaskDecision,
      reason?: string,
    ): Promise<boolean> => {
      if (!controller || !board) return false;
      const { taskId, version } = task;
      return runPoolWrite(
        {
          kind: "decide",
          taskId,
          appliedText:
            decision === "approve_task"
              ? t("pool.approval.approvedToast")
              : t("pool.approval.rejectedToast"),
        },
        () =>
          sendRetryablePoolWrite({
            unconfirmed: unconfirmedPoolWritesRef.current,
            target: `decide:${taskId}`,
            content: {
              decision,
              taskId,
              runId: board.runId,
              generation: board.generation,
              ...(reason && { reason }),
            },
            expectedVersion: version,
            send: (request) => controller.decidePool(request),
          }),
      );
    },
  );

  const handleDecideFinding = useStableCallback(
    async (
      message: WorkspaceSwarmMessageSummary,
      decision: PoolFindingDecision,
      reason: string,
      expectedVersionOverride?: number,
    ): Promise<boolean> => {
      if (!controller || !board || !effectiveReviewRulingsSupported) {
        return false;
      }
      const trimmedReason = reason.trim();
      const expectedVersion =
        typeof expectedVersionOverride === "number" &&
        Number.isSafeInteger(expectedVersionOverride) &&
        expectedVersionOverride >= 1
          ? expectedVersionOverride
          : getReviewRulingExpectedVersion(message);
      if (!trimmedReason || expectedVersion === null) {
        return false;
      }
      return runPoolWrite(
        {
          kind: "rule",
          messageId: message.messageId,
          appliedText:
            decision === "accept_finding"
              ? t("pool.ruling.acceptedToast")
              : t("pool.ruling.rejectedToast"),
        },
        () =>
          sendRetryablePoolWrite({
            unconfirmed: unconfirmedPoolWritesRef.current,
            target: `rule:${message.messageId}:${expectedVersion}`,
            content: {
              decision,
              messageId: message.messageId,
              reason: trimmedReason,
              runId: board.runId,
              generation: board.generation,
            },
            expectedVersion,
            send: (request) => controller.decidePool(request),
          }),
      );
    },
  );

  const handleDecideAuthorization = useStableCallback(
    async (workerId: string, decision: PoolAuthorization["decision"]) => {
      if (!controller || !board || !pool) return;
      await runPoolWrite(
        {
          kind: "authorize",
          authorization: { workerId, decision },
          appliedText:
            decision === "approve_authorization"
              ? t("pool.approval.authorizationApprovedToast")
              : t("pool.approval.authorizationRejectedToast"),
        },
        () =>
          sendRetryablePoolWrite({
            unconfirmed: unconfirmedPoolWritesRef.current,
            target: `authorize:${workerId}`,
            content: {
              decision,
              authorizationId: workerId,
              runId: board.runId,
              generation: board.generation,
            },
            expectedVersion: pool.poolVersion,
            send: (request) => controller.decidePool(request),
          }),
      );
    },
  );

  const handleTogglePoolPanel = useCallback((panel: PoolPanel) => {
    setPoolNotice(null);
    setOpenPoolPanel((prev) => (prev === panel ? null : panel));
  }, []);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextWidth = Math.round(event.nativeEvent.layout.width);
      if (nextWidth > 0) {
        setPanelWidth((prev) =>
          Math.abs(prev - nextWidth) >= 8 ? nextWidth : prev,
        );
      }
      measureRootWindowRect();
    },
    [measureRootWindowRect],
  );

  const overviewLayout = useMemo<SwarmOverviewLayout>(
    () => ({
      onWideSplitLayout: (y) => {
        wideSplitOffsetYRef.current = y;
        flushPendingTaskScroll();
      },
      onWideMainLayout: (y) => {
        wideMainOffsetYRef.current = y;
        flushPendingTaskScroll();
      },
      onBoardLayout: (y) => {
        taskBoardOffsetYRef.current = y;
        flushPendingTaskScroll();
      },
      onColumnsLayout: (y) => {
        columnsGridOffsetYRef.current = y;
        flushPendingTaskScroll();
      },
      onColumnLayout: (group, y) => {
        columnOffsetYRef.current.set(group, y);
        flushPendingTaskScroll();
      },
      onTaskListLayout: (group, y) => {
        columnTaskListOffsetYRef.current.set(group, y);
        flushPendingTaskScroll();
      },
      onTaskLayout: (taskId, group, y) => {
        taskOffsetsRef.current.set(taskId, { group, y });
        if (pendingScrollTaskIdRef.current === taskId) {
          flushPendingTaskScroll();
        }
      },
      onNarrowLayout: (layoutScopeKey, y) => {
        if (layoutScopeKey !== authoritativeScopeKeyRef.current) return;
        narrowOverviewContainerOffsetYRef.current = y;
        flushPendingContractScroll();
      },
      onSidePanelsLayout: (layoutScopeKey, y) => {
        if (layoutScopeKey !== authoritativeScopeKeyRef.current) return;
        overviewSideSectionOffsetYRef.current = y;
        flushPendingContractScroll();
      },
      onCollaborationLayout: (layoutScopeKey, y) => {
        if (layoutScopeKey !== authoritativeScopeKeyRef.current) return;
        collaborationViewOffsetYRef.current = y;
        flushPendingContractScroll();
      },
      onContractCardLayout: (layoutScopeKey, contractKey, version, y) => {
        if (layoutScopeKey !== authoritativeScopeKeyRef.current) return;
        contractCardOffsetsRef.current.set(
          buildSwarmContractOffsetKey(contractKey, version),
          y,
        );
        flushPendingContractScroll();
      },
    }),
    [flushPendingContractScroll, flushPendingTaskScroll],
  );

  const handleSelectTaskFilter = useStableCallback(
    (taskFilter: SwarmDashboardTaskFilter) =>
      setTabState({
        ...tabState,
        taskFilter,
        doneExpanded: taskFilter === "done" ? true : tabState.doneExpanded,
      }),
  );
  const handleToggleDone = useStableCallback(() =>
    setTabState({ ...tabState, doneExpanded: !tabState.doneExpanded }),
  );
  const handleSelectSidePanel = useStableCallback(
    (sideRailTab: SwarmDashboardSideRailTab) => {
      if (sideRailTab === "activity") {
        pendingContractScrollRef.current = null;
      }
      setTabState({ ...tabState, sideRailTab });
    },
  );
  const handleLoadPoolDetail = useStableCallback((taskId: string) => {
    void controller?.loadPoolDetail(taskId, { includeLateProposals: true });
  });
  const handleClosePoolDetail = useStableCallback(() =>
    controller?.closePoolDetail(),
  );
  const handleOpenStoppedWorker = useStableCallback(
    (memberId: string | null) =>
      memberId ? handleViewMemberInMembers(memberId) : handleOpenWorkerPool(),
  );
  const overviewActions = useStableValue<SwarmOverviewActions>({
    onViewTaskMessages: handleViewTaskMessages,
    onOpenTaskEvents: handleOpenTaskEvents,
    onJumpToTask: handleJumpToTask,
    onJumpToContract: handleJumpToContract,
    onOpenAgent: handleOpenAgentById,
    onLoadPoolDetail: handleLoadPoolDetail,
    onClosePoolDetail: handleClosePoolDetail,
    onOpenStoppedWorker: handleOpenStoppedWorker,
    onToast: showInfoToast,
    onDecideBrief: handleBriefDecision,
    onSelectFilter: handleSelectTaskFilter,
    onToggleDone: handleToggleDone,
    onTogglePanel: handleTogglePoolPanel,
    onOpenWorkerPool: handleOpenWorkerPool,
    onEnqueueTasks: handleEnqueueTasks,
    onDecideProposal: handleDecideProposal,
    onDecideFinding: handleDecideFinding,
    onSelectSidePanel: handleSelectSidePanel,
    onOpenMembersTab: handleOpenMembersTab,
  });

  const handleOpenEvents = useCallback(() => setDrawerOpen(true), []);
  const handleToggleDiagnostics = useCallback(
    () => setDiagnosticsExpanded((prev) => !prev),
    [],
  );
  const handleChangeActivityFilter = useStableCallback(
    (next: Partial<SwarmActivityFilter>) => controller?.setFilter(next),
  );
  const handleLoadOlderEvents = useStableCallback(() => {
    void controller?.loadOlder();
  });
  const handleResync = useStableCallback(() => {
    void controller?.refreshFull();
  });
  const feed = useStableValue<SwarmEventFeedProps>({
    events: activity.filteredEvents,
    allEvents: events,
    tasks: board?.tasks,
    pool,
    recentMessages: board?.recentMessages,
    totalEventCount: events.length,
    filter: activity.filter,
    evictedThroughSeq: activity.evictedThroughSeq,
    needsResync: activity.needsResync,
    syncProblem: activity.syncProblem,
    hasMoreOlder: activity.hasMoreOlder,
    loadingOlder: activity.loadingOlder,
    olderFailed: activity.olderFailed,
    agentLabelById,
    agentDisplayPartsById,
    theme,
    onChangeFilter: handleChangeActivityFilter,
    onLoadOlder: handleLoadOlderEvents,
    onResync: handleResync,
    onJumpToTask: handleJumpToTask,
  });

  const readEvents = useStableCallback(() => events);

  const degradation = useStableValue(
    resolveSwarmDashboardDegradationNotices({
      directoryRevoked,
      isLegacyServer,
      projectionDegraded: activity.projectionDegraded,
      directorySubscriptionDegraded: activity.directorySubscriptionDegraded,
      hasDashboard: dashboard !== null,
      directoryComplete: dashboard?.directoryComplete ?? true,
      truncated: Boolean(dashboard?.truncated),
    }),
  );

  const renderScreen = (content: ReactNode) => (
    <View
      ref={rootViewRef}
      collapsable={false}
      style={styles.screen}
      onLayout={handleLayout}
    >
      {content}
    </View>
  );
  const renderProblem = (
    problem: Pick<
      ComponentProps<typeof DashboardProblem>,
      "title" | "hint" | "error" | "onRetry"
    >,
  ) =>
    renderScreen(
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <DashboardProblem {...problem} theme={theme} styles={styles} />
      </ScrollView>,
    );

  const renderBranch = resolveSwarmDashboardRenderBranch({
    directoryRevoked,
    loading: activity.loading,
    hasError: Boolean(activity.error),
    hasBoard: board !== null,
    emptyRun,
  });
  if (activeRootResolution.status === "error") {
    return renderProblem({
      title: t("dashboard.loadErrorTitle"),
      error: activeRootResolution.error ?? "unknown error",
      onRetry: () => setRootResolveNonce((n) => n + 1),
    });
  }
  if (activeRootResolution.status === "unresolved") {
    return renderProblem({
      title: t("dashboard.unresolvedRootTitle"),
      hint: t("dashboard.unresolvedRootBody"),
      onRetry: () => setRootResolveNonce((n) => n + 1),
    });
  }
  if (activeRootResolution.status === "loading" || renderBranch === "loading") {
    return renderScreen(<Loading />);
  }
  if (renderBranch === "error") {
    return renderProblem({
      title: t("dashboard.loadErrorTitle"),
      error: activity.error,
      onRetry: handleResync,
    });
  }

  const poolNoticeOnMembers =
    poolNotice !== null && isMembersPoolWrite(poolNotice.source);
  const renderTab = () => {
    switch (tabState.activeTab) {
      case "overview":
        return (
          <SwarmOverview
            scopeKey={scopeKey}
            layoutMode={layoutMode}
            tabState={tabState}
            board={board}
            dashboard={dashboard}
            pool={pool}
            poolDetail={activity.poolDetail}
            capacity={capacity}
            emptyRun={emptyRun}
            directoryRevoked={directoryRevoked}
            isLegacyServer={isLegacyServer}
            reviewRulingsSupported={effectiveReviewRulingsSupported}
            workspaceId={workspaceId}
            rootCommanderId={effectiveRootCommanderId}
            memberIds={officialMemberIds}
            workers={officialMembers.pool?.workers ?? NO_WORKERS}
            otherAgentCount={headerMetrics.otherAgentCount}
            agentDirectory={agentDirectory}
            agentDisplayPartsById={agentDisplayPartsById}
            agentLabelById={agentLabelById}
            canNavigateAgent={canNavigateAgent}
            navigation={navCapabilities}
            feed={feed}
            focusedContract={focusedContract}
            highlightedTaskId={highlightState.taskId}
            briefBusyAction={briefBusyAction}
            openPoolPanel={openPoolPanel}
            draftsRef={poolDraftsRef}
            activeWrite={poolWrite}
            problem={
              poolNotice && !poolNoticeOnMembers ? poolNotice.notice.text : null
            }
            layout={overviewLayout}
            actions={overviewActions}
            theme={theme}
            styles={styles}
          />
        );
      case "board":
        return (
          <View
            key={`board-wrap-${scopeKey ?? "none"}`}
            onLayout={(event) => {
              const nextY = event.nativeEvent.layout.y;
              if (boardContainerYRef.current !== nextY) {
                boardContainerYRef.current = nextY;
                setBoardExternalLayoutVersion((prev) => prev + 1);
              }
            }}
          >
            <SwarmMessageBoard
              messages={board?.recentMessages ?? NO_MESSAGES}
              messageRoutes={dashboard?.messageRoutes ?? null}
              tasks={board?.tasks ?? NO_TASKS}
              events={readEvents}
              pool={pool}
              agentDisplayMap={agentDisplayPartsById}
              roleKindByAgentId={roleKindByAgentId}
              navigableByAgentId={navigableByAgentId}
              canNavigateAgent={canNavigateAgent}
              filter={boardFilter}
              onFilterChange={setBoardFilter}
              focusMemberId={focusedMemberId}
              onClearFocusMember={handleClearFocusMember}
              jumpRequest={boardJumpRequest}
              isLegacyServer={isLegacyServer}
              reviewRulingsSupported={effectiveReviewRulingsSupported}
              isRunActive={board?.status === "active"}
              rulingBusy={poolWrite !== null}
              rulingMessageId={
                poolWrite?.kind === "rule" ? (poolWrite.messageId ?? null) : null
              }
              rulingProblem={
                poolNotice?.source === "rule" ? poolNotice.notice.text : null
              }
              onDecideFinding={handleDecideFinding}
              rootCommanderId={effectiveRootCommanderId}
              emptyRun={emptyRun}
              otherAgentsCount={headerMetrics.otherAgentCount}
              directoryRevoked={directoryRevoked}
              hasMoreOlder={activity.hasMoreOlder}
              scopeKey={scopeKey}
              layoutMode={messageBoardLayoutMode}
              scrollable={false}
              externalScrollLayoutVersion={boardExternalLayoutVersion}
              onRequestExternalScroll={handleRequestBoardExternalScroll}
              onJumpToTask={handleJumpToTask}
              onJumpToContract={handleJumpToContract}
              onOpenAgent={handleOpenAgentById}
              onJumpToActivityEvent={handleJumpToActivityEvent}
              onToast={showInfoToast}
              theme={theme}
            />
          </View>
        );
      case "members":
        return (
          <View
            key={`members-wrap-${scopeKey ?? "none"}`}
            onLayout={(event) => {
              const nextY = event.nativeEvent.layout.y;
              if (membersContainerYRef.current !== nextY) {
                membersContainerYRef.current = nextY;
                setMembersExternalLayoutVersion((prev) => prev + 1);
              }
            }}
          >
            <SwarmMembersView
              board={board}
              dashboard={dashboard}
              rootCommanderId={effectiveRootCommanderId}
              currentWorkspaceId={workspaceId}
              agentDisplayPartsById={agentDisplayPartsById}
              agentLabelById={agentLabelById}
              focusedMemberId={focusedMemberId}
              scrollTargetMemberId={membersScrollRequest?.memberId ?? null}
              scrollRequestSeq={membersScrollRequest?.seq ?? 0}
              externalScrollLayoutVersion={membersExternalLayoutVersion}
              onScrollMemberHandled={handleMembersScrollHandled}
              onRequestExternalScroll={handleRequestMembersExternalScroll}
              layoutMode={layoutMode}
              directoryRevoked={directoryRevoked}
              isLegacyServer={isLegacyServer}
              pool={pool}
              runId={board?.runId ?? null}
              generation={board?.generation ?? null}
              onScalePool={handleScalePool}
              onDecideAuthorization={
                pool && board?.status === "active"
                  ? handleDecideAuthorization
                  : undefined
              }
              poolActionPending={poolWrite !== null}
              pendingAuthorization={poolWrite?.authorization ?? null}
              poolActionNotice={
                poolNotice && poolNoticeOnMembers ? poolNotice.notice : null
              }
              theme={theme}
              onOpenAgent={handleOpenAgentById}
              canOpenAgent={canOpenAgentById}
              onJumpToTask={handleJumpToTask}
              onFilterBoardByMember={handleFilterBoardByMember}
              onFocusMemberInGraph={handleFocusMemberInGraph}
            />
          </View>
        );
      case "graph":
        return directoryRevoked ? null : (
          <SwarmGraph
            dashboard={dashboard}
            board={board}
            pool={pool}
            recentMessages={board?.recentMessages ?? NO_MESSAGES}
            tasks={board?.tasks ?? NO_TASKS}
            agentDisplayMap={agentDisplayPartsById}
            currentWorkspaceId={workspaceId}
            rootCommanderId={effectiveRootCommanderId}
            theme={theme}
            isLegacyServer={isLegacyServer}
            focusedAgentId={focusedMemberId}
            onFocusAgentChange={handleFocusMember}
            onOpenAgent={handleOpenGraphMember}
            onFilterBoardByMember={handleFilterBoardByMember}
            onFilterBoardAnnouncements={handleFilterBoardAnnouncements}
            onViewMemberInMembers={handleViewMemberInMembers}
            onJumpToTask={handleJumpToTask}
            onToast={showInfoToast}
          />
        );
    }
  };

  return renderScreen(
    <>
      <ScrollView
        ref={scrollViewRef}
        style={styles.screen}
        contentContainerStyle={styles.content}
        // With the keyboard open, a press must reach the pool or ruling form's buttons.
        keyboardShouldPersistTaps={
          pool || effectiveReviewRulingsSupported ? "handled" : undefined
        }
      >
        <SwarmDashboardHeader
          controller={controller}
          hostId={host.id}
          status={board?.status ?? null}
          eventCount={events.length}
          doneTaskCount={headerMetrics.tasks.done}
          taskCount={headerMetrics.tasks.total}
          messageCount={headerMetrics.visibleMessageCount}
          memberCount={headerMetrics.officialMemberCount}
          otherAgentCount={headerMetrics.otherAgentCount}
          errorCount={board?.watchdog?.errorCount ?? 0}
          warningCount={board?.watchdog?.warningCount ?? 0}
          capacity={capacity}
          canResync={activity.needsResync && !activity.syncProblem}
          isLegacyServer={isLegacyServer}
          directoryRevoked={directoryRevoked}
          diagnosticsExpanded={diagnosticsExpanded}
          activeTab={tabState.activeTab}
          theme={theme}
          styles={styles}
          onOpenEvents={handleOpenEvents}
          onToggleDiagnostics={handleToggleDiagnostics}
          onSelectTab={handleSelectTab}
        />
        <SwarmDashboardNotices
          controller={controller}
          directoryRevoked={directoryRevoked}
          syncProblem={activity.syncProblem}
          degradation={degradation}
          theme={theme}
          styles={styles}
        />
        {renderTab()}
      </ScrollView>
      <SwarmEventDrawer
        {...feed}
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
      />
    </>,
  );
}

/**
 * Binds `<SwarmDashboardPanel>` to the specific host's `SwarmActivityTransport`
 * created inside `contribute(client)`, ensuring multi-host isolation.
 */
export function createSwarmDashboardPanel(
  transport: SwarmActivityTransport,
  presenceRegistry?: SwarmDashboardPresenceRegistry,
): ComponentType<PluginAgentPanelProps<SwarmDashboardParams>> {
  return function BoundSwarmDashboardPanel(
    props: PluginAgentPanelProps<SwarmDashboardParams>,
  ) {
    return (
      <SwarmDashboardPanel
        {...props}
        transport={transport}
        presenceRegistry={presenceRegistry}
      />
    );
  };
}
