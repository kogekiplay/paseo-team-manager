import {
  useRpc,
  useSettings,
  useSubscription,
  useTranslation,
  type PluginScreenProps,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  Markdown,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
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
  resolvePresetMembers,
  type ResolvedTeamMember,
} from "../shared/catalog-defaults.ts";
import {
  archiveStaleSubagentsRpc,
  getDesktopQaStatusRpc,
  getProviderCatalogRpc,
  getSwarmRuntimeStatusRpc,
  previewCommanderPromptRpc,
  refreshDesktopQaRpc,
  reloadIdleSessionsRpc,
  swarmRuntimeStatusSubscription,
  type ArchiveStaleSubagentsOutput,
  type DesktopQaRecheckState,
  type DesktopQaStatusOutput,
  type ProviderCatalogEntry,
  type ProviderCatalogOutput,
  type ReloadIdleSessionsOutput,
  type SwarmRuntimeStatusOutput,
} from "../shared/contracts.ts";
import {
  applyDesktopQaPatch,
  resolveDesktopQaDeciderPolicy,
  resolveDesktopQaSettings,
} from "../shared/desktop-qa-settings.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import {
  buildCommanderPrompt,
  buildSubagentRolePrompt,
} from "../shared/prompt-builder.ts";
import {
  AUTO_PROVIDER,
  formatProviderModel,
  getMemberMaxConcurrency,
  getMemberModelSpecs,
  teamSettings,
  type TeamMember,
  type TeamPreset,
  type TeamSettingsValues,
} from "../shared/settings.ts";
import {
  applySwarmModePatch,
  buildSwarmModeTogglePatch,
  DEFAULT_SWARM_MODE_SETTINGS,
  normalizeSwarmModeSettings,
  resolveEffectiveMemberConcurrency,
  resolveSwarmExpiryMode,
  resolveSwarmModeState,
  type ResolvedSwarmModeState,
} from "../shared/swarm-mode.ts";
import { getAccentTextColor } from "./accent-text.ts";
import {
  classifyDesktopQaRefreshFeedback,
  DesktopQaSettingsSection,
  type RefreshDesktopQaError,
} from "./desktop-qa-settings.tsx";
import { MemberEditorModal } from "./member-editor-modal.tsx";
import { messages } from "./messages.ts";
import {
  getParallelBadgePalette,
  getPoolBadgePalette,
  getSwarmBadgePalette,
  ModelSpecPillsRow,
} from "./model-spec-pills.tsx";
import {
  acceptPreviewRpcResult,
  applySwarmProviderMutation,
  areSwarmProviderListsEqual,
  assertSwarmFixedExpiryValidAtCommit,
  buildCatalogPreviewContextKey,
  buildSwarmPreviewStateKey,
  buildSwarmProviderOptions,
  classifyDesktopQaTabIndicator,
  classifySwarmTabIndicator,
  commitIndependentSwarmUpdate,
  DEFAULT_SETTINGS_TAB,
  deriveSwarmBannerView,
  deriveSwarmOverrideResolutionStatus,
  deriveSwarmSettingsLayout,
  formatSwarmLocalDeadlineShort,
  formatSwarmProviderScope,
  formatSwarmRemainingTime,
  formatSwarmStrategyWithDispatchStyle,
  getCompactMemberPoolSummary,
  isCatalogVerifiedForSwarm,
  isPreviewRpcResultFresh,
  planSettingsImmediateCommit,
  planSwarmCountdownSchedule,
  reconcileLocalSettingsAfterQueueSettle,
  resolveDisplayedPreviewText,
  resolvePreviewTextForCopy,
  resolveSwarmAutoDispatchEnabled,
  resolveSwarmDispatchStyleLabelKey,
  resolveSwarmRuntimeStatusSubscriptionActive,
  resolveSwarmTimerTickNowMs,
  shouldFetchDesktopQaStatus,
  shouldInvalidateClientCatalogFromPreview,
  shouldRunSwarmCountdownTimer,
  splitPresetMembers,
  subscribeSwarmVisibilityRefresh,
  SwarmFixedExpiryPastError,
  type SettingsTabId,
  type SwarmAutoDispatchRuntimeStatus,
  type SwarmModePatchInput,
  type SwarmProviderMutation,
  type TaggedPreviewResult,
} from "./settings-layout-model.ts";
import {
  appendNewTeamPresetIdempotently,
  applySavedPresetScope,
  createSettingsSaveQueueDriver,
  enqueueTeamSettingsWrite,
  getBoundClient,
  getSettingsStoreRpcReadSeq,
  getSettingsStoreSnapshot,
  isStaleConfirmedSettingsRevision,
  patchTeamSettings,
  readFreshTeamSettings,
  refreshTeamSettings,
  runWithSettingsWriteConflictRetry,
  syncSettingsSnapshot,
  useTeamSettingsStore,
  type AppendTeamPresetResult,
  type SettingsSaveQueueDriver,
  type SettingsSaveQueueRevisionGuard,
} from "./settings-store.ts";
import type { ProjectAvailableModel } from "./project-team-model.ts";
import { ProjectTeamsSection } from "./project-teams-section.tsx";
import { SwarmModeCard } from "./swarm-mode-card.tsx";
import { TeamPlanner } from "./team-planner.tsx";
import {
  addExcludedDirectory,
  applyPresetTextFieldPatches,
  applyResolvedFallbackToMember,
  classifyArchiveStaleOutcome,
  createNewPreset,
  deleteMember,
  deletePreset,
  duplicatePreset,
  formatMemberSummary,
  hasExcludedDirectory,
  inspectManualPoolAvailability,
  lockPresetMembersToHost,
  normalizeExcludedDirectories,
  removeExcludedDirectory,
  setAllPresetMembersAuto,
  toggleMemberEnabled,
  updatePreset,
  upsertMember,
  type PresetTextFieldKey,
  type PresetTextFieldPatch,
} from "./team-state.ts";

type TeamSchema = typeof teamSettings.schema;
type ReadySettings = Extract<SettingsState<TeamSchema>, { status: "ready" }>;
type Str = string;
type Bool = boolean;
type NullableStr = Str | null;
type NullableCatalog = ProviderCatalogOutput | null;
type NullableMember = TeamMember | null;
type SetTimeoutFn = typeof setTimeout;
type TimerHandle = ReturnType<SetTimeoutFn> | null;
type VoidResult = void;
type AsyncBool = Promise<Bool>;
type AsyncVoid = Promise<VoidResult>;
type ConfirmActionKind =
  | "reset-defaults"
  | "delete-preset"
  | "set-all-auto"
  | `delete-member:${Str}`;
type SettingsUpdater = (latest: TeamSettingsValues) => TeamSettingsValues;

const EMPTY_PROVIDERS: readonly ProviderCatalogEntry[] = [];
const EMPTY_MEMBERS: readonly TeamMember[] = [];
const TEXT_AUTOSAVE_DEBOUNCE_MS = 500;
const PREVIEW_RPC_DEBOUNCE_MS = 300;
const CONFIRM_ACTION_TIMEOUT_MS = 3000;
const REVISION_WAIT_FALLBACK_MS = 250;

function cloneSettingsValues(values: TeamSettingsValues): TeamSettingsValues {
  const resolved = resolveDesktopQaSettings(values);
  const { desktopQAOptions, desktopQADeciderPolicy, swarmMode, ...rest } = values;
  return {
    ...rest,
    autoArchiveStaleSubagents: values.autoArchiveStaleSubagents,
    allowCommanderSessionRename: values.allowCommanderSessionRename,
    desktopQA: { ...values.desktopQA },
    ...(desktopQAOptions !== undefined
      ? { desktopQAOptions: { ...desktopQAOptions } }
      : {}),
    ...(desktopQADeciderPolicy !== undefined
      ? {
          desktopQADeciderPolicy: {
            ...desktopQADeciderPolicy,
            fallbackProviders: [...desktopQADeciderPolicy.fallbackProviders],
            authorizedProviders: [
              ...desktopQADeciderPolicy.authorizedProviders,
            ],
          },
        }
      : {}),
    ...(swarmMode !== undefined
      ? {
          swarmMode: {
            ...swarmMode,
            ...(swarmMode.maxDepth !== undefined
              ? { maxDepth: swarmMode.maxDepth }
              : {}),
            providers: [...swarmMode.providers],
          },
        }
      : {}),
    enableFreefallMcp: resolved.enabled,
    excludedDirectories: [...values.excludedDirectories],
    presets: values.presets.map((preset) => ({
      ...preset,
      members: preset.members.map((member) => ({
        ...member,
        maxConcurrency: getMemberMaxConcurrency(member),
        features: { ...member.features },
        additionalModels: (member.additionalModels ?? []).map((spec) => ({
          ...spec,
          features: { ...spec.features },
        })),
      })),
    })),
    workspaceOverrides: { ...values.workspaceOverrides },
  };
}

function prepareSettingsForSave(
  values: TeamSettingsValues,
  homeDir?: Str,
): TeamSettingsValues | null {
  if (values.presets.some((preset) => preset.name.trim() === "")) {
    return null;
  }
  const normalizedDirs = normalizeExcludedDirectories(
    values.excludedDirectories,
    homeDir,
  );
  const validDefault = values.presets.some(
    (item) => item.id === values.defaultPresetId,
  )
    ? values.defaultPresetId
    : values.presets[0].id;
  return {
    ...values,
    excludedDirectories: normalizedDirs,
    defaultPresetId: validDefault,
    presets: values.presets.map((preset) => ({
      ...preset,
      name: preset.name.trim(),
    })),
  };
}

const EMPTY_RUNTIME_STATUS_SUBSCRIPTION_INPUT = {} as const;

/**
 * Mount ONLY when `shouldFetchSwarmRuntimeStatus(...) === true` (Swarm tab
 * active + Swarm running + autoDispatch enabled) so off-tab or disabled states
 * guarantee zero active host subscriptions and zero polling.
 */
export function SwarmRuntimeStatusSubscriptionBridge({
  onStatus,
  onFallbackToRpc,
  onUnsubscribe,
}: {
  readonly onStatus: (status: SwarmAutoDispatchRuntimeStatus | null) => void;
  readonly onFallbackToRpc: () => void;
  readonly onUnsubscribe?: () => void;
}) {
  const receivedFrameRef = useRef(false);
  const fallbackTriggeredRef = useRef(false);
  const onUnsubscribeRef = useRef(onUnsubscribe);
  onUnsubscribeRef.current = onUnsubscribe;

  const handleEvent = useCallback(
    (event: SwarmRuntimeStatusOutput) => {
      receivedFrameRef.current = true;
      onStatus(event.autoDispatchStatus ?? null);
    },
    [onStatus],
  );

  const subscriptionState = useSubscription(
    swarmRuntimeStatusSubscription,
    EMPTY_RUNTIME_STATUS_SUBSCRIPTION_INPUT,
    handleEvent,
  );

  useEffect(() => {
    if (
      !fallbackTriggeredRef.current &&
      (subscriptionState.status === "error" ||
        (subscriptionState.status === "closed" && !receivedFrameRef.current))
    ) {
      fallbackTriggeredRef.current = true;
      onFallbackToRpc();
    }
  }, [subscriptionState.status, onFallbackToRpc]);

  useEffect(() => {
    return () => {
      onUnsubscribeRef.current?.();
    };
  }, []);

  return null;
}

function ReadyTeamSettingsContent({
  settings,
  theme,
  layout,
}: {
  readonly settings: ReadySettings;
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const sharedStoreSnapshot = useTeamSettingsStore();

  const fetchProviderCatalog = useRpc(getProviderCatalogRpc);
  const fetchDesktopQaStatus = useRpc(getDesktopQaStatusRpc);
  const fetchSwarmRuntimeStatus = useRpc(getSwarmRuntimeStatusRpc);
  const refreshDesktopQa = useRpc(refreshDesktopQaRpc);
  const fetchPromptPreview = useRpc(previewCommanderPromptRpc);
  const reloadIdleSessions = useRpc(reloadIdleSessionsRpc);
  const archiveStaleSubagents = useRpc(archiveStaleSubagentsRpc);

  const [localValues, setLocalValues] = useState<TeamSettingsValues>(() =>
    cloneSettingsValues(settings.values),
  );
  const localValuesRef = useRef<TeamSettingsValues>(localValues);
  const settingsRef = useRef<ReadySettings>(settings);
  settingsRef.current = settings;

  const [activeTab, setActiveTab] = useState<SettingsTabId>(DEFAULT_SETTINGS_TAB);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [swarmNowMs, setSwarmNowMs] = useState<number>(() => Date.now());
  const [swarmRuntimeStatus, setSwarmRuntimeStatus] =
    useState<SwarmAutoDispatchRuntimeStatus | null>(null);
  const [swarmRuntimeStatusFallbackMode, setSwarmRuntimeStatusFallbackMode] =
    useState<Bool>(false);
  const [pendingSwarmModeDraft, setPendingSwarmModeDraft] = useState<
    TeamSettingsValues["swarmMode"] | undefined
  >(undefined);
  const pendingSwarmDraftSeqRef = useRef(0);
  const swarmRuntimeStatusReqRef = useRef(0);

  const [selectedPresetId, setSelectedPresetId] = useState<Str>(
    () => settings.values.defaultPresetId || settings.values.presets[0]?.id || "",
  );
  const [newDirInput, setNewDirInput] = useState<Str>("");

  const [catalog, setCatalog] = useState<NullableCatalog>(null);
  const [catalogRevision, setCatalogRevision] = useState<number>(0);
  const [catalogLoading, setCatalogLoading] = useState<Bool>(false);
  const [catalogError, setCatalogError] = useState<NullableStr>(null);
  const catalogReqRef = useRef(0);
  const catalogHomeDirRef = useRef<Str | undefined>(undefined);
  catalogHomeDirRef.current = catalog?.homeDir;
  const catalogFresh = isCatalogVerifiedForSwarm({
    catalog,
    catalogLoading,
    catalogError,
  });
  const catalogVersion = catalog?.catalogVersion ?? null;
  const catalogFreshRef = useRef<boolean>(catalogFresh);
  catalogFreshRef.current = catalogFresh;
  const catalogVersionRef = useRef<string | null>(catalogVersion);
  catalogVersionRef.current = catalogVersion;

  // Modals & default-collapsed accordions
  const [memberModalOpen, setMemberModalOpen] = useState<Bool>(false);
  const [editingMember, setEditingMember] = useState<NullableMember>(null);
  const [presetModalOpen, setPresetModalOpen] = useState<Bool>(false);
  const [rulesModalOpen, setRulesModalOpen] = useState<Bool>(false);
  const [previewModalOpen, setPreviewModalOpen] = useState<Bool>(false);
  const [projectTeamsModalOpen, setProjectTeamsModalOpen] =
    useState<Bool>(false);
  const [
    projectAvailableModelsByWorkspace,
    setProjectAvailableModelsByWorkspace,
  ] = useState<Record<string, readonly ProjectAvailableModel[] | undefined>>(
    {},
  );
  const handleUpdateWorkspaceAvailableModels = useCallback(
    (
      workspaceId: string,
      models: readonly ProjectAvailableModel[] | undefined,
    ) => {
      setProjectAvailableModelsByWorkspace((prev) => {
        if (models === undefined) {
          if (!(workspaceId in prev)) return prev;
          const next = { ...prev };
          delete next[workspaceId];
          return next;
        }
        return {
          ...prev,
          [workspaceId]: models,
        };
      });
    },
    [],
  );
  const [teamPlannerModalOpen, setTeamPlannerModalOpen] =
    useState<Bool>(false);
  const [onDemandOpen, setOnDemandOpen] = useState<Bool>(false);
  const [catalogSyncOpen, setCatalogSyncOpen] = useState<Bool>(false);
  const [excludedDirsOpen, setExcludedDirsOpen] = useState<Bool>(false);

  const [previewResult, setPreviewResult] =
    useState<TaggedPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState<Bool>(false);
  const [previewRoleId, setPreviewRoleId] = useState<NullableStr>(null);
  const [previewSwarmRoleKind, setPreviewSwarmRoleKind] = useState<
    "worker" | "lead" | "helper"
  >("worker");
  const previewReqRef = useRef(0);

  const [desktopQaStatus, setDesktopQaStatus] =
    useState<DesktopQaStatusOutput | null>(null);
  const [desktopQaStatusLoading, setDesktopQaStatusLoading] =
    useState<Bool>(false);
  const [desktopQaStatusError, setDesktopQaStatusError] =
    useState<NullableStr>(null);
  const [desktopQaDiagnosticsRefreshing, setDesktopQaDiagnosticsRefreshing] =
    useState<Bool>(false);
  const [desktopQaModelRechecking, setDesktopQaModelRechecking] =
    useState<Bool>(false);
  const [desktopQaLastRecheckState, setDesktopQaLastRecheckState] =
    useState<DesktopQaRecheckState | null>(null);
  const [desktopQaLastRecheckError, setDesktopQaLastRecheckError] =
    useState<RefreshDesktopQaError | null>(null);
  const desktopQaStatusReqRef = useRef(0);
  const desktopQaRefreshInFlightRef = useRef<Bool>(false);
  const desktopQaRefreshGenRef = useRef(0);

  const [autoSaving, setAutoSaving] = useState<Bool>(false);
  const [swarmSaving, setSwarmSaving] = useState<Bool>(false);
  const [swarmResetRevision, setSwarmResetRevision] = useState(0);
  const swarmSavingCountRef = useRef(0);
  const [localSaveError, setLocalSaveError] = useState<NullableStr>(null);
  const [reloadingIdleSessions, setReloadingIdleSessions] = useState<Bool>(false);
  const reloadingIdleSessionsRef = useRef<Bool>(false);
  const [archivingStaleSubagents, setArchivingStaleSubagents] =
    useState<Bool>(false);
  const archivingStaleSubagentsRef = useRef<Bool>(false);
  const [armedConfirm, setArmedConfirm] = useState<ConfirmActionKind | null>(
    null,
  );

  const dirtyTextEditsRef = useRef<Map<Str, PresetTextFieldPatch>>(new Map());
  const debounceTimerRef = useRef<TimerHandle>(null);
  const confirmTimerRef = useRef<TimerHandle>(null);
  const mountedRef = useRef<Bool>(true);

  const handleContainerLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    }
  }, []);

  const swarmSettingsLayout = useMemo(
    () => deriveSwarmSettingsLayout(containerWidth, layout.compact),
    [containerWidth, layout.compact],
  );
  const widthTier = swarmSettingsLayout.widthTier;
  const isNarrow = widthTier === "narrow";
  const isCompactLayout = widthTier !== "wide";

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const clearConfirmTimer = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  }, []);

  const clearArmedConfirm = useCallback(() => {
    clearConfirmTimer();
    setArmedConfirm(null);
  }, [clearConfirmTimer]);

  const armOrRunConfirm = useCallback(
    (kind: ConfirmActionKind, action: () => AsyncVoid) => {
      if (armedConfirm !== kind) {
        clearConfirmTimer();
        setArmedConfirm(kind);
        confirmTimerRef.current = setTimeout(() => {
          confirmTimerRef.current = null;
          if (mountedRef.current) {
            setArmedConfirm(null);
          }
        }, CONFIRM_ACTION_TIMEOUT_MS);
        return;
      }
      clearArmedConfirm();
      void action();
    },
    [armedConfirm, clearConfirmTimer, clearArmedConfirm],
  );

  const queueCallbacksRef = useRef({
    t,
    toast,
  });
  queueCallbacksRef.current = { t, toast };

  const resolveConfirmedBaseline = useCallback(
    (
      lastSyncedRevision: NullableStr,
      guard?: SettingsSaveQueueRevisionGuard,
    ) => {
      const storeSnap = getSettingsStoreSnapshot();
      const hookSettings = settingsRef.current;
      // Live host RPC reads (`source === "rpc"`) are authoritative even when
      // content-hash revision reuse brings back a prior revision (e.g. r1).
      const storeReadyAndFresh =
        storeSnap.status === "ready" &&
        storeSnap.revision !== null &&
        (storeSnap.source === "rpc" ||
          !guard?.stalePreWriteRevisions.has(storeSnap.revision));

      if (storeReadyAndFresh) {
        const hookIsKnownStale =
          hookSettings.revision !== null &&
          (Boolean(guard?.stalePreWriteRevisions.has(hookSettings.revision)) ||
            isStaleConfirmedSettingsRevision(hookSettings.revision));
        const storeIsConfirmedAhead =
          guard?.confirmedStoreRevision != null &&
          storeSnap.revision === guard.confirmedStoreRevision &&
          hookSettings.revision !== guard.confirmedStoreRevision;
        const storeAdvancedWhileHookUnchanged =
          storeSnap.revision !== lastSyncedRevision &&
          hookSettings.revision === lastSyncedRevision;

        if (
          hookIsKnownStale ||
          storeIsConfirmedAhead ||
          storeAdvancedWhileHookUnchanged
        ) {
          return {
            values: cloneSettingsValues(storeSnap.values),
            revision: storeSnap.revision,
          };
        }
      }
      return {
        values: cloneSettingsValues(hookSettings.values),
        revision: hookSettings.revision,
      };
    },
    [],
  );

  const queueDriverRef = useRef<SettingsSaveQueueDriver | null>(null);
  if (queueDriverRef.current === null) {
    queueDriverRef.current = createSettingsSaveQueueDriver({
      initialRevision: settings.revision,
      revisionWaitFallbackMs: REVISION_WAIT_FALLBACK_MS,
      runInWriteQueue: enqueueTeamSettingsWrite,
      getHostState: () => ({
        values: settingsRef.current.values,
        revision: settingsRef.current.revision,
      }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
          source: snap.source,
          rpcConfirmedSeq: snap.rpcConfirmedSeq,
          rpcIssuedSeq: getSettingsStoreRpcReadSeq(),
        };
      },
      getLatestBaseline: resolveConfirmedBaseline,
      prepare: (candidate) =>
        prepareSettingsForSave(candidate, catalogHomeDirRef.current),
      save: (prepared, revision) =>
        settingsRef.current.save(
          prepared,
          revision ?? settingsRef.current.revision,
        ),
      reload: async () => {
        const fresh =
          getBoundClient() !== null
            ? await readFreshTeamSettings()
            : ({ ok: false } as const);
        await settingsRef.current.reload();
        return fresh;
      },
      afterSuccess: async () =>
        getBoundClient() === null
          ? ({ ok: false } as const)
          : readFreshTeamSettings(),
      onFlushStart: () => {
        if (mountedRef.current) {
          setLocalSaveError(null);
        }
      },
      onAutoSavingChange: (saving) => {
        if (mountedRef.current) {
          setAutoSaving(saving);
        }
      },
      onBatchSucceeded: () => {
        if (mountedRef.current) {
          setLocalSaveError(null);
        }
      },
      onBatchFailed: () => {
        const { t: translate, toast: activeToast } = queueCallbacksRef.current;
        const errMsg =
          settingsRef.current.saveError ?? translate("settings.loadError");
        if (mountedRef.current) {
          setLocalSaveError(errMsg);
          activeToast.error(
            translate("settings.saveFailedToast", { error: errMsg }),
          );
        }
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        const synced = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: queueDriverRef.current?.getPendingUpdaters() ?? [],
          dirtyTextPatches: [...dirtyTextEditsRef.current.values()],
          cloneValues: cloneSettingsValues,
          applyTextPatches: applyPresetTextFieldPatches,
        });
        localValuesRef.current = synced;
        if (mountedRef.current) {
          setLocalValues(synced);
          setSelectedPresetId((current) =>
            synced.presets.some((item) => item.id === current)
              ? current
              : synced.defaultPresetId || synced.presets[0]?.id || "",
          );
        }
      },
    });
  }
  const queueDriver = queueDriverRef.current;

  const getLatestConfirmedBaseline = useCallback(
    () =>
      resolveConfirmedBaseline(
        queueDriver.getLastSyncedRevision(),
        queueDriver.getRevisionGuard(),
      ),
    [queueDriver, resolveConfirmedBaseline],
  );

  const enqueueSave = useCallback(
    (updater: SettingsUpdater): AsyncBool => queueDriver.enqueue(updater),
    [queueDriver],
  );

  const flushDirtyTextEdits = useCallback(() => {
    if (dirtyTextEditsRef.current.size === 0) return;
    if (localValuesRef.current.presets.some((item) => item.name.trim() === "")) {
      return;
    }
    const patches = [...dirtyTextEditsRef.current.values()];
    dirtyTextEditsRef.current.clear();
    void enqueueSave((latest) => applyPresetTextFieldPatches(latest, patches));
  }, [enqueueSave]);

  const flushTextOnBlur = useCallback(() => {
    if (
      debounceTimerRef.current === null &&
      dirtyTextEditsRef.current.size === 0
    ) {
      return;
    }
    clearDebounceTimer();
    flushDirtyTextEdits();
  }, [clearDebounceTimer, flushDirtyTextEdits]);

  const handleSelectTab = useCallback(
    (nextTab: SettingsTabId) => {
      if (nextTab === activeTab) return;
      flushTextOnBlur();
      clearArmedConfirm();
      setActiveTab(nextTab);
    },
    [activeTab, flushTextOnBlur, clearArmedConfirm],
  );

  useEffect(() => {
    mountedRef.current = true;
    queueDriver.activate();
    return () => {
      mountedRef.current = false;
      catalogReqRef.current += 1;
      previewReqRef.current += 1;
      desktopQaStatusReqRef.current += 1;
      desktopQaRefreshGenRef.current += 1;
      desktopQaRefreshInFlightRef.current = false;
      clearConfirmTimer();
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
        flushDirtyTextEdits();
      }
      queueDriver.dispose();
    };
  }, [clearConfirmTimer, queueDriver, flushDirtyTextEdits]);

  useEffect(() => {
    clearArmedConfirm();
  }, [selectedPresetId, clearArmedConfirm]);

  useEffect(() => {
    queueDriver.onHostRevision(settings.revision, settings.values);
  }, [settings.revision, settings.values, queueDriver]);

  useEffect(() => {
    if (
      sharedStoreSnapshot.status === "ready" &&
      sharedStoreSnapshot.source === "rpc" &&
      sharedStoreSnapshot.revision !== null &&
      sharedStoreSnapshot.revision === settings.revision
    ) {
      queueDriver.onHostRevision(settings.revision, settings.values);
    }
  }, [
    sharedStoreSnapshot.status,
    sharedStoreSnapshot.source,
    sharedStoreSnapshot.revision,
    settings.revision,
    settings.values,
    queueDriver,
  ]);

  const activePreset = useMemo(
    () =>
      localValues.presets.find((item) => item.id === selectedPresetId) ??
      localValues.presets[0],
    [localValues.presets, selectedPresetId],
  );

  useEffect(() => {
    if (activePreset && activePreset.id !== selectedPresetId) {
      setSelectedPresetId(activePreset.id);
    }
  }, [activePreset, selectedPresetId]);

  const hasEmptyPresetName = useMemo(
    () => localValues.presets.some((item) => item.name.trim() === ""),
    [localValues.presets],
  );

  const activePresetNameEmpty = Boolean(
    activePreset && activePreset.name.trim() === "",
  );

  const commitScopedImmediate = useCallback(
    async (
      updater: SettingsUpdater,
      scope: "preset" | "independent",
    ): AsyncBool => {
      clearDebounceTimer();
      const plan = planSettingsImmediateCommit({
        currentLocalValues: localValuesRef.current,
        updater,
        dirtyTextPatches: [...dirtyTextEditsRef.current.values()],
        applyTextPatches: applyPresetTextFieldPatches,
        scope,
      });
      if (!plan.accepted || !plan.queuedUpdater) {
        toast.error(t("settings.presets.nameEmptyError"));
        return false;
      }
      localValuesRef.current = plan.nextLocalValues;
      setLocalValues(plan.nextLocalValues);
      if (!plan.preserveDirtyTextPatches) {
        dirtyTextEditsRef.current.clear();
      }
      return enqueueSave(plan.queuedUpdater);
    },
    [clearDebounceTimer, enqueueSave, toast, t],
  );

  const commitImmediate = useCallback(
    async (updater: SettingsUpdater): AsyncBool =>
      commitScopedImmediate(updater, "preset"),
    [commitScopedImmediate],
  );

  const commitIndependentImmediate = useCallback(
    async (updater: SettingsUpdater): AsyncBool =>
      commitScopedImmediate(updater, "independent"),
    [commitScopedImmediate],
  );

  const updatePresetTextField = useCallback(
    (presetId: Str, field: PresetTextFieldKey, value: Str) => {
      const patch: PresetTextFieldPatch = { presetId, field, value };
      dirtyTextEditsRef.current.set(`${presetId}:${field}`, patch);
      const next = applyPresetTextFieldPatches(localValuesRef.current, [patch]);
      localValuesRef.current = next;
      setLocalValues(next);
      clearDebounceTimer();
      if (next.presets.some((item) => item.name.trim() === "")) {
        return;
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        flushDirtyTextEdits();
      }, TEXT_AUTOSAVE_DEBOUNCE_MS);
    },
    [clearDebounceTimer, flushDirtyTextEdits],
  );

  const loadCatalog = useCallback(
    async (refresh = false) => {
      const reqId = catalogReqRef.current + 1;
      catalogReqRef.current = reqId;
      catalogFreshRef.current = false;
      previewReqRef.current += 1;
      setCatalogLoading(true);
      setCatalogError(null);
      setPreviewResult(null);
      setCatalogRevision((rev) => rev + 1);
      try {
        const result = await fetchProviderCatalog({ refresh });
        if (catalogReqRef.current !== reqId) return;
        setCatalog(result);
        setCatalogRevision((rev) => rev + 1);
      } catch (error) {
        if (catalogReqRef.current !== reqId) return;
        setCatalogError(error instanceof Error ? error.message : String(error));
        setCatalogRevision((rev) => rev + 1);
      } finally {
        if (catalogReqRef.current === reqId) {
          setCatalogLoading(false);
        }
      }
    },
    [fetchProviderCatalog],
  );

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog]);

  // Base host resolution without Swarm override: used exclusively by
  // hasLockableMembers, lockPresetMembersToHost, handleApplyFallback, and
  // MemberEditorModal so temporary Swarm overrides are never persisted back.
  const baseResolvedPresetResult = useMemo(
    () =>
      activePreset
        ? resolvePresetMembers(activePreset, catalog?.providers ?? EMPTY_PROVIDERS)
        : null,
    [activePreset, catalog?.providers],
  );

  const baseResolvedByMemberId = useMemo(() => {
    const map = new Map<Str, ResolvedTeamMember>();
    if (baseResolvedPresetResult) {
      for (const item of baseResolvedPresetResult.resolved) {
        map.set(item.configured.id, item);
      }
    }
    return map;
  }, [baseResolvedPresetResult]);

  const { core: coreMembers, onDemand: onDemandMembers } = useMemo(
    () => splitPresetMembers(activePreset?.members ?? EMPTY_MEMBERS),
    [activePreset?.members],
  );

  const hasLockableMembers = useMemo(
    () =>
      Boolean(
        baseResolvedPresetResult?.resolved.some(
          (item) =>
            item.status === "auto-matched" || item.status === "fallback-host",
        ),
      ),
    [baseResolvedPresetResult],
  );

  const hasNonAutoMembers = useMemo(
    () =>
      Boolean(
        activePreset?.members.some(
          (member) =>
            member.provider !== AUTO_PROVIDER ||
            member.model !== "" ||
            member.thinkingOptionId !== "" ||
            member.modeId !== "" ||
            Object.keys(member.features).length > 0 ||
            (member.additionalModels?.length ?? 0) > 0,
        ),
      ),
    [activePreset],
  );

  const resolvedDesktopQa = useMemo(
    () =>
      resolveDesktopQaSettings({
        desktopQA: localValues.desktopQA,
        desktopQAOptions: localValues.desktopQAOptions,
        enableFreefallMcp: localValues.enableFreefallMcp,
      }),
    [
      localValues.desktopQA,
      localValues.desktopQAOptions,
      localValues.enableFreefallMcp,
    ],
  );

  const resolvedDeciderPolicy = useMemo(
    () =>
      resolveDesktopQaDeciderPolicy({
        desktopQA: localValues.desktopQA,
        desktopQAOptions: localValues.desktopQAOptions,
        desktopQADeciderPolicy: localValues.desktopQADeciderPolicy,
      }),
    [
      localValues.desktopQA,
      localValues.desktopQAOptions,
      localValues.desktopQADeciderPolicy,
    ],
  );

  const loadDesktopQaStatus = useCallback(async () => {
    if (!resolvedDesktopQa.enabled) {
      desktopQaStatusReqRef.current += 1;
      setDesktopQaStatus(null);
      setDesktopQaStatusLoading(false);
      setDesktopQaStatusError(null);
      setDesktopQaLastRecheckState(null);
      setDesktopQaLastRecheckError(null);
      return;
    }
    const reqId = desktopQaStatusReqRef.current + 1;
    desktopQaStatusReqRef.current = reqId;
    setDesktopQaStatusLoading(true);
    setDesktopQaStatusError(null);
    try {
      const result = await fetchDesktopQaStatus({ detailVersion: 2 });
      if (!mountedRef.current || desktopQaStatusReqRef.current !== reqId) {
        return;
      }
      setDesktopQaStatus(result);
    } catch (error) {
      if (!mountedRef.current || desktopQaStatusReqRef.current !== reqId) {
        return;
      }
      setDesktopQaStatusError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (mountedRef.current && desktopQaStatusReqRef.current === reqId) {
        setDesktopQaStatusLoading(false);
      }
    }
  }, [resolvedDesktopQa.enabled, fetchDesktopQaStatus]);

  const runDesktopQaRefresh = useCallback(
    async (scope: "diagnostics" | "model_recheck") => {
      if (!resolvedDesktopQa.enabled) {
        toast.show(t("settings.desktopQA.refresh.message.disabled"), {
          variant: "info",
        });
        return;
      }
      if (desktopQaRefreshInFlightRef.current) {
        return;
      }
      desktopQaRefreshInFlightRef.current = true;
      const gen = desktopQaRefreshGenRef.current + 1;
      desktopQaRefreshGenRef.current = gen;
      desktopQaStatusReqRef.current += 1;
      setDesktopQaStatusLoading(false);
      if (scope === "diagnostics") {
        setDesktopQaDiagnosticsRefreshing(true);
      } else {
        setDesktopQaModelRechecking(true);
      }
      try {
        const result = await refreshDesktopQa(
          scope === "model_recheck"
            ? { scope: "model_recheck", service: "all" }
            : { scope: "diagnostics" },
        );
        if (!mountedRef.current || desktopQaRefreshGenRef.current !== gen) {
          return;
        }
        if (result.status) {
          setDesktopQaStatus(result.status);
          setDesktopQaStatusError(null);
        } else if (result.ok && result.enabled) {
          void loadDesktopQaStatus();
        }
        if (scope === "model_recheck") {
          setDesktopQaLastRecheckState(result.recheckState);
          setDesktopQaLastRecheckError(result.error ?? null);
        }
        const feedback = classifyDesktopQaRefreshFeedback(result);
        const toastMsg = t(feedback.messageKey);
        if (feedback.variant === "success") {
          toast.show(toastMsg, { variant: "success" });
        } else if (feedback.variant === "info") {
          toast.show(toastMsg, { variant: "info" });
        } else {
          toast.error(toastMsg);
        }
      } catch {
        if (!mountedRef.current || desktopQaRefreshGenRef.current !== gen) {
          return;
        }
        if (scope === "model_recheck") {
          setDesktopQaLastRecheckState("unavailable");
          setDesktopQaLastRecheckError("refresh_failed");
        }
        toast.error(t("settings.desktopQA.refresh.error.refresh_failed"));
      } finally {
        if (desktopQaRefreshGenRef.current === gen) {
          desktopQaRefreshInFlightRef.current = false;
          if (mountedRef.current) {
            if (scope === "diagnostics") {
              setDesktopQaDiagnosticsRefreshing(false);
            } else {
              setDesktopQaModelRechecking(false);
            }
          }
        }
      }
    },
    [
      resolvedDesktopQa.enabled,
      refreshDesktopQa,
      loadDesktopQaStatus,
      toast,
      t,
    ],
  );

  const handleRefreshDesktopQaDiagnostics = useCallback(
    () => runDesktopQaRefresh("diagnostics"),
    [runDesktopQaRefresh],
  );

  const handleRecheckDesktopQaModels = useCallback(
    () => runDesktopQaRefresh("model_recheck"),
    [runDesktopQaRefresh],
  );

  // Lazy RPC gating: only query team.desktop_qa_status when enabled AND on the Desktop QA tab.
  // Never triggers model_recheck passively.
  const shouldLoadDesktopQaStatus = shouldFetchDesktopQaStatus(
    resolvedDesktopQa.enabled,
    activeTab,
  );

  useEffect(() => {
    if (!resolvedDesktopQa.enabled) {
      desktopQaStatusReqRef.current += 1;
      desktopQaRefreshGenRef.current += 1;
      desktopQaRefreshInFlightRef.current = false;
      setDesktopQaStatus(null);
      setDesktopQaStatusLoading(false);
      setDesktopQaStatusError(null);
      setDesktopQaDiagnosticsRefreshing(false);
      setDesktopQaModelRechecking(false);
      setDesktopQaLastRecheckState(null);
      setDesktopQaLastRecheckError(null);
      return;
    }
    if (!shouldLoadDesktopQaStatus) {
      desktopQaStatusReqRef.current += 1;
      setDesktopQaStatusLoading(false);
      return;
    }
    void loadDesktopQaStatus();
    return () => {
      desktopQaStatusReqRef.current += 1;
    };
  }, [
    resolvedDesktopQa.enabled,
    shouldLoadDesktopQaStatus,
    loadDesktopQaStatus,
  ]);

  const desktopQaTabIndicator = useMemo(
    () =>
      classifyDesktopQaTabIndicator(
        resolvedDesktopQa.enabled,
        desktopQaStatus,
        desktopQaStatusError,
        resolvedDesktopQa.decider,
      ),
    [
      resolvedDesktopQa.enabled,
      desktopQaStatus,
      desktopQaStatusError,
      resolvedDesktopQa.decider,
    ],
  );

  const resolvedSwarmState = useMemo(
    () => resolveSwarmModeState(localValues.swarmMode, swarmNowMs),
    [localValues.swarmMode, swarmNowMs],
  );

  const swarmBanner = useMemo(
    () => deriveSwarmBannerView(localValues.swarmMode, swarmNowMs),
    [localValues.swarmMode, swarmNowMs],
  );

  // Live subscription gating (R2 P2-1 / R3-2-P2-1 / R4-2-P2-2): subscribe to
  // team.swarm_runtime_status_updates ONLY while on the Swarm tab with both
  // Swarm active and autoDispatch enabled, AND no user-initiated disable save
  // pending in flight. Turning off Swarm, expiring, or turning off autoDispatch
  // immediately unmounts the subscription bridge and clears local status even
  // while the save RPC is still pending; rolling back on save failure restores
  // the subscription automatically.
  const shouldLoadSwarmRuntimeStatus =
    resolveSwarmRuntimeStatusSubscriptionActive({
      activeTab,
      confirmedSwarm: localValues.swarmMode,
      pendingSwarmDraft: pendingSwarmModeDraft,
      nowMs: swarmNowMs,
    });
  const shouldLoadSwarmRuntimeStatusRef = useRef(shouldLoadSwarmRuntimeStatus);
  shouldLoadSwarmRuntimeStatusRef.current = shouldLoadSwarmRuntimeStatus;
  const canUseRuntimeStatusSubscription = typeof useSubscription === "function";

  const handleLiveSwarmRuntimeStatus = useCallback(
    (status: SwarmAutoDispatchRuntimeStatus | null) => {
      if (!mountedRef.current || !shouldLoadSwarmRuntimeStatusRef.current) {
        return;
      }
      swarmRuntimeStatusReqRef.current += 1;
      setSwarmRuntimeStatusFallbackMode(false);
      setSwarmRuntimeStatus(status);
    },
    [],
  );

  const handleSwarmRuntimeStatusUnsubscribe = useCallback(() => {
    if (!mountedRef.current) return;
    swarmRuntimeStatusReqRef.current += 1;
    setSwarmRuntimeStatus(null);
  }, []);

  const handleSwarmRuntimeStatusSubscriptionFallback = useCallback(() => {
    if (!mountedRef.current || !shouldLoadSwarmRuntimeStatusRef.current) {
      return;
    }
    setSwarmRuntimeStatusFallbackMode(true);
  }, []);

  useEffect(() => {
    if (!shouldLoadSwarmRuntimeStatus) {
      swarmRuntimeStatusReqRef.current += 1;
      setSwarmRuntimeStatusFallbackMode(false);
      setSwarmRuntimeStatus(null);
      return;
    }
    if (canUseRuntimeStatusSubscription && !swarmRuntimeStatusFallbackMode) {
      return;
    }
    const reqId = swarmRuntimeStatusReqRef.current + 1;
    swarmRuntimeStatusReqRef.current = reqId;
    void (async () => {
      try {
        const result = await fetchSwarmRuntimeStatus({});
        if (!mountedRef.current || swarmRuntimeStatusReqRef.current !== reqId) {
          return;
        }
        setSwarmRuntimeStatus(result.autoDispatchStatus ?? null);
      } catch {
        if (!mountedRef.current || swarmRuntimeStatusReqRef.current !== reqId) {
          return;
        }
        setSwarmRuntimeStatus(null);
      }
    })();
    return () => {
      swarmRuntimeStatusReqRef.current += 1;
    };
  }, [
    shouldLoadSwarmRuntimeStatus,
    canUseRuntimeStatusSubscription,
    swarmRuntimeStatusFallbackMode,
    swarmBanner.expiresAt,
    swarmBanner.fixedExpiresAt,
    fetchSwarmRuntimeStatus,
  ]);

  // Effective runtime resolution including live Swarm provider policy: used
  // ONLY for member card display and live prompt preview, never template saves.
  const effectiveResolvedPresetResult = useMemo(
    () =>
      activePreset
        ? resolvePresetMembers(
            activePreset,
            catalog?.providers ?? EMPTY_PROVIDERS,
            undefined,
            resolvedSwarmState,
            { catalogFresh },
          )
        : null,
    [activePreset, catalog?.providers, resolvedSwarmState, catalogFresh],
  );

  const effectiveResolvedByMemberId = useMemo(() => {
    const map = new Map<Str, ResolvedTeamMember>();
    if (effectiveResolvedPresetResult) {
      for (const item of effectiveResolvedPresetResult.resolved) {
        map.set(item.configured.id, item);
      }
    }
    return map;
  }, [effectiveResolvedPresetResult]);

  const activePresetMemberProviders = useMemo(
    () =>
      (activePreset?.members ?? EMPTY_MEMBERS).flatMap((member) => [
        member.provider,
        ...(member.additionalModels ?? []).map((spec) => spec.provider),
      ]),
    [activePreset?.members],
  );

  const availableSwarmProviders = useMemo(
    () =>
      buildSwarmProviderOptions({
        catalogProviders: catalog?.providers ?? EMPTY_PROVIDERS,
        configuredProviders: swarmBanner.providers,
        memberProviders: activePresetMemberProviders,
      }),
    [catalog?.providers, swarmBanner.providers, activePresetMemberProviders],
  );

  const swarmProviderLabels = useMemo(
    () =>
      new Map<Str, Str>(
        availableSwarmProviders.map((option) => [option.id, option.label]),
      ),
    [availableSwarmProviders],
  );

  const swarmOverrideResolution = useMemo(
    () =>
      deriveSwarmOverrideResolutionStatus({
        swarm: resolvedSwarmState,
        members: effectiveResolvedPresetResult?.resolved,
      }),
    [resolvedSwarmState, effectiveResolvedPresetResult?.resolved],
  );

  const swarmScopeLabel = useMemo(
    () =>
      formatSwarmProviderScope({
        providers: swarmBanner.providers,
        providerPolicy: swarmBanner.providerPolicy,
        providerLabels: swarmProviderLabels,
        locale,
        overrideResolution: swarmOverrideResolution,
      }),
    [
      swarmBanner.providers,
      swarmBanner.providerPolicy,
      swarmProviderLabels,
      locale,
      swarmOverrideResolution,
    ],
  );

  useEffect(() => {
    setSwarmNowMs(Date.now());
  }, [localValues.swarmMode, activeTab]);

  useEffect(
    () =>
      subscribeSwarmVisibilityRefresh(() => {
        if (mountedRef.current) {
          setSwarmNowMs(Date.now());
        }
      }),
    [],
  );

  const runSwarmCountdown = shouldRunSwarmCountdownTimer(swarmBanner, true);
  const swarmExpiresAtMs = swarmBanner.expiresAt;
  useEffect(() => {
    const plan = planSwarmCountdownSchedule({
      active: runSwarmCountdown,
      expiresAt: swarmExpiresAtMs,
      isVisible: true,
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
  }, [runSwarmCountdown, swarmExpiresAtMs, swarmNowMs]);

  const commitSwarmModeUpdate = useCallback(
    async (
      computeNextSwarm: (
        confirmedSwarm: TeamSettingsValues["swarmMode"],
        nowMs: number,
      ) => NonNullable<TeamSettingsValues["swarmMode"]>,
    ): AsyncBool => {
      const startNowMs = Date.now();
      setSwarmNowMs(startNowMs);
      const draftSeq = pendingSwarmDraftSeqRef.current + 1;
      pendingSwarmDraftSeqRef.current = draftSeq;
      let optimisticDraft: TeamSettingsValues["swarmMode"] | undefined;
      try {
        optimisticDraft = computeNextSwarm(
          getLatestConfirmedBaseline().values.swarmMode,
          startNowMs,
        );
      } catch {
        optimisticDraft = undefined;
      }
      if (optimisticDraft !== undefined) {
        if (!resolveSwarmAutoDispatchEnabled(optimisticDraft, startNowMs)) {
          shouldLoadSwarmRuntimeStatusRef.current = false;
          swarmRuntimeStatusReqRef.current += 1;
          if (mountedRef.current) {
            setSwarmRuntimeStatus(null);
            setSwarmRuntimeStatusFallbackMode(false);
          }
        }
        if (mountedRef.current) {
          setPendingSwarmModeDraft(optimisticDraft);
        }
      }
      swarmSavingCountRef.current += 1;
      if (mountedRef.current) {
        setSwarmSaving(true);
        setLocalSaveError(null);
      }
      try {
        const ok = await commitIndependentSwarmUpdate({
          computeNextSwarm,
          getConfirmedSwarm: () => getLatestConfirmedBaseline().values.swarmMode,
          getLocalValues: () => localValuesRef.current,
          setLocalValues: (next) => {
            localValuesRef.current = next;
            if (mountedRef.current) {
              setLocalValues(next);
            }
          },
          persistSwarm: async (computeNext) => {
            if (getBoundClient() !== null) {
              let computed: NonNullable<TeamSettingsValues["swarmMode"]> | undefined;
              let rejectedError: unknown = null;
              const saved = await patchTeamSettings((current) => {
                try {
                  computed = computeNext(current.swarmMode);
                  return { swarmMode: computed };
                } catch (err) {
                  rejectedError = err;
                  throw err;
                }
              });
              if (rejectedError instanceof SwarmFixedExpiryPastError) {
                throw rejectedError;
              }
              if (saved) {
                void settingsRef.current.reload();
                return {
                  ok: true,
                  savedSwarm:
                    getSettingsStoreSnapshot().values.swarmMode ?? computed,
                };
              }
              await refreshTeamSettings();
              return { ok: false };
            }

            let computed: NonNullable<TeamSettingsValues["swarmMode"]> | undefined;
            let rejectedError: unknown = null;
            const outcome = await enqueueTeamSettingsWrite(() =>
              runWithSettingsWriteConflictRetry({
                initialBatch: {
                  updaters: [
                    (confirmedBase) => {
                      try {
                        computed = computeNext(confirmedBase.swarmMode);
                        return {
                          ...confirmedBase,
                          swarmMode: computed,
                        };
                      } catch (err) {
                        rejectedError = err;
                        throw err;
                      }
                    },
                  ],
                  resolvers: [],
                },
                getLatestBaseline: getLatestConfirmedBaseline,
                takePendingBatch: () => null,
                prepare: (candidate) =>
                  prepareSettingsForSave(candidate, catalogHomeDirRef.current),
                save: (prepared, revision) =>
                  settingsRef.current.save(
                    prepared,
                    revision ?? settingsRef.current.revision,
                  ),
                reload: async () => {
                  await settingsRef.current.reload();
                },
              }),
            );
            if (rejectedError instanceof SwarmFixedExpiryPastError) {
              throw rejectedError;
            }
            return {
              ok: outcome.ok,
              savedSwarm: outcome.savedValues?.swarmMode ?? computed,
            };
          },
          onRollback: () => {
            if (mountedRef.current) {
              setSwarmResetRevision((prev) => prev + 1);
            }
          },
          onFixedExpiryPast: () => {
            if (mountedRef.current) {
              toast.show(t("settings.swarm.fixedExpiryExpiredReenableToast"), {
                variant: "warning",
              });
            }
          },
          onError: () => {
            const errMsg =
              settingsRef.current.saveError ?? t("settings.loadError");
            if (mountedRef.current) {
              setLocalSaveError(errMsg);
              toast.error(t("settings.saveFailedToast", { error: errMsg }));
            }
          },
        });
        if (mountedRef.current) {
          setSwarmNowMs(Date.now());
        }
        return ok;
      } finally {
        if (
          mountedRef.current &&
          pendingSwarmDraftSeqRef.current === draftSeq
        ) {
          setPendingSwarmModeDraft(undefined);
        }
        swarmSavingCountRef.current = Math.max(
          0,
          swarmSavingCountRef.current - 1,
        );
        if (mountedRef.current && swarmSavingCountRef.current === 0) {
          setSwarmSaving(false);
        }
      }
    },
    [getLatestConfirmedBaseline, toast, t],
  );

  const handleToggleSwarmMode = useCallback(
    (enabled: Bool) =>
      commitSwarmModeUpdate((confirmedSwarm, now) => {
        if (enabled) {
          const normalized = confirmedSwarm ?? DEFAULT_SWARM_MODE_SETTINGS;
          if (resolveSwarmExpiryMode(normalized) === "until") {
            assertSwarmFixedExpiryValidAtCommit({
              fixedExpiresAt: normalized.fixedExpiresAt,
              nowMs: now,
            });
          }
        }
        return buildSwarmModeTogglePatch(confirmedSwarm, enabled, {
          nowMs: now,
        });
      }),
    [commitSwarmModeUpdate],
  );

  const handlePatchSwarmMode = useCallback(
    (patchOrFn: SwarmModePatchInput) =>
      commitSwarmModeUpdate((confirmedSwarm, now) => {
        const resolvedPatch =
          typeof patchOrFn === "function"
            ? patchOrFn(confirmedSwarm)
            : patchOrFn;
        if (
          resolvedPatch.fixedExpiresAt !== undefined &&
          resolvedPatch.fixedExpiresAt !== null
        ) {
          assertSwarmFixedExpiryValidAtCommit({
            fixedExpiresAt: resolvedPatch.fixedExpiresAt,
            nowMs: now,
          });
        }
        return applySwarmModePatch(confirmedSwarm, resolvedPatch, now);
      }),
    [commitSwarmModeUpdate],
  );

  const handleMutateSwarmProviders = useCallback(
    async (mutation: SwarmProviderMutation): AsyncBool => {
      const confirmed = getLatestConfirmedBaseline().values.swarmMode;
      const candidate = applySwarmProviderMutation(
        confirmed?.providers,
        mutation,
      );
      if (
        mutation.kind === "set_provider" &&
        !mutation.selected &&
        areSwarmProviderListsEqual(candidate, confirmed?.providers)
      ) {
        // Re-read authoritative settings in case another window added a 2nd provider.
        if (getBoundClient() !== null) {
          const fresh = await readFreshTeamSettings();
          if (fresh.ok) {
            const freshSwarm = fresh.values.swarmMode;
            const freshNext = applySwarmProviderMutation(
              freshSwarm?.providers,
              mutation,
            );
            if (areSwarmProviderListsEqual(freshNext, freshSwarm?.providers)) {
              const nextLocal: TeamSettingsValues = {
                ...localValuesRef.current,
              };
              if (freshSwarm !== undefined) {
                nextLocal.swarmMode = {
                  ...freshSwarm,
                  providers: [...freshSwarm.providers],
                };
              } else {
                delete nextLocal.swarmMode;
              }
              localValuesRef.current = nextLocal;
              if (mountedRef.current) {
                setLocalValues(nextLocal);
                toast.show(t("settings.swarm.useAllProvidersToClearToast"), {
                  variant: "info",
                });
              }
              return true;
            }
          }
        } else {
          await settingsRef.current.reload();
          const reloadedSwarm = getLatestConfirmedBaseline().values.swarmMode;
          const reloadedNext = applySwarmProviderMutation(
            reloadedSwarm?.providers,
            mutation,
          );
          if (
            areSwarmProviderListsEqual(reloadedNext, reloadedSwarm?.providers)
          ) {
            if (mountedRef.current) {
              toast.show(t("settings.swarm.useAllProvidersToClearToast"), {
                variant: "info",
              });
            }
            return true;
          }
        }
      }

      return handlePatchSwarmMode((confirmedSwarm) => ({
        providers: applySwarmProviderMutation(
          confirmedSwarm?.providers,
          mutation,
        ),
      }));
    },
    [getLatestConfirmedBaseline, handlePatchSwarmMode, toast, t],
  );

  const effectivePreviewMember = useMemo(() => {
    if (!previewRoleId || !activePreset) return null;
    return (
      effectiveResolvedPresetResult?.resolved.find(
        (item) => item.member.roleId === previewRoleId,
      )?.member ??
      activePreset.members.find((item) => item.roleId === previewRoleId) ??
      null
    );
  }, [previewRoleId, activePreset, effectiveResolvedPresetResult]);

  const effectivePreviewRoleId = effectivePreviewMember?.roleId ?? null;
  const effectivePreviewSwarmRoleKind: "worker" | "lead" | "helper" =
    resolvedSwarmState.maxDepth === 2 ? previewSwarmRoleKind : "worker";

  useEffect(() => {
    if (previewRoleId !== null && effectivePreviewRoleId === null) {
      setPreviewRoleId(null);
    }
  }, [previewRoleId, effectivePreviewRoleId]);

  const swarmPreviewStateKey = useMemo(
    () =>
      buildSwarmPreviewStateKey(resolvedSwarmState, {
        roleId: effectivePreviewRoleId,
        swarmRoleKind:
          effectivePreviewRoleId && resolvedSwarmState.active
            ? effectivePreviewSwarmRoleKind
            : null,
        enforceSwarmDispatch: resolvedSwarmState.enforceSwarmDispatch,
        dispatchStyle: resolvedSwarmState.dispatchStyle,
      }),
    [
      resolvedSwarmState,
      effectivePreviewRoleId,
      effectivePreviewSwarmRoleKind,
    ],
  );

  const catalogPreviewContextKey = useMemo(
    () => buildCatalogPreviewContextKey(catalog, catalogRevision, catalogFresh),
    [catalog, catalogRevision, catalogFresh],
  );

  useEffect(() => {
    setPreviewResult(null);
  }, [catalogPreviewContextKey]);

  const buildLocalPreview = useCallback(
    (
      liveSwarmState: ResolvedSwarmModeState,
      resolvedMembersOverride?: readonly ResolvedTeamMember[],
    ): Str => {
      if (!activePreset) return "";
      const members =
        resolvedMembersOverride ?? effectiveResolvedPresetResult?.resolved;
      if (effectivePreviewRoleId) {
        const member =
          members?.find(
            (item) => item.member.roleId === effectivePreviewRoleId,
          )?.member ??
          activePreset.members.find(
            (item) => item.roleId === effectivePreviewRoleId,
          );
        if (!member) return "";
        const liveRoleKind: "worker" | "lead" | "helper" =
          liveSwarmState.maxDepth === 2 ? previewSwarmRoleKind : "worker";
        return buildSubagentRolePrompt({
          preset: activePreset,
          member,
          desktopQA: resolvedDesktopQa,
          swarmContext: liveSwarmState.active
            ? {
                active: true,
                roleKind: liveRoleKind,
                maxDepth: liveSwarmState.maxDepth,
                allowLeadSpawn:
                  liveRoleKind === "lead" && liveSwarmState.maxDepth === 2,
                dispatchStyle: liveSwarmState.dispatchStyle,
              }
            : undefined,
        });
      }
      return buildCommanderPrompt({
        preset: activePreset,
        resolvedMembers: members,
        desktopQA: resolvedDesktopQa,
        swarmMode: liveSwarmState,
      });
    },
    [
      activePreset,
      effectiveResolvedPresetResult,
      effectivePreviewRoleId,
      previewSwarmRoleKind,
      resolvedDesktopQa,
    ],
  );

  const localFallbackPreview = useMemo(
    () => (previewModalOpen ? buildLocalPreview(resolvedSwarmState) : ""),
    [previewModalOpen, buildLocalPreview, resolvedSwarmState],
  );

  useEffect(() => {
    if (!previewModalOpen || !activePreset || !catalogFresh) {
      previewReqRef.current += 1;
      setPreviewResult(null);
      setPreviewLoading(false);
      return;
    }
    const expectedStateKey = swarmPreviewStateKey;
    const expectedEnforceSwarmDispatch =
      resolvedSwarmState.enforceSwarmDispatch;
    const expectedDispatchStyle = resolvedSwarmState.dispatchStyle;
    const expectedCatalogContextKey = catalogPreviewContextKey;
    const expectedCatalogVersion = catalogVersion;
    const requestedRoleId = effectivePreviewRoleId;
    const requestedSwarmRoleKind =
      requestedRoleId && resolvedSwarmState.active
        ? effectivePreviewSwarmRoleKind
        : undefined;
    const reqId = previewReqRef.current + 1;
    previewReqRef.current = reqId;
    setPreviewResult((current) =>
      isPreviewRpcResultFresh({
        rpcPreview: current,
        currentStateKey: expectedStateKey,
        currentCatalogContextKey: expectedCatalogContextKey,
        currentCatalogFresh: catalogFresh,
        currentCatalogVersion: expectedCatalogVersion,
      })
        ? current
        : null,
    );
    setPreviewLoading(true);

    const timer = setTimeout(() => {
      void fetchPromptPreview({
        preset: activePreset,
        desktopQA: resolvedDesktopQa,
        swarmMode: normalizeSwarmModeSettings(localValues.swarmMode),
        ...(requestedRoleId ? { roleId: requestedRoleId } : {}),
        ...(requestedSwarmRoleKind
          ? { swarmRoleKind: requestedSwarmRoleKind }
          : {}),
      })
        .then((result) => {
          if (previewReqRef.current !== reqId) return;
          const liveCatalogFresh = catalogFreshRef.current;
          const liveCatalogVersion = catalogVersionRef.current;
          if (
            shouldInvalidateClientCatalogFromPreview({
              result,
              currentCatalogFresh: liveCatalogFresh,
              currentCatalogVersion: liveCatalogVersion,
            })
          ) {
            catalogFreshRef.current = false;
            catalogVersionRef.current = null;
            setPreviewResult(null);
            setPreviewLoading(false);
            setCatalog((prev) =>
              prev
                ? { ...prev, catalogFresh: false, catalogVersion: null }
                : prev,
            );
            setCatalogRevision((rev) => rev + 1);
            void loadCatalog(false);
            return;
          }
          setPreviewResult(
            acceptPreviewRpcResult({
              result,
              expectedStateKey,
              expectedEnforceSwarmDispatch,
              expectedDispatchStyle,
              expectedCatalogContextKey,
              currentCatalogFresh: liveCatalogFresh,
              expectedCatalogVersion: liveCatalogVersion,
              roleId: requestedRoleId,
              swarmRoleKind: requestedSwarmRoleKind ?? null,
            }),
          );
        })
        .catch(() => {
          if (previewReqRef.current !== reqId) return;
          setPreviewResult(null);
        })
        .finally(() => {
          if (previewReqRef.current === reqId) {
            setPreviewLoading(false);
          }
        });
    }, PREVIEW_RPC_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [
    previewModalOpen,
    activePreset,
    resolvedDesktopQa,
    localValues.swarmMode,
    resolvedSwarmState.active,
    resolvedSwarmState.enforceSwarmDispatch,
    resolvedSwarmState.dispatchStyle,
    effectivePreviewRoleId,
    effectivePreviewSwarmRoleKind,
    swarmPreviewStateKey,
    catalogPreviewContextKey,
    catalogFresh,
    catalogVersion,
    fetchPromptPreview,
    loadCatalog,
  ]);

  const handleReloadIdleSessions = useCallback(async () => {
    if (reloadingIdleSessionsRef.current) return;
    reloadingIdleSessionsRef.current = true;
    setReloadingIdleSessions(true);
    try {
      const result: ReloadIdleSessionsOutput = await reloadIdleSessions({});
      if (!result.ok || result.failedCount > 0) {
        const errorMessage =
          result.error ??
          t("settings.general.reloadIdleSessionsFallbackError");
        if (result.failedCount > 0) {
          toast.error(
            t("settings.general.reloadIdleSessionsPartialErrorToast", {
              reloaded: result.reloadedCount,
              failed: result.failedCount,
              skipped: result.skippedRunningCount,
              error: errorMessage,
            }),
          );
        } else {
          toast.error(
            t("settings.general.reloadIdleSessionsErrorToast", {
              error: errorMessage,
            }),
          );
        }
      } else if (result.reloadedCount > 0) {
        if (result.skippedRunningCount > 0) {
          toast.show(
            t("settings.general.reloadIdleSessionsSuccessWithSkippedToast", {
              reloaded: result.reloadedCount,
              skipped: result.skippedRunningCount,
            }),
            { variant: "success" },
          );
        } else {
          toast.show(
            t("settings.general.reloadIdleSessionsSuccessToast", {
              reloaded: result.reloadedCount,
            }),
            { variant: "success" },
          );
        }
      } else if (result.skippedRunningCount > 0) {
        toast.show(
          t("settings.general.reloadIdleSessionsNoneWithSkippedToast", {
            skipped: result.skippedRunningCount,
          }),
          { variant: "info" },
        );
      } else {
        toast.show(t("settings.general.reloadIdleSessionsNoneToast"), {
          variant: "info",
        });
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      toast.error(
        t("settings.general.reloadIdleSessionsErrorToast", {
          error: errorMessage,
        }),
      );
    } finally {
      reloadingIdleSessionsRef.current = false;
      if (mountedRef.current) {
        setReloadingIdleSessions(false);
      }
    }
  }, [reloadIdleSessions, toast, t]);

  const handleArchiveStaleSubagents = useCallback(async () => {
    if (archivingStaleSubagentsRef.current) return;
    archivingStaleSubagentsRef.current = true;
    setArchivingStaleSubagents(true);
    try {
      const result: ArchiveStaleSubagentsOutput = await archiveStaleSubagents({
        includeAllCommanders: true,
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
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      toast.error(
        t("settings.general.archiveStaleSubagentsErrorToast", {
          error: errorMessage,
        }),
      );
    } finally {
      archivingStaleSubagentsRef.current = false;
      if (mountedRef.current) {
        setArchivingStaleSubagents(false);
      }
    }
  }, [archiveStaleSubagents, toast, t]);

  const handleResetDefaults = useCallback(async () => {
    clearDebounceTimer();
    clearArmedConfirm();
    dirtyTextEditsRef.current.clear();
    queueDriver.resetPending();
    setLocalSaveError(null);
    const ok = await settings.reset();
    if (ok) {
      toast.show(t("settings.resetSuccessToast"), { variant: "success" });
    } else if (settings.saveError) {
      toast.error(t("settings.saveFailedToast", { error: settings.saveError }));
    }
  }, [clearDebounceTimer, clearArmedConfirm, queueDriver, settings, toast, t]);

  const handleAddExcludedDir = useCallback(
    async (rawPath: Str) => {
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      if (
        hasExcludedDirectory(
          localValuesRef.current.excludedDirectories,
          trimmed,
          catalogHomeDirRef.current,
        )
      ) {
        toast.show(t("settings.excludedDirs.alreadyExcludedToast"), {
          variant: "info",
        });
        return;
      }
      const ok = await commitIndependentImmediate((current) => ({
        ...current,
        excludedDirectories: addExcludedDirectory(
          current.excludedDirectories,
          trimmed,
          catalogHomeDirRef.current,
        ),
      }));
      if (ok) {
        if (rawPath === newDirInput) {
          setNewDirInput("");
        }
        toast.show(t("settings.excludedDirs.addedToast", { dir: trimmed }), {
          variant: "success",
        });
      }
    },
    [commitIndependentImmediate, newDirInput, toast, t],
  );

  const handleRemoveExcludedDir = useCallback(
    async (dir: Str) => {
      await commitIndependentImmediate((current) => ({
        ...current,
        excludedDirectories: removeExcludedDirectory(
          current.excludedDirectories,
          dir,
          catalogHomeDirRef.current,
        ),
      }));
    },
    [commitIndependentImmediate],
  );

  const handleSaveImportedOrPlannedPreset = useCallback(
    async (preset: TeamPreset): Promise<AppendTeamPresetResult> => {
      flushTextOnBlur();
      const prevStoreRevision = getSettingsStoreSnapshot().revision;
      const result = await appendNewTeamPresetIdempotently(preset);
      if (result.ok) {
        const storeSnap = getSettingsStoreSnapshot();
        const confirmedValues =
          result.confirmedValues ??
          (storeSnap.status === "ready" ? storeSnap.values : null);
        const confirmedRevision =
          result.confirmedRevision ??
          (storeSnap.status === "ready" ? storeSnap.revision : null);
        if (confirmedValues && confirmedRevision) {
          queueDriver.adoptExternalConfirmedSnapshot(
            confirmedValues,
            confirmedRevision,
            [prevStoreRevision, settingsRef.current.revision],
          );
        }
        toast.show(
          t("settings.presets.createdToast", { name: result.preset.name }),
          { variant: "success" },
        );
      }
      return result;
    },
    [flushTextOnBlur, queueDriver, t, toast],
  );

  const handleApplySavedPresetScope = useCallback(
    async (options: {
      presetId: string;
      setAsDefault?: boolean;
      workspaceId?: string;
    }): Promise<boolean> => {
      const prevStoreRevision = getSettingsStoreSnapshot().revision;
      const ok = await applySavedPresetScope(options);
      if (ok) {
        const storeSnap = getSettingsStoreSnapshot();
        if (storeSnap.status === "ready" && storeSnap.revision !== null) {
          queueDriver.adoptExternalConfirmedSnapshot(
            storeSnap.values,
            storeSnap.revision,
            [prevStoreRevision, settingsRef.current.revision],
          );
        }
        const target = (
          storeSnap.status === "ready"
            ? storeSnap.values.presets
            : localValuesRef.current.presets
        ).find((item) => item.id === options.presetId);
        if (options.setAsDefault) {
          toast.show(
            t("settings.presets.setDefaultToast", {
              name: target?.name ?? options.presetId,
            }),
            { variant: "success" },
          );
        } else if (options.workspaceId) {
          toast.show(
            t("settings.projectTeams.preview.appliedWorkspaceToast", {
              name: target?.name ?? options.presetId,
            }),
            { variant: "success" },
          );
        }
      }
      return ok;
    },
    [queueDriver, t, toast],
  );

  const handleEditSavedPreset = useCallback(
    (presetId: string) => {
      if (!localValuesRef.current.presets.some((item) => item.id === presetId)) {
        const storeSnap = getSettingsStoreSnapshot();
        if (
          storeSnap.status === "ready" &&
          storeSnap.revision !== null &&
          storeSnap.values.presets.some((item) => item.id === presetId)
        ) {
          queueDriver.adoptExternalConfirmedSnapshot(
            storeSnap.values,
            storeSnap.revision,
            [settingsRef.current.revision],
          );
        }
      }
      setSelectedPresetId(presetId);
      setProjectTeamsModalOpen(false);
      setTeamPlannerModalOpen(false);
    },
    [queueDriver],
  );

  const handleCreatePreset = useCallback(async () => {
    let createdPreset: TeamPreset | null = null;
    const ok = await commitImmediate((current) => {
      const { presets, created } = createNewPreset(
        current.presets,
        t("settings.presets.newPresetBaseName"),
      );
      createdPreset = created;
      return { ...current, presets };
    });
    if (ok && createdPreset !== null) {
      const created: TeamPreset = createdPreset;
      setSelectedPresetId(created.id);
      toast.show(t("settings.presets.createdToast", { name: created.name }), {
        variant: "success",
      });
    }
  }, [commitImmediate, toast, t]);

  const handleDuplicatePreset = useCallback(async () => {
    if (!activePreset) return;
    let duplicatedPreset: TeamPreset | null = null;
    const sourceId = activePreset.id;
    const ok = await commitImmediate((current) => {
      const duplicated = duplicatePreset(
        current.presets,
        sourceId,
        t("settings.presets.duplicateSuffix"),
      );
      if (!duplicated) return current;
      duplicatedPreset = duplicated.created;
      return {
        ...current,
        presets: duplicated.presets,
      };
    });
    if (ok && duplicatedPreset !== null) {
      const created: TeamPreset = duplicatedPreset;
      setSelectedPresetId(created.id);
      toast.show(
        t("settings.presets.duplicatedToast", { name: created.name }),
        { variant: "success" },
      );
    }
  }, [activePreset, commitImmediate, toast, t]);

  const handleDeletePreset = useCallback(async () => {
    if (!activePreset) return;
    if (localValuesRef.current.presets.length <= 1) {
      toast.show(t("settings.presets.cannotDeleteLastToast"), {
        variant: "warning",
      });
      return;
    }
    const deletedId = activePreset.id;
    const deletedName = activePreset.name;
    let nextDefaultId = localValuesRef.current.defaultPresetId;
    const ok = await commitImmediate((current) => {
      const next = deletePreset(current, deletedId);
      nextDefaultId = next.defaultPresetId;
      return next;
    });
    if (ok) {
      setSelectedPresetId(nextDefaultId);
      toast.show(t("settings.presets.deletedToast", { name: deletedName }), {
        variant: "success",
      });
    }
  }, [activePreset, commitImmediate, toast, t]);

  const handleSetDefaultPreset = useCallback(async () => {
    if (!activePreset) return;
    await commitImmediate((current) => ({
      ...current,
      defaultPresetId: activePreset.id,
    }));
  }, [activePreset, commitImmediate]);

  const handleSaveMember = useCallback(
    async (member: TeamMember): AsyncBool => {
      if (!activePreset) return false;
      if (localValuesRef.current.presets.some((item) => item.name.trim() === "")) {
        toast.error(t("settings.presets.nameEmptyError"));
        return false;
      }
      const previous = localValuesRef.current;
      const ok = await commitImmediate((current) => ({
        ...current,
        presets: current.presets.map((preset) =>
          preset.id === activePreset.id ? upsertMember(preset, member) : preset,
        ),
      }));
      if (ok) {
        setMemberModalOpen(false);
        setEditingMember(null);
        toast.show(t("settings.members.savedToast", { name: member.name }), {
          variant: "success",
        });
        return true;
      }
      localValuesRef.current = previous;
      setLocalValues(previous);
      return false;
    },
    [activePreset, commitImmediate, toast, t],
  );

  const handleToggleMember = useCallback(
    async (memberId: Str, enabled: Bool) => {
      if (!activePreset) return;
      await commitImmediate((current) => ({
        ...current,
        presets: current.presets.map((preset) =>
          preset.id === activePreset.id
            ? toggleMemberEnabled(preset, memberId, enabled)
            : preset,
        ),
      }));
    },
    [activePreset, commitImmediate],
  );

  const handleDeleteMember = useCallback(
    async (member: TeamMember) => {
      if (!activePreset) return;
      const ok = await commitImmediate((current) => ({
        ...current,
        presets: current.presets.map((preset) =>
          preset.id === activePreset.id
            ? deleteMember(preset, member.id)
            : preset,
        ),
      }));
      if (ok) {
        toast.show(t("settings.members.removedToast", { name: member.name }), {
          variant: "success",
        });
      }
    },
    [activePreset, commitImmediate, toast, t],
  );

  const handleApplyFallback = useCallback(
    async (resolved: ResolvedTeamMember) => {
      if (!activePreset) return;
      const ok = await commitImmediate((current) => ({
        ...current,
        presets: current.presets.map((preset) =>
          preset.id === activePreset.id
            ? applyResolvedFallbackToMember(preset, resolved)
            : preset,
        ),
      }));
      if (ok) {
        toast.show(
          t("settings.members.appliedFallbackToast", {
            name: resolved.configured.name,
          }),
          { variant: "success" },
        );
      }
    },
    [activePreset, commitImmediate, toast, t],
  );

  const handleLockHostDefaults = useCallback(async () => {
    if (!activePreset || !catalog) return;
    const targetPresetId = activePreset.id;
    let totalLocked = 0;
    const ok = await commitImmediate((current) => ({
      ...current,
      presets: current.presets.map((preset) => {
        if (preset.id !== targetPresetId) return preset;
        const { preset: lockedPreset, lockedCount } = lockPresetMembersToHost(
          preset,
          catalog.providers,
        );
        totalLocked = lockedCount;
        return lockedPreset;
      }),
    }));
    if (ok && totalLocked > 0) {
      toast.show(t("settings.members.lockedHostToast", { count: totalLocked }), {
        variant: "success",
      });
    }
  }, [activePreset, catalog, commitImmediate, toast, t]);

  const handleSetAllAuto = useCallback(async () => {
    if (!activePreset) return;
    const ok = await commitImmediate((current) => ({
      ...current,
      presets: current.presets.map((preset) =>
        preset.id === activePreset.id
          ? setAllPresetMembersAuto(preset)
          : preset,
      ),
    }));
    if (ok) {
      toast.show(t("settings.members.setAllAutoToast"), { variant: "success" });
    }
  }, [activePreset, commitImmediate, toast, t]);

  const displayedPreview = resolveDisplayedPreviewText({
    rpcPreview: previewResult,
    currentStateKey: swarmPreviewStateKey,
    currentCatalogContextKey: catalogPreviewContextKey,
    currentCatalogFresh: catalogFresh,
    currentCatalogVersion: catalogVersion,
    localFallbackPreview,
  });

  const handleCopyPreview = useCallback(async () => {
    const resolved = resolvePreviewTextForCopy({
      swarmMode: localValues.swarmMode,
      renderedSwarmStateKey: swarmPreviewStateKey,
      displayedPreview,
      roleId: effectivePreviewRoleId,
      swarmRoleKind:
        effectivePreviewRoleId && resolvedSwarmState.active
          ? effectivePreviewSwarmRoleKind
          : null,
      buildLiveFallbackPreview: (liveSwarmState) =>
        activePreset
          ? buildLocalPreview(
              liveSwarmState,
              resolvePresetMembers(
                activePreset,
                catalog?.providers ?? EMPTY_PROVIDERS,
                undefined,
                liveSwarmState,
                { catalogFresh },
              ).resolved,
            )
          : "",
    });
    if (resolved.staleSwarmState) {
      setSwarmNowMs(resolved.copyNowMs);
    }
    const content = resolved.text;
    if (!content) return;
    try {
      await copyText(content);
      toast.show(t("settings.preview.copiedToast"), { variant: "success" });
    } catch {
      toast.error(t("settings.preview.copyFailedToast"));
    }
  }, [
    localValues.swarmMode,
    swarmPreviewStateKey,
    displayedPreview,
    effectivePreviewRoleId,
    resolvedSwarmState.active,
    effectivePreviewSwarmRoleKind,
    activePreset,
    buildLocalPreview,
    catalog?.providers,
    catalogFresh,
    toast,
    t,
  ]);

  const presetOptions = useMemo(
    () =>
      localValues.presets.map((preset) => ({
        value: preset.id,
        label:
          preset.id === localValues.defaultPresetId
            ? `${preset.name} ${t("settings.presets.defaultTag")}`
            : preset.name,
      })),
    [localValues.presets, localValues.defaultPresetId, t],
  );

  const downloadsExcluded = useMemo(
    () =>
      hasExcludedDirectory(
        localValues.excludedDirectories,
        "~/Downloads",
        catalog?.homeDir,
      ),
    [localValues.excludedDirectories, catalog?.homeDir],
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

  const swarmBadgePalette = useMemo(
    () => getSwarmBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const swarmStrategyLabel =
    swarmBanner.concurrencyMode === "multiplier"
      ? t("settings.swarm.strategyMultiplierShort", {
          multiplier: swarmBanner.multiplier,
        })
      : t("settings.swarm.strategyTargetShort", {
          target: swarmBanner.targetConcurrency,
        });

  const swarmDispatchStyleLabel = t(
    resolveSwarmDispatchStyleLabelKey(swarmBanner.dispatchStyle),
  );
  const swarmStrategyWithStyleLabel = formatSwarmStrategyWithDispatchStyle(
    swarmStrategyLabel,
    swarmDispatchStyleLabel,
  );

  const swarmRemainingLabel = formatSwarmRemainingTime(
    swarmBanner.remainingMs,
    locale,
  );

  const swarmUntilLabel = formatSwarmLocalDeadlineShort(
    swarmBanner.fixedExpiresAt ?? swarmBanner.expiresAt,
    swarmNowMs,
  );

  const baseOverviewSwarmBadgeText = swarmBanner.active
    ? swarmBanner.expiryMode === "until" &&
      swarmUntilLabel !== null &&
      swarmRemainingLabel !== null
      ? t("settings.overview.swarmStatusActiveUntil", {
          strategy: swarmStrategyWithStyleLabel,
          until: swarmUntilLabel,
          remaining: swarmRemainingLabel,
        })
      : swarmBanner.manual || swarmRemainingLabel === null
        ? t("settings.overview.swarmStatusActiveManual", {
            strategy: swarmStrategyWithStyleLabel,
          })
        : t("settings.overview.swarmStatusActiveTimed", {
            strategy: swarmStrategyWithStyleLabel,
            remaining: swarmRemainingLabel,
          })
    : swarmBanner.expired
      ? t("settings.overview.swarmStatusExpired")
      : t("settings.overview.swarmStatusOff");

  const overviewSwarmBadgeText =
    swarmScopeLabel !== null
      ? `${baseOverviewSwarmBadgeText} · ${swarmScopeLabel}`
      : baseOverviewSwarmBadgeText;

  const effectiveSaveError = localSaveError ?? settings.saveError ?? null;
  const saveStatusTone: "danger" | "warning" | "muted" | "success" =
    effectiveSaveError
      ? "danger"
      : hasEmptyPresetName
        ? "warning"
        : autoSaving || swarmSaving || settings.saving
          ? "muted"
          : "success";
  const saveStatusLabel = effectiveSaveError
    ? t("settings.overview.statusError")
    : hasEmptyPresetName
      ? t("settings.overview.statusPaused")
      : autoSaving || swarmSaving || settings.saving
        ? t("settings.overview.statusSaving")
        : t("settings.overview.statusSaved");

  const catalogSummaryText = catalogLoading
    ? t("settings.orchestration.catalogSyncSummaryLoading")
    : catalogError
      ? t("settings.orchestration.catalogSyncSummaryError")
      : catalog
        ? t("settings.orchestration.catalogSyncSummaryReady", {
            count: catalog.providers.length,
          })
        : t("settings.orchestration.catalogSyncSummaryLoading");

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          gap: isNarrow ? 12 : 16,
        },
        overviewCard: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 12,
          overflow: "hidden",
        },
        overviewTopRow: {
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "flex-start" : "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 10,
          gap: 8,
          borderBottomColor: theme.colors.border,
          borderBottomWidth: StyleSheet.hairlineWidth,
        },
        overviewTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        overviewTitle: {
          color: theme.colors.foreground,
          fontSize: 15,
          fontWeight: "600",
        },
        overviewSwitchesRow: {
          flexDirection: isCompactLayout ? "column" : "row",
        },
        overviewSwitchCell: {
          flex: isCompactLayout ? undefined : 1,
          width: isCompactLayout ? "100%" : undefined,
          minWidth: 0,
        },
        overviewSwitchCellBorder: {
          borderTopColor: theme.colors.border,
          borderTopWidth: isCompactLayout ? StyleSheet.hairlineWidth : 0,
          borderLeftColor: theme.colors.border,
          borderLeftWidth: isCompactLayout ? 0 : StyleSheet.hairlineWidth,
        },
        overviewSwarmCell: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 14,
          paddingVertical: 10,
          gap: 8,
        },
        overviewSwarmLeft: {
          flex: 1,
          minWidth: 0,
          gap: 4,
        },
        overviewSwarmTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          flexWrap: "wrap",
        },
        overviewSwarmLabel: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "500",
        },
        chipBtnSwarm: {
          backgroundColor: swarmBadgePalette.bg,
          borderColor: swarmBadgePalette.border,
        },
        chipBtnTextSwarm: {
          color: swarmBadgePalette.text,
          fontSize: 12,
          fontWeight: "700",
        },
        bannerBox: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusWarning,
          borderWidth: 1,
          borderRadius: 10,
          paddingHorizontal: 12,
          paddingVertical: 9,
        },
        bannerBoxDanger: {
          borderColor: theme.colors.statusDanger,
        },
        bannerTextWarning: {
          flex: 1,
          color: theme.colors.statusWarning,
          fontSize: 12.5,
          lineHeight: 17,
          fontWeight: "500",
        },
        bannerTextDanger: {
          flex: 1,
          color: theme.colors.statusDanger,
          fontSize: 12.5,
          lineHeight: 17,
          fontWeight: "500",
        },
        tabBar: {
          flexDirection: "row",
          flexWrap: swarmSettingsLayout.tabBarWrap ? "wrap" : "nowrap",
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 4,
          gap: 4,
        },
        tabBtn: {
          flex: swarmSettingsLayout.tabBarWrap ? undefined : 1,
          flexBasis: swarmSettingsLayout.tabBarWrap ? "47%" : undefined,
          flexGrow: swarmSettingsLayout.tabBarWrap ? 1 : undefined,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: isNarrow ? 4 : 6,
          borderRadius: 7,
          paddingHorizontal: isNarrow ? 6 : 10,
          paddingVertical: isNarrow ? 7 : 8,
          minHeight: 34,
        },
        tabBtnActive: {
          backgroundColor: theme.colors.accent,
        },
        tabText: {
          color: theme.colors.foregroundMuted,
          fontSize: isNarrow ? 12 : 13,
          fontWeight: "500",
          flexShrink: 1,
        },
        tabTextActive: {
          color: theme.colors.accentForeground,
          fontWeight: "600",
        },
        tabDot: {
          width: 7,
          height: 7,
          borderRadius: 999,
          flexShrink: 0,
        },
        tabBadge: {
          borderRadius: 999,
          borderWidth: 1,
          paddingHorizontal: 5,
          paddingVertical: 1,
          flexShrink: 0,
        },
        tabBadgeText: {
          fontSize: 10,
          fontWeight: "600",
        },
        tabPanel: {
          gap: isNarrow ? 12 : 14,
        },
        fieldBlock: {
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 11,
          gap: 8,
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        fieldBlockFirst: {
          borderTopWidth: 0,
        },
        fieldHeader: {
          gap: 2,
        },
        fieldHeaderInline: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        fieldLabel: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "500",
        },
        fieldHint: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        textInput: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          color: theme.colors.foreground,
          fontSize: 13.5,
          paddingHorizontal: 10,
          paddingVertical: isNarrow ? 8 : 9,
        },
        fullWidthInput: {
          width: "100%",
        },
        descriptionInput: {
          width: "100%",
          minHeight: 72,
          textAlignVertical: "top",
        },
        extraInstructionsInput: {
          width: "100%",
          minHeight: 160,
          textAlignVertical: "top",
        },
        inlineInputRow: {
          flexDirection: isNarrow ? "column" : "row",
          gap: 8,
          alignItems: isNarrow ? "stretch" : "center",
          width: "100%",
        },
        flexInput: {
          flex: isNarrow ? undefined : 1,
          width: isNarrow ? "100%" : undefined,
          minWidth: 0,
        },
        actionRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        },
        presetBarFooter: {
          flexDirection: isCompactLayout ? "column" : "row",
          alignItems: isCompactLayout ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        },
        chipBtn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: isNarrow ? 9 : 11,
          paddingVertical: 6,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
        },
        chipBtnCompact: {
          paddingHorizontal: 8,
          paddingVertical: 5,
        },
        chipBtnPrimary: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        chipBtnDanger: {
          borderColor: theme.colors.statusDanger,
        },
        chipBtnDangerArmed: {
          backgroundColor: theme.colors.statusDanger,
          borderColor: theme.colors.statusDanger,
        },
        chipBtnWarningArmed: {
          backgroundColor: theme.colors.statusWarning,
          borderColor: theme.colors.statusWarning,
        },
        chipBtnDisabled: {
          opacity: 0.45,
        },
        chipBtnText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        chipBtnTextPrimary: {
          color: theme.colors.accentForeground,
          fontSize: 12,
          fontWeight: "600",
        },
        chipBtnTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 12,
          fontWeight: "500",
        },
        dirList: {
          gap: 8,
          paddingTop: 2,
        },
        dirRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          gap: 8,
        },
        dirLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flex: 1,
        },
        dirText: {
          color: theme.colors.foreground,
          fontSize: 13,
          flexShrink: 1,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12,
        },
        warningText: {
          color: theme.colors.statusWarning,
          fontSize: 12,
          fontWeight: "500",
        },
        badgeBase: {
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 8,
          paddingVertical: 2.5,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        successBadge: {
          borderColor: theme.colors.statusSuccess,
        },
        successBadgeText: {
          color: theme.colors.statusSuccess,
          fontSize: 11,
          fontWeight: "600",
        },
        accentBadge: {
          borderColor: theme.colors.accent,
        },
        accentBadgeText: {
          color: getAccentTextColor(theme.colors, [theme.colors.surface2]),
          fontSize: 11,
          fontWeight: "600",
        },
        warningBadge: {
          borderColor: theme.colors.statusWarning,
        },
        warningBadgeText: {
          color: theme.colors.statusWarning,
          fontSize: 11,
          fontWeight: "600",
        },
        dangerBadge: {
          borderColor: theme.colors.statusDanger,
        },
        dangerBadgeText: {
          color: theme.colors.statusDanger,
          fontSize: 11,
          fontWeight: "600",
        },
        poolBadge: {
          backgroundColor: poolBadgePalette.bg,
          borderColor: poolBadgePalette.border,
        },
        poolBadgeText: {
          color: poolBadgePalette.text,
          fontSize: 11,
          fontWeight: "600",
        },
        parallelBadge: {
          backgroundColor: parallelBadgePalette.bg,
          borderColor: parallelBadgePalette.border,
        },
        parallelBadgeText: {
          color: parallelBadgePalette.text,
          fontSize: 11,
          fontWeight: "600",
        },
        swarmBadge: {
          backgroundColor: swarmBadgePalette.bg,
          borderColor: swarmBadgePalette.border,
        },
        swarmBadgeText: {
          color: swarmBadgePalette.text,
          fontSize: 11,
          fontWeight: "700",
        },
        mutedBadge: {
          borderColor: theme.colors.border,
        },
        mutedBadgeText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        cardHeaderRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 11,
          gap: 8,
        },
        cardHeaderTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        accordionHeaderBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 11,
          gap: 8,
        },
        accordionHeaderLeft: {
          flex: 1,
          gap: 2,
        },
        accordionTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "wrap",
        },
        accordionBody: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        memberList: {
          gap: 8,
          paddingHorizontal: isNarrow ? 10 : 14,
          paddingBottom: 12,
          paddingTop: 2,
        },
        memberRowCard: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          paddingHorizontal: isNarrow ? 10 : 12,
          paddingVertical: 9,
          gap: 6,
        },
        memberLine1: {
          flexDirection: isNarrow ? "column" : "row",
          justifyContent: "space-between",
          alignItems: isNarrow ? "flex-start" : "center",
          gap: 6,
        },
        memberTitleRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 5,
          flex: isNarrow ? undefined : 1,
          width: isNarrow ? "100%" : undefined,
          minWidth: 0,
        },
        memberName: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        memberRoleTag: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        memberActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 5,
          alignItems: "center",
        },
        memberLine2: {
          flexDirection: isCompactLayout ? "column" : "row",
          alignItems: isCompactLayout ? "flex-start" : "center",
          gap: 6,
        },
        memberModelSummaryRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
        },
        memberRespLine: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          flex: isCompactLayout ? undefined : 1,
          width: isCompactLayout ? "100%" : undefined,
          minWidth: 0,
        },
        modalBody: {
          gap: 12,
        },
        modalFooter: {
          flexDirection: "row",
          justifyContent: "flex-end",
          gap: 8,
          paddingTop: 4,
        },
        previewToolbar: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        previewSelectorBlock: {
          gap: 6,
        },
        previewSelectorRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        previewMarkdownBox: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: isNarrow ? 10 : 12,
        },
      }),
    [
      theme,
      isNarrow,
      isCompactLayout,
      swarmSettingsLayout.tabBarWrap,
      poolBadgePalette,
      parallelBadgePalette,
      swarmBadgePalette,
    ],
  );

  const renderCompactMemberRow = (member: TeamMember, isOptional: Bool) => {
    const baseResolved = baseResolvedByMemberId.get(member.id);
    const effectiveResolved = effectiveResolvedByMemberId.get(member.id);
    const isAuto = member.provider === AUTO_PROVIDER;
    const configuredSpecs = isAuto ? [] : getMemberModelSpecs(member);
    const isSwarmProviderOverridden =
      resolvedSwarmState.active &&
      effectiveResolved?.swarmProviderOverridden === true;
    const isSwarmPoolTrimmed =
      resolvedSwarmState.active &&
      effectiveResolved?.swarmPoolTrimmed === true;
    const usesSwarmEffectivePool =
      isSwarmProviderOverridden || isSwarmPoolTrimmed;
    const maxConcurrency = getMemberMaxConcurrency(member);
    const effectiveMaxConcurrency = resolveEffectiveMemberConcurrency(
      member,
      resolvedSwarmState,
      effectiveResolved?.catalogVerifiedProvider ?? null,
    );
    const isSwarmBoosted =
      resolvedSwarmState.active && effectiveMaxConcurrency > maxConcurrency;
    const poolAvailability =
      isAuto || usesSwarmEffectivePool
        ? null
        : inspectManualPoolAvailability(
            configuredSpecs,
            baseResolved,
            !catalogLoading && (catalog?.providers.length ?? 0) > 0,
          );

    const activePoolSpecs =
      usesSwarmEffectivePool && effectiveResolved
        ? effectiveResolved.resolvedPool
        : isAuto
          ? effectiveResolved?.status === "auto-matched"
            ? effectiveResolved.resolvedPool
            : []
          : configuredSpecs;

    const { primarySpec, extraCount } = getCompactMemberPoolSummary(
      activePoolSpecs,
      !isAuto && !usesSwarmEffectivePool
        ? (poolAvailability?.activeSpec ?? null)
        : null,
    );

    const hasPoolIssue = Boolean(poolAvailability?.activeSpec);
    const hasFallback =
      !usesSwarmEffectivePool &&
      !hasPoolIssue &&
      baseResolved?.status === "fallback-host";
    const hasUnresolved =
      !usesSwarmEffectivePool &&
      !hasPoolIssue &&
      !isAuto &&
      baseResolved?.status === "unresolved" &&
      !catalogLoading &&
      (catalog?.providers.length ?? 0) > 0;

    const deleteConfirmKind: ConfirmActionKind = `delete-member:${member.id}`;
    const deleteArmed = armedConfirm === deleteConfirmKind;

    return (
      <View key={member.id} style={styles.memberRowCard}>
        {/* Line 1: Identity, compact badges, lightweight actions */}
        <View style={styles.memberLine1}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setEditingMember(member);
              setMemberModalOpen(true);
            }}
            style={styles.memberTitleRow}
          >
            <Text style={styles.memberName}>{member.name}</Text>
            <Text style={styles.memberRoleTag}>{member.roleId}</Text>
            {isSwarmProviderOverridden && effectiveResolved ? (
              <View style={[styles.badgeBase, styles.swarmBadge]}>
                <Icon name="Zap" size={10} color={swarmBadgePalette.text} />
                <Text style={styles.swarmBadgeText}>
                  {t("settings.orchestration.swarmProviderOverriddenBadge", {
                    provider: effectiveResolved.member.provider,
                  })}
                </Text>
              </View>
            ) : isSwarmPoolTrimmed ? (
              <View style={[styles.badgeBase, styles.swarmBadge]}>
                <Icon name="Zap" size={10} color={swarmBadgePalette.text} />
                <Text style={styles.swarmBadgeText}>
                  {t("settings.orchestration.swarmPoolTrimmedBadge")}
                </Text>
              </View>
            ) : null}
            {isSwarmBoosted ? (
              <View style={[styles.badgeBase, styles.swarmBadge]}>
                <Icon name="Zap" size={10} color={swarmBadgePalette.text} />
                <Text style={styles.swarmBadgeText}>
                  {t("settings.orchestration.swarmConcurrencyBadge", {
                    effective: effectiveMaxConcurrency,
                    base: maxConcurrency,
                  })}
                </Text>
              </View>
            ) : effectiveMaxConcurrency >= 2 ? (
              <View style={[styles.badgeBase, styles.parallelBadge]}>
                <Text style={styles.parallelBadgeText}>
                  ×{effectiveMaxConcurrency}
                </Text>
              </View>
            ) : null}
            {isAuto ? (
              <View style={[styles.badgeBase, styles.accentBadge]}>
                <Text style={styles.accentBadgeText}>
                  {t("settings.members.autoBadge")}
                </Text>
              </View>
            ) : null}
            {hasFallback ? (
              <View style={[styles.badgeBase, styles.warningBadge]}>
                <Text style={styles.warningBadgeText}>
                  {t("settings.orchestration.memberFallbackShort")}
                </Text>
              </View>
            ) : hasPoolIssue ? (
              <View style={[styles.badgeBase, styles.warningBadge]}>
                <Text style={styles.warningBadgeText}>
                  {t("settings.orchestration.memberPoolIssueShort")}
                </Text>
              </View>
            ) : hasUnresolved ? (
              <View style={[styles.badgeBase, styles.dangerBadge]}>
                <Text style={styles.dangerBadgeText}>
                  {t("settings.orchestration.memberUnresolvedShort")}
                </Text>
              </View>
            ) : null}
          </Pressable>

          <View style={styles.memberActions}>
            {!usesSwarmEffectivePool &&
            baseResolved?.status === "fallback-host" ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleApplyFallback(baseResolved)}
                style={[
                  styles.chipBtn,
                  styles.chipBtnCompact,
                  styles.chipBtnPrimary,
                ]}
              >
                <Icon
                  name="Check"
                  size={12}
                  color={theme.colors.accentForeground}
                />
                <Text style={styles.chipBtnTextPrimary}>
                  {t("settings.members.applyFallbackAction")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setEditingMember(member);
                setMemberModalOpen(true);
              }}
              style={[styles.chipBtn, styles.chipBtnCompact]}
            >
              <Icon name="Pencil" size={12} color={theme.colors.foreground} />
              <Text style={styles.chipBtnText}>
                {t("settings.members.editAction")}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("settings.members.toggleA11y", {
                name: member.name,
              })}
              onPress={() =>
                void handleToggleMember(member.id, !member.enabled)
              }
              style={[styles.chipBtn, styles.chipBtnCompact]}
            >
              <Text style={styles.chipBtnText}>
                {member.enabled
                  ? t("settings.members.disableAction")
                  : t("settings.members.enableAction")}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                deleteArmed
                  ? t("settings.orchestration.deleteMemberConfirmAction")
                  : t("settings.members.deleteAction")
              }
              onPress={() =>
                armOrRunConfirm(deleteConfirmKind, () =>
                  handleDeleteMember(member),
                )
              }
              style={[
                styles.chipBtn,
                styles.chipBtnCompact,
                deleteArmed ? styles.chipBtnDangerArmed : styles.chipBtnDanger,
              ]}
            >
              <Icon
                name="Trash2"
                size={12}
                color={
                  deleteArmed
                    ? theme.colors.accentForeground
                    : theme.colors.statusDanger
                }
              />
              {deleteArmed ? (
                <Text style={styles.chipBtnTextPrimary}>
                  {t("settings.orchestration.deleteMemberConfirmAction")}
                </Text>
              ) : null}
            </Pressable>
          </View>
        </View>

        {/* Line 2: Compact active primary model spec + candidate count + 1-line summary */}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setEditingMember(member);
            setMemberModalOpen(true);
          }}
          style={styles.memberLine2}
        >
          <View style={styles.memberModelSummaryRow}>
            {primarySpec ? (
              <ModelSpecPillsRow
                spec={primarySpec}
                theme={theme}
                compact={true}
                locale={locale}
                providers={catalog?.providers ?? EMPTY_PROVIDERS}
                muted={isOptional}
              />
            ) : (
              <Text style={styles.mutedText}>
                {catalogLoading
                  ? t("settings.members.autoResolving")
                  : t("settings.members.autoUnresolved")}
              </Text>
            )}
            {extraCount > 0 ? (
              <View style={[styles.badgeBase, styles.poolBadge]}>
                <Text style={styles.poolBadgeText}>
                  {t("settings.orchestration.extraCandidatesBadge", {
                    count: extraCount,
                  })}
                </Text>
              </View>
            ) : null}
          </View>

          {member.responsibilities.trim() ? (
            <Text numberOfLines={1} style={styles.memberRespLine}>
              {member.responsibilities.trim()}
            </Text>
          ) : null}
        </Pressable>

        {/* Compact temporary Swarm override/trim note or fallback / pool warning */}
        {isSwarmProviderOverridden && effectiveResolved ? (
          <Text numberOfLines={2} style={styles.mutedText}>
            {t("settings.orchestration.swarmProviderOverriddenHint", {
              provider: effectiveResolved.member.provider,
            })}
          </Text>
        ) : isSwarmPoolTrimmed ? (
          <Text numberOfLines={2} style={styles.mutedText}>
            {t("settings.orchestration.swarmPoolTrimmedHint")}
          </Text>
        ) : !isAuto && poolAvailability && poolAvailability.activeSpec ? (
          <Text numberOfLines={2} style={styles.warningText}>
            {poolAvailability.primaryPromoted
              ? t("settings.members.poolPrimaryPromotedWarning", {
                  unavailable: poolAvailability.unavailableLabels.join(", "),
                  active: formatProviderModel(
                    poolAvailability.activeSpec.provider,
                    poolAvailability.activeSpec.model,
                  ),
                })
              : t("settings.members.poolCandidatesUnavailableWarning", {
                  unavailable: poolAvailability.unavailableLabels.join(", "),
                  active: formatProviderModel(
                    poolAvailability.activeSpec.provider,
                    poolAvailability.activeSpec.model,
                  ),
                })}
          </Text>
        ) : !isAuto && hasFallback && baseResolved ? (
          <Text numberOfLines={2} style={styles.warningText}>
            {t("settings.members.fallbackHostWarning", {
              configured: formatProviderModel(member.provider, member.model),
              fallback: formatMemberSummary(baseResolved.member, locale),
            })}
          </Text>
        ) : hasUnresolved ? (
          <Text numberOfLines={1} style={styles.warningText}>
            {t("settings.members.unresolvedWarning")}
          </Text>
        ) : null}
      </View>
    );
  };

  const swarmTabIndicator = classifySwarmTabIndicator(swarmBanner);
  const swarmTabStatusLabel =
    swarmTabIndicator === "active"
      ? t("settings.tabs.swarmBadgeActive")
      : swarmTabIndicator === "expired"
        ? t("settings.tabs.swarmBadgeExpired")
        : t("settings.tabs.swarmBadgeOff");

  const tabItems: readonly {
    readonly id: SettingsTabId;
    readonly label: Str;
    readonly icon: Str;
    readonly dotColor?: Str;
    readonly badgeLabel?: Str;
    readonly badgeColor?: Str;
    readonly badgeBorderColor?: Str;
    readonly badgeBgColor?: Str;
    readonly accessibilityLabel?: Str;
  }[] = [
    {
      id: "orchestration",
      label: t("settings.tabs.orchestration"),
      icon: "Users",
    },
    {
      id: "swarm",
      label: t("settings.tabs.swarm"),
      icon: "Zap",
      accessibilityLabel: `${t("settings.tabs.swarm")} · ${swarmTabStatusLabel}`,
      dotColor:
        swarmTabIndicator === "active"
          ? swarmBadgePalette.text
          : swarmTabIndicator === "expired"
            ? theme.colors.statusWarning
            : theme.colors.border,
      badgeLabel: !isCompactLayout ? swarmTabStatusLabel : undefined,
      badgeColor:
        swarmTabIndicator === "active"
          ? swarmBadgePalette.text
          : swarmTabIndicator === "expired"
            ? theme.colors.statusWarning
            : theme.colors.foregroundMuted,
      badgeBorderColor:
        swarmTabIndicator === "active"
          ? swarmBadgePalette.border
          : swarmTabIndicator === "expired"
            ? theme.colors.statusWarning
            : theme.colors.border,
      badgeBgColor:
        swarmTabIndicator === "active"
          ? swarmBadgePalette.bg
          : theme.colors.surface2,
    },
    {
      id: "desktop-qa",
      label: t("settings.tabs.desktopQa"),
      icon: "Monitor",
      dotColor:
        desktopQaTabIndicator === "error"
          ? theme.colors.statusDanger
          : desktopQaTabIndicator === "warning"
            ? theme.colors.statusWarning
            : desktopQaTabIndicator === "ok"
              ? theme.colors.statusSuccess
              : undefined,
    },
    {
      id: "general",
      label: t("settings.tabs.general"),
      icon: "SlidersHorizontal",
    },
  ];

  return (
    <View onLayout={handleContainerLayout} style={styles.container}>
      {/* Top Compact Overview Bar */}
      <View style={styles.overviewCard}>
        <View style={styles.overviewTopRow}>
          <View style={styles.overviewTitleRow}>
            <Icon
              icon={TEAM_MANAGER_ICON}
              size={18}
              color={theme.colors.foreground}
            />
            <Text style={styles.overviewTitle}>{t("settings.title")}</Text>
          </View>
          <View
            style={[
              styles.badgeBase,
              saveStatusTone === "danger"
                ? styles.dangerBadge
                : saveStatusTone === "warning"
                  ? styles.warningBadge
                  : saveStatusTone === "success"
                    ? styles.successBadge
                    : styles.mutedBadge,
            ]}
          >
            <Text
              style={
                saveStatusTone === "danger"
                  ? styles.dangerBadgeText
                  : saveStatusTone === "warning"
                    ? styles.warningBadgeText
                    : saveStatusTone === "success"
                      ? styles.successBadgeText
                      : styles.mutedBadgeText
              }
            >
              {saveStatusLabel}
            </Text>
          </View>
        </View>

        <View style={styles.overviewSwitchesRow}>
          <View style={styles.overviewSwitchCell}>
            <SettingsSwitch
              label={t("settings.overview.teamModeLabel")}
              value={localValues.enabled}
              onValueChange={(enabled) =>
                void commitIndependentImmediate((current) => ({
                  ...current,
                  enabled,
                }))
              }
            />
          </View>
          <View
            style={[styles.overviewSwitchCell, styles.overviewSwitchCellBorder]}
          >
            <SettingsSwitch
              label={t("settings.overview.desktopQaLabel")}
              value={resolvedDesktopQa.enabled}
              onValueChange={(enabled) =>
                void commitIndependentImmediate((current) =>
                  applyDesktopQaPatch(current, { enabled }),
                )
              }
            />
          </View>
          <View
            style={[
              styles.overviewSwitchCell,
              styles.overviewSwitchCellBorder,
              styles.overviewSwarmCell,
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("settings.overview.openSwarmTabA11y")}
              onPress={() => handleSelectTab("swarm")}
              style={styles.overviewSwarmLeft}
            >
              <View style={styles.overviewSwarmTitleRow}>
                <Icon
                  name="Zap"
                  size={14}
                  color={
                    swarmBanner.active
                      ? swarmBadgePalette.text
                      : swarmBanner.expired
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted
                  }
                />
                <Text numberOfLines={1} style={styles.overviewSwarmLabel}>
                  {t("settings.overview.swarmModeLabel")}
                </Text>
                <Icon
                  name="ChevronRight"
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
              </View>
              <View
                style={[
                  styles.badgeBase,
                  swarmBanner.active
                    ? styles.swarmBadge
                    : swarmBanner.expired
                      ? styles.warningBadge
                      : styles.mutedBadge,
                  { alignSelf: "flex-start" },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={
                    swarmBanner.active
                      ? styles.swarmBadgeText
                      : swarmBanner.expired
                        ? styles.warningBadgeText
                        : styles.mutedBadgeText
                  }
                >
                  {overviewSwarmBadgeText}
                </Text>
              </View>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={swarmSaving}
              onPress={() => void handleToggleSwarmMode(!swarmBanner.active)}
              style={[
                styles.chipBtn,
                styles.chipBtnCompact,
                swarmBanner.active ? null : styles.chipBtnSwarm,
                swarmSaving ? { opacity: 0.6 } : null,
              ]}
            >
              <Text
                style={
                  swarmBanner.active
                    ? styles.chipBtnText
                    : styles.chipBtnTextSwarm
                }
              >
                {swarmBanner.active
                  ? t("settings.overview.swarmDisableAction")
                  : swarmBanner.expired
                    ? t("settings.overview.swarmReenableAction")
                    : t("settings.overview.swarmEnableAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>

      {/* Persistent Top-level Save / Validation Error Banner */}
      {hasEmptyPresetName ? (
        <View accessibilityRole="alert" style={styles.bannerBox}>
          <Icon
            name="AlertCircle"
            size={15}
            color={theme.colors.statusWarning}
          />
          <Text style={styles.bannerTextWarning}>
            {t("settings.actions.autoSavePausedEmptyName")}
          </Text>
        </View>
      ) : null}

      {effectiveSaveError ? (
        <View
          accessibilityRole="alert"
          style={[styles.bannerBox, styles.bannerBoxDanger]}
        >
          <Icon
            name="AlertCircle"
            size={15}
            color={theme.colors.statusDanger}
          />
          <Text style={styles.bannerTextDanger}>{effectiveSaveError}</Text>
        </View>
      ) : null}

      {/* 4-Segment Primary Tab Bar */}
      <View accessibilityRole="tablist" style={styles.tabBar}>
        {tabItems.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityLabel={tab.accessibilityLabel ?? tab.label}
              accessibilityState={{ selected }}
              onPress={() => handleSelectTab(tab.id)}
              style={[styles.tabBtn, selected ? styles.tabBtnActive : null]}
            >
              <Icon
                name={tab.icon}
                size={14}
                color={
                  selected
                    ? theme.colors.accentForeground
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                numberOfLines={1}
                style={[styles.tabText, selected ? styles.tabTextActive : null]}
              >
                {tab.label}
              </Text>
              {tab.badgeLabel ? (
                <View
                  style={[
                    styles.tabBadge,
                    {
                      borderColor: selected
                        ? theme.colors.accentForeground
                        : (tab.badgeBorderColor ?? theme.colors.border),
                      backgroundColor: selected
                        ? "transparent"
                        : (tab.badgeBgColor ?? theme.colors.surface2),
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.tabBadgeText,
                      {
                        color: selected
                          ? theme.colors.accentForeground
                          : (tab.badgeColor ?? theme.colors.foregroundMuted),
                      },
                    ]}
                  >
                    {tab.badgeLabel}
                  </Text>
                </View>
              ) : tab.dotColor ? (
                <View
                  style={[
                    styles.tabDot,
                    {
                      backgroundColor: selected
                        ? theme.colors.accentForeground
                        : tab.dotColor,
                    },
                  ]}
                />
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {/* Tab 1: Team Orchestration */}
      {activeTab === "orchestration" ? (
        <View style={styles.tabPanel}>
          {/* Compact Preset Selector & Action Bar */}
          <SettingsCard>
            <SettingsSelect<Str>
              label={t("settings.orchestration.editingPresetLabel")}
              hint={t("settings.orchestration.editingPresetHint")}
              value={activePreset?.id ?? ""}
              options={presetOptions}
              onValueChange={setSelectedPresetId}
            />

            <View style={styles.fieldBlock}>
              <View style={styles.presetBarFooter}>
                <View style={styles.actionRow}>
                  {activePreset?.id === localValues.defaultPresetId ? (
                    <View style={[styles.badgeBase, styles.successBadge]}>
                      <Icon
                        name="Check"
                        size={11}
                        color={theme.colors.statusSuccess}
                      />
                      <Text style={styles.successBadgeText}>
                        {t("settings.presets.isDefaultBadge")}
                      </Text>
                    </View>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => void handleSetDefaultPreset()}
                      style={[styles.chipBtn, styles.chipBtnPrimary]}
                    >
                      <Icon
                        name="Check"
                        size={12}
                        color={theme.colors.accentForeground}
                      />
                      <Text style={styles.chipBtnTextPrimary}>
                        {t("settings.presets.setDefaultAction")}
                      </Text>
                    </Pressable>
                  )}

                  {activePreset ? (
                    <View
                      style={[
                        styles.badgeBase,
                        activePreset.commanderNoDirectEdit
                          ? styles.accentBadge
                          : styles.mutedBadge,
                      ]}
                    >
                      <Text
                        style={
                          activePreset.commanderNoDirectEdit
                            ? styles.accentBadgeText
                            : styles.mutedBadgeText
                        }
                      >
                        {activePreset.commanderNoDirectEdit
                          ? t("settings.orchestration.noDirectEditOnTag")
                          : t("settings.orchestration.noDirectEditOffTag")}
                      </Text>
                    </View>
                  ) : null}

                  {activePreset?.commanderExtraInstructions.trim() ? (
                    <View style={[styles.badgeBase, styles.mutedBadge]}>
                      <Text style={styles.mutedBadgeText}>
                        {t("settings.orchestration.customRulesSetTag")}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <View style={styles.actionRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setPresetModalOpen(true)}
                    style={styles.chipBtn}
                  >
                    <Icon
                      name="Layers"
                      size={12}
                      color={theme.colors.foreground}
                    />
                    <Text style={styles.chipBtnText}>
                      {t("settings.orchestration.managePresetsAction")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setRulesModalOpen(true)}
                    style={styles.chipBtn}
                  >
                    <Icon
                      name="ShieldCheck"
                      size={12}
                      color={theme.colors.foreground}
                    />
                    <Text style={styles.chipBtnText}>
                      {t("settings.orchestration.commanderRulesAction")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setPreviewModalOpen(true)}
                    style={styles.chipBtn}
                  >
                    <Icon
                      name="Sparkles"
                      size={12}
                      color={theme.colors.accent}
                    />
                    <Text style={styles.chipBtnText}>
                      {t("settings.orchestration.previewPromptAction")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setProjectTeamsModalOpen(true)}
                    style={styles.chipBtn}
                  >
                    <Icon
                      name="FolderGit2"
                      size={12}
                      color={theme.colors.foreground}
                    />
                    <Text style={styles.chipBtnText}>
                      {t("settings.orchestration.projectTeamsAction")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setTeamPlannerModalOpen(true)}
                    style={styles.chipBtn}
                  >
                    <Icon
                      name="Wand2"
                      size={12}
                      color={theme.colors.accent}
                    />
                    <Text style={styles.chipBtnText}>
                      {t("settings.orchestration.aiPlannerAction")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>
          </SettingsCard>

          {/* Core Members Compact List */}
          <SettingsCard>
            <View style={styles.cardHeaderRow}>
              <Text style={styles.cardHeaderTitle}>
                {t("settings.orchestration.coreMembersTitle", {
                  count: coreMembers.length,
                })}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setEditingMember(null);
                  setMemberModalOpen(true);
                }}
                style={[styles.chipBtn, styles.chipBtnPrimary]}
              >
                <Icon
                  name="Plus"
                  size={13}
                  color={theme.colors.accentForeground}
                />
                <Text style={styles.chipBtnTextPrimary}>
                  {t("settings.members.addRoleAction")}
                </Text>
              </Pressable>
            </View>

            <View style={styles.memberList}>
              {coreMembers.length === 0 ? (
                <Text style={styles.mutedText}>
                  {t("settings.members.empty")}
                </Text>
              ) : (
                coreMembers.map((member) =>
                  renderCompactMemberRow(member, false),
                )
              )}
            </View>
          </SettingsCard>

          {/* On-demand Roles Accordion (default collapsed) */}
          <SettingsCard>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: onDemandOpen }}
              onPress={() => setOnDemandOpen((open) => !open)}
              style={styles.accordionHeaderBtn}
            >
              <View style={styles.accordionHeaderLeft}>
                <Text style={styles.cardHeaderTitle}>
                  {t("settings.orchestration.onDemandMembersTitle", {
                    count: onDemandMembers.length,
                  })}
                </Text>
              </View>
              <Icon
                name={onDemandOpen ? "ChevronDown" : "ChevronRight"}
                size={16}
                color={theme.colors.foregroundMuted}
              />
            </Pressable>

            {onDemandOpen ? (
              <View style={styles.accordionBody}>
                <View style={styles.memberList}>
                  {onDemandMembers.length === 0 ? (
                    <Text style={styles.mutedText}>
                      {t("settings.orchestration.onDemandMembersEmpty")}
                    </Text>
                  ) : (
                    onDemandMembers.map((member) =>
                      renderCompactMemberRow(member, true),
                    )
                  )}

                  <View style={styles.actionRow}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        setEditingMember(null);
                        setMemberModalOpen(true);
                      }}
                      style={styles.chipBtn}
                    >
                      <Icon
                        name="Plus"
                        size={13}
                        color={theme.colors.foreground}
                      />
                      <Text style={styles.chipBtnText}>
                        {t("settings.members.addRoleAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            ) : null}
          </SettingsCard>

          {/* Host Model Catalog & Bulk Sync Accordion (default collapsed) */}
          <SettingsCard>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: catalogSyncOpen }}
              onPress={() => setCatalogSyncOpen((open) => !open)}
              style={styles.accordionHeaderBtn}
            >
              <View style={styles.accordionHeaderLeft}>
                <View style={styles.accordionTitleRow}>
                  <Text style={styles.cardHeaderTitle}>
                    {t("settings.orchestration.catalogSyncTitle")}
                  </Text>
                  {catalogError ? (
                    <View style={[styles.badgeBase, styles.dangerBadge]}>
                      <Text style={styles.dangerBadgeText}>
                        {t("settings.orchestration.catalogSyncSummaryError")}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text numberOfLines={1} style={styles.mutedText}>
                  {catalogError
                    ? t("settings.members.catalogError", {
                        error: catalogError,
                      })
                    : catalogSummaryText}
                </Text>
              </View>
              <Icon
                name={catalogSyncOpen ? "ChevronDown" : "ChevronRight"}
                size={16}
                color={theme.colors.foregroundMuted}
              />
            </Pressable>

            {catalogSyncOpen ? (
              <View style={styles.accordionBody}>
                <SettingsAction
                  label={t("settings.members.catalogStatusLabel")}
                  hint={
                    catalogLoading
                      ? t("settings.members.catalogLoading")
                      : catalogError
                        ? t("settings.members.catalogError", {
                            error: catalogError,
                          })
                        : catalog
                          ? t("settings.members.catalogReady", {
                              count: catalog.providers.length,
                            })
                          : t("settings.members.catalogLoading")
                  }
                  actionLabel={t("settings.members.refreshCatalogAction")}
                  disabled={catalogLoading}
                  onPress={() => void loadCatalog(true)}
                />

                <View style={styles.fieldBlock}>
                  <View style={styles.actionRow}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={catalogLoading || !hasLockableMembers}
                      onPress={() => void handleLockHostDefaults()}
                      style={[
                        styles.chipBtn,
                        catalogLoading || !hasLockableMembers
                          ? styles.chipBtnDisabled
                          : null,
                      ]}
                    >
                      <Icon
                        name="Check"
                        size={13}
                        color={theme.colors.foreground}
                      />
                      <Text style={styles.chipBtnText}>
                        {t("settings.members.lockHostAction")}
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      disabled={!hasNonAutoMembers}
                      onPress={() =>
                        armOrRunConfirm("set-all-auto", handleSetAllAuto)
                      }
                      style={[
                        styles.chipBtn,
                        armedConfirm === "set-all-auto"
                          ? styles.chipBtnWarningArmed
                          : null,
                        !hasNonAutoMembers ? styles.chipBtnDisabled : null,
                      ]}
                    >
                      <Icon
                        name="Sparkles"
                        size={13}
                        color={
                          armedConfirm === "set-all-auto"
                            ? theme.colors.accentForeground
                            : theme.colors.foreground
                        }
                      />
                      <Text
                        style={
                          armedConfirm === "set-all-auto"
                            ? styles.chipBtnTextPrimary
                            : styles.chipBtnText
                        }
                      >
                        {armedConfirm === "set-all-auto"
                          ? t("settings.members.setAllAutoConfirmAction")
                          : t("settings.members.setAllAutoAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            ) : null}
          </SettingsCard>
        </View>
      ) : null}

      {/* Tab 2: Swarm Concurrency */}
      {activeTab === "swarm" ? (
        <View style={styles.tabPanel}>
          {shouldLoadSwarmRuntimeStatus &&
          canUseRuntimeStatusSubscription &&
          !swarmRuntimeStatusFallbackMode ? (
            <SwarmRuntimeStatusSubscriptionBridge
              onStatus={handleLiveSwarmRuntimeStatus}
              onFallbackToRpc={handleSwarmRuntimeStatusSubscriptionFallback}
              onUnsubscribe={handleSwarmRuntimeStatusUnsubscribe}
            />
          ) : null}
          <SwarmModeCard
            banner={swarmBanner}
            availableProviders={availableSwarmProviders}
            overrideResolution={swarmOverrideResolution}
            autoDispatchStatus={
              shouldLoadSwarmRuntimeStatus ? swarmRuntimeStatus : null
            }
            locale={locale}
            theme={theme}
            isNarrow={isNarrow}
            isCompactLayout={isCompactLayout}
            disabled={swarmSaving}
            resetRevision={swarmResetRevision}
            swarmMode={localValues.swarmMode}
            onToggle={handleToggleSwarmMode}
            onPatch={handlePatchSwarmMode}
            onExpiredFixedToggleBlocked={() => {
              toast.show(t("settings.swarm.fixedExpiryExpiredReenableToast"), {
                variant: "warning",
              });
            }}
            onMutateProviders={handleMutateSwarmProviders}
          />
        </View>
      ) : null}

      {/* Tab 3: Desktop QA */}
      {activeTab === "desktop-qa" ? (
        <View style={styles.tabPanel}>
          <DesktopQaSettingsSection
            value={resolvedDesktopQa}
            deciderPolicy={resolvedDeciderPolicy}
            theme={theme}
            layout={layout}
            status={desktopQaStatus}
            statusLoading={desktopQaStatusLoading}
            statusError={desktopQaStatusError}
            diagnosticsRefreshing={desktopQaDiagnosticsRefreshing}
            modelRechecking={desktopQaModelRechecking}
            lastRecheckState={desktopQaLastRecheckState}
            lastRecheckError={desktopQaLastRecheckError}
            onRefreshStatus={handleRefreshDesktopQaDiagnostics}
            onRecheckModels={handleRecheckDesktopQaModels}
            onPatch={(patch) =>
              commitIndependentImmediate((current) =>
                applyDesktopQaPatch(current, patch),
              )
            }
          />
        </View>
      ) : null}

      {/* Tab 3: General & Maintenance */}
      {activeTab === "general" ? (
        <View style={styles.tabPanel}>
          {/* High-frequency Maintenance */}
          <SettingsSection title={t("settings.generalTab.maintenanceTitle")}>
            <SettingsCard>
              <SettingsAction
                label={t("settings.general.reloadIdleSessionsLabel")}
                hint={t("settings.general.reloadIdleSessionsHint")}
                actionLabel={
                  reloadingIdleSessions
                    ? t("settings.general.reloadingIdleSessionsAction")
                    : t("settings.general.reloadIdleSessionsAction")
                }
                disabled={reloadingIdleSessions || settings.saving || autoSaving}
                onPress={() => void handleReloadIdleSessions()}
              />
              <SettingsAction
                label={t("settings.general.archiveStaleSubagentsLabel")}
                hint={t("settings.general.archiveStaleSubagentsHint")}
                actionLabel={
                  archivingStaleSubagents
                    ? t("settings.general.archivingStaleSubagentsAction")
                    : t("settings.general.archiveStaleSubagentsAction")
                }
                disabled={
                  archivingStaleSubagents || settings.saving || autoSaving
                }
                onPress={() => void handleArchiveStaleSubagents()}
              />
            </SettingsCard>
          </SettingsSection>

          {/* Behavior Defaults */}
          <SettingsSection title={t("settings.generalTab.behaviorTitle")}>
            <SettingsCard>
              <SettingsSwitch
                label={t("settings.general.autoApplyLabel")}
                hint={t("settings.general.autoApplyHint")}
                value={localValues.autoApplyToNewTopLevelAgents}
                onValueChange={(autoApplyToNewTopLevelAgents) =>
                  void commitIndependentImmediate((current) => ({
                    ...current,
                    autoApplyToNewTopLevelAgents,
                  }))
                }
              />
              <SettingsSwitch
                label={t("settings.general.showComposerLabel")}
                hint={t("settings.general.showComposerHint")}
                value={localValues.showComposerControl}
                onValueChange={(showComposerControl) =>
                  void commitIndependentImmediate((current) => ({
                    ...current,
                    showComposerControl,
                  }))
                }
              />
              <SettingsSwitch
                label={t("settings.general.enforceDefaultsLabel")}
                hint={t("settings.general.enforceDefaultsHint")}
                value={localValues.enforceMemberDefaultsOnCreate}
                onValueChange={(enforceMemberDefaultsOnCreate) =>
                  void commitIndependentImmediate((current) => ({
                    ...current,
                    enforceMemberDefaultsOnCreate,
                  }))
                }
              />
              <SettingsSwitch
                label={t("settings.general.autoArchiveStaleLabel")}
                hint={t("settings.general.autoArchiveStaleHint")}
                value={localValues.autoArchiveStaleSubagents}
                onValueChange={(autoArchiveStaleSubagents) =>
                  void commitIndependentImmediate((current) => ({
                    ...current,
                    autoArchiveStaleSubagents,
                  }))
                }
              />
              <SettingsSwitch
                label={t("settings.general.allowCommanderSessionRenameLabel")}
                hint={t("settings.general.allowCommanderSessionRenameHint")}
                value={localValues.allowCommanderSessionRename}
                onValueChange={(allowCommanderSessionRename) =>
                  void commitIndependentImmediate((current) => ({
                    ...current,
                    allowCommanderSessionRename,
                  }))
                }
              />
            </SettingsCard>
          </SettingsSection>

          {/* Excluded Directories Accordion (default collapsed) */}
          <SettingsCard>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: excludedDirsOpen }}
              onPress={() => setExcludedDirsOpen((open) => !open)}
              style={styles.accordionHeaderBtn}
            >
              <View style={styles.accordionHeaderLeft}>
                <Text style={styles.cardHeaderTitle}>
                  {t("settings.generalTab.excludedDirsAccordionTitle", {
                    count: localValues.excludedDirectories.length,
                  })}
                </Text>
                <Text numberOfLines={1} style={styles.mutedText}>
                  {t("settings.excludedDirs.listHint")}
                </Text>
              </View>
              <Icon
                name={excludedDirsOpen ? "ChevronDown" : "ChevronRight"}
                size={16}
                color={theme.colors.foregroundMuted}
              />
            </Pressable>

            {excludedDirsOpen ? (
              <View style={styles.accordionBody}>
                <View style={[styles.fieldBlock, styles.fieldBlockFirst]}>
                  {localValues.excludedDirectories.length === 0 ? (
                    <Text style={styles.mutedText}>
                      {t("settings.excludedDirs.empty")}
                    </Text>
                  ) : (
                    <View style={styles.dirList}>
                      {localValues.excludedDirectories.map((dir) => (
                        <View key={dir} style={styles.dirRow}>
                          <View style={styles.dirLeft}>
                            <Icon
                              name="FolderX"
                              size={15}
                              color={theme.colors.foregroundMuted}
                            />
                            <Text style={styles.dirText}>{dir}</Text>
                          </View>
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => void handleRemoveExcludedDir(dir)}
                            style={[styles.chipBtn, styles.chipBtnCompact]}
                          >
                            <Icon
                              name="Trash2"
                              size={12}
                              color={theme.colors.statusDanger}
                            />
                            <Text style={styles.chipBtnTextDanger}>
                              {t("settings.excludedDirs.removeAction")}
                            </Text>
                          </Pressable>
                        </View>
                      ))}
                    </View>
                  )}
                </View>

                <View style={styles.fieldBlock}>
                  <View style={styles.fieldHeader}>
                    <Text style={styles.fieldLabel}>
                      {t("settings.excludedDirs.inputLabel")}
                    </Text>
                    <Text style={styles.fieldHint}>
                      {t("settings.excludedDirs.inputHint")}
                    </Text>
                  </View>
                  <View style={styles.inlineInputRow}>
                    <TextInput
                      value={newDirInput}
                      placeholder={t("settings.excludedDirs.inputPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[styles.textInput, styles.flexInput]}
                      onChangeText={setNewDirInput}
                      onSubmitEditing={() =>
                        void handleAddExcludedDir(newDirInput)
                      }
                    />
                    <Pressable
                      accessibilityRole="button"
                      disabled={!newDirInput.trim()}
                      onPress={() => void handleAddExcludedDir(newDirInput)}
                      style={[
                        styles.chipBtn,
                        styles.chipBtnPrimary,
                        !newDirInput.trim() ? styles.chipBtnDisabled : null,
                      ]}
                    >
                      <Icon
                        name="Plus"
                        size={14}
                        color={theme.colors.accentForeground}
                      />
                      <Text style={styles.chipBtnTextPrimary}>
                        {t("settings.excludedDirs.addAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>

                <SettingsAction
                  label={t("settings.excludedDirs.quickDownloadsLabel")}
                  hint={
                    catalog?.homeDir
                      ? t("settings.excludedDirs.quickDownloadsHint", {
                          resolved: `${catalog.homeDir}/Downloads`,
                        })
                      : t("settings.excludedDirs.quickDownloadsHintSimple")
                  }
                  actionLabel={
                    downloadsExcluded
                      ? t("settings.excludedDirs.quickDownloadsDone")
                      : t("settings.excludedDirs.quickDownloadsAction")
                  }
                  disabled={downloadsExcluded}
                  onPress={() => void handleAddExcludedDir("~/Downloads")}
                />
              </View>
            ) : null}
          </SettingsCard>

          {/* Danger Zone */}
          <SettingsSection title={t("settings.generalTab.dangerZoneTitle")}>
            <SettingsCard>
              <SettingsAction
                label={t("settings.resetLabel")}
                hint={t("settings.resetHint")}
                actionLabel={
                  armedConfirm === "reset-defaults"
                    ? t("settings.resetConfirmAction")
                    : t("settings.resetAction")
                }
                disabled={settings.saving || autoSaving}
                onPress={() =>
                  armOrRunConfirm("reset-defaults", handleResetDefaults)
                }
              />
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : null}

      {/* Modal: Preset Management */}
      <Modal
        title={t("settings.orchestration.managePresetsTitle")}
        icon={
          <Icon name="Layers" size={18} color={theme.colors.foreground} />
        }
        open={presetModalOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) flushTextOnBlur();
          setPresetModalOpen(nextOpen);
        }}
      >
        <Modal.Content>
          <View style={styles.modalBody}>
            <SettingsCard>
              <View style={[styles.fieldBlock, styles.fieldBlockFirst]}>
                <View style={styles.actionRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void handleCreatePreset()}
                    style={[styles.chipBtn, styles.chipBtnPrimary]}
                  >
                    <Icon
                      name="Plus"
                      size={13}
                      color={theme.colors.accentForeground}
                    />
                    <Text style={styles.chipBtnTextPrimary}>
                      {t("settings.presets.newAction")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void handleDuplicatePreset()}
                    style={styles.chipBtn}
                  >
                    <Icon
                      name="Copy"
                      size={13}
                      color={theme.colors.foreground}
                    />
                    <Text style={styles.chipBtnText}>
                      {t("settings.presets.duplicateAction")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    disabled={localValues.presets.length <= 1}
                    onPress={() => {
                      if (localValuesRef.current.presets.length <= 1) {
                        toast.show(t("settings.presets.cannotDeleteLastToast"), {
                          variant: "warning",
                        });
                        return;
                      }
                      armOrRunConfirm("delete-preset", handleDeletePreset);
                    }}
                    style={[
                      styles.chipBtn,
                      armedConfirm === "delete-preset"
                        ? styles.chipBtnDangerArmed
                        : styles.chipBtnDanger,
                      localValues.presets.length <= 1
                        ? styles.chipBtnDisabled
                        : null,
                    ]}
                  >
                    <Icon
                      name="Trash2"
                      size={13}
                      color={
                        armedConfirm === "delete-preset"
                          ? theme.colors.accentForeground
                          : theme.colors.statusDanger
                      }
                    />
                    <Text
                      style={
                        armedConfirm === "delete-preset"
                          ? styles.chipBtnTextPrimary
                          : styles.chipBtnTextDanger
                      }
                    >
                      {armedConfirm === "delete-preset"
                        ? t("settings.presets.deleteConfirmAction")
                        : t("settings.presets.deleteAction")}
                    </Text>
                  </Pressable>
                </View>
              </View>

              {activePreset ? (
                <>
                  <View style={styles.fieldBlock}>
                    <Text style={styles.fieldLabel}>
                      {t("settings.presets.nameLabel")}
                    </Text>
                    <TextInput
                      value={activePreset.name}
                      placeholder={t("settings.presets.namePlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[styles.textInput, styles.fullWidthInput]}
                      onChangeText={(name) =>
                        updatePresetTextField(activePreset.id, "name", name)
                      }
                      onBlur={flushTextOnBlur}
                    />
                    {activePresetNameEmpty ? (
                      <Text accessibilityRole="alert" style={styles.errorText}>
                        {t("settings.presets.nameEmptyError")}
                      </Text>
                    ) : null}
                  </View>

                  <View style={styles.fieldBlock}>
                    <Text style={styles.fieldLabel}>
                      {t("settings.presets.descriptionLabel")}
                    </Text>
                    <TextInput
                      value={activePreset.description}
                      placeholder={t("settings.presets.descriptionPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      multiline={true}
                      numberOfLines={3}
                      style={[styles.textInput, styles.descriptionInput]}
                      onChangeText={(description) =>
                        updatePresetTextField(
                          activePreset.id,
                          "description",
                          description,
                        )
                      }
                      onBlur={flushTextOnBlur}
                    />
                  </View>
                </>
              ) : null}
            </SettingsCard>

            <View style={styles.modalFooter}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  flushTextOnBlur();
                  setPresetModalOpen(false);
                }}
                style={[styles.chipBtn, styles.chipBtnPrimary]}
              >
                <Text style={styles.chipBtnTextPrimary}>
                  {t("settings.orchestration.closeModalAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Modal: Commander Rules */}
      <Modal
        title={t("settings.orchestration.commanderRulesTitle")}
        icon={
          <Icon name="ShieldCheck" size={18} color={theme.colors.foreground} />
        }
        open={rulesModalOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) flushTextOnBlur();
          setRulesModalOpen(nextOpen);
        }}
      >
        <Modal.Content>
          <View style={styles.modalBody}>
            {activePreset ? (
              <SettingsCard>
                <SettingsSwitch
                  label={t("settings.presets.noDirectEditLabel")}
                  hint={t("settings.presets.noDirectEditHint")}
                  value={activePreset.commanderNoDirectEdit}
                  onValueChange={(commanderNoDirectEdit) =>
                    void commitImmediate((current) => ({
                      ...current,
                      presets: updatePreset(current.presets, activePreset.id, {
                        commanderNoDirectEdit,
                      }),
                    }))
                  }
                />

                <View style={styles.fieldBlock}>
                  <View style={styles.fieldHeader}>
                    <View style={styles.fieldHeaderInline}>
                      <Text style={styles.fieldLabel}>
                        {t("settings.presets.extraInstructionsLabel")}
                      </Text>
                      <Text style={styles.mutedText}>
                        {t("settings.orchestration.extraInstructionsCharCount", {
                          count: activePreset.commanderExtraInstructions.length,
                        })}
                      </Text>
                    </View>
                    <Text style={styles.fieldHint}>
                      {t("settings.presets.extraInstructionsHint")}
                    </Text>
                  </View>
                  <TextInput
                    value={activePreset.commanderExtraInstructions}
                    placeholder={t(
                      "settings.presets.extraInstructionsPlaceholder",
                    )}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    multiline={true}
                    maxLength={4000}
                    numberOfLines={6}
                    style={[styles.textInput, styles.extraInstructionsInput]}
                    onChangeText={(commanderExtraInstructions) =>
                      updatePresetTextField(
                        activePreset.id,
                        "commanderExtraInstructions",
                        commanderExtraInstructions,
                      )
                    }
                    onBlur={flushTextOnBlur}
                  />
                </View>
              </SettingsCard>
            ) : null}

            <View style={styles.modalFooter}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  flushTextOnBlur();
                  setRulesModalOpen(false);
                }}
                style={[styles.chipBtn, styles.chipBtnPrimary]}
              >
                <Text style={styles.chipBtnTextPrimary}>
                  {t("settings.orchestration.closeModalAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Modal: Live Commander Prompt Preview */}
      <Modal
        title={t("settings.orchestration.previewPromptTitle")}
        icon={<Icon name="Sparkles" size={18} color={theme.colors.accent} />}
        open={previewModalOpen}
        onOpenChange={setPreviewModalOpen}
      >
        <Modal.Content>
          <View style={styles.modalBody}>
            <View style={styles.previewSelectorBlock}>
              <Text style={styles.mutedText}>
                {t("settings.preview.targetLabel")}
              </Text>
              <View style={styles.previewSelectorRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: effectivePreviewRoleId === null }}
                  onPress={() => setPreviewRoleId(null)}
                  style={[
                    styles.chipBtn,
                    styles.chipBtnCompact,
                    effectivePreviewRoleId === null
                      ? styles.chipBtnPrimary
                      : null,
                  ]}
                >
                  <Text
                    style={
                      effectivePreviewRoleId === null
                        ? styles.chipBtnTextPrimary
                        : styles.chipBtnText
                    }
                  >
                    {t("settings.preview.targetCommander")}
                  </Text>
                </Pressable>
                {(activePreset?.members ?? EMPTY_MEMBERS).map((member) => {
                  const selected = effectivePreviewRoleId === member.roleId;
                  return (
                    <Pressable
                      key={`preview-role-${member.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setPreviewRoleId(member.roleId)}
                      style={[
                        styles.chipBtn,
                        styles.chipBtnCompact,
                        selected ? styles.chipBtnPrimary : null,
                      ]}
                    >
                      <Text
                        style={
                          selected
                            ? styles.chipBtnTextPrimary
                            : styles.chipBtnText
                        }
                      >
                        {member.roleId}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {effectivePreviewRoleId !== null && resolvedSwarmState.active ? (
                <View style={styles.previewSelectorBlock}>
                  <Text style={styles.mutedText}>
                    {t("settings.swarm.previewRoleKindLabel")}
                  </Text>
                  <View style={styles.previewSelectorRow}>
                    {(
                      resolvedSwarmState.maxDepth === 2
                        ? (["worker", "lead", "helper"] as const)
                        : (["worker"] as const)
                    ).map((kind) => {
                      const selected = effectivePreviewSwarmRoleKind === kind;
                      const label =
                        kind === "lead"
                          ? t("settings.swarm.previewRoleKindLead")
                          : kind === "helper"
                            ? t("settings.swarm.previewRoleKindHelper")
                            : t("settings.swarm.previewRoleKindWorker");
                      return (
                        <Pressable
                          key={`preview-swarm-kind-${kind}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => setPreviewSwarmRoleKind(kind)}
                          style={[
                            styles.chipBtn,
                            styles.chipBtnCompact,
                            selected ? styles.chipBtnSwarm : null,
                          ]}
                        >
                          <Text
                            style={
                              selected
                                ? styles.chipBtnTextSwarm
                                : styles.chipBtnText
                            }
                          >
                            {label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}
            </View>

            <View style={styles.previewToolbar}>
              <Text style={styles.mutedText}>
                {previewLoading
                  ? t("settings.preview.loadingHint")
                  : !isPreviewRpcResultFresh({
                        rpcPreview: previewResult,
                        currentStateKey: swarmPreviewStateKey,
                        currentCatalogContextKey: catalogPreviewContextKey,
                        currentCatalogFresh: catalogFresh,
                        currentCatalogVersion: catalogVersion,
                      })
                    ? t("settings.preview.fallbackHint")
                    : activePreset?.name ?? ""}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleCopyPreview()}
                style={styles.chipBtn}
              >
                <Icon name="Copy" size={13} color={theme.colors.foreground} />
                <Text style={styles.chipBtnText}>
                  {t("settings.preview.copyAction")}
                </Text>
              </Pressable>
            </View>
            <View style={styles.previewMarkdownBox}>
              <Markdown>{displayedPreview}</Markdown>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Modal: Project Shared Teams (.agents/teams) */}
      <Modal
        title={t("settings.projectTeams.modalTitle")}
        icon={<Icon name="FolderGit2" size={18} color={theme.colors.accent} />}
        open={projectTeamsModalOpen}
        onOpenChange={setProjectTeamsModalOpen}
      >
        <Modal.Content>
          <View style={styles.modalBody}>
            <ProjectTeamsSection
              settings={localValues}
              activePreset={activePreset}
              providers={catalog?.providers ?? EMPTY_PROVIDERS}
              cachedAvailableModelsByWorkspace={
                projectAvailableModelsByWorkspace
              }
              onUpdateWorkspaceAvailableModels={
                handleUpdateWorkspaceAvailableModels
              }
              theme={theme}
              onSavePreset={handleSaveImportedOrPlannedPreset}
              onApplyScope={handleApplySavedPresetScope}
              onEditSavedPreset={handleEditSavedPreset}
            />
          </View>
        </Modal.Content>
      </Modal>

      {/* Modal: AI Team Planner */}
      <Modal
        title={t("settings.teamPlanner.modalTitle")}
        icon={<Icon name="Wand2" size={18} color={theme.colors.accent} />}
        open={teamPlannerModalOpen}
        onOpenChange={setTeamPlannerModalOpen}
      >
        <Modal.Content>
          <View style={styles.modalBody}>
            <TeamPlanner
              open={teamPlannerModalOpen}
              settings={localValues}
              catalog={catalog}
              catalogLoading={catalogLoading}
              theme={theme}
              onRefreshCatalog={() => loadCatalog(true)}
              onSavePreset={handleSaveImportedOrPlannedPreset}
              onApplyScope={handleApplySavedPresetScope}
              onEditSavedPreset={handleEditSavedPreset}
              onClose={() => setTeamPlannerModalOpen(false)}
            />
          </View>
        </Modal.Content>
      </Modal>

      {/* Modal: Member Editor */}
      <MemberEditorModal
        open={memberModalOpen}
        initialMember={editingMember}
        existingMembers={activePreset?.members ?? EMPTY_MEMBERS}
        providers={catalog?.providers ?? EMPTY_PROVIDERS}
        theme={theme}
        layout={layout}
        onClose={() => {
          setMemberModalOpen(false);
          setEditingMember(null);
        }}
        onSave={handleSaveMember}
      />
    </View>
  );
}

export function TeamSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(teamSettings);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 13,
        },
      }),
    [theme],
  );

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("settings.title")}>
        <SettingsCard>
          <SettingsRow label={t("settings.loading")} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("settings.title")}>
        <SettingsCard>
          <SettingsRow label={t("settings.loadError")}>
            <Text style={styles.errorText}>{settings.error}</Text>
          </SettingsRow>
          <SettingsAction
            label={t("settings.reloadLabel")}
            actionLabel={t("settings.reloadAction")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
          {settings.status === "invalid" ? (
            <SettingsAction
              label={t("settings.resetLabel")}
              actionLabel={t("settings.resetAction")}
              disabled={settings.saving}
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <ReadyTeamSettingsContent
      settings={settings}
      theme={theme}
      layout={layout}
    />
  );
}

export function TeamMainScreen({
  theme,
  layout,
  host,
  navigation,
}: PluginScreenProps) {
  const styles = useMemo(
    () =>
      StyleSheet.create({
        screen: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: layout.compact ? 16 : 24,
        },
        inner: {
          maxWidth: 860,
          width: "100%",
          alignSelf: "center",
        },
      }),
    [theme, layout.compact],
  );

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.inner}>
        <TeamSettingsScreen
          theme={theme}
          layout={layout}
          host={host}
          navigation={navigation}
        />
      </View>
    </ScrollView>
  );
}
