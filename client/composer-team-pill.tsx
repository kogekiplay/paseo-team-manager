import {
  useAgent,
  useRpc,
  useTranslation,
  useWorkspace,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  getSessionTeamStateRpc,
  setSessionTeamModeRpc,
  type SessionTeamStateOutput,
  type SetSessionTeamModeInput,
} from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import { resolveSessionIdentity } from "../shared/policy.ts";
import { SETTINGS_ID } from "../shared/settings.ts";
import { messages } from "./messages.ts";
import {
  notifySessionStateRefresh,
  runWithSessionActionLock,
  subscribeSessionStateRefresh,
  useIsSessionActionLocked,
} from "./session-action-lock.ts";
import {
  buildSessionPillRefreshSignature,
  deriveComposerAutoOptionDisplay,
  deriveComposerTeamPillView,
  type ComposerTeamPillViewModel,
} from "./settings-layout-model.ts";
import { useTeamSettingsStore } from "./settings-store.ts";

type Str = string;
type Bool = boolean;

const useWorkspaceIfAvailable =
  typeof useWorkspace === "function" ? useWorkspace : () => null;

function useSessionTeamPillState(agentId: Str, workspaceId: Str) {
  const fetchSessionState = useRpc(getSessionTeamStateRpc);
  const {
    values: settings,
    revision: settingsRevision,
    loaded: settingsLoaded,
  } = useTeamSettingsStore();

  const agentReady = useAgent(agentId, () => true) === true;
  const liveStatus = useAgent(agentId, (agent) => agent.status);
  const agentCwd = useAgent(agentId, (agent) => agent.cwd);
  const refreshSignature = useAgent(agentId, (agent) =>
    buildSessionPillRefreshSignature(agent),
  );
  // A successful session RPC is authoritative even in a workspace without a project.
  const isProjectlessWorkspace =
    useWorkspaceIfAvailable(workspaceId, (workspace) => workspace?.projectId === null) === true;
  const localRoleId = useAgent(agentId, (agent) => {
    if (!isProjectlessWorkspace) return null;
    const identity = resolveSessionIdentity(agent);
    return identity.kind === "team-member" ? identity.roleId : null;
  });

  const [sessionState, setSessionState] =
    useState<SessionTeamStateOutput | null>(null);
  const [loading, setLoading] = useState<Bool>(true);
  const [error, setError] = useState<Str | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const mountedRef = useRef(true);
  const reqIdRef = useRef(0);
  const targetKeyRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(
    () =>
      subscribeSessionStateRefresh(agentId, () => {
        if (mountedRef.current) {
          setRefreshTick((n) => n + 1);
        }
      }),
    [agentId],
  );

  const loadState = useCallback(
    async (options?: { readonly silent?: Bool }) => {
      const silent = options?.silent ?? false;
      const reqId = reqIdRef.current + 1;
      reqIdRef.current = reqId;
      if (!silent && mountedRef.current) {
        setLoading(true);
        setError(null);
      }
      try {
        const next = await fetchSessionState({
          agentId,
          workspaceId,
          cwd: agentCwd ?? undefined,
        });
        if (!mountedRef.current || reqIdRef.current !== reqId) return;
        setSessionState(next);
        setError(null);
        setLoading(false);
      } catch (err) {
        if (!mountedRef.current || reqIdRef.current !== reqId) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [fetchSessionState, agentId, workspaceId, agentCwd],
  );

  const workspaceOverrideKey = useMemo(() => {
    const ov = settings.workspaceOverrides[workspaceId];
    return `${settings.enabled}|${settings.autoApplyToNewTopLevelAgents}|${settings.defaultPresetId}|${ov?.enabled ?? ""}|${ov?.presetId ?? ""}|${settings.excludedDirectories.join(",")}`;
  }, [settings, workspaceId]);

  useEffect(() => {
    const targetKey = `${workspaceId}:${agentId}`;
    const changed = targetKeyRef.current !== targetKey;
    targetKeyRef.current = targetKey;
    if (changed) {
      setSessionState(null);
      setError(null);
      setLoading(true);
    }
    if (!agentReady) {
      return;
    }
    void loadState({ silent: !changed });
  }, [
    loadState,
    agentReady,
    agentId,
    workspaceId,
    refreshSignature,
    settingsRevision,
    workspaceOverrideKey,
    refreshTick,
  ]);

  const view = useMemo(
    () =>
      deriveComposerTeamPillView({
        globalEnabled: settings.enabled,
        settingsLoaded,
        agentReady,
        isProjectlessWorkspace,
        localRoleId,
        liveStatus,
        sessionState,
        loading,
        error,
      }),
    [
      settings.enabled,
      settingsLoaded,
      agentReady,
      isProjectlessWorkspace,
      localRoleId,
      liveStatus,
      sessionState,
      loading,
      error,
    ],
  );

  return {
    settings,
    sessionState,
    view,
    error,
    reloadState: () => loadState({ silent: false }),
  };
}

function useTeamTranslation() {
  return useTranslation(messages);
}

type TeamTranslateFn = ReturnType<typeof useTeamTranslation>["t"];

function formatConflictReason(
  t: TeamTranslateFn,
  reason: SessionTeamStateOutput["conflictReason"],
): Str {
  if (reason === "parent-mismatch") {
    return t("composer.conflictReasons.parent-mismatch");
  }
  if (reason === "role-and-commander-conflict") {
    return t("composer.conflictReasons.role-and-commander-conflict");
  }
  return t("composer.conflictReasons.unknown");
}

function formatCapabilityReason(
  t: TeamTranslateFn,
  reason: Str,
  disabledTools: readonly Str[],
): Str {
  if (reason === "tools-unavailable") {
    return t("composer.capabilityReasons.tools-unavailable");
  }
  if (reason === "prompt-unavailable") {
    return t("composer.capabilityReasons.prompt-unavailable");
  }
  if (reason === "disabled-tools") {
    return disabledTools.length > 0
      ? t("composer.capabilityReasons.disabled-tools", {
          tools: disabledTools.join(", "),
        })
      : t("composer.capabilityReasons.disabled-tools-generic");
  }
  return reason;
}

function buildPillLabel(
  t: TeamTranslateFn,
  view: ComposerTeamPillViewModel,
): Str {
  let base: Str;
  switch (view.state) {
    case "loading":
      return t("composer.loadingLabel");
    case "error":
      return t("composer.errorLabel");
    case "projectless-unavailable":
      return view.roleId
        ? t("composer.projectlessMemberLabel", { role: view.roleId })
        : t("composer.projectlessLabel");
    case "global-disabled":
      return t("composer.globalDisabledLabel");
    case "conflict":
      return t("composer.conflictLabel");
    case "team-member":
      base = t("composer.memberLabel", { role: view.roleId ?? "member" });
      break;
    case "unmanaged-child":
      base = view.hasPendingHistoricalConfirmation
        ? t("composer.unmanagedChildPendingLabel")
        : t("composer.unmanagedChildLabel");
      break;
    case "nested-commander":
      base = view.effectiveEnabled
        ? t("composer.nestedActiveLabel", {
            preset: view.activePresetName ?? view.activePresetId ?? "",
          })
        : t("composer.nestedOffLabel");
      break;
    case "root-commander":
      if (!view.effectiveEnabled) {
        base = t("composer.rootOffLabel");
      } else if (view.isFollowingDefault) {
        base = t("composer.rootDefaultLabel", {
          preset: view.activePresetName ?? view.activePresetId ?? "",
        });
      } else {
        base = view.activePresetName ?? view.activePresetId ?? t("composer.title");
      }
      break;
    default:
      base = t("composer.title");
  }

  if (view.showPendingReload) {
    return `${base} · ${t("composer.pendingReloadSuffix")}`;
  }
  if (
    view.capabilitiesLimited &&
    (view.effectiveEnabled || view.state === "team-member")
  ) {
    return `${base} · ${t("composer.limitedToolsSuffix")}`;
  }
  return base;
}

function ComposerTeamPillPopover({
  workspaceId,
  agentId,
  theme,
  layout,
  close,
  openScreen,
}: PluginComposerPillPopoverProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const setSessionMode = useRpc(setSessionTeamModeRpc);
  const { settings, view, error, reloadState } = useSessionTeamPillState(
    agentId,
    workspaceId,
  );

  const [selectedPromotePresetId, setSelectedPromotePresetId] = useState<Str>(
    () => view.activePresetId ?? settings.defaultPresetId,
  );
  const [actionBusy, setActionBusy] = useState(false);
  const [reloadingSession, setReloadingSession] = useState(false);
  const sessionLocked = useIsSessionActionLocked(agentId);
  const isBusy = actionBusy || sessionLocked;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const preferred = view.activePresetId ?? settings.defaultPresetId;
    if (
      preferred &&
      settings.presets.some((preset) => preset.id === preferred)
    ) {
      setSelectedPromotePresetId(preferred);
    } else if (settings.presets[0]) {
      setSelectedPromotePresetId(settings.presets[0].id);
    }
  }, [view.activePresetId, settings.defaultPresetId, settings.presets]);

  const runModeAction = useCallback(
    async (input: SetSessionTeamModeInput) => {
      await runWithSessionActionLock(agentId, async () => {
        if (mountedRef.current) {
          setActionBusy(true);
        }
        try {
          const result = await setSessionMode(input);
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
            notifySessionStateRefresh(agentId);
            return;
          }
          if (result.reloaded) {
            toast.show(t("composer.modeSavedReloadedToast"), {
              variant: "success",
            });
          } else {
            toast.show(t("composer.modeSavedPendingReloadToast"), {
              variant: "info",
            });
          }
          notifySessionStateRefresh(agentId);
        } catch (err) {
          toast.error(
            t("composer.modeUpdateFailedToast", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
          notifySessionStateRefresh(agentId);
        } finally {
          if (mountedRef.current) {
            setActionBusy(false);
          }
        }
      });
    },
    [setSessionMode, agentId, toast, t],
  );

  const handleReloadNow = useCallback(async () => {
    if (!view.canReloadNow) return;
    await runWithSessionActionLock(agentId, async () => {
      if (mountedRef.current) {
        setActionBusy(true);
        setReloadingSession(true);
      }
      try {
        const result = await setSessionMode({
          agentId,
          action: "reload_if_idle",
        });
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
        notifySessionStateRefresh(agentId);
      } catch (err) {
        toast.error(
          t("panel.actionFailedToast", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        notifySessionStateRefresh(agentId);
      } finally {
        if (mountedRef.current) {
          setActionBusy(false);
          setReloadingSession(false);
        }
      }
    });
  }, [setSessionMode, agentId, view.canReloadNow, toast, t]);

  const parentDisplay = view.parentTitle || view.parentAgentId;
  const projectlessUnavailable = view.state === "projectless-unavailable";

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          width: layout.compact ? "100%" : 340,
          maxHeight: layout.compact ? 480 : 520,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: 14,
          gap: 10,
        },
        header: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        headerTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          flex: 1,
        },
        title: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600",
        },
        subtitle: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        sectionLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "600",
          marginTop: 2,
        },
        infoBox: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 10,
          gap: 5,
        },
        warningBox: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.statusWarning,
          borderWidth: 1,
          borderRadius: 10,
          padding: 10,
          gap: 6,
        },
        dangerBox: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.statusDanger,
          borderWidth: 1,
          borderRadius: 10,
          padding: 10,
          gap: 6,
        },
        boxTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        warningTitle: {
          color: theme.colors.statusWarning,
          fontSize: 12.5,
          fontWeight: "600",
        },
        dangerTitle: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
          fontWeight: "600",
        },
        bodyText: {
          color: theme.colors.foreground,
          fontSize: 12,
          lineHeight: 17,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
        },
        optionList: {
          gap: 6,
        },
        optionRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 8,
        },
        optionRowSelected: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        optionTextWrap: {
          flex: 1,
          gap: 2,
        },
        optionLabel: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        optionDesc: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        btn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 11,
          paddingVertical: 7,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
        },
        btnPrimary: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        btnDanger: {
          borderColor: theme.colors.statusDanger,
        },
        btnDisabled: {
          opacity: 0.45,
        },
        btnText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        btnTextPrimary: {
          color: theme.colors.accentForeground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        btnTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
          fontWeight: "600",
        },
        iconBtn: {
          padding: 4,
          borderRadius: 6,
        },
        divider: {
          height: StyleSheet.hairlineWidth,
          backgroundColor: theme.colors.border,
          marginVertical: 2,
        },
      }),
    [theme, layout.compact],
  );

  const workspaceOverride = settings.workspaceOverrides[workspaceId];
  const defaultPreset = useMemo(() => {
    const fallbackPresetId =
      workspaceOverride?.presetId ?? settings.defaultPresetId;
    return (
      (fallbackPresetId
        ? settings.presets.find((item) => item.id === fallbackPresetId)
        : undefined) ??
      settings.presets.find((item) => item.id === settings.defaultPresetId) ??
      settings.presets[0]
    );
  }, [
    settings.presets,
    settings.defaultPresetId,
    workspaceOverride?.presetId,
  ]);

  const autoOptionDisplay = deriveComposerAutoOptionDisplay({
    state: view.state,
    globalEnabled: settings.enabled,
    autoApplyToNewTopLevelAgents: settings.autoApplyToNewTopLevelAgents,
    workspaceOverrideEnabled: workspaceOverride?.enabled ?? null,
    excludedByDirectory: view.excludedByDirectory,
    defaultPresetName: defaultPreset?.name ?? null,
    autoModePreview: view.autoModePreview,
  });

  const autoDescription =
    autoOptionDisplay.kind === "nested-default" && autoOptionDisplay.presetName
      ? t("composer.autoDescNestedDefault", {
          preset: autoOptionDisplay.presetName,
        })
      : autoOptionDisplay.kind === "default" && autoOptionDisplay.presetName
        ? t("composer.autoDescDefault", {
            preset: autoOptionDisplay.presetName,
          })
        : autoOptionDisplay.kind === "workspace-disabled"
          ? t("composer.autoDescWorkspaceDisabled")
          : autoOptionDisplay.kind === "excluded-directory"
            ? t("composer.autoDescExcludedDirectory")
            : t("composer.autoDescDisabled");

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
    >
      <View style={styles.header}>
        <View style={styles.headerTitleRow}>
          <Icon
            icon={TEAM_MANAGER_ICON}
            size={16}
            color={theme.colors.foreground}
          />
          <Text numberOfLines={1} style={styles.title}>
            {t("composer.popoverTitle")}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={close}
          style={styles.iconBtn}
        >
          <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {parentDisplay ? (
        <Text numberOfLines={1} style={styles.subtitle}>
          {t("composer.parentLabel", { parent: parentDisplay })}
        </Text>
      ) : null}

      {view.state === "loading" ? (
        <View style={styles.infoBox}>
          <Text style={styles.mutedText}>{t("composer.loadingDetail")}</Text>
        </View>
      ) : null}

      {projectlessUnavailable || view.state === "error" ? (
        <View style={projectlessUnavailable ? styles.infoBox : styles.dangerBox}>
          <Text style={projectlessUnavailable ? styles.boxTitle : styles.dangerTitle}>
            {projectlessUnavailable ? t("composer.projectlessTitle") : t("composer.errorLabel")}
          </Text>
          {projectlessUnavailable && view.roleId ? (
            <Text style={styles.mutedText}>
              {t("composer.roleLabel", { role: view.roleId })}
            </Text>
          ) : null}
          <Text style={styles.bodyText}>
            {projectlessUnavailable ? t("composer.projectlessHint") : error}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void reloadState()}
            style={styles.btn}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{t("composer.retryAction")}</Text>
          </Pressable>
        </View>
      ) : null}

      {view.state === "global-disabled" ? (
        <View style={styles.infoBox}>
          <Text style={styles.boxTitle}>
            {t("composer.globalDisabledLabel")}
          </Text>
          <Text style={styles.mutedText}>
            {t("composer.globalDisabledHint")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              close();
              openScreen({ screenId: SETTINGS_ID });
            }}
            style={styles.btn}
          >
            <Icon name="Settings" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>
              {t("composer.openSettingsAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {view.showPendingReload ? (
        <View style={styles.warningBox}>
          <Text style={styles.warningTitle}>
            {t("composer.pendingReloadTitle")}
          </Text>
          <Text style={styles.mutedText}>
            {view.canReloadNow
              ? t("composer.pendingReloadIdleHint")
              : view.liveStatus === "running"
                ? t("composer.pendingReloadBusyHint")
                : t("composer.pendingReloadNotIdleHint")}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={isBusy || !view.canReloadNow}
            onPress={() => void handleReloadNow()}
            style={[
              styles.btn,
              view.canReloadNow ? styles.btnPrimary : null,
              isBusy || !view.canReloadNow ? styles.btnDisabled : null,
            ]}
          >
            <Icon
              name="RefreshCw"
              size={13}
              color={
                view.canReloadNow
                  ? theme.colors.accentForeground
                  : theme.colors.foreground
              }
            />
            <Text
              style={
                view.canReloadNow ? styles.btnTextPrimary : styles.btnText
              }
            >
              {reloadingSession
                ? t("composer.reloadingAction")
                : t("composer.reloadNowAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {view.capabilitiesLimited &&
      view.state !== "loading" &&
      view.state !== "error" &&
      view.state !== "global-disabled" ? (
        <View style={styles.warningBox}>
          <Text style={styles.warningTitle}>
            {t("composer.capabilitiesLimitedTitle")}
          </Text>
          {view.capabilityReasons.map((reason) => (
            <Text key={reason} style={styles.mutedText}>
              • {formatCapabilityReason(t, reason, view.disabledTools)}
            </Text>
          ))}
        </View>
      ) : null}

      {view.state === "conflict" ? (
        <View style={styles.dangerBox}>
          <Text style={styles.dangerTitle}>{t("composer.conflictLabel")}</Text>
          <Text style={styles.bodyText}>
            {formatConflictReason(t, view.conflictReason)}
          </Text>
        </View>
      ) : null}

      {view.state === "team-member" ? (
        <View style={styles.infoBox}>
          <Text style={styles.boxTitle}>
            {t("composer.memberLabel", { role: view.roleId ?? "member" })}
          </Text>
          {view.activePresetName ? (
            <Text style={styles.mutedText}>
              {t("composer.presetLabel", { preset: view.activePresetName })}
            </Text>
          ) : null}
          <Text style={styles.mutedText}>
            {t("composer.memberReadOnlyHint")}
          </Text>
        </View>
      ) : null}

      {view.state === "unmanaged-child" ? (
        <View style={styles.optionList}>
          {view.hasPendingHistoricalConfirmation ? (
            <View style={styles.warningBox}>
              <Text style={styles.warningTitle}>
                {t("composer.historicalConfirmationTitle")}
              </Text>
              <Text style={styles.mutedText}>
                {t("composer.historicalConfirmationHint", {
                  preset:
                    view.activePresetName ??
                    view.activePresetId ??
                    defaultPreset?.name ??
                    "",
                })}
              </Text>
            </View>
          ) : (
            <View style={styles.infoBox}>
              <Text style={styles.boxTitle}>
                {t("composer.unmanagedChildLabel")}
              </Text>
              <Text style={styles.mutedText}>
                {t("composer.unmanagedChildHint")}
              </Text>
            </View>
          )}

          <Text style={styles.sectionLabel}>
            {t("composer.enableNestedCommanderPresetLabel")}
          </Text>
          <View style={styles.optionList}>
            {settings.presets.map((preset) => {
              const selected = selectedPromotePresetId === preset.id;
              const activeCount = preset.members.filter((m) => m.enabled).length;
              return (
                <Pressable
                  key={preset.id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  disabled={isBusy}
                  onPress={() => setSelectedPromotePresetId(preset.id)}
                  style={[
                    styles.optionRow,
                    selected ? styles.optionRowSelected : null,
                    isBusy ? styles.btnDisabled : null,
                  ]}
                >
                  <View style={styles.optionTextWrap}>
                    <Text style={styles.optionLabel}>{preset.name}</Text>
                    <Text style={styles.optionDesc}>
                      {t("composer.presetDesc", { count: activeCount })}
                    </Text>
                  </View>
                  {selected ? (
                    <Icon name="Check" size={15} color={theme.colors.accent} />
                  ) : null}
                </Pressable>
              );
            })}
          </View>

          <Pressable
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() =>
              void runModeAction({
                agentId,
                action: "enable_nested_commander",
                presetId: selectedPromotePresetId || undefined,
              })
            }
            style={[
              styles.btn,
              styles.btnPrimary,
              isBusy ? styles.btnDisabled : null,
            ]}
          >
            <Icon
              icon={TEAM_MANAGER_ICON}
              size={14}
              color={theme.colors.accentForeground}
            />
            <Text style={styles.btnTextPrimary}>
              {t("composer.enableNestedCommanderAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {view.canSwitchCommanderMode ? (
        <View style={styles.optionList}>
          {view.excludedByDirectory && !view.effectiveEnabled ? (
            <View style={styles.warningBox}>
              <Text style={styles.mutedText}>
                {t("composer.excludedDirectoryHint", {
                  rule: view.excludedByDirectory,
                })}
              </Text>
            </View>
          ) : null}

          <Text style={styles.sectionLabel}>
            {t("composer.modeSectionTitle")}
          </Text>

          <Pressable
            accessibilityRole="radio"
            accessibilityState={{
              selected: view.activeModeSelection === "auto",
            }}
            disabled={isBusy}
            onPress={() => void runModeAction({ agentId, action: "auto" })}
            style={[
              styles.optionRow,
              view.activeModeSelection === "auto"
                ? styles.optionRowSelected
                : null,
              isBusy ? styles.btnDisabled : null,
            ]}
          >
            <View style={styles.optionTextWrap}>
              <Text style={styles.optionLabel}>{t("composer.autoLabel")}</Text>
              <Text style={styles.optionDesc}>{autoDescription}</Text>
            </View>
            {view.activeModeSelection === "auto" ? (
              <Icon name="Check" size={15} color={theme.colors.accent} />
            ) : null}
          </Pressable>

          <Pressable
            accessibilityRole="radio"
            accessibilityState={{
              selected: view.activeModeSelection === "off",
            }}
            disabled={isBusy}
            onPress={() => void runModeAction({ agentId, action: "off" })}
            style={[
              styles.optionRow,
              view.activeModeSelection === "off"
                ? styles.optionRowSelected
                : null,
              isBusy ? styles.btnDisabled : null,
            ]}
          >
            <View style={styles.optionTextWrap}>
              <Text style={styles.optionLabel}>{t("composer.offLabel")}</Text>
              <Text style={styles.optionDesc}>{t("composer.offDesc")}</Text>
            </View>
            {view.activeModeSelection === "off" ? (
              <Icon name="Check" size={15} color={theme.colors.accent} />
            ) : null}
          </Pressable>

          <Text style={styles.sectionLabel}>
            {t("composer.presetSectionTitle")}
          </Text>
          {settings.presets.map((preset) => {
            const selected = view.activeModeSelection === `preset:${preset.id}`;
            const activeCount = preset.members.filter((m) => m.enabled).length;
            return (
              <Pressable
                key={preset.id}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                disabled={isBusy}
                onPress={() =>
                  void runModeAction({
                    agentId,
                    action: "preset",
                    presetId: preset.id,
                  })
                }
                style={[
                  styles.optionRow,
                  selected ? styles.optionRowSelected : null,
                  isBusy ? styles.btnDisabled : null,
                ]}
              >
                <View style={styles.optionTextWrap}>
                  <Text style={styles.optionLabel}>{preset.name}</Text>
                  <Text style={styles.optionDesc}>
                    {t("composer.presetDesc", { count: activeCount })}
                  </Text>
                </View>
                {selected ? (
                  <Icon name="Check" size={15} color={theme.colors.accent} />
                ) : null}
              </Pressable>
            );
          })}

          {view.state === "nested-commander" ? (
            <>
              <View style={styles.divider} />
              <Pressable
                accessibilityRole="button"
                disabled={isBusy || view.disableNestedCommanderBlockedByLabel}
                onPress={() =>
                  void runModeAction({
                    agentId,
                    action: "disable_nested_commander",
                  })
                }
                style={[
                  styles.btn,
                  styles.btnDanger,
                  isBusy || view.disableNestedCommanderBlockedByLabel
                    ? styles.btnDisabled
                    : null,
                ]}
              >
                <Text style={styles.btnTextDanger}>
                  {t("composer.disableNestedCommanderAction")}
                </Text>
              </Pressable>
              {view.disableNestedCommanderBlockedByLabel ? (
                <Text style={styles.mutedText}>
                  {t("composer.disableNestedCommanderLabelManagedHint")}
                </Text>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

export function ComposerTeamPill({
  workspaceId,
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const { t } = useTranslation(messages);
  const { view } = useSessionTeamPillState(agentId, workspaceId);

  const label = useMemo(() => buildPillLabel(t, view), [t, view]);

  const handlePress = useCallback(() => {
    if (view.pillDisabled) return;
    openPopover(ComposerTeamPillPopover);
  }, [openPopover, view.pillDisabled]);

  if (!view.visible) {
    return null;
  }

  return (
    <ComposerPill
      icon={TEAM_MANAGER_ICON}
      label={label}
      title={`${t("composer.title")}: ${label}`}
      disabled={view.pillDisabled}
      onPress={handlePress}
    />
  );
}
