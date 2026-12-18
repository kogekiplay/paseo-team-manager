import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  useAgent,
  useAgents,
  usePaseo,
  useRpc,
  useTranslation,
  useWorkspace,
  type PluginAgentPanelProps,
  type PluginSurfaceProps,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  archiveStaleSubagentsRpc,
  clearSessionOverridesRpc,
  getWorkspaceTeamStateRpc,
  type ArchiveStaleSubagentsOutput,
  type ResolvedMemberSummary,
  type ResolvedModelSpec,
  type WorkspaceTeamAgent,
  type WorkspaceTeamStateOutput,
} from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import { isSubagentLabels } from "../shared/policy.ts";
import {
  AUTO_PROVIDER,
  formatProviderModel,
  getMemberMaxConcurrency,
  getMemberModelSpecs,
  METADATA_KEYS,
  PARENT_AGENT_ID_LABEL,
  type TeamMember,
} from "../shared/settings.ts";
import { messages } from "./messages.ts";
import {
  getParallelBadgePalette,
  getPoolBadgePalette,
  getWorktreeBadgePalette,
  ModelPoolPillsList,
} from "./model-spec-pills.tsx";
import {
  openPluginSettings,
  patchTeamSettings,
  useTeamSettingsStore,
} from "./settings-store.ts";
import {
  classifyArchiveStaleOutcome,
  computeRoleSlotCounts,
  formatSessionOverrideTarget,
  formatWorktreeShortPath,
  groupPanelSubagents,
  localizeModeLabel,
  localizeThinkingLabel,
  updateWorkspaceOverride,
} from "./team-state.ts";

type Str = string;
type Bool = boolean;
type NullableStr = Str | null;
type NullableState = WorkspaceTeamStateOutput | null;

const PANEL_REFRESH_DEBOUNCE_MS = 250;

interface TeamPanelViewProps {
  readonly workspaceId: Str;
  readonly agentId?: Str;
  readonly agentStatus?: Str | null;
  readonly agentDisplaySignature?: Str | null;
  readonly isCommanderSession?: Bool | null;
  readonly revision: number;
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
  readonly navigation: PluginSurfaceProps["navigation"];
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
  agentId,
  agentStatus,
  agentDisplaySignature,
  isCommanderSession,
  revision,
  theme,
  layout,
  navigation,
}: TeamPanelViewProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const paseo = usePaseo();
  const fetchTeamState = useRpc(getWorkspaceTeamStateRpc);
  const clearSessionOverrides = useRpc(clearSessionOverridesRpc);
  const archiveStaleSubagents = useRpc(archiveStaleSubagentsRpc);
  const { revision: settingsRevision } = useTeamSettingsStore();

  const workspaceName = useWorkspace(
    workspaceId,
    (workspace) => workspace.title || workspace.name,
  );
  const workspaceDirectory = useWorkspace(
    workspaceId,
    (workspace) => workspace.directory,
  );

  const [state, setState] = useState<NullableState>(null);
  const [loading, setLoading] = useState<Bool>(true);
  const [refreshing, setRefreshing] = useState<Bool>(false);
  const [error, setError] = useState<NullableStr>(null);
  const [busyAction, setBusyAction] = useState<Bool>(false);
  const [archivingStale, setArchivingStale] = useState<Bool>(false);
  const archivingStaleRef = useRef<Bool>(false);
  const mountedRef = useRef<Bool>(true);
  const stateRef = useRef<NullableState>(null);
  stateRef.current = state;
  const reqIdRef = useRef(0);
  const scopeKeyRef = useRef<Str>("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const workspaceCommanderQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        agent.workspaceId === workspaceId &&
        !agent.background &&
        !isSubagentLabels(agent.labels),
    }),
    [workspaceId],
  );
  const workspaceCommanderRefs = useAgents(workspaceCommanderQuery);

  const trackedCommanderIdsKey = useMemo(() => {
    const ids = new Set<Str>();
    if (agentId) ids.add(agentId);
    if (state?.activeCommanderId) ids.add(state.activeCommanderId);
    for (const ref of workspaceCommanderRefs) {
      ids.add(ref.id);
    }
    if (state?.agents) {
      for (const item of state.agents) {
        if (item.isCommander) ids.add(item.agentId);
      }
    }
    return [...ids].sort().join(",");
  }, [agentId, state?.activeCommanderId, state?.agents, workspaceCommanderRefs]);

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
      groupBy: (agent: PluginAgentSnapshot) =>
        `${agent.id}|${agent.status}|${agent.workspaceId}`,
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

  const loadState = useCallback(
    async (options?: { readonly silent?: Bool }) => {
      const silent = options?.silent ?? false;
      const reqId = reqIdRef.current + 1;
      reqIdRef.current = reqId;

      if (!stateRef.current) {
        setLoading(true);
      } else if (!silent) {
        setRefreshing(true);
      }
      if (!silent) {
        setError(null);
      }

      try {
        const next = await fetchTeamState({
          workspaceId,
          agentId,
          cwd: workspaceDirectory ?? undefined,
        });
        if (reqIdRef.current !== reqId) return;
        setState(next);
        setError(null);
      } catch (err) {
        if (reqIdRef.current !== reqId) return;
        if (!stateRef.current || !silent) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqIdRef.current === reqId) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [fetchTeamState, workspaceId, agentId, workspaceDirectory],
  );

  useEffect(() => {
    const scopeKey = `${workspaceId}:${agentId ?? ""}`;
    const scopeChanged = scopeKeyRef.current !== scopeKey;
    scopeKeyRef.current = scopeKey;

    if (scopeChanged) {
      stateRef.current = null;
      setState(null);
      setLoading(true);
      void loadState({ silent: false });
      return;
    }

    const timer = setTimeout(() => {
      void loadState({ silent: true });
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

  const targetCommanderId = agentId ?? state?.activeCommanderId ?? null;

  const currentAgentRecord = useMemo(
    () =>
      agentId && state
        ? (state.agents.find((item) => item.agentId === agentId) ?? null)
        : null,
    [agentId, state],
  );

  const canArchiveStaleForCommander = useMemo(() => {
    const trimmedId = agentId?.trim();
    if (!trimmedId) return false;
    if (isCommanderSession === false) return false;
    if (currentAgentRecord) return currentAgentRecord.isCommander;
    return isCommanderSession === true;
  }, [agentId, currentAgentRecord, isCommanderSession]);

  const handleSessionMetadata = useCallback(
    async (enabled: Bool | null) => {
      if (!agentId) return;
      setBusyAction(true);
      try {
        await paseo.agents.ref(agentId).setMetadata({
          [METADATA_KEYS.teamEnabled]: enabled,
          ...(enabled === null || enabled === false
            ? { [METADATA_KEYS.presetId]: null }
            : {}),
        });
        toast.show(t("panel.metadataUpdatedToast"), { variant: "success" });
        await loadState({ silent: true });
      } catch (err) {
        toast.error(
          t("panel.actionFailedToast", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        setBusyAction(false);
      }
    },
    [agentId, paseo, toast, t, loadState],
  );

  const handleReloadSession = useCallback(async () => {
    if (!agentId) return;
    setBusyAction(true);
    try {
      await paseo.agents.ref(agentId).reload();
      toast.show(t("panel.reloadedToast"), { variant: "success" });
      await loadState({ silent: true });
    } catch (err) {
      toast.error(
        t("panel.actionFailedToast", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusyAction(false);
    }
  }, [agentId, paseo, toast, t, loadState]);

  const handleArchiveStaleSubagents = useCallback(async () => {
    const commanderId = agentId?.trim();
    if (!commanderId || !canArchiveStaleForCommander || archivingStaleRef.current) {
      return;
    }
    archivingStaleRef.current = true;
    setArchivingStale(true);
    setBusyAction(true);
    try {
      const result: ArchiveStaleSubagentsOutput = await archiveStaleSubagents({
        commanderId,
      });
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
      await loadState({ silent: true });
    } catch (err) {
      toast.error(
        t("settings.general.archiveStaleSubagentsErrorToast", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      archivingStaleRef.current = false;
      if (mountedRef.current) {
        setArchivingStale(false);
        setBusyAction(false);
      }
    }
  }, [
    agentId,
    canArchiveStaleForCommander,
    archiveStaleSubagents,
    toast,
    t,
    loadState,
  ]);

  const handleWorkspaceOverride = useCallback(
    async (enabled: Bool | null) => {
      setBusyAction(true);
      try {
        const ok = await patchTeamSettings((current) => ({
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
        }));
        if (ok) {
          toast.show(t("panel.overrideUpdatedToast"), { variant: "success" });
          await loadState({ silent: true });
        } else {
          toast.error(t("panel.actionFailedToast", { error: "save failed" }));
        }
      } catch (err) {
        toast.error(
          t("panel.actionFailedToast", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        setBusyAction(false);
      }
    },
    [workspaceId, toast, t, loadState],
  );

  const handleClearAllSessionOverrides = useCallback(async () => {
    if (!targetCommanderId) return;
    setBusyAction(true);
    try {
      const result = await clearSessionOverrides({
        agentId: targetCommanderId,
        clearAll: true,
      });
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
      await loadState({ silent: true });
    } catch (err) {
      toast.error(
        t("panel.actionFailedToast", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusyAction(false);
    }
  }, [targetCommanderId, clearSessionOverrides, toast, t, loadState]);

  const handleResetSingleSessionOverride = useCallback(
    async (roleId: Str) => {
      if (!targetCommanderId) return;
      setBusyAction(true);
      try {
        const result = await clearSessionOverrides({
          agentId: targetCommanderId,
          roleId,
        });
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
        await loadState({ silent: true });
      } catch (err) {
        toast.error(
          t("panel.actionFailedToast", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        setBusyAction(false);
      }
    },
    [targetCommanderId, clearSessionOverrides, toast, t, loadState],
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
    const map = new Map<Str, ResolvedMemberSummary>();
    if (state?.resolvedMembers) {
      for (const item of state.resolvedMembers) {
        map.set(item.memberId, item);
      }
    }
    return map;
  }, [state]);

  const slotCommanderId = useMemo(() => {
    if (!state) return agentId ?? null;
    if (agentId) {
      const current = state.agents.find((item) => item.agentId === agentId);
      if (current && !current.isCommander) {
        return current.parentAgentId ?? null;
      }
      return agentId;
    }
    return state.activeCommanderId ?? null;
  }, [state, agentId]);

  const roleSlotCounts = useMemo(
    () => computeRoleSlotCounts(state?.agents ?? [], slotCommanderId),
    [state?.agents, slotCommanderId],
  );

  const memberNameByRoleId = useMemo(() => {
    const map = new Map<Str, Str>();
    if (state?.activePreset.members) {
      for (const member of state.activePreset.members) {
        map.set(member.roleId.toLowerCase(), member.name);
      }
    }
    return map;
  }, [state?.activePreset.members]);

  const groupedAgentEntries = useMemo(
    () => (state ? groupPanelSubagents(state.agents) : []),
    [state],
  );
  const totalAgentCount = state?.agents.length ?? 0;

  const effectiveAgentStatus = useMemo(() => {
    if (agentStatus) return agentStatus;
    if (!agentId || !state) return null;
    return state.agents.find((item) => item.agentId === agentId)?.status ?? null;
  }, [agentStatus, agentId, state]);

  const isSessionRunning = effectiveAgentStatus === "running";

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

  const styles = useMemo(
    () =>
      StyleSheet.create({
        screen: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: layout.compact ? 14 : 20,
          gap: layout.compact ? 14 : 18,
        },
        card: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 12,
          padding: layout.compact ? 12 : 16,
          gap: 12,
        },
        headerRow: {
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 10,
        },
        headerTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        },
        headerActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
        },
        titleText: {
          color: theme.colors.foreground,
          fontSize: layout.compact ? 16 : 18,
          fontWeight: "600",
        },
        sectionTitle: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600",
        },
        subSectionTitle: {
          color: theme.colors.foregroundMuted,
          fontSize: 12.5,
          fontWeight: "600",
        },
        metaRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
        },
        pillBadge: {
          borderRadius: 999,
          borderWidth: 1,
          paddingHorizontal: 9,
          paddingVertical: 3,
          flexDirection: "row",
          alignSelf: "center",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
        },
        pillEnabled: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusSuccess,
        },
        pillDisabled: {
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
        pillTextSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 12,
          fontWeight: "600",
        },
        pillTextMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "500",
        },
        pillTextAccent: {
          color: theme.colors.accent,
          fontSize: 12,
          fontWeight: "600",
        },
        pillTextPool: {
          color: poolBadgePalette.text,
          fontSize: 12,
          fontWeight: "600",
        },
        pillTextParallel: {
          color: parallelBadgePalette.text,
          fontSize: 12,
          fontWeight: "600",
        },
        pillTextWorktree: {
          color: worktreeBadgePalette.text,
          fontSize: 12,
          fontWeight: "600",
        },
        pillTextWarning: {
          color: theme.colors.statusWarning,
          fontSize: 12,
          fontWeight: "600",
        },
        infoLine: {
          color: theme.colors.foreground,
          fontSize: 13,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12.5,
        },
        warningText: {
          color: theme.colors.statusWarning,
          fontSize: 12.5,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 13,
        },
        buttonRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
        },
        btn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: 7,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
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
          fontSize: 12.5,
          fontWeight: "500",
        },
        btnTextPrimary: {
          color: theme.colors.accentForeground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        itemCard: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: layout.compact ? 10 : 12,
          gap: 5,
        },
        itemHeader: {
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 6,
        },
        itemTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
          flex: 1,
        },
        itemTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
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
        overrideBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.accent,
          borderWidth: 1,
          borderRadius: 10,
          padding: layout.compact ? 10 : 12,
          gap: 8,
        },
        overrideRow: {
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 6,
        },
        roleGroupBox: {
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          backgroundColor: theme.colors.surface0,
          padding: layout.compact ? 8 : 10,
          gap: 8,
        },
        roleGroupHeader: {
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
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
          fontSize: 12,
          flexShrink: 1,
        },
      }),
    [
      theme,
      layout.compact,
      poolBadgePalette,
      parallelBadgePalette,
      worktreeBadgePalette,
    ],
  );

  const renderMemberCard = (member: TeamMember, isOptional: Bool) => {
    const resolved = resolvedByMemberId.get(member.id);
    const isFallback =
      resolved?.status === "fallback-host" ||
      resolved?.status === "fallback-caller";
    const poolSpecs = getPanelMemberPoolSpecs(member, resolved);
    const maxConcurrency =
      resolved?.maxConcurrency ?? getMemberMaxConcurrency(member);
    const slotCounts = roleSlotCounts[member.roleId.toLowerCase()];
    const runningCount = slotCounts?.runningCount ?? 0;
    const idleCount = slotCounts?.idleCount ?? 0;
    const showSlotSummary =
      maxConcurrency >= 2 || runningCount > 0 || idleCount > 0;
    const isAtCapacity = runningCount >= maxConcurrency;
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
          {maxConcurrency >= 2 ? (
            <View style={[styles.pillBadge, styles.pillParallel]}>
              <Text style={styles.pillTextParallel}>
                {t("panel.parallelBadge", {
                  count: maxConcurrency,
                })}
              </Text>
            </View>
          ) : null}
          {showSlotSummary ? (
            <View style={[styles.pillBadge, slotPillStyle]}>
              <Text style={slotTextStyle}>
                {t("panel.slotSummaryBadge", {
                  running: runningCount,
                  max: maxConcurrency,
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
            compact={layout.compact}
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
          <Text style={styles.mutedText}>{member.responsibilities.trim()}</Text>
        ) : null}
      </View>
    );
  };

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

            {item.isCommander ? (
              <View style={[styles.pillBadge, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("panel.commanderBadge")}
                </Text>
              </View>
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
          </View>

          {navigation?.openAgent ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => navigation.openAgent({ agentId: item.agentId })}
              style={styles.btn}
            >
              <Icon
                name="ExternalLink"
                size={13}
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
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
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

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {/* Top Status Card */}
      <View style={styles.card}>
        <View style={styles.headerRow}>
          <View style={styles.headerTitleRow}>
            <Icon
              icon={TEAM_MANAGER_ICON}
              size={18}
              color={theme.colors.foreground}
            />
            <Text style={styles.titleText}>
              {workspaceName ??
                (agentId ? t("panel.title") : t("panel.workspaceTitle"))}
            </Text>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              disabled={refreshing}
              onPress={() => void loadState({ silent: false })}
              style={[styles.btn, refreshing ? styles.btnDisabled : null]}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
              <Text style={styles.btnText}>{t("panel.refreshAction")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => openPluginSettings("team")}
              style={styles.btn}
            >
              <Icon name="Settings" size={13} color={theme.colors.foreground} />
              <Text style={styles.btnText}>{t("panel.openSettingsAction")}</Text>
            </Pressable>
          </View>
        </View>

        {state ? (
          <>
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

              <View style={[styles.pillBadge, styles.pillDisabled]}>
                <Text style={styles.pillTextMuted}>
                  {t("panel.decisionSourceLabel")}:{" "}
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
                  size={13}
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

            <Text style={styles.infoLine}>
              {t("panel.activePresetLabel")}: {state.activePreset.name} (
              {state.activePresetId})
            </Text>

            {state.excludedByDirectory ? (
              <Text style={styles.warningText}>
                {t("panel.excludedByLabel", {
                  rule: state.excludedByDirectory,
                })}
              </Text>
            ) : null}

            {state.cwd ? (
              <Text style={styles.mutedText}>{state.cwd}</Text>
            ) : null}
          </>
        ) : null}
      </View>

      {/* Quick Actions Card */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>{t("panel.quickActionsTitle")}</Text>
        {agentId ? (
          <>
            <View style={styles.buttonRow}>
              <Pressable
                accessibilityRole="button"
                disabled={busyAction}
                onPress={() => void handleSessionMetadata(true)}
                style={[
                  styles.btn,
                  styles.btnPrimary,
                  busyAction ? styles.btnDisabled : null,
                ]}
              >
                <Text style={styles.btnTextPrimary}>
                  {t("panel.sessionEnableAction")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={busyAction}
                onPress={() => void handleSessionMetadata(false)}
                style={[styles.btn, busyAction ? styles.btnDisabled : null]}
              >
                <Text style={styles.btnText}>
                  {t("panel.sessionDisableAction")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={busyAction}
                onPress={() => void handleSessionMetadata(null)}
                style={[styles.btn, busyAction ? styles.btnDisabled : null]}
              >
                <Text style={styles.btnText}>
                  {t("panel.sessionAutoAction")}
                </Text>
              </Pressable>
            </View>

            <View style={styles.listGap}>
              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={busyAction || isSessionRunning}
                  onPress={() => void handleReloadSession()}
                  style={[
                    styles.btn,
                    busyAction || isSessionRunning ? styles.btnDisabled : null,
                  ]}
                >
                  <Icon
                    name="RefreshCw"
                    size={13}
                    color={theme.colors.foreground}
                  />
                  <Text style={styles.btnText}>
                    {t("panel.reloadSessionAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={
                    busyAction || archivingStale || !canArchiveStaleForCommander
                  }
                  onPress={() => void handleArchiveStaleSubagents()}
                  style={[
                    styles.btn,
                    busyAction || archivingStale || !canArchiveStaleForCommander
                      ? styles.btnDisabled
                      : null,
                  ]}
                >
                  <Icon
                    name="Archive"
                    size={13}
                    color={theme.colors.foreground}
                  />
                  <Text style={styles.btnText}>
                    {archivingStale
                      ? t("panel.archivingStaleSubagentsAction")
                      : t("panel.archiveStaleSubagentsAction")}
                  </Text>
                </Pressable>
              </View>
              <Text style={styles.mutedText}>
                {isSessionRunning
                  ? t("panel.reloadRunningHint")
                  : t("panel.reloadSessionHint")}
              </Text>
            </View>
          </>
        ) : (
          <View style={styles.buttonRow}>
            <Pressable
              accessibilityRole="button"
              disabled={busyAction}
              onPress={() => void handleWorkspaceOverride(true)}
              style={[
                styles.btn,
                styles.btnPrimary,
                busyAction ? styles.btnDisabled : null,
              ]}
            >
              <Text style={styles.btnTextPrimary}>
                {t("panel.workspaceEnableAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busyAction}
              onPress={() => void handleWorkspaceOverride(false)}
              style={[styles.btn, busyAction ? styles.btnDisabled : null]}
            >
              <Text style={styles.btnText}>
                {t("panel.workspaceDisableAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busyAction}
              onPress={() => void handleWorkspaceOverride(null)}
              style={[styles.btn, busyAction ? styles.btnDisabled : null]}
            >
              <Text style={styles.btnText}>
                {t("panel.workspaceClearAction")}
              </Text>
            </Pressable>
          </View>
        )}
      </View>

      {/* Team Roster Card */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>{t("panel.rosterTitle")}</Text>

        {sessionOverrideEntries.length > 0 ? (
          <View style={styles.overrideBox}>
            <View style={styles.itemHeader}>
              <Text style={styles.itemTitle}>
                {t("panel.sessionOverridesTitle", {
                  count: sessionOverrideEntries.length,
                })}
              </Text>
              {targetCommanderId ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busyAction}
                  onPress={() => void handleClearAllSessionOverrides()}
                  style={[styles.btn, busyAction ? styles.btnDisabled : null]}
                >
                  <Icon
                    name="Trash2"
                    size={13}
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
                      disabled={busyAction}
                      onPress={() =>
                        void handleResetSingleSessionOverride(roleId)
                      }
                      style={[
                        styles.btn,
                        busyAction ? styles.btnDisabled : null,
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
              {optionalMembers.map((member) => renderMemberCard(member, true))}
            </View>
          </>
        ) : null}
      </View>

      {/* Workspace Sessions & Subagents Card */}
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
              return (
                <View
                  key={`role-group:${entry.roleId}`}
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
    </ScrollView>
  );
}

export function TeamAgentPanel({
  workspaceId,
  params,
  revision,
  theme,
  layout,
  navigation,
}: PluginAgentPanelProps) {
  const agentStatus = useAgent(params.agentId, (agent) => agent.status);
  const isCommanderSession = useAgent(
    params.agentId,
    (agent) => !agent.background && !isSubagentLabels(agent.labels),
  );
  const agentDisplaySignature = useAgent(params.agentId, (agent) => {
    const meta = agent.metadata;
    const enabled = meta[METADATA_KEYS.teamEnabled];
    const preset = meta[METADATA_KEYS.presetId];
    const overrides = meta[METADATA_KEYS.memberOverrides];
    return [
      agent.status,
      agent.provider,
      agent.model ?? "",
      agent.currentModeId ?? "",
      agent.thinkingOptionId ?? "",
      String(enabled ?? ""),
      String(preset ?? ""),
      overrides ? JSON.stringify(overrides) : "",
    ].join("|");
  });

  return (
    <TeamPanelView
      workspaceId={workspaceId}
      agentId={params.agentId}
      agentStatus={agentStatus}
      agentDisplaySignature={agentDisplaySignature}
      isCommanderSession={isCommanderSession}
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
  theme,
  layout,
  navigation,
}: PluginWorkspacePanelProps) {
  return (
    <TeamPanelView
      workspaceId={workspaceId}
      revision={revision}
      theme={theme}
      layout={layout}
      navigation={navigation}
    />
  );
}
