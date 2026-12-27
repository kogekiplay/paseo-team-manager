import {
  useAgent,
  useTranslation,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginWorkspaceLayout,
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
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { WorkspaceTeamBadge } from "../shared/contracts.ts";
import {
  createComposerSwarmPillPressHandler,
  createSwarmExpiryWakeupController,
  deriveComposerSwarmPillView,
  resolveComposerSwarmPickerSelection,
  type ComposerSwarmPillPressTarget,
  type ComposerSwarmPillViewModel,
} from "./settings-layout-model.ts";
import {
  getSettingsStoreSnapshot,
  useTeamSettingsStore,
} from "./settings-store.ts";
import { formatShortAgentIdTag } from "./swarm-dashboard-model.ts";
import { swarmMessages } from "./swarm-translations.ts";
import type {
  WorkspaceBadgeHostStore,
  WorkspaceBadgeRegistry,
} from "./workspace-badge-store.ts";

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_BADGE = (): WorkspaceTeamBadge | null => null;

export interface CreateComposerSwarmPillOptions {
  readonly workspaceBadgeRegistry: WorkspaceBadgeRegistry;
  readonly resolveDashboardRootTarget: (
    workspaceId: string,
    agentId: string,
    cwd?: string,
  ) => Promise<ComposerSwarmPillPressTarget | null>;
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
  store: storeOverride,
  resolveDashboardRootTarget,
  openDashboardForRootTarget,
}: ComposerSwarmPillProps) {
  const { t } = useTranslation(swarmMessages);
  const toast = useToast();
  const { values: settings } = useTeamSettingsStore();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const agentCwd = useAgent(agentId, (agent) => agent.cwd);

  const [swarmNowMs, setSwarmNowMs] = useState<number>(() => Date.now());
  const [opening, setOpening] = useState<boolean>(false);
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
      const controller = createComposerSwarmPillPressHandler({
        resolveRootTarget: () =>
          resolveDashboardRootTarget(
            capturedWorkspaceId,
            capturedAgentId,
            agentCwd ?? undefined,
          ),
        openDashboard: openTargetInMainPane,
        isContextStale: () =>
          activeContextRef.current.workspaceId !== capturedWorkspaceId ||
          activeContextRef.current.agentId !== capturedAgentId ||
          activeContextRef.current.clickSeq !== capturedClickSeq,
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

  const label =
    view.labelKind === "running"
      ? t("composerPill.runningLabel", { count: view.runningCount })
      : t("composerPill.boardLabel");
  const title =
    view.labelKind === "running"
      ? t("composerPill.a11yRunning", { count: view.runningCount })
      : t("composerPill.a11yBoard");

  return (
    <ComposerPill
      icon="Zap"
      label={label}
      title={title}
      disabled={opening}
      onPress={handlePress}
    />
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
