import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  useAgent,
  useAgents,
  useRpc,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
  type PluginSurfaceProps,
  type PluginWorkspaceLayoutState,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import {
  archiveStaleSubagentsRpc,
  clearSessionOverridesRpc,
  getWorkspaceTeamStateRpc,
  setSessionTeamModeRpc,
  setSessionTitleManagementRpc,
  type ArchiveStaleSubagentsOutput,
  type ResolvedMemberSummary,
  type ResolvedModelSpec,
  type SessionKind,
  type WorkspaceTeamAgent,
  type WorkspaceTeamStateOutput,
} from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import {
  resolveSessionIdentity,
  type SessionIdentity,
} from "../shared/policy.ts";
import {
  AUTO_PROVIDER,
  formatProviderModel,
  getMemberMaxConcurrency,
  getMemberModelSpecs,
  METADATA_KEYS,
  PARENT_AGENT_ID_LABEL,
  type TeamMember,
} from "../shared/settings.ts";
import {
  buildSwarmModeTogglePatch,
  resolveSwarmModeState,
} from "../shared/swarm-mode.ts";
import { messages } from "./messages.ts";
import {
  notifySessionStateRefresh,
  runWithSessionActionLock,
  subscribeSessionStateRefresh,
  useIsSessionActionLocked,
} from "./session-action-lock.ts";
import {
  getParallelBadgePalette,
  getPoolBadgePalette,
  getSwarmBadgePalette,
  getWorktreeBadgePalette,
  ModelPoolPillsList,
} from "./model-spec-pills.tsx";
import {
  buildAgentDisplaySignature,
  buildPanelActionScopeKey,
  buildPanelAgentGroupKey,
  classifyResponsiveWidth,
  classifySessionTitleMutationFeedback,
  createPanelActionScopeGuard,
  createScopedPanelLoader,
  createWorkspaceQueuePoller,
  deriveAgentQueueBadge,
  derivePanelMemberConcurrencyView,
  deriveSessionModeSegment,
  deriveSessionTitlePanelView,
  deriveSwarmBannerView,
  describeAgentQueueBadge,
  formatSwarmRemainingTime,
  isPanelTabVisible,
  planSwarmCountdownSchedule,
  resolveEffectiveParentAgentId,
  resolveSwarmTimerTickNowMs,
  shouldPollWorkspaceMessageQueues,
  shouldRunSwarmCountdownTimer,
  subscribeSwarmVisibilityRefresh,
  type AgentQueueBadge,
  type PanelActionScopeGuard,
  type ScopedPanelLoader,
  type SessionModeSegment,
  type WorkspaceQueuePoller,
  type WorkspaceQueuePollOutcome,
} from "./settings-layout-model.ts";
import {
  openPluginSettings,
  patchTeamSettings,
  useTeamSettingsStore,
} from "./settings-store.ts";
import {
  classifyArchiveStaleOutcome,
  collectLocalCommanderIds,
  computeRoleSlotCounts,
  formatSessionOverrideTarget,
  formatWorktreeShortPath,
  groupPanelSubagents,
  hasEligibleBusyQueueMembers,
  localizeModeLabel,
  localizeThinkingLabel,
  updateWorkspaceOverride,
} from "./team-state.ts";

type Str = string;
type Bool = boolean;
type NullableStr = Str | null;
type NullableState = WorkspaceTeamStateOutput | null;

const PANEL_REFRESH_DEBOUNCE_MS = 250;

const TITLE_CAPABILITY_REASON_KEYS = {
  "server-id-unavailable": "panel.sessionTitle.reasons.server-id-unavailable",
  "host-mismatch": "panel.sessionTitle.reasons.host-mismatch",
  "cli-unavailable": "panel.sessionTitle.reasons.cli-unavailable",
  "cli-timeout": "panel.sessionTitle.reasons.cli-timeout",
  "invalid-response": "panel.sessionTitle.reasons.invalid-response",
  aborted: "panel.sessionTitle.reasons.aborted",
  "cli-failed": "panel.sessionTitle.reasons.cli-failed",
} as const;

type TitleCapabilityReasonKey = keyof typeof TITLE_CAPABILITY_REASON_KEYS;

interface TeamPanelViewProps {
  readonly workspaceId: Str;
  readonly tabId?: Str;
  readonly agentId?: Str;
  readonly agentStatus?: Str | null;
  readonly agentDisplaySignature?: Str | null;
  readonly sessionIdentity?: SessionIdentity | null;
  readonly isCommanderSession?: Bool | null;
  readonly sessionTeamOverride?: Bool | null;
  readonly revision: number;
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
  readonly navigation: PluginSurfaceProps["navigation"];
}

function usePanelTabVisible(workspaceId: Str, tabId?: Str): Bool {
  const selectVisible = useCallback(
    (layoutState: PluginWorkspaceLayoutState) =>
      isPanelTabVisible(layoutState, tabId),
    [tabId],
  );
  if (typeof useWorkspaceLayout !== "function") {
    return false;
  }
  try {
    return useWorkspaceLayout(workspaceId, selectVisible);
  } catch {
    return false;
  }
}

function shallowEqualSessionIdentity(
  left: SessionIdentity | null,
  right: SessionIdentity | null,
): Bool {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind &&
    left.isCommander === right.isCommander &&
    left.isNestedCommander === right.isNestedCommander &&
    left.parentAgentId === right.parentAgentId &&
    left.parentServerId === right.parentServerId &&
    left.roleId === right.roleId &&
    left.roleSource === right.roleSource &&
    left.commanderSource === right.commanderSource &&
    left.conflictReason === right.conflictReason &&
    left.protectedFromParentArchive === right.protectedFromParentArchive
  );
}

function getStatusColor(
  status: Str,
  colors: PluginSurfaceProps["theme"]["colors"],
): Str {
  if (status === "running") return colors.accent;
  if (status === "idle") return colors.statusSuccess;
  if (status === "initializing") return colors.statusWarning;
  if (status === "error") return colors.statusDanger;
  return colors.foregroundMuted;
}

function getStatusLabelKey(
  status: Str,
):
  | "panel.agentStatuses.initializing"
  | "panel.agentStatuses.idle"
  | "panel.agentStatuses.running"
  | "panel.agentStatuses.error"
  | "panel.agentStatuses.closed" {
  if (status === "initializing") return "panel.agentStatuses.initializing";
  if (status === "idle") return "panel.agentStatuses.idle";
  if (status === "running") return "panel.agentStatuses.running";
  if (status === "error") return "panel.agentStatuses.error";
  return "panel.agentStatuses.closed";
}

function getSourceLabelKey(
  source: WorkspaceTeamStateOutput["decisionSource"],
):
  | "panel.sources.agent-metadata"
  | "panel.sources.workspace-override"
  | "panel.sources.excluded-directory"
  | "panel.sources.global-default" {
  if (source === "agent-metadata") return "panel.sources.agent-metadata";
  if (source === "workspace-override") return "panel.sources.workspace-override";
  if (source === "excluded-directory") return "panel.sources.excluded-directory";
  return "panel.sources.global-default";
}

function getPanelMemberPoolSpecs(
  member: TeamMember,
  resolved: ResolvedMemberSummary | undefined,
): ResolvedModelSpec[] {
  if (resolved && resolved.poolModels.length > 0) {
    return resolved.poolModels;
  }
  if (resolved && resolved.provider && resolved.provider !== AUTO_PROVIDER) {
    return [
      {
        provider: resolved.provider,
        model: resolved.model,
        thinkingOptionId: resolved.thinkingOptionId,
        modeId: resolved.modeId,
        features: resolved.features,
      },
    ];
  }
  if (member.provider !== AUTO_PROVIDER) {
    return getMemberModelSpecs(member);
  }
  return [];
}

function TeamPanelView({
  workspaceId,
  tabId,
  agentId,
  agentStatus,
  agentDisplaySignature,
  sessionIdentity,
  isCommanderSession,
  sessionTeamOverride,
  revision,
  theme,
  layout,
  navigation,
}: TeamPanelViewProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const fetchTeamState = useRpc(getWorkspaceTeamStateRpc);
  const setSessionTeamMode = useRpc(setSessionTeamModeRpc);
  const clearSessionOverrides = useRpc(clearSessionOverridesRpc);
  const archiveStaleSubagents = useRpc(archiveStaleSubagentsRpc);
  const setSessionTitleManagement = useRpc(setSessionTitleManagementRpc);
  const { values: storeSettingsValues, revision: settingsRevision } =
    useTeamSettingsStore();

  const workspaceName = useWorkspace(
    workspaceId,
    (workspace) => workspace.title || workspace.name,
  );
  const workspaceDirectory = useWorkspace(
    workspaceId,
    (workspace) => workspace.directory,
  );

  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  const [state, setState] = useState<NullableState>(null);
  const [loading, setLoading] = useState<Bool>(true);
  const [refreshing, setRefreshing] = useState<Bool>(false);
  const [error, setError] = useState<NullableStr>(null);
  const [busyAction, setBusyAction] = useState<Bool>(false);
  const [archivingStale, setArchivingStale] = useState<Bool>(false);
  const archivingStaleRef = useRef<Bool>(false);
  const [titleAuthBusy, setTitleAuthBusy] = useState<Bool>(false);
  const titleAuthBusyRef = useRef<Bool>(false);
  const [swarmToggling, setSwarmToggling] = useState<Bool>(false);
  const swarmTogglingRef = useRef<Bool>(false);
  const [swarmNowMs, setSwarmNowMs] = useState<number>(() => Date.now());
  const [rosterOpen, setRosterOpen] = useState<Bool>(false);
  const [moreInfoOpen, setMoreInfoOpen] = useState<Bool>(false);
  const panelVisible = usePanelTabVisible(workspaceId, tabId);
  const currentScopeKey = `${workspaceId}:${agentId ?? ""}`;
  const stateRef = useRef<NullableState>(null);
  stateRef.current = state;
  const scopeKeyRef = useRef<Str>("");
  const pollerRef = useRef<WorkspaceQueuePoller | null>(null);
  const actionScopeGuardRef = useRef<PanelActionScopeGuard | null>(null);
  if (!actionScopeGuardRef.current) {
    actionScopeGuardRef.current = createPanelActionScopeGuard(
      buildPanelActionScopeKey(workspaceId, agentId, null),
    );
  }
  const loaderRef = useRef<ScopedPanelLoader<WorkspaceTeamStateOutput> | null>(
    null,
  );
  if (!loaderRef.current) {
    loaderRef.current = createScopedPanelLoader<WorkspaceTeamStateOutput>(
      currentScopeKey,
      {
        onState: (next) => {
          stateRef.current = next;
          setState(next);
        },
        onLoadingChange: (nextLoading) => {
          setLoading(nextLoading);
        },
        onRefreshingChange: (nextRefreshing) => {
          setRefreshing(nextRefreshing);
        },
        onErrorChange: (nextError) => {
          setError(nextError);
        },
        onExternalSuccess: () => {
          pollerRef.current?.noteExternalSuccess();
        },
      },
    );
  }
  loaderRef.current.syncActiveScope(currentScopeKey);

  const handlePanelLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setPanelWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    }
  }, []);

  const widthTier = useMemo(
    () => classifyResponsiveWidth(panelWidth, layout.compact),
    [panelWidth, layout.compact],
  );
  const isNarrow = widthTier === "narrow";

  useEffect(() => {
    loaderRef.current?.setMounted(true);
    actionScopeGuardRef.current?.setMounted(true);
    return () => {
      loaderRef.current?.setMounted(false);
      actionScopeGuardRef.current?.setMounted(false);
    };
  }, []);

  const currentAgentRecord = useMemo(
    () =>
      agentId && state
        ? (state.agents.find((item) => item.agentId === agentId) ?? null)
        : null,
    [agentId, state],
  );

  const effectiveSessionKind = useMemo<SessionKind | null>(() => {
    if (!agentId) return null;
    if (currentAgentRecord?.sessionKind) {
      return currentAgentRecord.sessionKind;
    }
    if (sessionIdentity) {
      return sessionIdentity.kind;
    }
    if (currentAgentRecord) {
      if (currentAgentRecord.background) return "background";
      if (currentAgentRecord.isCommander) {
        return currentAgentRecord.parentAgentId
          ? "nested-commander"
          : "root-commander";
      }
      return currentAgentRecord.roleId ? "team-member" : "unmanaged-child";
    }
    return null;
  }, [agentId, currentAgentRecord, sessionIdentity]);

  const effectiveIsCommander = useMemo<Bool | null>(() => {
    if (!agentId) return null;
    if (currentAgentRecord) return currentAgentRecord.isCommander;
    if (sessionIdentity) return sessionIdentity.isCommander;
    return isCommanderSession ?? null;
  }, [agentId, currentAgentRecord, sessionIdentity, isCommanderSession]);

  const effectiveConflictReason =
    currentAgentRecord?.conflictReason ??
    sessionIdentity?.conflictReason ??
    null;

  const effectiveCommanderSource =
    currentAgentRecord?.commanderSource ??
    sessionIdentity?.commanderSource ??
    null;

  const effectiveProtectedFromParentArchive =
    currentAgentRecord?.protectedFromParentArchive ??
    sessionIdentity?.protectedFromParentArchive ??
    false;

  const effectiveParentAgentId = resolveEffectiveParentAgentId(
    currentAgentRecord,
    sessionIdentity,
  );

  const effectiveRoleId =
    currentAgentRecord?.roleId ?? sessionIdentity?.roleId ?? null;

  const targetCommanderId =
    agentId && effectiveIsCommander === true
      ? agentId
      : !agentId
        ? (state?.activeCommanderId ?? null)
        : null;

  const currentActionScopeKey = buildPanelActionScopeKey(
    workspaceId,
    agentId,
    targetCommanderId,
  );
  actionScopeGuardRef.current?.syncActionScope(currentActionScopeKey);
  const currentActionScopeGeneration =
    actionScopeGuardRef.current?.getSnapshot().generation ?? 0;

  const prevActionScopeGenerationRef = useRef<number>(
    currentActionScopeGeneration,
  );
  useEffect(() => {
    if (prevActionScopeGenerationRef.current === currentActionScopeGeneration) {
      return;
    }
    prevActionScopeGenerationRef.current = currentActionScopeGeneration;
    archivingStaleRef.current = false;
    titleAuthBusyRef.current = false;
    swarmTogglingRef.current = false;
    setBusyAction(false);
    setArchivingStale(false);
    setTitleAuthBusy(false);
    setSwarmToggling(false);
  }, [currentActionScopeGeneration]);

  const workspaceCommanderQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        agent.workspaceId === workspaceId &&
        resolveSessionIdentity(agent).isCommander,
    }),
    [workspaceId],
  );
  const workspaceCommanderRefs = useAgents(workspaceCommanderQuery);

  const trackedCommanderIdsKey = useMemo(
    () =>
      collectLocalCommanderIds({
        workspaceId,
        agentId,
        isAgentCommander: effectiveIsCommander,
        currentAgentRecord,
        activeCommanderId: state?.activeCommanderId ?? null,
        workspaceCommanderIds: workspaceCommanderRefs.map((ref) => ref.id),
        agents: state?.agents,
      }).join(","),
    [
      workspaceId,
      agentId,
      effectiveIsCommander,
      currentAgentRecord,
      state?.activeCommanderId,
      state?.agents,
      workspaceCommanderRefs,
    ],
  );

  const trackedCommanderIdSet = useMemo(
    () =>
      new Set(trackedCommanderIdsKey ? trackedCommanderIdsKey.split(",") : []),
    [trackedCommanderIdsKey],
  );

  const panelAgentsQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) => {
        if (agent.workspaceId === workspaceId) return true;
        const parentId =
          agent.labels?.[PARENT_AGENT_ID_LABEL]?.trim() ||
          agent.parentAgentId?.trim() ||
          "";
        return Boolean(parentId && trackedCommanderIdSet.has(parentId));
      },
      groupBy: (agent: PluginAgentSnapshot) => buildPanelAgentGroupKey(agent),
    }),
    [workspaceId, trackedCommanderIdSet],
  );
  const panelAgentGroups = useAgents(panelAgentsQuery);
  const panelAgentsSignature = useMemo(
    () =>
      panelAgentGroups
        .map((group) => group.key)
        .sort()
        .join(","),
    [panelAgentGroups],
  );

  const isCurrentScope = useCallback(
    (expectedScopeKey: Str): Bool =>
      Boolean(loaderRef.current?.isScopeActive(expectedScopeKey)),
    [],
  );

  const loadState = useCallback(
    async (options?: {
      readonly silent?: Bool;
      readonly source?: "manual" | "auto" | "poll";
    }): Promise<WorkspaceQueuePollOutcome> => {
      const loader = loaderRef.current;
      if (!loader) return "skipped";
      const expectedScope = `${workspaceId}:${agentId ?? ""}`;
      return loader.load(
        expectedScope,
        () =>
          fetchTeamState({
            workspaceId,
            agentId,
            cwd: workspaceDirectory ?? undefined,
          }),
        options,
      );
    },
    [fetchTeamState, workspaceId, agentId, workspaceDirectory],
  );

  const loadStateRef = useRef(loadState);
  loadStateRef.current = loadState;

  useEffect(() => {
    const poller = createWorkspaceQueuePoller({
      runSilentRefresh: () =>
        loadStateRef.current({ silent: true, source: "poll" }),
    });
    pollerRef.current = poller;
    return () => {
      poller.dispose();
      pollerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const scopeKey = `${workspaceId}:${agentId ?? ""}`;
    const scopeChanged = scopeKeyRef.current !== scopeKey;
    scopeKeyRef.current = scopeKey;

    if (scopeChanged) {
      pollerRef.current?.resetScope();
      archivingStaleRef.current = false;
      titleAuthBusyRef.current = false;
      swarmTogglingRef.current = false;
      setBusyAction(false);
      setArchivingStale(false);
      setTitleAuthBusy(false);
      setSwarmToggling(false);
      loaderRef.current?.switchScope(scopeKey);
      void loadState({ silent: false, source: "auto" });
      return;
    }

    const timer = setTimeout(() => {
      void loadState({ silent: true, source: "auto" });
    }, PANEL_REFRESH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [
    loadState,
    workspaceId,
    agentId,
    revision,
    settingsRevision,
    panelAgentsSignature,
    agentDisplaySignature,
  ]);

  const hasEligibleBusyMembers = useMemo(
    () => hasEligibleBusyQueueMembers(state, agentId),
    [state, agentId],
  );
  const shouldPollQueues = shouldPollWorkspaceMessageQueues({
    visible: panelVisible,
    effectiveEnabled: Boolean(state?.effectiveEnabled),
    hasEligibleBusyMembers,
  });

  useEffect(() => {
    pollerRef.current?.setActive(shouldPollQueues);
  }, [shouldPollQueues, currentScopeKey]);

  const rawSwarmSource = state?.swarmMode ?? storeSettingsValues.swarmMode;
  useEffect(() => {
    if (panelVisible) {
      setSwarmNowMs(Date.now());
    }
  }, [rawSwarmSource, panelVisible]);

  useEffect(() => {
    if (!panelVisible) return;
    return subscribeSwarmVisibilityRefresh(() => {
      setSwarmNowMs(Date.now());
    });
  }, [panelVisible]);

  const swarmBanner = useMemo(
    () => deriveSwarmBannerView(rawSwarmSource, swarmNowMs),
    [rawSwarmSource, swarmNowMs],
  );
  const resolvedSwarmState = useMemo(
    () => resolveSwarmModeState(rawSwarmSource, swarmNowMs),
    [rawSwarmSource, swarmNowMs],
  );
  const shouldRunSwarmTimer = shouldRunSwarmCountdownTimer(
    swarmBanner,
    panelVisible,
  );
  const swarmExpiresAtMs = swarmBanner.expiresAt;
  useEffect(() => {
    const plan = planSwarmCountdownSchedule({
      active: shouldRunSwarmTimer,
      expiresAt: swarmExpiresAtMs,
      isVisible: panelVisible,
    });
    if (plan.action === "refresh_now") {
      setSwarmNowMs(plan.nowMs);
      return;
    }
    if (plan.action !== "schedule" || plan.delayMs === null) {
      return;
    }
    const timer = setTimeout(() => {
      setSwarmNowMs(
        resolveSwarmTimerTickNowMs({
          actualNowMs: Date.now(),
          expiresAt: swarmExpiresAtMs,
          isFinalDeadlineTick: plan.isFinalDeadlineTick,
        }),
      );
    }, plan.delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [shouldRunSwarmTimer, swarmExpiresAtMs, panelVisible, swarmNowMs]);

  const handleToggleSwarmMode = useCallback(
    async (nextEnabled: Bool) => {
      if (swarmTogglingRef.current) return;
      const guard = actionScopeGuardRef.current;
      if (!guard) return;
      const actionToken = guard.captureToken(currentActionScopeKey);
      const loaderScopeKey = currentScopeKey;
      await guard.runScopedAction(actionToken, {
        onStart: () => {
          swarmTogglingRef.current = true;
          setSwarmToggling(true);
        },
        execute: () =>
          patchTeamSettings((current) => ({
            swarmMode: buildSwarmModeTogglePatch(
              current.swarmMode,
              nextEnabled,
              { nowMs: Date.now() },
            ),
          })),
        onScopedSuccess: async (ok) => {
          if (ok) {
            setSwarmNowMs(Date.now());
            toast.show(
              nextEnabled
                ? t("panel.swarm.enabledToast")
                : t("panel.swarm.disabledToast"),
              { variant: "success" },
            );
            if (
              guard.isTokenActive(actionToken) &&
              isCurrentScope(loaderScopeKey)
            ) {
              await loadState({ silent: true });
            }
          } else {
            toast.error(
              t("panel.swarm.failedToast", {
                error: t("settings.general.reloadIdleSessionsFallbackError"),
              }),
            );
          }
        },
        onScopedError: (err) => {
          toast.error(
            t("panel.swarm.failedToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        },
        onScopedFinally: () => {
          swarmTogglingRef.current = false;
          setSwarmToggling(false);
        },
      });
    },
    [currentActionScopeKey, currentScopeKey, isCurrentScope, loadState, toast, t],
  );

  const lockTargetAgentId = agentId ?? targetCommanderId;
  const sessionActionLocked = useIsSessionActionLocked(lockTargetAgentId);
  const isBusyAction = busyAction || sessionActionLocked;

  useEffect(() => {
    const guard = actionScopeGuardRef.current;
    if (!lockTargetAgentId || !guard) return;
    const expectedActionToken = guard.captureToken(currentActionScopeKey);
    const expectedLoaderScopeKey = currentScopeKey;
    return subscribeSessionStateRefresh(lockTargetAgentId, () => {
      if (
        guard.isTokenActive(expectedActionToken) &&
        isCurrentScope(expectedLoaderScopeKey)
      ) {
        void loadState({ silent: true });
      }
    });
  }, [
    lockTargetAgentId,
    currentActionScopeKey,
    currentActionScopeGeneration,
    currentScopeKey,
    isCurrentScope,
    loadState,
  ]);

  const effectiveAgentStatus = useMemo(() => {
    if (agentStatus) return agentStatus;
    if (!agentId || !state) return null;
    return state.agents.find((item) => item.agentId === agentId)?.status ?? null;
  }, [agentStatus, agentId, state]);

  const canReloadSession = effectiveAgentStatus === "idle";

  const canArchiveStaleForCommander = useMemo(() => {
    const trimmedId = agentId?.trim();
    if (!trimmedId) return false;
    return effectiveIsCommander === true;
  }, [agentId, effectiveIsCommander]);

  // Strict security boundary: NEVER falls back to state.activeCommanderId.
  const titleAuthView = useMemo(
    () =>
      deriveSessionTitlePanelView({
        agentId,
        isCommanderSession: effectiveIsCommander,
        sessionKind: effectiveSessionKind,
        agentStatus: effectiveAgentStatus,
        effectiveEnabled: Boolean(state?.effectiveEnabled),
        summary: state?.sessionTitleManagement ?? null,
      }),
    [
      agentId,
      effectiveIsCommander,
      effectiveSessionKind,
      effectiveAgentStatus,
      state?.effectiveEnabled,
      state?.sessionTitleManagement,
    ],
  );

  const workspaceOverrideEnabled =
    storeSettingsValues.workspaceOverrides[workspaceId]?.enabled ?? null;
  const activeModeSegment: SessionModeSegment = useMemo(
    () =>
      deriveSessionModeSegment(
        agentId ? sessionTeamOverride : workspaceOverrideEnabled,
      ),
    [agentId, sessionTeamOverride, workspaceOverrideEnabled],
  );

  const handleSessionMetadata = useCallback(
    async (enabled: Bool | null) => {
      if (!agentId || effectiveIsCommander !== true) return;
      const guard = actionScopeGuardRef.current;
      if (!guard) return;
      const actionToken = guard.captureToken(currentActionScopeKey);
      const loaderScopeKey = currentScopeKey;
      await runWithSessionActionLock(agentId, async () => {
        await guard.runScopedAction(actionToken, {
          onStart: () => setBusyAction(true),
          execute: () =>
            setSessionTeamMode(
              enabled === null
                ? { agentId, action: "auto" }
                : enabled === false
                  ? { agentId, action: "off" }
                  : {
                      agentId,
                      action: "preset",
                      presetId:
                        stateRef.current?.activePresetId ??
                        storeSettingsValues.defaultPresetId,
                    },
            ),
          onAlwaysAfterSuccess: () => {
            notifySessionStateRefresh(agentId);
          },
          onScopedSuccess: async (result) => {
            if (!result.ok) {
              toast.error(
                t("composer.modeUpdateFailedToast", {
                  error:
                    result.error ??
                    t("settings.general.reloadIdleSessionsFallbackError"),
                }),
              );
              if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
                await loadState({ silent: true });
              }
              return;
            }
            toast.show(
              result.reloaded
                ? t("composer.modeSavedReloadedToast")
                : t("composer.modeSavedPendingReloadToast"),
              { variant: result.reloaded ? "success" : "info" },
            );
            if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
              await loadState({ silent: true });
            }
          },
          onAlwaysAfterError: () => {
            notifySessionStateRefresh(agentId);
          },
          onScopedError: (err) => {
            toast.error(
              t("panel.actionFailedToast", {
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          },
          onScopedFinally: () => setBusyAction(false),
        });
      });
    },
    [
      agentId,
      currentActionScopeKey,
      currentScopeKey,
      effectiveIsCommander,
      isCurrentScope,
      setSessionTeamMode,
      storeSettingsValues.defaultPresetId,
      toast,
      t,
      loadState,
    ],
  );

  const handlePromoteNestedCommander = useCallback(async () => {
    if (!agentId) return;
    const guard = actionScopeGuardRef.current;
    if (!guard) return;
    const actionToken = guard.captureToken(currentActionScopeKey);
    const loaderScopeKey = currentScopeKey;
    await runWithSessionActionLock(agentId, async () => {
      await guard.runScopedAction(actionToken, {
        onStart: () => setBusyAction(true),
        execute: () =>
          setSessionTeamMode({
            agentId,
            action: "enable_nested_commander",
            presetId:
              stateRef.current?.activePresetId ??
              storeSettingsValues.defaultPresetId,
          }),
        onAlwaysAfterSuccess: () => {
          notifySessionStateRefresh(agentId);
        },
        onScopedSuccess: async (result) => {
          if (!result.ok) {
            toast.error(
              t("composer.modeUpdateFailedToast", {
                error:
                  result.error ??
                  t("settings.general.reloadIdleSessionsFallbackError"),
              }),
            );
            if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
              await loadState({ silent: true });
            }
            return;
          }
          toast.show(
            result.reloaded
              ? t("composer.modeSavedReloadedToast")
              : t("composer.modeSavedPendingReloadToast"),
            { variant: result.reloaded ? "success" : "info" },
          );
          if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
            await loadState({ silent: true });
          }
        },
        onAlwaysAfterError: () => {
          notifySessionStateRefresh(agentId);
        },
        onScopedError: (err) => {
          toast.error(
            t("panel.actionFailedToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        },
        onScopedFinally: () => setBusyAction(false),
      });
    });
  }, [
    agentId,
    currentActionScopeKey,
    currentScopeKey,
    isCurrentScope,
    setSessionTeamMode,
    storeSettingsValues.defaultPresetId,
    toast,
    t,
    loadState,
  ]);

  const handleDemoteNestedCommander = useCallback(async () => {
    if (!agentId || effectiveCommanderSource === "label") return;
    const guard = actionScopeGuardRef.current;
    if (!guard) return;
    const actionToken = guard.captureToken(currentActionScopeKey);
    const loaderScopeKey = currentScopeKey;
    await runWithSessionActionLock(agentId, async () => {
      await guard.runScopedAction(actionToken, {
        onStart: () => setBusyAction(true),
        execute: () =>
          setSessionTeamMode({
            agentId,
            action: "disable_nested_commander",
          }),
        onAlwaysAfterSuccess: () => {
          notifySessionStateRefresh(agentId);
        },
        onScopedSuccess: async (result) => {
          if (!result.ok) {
            if (result.reason === "label-managed") {
              toast.error(t("composer.labelManagedBlockedToast"));
            } else {
              toast.error(
                t("composer.modeUpdateFailedToast", {
                  error:
                    result.error ??
                    t("settings.general.reloadIdleSessionsFallbackError"),
                }),
              );
            }
            if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
              await loadState({ silent: true });
            }
            return;
          }
          toast.show(
            result.reloaded
              ? t("composer.modeSavedReloadedToast")
              : t("composer.modeSavedPendingReloadToast"),
            { variant: result.reloaded ? "success" : "info" },
          );
          if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
            await loadState({ silent: true });
          }
        },
        onAlwaysAfterError: () => {
          notifySessionStateRefresh(agentId);
        },
        onScopedError: (err) => {
          toast.error(
            t("panel.actionFailedToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        },
        onScopedFinally: () => setBusyAction(false),
      });
    });
  }, [
    agentId,
    currentActionScopeKey,
    currentScopeKey,
    effectiveCommanderSource,
    isCurrentScope,
    setSessionTeamMode,
    toast,
    t,
    loadState,
  ]);

  const handleSetSessionTitleManagement = useCallback(
    async (enabled: Bool) => {
      const explicitAgentId = agentId?.trim();
      if (
        !explicitAgentId ||
        !titleAuthView.visible ||
        titleAuthBusyRef.current
      ) {
        return;
      }
      const guard = actionScopeGuardRef.current;
      if (!guard) return;
      const actionToken = guard.captureToken(currentActionScopeKey);
      const loaderScopeKey = currentScopeKey;
      await runWithSessionActionLock(explicitAgentId, async () => {
        await guard.runScopedAction(actionToken, {
          onStart: () => {
            titleAuthBusyRef.current = true;
            setTitleAuthBusy(true);
          },
          execute: () =>
            setSessionTitleManagement({
              agentId: explicitAgentId,
              enabled,
            }),
          onAlwaysAfterSuccess: () => {
            notifySessionStateRefresh(explicitAgentId);
          },
          onScopedSuccess: async (result) => {
            const feedback = classifySessionTitleMutationFeedback(
              enabled,
              result,
            );
            if (feedback.variant === "error") {
              toast.error(
                t("panel.sessionTitle.failedToast", {
                  error:
                    feedback.error ??
                    t("settings.general.reloadIdleSessionsFallbackError"),
                }),
              );
              return;
            }
            const toastKey =
              feedback.kind === "enabled-reloaded"
                ? "panel.sessionTitle.enabledReloadedToast"
                : feedback.kind === "enabled-pending-reload"
                  ? "panel.sessionTitle.enabledPendingReloadToast"
                  : feedback.kind === "disabled-reloaded"
                    ? "panel.sessionTitle.disabledReloadedToast"
                    : "panel.sessionTitle.disabledPendingReloadToast";
            toast.show(t(toastKey), { variant: feedback.variant });
            if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
              await loadState({ silent: true });
            }
          },
          onAlwaysAfterError: () => {
            notifySessionStateRefresh(explicitAgentId);
          },
          onScopedError: (err) => {
            toast.error(
              t("panel.sessionTitle.failedToast", {
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          },
          onScopedFinally: () => {
            titleAuthBusyRef.current = false;
            setTitleAuthBusy(false);
          },
        });
      });
    },
    [
      agentId,
      currentActionScopeKey,
      currentScopeKey,
      isCurrentScope,
      titleAuthView.visible,
      setSessionTitleManagement,
      toast,
      t,
      loadState,
    ],
  );

  const handleReloadSession = useCallback(async () => {
    if (!agentId || !canReloadSession) return;
    const guard = actionScopeGuardRef.current;
    if (!guard) return;
    const actionToken = guard.captureToken(currentActionScopeKey);
    const loaderScopeKey = currentScopeKey;
    await runWithSessionActionLock(agentId, async () => {
      await guard.runScopedAction(actionToken, {
        onStart: () => setBusyAction(true),
        execute: () =>
          setSessionTeamMode({
            agentId,
            action: "reload_if_idle",
          }),
        onAlwaysAfterSuccess: () => {
          notifySessionStateRefresh(agentId);
        },
        onScopedSuccess: async (result) => {
          if (result.ok && result.reloaded) {
            toast.show(t("panel.reloadedToast"), { variant: "success" });
          } else if (result.reason === "agent-busy") {
            toast.show(result.error ?? t("panel.reloadRunningHint"), {
              variant: "warning",
            });
          } else {
            toast.error(
              result.error ??
                t("panel.actionFailedToast", {
                  error: t("settings.general.reloadIdleSessionsFallbackError"),
                }),
            );
          }
          if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
            await loadState({ silent: true });
          }
        },
        onAlwaysAfterError: () => {
          notifySessionStateRefresh(agentId);
        },
        onScopedError: (err) => {
          toast.error(
            t("panel.actionFailedToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        },
        onScopedFinally: () => setBusyAction(false),
      });
    });
  }, [
    agentId,
    canReloadSession,
    currentActionScopeKey,
    currentScopeKey,
    isCurrentScope,
    setSessionTeamMode,
    toast,
    t,
    loadState,
  ]);

  const handleArchiveStaleSubagents = useCallback(async () => {
    const commanderId = agentId?.trim();
    if (!commanderId || !canArchiveStaleForCommander || archivingStaleRef.current) {
      return;
    }
    const guard = actionScopeGuardRef.current;
    if (!guard) return;
    const actionToken = guard.captureToken(currentActionScopeKey);
    const loaderScopeKey = currentScopeKey;
    await runWithSessionActionLock(commanderId, async () => {
      await guard.runScopedAction<ArchiveStaleSubagentsOutput>(actionToken, {
        onStart: () => {
          archivingStaleRef.current = true;
          setArchivingStale(true);
          setBusyAction(true);
        },
        execute: () => archiveStaleSubagents({ commanderId }),
        onAlwaysAfterSuccess: () => {
          notifySessionStateRefresh(commanderId);
        },
        onScopedSuccess: async (result) => {
          const outcome = classifyArchiveStaleOutcome(result);
          const separator = t("settings.general.archiveListSeparator");

          if (outcome.variant === "error") {
            const errorMessage =
              outcome.error ??
              t("settings.general.archiveStaleSubagentsFallbackError");
            if (outcome.kind === "partial") {
              toast.error(
                t("settings.general.archiveStaleSubagentsPartialErrorToast", {
                  archived: outcome.archivedCount,
                  failed: outcome.failedCount,
                  error: errorMessage,
                }),
              );
            } else {
              toast.error(
                t("settings.general.archiveStaleSubagentsErrorToast", {
                  error: errorMessage,
                }),
              );
            }
          } else if (outcome.variant === "success") {
            const skippedParts: Str[] = [];
            if (outcome.skippedBusyCount > 0) {
              skippedParts.push(
                t("settings.general.archiveSkippedBusyPart", {
                  count: outcome.skippedBusyCount,
                }),
              );
            }
            if (outcome.skippedWorktreeCount > 0) {
              skippedParts.push(
                t("settings.general.archiveSkippedWorktreePart", {
                  count: outcome.skippedWorktreeCount,
                }),
              );
            }
            if (skippedParts.length > 0) {
              toast.show(
                t("settings.general.archiveStaleSubagentsSuccessWithSkippedToast", {
                  archived: outcome.archivedCount,
                  kept: outcome.keptWarmCount,
                  skipped: skippedParts.join(separator),
                }),
                { variant: "success" },
              );
            } else {
              toast.show(
                t("settings.general.archiveStaleSubagentsSuccessToast", {
                  archived: outcome.archivedCount,
                  kept: outcome.keptWarmCount,
                }),
                { variant: "success" },
              );
            }
          } else {
            const detailParts: Str[] = [];
            if (outcome.keptWarmCount > 0) {
              detailParts.push(
                t("settings.general.archiveKeptWarmPart", {
                  count: outcome.keptWarmCount,
                }),
              );
            }
            if (outcome.skippedBusyCount > 0) {
              detailParts.push(
                t("settings.general.archiveSkippedBusyPart", {
                  count: outcome.skippedBusyCount,
                }),
              );
            }
            if (outcome.skippedWorktreeCount > 0) {
              detailParts.push(
                t("settings.general.archiveSkippedWorktreePart", {
                  count: outcome.skippedWorktreeCount,
                }),
              );
            }
            if (detailParts.length > 0) {
              toast.show(
                t("settings.general.archiveStaleSubagentsNoneWithDetailsToast", {
                  details: detailParts.join(separator),
                }),
                { variant: "info" },
              );
            } else {
              toast.show(t("settings.general.archiveStaleSubagentsNoneToast"), {
                variant: "info",
              });
            }
          }
          if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
            await loadState({ silent: true });
          }
        },
        onScopedError: (err) => {
          toast.error(
            t("settings.general.archiveStaleSubagentsErrorToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        },
        onScopedFinally: () => {
          archivingStaleRef.current = false;
          setArchivingStale(false);
          setBusyAction(false);
        },
      });
    });
  }, [
    agentId,
    canArchiveStaleForCommander,
    currentActionScopeKey,
    currentScopeKey,
    isCurrentScope,
    archiveStaleSubagents,
    toast,
    t,
    loadState,
  ]);

  const handleWorkspaceOverride = useCallback(
    async (enabled: Bool | null) => {
      const guard = actionScopeGuardRef.current;
      if (!guard) return;
      const actionToken = guard.captureToken(currentActionScopeKey);
      const loaderScopeKey = currentScopeKey;
      await guard.runScopedAction(actionToken, {
        onStart: () => setBusyAction(true),
        execute: () =>
          patchTeamSettings((current) => ({
            workspaceOverrides: updateWorkspaceOverride(
              current,
              workspaceId,
              enabled === null
                ? null
                : {
                    ...current.workspaceOverrides[workspaceId],
                    enabled,
                  },
            ).workspaceOverrides,
          })),
        onScopedSuccess: async (ok) => {
          if (ok) {
            toast.show(t("panel.overrideUpdatedToast"), { variant: "success" });
            if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
              await loadState({ silent: true });
            }
          } else {
            toast.error(t("panel.actionFailedToast", { error: "save failed" }));
          }
        },
        onScopedError: (err) => {
          toast.error(
            t("panel.actionFailedToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        },
        onScopedFinally: () => setBusyAction(false),
      });
    },
    [
      workspaceId,
      currentActionScopeKey,
      currentScopeKey,
      isCurrentScope,
      toast,
      t,
      loadState,
    ],
  );

  const handleClearAllSessionOverrides = useCallback(async () => {
    if (!targetCommanderId) return;
    const guard = actionScopeGuardRef.current;
    if (!guard) return;
    const actionToken = guard.captureToken(currentActionScopeKey);
    const loaderScopeKey = currentScopeKey;
    await runWithSessionActionLock(targetCommanderId, async () => {
      await guard.runScopedAction(actionToken, {
        onStart: () => setBusyAction(true),
        execute: () =>
          clearSessionOverrides({
            agentId: targetCommanderId,
            clearAll: true,
          }),
        onAlwaysAfterSuccess: (result) => {
          if (result.ok) {
            notifySessionStateRefresh(targetCommanderId);
          }
        },
        onScopedSuccess: async (result) => {
          if (!result.ok) {
            toast.error(
              t("panel.actionFailedToast", {
                error: result.error ?? "save failed",
              }),
            );
            return;
          }
          toast.show(t("panel.sessionOverridesClearedToast"), {
            variant: "success",
          });
          if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
            await loadState({ silent: true });
          }
        },
        onScopedError: (err) => {
          toast.error(
            t("panel.actionFailedToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        },
        onScopedFinally: () => setBusyAction(false),
      });
    });
  }, [
    targetCommanderId,
    currentActionScopeKey,
    currentScopeKey,
    isCurrentScope,
    clearSessionOverrides,
    toast,
    t,
    loadState,
  ]);

  const handleResetSingleSessionOverride = useCallback(
    async (roleId: Str) => {
      if (!targetCommanderId) return;
      const guard = actionScopeGuardRef.current;
      if (!guard) return;
      const actionToken = guard.captureToken(currentActionScopeKey);
      const loaderScopeKey = currentScopeKey;
      await runWithSessionActionLock(targetCommanderId, async () => {
        await guard.runScopedAction(actionToken, {
          onStart: () => setBusyAction(true),
          execute: () =>
            clearSessionOverrides({
              agentId: targetCommanderId,
              roleId,
            }),
          onAlwaysAfterSuccess: (result) => {
            if (result.ok) {
              notifySessionStateRefresh(targetCommanderId);
            }
          },
          onScopedSuccess: async (result) => {
            if (!result.ok) {
              toast.error(
                t("panel.actionFailedToast", {
                  error: result.error ?? "save failed",
                }),
              );
              return;
            }
            toast.show(t("panel.sessionOverrideResetToast", { roleId }), {
              variant: "success",
            });
            if (guard.isTokenActive(actionToken) && isCurrentScope(loaderScopeKey)) {
              await loadState({ silent: true });
            }
          },
          onScopedError: (err) => {
            toast.error(
              t("panel.actionFailedToast", {
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          },
          onScopedFinally: () => setBusyAction(false),
        });
      });
    },
    [
      targetCommanderId,
      currentActionScopeKey,
      currentScopeKey,
      isCurrentScope,
      clearSessionOverrides,
      toast,
      t,
      loadState,
    ],
  );

  const sessionOverrideEntries = useMemo(
    () =>
      Object.entries(state?.sessionMemberOverrides ?? {}).sort(([a], [b]) =>
        a.localeCompare(b),
      ),
    [state?.sessionMemberOverrides],
  );

  const activeMembers = useMemo(
    () =>
      state?.activePreset.members.filter((member) => member.enabled) ?? [],
    [state],
  );

  const optionalMembers = useMemo(
    () =>
      state?.activePreset.members.filter((member) => !member.enabled) ?? [],
    [state],
  );

  const resolvedByMemberId = useMemo(() => {
    const map = new Map<Str, WorkspaceTeamStateOutput["resolvedMembers"][number]>();
    if (state?.resolvedMembers) {
      for (const item of state.resolvedMembers) {
        map.set(item.memberId, item);
      }
    }
    return map;
  }, [state]);

  const slotCommanderId = useMemo(() => {
    if (!state) return agentId && effectiveIsCommander ? agentId : null;
    if (agentId) {
      if (effectiveIsCommander === true) return agentId;
      if (effectiveSessionKind === "team-member") {
        return effectiveParentAgentId;
      }
      return null;
    }
    return state.activeCommanderId ?? null;
  }, [state, agentId, effectiveIsCommander, effectiveSessionKind, effectiveParentAgentId]);

  const roleSlotCounts = useMemo(() => {
    if (
      agentId &&
      effectiveIsCommander !== true &&
      effectiveSessionKind !== "team-member"
    ) {
      return {};
    }
    return computeRoleSlotCounts(state?.agents ?? [], slotCommanderId);
  }, [agentId, effectiveIsCommander, effectiveSessionKind, state?.agents, slotCommanderId]);

  const memberNameByRoleId = useMemo(() => {
    const map = new Map<Str, Str>();
    if (state?.activePreset.members) {
      for (const member of state.activePreset.members) {
        map.set(member.roleId.toLowerCase(), member.name);
      }
    }
    return map;
  }, [state?.activePreset.members]);

  const agentTitleById = useMemo(() => {
    const map = new Map<Str, Str>();
    if (state?.agents) {
      for (const item of state.agents) {
        map.set(item.agentId, item.title || item.agentId);
      }
    }
    return map;
  }, [state?.agents]);

  const commanderCount = useMemo(
    () =>
      state?.agents.filter(
        (item) =>
          item.sessionKind === "root-commander" ||
          item.sessionKind === "nested-commander" ||
          (item.sessionKind === undefined && item.isCommander),
      ).length ?? 0,
    [state?.agents],
  );

  const groupedAgentEntries = useMemo(
    () => (state ? groupPanelSubagents(state.agents) : []),
    [state],
  );
  const totalAgentCount = state?.agents.length ?? 0;

  const formatConflictReasonText = useCallback(
    (reason: WorkspaceTeamAgent["conflictReason"] | undefined): Str => {
      if (reason === "parent-mismatch") {
        return t("composer.conflictReasons.parent-mismatch");
      }
      if (reason === "role-and-commander-conflict") {
        return t("composer.conflictReasons.role-and-commander-conflict");
      }
      return t("composer.conflictReasons.unknown");
    },
    [t],
  );

  const poolBadgePalette = useMemo(
    () => getPoolBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const parallelBadgePalette = useMemo(
    () =>
      getParallelBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const worktreeBadgePalette = useMemo(
    () =>
      getWorktreeBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const swarmBadgePalette = useMemo(
    () => getSwarmBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const swarmStrategyLabel =
    swarmBanner.concurrencyMode === "multiplier"
      ? t("panel.swarm.strategyMultiplierShort", {
          multiplier: swarmBanner.multiplier,
        })
      : t("panel.swarm.strategyTargetShort", {
          target: swarmBanner.targetConcurrency,
        });

  const swarmRemainingLabel = formatSwarmRemainingTime(
    swarmBanner.remainingMs,
    locale,
  );

  const panelSwarmStatusText = swarmBanner.active
    ? swarmBanner.manual || swarmRemainingLabel === null
      ? t("panel.swarm.statusActiveManual", { strategy: swarmStrategyLabel })
      : t("panel.swarm.statusActiveTimed", {
          strategy: swarmStrategyLabel,
          remaining: swarmRemainingLabel,
        })
    : swarmBanner.expired
      ? t("panel.swarm.statusExpired")
      : t("panel.swarm.statusOff");

  const formatCapabilityReason = useCallback(
    (reason: NullableStr): Str => {
      if (reason && reason in TITLE_CAPABILITY_REASON_KEYS) {
        return t(
          TITLE_CAPABILITY_REASON_KEYS[reason as TitleCapabilityReasonKey],
        );
      }
      return t("panel.sessionTitle.unavailableFallback");
    },
    [t],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        screen: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: isNarrow ? 12 : 16,
          gap: isNarrow ? 12 : 14,
        },
        card: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 12,
          padding: isNarrow ? 12 : 14,
          gap: 10,
        },
        accordionCard: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 12,
          overflow: "hidden",
        },
        accordionHeaderBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 14,
          paddingVertical: 11,
          gap: 8,
        },
        accordionBody: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          padding: isNarrow ? 12 : 14,
          gap: 10,
        },
        headerRow: {
          flexDirection: isNarrow ? "column" : "row",
          justifyContent: "space-between",
          alignItems: isNarrow ? "flex-start" : "center",
          gap: 8,
        },
        headerTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          flexWrap: "wrap",
          flex: 1,
        },
        headerActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        titleText: {
          color: theme.colors.foreground,
          fontSize: isNarrow ? 15 : 16,
          fontWeight: "600",
        },
        sectionTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        subSectionTitle: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "600",
        },
        metaRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
          alignItems: "center",
        },
        segmentBar: {
          flexDirection: "row",
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          padding: 3,
          gap: 3,
        },
        segmentBtn: {
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 6,
          minHeight: 30,
        },
        segmentBtnActive: {
          backgroundColor: theme.colors.accent,
        },
        segmentText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "500",
        },
        segmentTextActive: {
          color: theme.colors.accentForeground,
          fontWeight: "600",
        },
        titleAuthBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 6,
        },
        titleAuthRow: {
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        },
        titleAuthLeft: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          flex: 1,
        },
        titleAuthLabel: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        titleAuthActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        pillBadge: {
          borderRadius: 999,
          borderWidth: 1,
          paddingHorizontal: 8,
          paddingVertical: 2.5,
          flexDirection: "row",
          alignSelf: "center",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
        },
        pillEnabled: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusSuccess,
        },
        pillDisabled: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
        },
        pillNeutral: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
        },
        pillAccent: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.accent,
        },
        pillWarning: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusWarning,
        },
        pillDanger: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusDanger,
        },
        noticeBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusWarning,
          borderWidth: 1,
          borderRadius: 9,
          padding: 10,
          gap: 6,
        },
        dangerBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusDanger,
          borderWidth: 1,
          borderRadius: 9,
          padding: 10,
          gap: 6,
        },
        pillPool: {
          backgroundColor: poolBadgePalette.bg,
          borderColor: poolBadgePalette.border,
        },
        pillParallel: {
          backgroundColor: parallelBadgePalette.bg,
          borderColor: parallelBadgePalette.border,
        },
        pillWorktree: {
          backgroundColor: worktreeBadgePalette.bg,
          borderColor: worktreeBadgePalette.border,
        },
        pillSwarm: {
          backgroundColor: swarmBadgePalette.bg,
          borderColor: swarmBadgePalette.border,
        },
        swarmBarBox: {
          backgroundColor: swarmBanner.active
            ? swarmBadgePalette.bg
            : theme.colors.surface2,
          borderColor: swarmBanner.active
            ? swarmBadgePalette.border
            : swarmBanner.expired
              ? theme.colors.statusWarning
              : theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          paddingHorizontal: 10,
          paddingVertical: 8,
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        },
        swarmBarLeft: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          flex: 1,
        },
        swarmBarLabel: {
          color: swarmBanner.active
            ? swarmBadgePalette.text
            : theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        btnSwarm: {
          backgroundColor: swarmBadgePalette.bg,
          borderColor: swarmBadgePalette.border,
        },
        btnTextSwarm: {
          color: swarmBadgePalette.text,
          fontSize: 12,
          fontWeight: "700",
        },
        pillTextSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 11.5,
          fontWeight: "600",
        },
        pillTextMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
        },
        pillTextNeutral: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "600",
        },
        pillTextAccent: {
          color: theme.colors.accent,
          fontSize: 11.5,
          fontWeight: "600",
        },
        pillTextPool: {
          color: poolBadgePalette.text,
          fontSize: 11.5,
          fontWeight: "600",
        },
        pillTextParallel: {
          color: parallelBadgePalette.text,
          fontSize: 11.5,
          fontWeight: "600",
        },
        pillTextWorktree: {
          color: worktreeBadgePalette.text,
          fontSize: 11.5,
          fontWeight: "600",
        },
        pillTextSwarm: {
          color: swarmBadgePalette.text,
          fontSize: 11.5,
          fontWeight: "700",
        },
        pillTextWarning: {
          color: theme.colors.statusWarning,
          fontSize: 11.5,
          fontWeight: "600",
        },
        pillTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 11.5,
          fontWeight: "600",
        },
        infoLine: {
          color: theme.colors.foreground,
          fontSize: 12.5,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        warningText: {
          color: theme.colors.statusWarning,
          fontSize: 12,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
        },
        buttonRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
          alignItems: "center",
        },
        btn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: isNarrow ? 9 : 11,
          paddingVertical: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
        btnCompact: {
          paddingHorizontal: 8,
          paddingVertical: 5,
        },
        btnPrimary: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        btnDisabled: {
          opacity: 0.45,
        },
        btnText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        btnTextPrimary: {
          color: theme.colors.accentForeground,
          fontSize: 12,
          fontWeight: "600",
        },
        itemCard: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          padding: isNarrow ? 9 : 11,
          gap: 5,
        },
        itemHeader: {
          flexDirection: isNarrow ? "column" : "row",
          justifyContent: "space-between",
          alignItems: isNarrow ? "flex-start" : "center",
          gap: 6,
        },
        itemTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 5,
          flex: 1,
        },
        itemTitle: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600",
        },
        statusDot: {
          width: 8,
          height: 8,
          borderRadius: 999,
        },
        listGap: {
          gap: 8,
        },
        overrideCard: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.accent,
          borderWidth: 1,
          borderRadius: 12,
          padding: isNarrow ? 12 : 14,
          gap: 8,
        },
        overrideRow: {
          flexDirection: isNarrow ? "column" : "row",
          justifyContent: "space-between",
          alignItems: isNarrow ? "flex-start" : "center",
          gap: 6,
        },
        roleGroupBox: {
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          backgroundColor: theme.colors.surface0,
          padding: isNarrow ? 8 : 10,
          gap: 8,
        },
        roleGroupHeader: {
          flexDirection: isNarrow ? "column" : "row",
          justifyContent: "space-between",
          alignItems: isNarrow ? "flex-start" : "center",
          gap: 6,
        },
        roleGroupTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        },
        roleGroupTitle: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600",
        },
        roleGroupMetaAccent: {
          color: theme.colors.accent,
          fontSize: 12,
          fontWeight: "600",
        },
        worktreeMetaText: {
          color: worktreeBadgePalette.text,
          fontSize: 11.5,
          flexShrink: 1,
        },
        metaDetailRow: {
          gap: 2,
        },
      }),
    [
      theme,
      isNarrow,
      poolBadgePalette,
      parallelBadgePalette,
      worktreeBadgePalette,
      swarmBadgePalette,
      swarmBanner.active,
      swarmBanner.expired,
    ],
  );

  const renderMemberCard = (member: TeamMember, isOptional: Bool) => {
    const resolved = resolvedByMemberId.get(member.id);
    const isFallback =
      resolved?.status === "fallback-host" ||
      resolved?.status === "fallback-caller";
    const poolSpecs = getPanelMemberPoolSpecs(member, resolved);
    const slotCounts = roleSlotCounts[member.roleId.toLowerCase()];
    const {
      baseMaxConcurrency,
      effectiveMaxConcurrency,
      isSwarmBoosted,
      runningCount,
      idleCount,
      showSlotSummary,
      isAtCapacity,
    } = derivePanelMemberConcurrencyView({
      member,
      resolved,
      swarm: resolvedSwarmState,
      slotCounts,
    });
    const slotPillStyle = isAtCapacity
      ? styles.pillWarning
      : runningCount > 0
        ? styles.pillAccent
        : styles.pillDisabled;
    const slotTextStyle = isAtCapacity
      ? styles.pillTextWarning
      : runningCount > 0
        ? styles.pillTextAccent
        : styles.pillTextMuted;

    return (
      <View key={member.id} style={styles.itemCard}>
        <View style={styles.itemTitleRow}>
          <Text style={styles.itemTitle}>{member.name}</Text>
          <View
            style={[
              styles.pillBadge,
              isOptional ? styles.pillDisabled : styles.pillEnabled,
            ]}
          >
            <Text
              style={isOptional ? styles.pillTextMuted : styles.pillTextSuccess}
            >
              {member.roleId}
            </Text>
          </View>
          {resolved?.overriddenInSession ? (
            <View style={[styles.pillBadge, styles.pillAccent]}>
              <Text style={styles.pillTextAccent}>
                {t("panel.sessionOverrideBadge")}
              </Text>
            </View>
          ) : null}
          {poolSpecs.length >= 2 ? (
            <View style={[styles.pillBadge, styles.pillPool]}>
              <Text style={styles.pillTextPool}>
                {t("panel.poolCountBadge", {
                  count: poolSpecs.length,
                })}
              </Text>
            </View>
          ) : null}
          {isSwarmBoosted ? (
            <View style={[styles.pillBadge, styles.pillSwarm]}>
              <Icon name="Zap" size={11} color={swarmBadgePalette.text} />
              <Text style={styles.pillTextSwarm}>
                {t("panel.swarm.effectiveConcurrencyBadge", {
                  effective: effectiveMaxConcurrency,
                  base: baseMaxConcurrency,
                })}
              </Text>
            </View>
          ) : effectiveMaxConcurrency >= 2 ? (
            <View style={[styles.pillBadge, styles.pillParallel]}>
              <Text style={styles.pillTextParallel}>
                {t("panel.parallelBadge", {
                  count: effectiveMaxConcurrency,
                })}
              </Text>
            </View>
          ) : null}
          {showSlotSummary ? (
            <View style={[styles.pillBadge, slotPillStyle]}>
              <Text style={slotTextStyle}>
                {t("panel.slotSummaryBadge", {
                  running: runningCount,
                  max: effectiveMaxConcurrency,
                  idle: idleCount,
                })}
              </Text>
            </View>
          ) : null}
          {resolved?.status === "auto-matched" ? (
            <View style={[styles.pillBadge, styles.pillAccent]}>
              <Text style={styles.pillTextAccent}>{t("panel.autoBadge")}</Text>
            </View>
          ) : isFallback ? (
            <View style={[styles.pillBadge, styles.pillWarning]}>
              <Text style={styles.pillTextWarning}>
                {t("panel.fallbackBadge")}
              </Text>
            </View>
          ) : null}
        </View>
        {poolSpecs.length > 0 ? (
          <ModelPoolPillsList
            specs={poolSpecs}
            theme={theme}
            compact={true}
            locale={locale}
            primaryLabel={t("settings.members.primaryRankLabel")}
            candidateLabel={(index) =>
              t("settings.members.candidateRankLabel", { index })
            }
            muted={isOptional}
          />
        ) : (
          <Text style={isOptional ? styles.mutedText : styles.infoLine}>
            {t("panel.autoUnresolvedHint")}
          </Text>
        )}
        {isFallback && resolved ? (
          <Text style={styles.warningText}>
            {t("panel.fallbackHint", {
              configured: formatProviderModel(
                resolved.configuredProvider,
                resolved.configuredModel,
              ),
            })}
          </Text>
        ) : null}
        {!isOptional && member.responsibilities.trim() ? (
          <Text numberOfLines={2} style={styles.mutedText}>
            {member.responsibilities.trim()}
          </Text>
        ) : null}
      </View>
    );
  };

  const formatQueueBadgeText = useCallback(
    (badge: AgentQueueBadge): { readonly label: Str; readonly detail: NullableStr } => {
      const { label, detailParts } = describeAgentQueueBadge(badge);
      const labelText =
        "params" in label ? t(label.key, label.params) : t(label.key);
      const detailText =
        detailParts.length > 0
          ? detailParts
              .map((part) =>
                "params" in part ? t(part.key, part.params) : t(part.key),
              )
              .join(" · ")
          : null;
      return { label: labelText, detail: detailText };
    },
    [t],
  );

  const renderAgentCard = (item: WorkspaceTeamAgent) => {
    const dotColor = getStatusColor(item.status, theme.colors);
    const providerLabel = formatProviderModel(
      item.provider,
      item.model ?? "",
    );
    const showUpdateInPlace =
      item.status !== "closed" && item.syncStatus === "update-in-place";
    const showReplaceProvider =
      item.status !== "closed" && item.syncStatus === "replace-provider";
    const isExternalWorktree = item.isExternalWorktree === true;
    const worktreePath = isExternalWorktree
      ? formatWorktreeShortPath(item.cwd, item.agentWorkspaceId)
      : null;
    const queueBadge = deriveAgentQueueBadge(item.messageQueue);
    const queueText = queueBadge ? formatQueueBadgeText(queueBadge) : null;
    const isNestedCommander =
      item.sessionKind === "nested-commander" ||
      (item.sessionKind === undefined &&
        item.isCommander &&
        Boolean(item.parentAgentId));
    const isRootCommander =
      !isNestedCommander &&
      (item.sessionKind === "root-commander" ||
        (item.sessionKind === undefined && item.isCommander));
    const isConflict = item.sessionKind === "conflict";
    const isUnmanagedChild = item.sessionKind === "unmanaged-child";
    const parentDisplay = item.parentAgentId
      ? (agentTitleById.get(item.parentAgentId) ?? item.parentAgentId)
      : null;

    return (
      <View key={item.agentId} style={styles.itemCard}>
        <View style={styles.itemHeader}>
          <View style={styles.itemTitleRow}>
            <View
              style={[styles.statusDot, { backgroundColor: dotColor }]}
            />
            <Text style={styles.itemTitle}>
              {item.title || item.agentId}
            </Text>

            {isNestedCommander ? (
              <View style={[styles.pillBadge, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("panel.nestedCommanderBadge")}
                </Text>
              </View>
            ) : isRootCommander ? (
              <View style={[styles.pillBadge, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("panel.commanderBadge")}
                </Text>
              </View>
            ) : isConflict ? (
              <View style={[styles.pillBadge, styles.pillDanger]}>
                <Text style={styles.pillTextDanger}>
                  {t("panel.conflictBadge")}
                </Text>
              </View>
            ) : isUnmanagedChild ? (
              <>
                <View style={[styles.pillBadge, styles.pillDisabled]}>
                  <Text style={styles.pillTextMuted}>
                    {t("panel.unmanagedChildBadge")}
                  </Text>
                </View>
                {item.protectedFromParentArchive ? (
                  <View style={[styles.pillBadge, styles.pillWarning]}>
                    <Text style={styles.pillTextWarning}>
                      {t("panel.historicalPendingBadge")}
                    </Text>
                  </View>
                ) : null}
              </>
            ) : item.roleId ? (
              <View style={[styles.pillBadge, styles.pillEnabled]}>
                <Text style={styles.pillTextSuccess}>{item.roleId}</Text>
              </View>
            ) : (
              <View style={[styles.pillBadge, styles.pillDisabled]}>
                <Text style={styles.pillTextMuted}>
                  {t("panel.subagentBadge")}
                </Text>
              </View>
            )}

            {isExternalWorktree ? (
              <View style={[styles.pillBadge, styles.pillWorktree]}>
                <Text style={styles.pillTextWorktree}>
                  {t("panel.worktreeBadge")}
                </Text>
              </View>
            ) : null}

            {showUpdateInPlace ? (
              <View style={[styles.pillBadge, styles.pillWarning]}>
                <Text style={styles.pillTextWarning}>
                  {t("panel.syncUpdateInPlaceBadge")}
                </Text>
              </View>
            ) : showReplaceProvider ? (
              <View style={[styles.pillBadge, styles.pillWarning]}>
                <Text style={styles.pillTextWarning}>
                  {t("panel.syncReplaceProviderBadge")}
                </Text>
              </View>
            ) : null}

            {item.background ? (
              <View style={[styles.pillBadge, styles.pillDisabled]}>
                <Text style={styles.pillTextMuted}>
                  {t("panel.backgroundBadge")}
                </Text>
              </View>
            ) : null}

            {queueBadge && queueText ? (
              <View
                style={[
                  styles.pillBadge,
                  queueBadge.tone === "warning"
                    ? styles.pillWarning
                    : queueBadge.tone === "neutral"
                      ? styles.pillNeutral
                      : styles.pillDisabled,
                ]}
              >
                <Text
                  style={
                    queueBadge.tone === "warning"
                      ? styles.pillTextWarning
                      : queueBadge.tone === "neutral"
                        ? styles.pillTextNeutral
                        : styles.pillTextMuted
                  }
                >
                  {queueText.label}
                </Text>
              </View>
            ) : null}
          </View>

          {navigation?.openAgent ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => navigation.openAgent({ agentId: item.agentId })}
              style={[styles.btn, styles.btnCompact]}
            >
              <Icon
                name="ExternalLink"
                size={12}
                color={theme.colors.foreground}
              />
              <Text style={styles.btnText}>{t("panel.openAgentAction")}</Text>
            </Pressable>
          ) : null}
        </View>

        <Text style={styles.mutedText}>
          {t(getStatusLabelKey(item.status))} · {providerLabel}
          {item.thinkingOptionId
            ? ` · ${localizeThinkingLabel(item.thinkingOptionId, item.thinkingOptionId, locale)}`
            : ""}
          {item.modeId
            ? ` · ${localizeModeLabel(item.modeId, item.modeId, locale)}`
            : ""}
        </Text>

        {queueBadge && queueText?.detail ? (
          <Text
            style={
              queueBadge.tone === "warning"
                ? styles.warningText
                : styles.mutedText
            }
          >
            {queueText.detail}
          </Text>
        ) : null}

        {isNestedCommander && parentDisplay ? (
          <Text numberOfLines={1} style={styles.mutedText}>
            {t("panel.parentAssociationLabel", { parent: parentDisplay })}
          </Text>
        ) : null}

        {isConflict ? (
          <Text style={styles.errorText}>
            {formatConflictReasonText(item.conflictReason)}
          </Text>
        ) : null}

        {worktreePath ? (
          <Text
            style={styles.worktreeMetaText}
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {t("panel.worktreePathLabel", { path: worktreePath })}
          </Text>
        ) : null}

        {showUpdateInPlace ? (
          <Text style={styles.warningText}>
            {item.targetProviderModel
              ? t("panel.syncUpdateInPlaceHint", {
                  target: item.targetProviderModel,
                })
              : (item.syncReason ?? "")}
          </Text>
        ) : showReplaceProvider ? (
          <Text style={styles.warningText}>
            {item.targetProviderModel
              ? t("panel.syncReplaceProviderHint", {
                  target: item.targetProviderModel,
                })
              : (item.syncReason ?? "")}
          </Text>
        ) : null}
      </View>
    );
  };

  if (loading && !state) {
    return (
      <View style={styles.screen}>
        <Loading />
      </View>
    );
  }

  if (error && !state) {
    return (
      <ScrollView
        onLayout={handlePanelLayout}
        style={styles.screen}
        contentContainerStyle={styles.content}
      >
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>{t("panel.loadError")}</Text>
          <Text style={styles.errorText}>{error}</Text>
          <View style={styles.buttonRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => void loadState()}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={14}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("panel.retryAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    );
  }

  const segmentItems: readonly {
    readonly id: SessionModeSegment;
    readonly label: Str;
    readonly value: Bool | null;
  }[] = [
    { id: "auto", label: t("panel.segmentAuto"), value: null },
    { id: "on", label: t("panel.segmentOn"), value: true },
    { id: "off", label: t("panel.segmentOff"), value: false },
  ];

  const hasMoreInfo = Boolean(
    state && (state.cwd || state.excludedByDirectory || state.activePresetId),
  );

  return (
    <ScrollView
      onLayout={handlePanelLayout}
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      {/* 1. Merged Status & Quick Controls Card */}
      <View style={styles.card}>
        <View style={styles.headerRow}>
          <View style={styles.headerTitleRow}>
            <Icon
              icon={TEAM_MANAGER_ICON}
              size={17}
              color={theme.colors.foreground}
            />
            <Text numberOfLines={1} style={styles.titleText}>
              {workspaceName ??
                (agentId ? t("panel.title") : t("panel.workspaceTitle"))}
            </Text>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              disabled={refreshing}
              onPress={() => void loadState({ silent: false })}
              style={[
                styles.btn,
                styles.btnCompact,
                refreshing ? styles.btnDisabled : null,
              ]}
            >
              <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
              <Text style={styles.btnText}>{t("panel.refreshAction")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => openPluginSettings("team")}
              style={[styles.btn, styles.btnCompact]}
            >
              <Icon name="Settings" size={12} color={theme.colors.foreground} />
              <Text style={styles.btnText}>{t("panel.openSettingsAction")}</Text>
            </Pressable>
          </View>
        </View>

        {state ? (
          <View style={styles.metaRow}>
            <View
              style={[
                styles.pillBadge,
                state.effectiveEnabled
                  ? styles.pillEnabled
                  : styles.pillDisabled,
              ]}
            >
              <Text
                style={
                  state.effectiveEnabled
                    ? styles.pillTextSuccess
                    : styles.pillTextMuted
                }
              >
                {state.effectiveEnabled
                  ? t("panel.statusEnabled")
                  : t("panel.statusDisabled")}
              </Text>
            </View>

            <View style={[styles.pillBadge, styles.pillAccent]}>
              <Text style={styles.pillTextAccent}>
                {state.activePreset.name}
              </Text>
            </View>

            <View style={[styles.pillBadge, styles.pillDisabled]}>
              <Text style={styles.pillTextMuted}>
                {t(getSourceLabelKey(state.decisionSource))}
              </Text>
            </View>

            <View
              style={[
                styles.pillBadge,
                state.activePreset.commanderNoDirectEdit
                  ? styles.pillAccent
                  : styles.pillDisabled,
              ]}
            >
              <Icon
                name="ShieldCheck"
                size={12}
                color={
                  state.activePreset.commanderNoDirectEdit
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                style={
                  state.activePreset.commanderNoDirectEdit
                    ? styles.pillTextAccent
                    : styles.pillTextMuted
                }
              >
                {state.activePreset.commanderNoDirectEdit
                  ? t("panel.noDirectEditBadge")
                  : t("panel.allowDirectEditBadge")}
              </Text>
            </View>
          </View>
        ) : null}

        {/* Swarm Mode One-Click Quick Bar */}
        <View style={styles.swarmBarBox}>
          <View style={styles.swarmBarLeft}>
            <Icon
              name="Zap"
              size={13}
              color={
                swarmBanner.active
                  ? swarmBadgePalette.text
                  : swarmBanner.expired
                    ? theme.colors.statusWarning
                    : theme.colors.foregroundMuted
              }
            />
            <Text style={styles.swarmBarLabel}>{t("panel.swarm.label")}</Text>
            <View
              style={[
                styles.pillBadge,
                swarmBanner.active
                  ? styles.pillSwarm
                  : swarmBanner.expired
                    ? styles.pillWarning
                    : styles.pillDisabled,
              ]}
            >
              <Text
                style={
                  swarmBanner.active
                    ? styles.pillTextSwarm
                    : swarmBanner.expired
                      ? styles.pillTextWarning
                      : styles.pillTextMuted
                }
              >
                {panelSwarmStatusText}
              </Text>
            </View>
          </View>
          <Pressable
            accessibilityRole="button"
            disabled={swarmToggling}
            onPress={() => void handleToggleSwarmMode(!swarmBanner.active)}
            style={[
              styles.btn,
              styles.btnCompact,
              swarmBanner.active ? null : styles.btnSwarm,
              swarmToggling ? styles.btnDisabled : null,
            ]}
          >
            <Text
              style={
                swarmBanner.active ? styles.btnText : styles.btnTextSwarm
              }
            >
              {swarmToggling
                ? t("panel.swarm.updatingAction")
                : swarmBanner.active
                  ? t("panel.swarm.disableAction")
                  : swarmBanner.expired
                    ? t("panel.swarm.reenableAction")
                    : t("panel.swarm.enableAction")}
            </Text>
          </Pressable>
        </View>

        {state?.excludedByDirectory && !state.effectiveEnabled ? (
          <Text style={styles.warningText}>
            {t("panel.excludedByLabel", {
              rule: state.excludedByDirectory,
            })}
          </Text>
        ) : null}

        {agentId && effectiveSessionKind === "nested-commander" ? (
          <View style={styles.metaRow}>
            <View style={[styles.pillBadge, styles.pillAccent]}>
              <Text style={styles.pillTextAccent}>
                {t("panel.nestedCommanderBadge")}
              </Text>
            </View>
            {effectiveParentAgentId ? (
              <Text numberOfLines={1} style={styles.mutedText}>
                {t("panel.parentAssociationLabel", {
                  parent:
                    agentTitleById.get(effectiveParentAgentId) ??
                    effectiveParentAgentId,
                })}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Identity-aware session controls vs workspace override switcher */}
        {agentId && effectiveSessionKind === "unmanaged-child" ? (
          <View style={styles.noticeBox}>
            <Text style={styles.sectionTitle}>
              {t("panel.unmanagedChildNoticeTitle")}
            </Text>
            <Text style={styles.mutedText}>
              {t("panel.unmanagedChildNoticeBody")}
            </Text>
            {effectiveProtectedFromParentArchive && state ? (
              <Text style={styles.warningText}>
                {t("panel.unmanagedChildHistoricalHint", {
                  preset: state.activePreset.name,
                })}
              </Text>
            ) : null}
            <View style={styles.buttonRow}>
              <Pressable
                accessibilityRole="button"
                disabled={isBusyAction}
                onPress={() => void handlePromoteNestedCommander()}
                style={[
                  styles.btn,
                  styles.btnCompact,
                  styles.btnPrimary,
                  isBusyAction ? styles.btnDisabled : null,
                ]}
              >
                <Icon
                  icon={TEAM_MANAGER_ICON}
                  size={12}
                  color={theme.colors.accentForeground}
                />
                <Text style={styles.btnTextPrimary}>
                  {isBusyAction
                    ? t("panel.enablingNestedCommanderAction")
                    : t("panel.enableNestedCommanderAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : agentId && effectiveSessionKind === "conflict" ? (
          <View style={styles.dangerBox}>
            <Text style={styles.sectionTitle}>
              {t("panel.conflictNoticeTitle")}
            </Text>
            <Text style={styles.errorText}>
              {formatConflictReasonText(effectiveConflictReason)}
            </Text>
          </View>
        ) : agentId && effectiveSessionKind === "team-member" ? (
          <View style={styles.titleAuthBox}>
            <Text style={styles.mutedText}>
              {t("panel.memberSessionHint", {
                role: effectiveRoleId ?? "member",
              })}
            </Text>
            {effectiveParentAgentId ? (
              <Text numberOfLines={1} style={styles.mutedText}>
                {t("panel.parentAssociationLabel", {
                  parent:
                    agentTitleById.get(effectiveParentAgentId) ??
                    effectiveParentAgentId,
                })}
              </Text>
            ) : null}
          </View>
        ) : !agentId || effectiveIsCommander === true ? (
          <>
            <View accessibilityRole="tablist" style={styles.segmentBar}>
              {segmentItems.map((seg) => {
                const selected = activeModeSegment === seg.id;
                return (
                  <Pressable
                    key={seg.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    disabled={isBusyAction}
                    onPress={() =>
                      void (agentId
                        ? handleSessionMetadata(seg.value)
                        : handleWorkspaceOverride(seg.value))
                    }
                    style={[
                      styles.segmentBtn,
                      selected ? styles.segmentBtnActive : null,
                      isBusyAction ? styles.btnDisabled : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.segmentText,
                        selected ? styles.segmentTextActive : null,
                      ]}
                    >
                      {seg.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {agentId && effectiveSessionKind === "nested-commander" ? (
              <View style={styles.listGap}>
                <View style={styles.buttonRow}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={
                      isBusyAction || effectiveCommanderSource === "label"
                    }
                    onPress={() => void handleDemoteNestedCommander()}
                    style={[
                      styles.btn,
                      styles.btnCompact,
                      isBusyAction || effectiveCommanderSource === "label"
                        ? styles.btnDisabled
                        : null,
                    ]}
                  >
                    <Text style={styles.btnText}>
                      {t("panel.disableNestedCommanderAction")}
                    </Text>
                  </Pressable>
                </View>
                {effectiveCommanderSource === "label" ? (
                  <Text style={styles.mutedText}>
                    {t("panel.disableNestedCommanderLabelHint")}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </>
        ) : null}

        {/* Conditional Commander Session Auto-Rename Authorization Row */}
        {titleAuthView.visible ? (
          <View style={styles.titleAuthBox}>
            <View style={styles.titleAuthRow}>
              <View style={styles.titleAuthLeft}>
                <Icon
                  name="PenLine"
                  size={13}
                  color={
                    titleAuthView.status === "active"
                      ? theme.colors.statusSuccess
                      : titleAuthView.status === "paused_external"
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted
                  }
                />
                <Text style={styles.titleAuthLabel}>
                  {t("panel.sessionTitle.label")}
                </Text>
                <View
                  style={[
                    styles.pillBadge,
                    titleAuthView.status === "active"
                      ? styles.pillEnabled
                      : titleAuthView.status === "paused_external"
                        ? styles.pillWarning
                        : styles.pillDisabled,
                  ]}
                >
                  <Text
                    style={
                      titleAuthView.status === "active"
                        ? styles.pillTextSuccess
                        : titleAuthView.status === "paused_external"
                          ? styles.pillTextWarning
                          : styles.pillTextMuted
                    }
                  >
                    {titleAuthView.status === "active"
                      ? t("panel.sessionTitle.statusActive")
                      : titleAuthView.status === "paused_external"
                        ? t("panel.sessionTitle.statusPausedExternal")
                        : t("panel.sessionTitle.statusDisabled")}
                  </Text>
                </View>
              </View>

              <View style={styles.titleAuthActions}>
                {titleAuthView.status === "disabled" ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={titleAuthBusy || !titleAuthView.canEnable}
                    onPress={() => void handleSetSessionTitleManagement(true)}
                    style={[
                      styles.btn,
                      styles.btnCompact,
                      styles.btnPrimary,
                      titleAuthBusy || !titleAuthView.canEnable
                        ? styles.btnDisabled
                        : null,
                    ]}
                  >
                    <Text style={styles.btnTextPrimary}>
                      {titleAuthBusy
                        ? t("panel.sessionTitle.updatingAction")
                        : t("panel.sessionTitle.enableAction")}
                    </Text>
                  </Pressable>
                ) : titleAuthView.status === "active" ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={titleAuthBusy || !titleAuthView.canDisable}
                    onPress={() => void handleSetSessionTitleManagement(false)}
                    style={[
                      styles.btn,
                      styles.btnCompact,
                      titleAuthBusy || !titleAuthView.canDisable
                        ? styles.btnDisabled
                        : null,
                    ]}
                  >
                    <Text style={styles.btnText}>
                      {titleAuthBusy
                        ? t("panel.sessionTitle.updatingAction")
                        : t("panel.sessionTitle.disableAction")}
                    </Text>
                  </Pressable>
                ) : (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      disabled={titleAuthBusy || !titleAuthView.canEnable}
                      onPress={() => void handleSetSessionTitleManagement(true)}
                      style={[
                        styles.btn,
                        styles.btnCompact,
                        styles.btnPrimary,
                        titleAuthBusy || !titleAuthView.canEnable
                          ? styles.btnDisabled
                          : null,
                      ]}
                    >
                      <Text style={styles.btnTextPrimary}>
                        {titleAuthBusy
                          ? t("panel.sessionTitle.updatingAction")
                          : t("panel.sessionTitle.reauthorizeAction")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={titleAuthBusy || !titleAuthView.canDisable}
                      onPress={() =>
                        void handleSetSessionTitleManagement(false)
                      }
                      style={[
                        styles.btn,
                        styles.btnCompact,
                        titleAuthBusy || !titleAuthView.canDisable
                          ? styles.btnDisabled
                          : null,
                      ]}
                    >
                      <Text style={styles.btnText}>
                        {t("panel.sessionTitle.disableAction")}
                      </Text>
                    </Pressable>
                  </>
                )}
              </View>
            </View>

            {!titleAuthView.capabilityAvailable &&
            titleAuthView.status !== "active" ? (
              <Text style={styles.mutedText}>
                {t("panel.sessionTitle.unavailableHint", {
                  reason: formatCapabilityReason(
                    titleAuthView.capabilityReason,
                  ),
                })}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Compact Session Actions (Reload & Prune Stale) */}
        {agentId ? (
          <View style={styles.listGap}>
            <View style={styles.buttonRow}>
              <Pressable
                accessibilityRole="button"
                disabled={isBusyAction || !canReloadSession}
                onPress={() => void handleReloadSession()}
                style={[
                  styles.btn,
                  styles.btnCompact,
                  isBusyAction || !canReloadSession ? styles.btnDisabled : null,
                ]}
              >
                <Icon
                  name="RefreshCw"
                  size={12}
                  color={theme.colors.foreground}
                />
                <Text style={styles.btnText}>
                  {t("panel.compactReloadAction")}
                </Text>
              </Pressable>

              {canArchiveStaleForCommander ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={isBusyAction || archivingStale}
                  onPress={() => void handleArchiveStaleSubagents()}
                  style={[
                    styles.btn,
                    styles.btnCompact,
                    isBusyAction || archivingStale ? styles.btnDisabled : null,
                  ]}
                >
                  <Icon
                    name="Archive"
                    size={12}
                    color={theme.colors.foreground}
                  />
                  <Text style={styles.btnText}>
                    {archivingStale
                      ? t("panel.archivingStaleSubagentsAction")
                      : t("panel.archiveStaleSubagentsAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {effectiveAgentStatus === "running" ? (
              <Text style={styles.mutedText}>
                {t("panel.reloadRunningHint")}
              </Text>
            ) : effectiveAgentStatus && !canReloadSession ? (
              <Text style={styles.mutedText}>
                {t("panel.reloadIdleOnlyHint", {
                  status: t(getStatusLabelKey(effectiveAgentStatus)),
                })}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* 2. Highlighted Session Model Overrides (hidden when empty) */}
      {sessionOverrideEntries.length > 0 ? (
        <View style={styles.overrideCard}>
          <View style={styles.itemHeader}>
            <Text style={styles.sectionTitle}>
              {t("panel.sessionOverridesTitle", {
                count: sessionOverrideEntries.length,
              })}
            </Text>
            {targetCommanderId ? (
              <Pressable
                accessibilityRole="button"
                disabled={isBusyAction}
                onPress={() => void handleClearAllSessionOverrides()}
                style={[
                  styles.btn,
                  styles.btnCompact,
                  isBusyAction ? styles.btnDisabled : null,
                ]}
              >
                <Icon
                  name="Trash2"
                  size={12}
                  color={theme.colors.foreground}
                />
                <Text style={styles.btnText}>
                  {t("panel.clearAllOverridesAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <View style={styles.listGap}>
            {sessionOverrideEntries.map(([roleId, override]) => (
              <View key={roleId} style={styles.overrideRow}>
                <View style={styles.itemTitleRow}>
                  <View style={[styles.pillBadge, styles.pillAccent]}>
                    <Text style={styles.pillTextAccent}>{roleId}</Text>
                  </View>
                  <Text style={styles.infoLine}>
                    {formatSessionOverrideTarget(override, locale)}
                  </Text>
                </View>
                {targetCommanderId ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={isBusyAction}
                    onPress={() =>
                      void handleResetSingleSessionOverride(roleId)
                    }
                    style={[
                      styles.btn,
                      styles.btnCompact,
                      isBusyAction ? styles.btnDisabled : null,
                    ]}
                  >
                    <Text style={styles.btnText}>
                      {t("panel.resetSingleOverrideAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {/* 3. Workspace Sessions & Subagents Card (Promoted above Team Roster) */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>
          {t("panel.agentsTitle", { count: totalAgentCount })}
        </Text>

        {groupedAgentEntries.length === 0 ? (
          <Text style={styles.mutedText}>{t("panel.noAgents")}</Text>
        ) : (
          <View style={styles.listGap}>
            {groupedAgentEntries.map((entry) => {
              if (entry.kind === "agent") {
                return renderAgentCard(entry.agent);
              }
              const roleDisplayName = memberNameByRoleId.get(entry.roleId);
              const ownerDisplayName = entry.parentAgentId
                ? (agentTitleById.get(entry.parentAgentId) ??
                  entry.parentAgentId)
                : null;
              return (
                <View
                  key={`role-group:${entry.parentAgentId ?? "none"}:${entry.roleId}`}
                  style={styles.roleGroupBox}
                >
                  <View style={styles.roleGroupHeader}>
                    <View style={styles.roleGroupTitleRow}>
                      {roleDisplayName ? (
                        <Text style={styles.roleGroupTitle}>
                          {roleDisplayName}
                        </Text>
                      ) : null}
                      <View style={[styles.pillBadge, styles.pillEnabled]}>
                        <Text style={styles.pillTextSuccess}>
                          {entry.roleId}
                        </Text>
                      </View>
                      <View style={[styles.pillBadge, styles.pillParallel]}>
                        <Text style={styles.pillTextParallel}>
                          ×{entry.agents.length}
                        </Text>
                      </View>
                      {commanderCount > 1 && ownerDisplayName ? (
                        <View style={[styles.pillBadge, styles.pillDisabled]}>
                          <Text style={styles.pillTextMuted}>
                            {t("panel.roleGroupOwnerLabel", {
                              parent: ownerDisplayName,
                            })}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text
                      style={
                        entry.runningCount > 0
                          ? styles.roleGroupMetaAccent
                          : styles.mutedText
                      }
                    >
                      {t("panel.roleGroupSlots", {
                        running: entry.runningCount,
                        idle: entry.idleCount,
                      })}
                    </Text>
                  </View>
                  <View style={styles.listGap}>
                    {entry.agents.map(renderAgentCard)}
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* 4. Collapsible Team Roster Accordion (default collapsed) */}
      <View style={styles.accordionCard}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: rosterOpen }}
          onPress={() => setRosterOpen((open) => !open)}
          style={styles.accordionHeaderBtn}
        >
          <Text style={styles.sectionTitle}>
            {t("panel.rosterAccordionTitle", {
              core: activeMembers.length,
              onDemand: optionalMembers.length,
            })}
          </Text>
          <Icon
            name={rosterOpen ? "ChevronDown" : "ChevronRight"}
            size={16}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {rosterOpen ? (
          <View style={styles.accordionBody}>
            <Text style={styles.subSectionTitle}>
              {t("panel.activeMembersTitle", { count: activeMembers.length })}
            </Text>
            {activeMembers.length === 0 ? (
              <Text style={styles.mutedText}>{t("panel.noMembers")}</Text>
            ) : (
              <View style={styles.listGap}>
                {activeMembers.map((member) => renderMemberCard(member, false))}
              </View>
            )}

            {optionalMembers.length > 0 ? (
              <>
                <Text style={styles.subSectionTitle}>
                  {t("panel.optionalMembersTitle", {
                    count: optionalMembers.length,
                  })}
                </Text>
                <View style={styles.listGap}>
                  {optionalMembers.map((member) =>
                    renderMemberCard(member, true),
                  )}
                </View>
              </>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* 5. Collapsible More Info Accordion (default collapsed) */}
      {hasMoreInfo && state ? (
        <View style={styles.accordionCard}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: moreInfoOpen }}
            onPress={() => setMoreInfoOpen((open) => !open)}
            style={styles.accordionHeaderBtn}
          >
            <Text style={styles.sectionTitle}>{t("panel.moreInfoTitle")}</Text>
            <Icon
              name={moreInfoOpen ? "ChevronDown" : "ChevronRight"}
              size={16}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>

          {moreInfoOpen ? (
            <View style={styles.accordionBody}>
              <View style={styles.metaDetailRow}>
                <Text style={styles.subSectionTitle}>
                  {t("panel.presetIdLabel")}
                </Text>
                <Text style={styles.mutedText}>{state.activePresetId}</Text>
              </View>
              {state.cwd ? (
                <View style={styles.metaDetailRow}>
                  <Text style={styles.subSectionTitle}>
                    {t("panel.workspacePathLabel")}
                  </Text>
                  <Text style={styles.mutedText}>{state.cwd}</Text>
                </View>
              ) : null}
              {state.excludedByDirectory ? (
                <Text style={styles.warningText}>
                  {t("panel.excludedByLabel", {
                    rule: state.excludedByDirectory,
                  })}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

export function TeamAgentPanel({
  workspaceId,
  params,
  revision,
  tab,
  theme,
  layout,
  navigation,
}: PluginAgentPanelProps) {
  const agentStatus = useAgent(params.agentId, (agent) => agent.status);
  const sessionIdentity = useAgent(
    params.agentId,
    (agent) => resolveSessionIdentity(agent),
    shallowEqualSessionIdentity,
  );
  const sessionTeamOverride = useAgent(params.agentId, (agent) => {
    const raw = agent.metadata[METADATA_KEYS.teamEnabled];
    return typeof raw === "boolean" ? raw : null;
  });
  const agentDisplaySignature = useAgent(params.agentId, (agent) =>
    buildAgentDisplaySignature(agent),
  );

  return (
    <TeamPanelView
      workspaceId={workspaceId}
      tabId={tab?.id}
      agentId={params.agentId}
      agentStatus={agentStatus}
      agentDisplaySignature={agentDisplaySignature}
      sessionIdentity={sessionIdentity}
      isCommanderSession={sessionIdentity?.isCommander ?? null}
      sessionTeamOverride={sessionTeamOverride}
      revision={revision}
      theme={theme}
      layout={layout}
      navigation={navigation}
    />
  );
}

export function TeamWorkspacePanel({
  workspaceId,
  revision,
  tab,
  theme,
  layout,
  navigation,
}: PluginWorkspacePanelProps) {
  return (
    <TeamPanelView
      workspaceId={workspaceId}
      tabId={tab?.id}
      revision={revision}
      theme={theme}
      layout={layout}
      navigation={navigation}
    />
  );
}
