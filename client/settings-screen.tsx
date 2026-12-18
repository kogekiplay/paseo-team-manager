import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginScreenProps,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  Markdown,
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
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  resolvePresetMembers,
  type ResolvedTeamMember,
} from "../shared/catalog-defaults.ts";
import {
  archiveStaleSubagentsRpc,
  getDesktopQaStatusRpc,
  getProviderCatalogRpc,
  previewCommanderPromptRpc,
  reloadIdleSessionsRpc,
  type ArchiveStaleSubagentsOutput,
  type DesktopQaStatusOutput,
  type ProviderCatalogEntry,
  type ProviderCatalogOutput,
  type ReloadIdleSessionsOutput,
} from "../shared/contracts.ts";
import {
  applyDesktopQaPatch,
  resolveDesktopQaSettings,
} from "../shared/desktop-qa-settings.ts";
import { buildCommanderPrompt } from "../shared/prompt-builder.ts";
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
import { DesktopQaSettingsSection } from "./desktop-qa-settings.tsx";
import { MemberEditorModal } from "./member-editor-modal.tsx";
import { messages } from "./messages.ts";
import {
  getParallelBadgePalette,
  getPoolBadgePalette,
  ModelPoolPillsList,
} from "./model-spec-pills.tsx";
import { syncSettingsSnapshot } from "./settings-store.ts";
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
type SaveResolver = (ok: Bool) => VoidResult;
type AsyncBool = Promise<Bool>;
type AsyncVoid = Promise<VoidResult>;
type SettingsUpdater = (latest: TeamSettingsValues) => TeamSettingsValues;
type ConfirmActionKind = "reset-defaults" | "delete-preset" | "set-all-auto";

interface QueuedSave {
  readonly updaters: SettingsUpdater[];
  readonly resolvers: SaveResolver[];
}

const EMPTY_PROVIDERS: readonly ProviderCatalogEntry[] = [];
const EMPTY_MEMBERS: readonly TeamMember[] = [];
const TEXT_AUTOSAVE_DEBOUNCE_MS = 500;
const PREVIEW_RPC_DEBOUNCE_MS = 300;
const CONFIRM_ACTION_TIMEOUT_MS = 3000;
const REVISION_WAIT_FALLBACK_MS = 250;

function cloneSettingsValues(values: TeamSettingsValues): TeamSettingsValues {
  const resolved = resolveDesktopQaSettings(values);
  const { desktopQAOptions, ...rest } = values;
  return {
    ...rest,
    autoArchiveStaleSubagents: values.autoArchiveStaleSubagents,
    desktopQA: { ...values.desktopQA },
    ...(desktopQAOptions !== undefined
      ? { desktopQAOptions: { ...desktopQAOptions } }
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

  const fetchProviderCatalog = useRpc(getProviderCatalogRpc);
  const fetchDesktopQaStatus = useRpc(getDesktopQaStatusRpc);
  const fetchPromptPreview = useRpc(previewCommanderPromptRpc);
  const reloadIdleSessions = useRpc(reloadIdleSessionsRpc);
  const archiveStaleSubagents = useRpc(archiveStaleSubagentsRpc);

  useEffect(() => {
    syncSettingsSnapshot(settings.values, settings.revision);
  }, [settings.values, settings.revision]);

  const [localValues, setLocalValues] = useState<TeamSettingsValues>(() =>
    cloneSettingsValues(settings.values),
  );
  const localValuesRef = useRef<TeamSettingsValues>(localValues);
  const settingsRef = useRef<ReadySettings>(settings);
  settingsRef.current = settings;

  const [selectedPresetId, setSelectedPresetId] = useState<Str>(
    () => settings.values.defaultPresetId || settings.values.presets[0]?.id || "",
  );
  const [newDirInput, setNewDirInput] = useState<Str>("");

  const [catalog, setCatalog] = useState<NullableCatalog>(null);
  const [catalogLoading, setCatalogLoading] = useState<Bool>(false);
  const [catalogError, setCatalogError] = useState<NullableStr>(null);
  const catalogHomeDirRef = useRef<Str | undefined>(undefined);
  catalogHomeDirRef.current = catalog?.homeDir;

  const [memberModalOpen, setMemberModalOpen] = useState<Bool>(false);
  const [editingMember, setEditingMember] = useState<NullableMember>(null);

  const [previewExpanded, setPreviewExpanded] = useState<Bool>(false);
  const [previewText, setPreviewText] = useState<NullableStr>(null);
  const [previewLoading, setPreviewLoading] = useState<Bool>(false);
  const previewReqRef = useRef(0);

  const [desktopQaStatus, setDesktopQaStatus] =
    useState<DesktopQaStatusOutput | null>(null);
  const [desktopQaStatusLoading, setDesktopQaStatusLoading] =
    useState<Bool>(false);
  const [desktopQaStatusError, setDesktopQaStatusError] =
    useState<NullableStr>(null);
  const desktopQaStatusReqRef = useRef(0);

  const [autoSaving, setAutoSaving] = useState<Bool>(false);
  const [localSaveError, setLocalSaveError] = useState<NullableStr>(null);
  const [reloadingIdleSessions, setReloadingIdleSessions] = useState<Bool>(false);
  const reloadingIdleSessionsRef = useRef<Bool>(false);
  const [archivingStaleSubagents, setArchivingStaleSubagents] =
    useState<Bool>(false);
  const archivingStaleSubagentsRef = useRef<Bool>(false);
  const [armedConfirm, setArmedConfirm] = useState<ConfirmActionKind | null>(
    null,
  );

  const inFlightRef = useRef<Bool>(false);
  const awaitingRevisionFromRef = useRef<NullableStr>(null);
  const pendingSaveRef = useRef<QueuedSave | null>(null);
  const dirtyTextEditsRef = useRef<Map<Str, PresetTextFieldPatch>>(new Map());
  const debounceTimerRef = useRef<TimerHandle>(null);
  const confirmTimerRef = useRef<TimerHandle>(null);
  const revisionFallbackTimerRef = useRef<TimerHandle>(null);
  const lastSyncedRevisionRef = useRef<Str>(settings.revision);
  const mountedRef = useRef<Bool>(true);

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

  const clearRevisionFallbackTimer = useCallback(() => {
    if (revisionFallbackTimerRef.current !== null) {
      clearTimeout(revisionFallbackTimerRef.current);
      revisionFallbackTimerRef.current = null;
    }
  }, []);

  const peekPendingSave = useCallback(
    (): QueuedSave | null => pendingSaveRef.current,
    [],
  );

  const buildOverlayValues = useCallback(
    (serverValues: TeamSettingsValues): TeamSettingsValues => {
      let merged = cloneSettingsValues(serverValues);
      const queued = pendingSaveRef.current;
      if (queued) {
        for (const updater of queued.updaters) {
          merged = updater(merged);
        }
      }
      if (dirtyTextEditsRef.current.size > 0) {
        merged = applyPresetTextFieldPatches(merged, [
          ...dirtyTextEditsRef.current.values(),
        ]);
      }
      return merged;
    },
    [],
  );

  const flushQueue = useCallback(async () => {
    if (inFlightRef.current || awaitingRevisionFromRef.current !== null) {
      return;
    }
    const nextQueued = pendingSaveRef.current;
    if (!nextQueued) {
      if (mountedRef.current) setAutoSaving(false);
      return;
    }
    pendingSaveRef.current = null;

    let candidate = cloneSettingsValues(settingsRef.current.values);
    for (const updater of nextQueued.updaters) {
      candidate = updater(candidate);
    }

    const prepared = prepareSettingsForSave(
      candidate,
      catalogHomeDirRef.current,
    );
    if (!prepared) {
      for (const resolve of nextQueued.resolvers) resolve(false);
      if (mountedRef.current) setAutoSaving(false);
      return;
    }

    inFlightRef.current = true;
    if (mountedRef.current) {
      setAutoSaving(true);
      setLocalSaveError(null);
    }

    const revBefore = settingsRef.current.revision;
    const ok = await settingsRef.current.save(prepared, revBefore);
    inFlightRef.current = false;

    if (ok) {
      for (const resolve of nextQueued.resolvers) resolve(true);
      if (peekPendingSave() !== null) {
        if (settingsRef.current.revision !== revBefore) {
          void flushQueue();
        } else {
          awaitingRevisionFromRef.current = revBefore;
          clearRevisionFallbackTimer();
          revisionFallbackTimerRef.current = setTimeout(() => {
            revisionFallbackTimerRef.current = null;
            if (awaitingRevisionFromRef.current === revBefore) {
              awaitingRevisionFromRef.current = null;
              void flushQueue();
            }
          }, REVISION_WAIT_FALLBACK_MS);
        }
      } else if (mountedRef.current) {
        setAutoSaving(false);
      }
      return;
    }

    const errMsg = settingsRef.current.saveError ?? t("settings.loadError");
    if (mountedRef.current) {
      setLocalSaveError(errMsg);
      toast.error(t("settings.saveFailedToast", { error: errMsg }));
      setAutoSaving(false);
    }
    for (const resolve of nextQueued.resolvers) resolve(false);
    const dropped = peekPendingSave();
    if (dropped !== null) {
      pendingSaveRef.current = null;
      for (const resolve of dropped.resolvers) resolve(false);
    }
    void settingsRef.current.reload();
  }, [clearRevisionFallbackTimer, peekPendingSave, toast, t]);

  const enqueueSave = useCallback(
    (updater: SettingsUpdater): AsyncBool =>
      new Promise<Bool>((resolve) => {
        const existing = pendingSaveRef.current;
        pendingSaveRef.current = {
          updaters: existing ? [...existing.updaters, updater] : [updater],
          resolvers: existing ? [...existing.resolvers, resolve] : [resolve],
        };
        if (mountedRef.current) setAutoSaving(true);
        void flushQueue();
      }),
    [flushQueue],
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearConfirmTimer();
      clearRevisionFallbackTimer();
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
        flushDirtyTextEdits();
      }
    };
  }, [clearConfirmTimer, clearRevisionFallbackTimer, flushDirtyTextEdits]);

  useEffect(() => {
    clearArmedConfirm();
  }, [selectedPresetId, clearArmedConfirm]);

  useEffect(() => {
    if (settings.revision === lastSyncedRevisionRef.current) return;
    lastSyncedRevisionRef.current = settings.revision;

    if (awaitingRevisionFromRef.current !== null) {
      awaitingRevisionFromRef.current = null;
      clearRevisionFallbackTimer();
      if (pendingSaveRef.current !== null) {
        void flushQueue();
      }
    }

    if (!inFlightRef.current) {
      const synced = buildOverlayValues(settings.values);
      localValuesRef.current = synced;
      setLocalValues(synced);
      setSelectedPresetId((current) =>
        synced.presets.some((item) => item.id === current)
          ? current
          : synced.defaultPresetId || synced.presets[0]?.id || "",
      );
    }
  }, [
    settings.revision,
    settings.values,
    buildOverlayValues,
    clearRevisionFallbackTimer,
    flushQueue,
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

  const commitImmediate = useCallback(
    async (
      updater: SettingsUpdater,
    ): AsyncBool => {
      clearDebounceTimer();
      const next = updater(localValuesRef.current);
      localValuesRef.current = next;
      setLocalValues(next);
      if (next.presets.some((item) => item.name.trim() === "")) {
        toast.error(t("settings.presets.nameEmptyError"));
        return false;
      }
      const pendingPatches = [...dirtyTextEditsRef.current.values()];
      dirtyTextEditsRef.current.clear();
      const combinedUpdater: SettingsUpdater =
        pendingPatches.length > 0
          ? (latest) =>
              updater(applyPresetTextFieldPatches(latest, pendingPatches))
          : updater;
      return enqueueSave(combinedUpdater);
    },
    [clearDebounceTimer, enqueueSave, toast, t],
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

  const loadCatalog = useCallback(
    async (refresh = false) => {
      setCatalogLoading(true);
      setCatalogError(null);
      try {
        const result = await fetchProviderCatalog({ refresh });
        setCatalog(result);
      } catch (error) {
        setCatalogError(error instanceof Error ? error.message : String(error));
      } finally {
        setCatalogLoading(false);
      }
    },
    [fetchProviderCatalog],
  );

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog]);

  const resolvedPresetResult = useMemo(
    () =>
      activePreset
        ? resolvePresetMembers(activePreset, catalog?.providers ?? EMPTY_PROVIDERS)
        : null,
    [activePreset, catalog?.providers],
  );

  const resolvedByMemberId = useMemo(() => {
    const map = new Map<Str, ResolvedTeamMember>();
    if (resolvedPresetResult) {
      for (const item of resolvedPresetResult.resolved) {
        map.set(item.configured.id, item);
      }
    }
    return map;
  }, [resolvedPresetResult]);

  const hasLockableMembers = useMemo(
    () =>
      Boolean(
        resolvedPresetResult?.resolved.some(
          (item) =>
            item.status === "auto-matched" || item.status === "fallback-host",
        ),
      ),
    [resolvedPresetResult],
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

  const loadDesktopQaStatus = useCallback(async () => {
    if (!resolvedDesktopQa.enabled) {
      desktopQaStatusReqRef.current += 1;
      setDesktopQaStatus(null);
      setDesktopQaStatusLoading(false);
      setDesktopQaStatusError(null);
      return;
    }
    const reqId = desktopQaStatusReqRef.current + 1;
    desktopQaStatusReqRef.current = reqId;
    setDesktopQaStatusLoading(true);
    setDesktopQaStatusError(null);
    try {
      const result = await fetchDesktopQaStatus({});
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

  useEffect(() => {
    if (!resolvedDesktopQa.enabled) {
      desktopQaStatusReqRef.current += 1;
      setDesktopQaStatus(null);
      setDesktopQaStatusLoading(false);
      setDesktopQaStatusError(null);
      return;
    }
    void loadDesktopQaStatus();
    return () => {
      desktopQaStatusReqRef.current += 1;
    };
  }, [resolvedDesktopQa.enabled, loadDesktopQaStatus]);

  const localFallbackPreview = useMemo(
    () =>
      previewExpanded && activePreset
        ? buildCommanderPrompt({
            preset: activePreset,
            resolvedMembers: resolvedPresetResult?.resolved,
            desktopQA: resolvedDesktopQa,
          })
        : "",
    [previewExpanded, activePreset, resolvedPresetResult, resolvedDesktopQa],
  );

  useEffect(() => {
    if (!previewExpanded || !activePreset) {
      previewReqRef.current += 1;
      setPreviewLoading(false);
      return;
    }
    const reqId = previewReqRef.current + 1;
    previewReqRef.current = reqId;
    setPreviewLoading(true);

    const timer = setTimeout(() => {
      void fetchPromptPreview({
        preset: activePreset,
        desktopQA: resolvedDesktopQa,
      })
        .then((result) => {
          if (previewReqRef.current !== reqId) return;
          setPreviewText(result.commanderPrompt);
        })
        .catch(() => {
          if (previewReqRef.current !== reqId) return;
          setPreviewText(null);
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
  }, [previewExpanded, activePreset, resolvedDesktopQa, fetchPromptPreview]);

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
    clearRevisionFallbackTimer();
    clearArmedConfirm();
    dirtyTextEditsRef.current.clear();
    awaitingRevisionFromRef.current = null;
    if (pendingSaveRef.current) {
      const dropped = pendingSaveRef.current;
      pendingSaveRef.current = null;
      for (const resolve of dropped.resolvers) resolve(false);
    }
    setLocalSaveError(null);
    const ok = await settings.reset();
    if (ok) {
      toast.show(t("settings.resetSuccessToast"), { variant: "success" });
    } else if (settings.saveError) {
      toast.error(t("settings.saveFailedToast", { error: settings.saveError }));
    }
  }, [
    clearDebounceTimer,
    clearRevisionFallbackTimer,
    clearArmedConfirm,
    settings,
    toast,
    t,
  ]);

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
      const ok = await commitImmediate((current) => ({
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
    [commitImmediate, newDirInput, toast, t],
  );

  const handleRemoveExcludedDir = useCallback(
    async (dir: Str) => {
      await commitImmediate((current) => ({
        ...current,
        excludedDirectories: removeExcludedDirectory(
          current.excludedDirectories,
          dir,
          catalogHomeDirRef.current,
        ),
      }));
    },
    [commitImmediate],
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

  const handleCopyPreview = useCallback(async () => {
    const content = previewText ?? localFallbackPreview;
    if (!content) return;
    try {
      await copyText(content);
      toast.show(t("settings.preview.copiedToast"), { variant: "success" });
    } catch {
      toast.error(t("settings.preview.copyFailedToast"));
    }
  }, [previewText, localFallbackPreview, toast, t]);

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

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          gap: layout.compact ? 16 : 20,
        },
        fieldBlock: {
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: 12,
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
          paddingVertical: layout.compact ? 8 : 9,
        },
        fullWidthInput: {
          width: "100%",
        },
        descriptionInput: {
          width: "100%",
          minHeight: 76,
          textAlignVertical: "top",
        },
        extraInstructionsInput: {
          width: "100%",
          minHeight: 112,
          textAlignVertical: "top",
        },
        inlineInputRow: {
          flexDirection: layout.compact ? "column" : "row",
          gap: 8,
          alignItems: layout.compact ? "stretch" : "center",
          width: "100%",
        },
        flexInput: {
          flex: 1,
        },
        actionRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          paddingTop: 2,
        },
        chipBtn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: 7,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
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
          fontSize: 12.5,
          fontWeight: "500",
        },
        chipBtnTextPrimary: {
          color: theme.colors.accentForeground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        chipBtnTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
          fontWeight: "500",
        },
        dirList: {
          gap: 8,
          paddingTop: 4,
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
          paddingVertical: 8,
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
          fontSize: 12.5,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
        },
        warningText: {
          color: theme.colors.statusWarning,
          fontSize: 12.5,
          fontWeight: "500",
        },
        successBadge: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusSuccess,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 4,
          alignSelf: "center",
          alignItems: "center",
          justifyContent: "center",
        },
        successBadgeText: {
          color: theme.colors.statusSuccess,
          fontSize: 11.5,
          fontWeight: "600",
        },
        accentBadge: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.accent,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 4,
          alignSelf: "center",
          alignItems: "center",
          justifyContent: "center",
        },
        accentBadgeText: {
          color: theme.colors.accent,
          fontSize: 11.5,
          fontWeight: "600",
        },
        poolBadge: {
          backgroundColor: poolBadgePalette.bg,
          borderColor: poolBadgePalette.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 4,
          alignSelf: "center",
          alignItems: "center",
          justifyContent: "center",
        },
        poolBadgeText: {
          color: poolBadgePalette.text,
          fontSize: 11.5,
          fontWeight: "600",
        },
        parallelBadge: {
          backgroundColor: parallelBadgePalette.bg,
          borderColor: parallelBadgePalette.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 4,
          alignSelf: "center",
          alignItems: "center",
          justifyContent: "center",
        },
        parallelBadgeText: {
          color: parallelBadgePalette.text,
          fontSize: 11.5,
          fontWeight: "600",
        },
        mutedBadge: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 4,
          alignSelf: "center",
          alignItems: "center",
          justifyContent: "center",
        },
        mutedBadgeText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
        },
        memberList: {
          gap: 10,
          paddingHorizontal: layout.compact ? 10 : 14,
          paddingVertical: 10,
        },
        memberCard: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: layout.compact ? 10 : 12,
          gap: 8,
        },
        memberHeader: {
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 8,
        },
        memberTitleRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        memberName: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600",
        },
        memberRoleTag: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        memberSummary: {
          color: theme.colors.foreground,
          fontSize: 12.5,
        },
        memberActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
        },
        previewHeaderBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: layout.compact ? 12 : 14,
          paddingVertical: 12,
          gap: 8,
        },
        previewHeaderLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flex: 1,
        },
        previewHeaderTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        previewBody: {
          borderTopColor: theme.colors.border,
          borderTopWidth: 1,
          padding: layout.compact ? 12 : 14,
          gap: 10,
        },
        previewToolbar: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        previewMarkdownBox: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: layout.compact ? 10 : 12,
        },
      }),
    [theme, layout.compact, poolBadgePalette, parallelBadgePalette],
  );

  const displayedPreview = previewText ?? localFallbackPreview;

  return (
    <View style={styles.container}>
      {/* Section 1: General Settings */}
      <SettingsSection title={t("settings.sections.general")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.general.enabledLabel")}
            hint={t("settings.general.enabledHint")}
            value={localValues.enabled}
            onValueChange={(enabled) =>
              void commitImmediate((current) => ({ ...current, enabled }))
            }
          />
          <SettingsSwitch
            label={t("settings.general.autoApplyLabel")}
            hint={t("settings.general.autoApplyHint")}
            value={localValues.autoApplyToNewTopLevelAgents}
            onValueChange={(autoApplyToNewTopLevelAgents) =>
              void commitImmediate((current) => ({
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
              void commitImmediate((current) => ({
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
              void commitImmediate((current) => ({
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
              void commitImmediate((current) => ({
                ...current,
                autoArchiveStaleSubagents,
              }))
            }
          />
          <DesktopQaSettingsSection
            value={resolvedDesktopQa}
            theme={theme}
            layout={layout}
            status={desktopQaStatus}
            statusLoading={desktopQaStatusLoading}
            statusError={desktopQaStatusError}
            onRefreshStatus={loadDesktopQaStatus}
            onPatch={(patch) =>
              commitImmediate((current) => applyDesktopQaPatch(current, patch))
            }
          />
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
            disabled={archivingStaleSubagents || settings.saving || autoSaving}
            onPress={() => void handleArchiveStaleSubagents()}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Section 2: Excluded Directories */}
      <SettingsSection title={t("settings.sections.excludedDirs")}>
        <SettingsCard>
          <View style={[styles.fieldBlock, styles.fieldBlockFirst]}>
            <View style={styles.fieldHeader}>
              <Text style={styles.fieldLabel}>
                {t("settings.excludedDirs.listLabel")}
              </Text>
              <Text style={styles.fieldHint}>
                {t("settings.excludedDirs.listHint")}
              </Text>
            </View>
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
                      style={styles.chipBtn}
                    >
                      <Icon
                        name="Trash2"
                        size={13}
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
                onSubmitEditing={() => void handleAddExcludedDir(newDirInput)}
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
        </SettingsCard>
      </SettingsSection>

      {/* Section 3: Team Presets */}
      <SettingsSection title={t("settings.sections.presets")}>
        <SettingsCard>
          <SettingsSelect<Str>
            label={t("settings.presets.selectLabel")}
            hint={t("settings.presets.selectHint")}
            value={activePreset?.id ?? ""}
            options={presetOptions}
            onValueChange={setSelectedPresetId}
          />

          <View style={styles.fieldBlock}>
            {activePreset?.name ? (
              <Text style={styles.fieldLabel}>{activePreset.name}</Text>
            ) : null}
            <View style={styles.actionRow}>
              {activePreset?.id === localValues.defaultPresetId ? (
                <View style={styles.successBadge}>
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
                    size={13}
                    color={theme.colors.accentForeground}
                  />
                  <Text style={styles.chipBtnTextPrimary}>
                    {t("settings.presets.setDefaultAction")}
                  </Text>
                </Pressable>
              )}

              <Pressable
                accessibilityRole="button"
                onPress={() => void handleCreatePreset()}
                style={styles.chipBtn}
              >
                <Icon name="Plus" size={13} color={theme.colors.foreground} />
                <Text style={styles.chipBtnText}>
                  {t("settings.presets.newAction")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => void handleDuplicatePreset()}
                style={styles.chipBtn}
              >
                <Icon name="Copy" size={13} color={theme.colors.foreground} />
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
                  localValues.presets.length <= 1 ? styles.chipBtnDisabled : null,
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
                  <Text style={styles.fieldLabel}>
                    {t("settings.presets.extraInstructionsLabel")}
                  </Text>
                  <Text style={styles.fieldHint}>
                    {t("settings.presets.extraInstructionsHint")}
                  </Text>
                </View>
                <TextInput
                  value={activePreset.commanderExtraInstructions}
                  placeholder={t("settings.presets.extraInstructionsPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline={true}
                  numberOfLines={4}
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
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {/* Section 4: Team Members */}
      <SettingsSection title={t("settings.sections.members")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.members.catalogStatusLabel")}
            hint={
              catalogLoading
                ? t("settings.members.catalogLoading")
                : catalogError
                  ? t("settings.members.catalogError", { error: catalogError })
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

          <View style={styles.memberList}>
            {!activePreset || activePreset.members.length === 0 ? (
              <Text style={styles.mutedText}>{t("settings.members.empty")}</Text>
            ) : (
              activePreset.members.map((member) => {
                const resolved = resolvedByMemberId.get(member.id);
                const isAuto = member.provider === AUTO_PROVIDER;
                const configuredSpecs = isAuto ? [] : getMemberModelSpecs(member);
                const effectivePoolSpecs = isAuto
                  ? resolved?.status === "auto-matched"
                    ? resolved.resolvedPool
                    : []
                  : configuredSpecs;
                const poolCount = effectivePoolSpecs.length;
                const maxConcurrency = getMemberMaxConcurrency(member);
                const poolAvailability = isAuto
                  ? null
                  : inspectManualPoolAvailability(
                      configuredSpecs,
                      resolved,
                      !catalogLoading && (catalog?.providers.length ?? 0) > 0,
                    );
                const unavailableIndicesSet = poolAvailability
                  ? new Set(poolAvailability.unavailableIndices)
                  : undefined;
                return (
                  <View key={member.id} style={styles.memberCard}>
                    <View style={styles.memberHeader}>
                      <View style={styles.memberTitleRow}>
                        <Text style={styles.memberName}>{member.name}</Text>
                        <Text style={styles.memberRoleTag}>{member.roleId}</Text>
                        <View
                          style={
                            member.enabled
                              ? styles.successBadge
                              : styles.mutedBadge
                          }
                        >
                          <Text
                            style={
                              member.enabled
                                ? styles.successBadgeText
                                : styles.mutedBadgeText
                            }
                          >
                            {member.enabled
                              ? t("settings.members.enabledBadge")
                              : t("settings.members.optionalBadge")}
                          </Text>
                        </View>
                        {isAuto ? (
                          <View style={styles.accentBadge}>
                            <Text style={styles.accentBadgeText}>
                              {t("settings.members.autoBadge")}
                            </Text>
                          </View>
                        ) : null}
                        {poolCount >= 2 ? (
                          <View style={styles.poolBadge}>
                            <Text style={styles.poolBadgeText}>
                              {t("settings.members.poolCountBadge", {
                                count: poolCount,
                              })}
                            </Text>
                          </View>
                        ) : null}
                        {maxConcurrency >= 2 ? (
                          <View style={styles.parallelBadge}>
                            <Text style={styles.parallelBadgeText}>
                              {t("settings.members.parallelBadge", {
                                count: maxConcurrency,
                              })}
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      <View style={styles.memberActions}>
                        {resolved?.status === "fallback-host" ? (
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => void handleApplyFallback(resolved)}
                            style={[styles.chipBtn, styles.chipBtnPrimary]}
                          >
                            <Icon
                              name="Check"
                              size={13}
                              color={theme.colors.accentForeground}
                            />
                            <Text style={styles.chipBtnTextPrimary}>
                              {t("settings.members.applyFallbackAction")}
                            </Text>
                          </Pressable>
                        ) : null}

                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("settings.members.toggleA11y", {
                            name: member.name,
                          })}
                          onPress={() =>
                            void handleToggleMember(member.id, !member.enabled)
                          }
                          style={styles.chipBtn}
                        >
                          <Text style={styles.chipBtnText}>
                            {member.enabled
                              ? t("settings.members.disableAction")
                              : t("settings.members.enableAction")}
                          </Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            setEditingMember(member);
                            setMemberModalOpen(true);
                          }}
                          style={styles.chipBtn}
                        >
                          <Icon
                            name="Pencil"
                            size={13}
                            color={theme.colors.foreground}
                          />
                          <Text style={styles.chipBtnText}>
                            {t("settings.members.editAction")}
                          </Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          onPress={() => void handleDeleteMember(member)}
                          style={[styles.chipBtn, styles.chipBtnDanger]}
                        >
                          <Icon
                            name="Trash2"
                            size={13}
                            color={theme.colors.statusDanger}
                          />
                          <Text style={styles.chipBtnTextDanger}>
                            {t("settings.members.deleteAction")}
                          </Text>
                        </Pressable>
                      </View>
                    </View>

                    {isAuto ? (
                      resolved?.status === "auto-matched" &&
                      resolved.resolvedPool.length > 0 ? (
                        <ModelPoolPillsList
                          specs={resolved.resolvedPool}
                          theme={theme}
                          compact={layout.compact}
                          locale={locale}
                          primaryLabel={t("settings.members.primaryRankLabel")}
                          candidateLabel={(index) =>
                            t("settings.members.candidateRankLabel", { index })
                          }
                        />
                      ) : (
                        <Text style={styles.mutedText}>
                          {catalogLoading
                            ? t("settings.members.autoResolving")
                            : t("settings.members.autoUnresolved")}
                        </Text>
                      )
                    ) : (
                      <>
                        <ModelPoolPillsList
                          specs={configuredSpecs}
                          theme={theme}
                          compact={layout.compact}
                          locale={locale}
                          primaryLabel={t("settings.members.primaryRankLabel")}
                          candidateLabel={(index) =>
                            t("settings.members.candidateRankLabel", { index })
                          }
                          unavailableIndices={unavailableIndicesSet}
                          unavailableLabel={t(
                            "settings.members.poolSlotUnavailableBadge",
                          )}
                        />
                        {poolAvailability && poolAvailability.activeSpec ? (
                          <Text style={styles.warningText}>
                            {poolAvailability.primaryPromoted
                              ? t(
                                  "settings.members.poolPrimaryPromotedWarning",
                                  {
                                    unavailable:
                                      poolAvailability.unavailableLabels.join(
                                        ", ",
                                      ),
                                    active: formatProviderModel(
                                      poolAvailability.activeSpec.provider,
                                      poolAvailability.activeSpec.model,
                                    ),
                                  },
                                )
                              : t(
                                  "settings.members.poolCandidatesUnavailableWarning",
                                  {
                                    unavailable:
                                      poolAvailability.unavailableLabels.join(
                                        ", ",
                                      ),
                                    active: formatProviderModel(
                                      poolAvailability.activeSpec.provider,
                                      poolAvailability.activeSpec.model,
                                    ),
                                  },
                                )}
                          </Text>
                        ) : resolved?.status === "fallback-host" ? (
                          <Text style={styles.warningText}>
                            {t("settings.members.fallbackHostWarning", {
                              configured: formatProviderModel(
                                member.provider,
                                member.model,
                              ),
                              fallback: formatMemberSummary(
                                resolved.member,
                                locale,
                              ),
                            })}
                          </Text>
                        ) : resolved?.status === "unresolved" &&
                          !catalogLoading &&
                          (catalog?.providers.length ?? 0) > 0 ? (
                          <Text style={styles.warningText}>
                            {t("settings.members.unresolvedWarning")}
                          </Text>
                        ) : null}
                      </>
                    )}

                    {member.responsibilities.trim() ? (
                      <Text style={styles.mutedText}>
                        {member.responsibilities.trim()}
                      </Text>
                    ) : null}
                  </View>
                );
              })
            )}

            <View style={styles.actionRow}>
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
                  size={14}
                  color={theme.colors.accentForeground}
                />
                <Text style={styles.chipBtnTextPrimary}>
                  {t("settings.members.addRoleAction")}
                </Text>
              </Pressable>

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
                <Icon name="Check" size={13} color={theme.colors.foreground} />
                <Text style={styles.chipBtnText}>
                  {t("settings.members.lockHostAction")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={!hasNonAutoMembers}
                onPress={() => armOrRunConfirm("set-all-auto", handleSetAllAuto)}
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
        </SettingsCard>
      </SettingsSection>

      {/* Section 5: Live Commander Prompt Preview */}
      <SettingsSection title={t("settings.sections.preview")}>
        <SettingsCard>
          <Pressable
            accessibilityRole="button"
            onPress={() => setPreviewExpanded((open) => !open)}
            style={styles.previewHeaderBtn}
          >
            <View style={styles.previewHeaderLeft}>
              <Icon
                name="Sparkles"
                size={16}
                color={theme.colors.accent}
              />
              <Text style={styles.previewHeaderTitle}>
                {previewExpanded
                  ? t("settings.preview.toggleHide")
                  : t("settings.preview.toggleShow")}
              </Text>
            </View>
            <Icon
              name={previewExpanded ? "ChevronDown" : "ChevronRight"}
              size={16}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>

          {previewExpanded ? (
            <View style={styles.previewBody}>
              <View style={styles.previewToolbar}>
                <Text style={styles.mutedText}>
                  {previewLoading
                    ? t("settings.preview.loadingHint")
                    : previewText === null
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
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {/* Section 6: Auto-save Status & Reset */}
      <SettingsSection title={t("settings.sections.actions")}>
        <SettingsCard>
          <SettingsRow label={t("settings.actions.autoSaveLabel")}>
            {hasEmptyPresetName ? (
              <Text style={styles.warningText}>
                {t("settings.actions.autoSavePausedEmptyName")}
              </Text>
            ) : autoSaving || settings.saving ? (
              <Text style={styles.mutedText}>
                {t("settings.actions.autoSaveSaving")}
              </Text>
            ) : (
              <Text style={styles.mutedText}>
                {t("settings.actions.autoSaveIdle")}
              </Text>
            )}
          </SettingsRow>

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

        {localSaveError || settings.saveError ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {localSaveError ?? settings.saveError}
          </Text>
        ) : null}
      </SettingsSection>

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
