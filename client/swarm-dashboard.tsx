import {
  useRpc,
  useTabState,
  useTranslation,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
  type PluginSurfaceProps,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type { ComponentType } from "react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import { z } from "zod";
import {
  decideSwarmBriefRpc,
  getWorkspaceTeamStateRpc,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import {
  isPanelTabVisible,
  type SwarmDashboardPresenceRegistry,
  type SwarmDashboardWindowRect,
} from "./settings-layout-model.ts";
import {
  EMPTY_SWARM_AGENT_TITLES,
  SwarmActivityController,
  type SwarmActivitySnapshot,
  type SwarmActivityTransport,
} from "./swarm-activity-store.ts";
import { SwarmCollaborationView } from "./swarm-collaboration.tsx";
import {
  applyContractJumpToTabState,
  buildSwarmBriefDecisionInput,
  buildSwarmDashboardAgentDisplayPartsMap,
  buildSwarmDashboardAgentLabelMap,
  classifySwarmDashboardLayout,
  computeDashboardTaskScrollY,
  groupDashboardTasks,
  isSwarmBriefPendingConfirmation,
  pruneDashboardScrollOffsetsForFilter,
  SWARM_DASHBOARD_TABS,
  type FocusedContractTarget,
  type SwarmDashboardTab,
  type SwarmDashboardTaskFilter,
} from "./swarm-dashboard-model.ts";
import { SwarmEventDrawer, SwarmEventFeed } from "./swarm-event-drawer.tsx";
import {
  SwarmTaskDependencyBadges,
  SwarmTaskMetaBadges,
  SwarmTaskOwnerLink,
} from "./swarm-task-links.tsx";
import {
  clearTaskHighlightIfMatching,
  INITIAL_TASK_HIGHLIGHT_STATE,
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
  tab: z.enum(SWARM_DASHBOARD_TABS).optional(),
  contractKey: z.string().optional(),
  contractVersion: z.number().int().positive().optional(),
});

export type SwarmDashboardParams = z.infer<typeof SwarmDashboardParamsSchema>;

const DashboardTabStateSchema = z.object({
  activeTab: z.enum(SWARM_DASHBOARD_TABS),
  taskFilter: z.enum(["all", "active", "pending", "blocked", "done"]),
  sideRailTab: z.enum(["collaboration", "activity"]),
  doneExpanded: z.boolean(),
});

type DashboardTabState = z.infer<typeof DashboardTabStateSchema>;

const DEFAULT_DASHBOARD_TAB_STATE: DashboardTabState = {
  activeTab: "board",
  taskFilter: "all",
  sideRailTab: "collaboration",
  doneExpanded: false,
};

function getRunStatusLabelKey(
  status: WorkspaceSwarmBoardSummary["status"],
):
  | "dashboard.statusActive"
  | "dashboard.statusDraining"
  | "dashboard.statusCompleted" {
  switch (status) {
    case "active":
      return "dashboard.statusActive";
    case "draining":
      return "dashboard.statusDraining";
    case "completed":
      return "dashboard.statusCompleted";
  }
}

function getTaskStatusLabelKey(
  status: WorkspaceSwarmTaskSummary["status"],
):
  | "dashboard.taskStatusPending"
  | "dashboard.taskStatusClaimed"
  | "dashboard.taskStatusInProgress"
  | "dashboard.taskStatusBlocked"
  | "dashboard.taskStatusDone"
  | "dashboard.taskStatusFailed" {
  switch (status) {
    case "pending":
      return "dashboard.taskStatusPending";
    case "claimed":
      return "dashboard.taskStatusClaimed";
    case "in_progress":
      return "dashboard.taskStatusInProgress";
    case "blocked":
      return "dashboard.taskStatusBlocked";
    case "done":
      return "dashboard.taskStatusDone";
    case "failed":
      return "dashboard.taskStatusFailed";
  }
}

function getTaskStatusColor(
  status: WorkspaceSwarmTaskSummary["status"],
  colors: PluginTheme["colors"],
): string {
  switch (status) {
    case "in_progress":
      return colors.accent;
    case "claimed":
    case "pending":
      return colors.statusWarning;
    case "blocked":
    case "failed":
      return colors.statusDanger;
    case "done":
      return colors.statusSuccess;
  }
}

const EMPTY_SNAPSHOT: SwarmActivitySnapshot = {
  board: null,
  agentTitlesById: EMPTY_SWARM_AGENT_TITLES,
  events: [],
  filteredEvents: [],
  loading: false,
  syncing: false,
  loadingOlder: false,
  error: null,
  hasMoreOlder: false,
  nextBeforeSeq: null,
  consumedSeq: 0,
  latestEventSeq: 0,
  latestSeq: 0,
  evictedThroughSeq: 0,
  needsResync: false,
  subscribed: false,
  subscriptionState: "disconnected",
  filter: { taskId: null, kind: null },
};

const NOOP_SUBSCRIBE = () => () => {};
let nextSwarmDashboardInstanceSeq = 0;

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
  theme,
  host,
  layout,
  navigation,
  transport,
  presenceRegistry,
}: SwarmDashboardPanelProps) {
  const { t } = useTranslation(swarmMessages);
  const toast = useToast();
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
    DEFAULT_DASHBOARD_TAB_STATE,
  );
  const [panelWidth, setPanelWidth] = useState<number>(
    layout.compact ? 420 : 1024,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [focusedContract, setFocusedContract] =
    useState<FocusedContractTarget | null>(null);
  const [highlightState, setHighlightState] = useState<TaskHighlightState>(
    INITIAL_TASK_HIGHLIGHT_STATE,
  );
  const [briefBusyAction, setBriefBusyAction] = useState<
    "confirm" | "cancel" | null
  >(null);
  const [rootResolveNonce, setRootResolveNonce] = useState(0);
  const [rootResolution, setRootResolution] = useState<{
    readonly scopeKey: string;
    readonly status: "loading" | "resolved" | "unresolved" | "error";
    readonly rootCommanderId: string | null;
    readonly error: string | null;
  }>({
    scopeKey: "",
    status: "loading",
    rootCommanderId: null,
    error: null,
  });

  const resolutionScopeKey = `${workspaceId}:${params.agentId}`;

  useEffect(() => {
    let cancelled = false;
    setRootResolution({
      scopeKey: resolutionScopeKey,
      status: "loading",
      rootCommanderId: null,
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
        setRootResolution({
          scopeKey: resolutionScopeKey,
          status: resolved ? "resolved" : "unresolved",
          rootCommanderId: resolved,
          error: null,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setRootResolution({
          scopeKey: resolutionScopeKey,
          status: "error",
          rootCommanderId: null,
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
          error: null,
        };
  const effectiveRootCommanderId = activeRootResolution.rootCommanderId;
  const presenceRootCommanderId =
    effectiveRootCommanderId?.trim() || params.agentId.trim();
  const instanceIdRef = useRef<string | null>(null);
  if (instanceIdRef.current === null) {
    nextSwarmDashboardInstanceSeq += 1;
    instanceIdRef.current = `swarm-dashboard-${nextSwarmDashboardInstanceSeq}`;
  }
  const mountedRef = useRef(true);
  const rootViewRef = useRef<View | null>(null);
  const latestPresenceRectRef = useRef<SwarmDashboardWindowRect | null>(null);

  const publishPresence = useCallback(
    (rect: SwarmDashboardWindowRect | null) => {
      latestPresenceRectRef.current = rect;
      if (!presenceRegistry || !presenceRootCommanderId || !instanceIdRef.current) {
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
        if (!mountedRef.current) {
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
      publishPresence(null);
    }
  }, [presenceRegistry, publishPresence]);

  useEffect(() => {
    mountedRef.current = true;
    const instanceId = instanceIdRef.current;
    return () => {
      mountedRef.current = false;
      if (instanceId) {
        presenceRegistry?.remove(instanceId);
      }
    };
  }, [presenceRegistry]);

  useEffect(() => {
    if (!presenceRegistry) {
      return;
    }
    const instanceId = instanceIdRef.current;
    if (!presenceRootCommanderId) {
      if (instanceId) {
        presenceRegistry.remove(instanceId);
      }
      return;
    }
    publishPresence(latestPresenceRectRef.current);
    measureRootWindowRect();
  }, [
    isTabVisible,
    measureRootWindowRect,
    presenceRegistry,
    presenceRootCommanderId,
    publishPresence,
    tab?.id,
    windowHeight,
    windowWidth,
    workspaceId,
  ]);

  const briefBusyRef = useRef(false);
  const scrollViewRef = useRef<NativeScrollView | null>(null);
  const wideSplitOffsetYRef = useRef<number>(0);
  const wideMainOffsetYRef = useRef<number>(0);
  const taskBoardOffsetYRef = useRef<number>(0);
  const columnsGridOffsetYRef = useRef<number>(0);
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

  // Create controller per (workspaceId, effectiveRootCommanderId, transport)
  const controller = useMemo(() => {
    if (!transport || !effectiveRootCommanderId) return null;
    return new SwarmActivityController({
      workspaceId,
      rootCommanderId: effectiveRootCommanderId,
      transport,
    });
  }, [workspaceId, effectiveRootCommanderId, transport]);

  // Symmetric setup/cleanup: React Strict Mode cleanup calls restartable
  // `setVisible(false)` rather than permanently disposing the memoized controller.
  useEffect(() => {
    if (!controller) return;
    controller.setVisible(isTabVisible);
    return () => {
      controller.setVisible(false);
    };
  }, [controller, isTabVisible]);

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

  // Clean up any pending scroll retry timer on unmount.
  useEffect(() => {
    return () => {
      if (scrollRetryTimerRef.current !== null) {
        clearTimeout(scrollRetryTimerRef.current);
        scrollRetryTimerRef.current = null;
      }
      pendingScrollTaskIdRef.current = null;
    };
  }, []);

  const snapshot = useSyncExternalStore(
    controller ? controller.subscribe : NOOP_SUBSCRIBE,
    controller ? controller.getSnapshot : () => EMPTY_SNAPSHOT,
  );

  const board = snapshot.board;

  const agentDisplayPartsById = useMemo(
    () =>
      buildSwarmDashboardAgentDisplayPartsMap(
        board,
        snapshot.events,
        snapshot.agentTitlesById,
      ),
    [board, snapshot.events, snapshot.agentTitlesById],
  );
  const agentLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, parts] of agentDisplayPartsById) {
      map.set(id, parts.fullLabel);
    }
    return map;
  }, [agentDisplayPartsById]);
  const layoutMode = classifySwarmDashboardLayout(panelWidth, layout.compact);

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
    if (layoutMode !== "wide" && tabState.activeTab !== "board") {
      columnOffsetYRef.current.clear();
      columnTaskListOffsetYRef.current.clear();
      taskOffsetsRef.current.clear();
    }
  }, [layoutMode, tabState.activeTab]);

  const groupedTasks = useMemo(
    () => groupDashboardTasks(board?.tasks ?? []),
    [board?.tasks],
  );

  const boardTaskIds = useMemo(() => {
    const set = new Set<string>();
    for (const task of board?.tasks ?? []) {
      set.add(task.taskId);
    }
    return set;
  }, [board?.tasks]);

  const navCapabilities = useMemo<SwarmNavigationCapabilities>(
    () => ({
      openAgent: navigation?.openAgent,
      openWorkspace: navigation?.openWorkspace,
      workspaceLayout,
      serverId: host.id,
    }),
    [host.id, navigation?.openAgent, navigation?.openWorkspace, workspaceLayout],
  );

  const showInfoToast = useCallback(
    (message: string) => {
      toast.show(message, { variant: "info" });
    },
    [toast],
  );

  const clearScrollRetryTimer = useCallback(() => {
    if (scrollRetryTimerRef.current !== null) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
  }, []);

  const attemptScrollToTask = useCallback(
    (taskId: string): boolean => {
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
    },
    [layoutMode],
  );

  const flushPendingTaskScroll = useCallback(() => {
    const pendingId = pendingScrollTaskIdRef.current;
    if (!pendingId) return;
    if (attemptScrollToTask(pendingId)) {
      pendingScrollTaskIdRef.current = null;
      clearScrollRetryTimer();
    }
  }, [attemptScrollToTask, clearScrollRetryTimer]);

  const handleJumpToTask = useCallback(
    (targetTaskId: string) => {
      const resolution = resolveTaskJumpTarget(board?.tasks ?? [], targetTaskId);
      if (!resolution.found) {
        toast.show(
          t("panel.dependencyTargetMissing", { taskId: targetTaskId }),
          { variant: "warning" },
        );
        return;
      }

      setDrawerOpen(false);
      setFocusedContract(null);
      clearScrollRetryTimer();

      const needsTabSwitch =
        layoutMode !== "wide" && tabState.activeTab !== "board";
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
          activeTab: "board",
          taskFilter: needsFilterReset ? "all" : tabState.taskFilter,
          doneExpanded: needsExpandDone ? true : tabState.doneExpanded,
        });
      }

      setHighlightState((prev) => triggerTaskHighlight(prev, resolution.taskId));
      pendingScrollTaskIdRef.current = resolution.taskId;

      if (requiresRelayout) {
        taskOffsetsRef.current.delete(resolution.taskId);
        // Fallback retry in case layout events already fired before state flushed.
        scrollRetryTimerRef.current = setTimeout(() => {
          scrollRetryTimerRef.current = null;
          flushPendingTaskScroll();
        }, 90);
      } else if (attemptScrollToTask(resolution.taskId)) {
        pendingScrollTaskIdRef.current = null;
      } else {
        scrollRetryTimerRef.current = setTimeout(() => {
          scrollRetryTimerRef.current = null;
          flushPendingTaskScroll();
        }, 90);
      }
    },
    [
      attemptScrollToTask,
      board?.tasks,
      clearScrollRetryTimer,
      flushPendingTaskScroll,
      layoutMode,
      setTabState,
      t,
      tabState,
      toast,
    ],
  );

  const handleJumpToContract = useCallback(
    (contractKey: string, version: number | null = null) => {
      setFocusedContract({ contractKey, version });
      setTabState(applyContractJumpToTabState(tabState));
    },
    [setTabState, tabState],
  );

  const handleOpenTaskEvents = useCallback(
    (taskId: string) => {
      controller?.setFilter({ taskId });
      setDrawerOpen(true);
    },
    [controller],
  );

  // React to incoming retarget params (`params.taskId`, `params.tab`,
  // `params.contractKey`, `params.contractVersion`) when `revision` bumps.
  useEffect(() => {
    if (handledRevisionRef.current === revision) return;

    const incomingContractKey = params.contractKey?.trim() || null;
    const incomingContractVersion =
      typeof params.contractVersion === "number" &&
      Number.isFinite(params.contractVersion)
        ? Math.trunc(params.contractVersion)
        : null;

    if (incomingContractKey) {
      setFocusedContract({
        contractKey: incomingContractKey,
        version: incomingContractVersion,
      });
      // Unconditionally update BOTH `activeTab` and `sideRailTab` so narrow
      // desktop widths (<960) measured after the first frame never stay stuck on
      // the tasks tab.
      setTabState(applyContractJumpToTabState(tabState));
      if (!params.taskId) {
        handledRevisionRef.current = revision;
        return;
      }
    } else if (params.tab) {
      const nextSideRailTab =
        params.tab === "collaboration" || params.tab === "activity"
          ? params.tab
          : tabState.sideRailTab;
      if (
        params.tab !== tabState.activeTab ||
        nextSideRailTab !== tabState.sideRailTab
      ) {
        setTabState({
          ...tabState,
          activeTab: params.tab,
          sideRailTab: nextSideRailTab,
        });
      }
    }

    if (params.taskId && board) {
      handledRevisionRef.current = revision;
      handleJumpToTask(params.taskId);
    } else if (!params.taskId) {
      handledRevisionRef.current = revision;
    }
  }, [
    board,
    handleJumpToTask,
    layoutMode,
    params.contractKey,
    params.contractVersion,
    params.tab,
    params.taskId,
    revision,
    setTabState,
    tabState,
  ]);

  const handleBriefDecision = useCallback(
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

      briefBusyRef.current = true;
      setBriefBusyAction(decision);
      try {
        const result = await decideBriefRpc(input);
        if (result.ok) {
          controller?.applyExternalBoardPatch({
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
          void controller?.syncIncremental();
        } else {
          const errText = result.error ?? "unknown error";
          const isConflict = /version|conflict|stale|mismatch/i.test(errText);
          toast.show(
            isConflict
              ? t("dashboard.brief.versionConflict")
              : t("dashboard.brief.actionFailed", { error: errText }),
            { variant: isConflict ? "warning" : "error" },
          );
          void controller?.refreshFull();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(t("dashboard.brief.actionFailed", { error: msg }));
        void controller?.refreshFull();
      } finally {
        briefBusyRef.current = false;
        setBriefBusyAction(null);
      }
    },
    [
      board,
      controller,
      decideBriefRpc,
      effectiveRootCommanderId,
      t,
      toast,
      workspaceId,
    ],
  );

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

  const styles = useMemo(
    () =>
      StyleSheet.create({
        screen: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: layoutMode === "narrow" ? 12 : 16,
          gap: 12,
        },
        headerCard: {
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        },
        headerTop: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        },
        titleGroup: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexShrink: 1,
        },
        titleText: {
          color: theme.colors.foreground,
          fontSize: 15,
          fontWeight: "700",
        },
        subtitleText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        actionsRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        },
        metaRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        },
        btn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          paddingHorizontal: 9,
          paddingVertical: 5,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        btnPrimary: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        btnDisabled: {
          opacity: 0.5,
        },
        btnText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "600",
        },
        btnTextPrimary: {
          color: theme.colors.accentForeground,
          fontSize: 11.5,
          fontWeight: "700",
        },
        pill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
        },
        pillMuted: {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        pillAccent: {
          borderColor: `${theme.colors.accent}48`,
          backgroundColor: `${theme.colors.accent}18`,
        },
        pillSuccess: {
          borderColor: `${theme.colors.statusSuccess}48`,
          backgroundColor: `${theme.colors.statusSuccess}18`,
        },
        pillWarning: {
          borderColor: `${theme.colors.statusWarning}48`,
          backgroundColor: `${theme.colors.statusWarning}18`,
        },
        pillDanger: {
          borderColor: `${theme.colors.statusDanger}48`,
          backgroundColor: `${theme.colors.statusDanger}18`,
        },
        pillTextMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextAccent: {
          color: theme.colors.accent,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextWarning: {
          color: theme.colors.statusWarning,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 11,
          fontWeight: "700",
        },
        briefBanner: {
          padding: 13,
          borderRadius: 10,
          borderWidth: 1.5,
          borderColor: theme.colors.statusWarning,
          backgroundColor: `${theme.colors.statusWarning}12`,
          gap: 8,
        },
        briefHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        },
        briefTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "wrap",
        },
        briefTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "700",
        },
        briefLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
          marginTop: 2,
        },
        briefBody: {
          color: theme.colors.foreground,
          fontSize: 12,
          lineHeight: 17,
        },
        briefBullet: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 16,
          paddingLeft: 6,
        },
        briefNotice: {
          color: theme.colors.statusWarning,
          fontSize: 11.5,
          fontWeight: "600",
        },
        segmentBar: {
          flexDirection: "row",
          alignItems: "center",
          padding: 3,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 4,
        },
        segmentBtn: {
          flex: 1,
          paddingVertical: 6,
          paddingHorizontal: 8,
          borderRadius: 6,
          alignItems: "center",
          justifyContent: "center",
        },
        segmentBtnActive: {
          backgroundColor: theme.colors.accent,
        },
        segmentText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "600",
        },
        segmentTextActive: {
          color: theme.colors.accentForeground,
          fontWeight: "700",
        },
        wideSplit: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 14,
        },
        wideMain: {
          flex: 1.45,
          gap: 12,
          minWidth: 0,
        },
        wideRail: {
          flex: 1,
          minWidth: 300,
          gap: 10,
        },
        filterRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        filterPill: {
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        filterPillActive: {
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}20`,
        },
        columnsGrid: {
          flexDirection: layoutMode === "narrow" ? "column" : "row",
          flexWrap: layoutMode === "narrow" ? "nowrap" : "wrap",
          gap: 12,
        },
        columnCard: {
          flexBasis: layoutMode === "narrow" ? undefined : "48%",
          flexGrow: 1,
          minWidth: layoutMode === "narrow" ? undefined : 240,
          padding: 11,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        },
        columnHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        columnTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "700",
        },
        taskList: {
          gap: 8,
        },
        taskCard: {
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          gap: 6,
        },
        taskCardHighlighted: {
          borderWidth: 2,
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}18`,
        },
        taskTopRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexWrap: "wrap",
        },
        taskBadgesRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 5,
          flexShrink: 1,
        },
        taskIdText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
        },
        taskTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
          lineHeight: 17,
        },
        taskFooter: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 6,
          minWidth: 0,
        },
        taskOwnerWrap: {
          flexShrink: 1,
          maxWidth: "100%",
          minWidth: 0,
        },
        emptyCard: {
          padding: 20,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          gap: 8,
        },
        emptyTitle: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "700",
          textAlign: "center",
        },
        emptyBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
          textAlign: "center",
          maxWidth: 440,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12,
          lineHeight: 17,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        railCard: {
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        },
      }),
    [theme, layoutMode],
  );

  const renderTaskCard = (
    task: WorkspaceSwarmTaskSummary,
    groupKey: SwarmTaskGroupKey,
  ) => {
    const isHighlighted = highlightState.taskId === task.taskId;
    const statusColor = getTaskStatusColor(task.status, theme.colors);
    const ownerParts = task.ownerAgentId
      ? agentDisplayPartsById.get(task.ownerAgentId)
      : undefined;
    const ownerLabel = task.ownerAgentId
      ? (ownerParts?.label ??
        agentLabelById.get(task.ownerAgentId) ??
        task.ownerAgentId)
      : t("dashboard.taskUnassigned");
    const ownerDisambiguator = ownerParts?.disambiguator ?? null;

    return (
      <View
        key={task.taskId}
        onLayout={(event) => {
          taskOffsetsRef.current.set(task.taskId, {
            group: groupKey,
            y: event.nativeEvent.layout.y,
          });
          if (pendingScrollTaskIdRef.current === task.taskId) {
            flushPendingTaskScroll();
          }
        }}
        style={[
          styles.taskCard,
          isHighlighted ? styles.taskCardHighlighted : null,
        ]}
      >
        <View style={styles.taskTopRow}>
          <View style={styles.taskBadgesRow}>
            <Text style={styles.taskIdText}>{task.taskId}</Text>
            <View
              style={[
                styles.pill,
                {
                  borderColor: `${statusColor}55`,
                  backgroundColor: `${statusColor}18`,
                },
              ]}
            >
              <Text style={[styles.pillTextMuted, { color: statusColor }]}>
                {t(getTaskStatusLabelKey(task.status))}
              </Text>
            </View>
            <View style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.pillTextMuted}>{task.roleId}</Text>
            </View>
            {typeof task.attempt === "number" && task.attempt > 1 ? (
              <View style={[styles.pill, styles.pillWarning]}>
                <Text style={styles.pillTextWarning}>
                  {t("dashboard.taskAttemptBadge", { attempt: task.attempt })}
                </Text>
              </View>
            ) : null}
            {task.isolation === "worktree" ? (
              <View style={[styles.pill, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("dashboard.taskWorktreeBadge")}
                </Text>
              </View>
            ) : null}
            {task.allowLeadSpawn ? (
              <View style={[styles.pill, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("dashboard.taskLeadBadge")}
                </Text>
              </View>
            ) : null}
          </View>

          <Pressable
            accessibilityRole="button"
            onPress={() => handleOpenTaskEvents(task.taskId)}
            style={styles.btn}
          >
            <Icon name="Activity" size={11} color={theme.colors.foregroundMuted} />
            <Text style={styles.btnText}>
              {t("dashboard.taskFilterEventsAction")}
            </Text>
          </Pressable>
        </View>

        <Text style={styles.taskTitle}>{task.title}</Text>

        <SwarmTaskDependencyBadges
          task={task}
          boardTaskIds={boardTaskIds}
          theme={theme}
          onJumpToTask={handleJumpToTask}
          onJumpToContract={(contractKey, version) =>
            handleJumpToContract(contractKey, version)
          }
          onToast={showInfoToast}
        />

        <SwarmTaskMetaBadges task={task} theme={theme} />

        <View style={styles.taskFooter}>
          {task.ownerAgentId ? (
            <View style={styles.taskOwnerWrap}>
              <SwarmTaskOwnerLink
                task={task}
                ownerLabel={ownerLabel}
                ownerDisambiguator={ownerDisambiguator}
                currentWorkspaceId={workspaceId}
                navigation={navCapabilities}
                theme={theme}
                onToast={showInfoToast}
              />
            </View>
          ) : (
            <Text style={styles.mutedText}>{t("dashboard.taskUnassigned")}</Text>
          )}
        </View>
      </View>
    );
  };

  const renderBriefBanner = (activeBoard: WorkspaceSwarmBoardSummary) => {
    const brief = activeBoard.brief;
    if (!brief || !isSwarmBriefPendingConfirmation(brief)) {
      return null;
    }

    const busy = briefBusyAction !== null;
    return (
      <View style={styles.briefBanner}>
        <View style={styles.briefHeader}>
          <View style={styles.briefTitleRow}>
            <Icon
              name="ShieldAlert"
              size={15}
              color={theme.colors.statusWarning}
            />
            <Text style={styles.briefTitle}>{t("dashboard.brief.title")}</Text>
            <View style={[styles.pill, styles.pillWarning]}>
              <Text style={styles.pillTextWarning}>
                {t("dashboard.brief.statusPending")}
              </Text>
            </View>
            <View style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.pillTextMuted}>
                {t("dashboard.brief.versionBadge", { version: brief.version })}
              </Text>
            </View>
          </View>
        </View>

        <Text style={styles.briefNotice}>
          {t("dashboard.brief.pendingNotice")}
        </Text>

        <View>
          <Text style={styles.briefLabel}>{t("dashboard.brief.goalLabel")}</Text>
          <Text style={styles.briefBody}>{brief.goal}</Text>
        </View>

        {brief.acceptance.length > 0 ? (
          <View>
            <Text style={styles.briefLabel}>
              {t("dashboard.brief.acceptanceLabel")}
            </Text>
            {brief.acceptance.map((item, idx) => (
              <Text key={`b-acc-${idx}`} style={styles.briefBullet}>
                • {item}
              </Text>
            ))}
          </View>
        ) : null}

        {brief.writePaths.length > 0 ? (
          <View>
            <Text style={styles.briefLabel}>
              {t("dashboard.brief.writePathsLabel")}
            </Text>
            {brief.writePaths.map((item, idx) => (
              <Text key={`b-wp-${idx}`} style={styles.briefBullet}>
                • {item}
              </Text>
            ))}
          </View>
        ) : null}

        {brief.nonGoals.length > 0 ? (
          <View>
            <Text style={styles.briefLabel}>
              {t("dashboard.brief.nonGoalsLabel")}
            </Text>
            {brief.nonGoals.map((item, idx) => (
              <Text key={`b-ng-${idx}`} style={styles.briefBullet}>
                • {item}
              </Text>
            ))}
          </View>
        ) : null}

        <View style={styles.actionsRow}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleBriefDecision("confirm")}
            style={[
              styles.btn,
              styles.btnPrimary,
              busy ? styles.btnDisabled : null,
            ]}
          >
            <Icon
              name="Check"
              size={13}
              color={theme.colors.accentForeground}
            />
            <Text style={styles.btnTextPrimary}>
              {briefBusyAction === "confirm"
                ? t("dashboard.brief.confirmingAction")
                : t("dashboard.brief.confirmAction")}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleBriefDecision("cancel")}
            style={[styles.btn, busy ? styles.btnDisabled : null]}
          >
            <Icon name="X" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>
              {briefBusyAction === "cancel"
                ? t("dashboard.brief.cancellingAction")
                : t("dashboard.brief.cancelAction")}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  };

  const renderTaskBoard = (activeBoard: WorkspaceSwarmBoardSummary) => {
    const filters: readonly {
      readonly id: SwarmDashboardTaskFilter;
      readonly label: string;
    }[] = [
      { id: "all", label: t("dashboard.filterAll", { count: groupedTasks.counts.all }) },
      { id: "active", label: t("dashboard.filterActive", { count: groupedTasks.counts.active }) },
      { id: "blocked", label: t("dashboard.filterBlocked", { count: groupedTasks.counts.blocked }) },
      { id: "pending", label: t("dashboard.filterPending", { count: groupedTasks.counts.pending }) },
      { id: "done", label: t("dashboard.filterDone", { count: groupedTasks.counts.done }) },
    ];

    const allGroups: readonly {
      readonly key: SwarmTaskGroupKey;
      readonly title: string;
      readonly items: readonly WorkspaceSwarmTaskSummary[];
      readonly collapsible?: boolean;
    }[] = [
      {
        key: "active",
        title: t("dashboard.columnActive"),
        items: groupedTasks.active,
      },
      {
        key: "blocked",
        title: t("dashboard.columnBlocked"),
        items: groupedTasks.blocked,
      },
      {
        key: "pending",
        title: t("dashboard.columnPending"),
        items: groupedTasks.pending,
      },
      {
        key: "done",
        title: t("dashboard.columnDone"),
        items: groupedTasks.done,
        collapsible: true,
      },
    ];
    const visibleGroups = allGroups.filter(
      (group) =>
        tabState.taskFilter === "all" || tabState.taskFilter === group.key,
    );

    return (
      <View
        style={styles.taskList}
        onLayout={(event) => {
          taskBoardOffsetYRef.current = event.nativeEvent.layout.y;
          flushPendingTaskScroll();
        }}
      >
        {renderBriefBanner(activeBoard)}

        <View style={styles.filterRow}>
          {filters.map((item) => {
            const active = tabState.taskFilter === item.id;
            return (
              <Pressable
                key={`filter-${item.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() =>
                  setTabState({
                    ...tabState,
                    taskFilter: item.id,
                    doneExpanded:
                      item.id === "done" ? true : tabState.doneExpanded,
                  })
                }
                style={[
                  styles.filterPill,
                  active ? styles.filterPillActive : null,
                ]}
              >
                <Text
                  style={
                    active ? styles.pillTextAccent : styles.pillTextMuted
                  }
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View
          style={styles.columnsGrid}
          onLayout={(event) => {
            columnsGridOffsetYRef.current = event.nativeEvent.layout.y;
            flushPendingTaskScroll();
          }}
        >
          {visibleGroups.map((group) => {
            const isExpanded =
              !group.collapsible ||
              tabState.taskFilter === "done" ||
              tabState.doneExpanded;

            return (
              <View
                key={`col-${group.key}`}
                style={styles.columnCard}
                onLayout={(event) => {
                  columnOffsetYRef.current.set(
                    group.key,
                    event.nativeEvent.layout.y,
                  );
                  flushPendingTaskScroll();
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  disabled={!group.collapsible}
                  onPress={() => {
                    if (group.collapsible) {
                      setTabState({
                        ...tabState,
                        doneExpanded: !tabState.doneExpanded,
                      });
                    }
                  }}
                  style={styles.columnHeader}
                >
                  <Text style={styles.columnTitle}>
                    {group.title} ({group.items.length})
                  </Text>
                  {group.collapsible ? (
                    <Icon
                      name={isExpanded ? "ChevronDown" : "ChevronRight"}
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                  ) : null}
                </Pressable>

                {isExpanded ? (
                  group.items.length === 0 ? (
                    <Text style={styles.mutedText}>
                      {t("dashboard.columnEmpty")}
                    </Text>
                  ) : (
                    <View
                      style={styles.taskList}
                      onLayout={(event) => {
                        columnTaskListOffsetYRef.current.set(
                          group.key,
                          event.nativeEvent.layout.y,
                        );
                        flushPendingTaskScroll();
                      }}
                    >
                      {group.items.map((item) =>
                        renderTaskCard(item, group.key),
                      )}
                    </View>
                  )
                ) : null}
              </View>
            );
          })}
        </View>
      </View>
    );
  };

  if (activeRootResolution.status === "loading") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <Loading />
      </View>
    );
  }

  if (activeRootResolution.status === "error") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>
              {t("dashboard.loadErrorTitle")}
            </Text>
            <Text style={styles.errorText}>
              {activeRootResolution.error ?? "unknown error"}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setRootResolveNonce((n) => n + 1)}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={13}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("dashboard.retryAction")}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

  if (activeRootResolution.status === "unresolved") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
          <View style={styles.emptyCard}>
            <Icon
              name="ShieldAlert"
              size={22}
              color={theme.colors.statusWarning}
            />
            <Text style={styles.emptyTitle}>
              {t("dashboard.unresolvedRootTitle")}
            </Text>
            <Text style={styles.emptyBody}>
              {t("dashboard.unresolvedRootBody")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setRootResolveNonce((n) => n + 1)}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={13}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("dashboard.retryAction")}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

  if (snapshot.loading && !board) {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <Loading />
      </View>
    );
  }

  if (snapshot.error && !board) {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>
              {t("dashboard.loadErrorTitle")}
            </Text>
            <Text style={styles.errorText}>{snapshot.error}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void controller?.refreshFull()}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={13}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("dashboard.retryAction")}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

  const runStatusBadgeStyle =
    board?.status === "active"
      ? styles.pillAccent
      : board?.status === "completed"
        ? styles.pillSuccess
        : board?.status === "draining"
          ? styles.pillWarning
          : styles.pillMuted;

  const runStatusTextStyle =
    board?.status === "active"
      ? styles.pillTextAccent
      : board?.status === "completed"
        ? styles.pillTextSuccess
        : board?.status === "draining"
          ? styles.pillTextWarning
          : styles.pillTextMuted;

  const liveBadge = snapshot.needsResync
    ? {
        pillStyle: styles.pillDanger,
        textStyle: styles.pillTextDanger,
        label: t("dashboard.liveStale"),
      }
    : snapshot.subscriptionState === "disconnected"
      ? {
          pillStyle: styles.pillDanger,
          textStyle: styles.pillTextDanger,
          label: t("dashboard.liveDisconnected"),
        }
      : snapshot.subscriptionState === "reconnecting" ||
          snapshot.subscriptionState === "connecting"
        ? {
            pillStyle: styles.pillWarning,
            textStyle: styles.pillTextWarning,
            label: t("dashboard.liveReconnecting"),
          }
        : snapshot.syncing
          ? {
              pillStyle: styles.pillWarning,
              textStyle: styles.pillTextWarning,
              label: t("dashboard.liveSyncing"),
            }
          : snapshot.latestEventSeq > snapshot.consumedSeq ||
              snapshot.error !== null
            ? {
                pillStyle: styles.pillDanger,
                textStyle: styles.pillTextDanger,
                label: t("dashboard.liveStale"),
              }
            : snapshot.subscribed
              ? {
                  pillStyle: styles.pillSuccess,
                  textStyle: styles.pillTextSuccess,
                  label: t("dashboard.liveConnected"),
                }
              : {
                  pillStyle: styles.pillDanger,
                  textStyle: styles.pillTextDanger,
                  label: t("dashboard.liveDisconnected"),
                };

  const capacity = board?.authoritativeCapacity;
  const watchdog = board?.watchdog;

  return (
    <View
      ref={rootViewRef}
      collapsable={false}
      style={styles.screen}
      onLayout={handleLayout}
    >
      <ScrollView
        ref={scrollViewRef}
        style={styles.screen}
        contentContainerStyle={styles.content}
      >
        {/* Header Card */}
        <View style={styles.headerCard}>
          <View style={styles.headerTop}>
            <View style={styles.titleGroup}>
              <Icon
                icon={TEAM_MANAGER_ICON}
                size={18}
                color={theme.colors.foreground}
              />
              <View>
                <Text style={styles.titleText}>{t("dashboard.title")}</Text>
                <Text style={styles.subtitleText}>
                  {board
                    ? t("dashboard.subtitle", {
                        runId: board.runId,
                        revision: board.revision,
                        eventSeq: snapshot.consumedSeq,
                      })
                    : t("dashboard.subtitleNoRun")}
                </Text>
              </View>
            </View>

            <View style={styles.actionsRow}>
              {board ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDrawerOpen(true)}
                  style={styles.btn}
                >
                  <Icon
                    name="Activity"
                    size={12}
                    color={theme.colors.foreground}
                  />
                  <Text style={styles.btnText}>
                    {t("dashboard.openEventsAction", {
                      count: snapshot.events.length,
                    })}
                  </Text>
                </Pressable>
              ) : null}

              {snapshot.needsResync ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void controller?.refreshFull()}
                  style={[styles.btn, styles.btnPrimary]}
                >
                  <Icon
                    name="RefreshCw"
                    size={12}
                    color={theme.colors.accentForeground}
                  />
                  <Text style={styles.btnTextPrimary}>
                    {t("dashboard.resyncAction")}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                disabled={snapshot.syncing}
                onPress={() => void controller?.refreshFull()}
                style={[
                  styles.btn,
                  snapshot.syncing ? styles.btnDisabled : null,
                ]}
              >
                <Icon
                  name="RefreshCw"
                  size={12}
                  color={theme.colors.foreground}
                />
                <Text style={styles.btnText}>
                  {t("dashboard.refreshAction")}
                </Text>
              </Pressable>
            </View>
          </View>

          {board ? (
            <View style={styles.metaRow}>
              <View style={[styles.pill, runStatusBadgeStyle]}>
                <Text style={runStatusTextStyle}>
                  {t(getRunStatusLabelKey(board.status))}
                </Text>
              </View>

              <View style={[styles.pill, liveBadge.pillStyle]}>
                <Text style={liveBadge.textStyle}>{liveBadge.label}</Text>
              </View>

              {capacity ? (
                <View style={[styles.pill, styles.pillMuted]}>
                  <Text style={styles.pillTextMuted}>
                    {capacity.capacityKnown && capacity.totalCap !== null
                      ? t("dashboard.capacitySummary", {
                          running: capacity.totalRunning,
                          cap: capacity.totalCap,
                          reserved: capacity.totalReserved,
                          available: capacity.totalAvailableSlots,
                        })
                      : t("dashboard.capacityUnknown", {
                          running: capacity.totalRunning,
                          available: capacity.totalAvailableSlots,
                        })}
                  </Text>
                </View>
              ) : null}

              {watchdog &&
              (watchdog.errorCount > 0 || watchdog.warningCount > 0) ? (
                <View
                  style={[
                    styles.pill,
                    watchdog.errorCount > 0
                      ? styles.pillDanger
                      : styles.pillWarning,
                  ]}
                >
                  <Icon
                    name="AlertTriangle"
                    size={11}
                    color={
                      watchdog.errorCount > 0
                        ? theme.colors.statusDanger
                        : theme.colors.statusWarning
                    }
                  />
                  <Text
                    style={
                      watchdog.errorCount > 0
                        ? styles.pillTextDanger
                        : styles.pillTextWarning
                    }
                  >
                    {t("dashboard.watchdogSummary", {
                      errors: watchdog.errorCount,
                      warnings: watchdog.warningCount,
                    })}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Body */}
        {!board ? (
          <View style={styles.emptyCard}>
            <Icon
              name="Zap"
              size={22}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.emptyTitle}>{t("dashboard.emptyTitle")}</Text>
            <Text style={styles.emptyBody}>{t("dashboard.emptyBody")}</Text>
          </View>
        ) : layoutMode === "wide" ? (
          <View
            style={styles.wideSplit}
            onLayout={(event) => {
              wideSplitOffsetYRef.current = event.nativeEvent.layout.y;
              flushPendingTaskScroll();
            }}
          >
            <View
              style={styles.wideMain}
              onLayout={(event) => {
                wideMainOffsetYRef.current = event.nativeEvent.layout.y;
                flushPendingTaskScroll();
              }}
            >
              {renderTaskBoard(board)}
            </View>
            <View style={styles.wideRail}>
              <View accessibilityRole="tablist" style={styles.segmentBar}>
                <Pressable
                  accessibilityRole="tab"
                  accessibilityState={{
                    selected: tabState.sideRailTab === "collaboration",
                  }}
                  onPress={() =>
                    setTabState({ ...tabState, sideRailTab: "collaboration" })
                  }
                  style={[
                    styles.segmentBtn,
                    tabState.sideRailTab === "collaboration"
                      ? styles.segmentBtnActive
                      : null,
                  ]}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      tabState.sideRailTab === "collaboration"
                        ? styles.segmentTextActive
                        : null,
                    ]}
                  >
                    {t("dashboard.tabCollaboration")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="tab"
                  accessibilityState={{
                    selected: tabState.sideRailTab === "activity",
                  }}
                  onPress={() =>
                    setTabState({ ...tabState, sideRailTab: "activity" })
                  }
                  style={[
                    styles.segmentBtn,
                    tabState.sideRailTab === "activity"
                      ? styles.segmentBtnActive
                      : null,
                  ]}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      tabState.sideRailTab === "activity"
                        ? styles.segmentTextActive
                        : null,
                    ]}
                  >
                    {t("dashboard.tabActivity")} ({snapshot.events.length})
                  </Text>
                </Pressable>
              </View>

              {tabState.sideRailTab === "collaboration" ? (
                <SwarmCollaborationView
                  board={board}
                  currentWorkspaceId={workspaceId}
                  agentLabelById={agentLabelById}
                  agentDisplayPartsById={agentDisplayPartsById}
                  focusedContract={focusedContract}
                  navigation={navCapabilities}
                  theme={theme}
                  onJumpToTask={handleJumpToTask}
                  onToast={showInfoToast}
                />
              ) : (
                <View style={styles.railCard}>
                  <SwarmEventFeed
                    events={snapshot.filteredEvents}
                    totalEventCount={snapshot.events.length}
                    filter={snapshot.filter}
                    evictedThroughSeq={snapshot.evictedThroughSeq}
                    needsResync={snapshot.needsResync}
                    hasMoreOlder={snapshot.hasMoreOlder}
                    loadingOlder={snapshot.loadingOlder}
                    agentLabelById={agentLabelById}
                    agentDisplayPartsById={agentDisplayPartsById}
                    theme={theme}
                    embedded={true}
                    onChangeFilter={(next) => controller?.setFilter(next)}
                    onLoadOlder={() => void controller?.loadOlder()}
                    onResync={() => void controller?.refreshFull()}
                    onJumpToTask={handleJumpToTask}
                  />
                </View>
              )}
            </View>
          </View>
        ) : (
          <>
            <View accessibilityRole="tablist" style={styles.segmentBar}>
              {(
                [
                  { id: "board" as SwarmDashboardTab, label: t("dashboard.tabBoard") },
                  {
                    id: "collaboration" as SwarmDashboardTab,
                    label: t("dashboard.tabCollaboration"),
                  },
                  {
                    id: "activity" as SwarmDashboardTab,
                    label: `${t("dashboard.tabActivity")} (${snapshot.events.length})`,
                  },
                ] as const
              ).map((item) => {
                const selected = tabState.activeTab === item.id;
                return (
                  <Pressable
                    key={`tab-${item.id}`}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    onPress={() =>
                      setTabState({ ...tabState, activeTab: item.id })
                    }
                    style={[
                      styles.segmentBtn,
                      selected ? styles.segmentBtnActive : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.segmentText,
                        selected ? styles.segmentTextActive : null,
                      ]}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {tabState.activeTab === "board" ? (
              renderTaskBoard(board)
            ) : tabState.activeTab === "collaboration" ? (
              <SwarmCollaborationView
                board={board}
                currentWorkspaceId={workspaceId}
                agentLabelById={agentLabelById}
                agentDisplayPartsById={agentDisplayPartsById}
                focusedContract={focusedContract}
                navigation={navCapabilities}
                theme={theme}
                onJumpToTask={handleJumpToTask}
                onToast={showInfoToast}
              />
            ) : (
              <View style={styles.railCard}>
                <SwarmEventFeed
                  events={snapshot.filteredEvents}
                  totalEventCount={snapshot.events.length}
                  filter={snapshot.filter}
                  evictedThroughSeq={snapshot.evictedThroughSeq}
                  needsResync={snapshot.needsResync}
                  hasMoreOlder={snapshot.hasMoreOlder}
                  loadingOlder={snapshot.loadingOlder}
                  agentLabelById={agentLabelById}
                  agentDisplayPartsById={agentDisplayPartsById}
                  theme={theme}
                  embedded={true}
                  onChangeFilter={(next) => controller?.setFilter(next)}
                  onLoadOlder={() => void controller?.loadOlder()}
                  onResync={() => void controller?.refreshFull()}
                  onJumpToTask={handleJumpToTask}
                />
              </View>
            )}
          </>
        )}
      </ScrollView>

      <SwarmEventDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        events={snapshot.filteredEvents}
        totalEventCount={snapshot.events.length}
        filter={snapshot.filter}
        evictedThroughSeq={snapshot.evictedThroughSeq}
        needsResync={snapshot.needsResync}
        hasMoreOlder={snapshot.hasMoreOlder}
        loadingOlder={snapshot.loadingOlder}
        agentLabelById={agentLabelById}
        agentDisplayPartsById={agentDisplayPartsById}
        theme={theme}
        onChangeFilter={(next) => controller?.setFilter(next)}
        onLoadOlder={() => void controller?.loadOlder()}
        onResync={() => void controller?.refreshFull()}
        onJumpToTask={handleJumpToTask}
      />
    </View>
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
