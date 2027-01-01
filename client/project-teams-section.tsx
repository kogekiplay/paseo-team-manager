import {
  useRpc,
  useTranslation,
  useWorkspace,
  useWorkspaces,
  type PluginSurfaceProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  exportProjectTeamRpc,
  listProjectTeamsRpc,
  previewProjectTeamRpc,
  type ProjectTeamExportInput,
  type ProjectTeamFileRef,
  type ProjectTeamFileV1,
  type ProjectTeamPreviewOutput,
  type ProviderCatalogEntry,
} from "../shared/contracts.ts";
import type { TeamPreset, TeamSettingsValues } from "../shared/settings.ts";
import { messages } from "./messages.ts";
import { resolveMonospaceFontFamily } from "./platform.ts";
import {
  analyzeProjectTeamPreview,
  beginProjectImportApplyScope,
  beginProjectImportSave,
  beginProjectTeamScan,
  buildExportOverwriteDiff,
  buildProjectImportSessionKey,
  buildProjectTeamExportPreview,
  canApplyProjectTeamPreviewResponse,
  canSubmitProjectTeamExport,
  classifyProjectTeamExportError,
  collectPresetModelHintsForProbe,
  compareProjectWorkspaces,
  createProjectTeamScanState,
  evaluateOverwriteConfirmationGate,
  finishProjectImportApplyScope,
  finishProjectImportSave,
  finishProjectTeamScan,
  getOrReconcileProjectImportSession,
  getProjectImportOperationState,
  isEligibleProjectWorkspace,
  isProjectTeamExportProbePending,
  isProjectTeamRequestCurrent,
  isProjectTeamScanTokenCurrent,
  MAX_PROJECT_TEAM_MEMBERS,
  reconcileProjectImportSession,
  resetProjectTeamScanState,
  resolvePostProbeExportAction,
  resolveProjectTeamsListAvailability,
  selectExistingTeamForOverwriteDiff,
  setProjectImportSaveError,
  shouldInvalidateProjectTeamPreview,
  suggestProjectTeamSlug,
  toProjectWorkspaceOption,
  type OverwriteConfirmationBinding,
  type ProjectAvailableModel,
  type ProjectImportApplyScope,
  type ProjectImportDraftSession,
  type ProjectImportOperationState,
  type ProjectTeamOverwriteDiffStatus,
  type ProjectTeamScanState,
  type WorkspaceModelAvailabilityState,
} from "./project-team-model.ts";
import { ProjectTeamPreview } from "./project-team-preview.tsx";
import type { AppendTeamPresetResult } from "./settings-store.ts";

export interface ProjectTeamsSectionProps {
  settings: TeamSettingsValues;
  activePreset: TeamPreset | null;
  providers: readonly ProviderCatalogEntry[];
  cachedAvailableModelsByWorkspace?: Readonly<
    Record<string, readonly ProjectAvailableModel[] | undefined>
  >;
  onUpdateWorkspaceAvailableModels?: (
    workspaceId: string,
    models: readonly ProjectAvailableModel[] | undefined,
  ) => void;
  theme: PluginSurfaceProps["theme"];
  layout?: PluginSurfaceProps["layout"];
  onSavePreset: (preset: TeamPreset) => Promise<AppendTeamPresetResult>;
  onApplyScope: (options: {
    presetId: string;
    setAsDefault?: boolean;
    workspaceId?: string;
  }) => Promise<boolean>;
  onEditSavedPreset: (presetId: string) => void;
}

type ModeTab = "import" | "export";

function ProjectWorkspaceOptionChip({
  workspaceRef,
  selected,
  theme,
  onSelect,
}: {
  workspaceRef: WorkspaceRef;
  selected: boolean;
  theme: PluginSurfaceProps["theme"];
  onSelect: (workspaceId: string) => void;
}) {
  const snapshot = useWorkspace(workspaceRef);
  const option = useMemo(() => toProjectWorkspaceOption(snapshot), [snapshot]);
  const label = option?.label ?? workspaceRef.id;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onSelect(workspaceRef.id)}
      style={({ pressed }) => [
        {
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected
            ? theme.colors.accent
            : theme.colors.surface1,
          maxWidth: "100%",
        },
        pressed ? { opacity: 0.78 } : null,
      ]}
    >
      <Text
        numberOfLines={1}
        style={{
          fontSize: 12,
          fontWeight: selected ? "600" : "500",
          color: selected
            ? theme.colors.accentForeground
            : theme.colors.foreground,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function ProjectTeamsSection({
  settings,
  activePreset,
  providers,
  cachedAvailableModelsByWorkspace,
  onUpdateWorkspaceAvailableModels,
  theme,
  layout,
  onSavePreset,
  onApplyScope,
  onEditSavedPreset,
}: ProjectTeamsSectionProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const monospaceFontFamily = resolveMonospaceFontFamily(
    layout?.platform,
    Platform?.OS,
  );
  const eligibleWorkspaceQuery = useMemo(
    () => ({
      where: isEligibleProjectWorkspace,
      orderBy: compareProjectWorkspaces,
    }),
    [],
  );
  const eligibleWorkspaceRefs = useWorkspaces(eligibleWorkspaceQuery);
  const listProjectTeams = useRpc(listProjectTeamsRpc);
  const previewProjectTeam = useRpc(previewProjectTeamRpc);
  const exportProjectTeam = useRpc(exportProjectTeamRpc);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          gap: 12,
        },
        introText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          lineHeight: 17,
        },
        modeSwitchRow: {
          flexDirection: "row",
          gap: 8,
        },
        modeTabButton: {
          flex: 1,
          paddingVertical: 8,
          paddingHorizontal: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
        },
        modeTabButtonActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.accent,
        },
        modeTabText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        modeTabTextActive: {
          color: theme.colors.accentForeground,
        },
        workspaceBar: {
          gap: 8,
        },
        workspaceSelectWrap: {
          minWidth: 0,
        },
        discoverButton: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          paddingVertical: 8,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
        },
        discoverButtonText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.accentForeground,
        },
        panelBody: {
          gap: 10,
        },
        emptyCard: {
          padding: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        emptyText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          lineHeight: 17,
        },
        truncatedHint: {
          fontSize: 11,
          color: theme.colors.statusWarning,
        },
        fileList: {
          gap: 8,
        },
        fileRow: {
          gap: 4,
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        fileRowSelected: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        fileRowInvalid: {
          opacity: 0.72,
        },
        fileRowTop: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        fileName: {
          flex: 1,
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        statusBadge: {
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
        },
        statusBadgeValid: {
          borderColor: theme.colors.statusSuccess,
        },
        statusBadgeInvalid: {
          borderColor: theme.colors.statusDanger,
        },
        statusBadgeValidText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.statusSuccess,
        },
        statusBadgeInvalidText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.statusDanger,
        },
        fileMeta: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        fileIssuesText: {
          fontSize: 11,
          color: theme.colors.statusDanger,
        },
        loadingText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
        },
        fieldBlock: {
          gap: 4,
        },
        fieldLabel: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        fieldHint: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        textInput: {
          color: theme.colors.foreground,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          backgroundColor: theme.colors.surface0,
          fontSize: 13,
        },
        noticeCard: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.accent,
        },
        noticeText: {
          flex: 1,
          fontSize: 12,
          color: theme.colors.foreground,
          lineHeight: 17,
        },
        jsonPreviewBox: {
          gap: 6,
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        jsonPreviewHeader: {
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        },
        jsonPreviewTitle: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        jsonBytesText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        jsonPreviewCode: {
          fontSize: 11,
          color: theme.colors.foreground,
          fontFamily: monospaceFontFamily,
        },
        overwriteBox: {
          gap: 8,
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
          backgroundColor: theme.colors.surface2,
        },
        overwriteTitle: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.statusWarning,
        },
        overwriteMeta: {
          fontSize: 12,
          color: theme.colors.foreground,
        },
        diffList: {
          gap: 5,
        },
        diffItemBlock: {
          gap: 2,
        },
        diffLine: {
          fontSize: 11,
          color: theme.colors.foreground,
          fontFamily: monospaceFontFamily,
        },
        diffDetailLine: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
          fontFamily: monospaceFontFamily,
          paddingLeft: 12,
        },
        confirmCheckboxRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingTop: 4,
        },
        checkboxSquare: {
          width: 18,
          height: 18,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
          alignItems: "center",
          justifyContent: "center",
        },
        checkboxSquareChecked: {
          backgroundColor: theme.colors.statusWarning,
        },
        confirmCheckboxText: {
          flex: 1,
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.statusWarning,
        },
        errorBox: {
          gap: 4,
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.statusDanger,
        },
        errorText: {
          fontSize: 12,
          color: theme.colors.statusDanger,
        },
        errorGuidanceText: {
          fontSize: 11,
          color: theme.colors.statusWarning,
        },
        successBox: {
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.statusSuccess,
        },
        successText: {
          fontSize: 12,
          color: theme.colors.statusSuccess,
        },
        exportActionsRow: {
          flexDirection: "row",
          justifyContent: "flex-end",
          flexWrap: "wrap",
          gap: 8,
        },
        primaryActionButton: {
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
        },
        overwriteActionButton: {
          backgroundColor: theme.colors.statusWarning,
        },
        primaryActionText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.accentForeground,
        },
        secondaryActionButton: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        secondaryActionText: {
          fontSize: 12,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        buttonDisabled: {
          opacity: 0.45,
        },
        buttonPressed: {
          opacity: 0.78,
        },
      }),
    [theme, monospaceFontFamily],
  );

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(
    () => eligibleWorkspaceRefs[0]?.id ?? "",
  );

  useEffect(() => {
    if (
      selectedWorkspaceId &&
      eligibleWorkspaceRefs.some((item) => item.id === selectedWorkspaceId)
    ) {
      return;
    }
    setSelectedWorkspaceId(eligibleWorkspaceRefs[0]?.id ?? "");
  }, [eligibleWorkspaceRefs, selectedWorkspaceId]);

  const selectedWorkspaceRef = useMemo(
    () =>
      eligibleWorkspaceRefs.find((item) => item.id === selectedWorkspaceId) ??
      null,
    [eligibleWorkspaceRefs, selectedWorkspaceId],
  );
  const selectedWorkspaceSnapshot = useWorkspace(selectedWorkspaceRef ?? "");
  const selectedWorkspace = useMemo(
    () => toProjectWorkspaceOption(selectedWorkspaceSnapshot),
    [selectedWorkspaceSnapshot],
  );

  const [modeTab, setModeTab] = useState<ModeTab>("import");
  const [discovering, setDiscovering] = useState(false);
  const [discoveredOnce, setDiscoveredOnce] = useState(false);
  const [discoveredFiles, setDiscoveredFiles] = useState<ProjectTeamFileRef[]>([]);
  const [listTruncated, setListTruncated] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewResult, setPreviewResult] =
    useState<ProjectTeamPreviewOutput | null>(null);
  const [importDraftSessions, setImportDraftSessions] = useState<
    Record<string, ProjectImportDraftSession>
  >({});
  const [importOperationStates, setImportOperationStates] = useState<
    Record<string, ProjectImportOperationState>
  >({});
  const [localAvailableModelsByWorkspace, setLocalAvailableModelsByWorkspace] =
    useState<Record<string, readonly ProjectAvailableModel[] | undefined>>({});
  const [workspaceAvailabilityByWorkspace, setWorkspaceAvailabilityByWorkspace] =
    useState<Record<string, WorkspaceModelAvailabilityState>>({});

  const effectiveAvailableModelsMap =
    cachedAvailableModelsByWorkspace ?? localAvailableModelsByWorkspace;
  const workspaceAvailableModels = selectedWorkspaceId
    ? effectiveAvailableModelsMap[selectedWorkspaceId]
    : undefined;
  const workspaceAvailability = selectedWorkspaceId
    ? workspaceAvailabilityByWorkspace[selectedWorkspaceId]
    : undefined;

  const setWorkspaceAvailableModels = useCallback(
    (workspaceId: string, models: readonly ProjectAvailableModel[] | undefined) => {
      if (onUpdateWorkspaceAvailableModels) {
        onUpdateWorkspaceAvailableModels(workspaceId, models);
      } else {
        setLocalAvailableModelsByWorkspace((prev) => ({
          ...prev,
          [workspaceId]: models,
        }));
      }
    },
    [onUpdateWorkspaceAvailableModels],
  );

  const [exportPresetId, setExportPresetId] = useState<string>(
    () => activePreset?.id ?? settings.presets[0]?.id ?? "",
  );
  const [exportSlug, setExportSlug] = useState<string>(() =>
    activePreset ? suggestProjectTeamSlug(activePreset) : "team-preset",
  );
  const [includeModelHints, setIncludeModelHints] = useState(false);
  const [overwriteTargetTeam, setOverwriteTargetTeam] =
    useState<ProjectTeamFileV1 | null>(null);
  const [overwriteDiffStatus, setOverwriteDiffStatus] =
    useState<ProjectTeamOverwriteDiffStatus>("not_needed");
  const [confirmedOverwriteBinding, setConfirmedOverwriteBinding] =
    useState<OverwriteConfirmationBinding | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportResultPath, setExportResultPath] = useState<string | null>(null);
  const [exportErrorState, setExportErrorState] = useState<{
    code: string;
    recommendCopyJson: boolean;
    requireOverwriteConfirm: boolean;
    requireRefresh: boolean;
  } | null>(null);

  // Guard all async discovery, preview, diff, and export callbacks by (workspaceId, epoch, digest) (R3-P2-3, R3-P2-4).
  const activeWorkspaceIdRef = useRef(selectedWorkspaceId);
  activeWorkspaceIdRef.current = selectedWorkspaceId;
  const discoveredFilesRef = useRef<ProjectTeamFileRef[]>(discoveredFiles);
  discoveredFilesRef.current = discoveredFiles;
  const selectedFileIdRef = useRef<string | null>(selectedFileId);
  selectedFileIdRef.current = selectedFileId;
  const previewResultRef = useRef<ProjectTeamPreviewOutput | null>(previewResult);
  previewResultRef.current = previewResult;
  const importDraftSessionsRef = useRef<Record<string, ProjectImportDraftSession>>(
    importDraftSessions,
  );
  importDraftSessionsRef.current = importDraftSessions;
  const importOperationStatesRef = useRef<
    Record<string, ProjectImportOperationState>
  >(importOperationStates);
  importOperationStatesRef.current = importOperationStates;
  const workspaceAvailabilityRef = useRef<
    Record<string, WorkspaceModelAvailabilityState>
  >(workspaceAvailabilityByWorkspace);
  workspaceAvailabilityRef.current = workspaceAvailabilityByWorkspace;
  const autoProbeInFlightRef = useRef<string | null>(null);
  const autoProbeFailedSignatureRef = useRef<string | null>(null);
  const requestedPreviewDigestRef = useRef<string | null>(null);
  const scanStateRef = useRef<ProjectTeamScanState>(createProjectTeamScanState());
  const previewEpochRef = useRef(0);
  const overwriteDiffEpochRef = useRef(0);
  const exportEpochRef = useRef(0);

  const commitImportDraftSessions = useCallback(
    (
      updater: (
        prev: Record<string, ProjectImportDraftSession>,
      ) => Record<string, ProjectImportDraftSession>,
    ) => {
      const next = updater(importDraftSessionsRef.current);
      importDraftSessionsRef.current = next;
      setImportDraftSessions(next);
    },
    [],
  );

  const commitImportOperationStates = useCallback(
    (
      updater: (
        prev: Record<string, ProjectImportOperationState>,
      ) => Record<string, ProjectImportOperationState>,
    ) => {
      const next = updater(importOperationStatesRef.current);
      importOperationStatesRef.current = next;
      setImportOperationStates(next);
    },
    [],
  );

  const commitWorkspaceAvailability = useCallback(
    (workspaceId: string, availability: WorkspaceModelAvailabilityState) => {
      const next = {
        ...workspaceAvailabilityRef.current,
        [workspaceId]: availability,
      };
      workspaceAvailabilityRef.current = next;
      setWorkspaceAvailabilityByWorkspace(next);
    },
    [],
  );

  useEffect(() => {
    if (
      exportPresetId &&
      settings.presets.some((item) => item.id === exportPresetId)
    ) {
      return;
    }
    const fallback = activePreset ?? settings.presets[0] ?? null;
    if (fallback) {
      setExportPresetId(fallback.id);
      setExportSlug(suggestProjectTeamSlug(fallback));
    }
  }, [activePreset, exportPresetId, settings.presets]);

  // Reset discovery & preview when workspace changes; bump epochs to drop late responses.
  useEffect(() => {
    scanStateRef.current = resetProjectTeamScanState(scanStateRef.current);
    previewEpochRef.current += 1;
    overwriteDiffEpochRef.current += 1;
    exportEpochRef.current += 1;
    discoveredFilesRef.current = [];
    requestedPreviewDigestRef.current = null;
    setDiscovering(false);
    setDiscoveredOnce(false);
    setDiscoveredFiles([]);
    setListTruncated(false);
    setListError(null);
    setSelectedFileId(null);
    setPreviewLoading(false);
    setPreviewResult(null);
    setPreviewError(null);
    // Preserve any in-flight or already-saved import draft session across workspace switches (R3-P1-2).
    commitImportDraftSessions((prev) => {
      const retained: Record<string, ProjectImportDraftSession> = {};
      for (const [key, session] of Object.entries(prev)) {
        const op = importOperationStatesRef.current[key];
        if (session.savedPreset || op?.saving || op?.applyingScope !== null) {
          retained[key] = session;
        }
      }
      return retained;
    });
    autoProbeInFlightRef.current = null;
    autoProbeFailedSignatureRef.current = null;
    setOverwriteTargetTeam(null);
    setOverwriteDiffStatus("not_needed");
    setConfirmedOverwriteBinding(null);
    setExporting(false);
    setExportResultPath(null);
    setExportErrorState(null);
  }, [selectedWorkspaceId]);

  const applyDiscoveredFilesForWorkspace = useCallback(
    (files: ProjectTeamFileRef[], truncated: boolean) => {
      discoveredFilesRef.current = files;
      setDiscoveredOnce(true);
      setDiscoveredFiles(files);
      setListTruncated(truncated);
      if (
        shouldInvalidateProjectTeamPreview({
          selectedFileId: selectedFileIdRef.current,
          previewDigest: previewResultRef.current?.digest ?? null,
          requestedDigest: requestedPreviewDigestRef.current,
          nextFiles: files,
        })
      ) {
        previewEpochRef.current += 1;
        requestedPreviewDigestRef.current = null;
        setPreviewLoading(false);
        setSelectedFileId(null);
        setPreviewResult(null);
        setPreviewError(null);
      }
    },
    [],
  );

  const exportPreset = useMemo(
    () =>
      settings.presets.find((item) => item.id === exportPresetId) ??
      activePreset ??
      null,
    [activePreset, exportPresetId, settings.presets],
  );

  const collectWorkspaceProbeModels = useCallback(
    (primaryPreset?: TeamPreset | null): ProjectAvailableModel[] => {
      const orderedPresets: TeamPreset[] = [];
      if (primaryPreset) {
        orderedPresets.push(primaryPreset);
      }
      for (const preset of settings.presets) {
        if (!primaryPreset || preset.id !== primaryPreset.id) {
          orderedPresets.push(preset);
        }
      }
      return collectPresetModelHintsForProbe(orderedPresets);
    },
    [settings.presets],
  );

  const runProjectTeamDiscovery = useCallback(
    async (
      targetWorkspaceId: string,
      options: {
        readonly interactive: boolean;
        readonly probeModels?: readonly ProjectAvailableModel[];
      },
    ): Promise<{
      readonly ok: boolean;
      readonly error: string | null;
      readonly files: ProjectTeamFileRef[];
      readonly availability: WorkspaceModelAvailabilityState;
    }> => {
      const makeFailedAvailability = (
        err: string,
      ): WorkspaceModelAvailabilityState => ({
        fetched: false,
        loaded: false,
        availableModels: [],
        probedKeys: new Set(),
        error: err,
      });
      if (!targetWorkspaceId) {
        return {
          ok: false,
          error: "INVALID_WORKSPACE",
          files: [],
          availability: makeFailedAvailability("INVALID_WORKSPACE"),
        };
      }
      const { nextState, token } = beginProjectTeamScan(scanStateRef.current);
      scanStateRef.current = nextState;
      setDiscovering(nextState.activeCount > 0);
      if (options.interactive) {
        setListError(null);
        setPreviewError(null);
        setExportErrorState(null);
      }
      const probeModels = options.probeModels ?? [];
      try {
        type ProjectTeamsListRequestWithProbe = Parameters<
          typeof listProjectTeams
        >[0] & {
          probeModels?: ProjectAvailableModel[];
        };
        type ProjectTeamsListResponseWithCatalogFlag = Awaited<
          ReturnType<typeof listProjectTeams>
        > & {
          availableModelsLoaded?: boolean;
        };
        const payload: ProjectTeamsListRequestWithProbe =
          probeModels.length > 0
            ? { workspaceId: targetWorkspaceId, probeModels: [...probeModels] }
            : { workspaceId: targetWorkspaceId };
        const output = (await listProjectTeams(
          payload as Parameters<typeof listProjectTeams>[0],
        )) as ProjectTeamsListResponseWithCatalogFlag;
        const availability = resolveProjectTeamsListAvailability(
          output,
          probeModels,
        );
        if (
          targetWorkspaceId !== activeWorkspaceIdRef.current ||
          !isProjectTeamScanTokenCurrent(scanStateRef.current, token)
        ) {
          return {
            ok: output.ok,
            error: output.ok ? null : (output.error ?? "FILE_ACCESS_FAILED"),
            files: output.ok ? output.files : discoveredFilesRef.current,
            availability,
          };
        }
        if (!output.ok) {
          const errorCode = output.error ?? "FILE_ACCESS_FAILED";
          const failedAvailability = makeFailedAvailability(errorCode);
          commitWorkspaceAvailability(targetWorkspaceId, failedAvailability);
          setWorkspaceAvailableModels(targetWorkspaceId, []);
          if (options.interactive) {
            discoveredFilesRef.current = [];
            requestedPreviewDigestRef.current = null;
            setDiscoveredOnce(true);
            setDiscoveredFiles([]);
            setListTruncated(false);
            previewEpochRef.current += 1;
            setPreviewLoading(false);
            setSelectedFileId(null);
            setPreviewResult(null);
            setListError(
              t("settings.projectTeams.listError", {
                error: errorCode,
              }),
            );
          }
          return {
            ok: false,
            error: errorCode,
            files: [],
            availability: failedAvailability,
          };
        }
        commitWorkspaceAvailability(targetWorkspaceId, availability);
        setWorkspaceAvailableModels(
          targetWorkspaceId,
          [...availability.availableModels],
        );
        applyDiscoveredFilesForWorkspace(output.files, output.truncated);
        return { ok: true, error: null, files: output.files, availability };
      } catch (error) {
        const errorMessage =
          (error instanceof Error ? error.message : String(error)) ||
          "FILE_ACCESS_FAILED";
        const failedAvailability = makeFailedAvailability(errorMessage);
        if (
          targetWorkspaceId !== activeWorkspaceIdRef.current ||
          !isProjectTeamScanTokenCurrent(scanStateRef.current, token)
        ) {
          return {
            ok: false,
            error: errorMessage,
            files: discoveredFilesRef.current,
            availability: failedAvailability,
          };
        }
        commitWorkspaceAvailability(targetWorkspaceId, failedAvailability);
        setWorkspaceAvailableModels(targetWorkspaceId, []);
        if (options.interactive) {
          setDiscoveredOnce(true);
          setListError(
            t("settings.projectTeams.listError", {
              error: errorMessage,
            }),
          );
        }
        return {
          ok: false,
          error: errorMessage,
          files: discoveredFilesRef.current,
          availability: failedAvailability,
        };
      } finally {
        const settled = finishProjectTeamScan(scanStateRef.current, token);
        scanStateRef.current = settled;
        if (settled.workspaceSession === token.workspaceSession) {
          setDiscovering(settled.activeCount > 0);
        }
      }
    },
    [
      applyDiscoveredFilesForWorkspace,
      commitWorkspaceAvailability,
      listProjectTeams,
      setWorkspaceAvailableModels,
      t,
    ],
  );

  const handleDiscover = useCallback(async () => {
    const targetWorkspaceId = selectedWorkspaceId;
    if (!targetWorkspaceId || discovering) return;
    autoProbeFailedSignatureRef.current = null;
    await runProjectTeamDiscovery(targetWorkspaceId, {
      interactive: true,
      probeModels: collectWorkspaceProbeModels(exportPreset),
    });
  }, [
    collectWorkspaceProbeModels,
    discovering,
    exportPreset,
    runProjectTeamDiscovery,
    selectedWorkspaceId,
  ]);

  // R3-P2-5 + R4-1-P2-1: Proactively probe workspace model availability whenever exporting
  // with model hints and the workspace has not yet been probed for the selected preset.
  // Deduplicates by (workspaceId, presetId, probeModels) and stops auto-retrying after failure.
  useEffect(() => {
    if (!includeModelHints) {
      autoProbeFailedSignatureRef.current = null;
    }
    if (
      modeTab !== "export" ||
      !includeModelHints ||
      !selectedWorkspaceId ||
      !exportPreset
    ) {
      return;
    }
    const currentAvailability =
      workspaceAvailabilityRef.current[selectedWorkspaceId];
    if (
      !isProjectTeamExportProbePending({
        includeModelHints,
        workspaceId: selectedWorkspaceId,
        preset: exportPreset,
        availability: currentAvailability,
      })
    ) {
      return;
    }
    const probeModels = collectWorkspaceProbeModels(exportPreset);
    const probeSignature = `${selectedWorkspaceId}:${exportPreset.id}:${probeModels
      .map((item) => `${item.provider}\u0000${item.model}`)
      .join(",")}`;
    if (
      autoProbeInFlightRef.current === probeSignature ||
      autoProbeFailedSignatureRef.current === probeSignature
    ) {
      return;
    }
    autoProbeInFlightRef.current = probeSignature;
    const targetWorkspaceId = selectedWorkspaceId;
    void runProjectTeamDiscovery(targetWorkspaceId, {
      interactive: false,
      probeModels,
    })
      .then((result) => {
        if (targetWorkspaceId !== activeWorkspaceIdRef.current) return;
        if (!result.ok) {
          autoProbeFailedSignatureRef.current = probeSignature;
          setExportErrorState(
            classifyProjectTeamExportError(
              result.error ?? "FILE_ACCESS_FAILED",
            ),
          );
        } else {
          autoProbeFailedSignatureRef.current = null;
        }
      })
      .finally(() => {
        if (autoProbeInFlightRef.current === probeSignature) {
          autoProbeInFlightRef.current = null;
        }
      });
  }, [
    collectWorkspaceProbeModels,
    exportPreset,
    includeModelHints,
    modeTab,
    runProjectTeamDiscovery,
    selectedWorkspaceId,
    workspaceAvailability,
  ]);

  const handleSelectFile = useCallback(
    async (file: ProjectTeamFileRef) => {
      const targetWorkspaceId = selectedWorkspaceId;
      if (!targetWorkspaceId || file.status !== "valid" || !file.digest) return;
      const epoch = previewEpochRef.current + 1;
      previewEpochRef.current = epoch;
      requestedPreviewDigestRef.current = file.digest;
      setSelectedFileId(file.fileId);
      setPreviewLoading(true);
      setPreviewError(null);
      setPreviewResult(null);
      try {
        const output = await previewProjectTeam({
          workspaceId: targetWorkspaceId,
          fileId: file.fileId,
          expectedDigest: file.digest,
        });
        if (
          !canApplyProjectTeamPreviewResponse({
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: activeWorkspaceIdRef.current,
            requestEpoch: epoch,
            currentEpoch: previewEpochRef.current,
            fileId: file.fileId,
            expectedDigest: file.digest,
            responseDigest: output.ok ? output.digest : undefined,
            currentFiles: discoveredFilesRef.current,
          })
        ) {
          return;
        }
        if (!output.ok || !output.team) {
          setPreviewError(
            t("settings.projectTeams.previewError", {
              error: output.error ?? "INVALID_TEAM_FILE",
            }),
          );
          return;
        }
        setPreviewResult(output);
      } catch (error) {
        if (
          !canApplyProjectTeamPreviewResponse({
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: activeWorkspaceIdRef.current,
            requestEpoch: epoch,
            currentEpoch: previewEpochRef.current,
            fileId: file.fileId,
            expectedDigest: file.digest,
            currentFiles: discoveredFilesRef.current,
          })
        ) {
          return;
        }
        setPreviewError(
          t("settings.projectTeams.previewError", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        if (
          isProjectTeamRequestCurrent({
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: activeWorkspaceIdRef.current,
            requestEpoch: epoch,
            currentEpoch: previewEpochRef.current,
          })
        ) {
          setPreviewLoading(false);
        }
      }
    },
    [previewProjectTeam, selectedWorkspaceId, t],
  );

  const selectedFileRef = useMemo(
    () => discoveredFiles.find((item) => item.fileId === selectedFileId) ?? null,
    [discoveredFiles, selectedFileId],
  );

  const previewAnalysis = useMemo(() => {
    if (!previewResult) return null;
    return analyzeProjectTeamPreview({
      preview: previewResult,
      settings,
      providers,
      availableModels: workspaceAvailableModels,
      comparePreset: activePreset,
      relativePath: selectedFileRef?.relativePath ?? null,
      suffixLabel: t("settings.projectTeams.preview.importedNameSuffix"),
    });
  }, [
    activePreset,
    previewResult,
    providers,
    selectedFileRef?.relativePath,
    settings,
    t,
    workspaceAvailableModels,
  ]);

  const activeImportSessionKey = useMemo(() => {
    if (!selectedFileRef || !previewAnalysis) return null;
    return buildProjectImportSessionKey(
      selectedFileRef.fileId,
      previewAnalysis.digest,
    );
  }, [previewAnalysis, selectedFileRef]);

  useEffect(() => {
    if (!activeImportSessionKey || !previewAnalysis) return;
    commitImportDraftSessions((prev) => {
      if (prev[activeImportSessionKey]) return prev;
      return {
        ...prev,
        [activeImportSessionKey]: reconcileProjectImportSession(
          null,
          activeImportSessionKey,
          previewAnalysis,
        ),
      };
    });
  }, [activeImportSessionKey, commitImportDraftSessions, previewAnalysis]);

  const activeImportDraftSession = useMemo(() => {
    if (!activeImportSessionKey || !previewAnalysis) return null;
    return getOrReconcileProjectImportSession(
      importDraftSessions,
      activeImportSessionKey,
      previewAnalysis,
    );
  }, [activeImportSessionKey, importDraftSessions, previewAnalysis]);

  const activeImportOperationState = useMemo(
    () =>
      getProjectImportOperationState(
        importOperationStates,
        activeImportSessionKey,
      ),
    [activeImportSessionKey, importOperationStates],
  );

  const handleUpdateImportDraftSession = useCallback(
    (updater: (prev: ProjectImportDraftSession) => ProjectImportDraftSession) => {
      if (!activeImportSessionKey || !previewAnalysis) return;
      commitImportDraftSessions((prev) => {
        const base = getOrReconcileProjectImportSession(
          prev,
          activeImportSessionKey,
          previewAnalysis,
        );
        return {
          ...prev,
          [activeImportSessionKey]: updater(base),
        };
      });
    },
    [activeImportSessionKey, commitImportDraftSessions, previewAnalysis],
  );

  const handleSetImportSaveError = useCallback(
    (error: string | null) => {
      if (!activeImportSessionKey) return;
      commitImportOperationStates((prev) =>
        setProjectImportSaveError(prev, activeImportSessionKey, error),
      );
    },
    [activeImportSessionKey, commitImportOperationStates],
  );

  // R3-P1-2: Guard import save & apply-scope in parent state keyed by (fileId, digest)
  // so tab switches during in-flight async calls never reset disabled state or allow duplicate submits.
  const handleImportSubmitSave = useCallback(
    async (sessionKey: string, preset: TeamPreset) => {
      const currentSession = importDraftSessionsRef.current[sessionKey];
      const begin = beginProjectImportSave(
        importOperationStatesRef.current,
        sessionKey,
        Boolean(currentSession?.savedPreset),
      );
      if (!begin.started) return;
      importOperationStatesRef.current = begin.nextOperations;
      setImportOperationStates(begin.nextOperations);

      let saveError: string | null = null;
      try {
        const result = await onSavePreset(preset);
        if (result.ok) {
          commitImportDraftSessions((prev) => {
            const existing = prev[sessionKey];
            if (!existing) return prev;
            return {
              ...prev,
              [sessionKey]: {
                ...existing,
                savedPreset: result.preset,
              },
            };
          });
        } else if (result.code === "PRESET_ID_CONFLICT") {
          saveError = t("settings.projectTeams.preview.idConflictError");
        } else {
          saveError = t("settings.projectTeams.preview.saveFailedError", {
            error: result.error,
          });
        }
      } catch (error) {
        saveError = t("settings.projectTeams.preview.saveFailedError", {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        commitImportOperationStates((prev) =>
          finishProjectImportSave(prev, sessionKey, saveError),
        );
      }
    },
    [
      commitImportDraftSessions,
      commitImportOperationStates,
      onSavePreset,
      t,
    ],
  );

  const handleImportSubmitApplyScope = useCallback(
    async (
      sessionKey: string,
      scope: ProjectImportApplyScope,
      targetWorkspaceId: string,
    ) => {
      const currentSession = importDraftSessionsRef.current[sessionKey];
      const savedPreset = currentSession?.savedPreset ?? null;
      if (!savedPreset) return;
      if (scope === "workspace" && !targetWorkspaceId) return;
      const alreadyApplied =
        scope === "default"
          ? Boolean(currentSession?.appliedDefault)
          : Boolean(currentSession?.appliedWorkspace);
      const begin = beginProjectImportApplyScope(
        importOperationStatesRef.current,
        sessionKey,
        scope,
        alreadyApplied,
      );
      if (!begin.started) return;
      importOperationStatesRef.current = begin.nextOperations;
      setImportOperationStates(begin.nextOperations);

      try {
        const ok = await onApplyScope(
          scope === "default"
            ? { presetId: savedPreset.id, setAsDefault: true }
            : { presetId: savedPreset.id, workspaceId: targetWorkspaceId },
        );
        if (ok) {
          commitImportDraftSessions((prev) => {
            const existing = prev[sessionKey];
            if (!existing) return prev;
            return {
              ...prev,
              [sessionKey]:
                scope === "default"
                  ? { ...existing, appliedDefault: true }
                  : { ...existing, appliedWorkspace: true },
            };
          });
        }
      } finally {
        commitImportOperationStates((prev) =>
          finishProjectImportApplyScope(prev, sessionKey),
        );
      }
    },
    [
      commitImportDraftSessions,
      commitImportOperationStates,
      onApplyScope,
    ],
  );

  const exportPreview = useMemo(() => {
    if (!exportPreset) return null;
    const effectiveExportAvailableModels = workspaceAvailability
      ? workspaceAvailability.availableModels
      : workspaceAvailableModels;
    const effectiveExportAvailableModelsLoaded = workspaceAvailability
      ? workspaceAvailability.loaded
      : workspaceAvailableModels !== undefined;
    return buildProjectTeamExportPreview({
      preset: exportPreset,
      slug: exportSlug,
      existingFiles: discoveredFiles,
      includeModelHints,
      availableModels: effectiveExportAvailableModels,
      availableModelsLoaded: effectiveExportAvailableModelsLoaded,
    });
  }, [
    discoveredFiles,
    exportPreset,
    exportSlug,
    includeModelHints,
    workspaceAvailability,
    workspaceAvailableModels,
  ]);

  const existingOverwriteFile = exportPreview?.existingFile ?? null;
  const candidateContentDigest = exportPreview?.contentDigest ?? null;

  useEffect(() => {
    setConfirmedOverwriteBinding(null);
    setOverwriteTargetTeam(null);
    const epoch = overwriteDiffEpochRef.current + 1;
    overwriteDiffEpochRef.current = epoch;

    if (modeTab !== "export" || !selectedWorkspaceId || !existingOverwriteFile) {
      setOverwriteDiffStatus("not_needed");
      return;
    }
    if (existingOverwriteFile.status !== "valid" || !existingOverwriteFile.digest) {
      setOverwriteDiffStatus("unparsed");
      return;
    }

    const targetWorkspaceId = selectedWorkspaceId;
    let cancelled = false;
    setOverwriteDiffStatus("loading");
    void previewProjectTeam({
      workspaceId: targetWorkspaceId,
      fileId: existingOverwriteFile.fileId,
      expectedDigest: existingOverwriteFile.digest,
    })
      .then((result) => {
        if (
          cancelled ||
          !canApplyProjectTeamPreviewResponse({
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: activeWorkspaceIdRef.current,
            requestEpoch: epoch,
            currentEpoch: overwriteDiffEpochRef.current,
            fileId: existingOverwriteFile.fileId,
            expectedDigest: existingOverwriteFile.digest,
            responseDigest: result.ok ? result.digest : undefined,
            currentFiles: discoveredFilesRef.current,
          })
        ) {
          return;
        }
        const existingTeam = selectExistingTeamForOverwriteDiff(result);
        if (existingTeam) {
          setOverwriteTargetTeam(existingTeam);
          setOverwriteDiffStatus("ready");
        } else {
          setOverwriteDiffStatus("unparsed");
        }
      })
      .catch(() => {
        if (
          cancelled ||
          !isProjectTeamRequestCurrent({
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: activeWorkspaceIdRef.current,
            requestEpoch: epoch,
            currentEpoch: overwriteDiffEpochRef.current,
          })
        ) {
          return;
        }
        setOverwriteDiffStatus("error");
      });

    return () => {
      cancelled = true;
    };
  }, [existingOverwriteFile, modeTab, previewProjectTeam, selectedWorkspaceId]);

  // Clear overwrite confirmation whenever candidate content or existing file digest changes (R3-P1-4).
  useEffect(() => {
    setConfirmedOverwriteBinding((prev) => {
      if (!prev) return null;
      if (
        prev.existingFileDigest === (existingOverwriteFile?.digest ?? "") &&
        prev.candidateContentDigest === (candidateContentDigest ?? "")
      ) {
        return prev;
      }
      return null;
    });
  }, [candidateContentDigest, existingOverwriteFile?.digest]);

  const overwriteDiff = useMemo(() => {
    if (
      overwriteDiffStatus !== "ready" ||
      !overwriteTargetTeam ||
      !exportPreview?.team ||
      !existingOverwriteFile
    ) {
      return null;
    }
    return buildExportOverwriteDiff(overwriteTargetTeam, exportPreview.team);
  }, [
    existingOverwriteFile,
    exportPreview?.team,
    overwriteDiffStatus,
    overwriteTargetTeam,
  ]);

  const overwriteGate = useMemo(
    () =>
      evaluateOverwriteConfirmationGate({
        requiresOverwrite: Boolean(exportPreview?.requiresOverwriteConfirmation),
        existingFile: existingOverwriteFile,
        diffStatus: overwriteDiffStatus,
        candidateContentDigest,
        confirmedBinding: confirmedOverwriteBinding,
      }),
    [
      candidateContentDigest,
      confirmedOverwriteBinding,
      existingOverwriteFile,
      exportPreview?.requiresOverwriteConfirmation,
      overwriteDiffStatus,
    ],
  );

  const handleCopyExportJson = useCallback(async () => {
    if (!exportPreview?.json) return;
    await copyText(exportPreview.json);
    toast.show(t("settings.projectTeams.export.copiedToast"), {
      variant: "success",
    });
  }, [exportPreview?.json, t, toast]);

  const handleExportToFile = useCallback(async () => {
    const targetWorkspaceId = selectedWorkspaceId;
    if (
      !targetWorkspaceId ||
      !exportPreset ||
      !exportPreview ||
      !exportPreview.validSlug ||
      !exportPreview.json ||
      !exportPreview.contentDigest ||
      exportPreview.exceedsMaxBytes ||
      exporting
    ) {
      return;
    }
    if (
      exportPreview.requiresOverwriteConfirmation &&
      (!overwriteGate.canSubmitOverwrite || !existingOverwriteFile?.digest)
    ) {
      return;
    }

    const exportEpoch = exportEpochRef.current + 1;
    exportEpochRef.current = exportEpoch;
    setExporting(true);
    setExportErrorState(null);
    setExportResultPath(null);
    try {
      const initialDigest = exportPreview.contentDigest;
      let effectivePreview = exportPreview;
      let effectiveExistingFile = existingOverwriteFile;

      // R3-P2-5 + R4-3-P2-1 + R4-1-P2-1: Defense-in-depth probe gate before writing.
      // Aborts on probe RPC failure, and stops on the updated preview if probing changes
      // the serialized content digest so users never silently write unreviewed content.
      if (includeModelHints) {
        const currentAvailability =
          workspaceAvailabilityRef.current[targetWorkspaceId];
        if (
          isProjectTeamExportProbePending({
            includeModelHints,
            workspaceId: targetWorkspaceId,
            preset: exportPreset,
            availability: currentAvailability,
          })
        ) {
          const probeResult = await runProjectTeamDiscovery(targetWorkspaceId, {
            interactive: false,
            probeModels: collectWorkspaceProbeModels(exportPreset),
          });
          if (
            !isProjectTeamRequestCurrent({
              requestWorkspaceId: targetWorkspaceId,
              currentWorkspaceId: activeWorkspaceIdRef.current,
              requestEpoch: exportEpoch,
              currentEpoch: exportEpochRef.current,
            })
          ) {
            return;
          }
          const decision = resolvePostProbeExportAction({
            probeResult,
            preset: exportPreset,
            slug: exportPreview.slug,
            includeModelHints,
            initialDigest,
            confirmedOverwriteBinding,
          });
          if (decision.kind === "abort_error") {
            setConfirmedOverwriteBinding(null);
            setExportErrorState(
              classifyProjectTeamExportError(decision.errorCode),
            );
            return;
          }
          if (decision.kind === "preview_updated") {
            setConfirmedOverwriteBinding(null);
            setExportErrorState(
              classifyProjectTeamExportError(decision.errorCode),
            );
            return;
          }
          effectivePreview = decision.preview;
          effectiveExistingFile = decision.preview.existingFile;
        }
      }

      if (
        !effectivePreview.validSlug ||
        !effectivePreview.json ||
        !effectivePreview.contentDigest ||
        effectivePreview.exceedsMaxBytes
      ) {
        return;
      }

      const basePayload: ProjectTeamExportInput & {
        expectedContentDigest?: string;
      } = effectivePreview.requiresOverwriteConfirmation
        ? {
            workspaceId: targetWorkspaceId,
            presetId: exportPreset.id,
            slug: effectivePreview.slug,
            includeModelHints,
            confirmOverwrite: true as const,
            expectedDigest: effectiveExistingFile?.digest,
            expectedContentDigest: effectivePreview.contentDigest,
          }
        : {
            workspaceId: targetWorkspaceId,
            presetId: exportPreset.id,
            slug: effectivePreview.slug,
            includeModelHints,
            expectedContentDigest: effectivePreview.contentDigest,
          };

      const output = await exportProjectTeam(
        basePayload as ProjectTeamExportInput,
      );
      if (
        !isProjectTeamRequestCurrent({
          requestWorkspaceId: targetWorkspaceId,
          currentWorkspaceId: activeWorkspaceIdRef.current,
          requestEpoch: exportEpoch,
          currentEpoch: exportEpochRef.current,
        })
      ) {
        return;
      }
      if (output.ok && output.relativePath) {
        setExportResultPath(output.relativePath);
        setConfirmedOverwriteBinding(null);
        toast.show(
          t("settings.projectTeams.export.exportedToast", {
            path: output.relativePath,
          }),
          { variant: "success" },
        );
        await runProjectTeamDiscovery(targetWorkspaceId, {
          interactive: false,
          probeModels: collectWorkspaceProbeModels(exportPreset),
        });
        return;
      }

      const guidance = classifyProjectTeamExportError(output.error);
      setExportErrorState(guidance);
      setConfirmedOverwriteBinding(null);
      if (guidance.requireRefresh) {
        await runProjectTeamDiscovery(targetWorkspaceId, {
          interactive: false,
          probeModels: collectWorkspaceProbeModels(exportPreset),
        });
      }
    } catch (error) {
      if (
        !isProjectTeamRequestCurrent({
          requestWorkspaceId: targetWorkspaceId,
          currentWorkspaceId: activeWorkspaceIdRef.current,
          requestEpoch: exportEpoch,
          currentEpoch: exportEpochRef.current,
        })
      ) {
        return;
      }
      setExportErrorState(
        classifyProjectTeamExportError(
          error instanceof Error ? error.message : "WRITE_FAILED",
        ),
      );
      setConfirmedOverwriteBinding(null);
    } finally {
      if (
        isProjectTeamRequestCurrent({
          requestWorkspaceId: targetWorkspaceId,
          currentWorkspaceId: activeWorkspaceIdRef.current,
          requestEpoch: exportEpoch,
          currentEpoch: exportEpochRef.current,
        })
      ) {
        setExporting(false);
      }
    }
  }, [
    collectWorkspaceProbeModels,
    confirmedOverwriteBinding,
    existingOverwriteFile,
    exportPreset,
    exportPreview,
    exportProjectTeam,
    exporting,
    includeModelHints,
    overwriteGate.canSubmitOverwrite,
    runProjectTeamDiscovery,
    selectedWorkspaceId,
    t,
    toast,
  ]);

  const presetOptions = useMemo(
    () =>
      settings.presets.map((preset) => ({
        value: preset.id,
        label: preset.name,
      })),
    [settings.presets],
  );

  return (
    <View style={styles.container}>
      <Text style={styles.introText}>
        {t("settings.projectTeams.subtitle")}
      </Text>

      <View style={styles.modeSwitchRow}>
        <Pressable
          accessibilityRole="button"
          onPress={() => setModeTab("import")}
          style={({ pressed }) => [
            styles.modeTabButton,
            modeTab === "import" && styles.modeTabButtonActive,
            pressed && styles.buttonPressed,
          ]}
        >
          <Text
            style={[
              styles.modeTabText,
              modeTab === "import" && styles.modeTabTextActive,
            ]}
          >
            {t("settings.projectTeams.tabs.discoverImport")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => setModeTab("export")}
          style={({ pressed }) => [
            styles.modeTabButton,
            modeTab === "export" && styles.modeTabButtonActive,
            pressed && styles.buttonPressed,
          ]}
        >
          <Text
            style={[
              styles.modeTabText,
              modeTab === "export" && styles.modeTabTextActive,
            ]}
          >
            {t("settings.projectTeams.tabs.exportPreset")}
          </Text>
        </Pressable>
      </View>

      {eligibleWorkspaceRefs.length === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyText}>
            {t("settings.projectTeams.noWorkspacesHint")}
          </Text>
        </View>
      ) : (
        <View style={styles.workspaceBar}>
          <View style={styles.workspaceSelectWrap}>
            <Text style={styles.fieldLabel}>
              {t("settings.projectTeams.workspaceLabel")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
              {eligibleWorkspaceRefs.map((ref) => (
                <ProjectWorkspaceOptionChip
                  key={ref.key}
                  workspaceRef={ref}
                  selected={ref.id === selectedWorkspaceId}
                  theme={theme}
                  onSelect={setSelectedWorkspaceId}
                />
              ))}
            </View>
            {selectedWorkspace?.projectRootPath ? (
              <Text style={styles.fileMeta} numberOfLines={1}>
                {selectedWorkspace.projectRootPath}
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleDiscover()}
            disabled={discovering || !selectedWorkspaceId}
            style={({ pressed }) => [
              styles.discoverButton,
              (discovering || !selectedWorkspaceId) && styles.buttonDisabled,
              pressed && styles.buttonPressed,
            ]}
          >
            <Icon
              name="Search"
              size={14}
              color={theme.colors.accentForeground}
            />
            <Text style={styles.discoverButtonText}>
              {discovering
                ? t("settings.projectTeams.discoveringAction")
                : discoveredOnce
                  ? t("settings.projectTeams.refreshFilesAction")
                  : t("settings.projectTeams.discoverFilesAction")}
            </Text>
          </Pressable>
        </View>
      )}

      {modeTab === "import" ? (
        <View style={styles.panelBody}>
          {listError ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{listError}</Text>
            </View>
          ) : null}

          {!discoveredOnce && eligibleWorkspaceRefs.length > 0 ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyText}>
                {t("settings.projectTeams.manualDiscoverHint")}
              </Text>
            </View>
          ) : null}

          {discoveredOnce && discoveredFiles.length === 0 && !listError ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyText}>
                {t("settings.projectTeams.noFilesFound")}
              </Text>
            </View>
          ) : null}

          {listTruncated ? (
            <Text style={styles.truncatedHint}>
              {t("settings.projectTeams.truncatedHint")}
            </Text>
          ) : null}

          {discoveredFiles.length > 0 ? (
            <View style={styles.fileList}>
              {discoveredFiles.map((file) => {
                const isSelected = file.fileId === selectedFileId;
                const isValid = file.status === "valid";
                return (
                  <Pressable
                    key={file.fileId}
                    accessibilityRole="button"
                    disabled={!isValid || previewLoading}
                    onPress={() => void handleSelectFile(file)}
                    style={({ pressed }) => [
                      styles.fileRow,
                      isSelected && styles.fileRowSelected,
                      !isValid && styles.fileRowInvalid,
                      pressed && isValid && styles.buttonPressed,
                    ]}
                  >
                    <View style={styles.fileRowTop}>
                      <Text style={styles.fileName} numberOfLines={1}>
                        {file.name ?? file.relativePath}
                      </Text>
                      <View
                        style={[
                          styles.statusBadge,
                          isValid
                            ? styles.statusBadgeValid
                            : styles.statusBadgeInvalid,
                        ]}
                      >
                        <Text
                          style={
                            isValid
                              ? styles.statusBadgeValidText
                              : styles.statusBadgeInvalidText
                          }
                        >
                          {file.status === "valid"
                            ? t("settings.projectTeams.statusValid")
                            : file.status === "unsupported"
                              ? t("settings.projectTeams.statusUnsupported")
                              : t("settings.projectTeams.statusInvalid")}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.fileMeta} numberOfLines={1}>
                      {file.relativePath}
                      {isValid
                        ? ` · ${t("settings.projectTeams.fileMembersCount", {
                            count: file.memberCount,
                          })}`
                        : ""}
                      {` · ${file.bytes} B`}
                    </Text>
                    {file.issues.length > 0 ? (
                      <Text style={styles.fileIssuesText}>
                        {t("settings.projectTeams.fileIssuesLabel", {
                          issues: file.issues.join(", "),
                        })}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {previewLoading ? (
            <Text style={styles.loadingText}>
              {t("settings.projectTeams.previewLoading")}
            </Text>
          ) : null}

          {previewError ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{previewError}</Text>
            </View>
          ) : null}

          {previewAnalysis &&
          selectedFileRef &&
          activeImportSessionKey &&
          activeImportDraftSession ? (
            <ProjectTeamPreview
              key={activeImportSessionKey}
              fileId={selectedFileRef.fileId}
              relativePath={selectedFileRef.relativePath}
              analysis={previewAnalysis}
              providers={providers}
              availableModels={workspaceAvailableModels}
              draftSession={activeImportDraftSession}
              onDraftSessionChange={handleUpdateImportDraftSession}
              operationState={activeImportOperationState}
              onSetSaveError={handleSetImportSaveError}
              onSubmitImportSave={(preset) =>
                handleImportSubmitSave(activeImportSessionKey, preset)
              }
              onSubmitImportApplyScope={(scope) =>
                handleImportSubmitApplyScope(
                  activeImportSessionKey,
                  scope,
                  selectedWorkspaceId,
                )
              }
              workspaceId={selectedWorkspaceId}
              workspaceLabel={selectedWorkspace?.label ?? selectedWorkspaceId}
              theme={theme}
              onSavePreset={onSavePreset}
              onApplyScope={onApplyScope}
              onEditSavedPreset={onEditSavedPreset}
              onCancel={() => {
                if (
                  activeImportOperationState.saving ||
                  activeImportOperationState.applyingScope !== null
                ) {
                  return;
                }
                previewEpochRef.current += 1;
                requestedPreviewDigestRef.current = null;
                if (!activeImportDraftSession.savedPreset) {
                  commitImportDraftSessions((prev) => {
                    if (!(activeImportSessionKey in prev)) return prev;
                    const next = { ...prev };
                    delete next[activeImportSessionKey];
                    return next;
                  });
                }
                setPreviewLoading(false);
                setSelectedFileId(null);
                setPreviewResult(null);
                setPreviewError(null);
              }}
            />
          ) : null}
        </View>
      ) : (
        <View style={styles.panelBody}>
          <SettingsSelect
            label={t("settings.projectTeams.export.presetLabel")}
            value={exportPreset?.id ?? ""}
            options={presetOptions}
            onValueChange={(nextId) => {
              setExportPresetId(nextId);
              const nextPreset = settings.presets.find((item) => item.id === nextId);
              if (nextPreset) {
                setExportSlug(suggestProjectTeamSlug(nextPreset));
              }
              setExportResultPath(null);
              setExportErrorState(null);
            }}
          />

          <View style={styles.fieldBlock}>
            <Text style={styles.fieldLabel}>
              {t("settings.projectTeams.export.slugLabel")}
            </Text>
            <TextInput
              value={exportSlug}
              onChangeText={(value) => {
                setExportSlug(value);
                setExportResultPath(null);
                setExportErrorState(null);
              }}
              placeholder="fullstack-team"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.textInput}
            />
            <Text style={styles.fieldHint}>
              {exportPreview?.relativePath
                ? t("settings.projectTeams.export.targetPathHint", {
                    path: exportPreview.relativePath,
                  })
                : t("settings.projectTeams.export.invalidSlugHint")}
            </Text>
          </View>

          <SettingsSwitch
            label={t("settings.projectTeams.export.includeModelHintsLabel")}
            hint={t("settings.projectTeams.export.includeModelHintsHint")}
            value={includeModelHints}
            onValueChange={setIncludeModelHints}
          />

          <View style={styles.noticeCard}>
            <Icon name="Shield" size={14} color={theme.colors.accent} />
            <Text style={styles.noticeText}>
              {t("settings.projectTeams.export.safeFieldsNotice")}
            </Text>
          </View>

          {exportPreview && (!exportPreview.json || exportPreview.exceedsMaxBytes) ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>
                {exportPreview.errorCode === "EMPTY_PRESET"
                  ? t("settings.projectTeams.export.emptyPresetError")
                  : exportPreview.errorCode === "TOO_MANY_MEMBERS"
                    ? t("settings.projectTeams.export.tooManyMembersError", {
                        count: exportPreview.memberCount,
                        max: MAX_PROJECT_TEAM_MEMBERS,
                      })
                    : exportPreview.exceedsMaxBytes
                      ? t("settings.projectTeams.export.exceedsMaxBytesError")
                      : t("settings.projectTeams.export.serializeFailedError")}
              </Text>
            </View>
          ) : null}

          {exportPreview?.json ? (
            <View style={styles.jsonPreviewBox}>
              <View style={styles.jsonPreviewHeader}>
                <Text style={styles.jsonPreviewTitle}>
                  {t("settings.projectTeams.export.jsonPreviewTitle")}
                </Text>
                <Text style={styles.jsonBytesText}>{exportPreview.bytes} B</Text>
              </View>
              <Text style={styles.jsonPreviewCode} selectable>
                {exportPreview.json}
              </Text>
            </View>
          ) : null}

          {exportPreview?.requiresOverwriteConfirmation && existingOverwriteFile ? (
            <View style={styles.overwriteBox}>
              <Text style={styles.overwriteTitle}>
                {t("settings.projectTeams.export.overwriteTitle", {
                  path: existingOverwriteFile.relativePath,
                })}
              </Text>
              {overwriteDiffStatus === "loading" ? (
                <Text style={styles.overwriteMeta}>
                  {t("settings.projectTeams.export.overwriteLoadingDiff")}
                </Text>
              ) : overwriteDiffStatus === "error" ? (
                <Text style={styles.errorText}>
                  {t("settings.projectTeams.export.overwriteDiffFailedError")}
                </Text>
              ) : overwriteDiffStatus === "unparsed" ? (
                <Text style={styles.errorText}>
                  {t("settings.projectTeams.export.overwriteUnparsedBlockedHint", {
                    digest: existingOverwriteFile.digest.slice(0, 12) || "-",
                  })}
                </Text>
              ) : overwriteDiff ? (
                <View style={styles.diffList}>
                  <Text style={styles.overwriteMeta}>
                    {t("settings.projectTeams.export.overwriteDiffSummary", {
                      added: overwriteDiff.addedCount,
                      changed: overwriteDiff.changedCount,
                      removed: overwriteDiff.removedCount,
                    })}
                  </Text>
                  {overwriteDiff.nameChanged ? (
                    <Text style={styles.diffLine}>
                      {t("settings.projectTeams.export.overwriteNameDiff", {
                        before: overwriteDiff.beforeName ?? "-",
                        after: overwriteDiff.afterName,
                      })}
                    </Text>
                  ) : null}
                  {overwriteDiff.descriptionChanged ? (
                    <Text style={styles.diffLine}>
                      {t("settings.projectTeams.export.overwriteDescriptionDiff", {
                        before: overwriteDiff.beforeDescription || "-",
                        after: overwriteDiff.afterDescription || "-",
                      })}
                    </Text>
                  ) : null}
                  {!overwriteDiff.hasAnyChange ? (
                    <Text style={styles.diffDetailLine}>
                      {t("settings.projectTeams.export.overwriteNoChanges")}
                    </Text>
                  ) : null}
                  {overwriteDiff.items
                    .filter((item) => item.status !== "unchanged")
                    .map((item) => (
                      <View key={item.roleId} style={styles.diffItemBlock}>
                        <Text style={styles.diffLine}>
                          {item.status === "added"
                            ? `+ ${item.roleId} (${item.afterName ?? ""})`
                            : item.status === "removed"
                              ? `- ${item.roleId} (${item.beforeName ?? ""})`
                              : `~ ${item.roleId} (${item.afterName ?? item.beforeName ?? ""})`}
                        </Text>
                        {item.status === "changed" && item.nameChanged ? (
                          <Text style={styles.diffDetailLine}>
                            {t("settings.projectTeams.export.overwriteRoleNameDiff", {
                              before: item.beforeName ?? "-",
                              after: item.afterName ?? "-",
                            })}
                          </Text>
                        ) : null}
                        {item.concurrencyChanged &&
                        (item.status === "changed" ||
                          (item.beforeConcurrency !== null &&
                            item.beforeConcurrency > 1) ||
                          (item.afterConcurrency !== null &&
                            item.afterConcurrency > 1)) ? (
                          <Text style={styles.diffDetailLine}>
                            {t("settings.projectTeams.export.overwriteConcurrencyDiff", {
                              before:
                                item.beforeConcurrency !== null
                                  ? `×${item.beforeConcurrency}`
                                  : "-",
                              after:
                                item.afterConcurrency !== null
                                  ? `×${item.afterConcurrency}`
                                  : "-",
                            })}
                          </Text>
                        ) : null}
                        {item.purposeChanged ? (
                          <Text style={styles.diffDetailLine}>
                            {t("settings.projectTeams.export.overwritePurposeDiff", {
                              before: item.beforePurpose || "-",
                              after: item.afterPurpose || "-",
                            })}
                          </Text>
                        ) : null}
                        {item.modelHintChanged ? (
                          <Text style={styles.diffDetailLine}>
                            {t("settings.projectTeams.export.overwriteModelHintDiff", {
                              before: item.beforeModelHint ?? "-",
                              after: item.afterModelHint ?? "-",
                            })}
                          </Text>
                        ) : null}
                      </View>
                    ))}
                </View>
              ) : null}

              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{
                  checked: overwriteGate.isConfirmedForCurrentState,
                  disabled: !overwriteGate.canCheckConfirm,
                }}
                disabled={!overwriteGate.canCheckConfirm}
                onPress={() => {
                  if (
                    !overwriteGate.canCheckConfirm ||
                    !existingOverwriteFile.digest ||
                    !candidateContentDigest
                  ) {
                    return;
                  }
                  setConfirmedOverwriteBinding((prev) =>
                    prev &&
                    prev.existingFileDigest === existingOverwriteFile.digest &&
                    prev.candidateContentDigest === candidateContentDigest
                      ? null
                      : {
                          existingFileDigest: existingOverwriteFile.digest,
                          candidateContentDigest,
                        },
                  );
                }}
                style={({ pressed }) => [
                  styles.confirmCheckboxRow,
                  !overwriteGate.canCheckConfirm && styles.buttonDisabled,
                  pressed && overwriteGate.canCheckConfirm && styles.buttonPressed,
                ]}
              >
                <View
                  style={[
                    styles.checkboxSquare,
                    overwriteGate.isConfirmedForCurrentState &&
                      styles.checkboxSquareChecked,
                  ]}
                >
                  {overwriteGate.isConfirmedForCurrentState ? (
                    <Icon
                      name="Check"
                      size={12}
                      color={theme.colors.accentForeground}
                    />
                  ) : null}
                </View>
                <Text style={styles.confirmCheckboxText}>
                  {t("settings.projectTeams.export.confirmOverwriteLabel")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {exportErrorState ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>
                {exportErrorState.code === "WRITE_UNSUPPORTED"
                  ? t("settings.projectTeams.export.writeUnsupportedError")
                  : exportErrorState.code === "CONTENT_CHANGED"
                    ? t("settings.projectTeams.export.contentChangedError")
                    : exportErrorState.code === "DIGEST_MISMATCH" ||
                        exportErrorState.code === "FILE_CHANGED" ||
                        exportErrorState.code === "DIRECTORY_CHANGED"
                      ? t("settings.projectTeams.export.fileChangedConflictError")
                      : exportErrorState.code === "FILE_EXISTS"
                        ? t("settings.projectTeams.export.fileExistsError")
                        : t("settings.projectTeams.export.exportFailedError", {
                            error: exportErrorState.code,
                          })}
              </Text>
              {exportErrorState.recommendCopyJson ? (
                <Text style={styles.errorGuidanceText}>
                  {t("settings.projectTeams.export.useCopyFallbackHint")}
                </Text>
              ) : null}
            </View>
          ) : null}

          {exportResultPath ? (
            <View style={styles.successBox}>
              <Text style={styles.successText}>
                {t("settings.projectTeams.export.exportedToast", {
                  path: exportResultPath,
                })}
              </Text>
            </View>
          ) : null}

          <View style={styles.exportActionsRow}>
            <Pressable
              accessibilityRole="button"
              disabled={!exportPreview?.json || exportPreview.exceedsMaxBytes}
              onPress={() => void handleCopyExportJson()}
              style={({ pressed }) => [
                styles.secondaryActionButton,
                (!exportPreview?.json || exportPreview.exceedsMaxBytes) &&
                  styles.buttonDisabled,
                pressed && styles.buttonPressed,
              ]}
            >
              <Icon name="Copy" size={13} color={theme.colors.foreground} />
              <Text style={styles.secondaryActionText}>
                {t("settings.projectTeams.export.copyJsonAction")}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={
                !canSubmitProjectTeamExport({
                  workspaceId: selectedWorkspaceId,
                  exportPreview,
                  includeModelHints,
                  preset: exportPreset,
                  availability: workspaceAvailability,
                  discovering,
                  exporting,
                  canSubmitOverwrite: overwriteGate.canSubmitOverwrite,
                })
              }
              onPress={() => void handleExportToFile()}
              style={({ pressed }) => [
                styles.primaryActionButton,
                exportPreview?.requiresOverwriteConfirmation &&
                  styles.overwriteActionButton,
                !canSubmitProjectTeamExport({
                  workspaceId: selectedWorkspaceId,
                  exportPreview,
                  includeModelHints,
                  preset: exportPreset,
                  availability: workspaceAvailability,
                  discovering,
                  exporting,
                  canSubmitOverwrite: overwriteGate.canSubmitOverwrite,
                }) && styles.buttonDisabled,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.primaryActionText}>
                {exporting
                  ? t("settings.projectTeams.export.exportingAction")
                  : exportPreview?.requiresOverwriteConfirmation
                    ? t("settings.projectTeams.export.confirmOverwriteAction")
                    : t("settings.projectTeams.export.exportFileAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}
