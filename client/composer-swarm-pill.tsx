import {
  useAgent,
  useComposers,
  useTranslation,
  useWorkspaceLayout,
  type PluginComposer,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginWorkspaceLayout,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, useToast } from "@getpaseo/plugin/client/ui";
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
  AppState,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import type { WorkspaceTeamBadge } from "../shared/contracts.ts";
import { isDesktopSplitPlatform } from "./platform.ts";
import {
  buildComposerSwarmPillPolicySignature,
  buildComposerSwarmPillTargetCacheKey,
  buildSessionPillRefreshSignature,
  createComposerSwarmPillPressHandler,
  createSwarmExpiryWakeupController,
  deriveComposerSwarmPillView,
  listConfirmedRightSideSwarmDashboardRootIds,
  PASEO_DESKTOP_SPLIT_MIN_WIDTH,
  resolveComposerSwarmPickerSelection,
  shouldCommitSwarmPillTargetResolution,
  shouldHideComposerSwarmPillForRightDashboard,
  type ComposerSwarmPillPressTarget,
  type ComposerSwarmPillResolvedTargetCache,
  type ComposerSwarmPillViewModel,
  type ComposerSwarmRootResolutionResult,
  type SwarmDashboardPresenceEntry,
  type SwarmDashboardPresenceRegistry,
  type SwarmDashboardWindowRect,
} from "./settings-layout-model.ts";
import {
  getSettingsStoreSnapshot,
  useTeamSettingsStore,
} from "./settings-store.ts";
import { formatShortAgentIdTag } from "./swarm-dashboard-model.ts";
import { SWARM_DASHBOARD_PANEL_ID } from "./swarm-task-model.ts";
import { swarmMessages } from "./swarm-translations.ts";
import type {
  WorkspaceBadgeHostStore,
  WorkspaceBadgeRegistry,
} from "./workspace-badge-store.ts";

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_BADGE = (): WorkspaceTeamBadge | null => null;
const EMPTY_PRESENCE_ENTRIES: readonly SwarmDashboardPresenceEntry[] =
  Object.freeze([]);

export const HIDDEN_PILL_ANCHOR_STYLE = Object.freeze({
  position: "absolute" as const,
  left: 0,
  bottom: 0,
  width: 1,
  height: 1,
  opacity: 0,
});

function hashPromptDualFnv1a(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h1 ^= code >>> 8;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (code + i + 1) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function safeJsonSignature(value: unknown): string {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return "";
  }
}

export function buildComposerPromptMetricsSignal(
  composers: readonly PluginComposer[],
): string {
  if (composers.length === 0) {
    return "";
  }
  return composers
    .map((composer) => {
      const prompt = typeof composer.prompt === "string" ? composer.prompt : "";
      let newlineCount = 0;
      for (let i = 0; i < prompt.length; i += 1) {
        if (prompt.charCodeAt(i) === 10) {
          newlineCount += 1;
        }
      }
      const promptHash = hashPromptDualFnv1a(prompt);
      const attachments = Array.isArray(composer.attachments)
        ? composer.attachments
        : [];
      const attachmentDetails = attachments
        .map((att) => {
          const sourceId = typeof att?.sourceId === "string" ? att.sourceId : "";
          const item = att?.item as
            | {
                readonly id?: unknown;
                readonly label?: unknown;
                readonly title?: unknown;
              }
            | undefined;
          const itemId = typeof item?.id === "string" ? item.id : "";
          const itemLabel =
            typeof item?.label === "string"
              ? item.label
              : typeof item?.title === "string"
                ? item.title
                : "";
          return `${sourceId}:${itemId}:${itemLabel}`;
        })
        .join(",");
      const agent = composer.agent;
      const provider = typeof agent?.provider === "string" ? agent.provider : "";
      const model = typeof agent?.model === "string" ? agent.model : "";
      const mode = typeof agent?.mode === "string" ? agent.mode : "";
      const thinking = typeof agent?.thinking === "string" ? agent.thinking : "";
      const optionsSig = safeJsonSignature(agent?.options);
      const metadataSig = safeJsonSignature(agent?.metadata);
      return `${composer.context}:${prompt.length}:${newlineCount}:${promptHash}:${attachments.length}:${attachmentDetails}:${provider}:${model}:${mode}:${thinking}:${optionsSig}:${metadataSig}`;
    })
    .join("|");
}

function ComposerSwarmMetricsWatcher({
  agentId,
  onSignalChange,
}: {
  readonly agentId: string;
  readonly onSignalChange: (signal: string) => void;
}) {
  const selector = useMemo(() => ({ agentId }), [agentId]);
  const composers = useComposers(selector);
  const contentSignal = useMemo(
    () => buildComposerPromptMetricsSignal(composers),
    [composers],
  );
  const revisionRef = useRef(0);
  useEffect(() => {
    revisionRef.current += 1;
    onSignalChange(`${revisionRef.current}:${contentSignal}`);
  }, [composers, contentSignal, onSignalChange]);
  return null;
}

export interface CreateComposerSwarmPillOptions {
  readonly workspaceBadgeRegistry: WorkspaceBadgeRegistry;
  readonly swarmDashboardPresenceRegistry?: SwarmDashboardPresenceRegistry;
  readonly resolveDashboardRootTarget: (
    workspaceId: string,
    agentId: string,
    cwd?: string,
  ) => Promise<ComposerSwarmPillPressTarget | null>;
  readonly resolveDashboardRootTargetDetailed?: (
    workspaceId: string,
    agentId: string,
    cwd?: string,
  ) => Promise<ComposerSwarmRootResolutionResult>;
  readonly openDashboardForRootTarget: (
    target: ComposerSwarmPillPressTarget,
    currentWorkspaceId: string,
    currentWorkspaceLayout: PluginWorkspaceLayout | undefined,
    currentAgentId?: string,
  ) => void;
}

export interface ComposerSwarmPillProps
  extends PluginComposerPillItemProps,
    CreateComposerSwarmPillOptions {
  readonly store?: WorkspaceBadgeHostStore | null;
  readonly composerMeasureSignal?: string;
}

function SwarmTargetCandidateRow({
  candidate,
  onSelectTarget,
  rowStyle,
  titleStyle,
  tagStyle,
  iconColor,
}: {
  readonly candidate: ComposerSwarmPillPressTarget;
  readonly onSelectTarget: (target: ComposerSwarmPillPressTarget) => void;
  readonly rowStyle: object;
  readonly titleStyle: object;
  readonly tagStyle: object;
  readonly iconColor: string;
}) {
  const agent = useAgent(candidate.rootCommanderId);
  const shortTag = formatShortAgentIdTag(candidate.rootCommanderId);
  const displayTitle = agent?.title?.trim() || shortTag;
  const showTag = displayTitle !== shortTag;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        onSelectTarget(candidate);
      }}
      style={rowStyle}
    >
      <Icon name="Zap" size={13} color={iconColor} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={titleStyle}>
        {displayTitle}
      </Text>
      {showTag ? (
        <Text numberOfLines={1} style={tagStyle}>
          {shortTag}
        </Text>
      ) : null}
    </Pressable>
  );
}

export const SWARM_TARGET_PICKER_LIST_MAX_HEIGHT = 320;

export function SwarmTargetPickerPopover({
  theme,
  close,
  candidates,
  onSelectTarget,
  readLivePillView,
  currentWorkspaceId,
}: PluginComposerPillPopoverProps & {
  readonly candidates: readonly ComposerSwarmPillPressTarget[];
  readonly onSelectTarget: (target: ComposerSwarmPillPressTarget) => void;
  readonly readLivePillView?: () => Pick<
    ComposerSwarmPillViewModel,
    "visible" | "swarmActive" | "verifiedRootCommanderIds"
  >;
  readonly currentWorkspaceId?: string;
}) {
  const { t } = useTranslation(swarmMessages);
  const [activeCandidates, setActiveCandidates] = useState<
    readonly ComposerSwarmPillPressTarget[]
  >(candidates);

  useEffect(() => {
    setActiveCandidates(candidates);
  }, [candidates]);

  const handleSelectCandidate = useCallback(
    (candidate: ComposerSwarmPillPressTarget) => {
      if (!readLivePillView) {
        close();
        onSelectTarget(candidate);
        return;
      }
      const liveView = readLivePillView();
      const decision = resolveComposerSwarmPickerSelection({
        selected: candidate,
        liveView,
        currentWorkspaceId,
      });
      if (decision.action === "open") {
        close();
        onSelectTarget(decision.target);
        return;
      }
      if (decision.action === "refresh") {
        setActiveCandidates(decision.candidates);
        return;
      }
      close();
    },
    [close, currentWorkspaceId, onSelectTarget, readLivePillView],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          padding: 12,
          gap: 8,
          minWidth: 220,
          maxWidth: 320,
        },
        header: {
          gap: 2,
        },
        title: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "700",
        },
        subtitle: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
        },
        listScroll: {
          maxHeight: SWARM_TARGET_PICKER_LIST_MAX_HEIGHT,
        },
        list: {
          gap: 6,
        },
        optionBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        optionTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
          flexShrink: 1,
          minWidth: 0,
        },
        optionTag: {
          color: theme.colors.foregroundMuted,
          fontSize: 10.5,
          fontWeight: "600",
          flexShrink: 0,
        },
      }),
    [theme],
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>{t("composerPill.chooseRunTitle")}</Text>
        <Text style={styles.subtitle}>
          {t("composerPill.chooseRunSubtitle")}
        </Text>
      </View>
      <ScrollView
        style={styles.listScroll}
        contentContainerStyle={styles.list}
        nestedScrollEnabled
      >
        {activeCandidates.map((candidate) => (
          <SwarmTargetCandidateRow
            key={candidate.rootCommanderId}
            candidate={candidate}
            onSelectTarget={handleSelectCandidate}
            rowStyle={styles.optionBtn}
            titleStyle={styles.optionTitle}
            tagStyle={styles.optionTag}
            iconColor={theme.colors.accent}
          />
        ))}
      </ScrollView>
    </View>
  );
}

export function ComposerSwarmPill({
  workspaceId,
  agentId,
  host,
  openPopover,
  workspaceBadgeRegistry,
  swarmDashboardPresenceRegistry,
  store: storeOverride,
  composerMeasureSignal,
  resolveDashboardRootTarget,
  resolveDashboardRootTargetDetailed,
  openDashboardForRootTarget,
}: ComposerSwarmPillProps) {
  const { t } = useTranslation(swarmMessages);
  const toast = useToast();
  const { values: settings } = useTeamSettingsStore();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const agentCwd = useAgent(agentId, (agent) => agent.cwd);
  const sessionIdentitySignature =
    useAgent(agentId, (agent) => buildSessionPillRefreshSignature(agent)) ?? "";
  const teamPolicySignature = useMemo(
    () => buildComposerSwarmPillPolicySignature(settings, workspaceId, agentCwd),
    [
      agentCwd,
      settings.enabled,
      settings.autoApplyToNewTopLevelAgents,
      settings.defaultPresetId,
      settings.workspaceOverrides,
      settings.excludedDirectories,
      workspaceId,
    ],
  );

  const [swarmNowMs, setSwarmNowMs] = useState<number>(() => Date.now());
  const [opening, setOpening] = useState<boolean>(false);
  const [watchedComposerSignal, setWatchedComposerSignal] =
    useState<string>("");
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const activeContextRef = useRef({
    workspaceId,
    agentId,
    clickSeq: 0,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (
      activeContextRef.current.workspaceId !== workspaceId ||
      activeContextRef.current.agentId !== agentId
    ) {
      activeContextRef.current = {
        workspaceId,
        agentId,
        clickSeq: activeContextRef.current.clickSeq + 1,
      };
    }
  }, [workspaceId, agentId]);

  useEffect(() => {
    setSwarmNowMs(Date.now());
  }, [settings.enabled, settings.swarmMode]);

  const store =
    storeOverride !== undefined
      ? storeOverride
      : workspaceBadgeRegistry.getOrCreateStore(host.id);
  const storeRef = useRef(store);
  storeRef.current = store;

  const subscribe = store ? store.subscribe : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (store ? store.getWorkspaceBadge(workspaceId) : null),
    [store, workspaceId],
  );

  const badge = useSyncExternalStore(
    subscribe,
    store ? getSnapshot : EMPTY_BADGE,
  );

  const view = useMemo(
    () =>
      deriveComposerSwarmPillView({
        teamEnabled: settings.enabled,
        swarmMode: settings.swarmMode,
        badge,
        nowMs: swarmNowMs,
      }),
    [settings.enabled, settings.swarmMode, badge, swarmNowMs],
  );

  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const supportsDesktopSplitPanes =
    isDesktopSplitPlatform(Platform?.OS) &&
    windowWidth >= PASEO_DESKTOP_SPLIT_MIN_WIDTH;

  const subscribePresence = swarmDashboardPresenceRegistry
    ? swarmDashboardPresenceRegistry.subscribe
    : NOOP_SUBSCRIBE;
  const getPresenceSnapshot = useCallback(
    () =>
      swarmDashboardPresenceRegistry
        ? swarmDashboardPresenceRegistry.getWorkspaceEntries(workspaceId)
        : EMPTY_PRESENCE_ENTRIES,
    [swarmDashboardPresenceRegistry, workspaceId],
  );
  const presenceEntries = useSyncExternalStore(
    subscribePresence,
    getPresenceSnapshot,
  );

  const pillViewRef = useRef<View | null>(null);
  const [measuredPillRect, setMeasuredPillRect] = useState<{
    readonly rect: SwarmDashboardWindowRect;
    readonly windowWidth: number;
    readonly windowHeight: number;
  } | null>(null);

  const effectivePillRect =
    measuredPillRect &&
    measuredPillRect.windowWidth === windowWidth &&
    measuredPillRect.windowHeight === windowHeight
      ? measuredPillRect.rect
      : null;

  useEffect(() => {
    setMeasuredPillRect((prev) =>
      prev &&
      prev.windowWidth === windowWidth &&
      prev.windowHeight === windowHeight
        ? prev
        : null,
    );
  }, [windowWidth, windowHeight]);

  const measurePillRect = useCallback(() => {
    if (!supportsDesktopSplitPanes) {
      return;
    }
    const node = pillViewRef.current as
      | (View & {
          measureInWindow?: (
            cb: (x: number, y: number, width: number, height: number) => void,
          ) => void;
        })
      | null;
    if (!node || typeof node.measureInWindow !== "function") {
      setMeasuredPillRect(null);
      return;
    }
    try {
      node.measureInWindow((x, y, width, height) => {
        if (!mountedRef.current) {
          return;
        }
        if (
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          !Number.isFinite(width) ||
          !Number.isFinite(height) ||
          width <= 0 ||
          height <= 0
        ) {
          setMeasuredPillRect(null);
          return;
        }
        setMeasuredPillRect((prev) => {
          if (
            prev &&
            prev.windowWidth === windowWidth &&
            prev.windowHeight === windowHeight &&
            prev.rect.x === x &&
            prev.rect.y === y &&
            prev.rect.width === width &&
            prev.rect.height === height
          ) {
            return prev;
          }
          return {
            rect: { x, y, width, height },
            windowWidth,
            windowHeight,
          };
        });
      });
    } catch {
      setMeasuredPillRect(null);
    }
  }, [supportsDesktopSplitPanes, windowHeight, windowWidth]);

  const selectConfirmedRightDashboardSignature = useCallback(
    (layoutState: PluginWorkspaceLayoutState) => {
      if (!view.visible || !supportsDesktopSplitPanes) {
        return "";
      }
      return listConfirmedRightSideSwarmDashboardRootIds({
        layoutState,
        panelId: SWARM_DASHBOARD_PANEL_ID,
        workspaceId,
        currentAgentId: agentId,
        supportsDesktopSplitPanes,
        presenceEntries,
        pillRect: effectivePillRect,
        pillWindowWidth: measuredPillRect?.windowWidth,
        pillWindowHeight: measuredPillRect?.windowHeight,
        currentWindowWidth: windowWidth,
        currentWindowHeight: windowHeight,
      }).join(",");
    },
    [
      agentId,
      effectivePillRect,
      measuredPillRect?.windowHeight,
      measuredPillRect?.windowWidth,
      presenceEntries,
      supportsDesktopSplitPanes,
      view.visible,
      windowHeight,
      windowWidth,
      workspaceId,
    ],
  );
  const selectLayoutStructureSignature = useCallback(
    (layoutState: PluginWorkspaceLayoutState) => {
      if (!view.visible || !supportsDesktopSplitPanes) {
        return "";
      }
      const panesSig = layoutState.panes
        .map((pane) => `${pane.id}:${pane.kind}:${pane.activeTabId ?? ""}`)
        .join(",");
      return `${layoutState.focusedPaneId ?? ""}|${layoutState.explorer?.visible ? "1" : "0"}|${panesSig}`;
    },
    [supportsDesktopSplitPanes, view.visible],
  );
  const layoutStructureSignature = useWorkspaceLayout(
    workspaceId,
    selectLayoutStructureSignature,
  );

  const visibleRightDashboardSignature = useWorkspaceLayout(
    workspaceId,
    selectConfirmedRightDashboardSignature,
  );
  const visibleRightDashboardRootIds = useMemo(
    () =>
      visibleRightDashboardSignature
        ? visibleRightDashboardSignature.split(",").filter(Boolean)
        : [],
    [visibleRightDashboardSignature],
  );

  const targetCacheKey = useMemo(
    () =>
      buildComposerSwarmPillTargetCacheKey({
        workspaceId,
        agentId,
        agentCwd,
        swarmActive: view.swarmActive,
        verifiedRootCommanderIds: view.verifiedRootCommanderIds,
        sessionIdentitySignature,
        teamPolicySignature,
      }),
    [
      agentCwd,
      agentId,
      sessionIdentitySignature,
      teamPolicySignature,
      view.swarmActive,
      view.verifiedRootCommanderIds,
      workspaceId,
    ],
  );
  const targetCacheKeyRef = useRef(targetCacheKey);
  targetCacheKeyRef.current = targetCacheKey;

  const [resolvedTargetCache, setResolvedTargetCache] =
    useState<ComposerSwarmPillResolvedTargetCache | null>(null);
  const targetResolutionSeqRef = useRef(0);
  const cacheInvalidationSeqRef = useRef(0);
  const resolveTargetInFlightKeyRef = useRef<string | null>(null);
  const hadVisibleRightDashboardRef = useRef(false);

  const resolveRootDetailed = useCallback(
    async (
      targetWorkspaceId: string,
      targetAgentId: string,
      targetCwd?: string,
    ): Promise<ComposerSwarmRootResolutionResult> => {
      if (resolveDashboardRootTargetDetailed) {
        try {
          return await resolveDashboardRootTargetDetailed(
            targetWorkspaceId,
            targetAgentId,
            targetCwd,
          );
        } catch {
          return { status: "error" };
        }
      }
      try {
        const target = await resolveDashboardRootTarget(
          targetWorkspaceId,
          targetAgentId,
          targetCwd,
        );
        return { status: "resolved", target };
      } catch {
        return { status: "error" };
      }
    },
    [resolveDashboardRootTarget, resolveDashboardRootTargetDetailed],
  );

  useEffect(() => {
    targetResolutionSeqRef.current += 1;
    cacheInvalidationSeqRef.current += 1;
    resolveTargetInFlightKeyRef.current = null;
  }, [targetCacheKey]);

  useEffect(() => {
    if (!view.visible || visibleRightDashboardRootIds.length === 0) {
      if (hadVisibleRightDashboardRef.current) {
        hadVisibleRightDashboardRef.current = false;
        setResolvedTargetCache(null);
      } else if (resolvedTargetCache?.status === "error") {
        setResolvedTargetCache(null);
      }
      return;
    }
    hadVisibleRightDashboardRef.current = true;
    if (resolvedTargetCache && resolvedTargetCache.key === targetCacheKey) {
      return;
    }
    if (resolveTargetInFlightKeyRef.current === targetCacheKey) {
      return;
    }

    const requestSeq = targetResolutionSeqRef.current + 1;
    targetResolutionSeqRef.current = requestSeq;
    resolveTargetInFlightKeyRef.current = targetCacheKey;
    let cancelled = false;
    const requestCacheKey = targetCacheKey;
    const capturedWorkspaceId = workspaceId;
    const capturedAgentId = agentId;
    const capturedAgentCwd = agentCwd ?? undefined;

    void resolveRootDetailed(
      capturedWorkspaceId,
      capturedAgentId,
      capturedAgentCwd,
    ).then((result) => {
      if (cancelled) {
        return;
      }
      if (resolveTargetInFlightKeyRef.current === requestCacheKey) {
        resolveTargetInFlightKeyRef.current = null;
      }
      if (
        !shouldCommitSwarmPillTargetResolution({
          mounted: mountedRef.current,
          requestSeq,
          latestSeq: targetResolutionSeqRef.current,
          requestCacheKey,
          currentCacheKey: targetCacheKeyRef.current,
        })
      ) {
        return;
      }
      if (result.status === "resolved") {
        setResolvedTargetCache({
          key: requestCacheKey,
          status: "ready",
          target: result.target,
        });
      } else {
        setResolvedTargetCache({
          key: requestCacheKey,
          status: "error",
          target: null,
        });
      }
    });

    return () => {
      cancelled = true;
      if (resolveTargetInFlightKeyRef.current === requestCacheKey) {
        resolveTargetInFlightKeyRef.current = null;
      }
    };
  }, [
    agentCwd,
    agentId,
    resolveRootDetailed,
    resolvedTargetCache,
    targetCacheKey,
    view.visible,
    visibleRightDashboardRootIds.length,
    workspaceId,
  ]);

  const dashboardVisibleInMainPane = shouldHideComposerSwarmPillForRightDashboard({
    visible: view.visible,
    swarmActive: view.swarmActive,
    verifiedRootCommanderIds: view.verifiedRootCommanderIds,
    currentWorkspaceId: workspaceId,
    currentTargetKey: targetCacheKey,
    visibleRightDashboardRootIds,
    resolvedTargetCache,
  });

  const effectiveComposerMeasureSignal =
    composerMeasureSignal ?? watchedComposerSignal;

  useEffect(() => {
    if (!view.visible || !supportsDesktopSplitPanes) {
      return;
    }
    measurePillRect();
  }, [
    dashboardVisibleInMainPane,
    effectiveComposerMeasureSignal,
    layoutStructureSignature,
    measurePillRect,
    presenceEntries,
    supportsDesktopSplitPanes,
    view.visible,
    windowHeight,
    windowWidth,
  ]);

  const swarmActiveForTimer = settings.enabled && view.swarmActive;
  const swarmExpiresAtMs = view.expiresAt;

  useEffect(() => {
    const controller = createSwarmExpiryWakeupController({
      active: swarmActiveForTimer,
      expiresAt: swarmExpiresAtMs,
      appState: AppState,
      onTick: (nextNowMs) => {
        if (mountedRef.current) {
          setSwarmNowMs(nextNowMs);
        }
      },
    });
    return () => {
      controller.dispose();
    };
  }, [swarmActiveForTimer, swarmExpiresAtMs]);

  const openTargetInMainPane = useCallback(
    (target: ComposerSwarmPillPressTarget) => {
      openDashboardForRootTarget(target, workspaceId, workspaceLayout, agentId);
    },
    [agentId, openDashboardForRootTarget, workspaceId, workspaceLayout],
  );

  const openPickedTargetInMainPane = useCallback(
    (target: ComposerSwarmPillPressTarget) => {
      try {
        openTargetInMainPane(target);
      } catch {
        toast.show(t("panel.openDashboardFailed"), {
          variant: "warning",
        });
      }
    },
    [openTargetInMainPane, t, toast],
  );

  const readLivePillViewForWorkspace = useCallback(
    (targetWorkspaceId: string) => {
      const liveNowMs = Date.now();
      const liveSettings = getSettingsStoreSnapshot().values;
      const liveBadge = storeRef.current
        ? storeRef.current.getWorkspaceBadge(targetWorkspaceId)
        : null;
      const liveView = deriveComposerSwarmPillView({
        teamEnabled: liveSettings.enabled,
        swarmMode: liveSettings.swarmMode,
        badge: liveBadge,
        nowMs: liveNowMs,
      });
      if (mountedRef.current && liveView.swarmActive !== view.swarmActive) {
        setSwarmNowMs(liveNowMs);
      }
      return {
        visible: liveView.visible,
        swarmActive: liveView.swarmActive,
        verifiedRootCommanderIds: liveView.verifiedRootCommanderIds,
      };
    },
    [view.swarmActive],
  );

  const handlePress = useCallback(async () => {
    if (inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    const capturedWorkspaceId = workspaceId;
    const capturedAgentId = agentId;
    const capturedClickSeq = activeContextRef.current.clickSeq + 1;
    activeContextRef.current = {
      workspaceId: capturedWorkspaceId,
      agentId: capturedAgentId,
      clickSeq: capturedClickSeq,
    };
    if (mountedRef.current) {
      setOpening(true);
    }
    try {
      const capturedAgentCwd = agentCwd ?? undefined;
      const requestSeq = targetResolutionSeqRef.current + 1;
      targetResolutionSeqRef.current = requestSeq;
      const requestCacheKey = targetCacheKeyRef.current;
      const capturedCacheInvalidationSeq = cacheInvalidationSeqRef.current;
      const isCacheContextStale = () =>
        targetCacheKeyRef.current !== requestCacheKey ||
        cacheInvalidationSeqRef.current !== capturedCacheInvalidationSeq;
      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: async () => {
          const result = await resolveRootDetailed(
            capturedWorkspaceId,
            capturedAgentId,
            capturedAgentCwd,
          );
          if (
            !isCacheContextStale() &&
            shouldCommitSwarmPillTargetResolution({
              mounted: mountedRef.current,
              requestSeq,
              latestSeq: targetResolutionSeqRef.current,
              requestCacheKey,
              currentCacheKey: targetCacheKeyRef.current,
            })
          ) {
            if (result.status === "resolved") {
              setResolvedTargetCache({
                key: requestCacheKey,
                status: "ready",
                target: result.target,
              });
            } else {
              setResolvedTargetCache({
                key: requestCacheKey,
                status: "error",
                target: null,
              });
            }
          }
          if (isCacheContextStale()) {
            return null;
          }
          if (result.status === "resolved") {
            return result.target;
          }
          return resolveDashboardRootTarget(
            capturedWorkspaceId,
            capturedAgentId,
            capturedAgentCwd,
          );
        },
        openDashboard: openTargetInMainPane,
        isContextStale: () =>
          activeContextRef.current.workspaceId !== capturedWorkspaceId ||
          activeContextRef.current.agentId !== capturedAgentId ||
          activeContextRef.current.clickSeq !== capturedClickSeq ||
          isCacheContextStale(),
        getLivePillView: () =>
          readLivePillViewForWorkspace(capturedWorkspaceId),
        currentWorkspaceId: capturedWorkspaceId,
        onChooseTarget: (candidates) => {
          openPopover((popoverProps) => (
            <SwarmTargetPickerPopover
              {...popoverProps}
              candidates={candidates}
              currentWorkspaceId={capturedWorkspaceId}
              readLivePillView={() =>
                readLivePillViewForWorkspace(capturedWorkspaceId)
              }
              onSelectTarget={openPickedTargetInMainPane}
            />
          ));
        },
        onNoRootCommander: () => {
          toast.show(t("panel.slashDashboardNoRootCommander"), {
            variant: "warning",
          });
        },
        onError: () => {
          toast.show(t("panel.openDashboardFailed"), {
            variant: "warning",
          });
        },
        isMounted: () => mountedRef.current,
      });
      await controller.press();
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setOpening(false);
      }
    }
  }, [
    resolveRootDetailed,
    resolveDashboardRootTarget,
    openTargetInMainPane,
    openPickedTargetInMainPane,
    readLivePillViewForWorkspace,
    openPopover,
    workspaceId,
    agentId,
    agentCwd,
    toast,
    t,
  ]);

  if (!view.visible) {
    return null;
  }

  const metricsWatcher =
    composerMeasureSignal === undefined ? (
      <ComposerSwarmMetricsWatcher
        agentId={agentId}
        onSignalChange={setWatchedComposerSignal}
      />
    ) : null;

  if (dashboardVisibleInMainPane) {
    return (
      <View
        ref={pillViewRef}
        collapsable={false}
        pointerEvents="none"
        style={HIDDEN_PILL_ANCHOR_STYLE}
        onLayout={measurePillRect}
      >
        {metricsWatcher}
      </View>
    );
  }

  const label =
    view.labelKind === "running"
      ? t("composerPill.runningLabel", { count: view.runningCount })
      : t("composerPill.boardLabel");
  const title =
    view.labelKind === "running"
      ? t("composerPill.a11yRunning", { count: view.runningCount })
      : t("composerPill.a11yBoard");

  return (
    <View ref={pillViewRef} collapsable={false} onLayout={measurePillRect}>
      {metricsWatcher}
      <ComposerPill
        icon="Zap"
        label={label}
        title={title}
        disabled={opening}
        onPress={handlePress}
      />
    </View>
  );
}

/**
 * Binds `<ComposerSwarmPill>` to a specific `contribute(client)` host registry
 * and dashboard opener so multiple hosts stay isolated and reuse the exact
 * root-target resolution logic from `index.client.tsx`.
 */
export function createComposerSwarmPill(
  options: CreateComposerSwarmPillOptions,
): ComponentType<PluginComposerPillItemProps> {
  return function BoundComposerSwarmPill(props: PluginComposerPillItemProps) {
    return <ComposerSwarmPill {...props} {...options} />;
  };
}
