import {
  useAgent,
  useAgents,
  useComposers,
  usePaseo,
  useRpc,
  useTranslation,
  useWorkspace,
  useWorkspaces,
  type AgentRef,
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
  getProviderCatalogRpc,
  prepareTeamPlanningRpc,
  validateTeamProposalRpc,
  type PlanningModelChoice,
  type ProviderCatalogOutput,
  type TeamPlanningRequest,
  type ValidateTeamProposalOutput,
} from "../shared/contracts.ts";
import {
  AUTO_PROVIDER,
  type TeamPreset,
  type TeamSettingsValues,
} from "../shared/settings.ts";
import { getAccentTextColor } from "./accent-text.ts";
import { messages } from "./messages.ts";
import { resolveMonospaceFontFamily } from "./platform.ts";
import type { AppendTeamPresetResult } from "./settings-store.ts";
import {
  analyzeValidatedProposal,
  beginTeamPlannerApply,
  beginTeamPlannerPrepare,
  beginTeamPlannerSave,
  beginTeamPlannerTimelineRead,
  beginTeamPlannerValidation,
  buildPlannedProposalSessionKey,
  buildPlannedTeamPreset,
  buildTeamPlanningPrompt,
  comparePlanningAgents,
  comparePlanningWorkspaces,
  computeValidatedProposalDigest,
  countSelectableCatalogModels,
  createPlanningRequestId,
  createTeamPlannerAsyncState,
  extractJsonCandidateFromPastedText,
  extractTeamProposalFromTimeline,
  finishTeamPlannerApply,
  finishTeamPlannerSave,
  finishTeamPlannerTimelineRead,
  finishTeamPlannerValidation,
  getOrReconcilePlannedProposalSession,
  invalidateTeamPlannerInputEdit,
  invalidateTeamPlannerTimeline,
  isComposerDraftConfirmationValid,
  isEligiblePlanningAgent,
  isEligiblePlanningWorkspace,
  isTeamPlannerApplyTokenCurrent,
  isTeamPlannerPrepareTokenCurrent,
  isTeamPlannerSaveTokenCurrent,
  isTeamPlannerTimelineTokenCurrent,
  isTeamPlannerValidateTokenCurrent,
  planComposerInsertion,
  reconcilePlannedProposalSession,
  resetTeamPlannerAsyncContext,
  resolveComposerWriteAction,
  resolvePlanningCatalogCwd,
  settleTeamPlannerPrepare,
  shouldApplyScopedCatalogResult,
  toPlanningAgentOption,
  toPlanningWorkspaceOption,
  type ComposerDraftConfirmation,
  type PlannedProposalDraftSession,
  type PlanningContextSnapshot,
  type TeamPlannerAsyncState,
  type TeamPlannerTimelineToken,
  type TimelineEntryLike,
} from "./team-planner-model.ts";

export interface TeamPlannerProps {
  open?: boolean;
  settings: TeamSettingsValues;
  catalog: ProviderCatalogOutput | null;
  catalogLoading: boolean;
  theme: PluginSurfaceProps["theme"];
  layout?: PluginSurfaceProps["layout"];
  onRefreshCatalog: () => Promise<void>;
  onSavePreset: (preset: TeamPreset) => Promise<AppendTeamPresetResult>;
  onApplyScope: (options: {
    presetId: string;
    setAsDefault?: boolean;
    workspaceId?: string;
  }) => Promise<boolean>;
  onEditSavedPreset: (presetId: string) => void;
  onClose: () => void;
}

const MAX_MEMBER_CHOICES = [3, 4, 5, 6, 8, 12] as const;

function PlanningWorkspaceChip({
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
  const option = useMemo(() => toPlanningWorkspaceOption(snapshot), [snapshot]);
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

function PlanningAgentChip({
  agentRef,
  selected,
  theme,
  onSelect,
}: {
  agentRef: AgentRef;
  selected: boolean;
  theme: PluginSurfaceProps["theme"];
  onSelect: (agentId: string) => void;
}) {
  const snapshot = useAgent(agentRef);
  const option = useMemo(() => toPlanningAgentOption(snapshot), [snapshot]);
  const label = option
    ? `${option.title} (${option.provider})`
    : agentRef.id;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onSelect(agentRef.id)}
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

export function TeamPlanner({
  open = true,
  settings,
  catalog,
  catalogLoading,
  theme,
  layout,
  onRefreshCatalog,
  onSavePreset,
  onApplyScope,
  onEditSavedPreset,
  onClose,
}: TeamPlannerProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const paseo = usePaseo();
  const monospaceFontFamily = resolveMonospaceFontFamily(
    layout?.platform,
    Platform?.OS,
  );
  const workspaceQuery = useMemo(
    () => ({
      where: isEligiblePlanningWorkspace,
      orderBy: comparePlanningWorkspaces,
    }),
    [],
  );
  const eligibleWorkspaceRefs = useWorkspaces(workspaceQuery);
  const fetchProviderCatalog = useRpc(getProviderCatalogRpc);
  const preparePlanning = useRpc(prepareTeamPlanningRpc);
  const validateProposal = useRpc(validateTeamProposalRpc);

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
        catalogStatusRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        catalogStatusText: {
          flex: 1,
          fontSize: 12,
          color: theme.colors.foreground,
        },
        smallButton: {
          paddingHorizontal: 8,
          paddingVertical: 5,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        smallButtonText: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foreground,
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
        },
        formBlock: {
          gap: 10,
        },
        fieldBlock: {
          gap: 4,
        },
        fieldHeaderRow: {
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        },
        fieldLabel: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        charCountText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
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
        multilineInput: {
          minHeight: 76,
          textAlignVertical: "top",
        },
        stageCard: {
          gap: 10,
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        stageHeaderRow: {
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
        },
        stageTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        requestIdBadge: {
          fontSize: 10,
          color: getAccentTextColor(theme.colors, [theme.colors.surface1]),
          fontFamily: monospaceFontFamily,
        },
        stageHint: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
        },
        modelPillWrap: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        modelPill: {
          paddingHorizontal: 7,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        modelPillText: {
          fontSize: 10,
          color: getAccentTextColor(theme.colors, [theme.colors.surface2]),
        },
        promptBox: {
          padding: 10,
          borderRadius: 8,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        promptCode: {
          fontSize: 11,
          color: theme.colors.foreground,
          fontFamily: monospaceFontFamily,
        },
        divider: {
          height: 1,
          backgroundColor: theme.colors.border,
          marginVertical: 4,
        },
        warningCard: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
        },
        warningText: {
          flex: 1,
          fontSize: 12,
          color: theme.colors.statusWarning,
          lineHeight: 17,
        },
        errorBox: {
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
        memberList: {
          gap: 8,
        },
        memberCard: {
          gap: 6,
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        memberCardExcluded: {
          opacity: 0.62,
        },
        memberCardQaRisk: {
          borderColor: theme.colors.statusWarning,
        },
        memberHeader: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        },
        checkPill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
        },
        checkPillActive: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        checkPillInactive: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
        checkPillText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
          fontWeight: "600",
        },
        checkPillTextActive: {
          color: theme.colors.accentForeground,
        },
        memberTitleGroup: {
          flex: 1,
          minWidth: 110,
          flexDirection: "row",
          alignItems: "baseline",
          flexWrap: "wrap",
          gap: 6,
        },
        memberName: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        memberRoleId: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        dangerBadge: {
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.statusDanger,
        },
        dangerBadgeText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.statusDanger,
        },
        costBadge: {
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
        },
        costBadgeText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.statusWarning,
        },
        purposeText: {
          fontSize: 12,
          color: theme.colors.foreground,
          lineHeight: 16,
        },
        controlsRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        },
        toggleChip: {
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        toggleChipSelected: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface0,
        },
        toggleChipText: {
          fontSize: 11,
          color: theme.colors.foreground,
        },
        toggleChipTextSelected: {
          color: getAccentTextColor(theme.colors, [theme.colors.surface0]),
          fontWeight: "600",
        },
        stepperRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        stepperBtn: {
          width: 24,
          height: 24,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          justifyContent: "center",
        },
        stepperBtnText: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        stepperValue: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
          minWidth: 22,
          textAlign: "center",
        },
        savedCard: {
          gap: 8,
          padding: 10,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.statusSuccess,
        },
        savedTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.statusSuccess,
        },
        savedHint: {
          fontSize: 12,
          color: theme.colors.foreground,
        },
        actionsRow: {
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
        actionButtonDone: {
          borderColor: theme.colors.statusSuccess,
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

  const agentQuery = useMemo(
    () => ({
      where: (agent: Parameters<typeof isEligiblePlanningAgent>[0]) =>
        isEligiblePlanningAgent(agent, selectedWorkspaceId),
      orderBy: comparePlanningAgents,
    }),
    [selectedWorkspaceId],
  );
  const eligibleAgentRefs = useAgents(agentQuery);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    () => eligibleAgentRefs[0]?.id ?? "",
  );

  useEffect(() => {
    if (
      selectedAgentId &&
      eligibleAgentRefs.some((item) => item.id === selectedAgentId)
    ) {
      return;
    }
    setSelectedAgentId(eligibleAgentRefs[0]?.id ?? "");
  }, [eligibleAgentRefs, selectedAgentId]);

  const selectedAgentRef = useMemo(
    () => eligibleAgentRefs.find((item) => item.id === selectedAgentId) ?? null,
    [eligibleAgentRefs, selectedAgentId],
  );
  const selectedAgentSnapshot = useAgent(selectedAgentRef ?? "");
  const selectedAgentCwd = useMemo(
    () => resolvePlanningCatalogCwd(selectedAgentSnapshot),
    [selectedAgentSnapshot],
  );

  // R3-P1-1: Monotonic contextEpoch + strict (workspaceId, agentId, cwd) guards across
  // every async planning boundary (catalog, Prepare, timeline, Validate, Save, Apply).
  const [scopedCatalogState, setScopedCatalogState] = useState<{
    readonly workspaceId: string;
    readonly agentId: string;
    readonly cwd: string | undefined;
    readonly catalog: ProviderCatalogOutput;
  } | null>(null);
  const [scopedCatalogLoading, setScopedCatalogLoading] = useState(false);
  const [scopedCatalogError, setScopedCatalogError] = useState<string | null>(
    null,
  );
  const [asyncState, setAsyncState] = useState<TeamPlannerAsyncState>(
    createTeamPlannerAsyncState,
  );
  const asyncStateRef = useRef<TeamPlannerAsyncState>(asyncState);
  const commitAsyncState = useCallback((next: TeamPlannerAsyncState) => {
    asyncStateRef.current = next;
    setAsyncState(next);
  }, []);
  const { preparing, readingTimeline, validating, saving, applyingScope } =
    asyncState;

  const catalogReqEpochRef = useRef(0);
  const currentWorkspaceIdRef = useRef(selectedWorkspaceId);
  currentWorkspaceIdRef.current = selectedWorkspaceId;
  const currentAgentIdRef = useRef(selectedAgentId);
  currentAgentIdRef.current = selectedAgentId;
  const currentAgentCwdRef = useRef(selectedAgentCwd);
  currentAgentCwdRef.current = selectedAgentCwd;

  const getCurrentPlanningContext = useCallback(
    (): PlanningContextSnapshot => ({
      contextEpoch: asyncStateRef.current.contextEpoch,
      workspaceId: currentWorkspaceIdRef.current,
      agentId: currentAgentIdRef.current,
      cwd: currentAgentCwdRef.current,
    }),
    [],
  );

  const loadScopedCatalog = useCallback(
    async (refresh: boolean) => {
      const targetWorkspaceId = selectedWorkspaceId;
      const targetAgentId = selectedAgentId;
      if (!targetAgentId) {
        if (refresh) {
          await onRefreshCatalog();
        }
        return;
      }
      const targetCwd = selectedAgentCwd;
      const capturedContextEpoch = asyncStateRef.current.contextEpoch;
      const epoch = catalogReqEpochRef.current + 1;
      catalogReqEpochRef.current = epoch;
      setScopedCatalogLoading(true);
      setScopedCatalogError(null);
      try {
        const result = await fetchProviderCatalog({
          cwd: targetCwd,
          refresh,
        });
        if (
          !shouldApplyScopedCatalogResult({
            requestEpoch: epoch,
            currentEpoch: catalogReqEpochRef.current,
            requestAgentId: targetAgentId,
            currentAgentId: currentAgentIdRef.current,
            requestCwd: targetCwd,
            currentCwd: currentAgentCwdRef.current,
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: currentWorkspaceIdRef.current,
            requestContextEpoch: capturedContextEpoch,
            currentContextEpoch: asyncStateRef.current.contextEpoch,
          })
        ) {
          return;
        }
        setScopedCatalogState({
          workspaceId: targetWorkspaceId,
          agentId: targetAgentId,
          cwd: targetCwd,
          catalog: result,
        });
      } catch (error) {
        if (
          !shouldApplyScopedCatalogResult({
            requestEpoch: epoch,
            currentEpoch: catalogReqEpochRef.current,
            requestAgentId: targetAgentId,
            currentAgentId: currentAgentIdRef.current,
            requestCwd: targetCwd,
            currentCwd: currentAgentCwdRef.current,
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: currentWorkspaceIdRef.current,
            requestContextEpoch: capturedContextEpoch,
            currentContextEpoch: asyncStateRef.current.contextEpoch,
          })
        ) {
          return;
        }
        setScopedCatalogState(null);
        setScopedCatalogError(
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        if (
          shouldApplyScopedCatalogResult({
            requestEpoch: epoch,
            currentEpoch: catalogReqEpochRef.current,
            requestAgentId: targetAgentId,
            currentAgentId: currentAgentIdRef.current,
            requestCwd: targetCwd,
            currentCwd: currentAgentCwdRef.current,
            requestWorkspaceId: targetWorkspaceId,
            currentWorkspaceId: currentWorkspaceIdRef.current,
            requestContextEpoch: capturedContextEpoch,
            currentContextEpoch: asyncStateRef.current.contextEpoch,
          })
        ) {
          setScopedCatalogLoading(false);
        }
      }
    },
    [
      fetchProviderCatalog,
      onRefreshCatalog,
      selectedAgentCwd,
      selectedAgentId,
      selectedWorkspaceId,
    ],
  );

  const [goal, setGoal] = useState("");
  const [maxMembers, setMaxMembers] = useState<number>(5);
  const [allowHighCost, setAllowHighCost] = useState(false);

  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [preparedState, setPreparedState] = useState<{
    request: TeamPlanningRequest;
    choices: PlanningModelChoice[];
    prompt: string;
  } | null>(null);
  const preparedStateRef = useRef(preparedState);
  preparedStateRef.current = preparedState;

  // R3-P1-2: Strictly address the composer of preparedState.request.agentId; never fall back to focused/other sessions.
  const preparedAgentId = preparedState?.request.agentId ?? "";
  const preparedComposers = useComposers(
    preparedAgentId ? { agentId: preparedAgentId } : { focused: true },
  );
  const targetComposer = preparedAgentId ? (preparedComposers[0] ?? null) : null;

  const [draftConfirmation, setDraftConfirmation] =
    useState<ComposerDraftConfirmation | null>(null);
  const [pastedJson, setPastedJson] = useState("");
  const pastedJsonRef = useRef(pastedJson);
  pastedJsonRef.current = pastedJson;
  const [validateError, setValidateError] = useState<string | null>(null);
  const [validatedState, setValidatedState] = useState<{
    readonly validated: Extract<ValidateTeamProposalOutput, { ok: true }>;
    readonly workspaceId: string;
    readonly agentId: string;
    readonly requestId: string;
    readonly sourceJson: string;
  } | null>(null);
  const [draftSessions, setDraftSessions] = useState<
    Record<string, PlannedProposalDraftSession>
  >({});
  const [saveError, setSaveError] = useState<string | null>(null);

  // R3-P1-1: Immediately invalidate all in-flight RPCs and discard stale drafts/proposals
  // whenever workspace, session, cwd, or modal open state changes (or on unmount).
  // Runs BEFORE loadScopedCatalog's effect so catalog loads capture the new contextEpoch.
  useEffect(() => {
    commitAsyncState(resetTeamPlannerAsyncContext(asyncStateRef.current));
    preparedStateRef.current = null;
    pastedJsonRef.current = "";
    setPrepareError(null);
    setPreparedState(null);
    setDraftConfirmation(null);
    setPastedJson("");
    setValidateError(null);
    setValidatedState(null);
    setDraftSessions({});
    setSaveError(null);
  }, [commitAsyncState, open, selectedAgentCwd, selectedAgentId, selectedWorkspaceId]);

  useEffect(
    () => () => {
      asyncStateRef.current = resetTeamPlannerAsyncContext(
        asyncStateRef.current,
      );
    },
    [],
  );

  useEffect(() => {
    if (!open || !selectedAgentId) {
      catalogReqEpochRef.current += 1;
      setScopedCatalogState(null);
      setScopedCatalogLoading(false);
      setScopedCatalogError(null);
      return;
    }
    if (!selectedAgentSnapshot) {
      catalogReqEpochRef.current += 1;
      setScopedCatalogState(null);
      setScopedCatalogLoading(true);
      setScopedCatalogError(null);
      return;
    }
    void loadScopedCatalog(false);
  }, [
    loadScopedCatalog,
    open,
    selectedAgentCwd,
    selectedAgentId,
    selectedAgentSnapshot,
  ]);

  const effectiveCatalog = useMemo(() => {
    if (!selectedAgentId) return catalog;
    if (
      scopedCatalogState &&
      scopedCatalogState.workspaceId === selectedWorkspaceId &&
      scopedCatalogState.agentId === selectedAgentId &&
      scopedCatalogState.cwd === selectedAgentCwd
    ) {
      return scopedCatalogState.catalog;
    }
    return null;
  }, [
    catalog,
    scopedCatalogState,
    selectedAgentCwd,
    selectedAgentId,
    selectedWorkspaceId,
  ]);

  const effectiveCatalogLoading = selectedAgentId
    ? scopedCatalogLoading
    : catalogLoading;

  const catalogStats = useMemo(
    () => countSelectableCatalogModels(effectiveCatalog),
    [effectiveCatalog],
  );
  const providers = useMemo(
    () => effectiveCatalog?.providers ?? catalog?.providers ?? [],
    [catalog?.providers, effectiveCatalog?.providers],
  );

  const validatedResult = validatedState?.validated ?? null;
  const validatedWorkspaceId = validatedState?.workspaceId ?? "";

  const analysis = useMemo(() => {
    if (!validatedResult) return null;
    return analyzeValidatedProposal({
      validated: validatedResult,
      settings,
      providers,
      suffixLabel: t("settings.teamPlanner.preview.aiPlanSuffix"),
    });
  }, [providers, settings, t, validatedResult]);

  const proposalSessionKey = useMemo(() => {
    if (!validatedResult) return null;
    return buildPlannedProposalSessionKey(
      validatedResult.team.requestId,
      computeValidatedProposalDigest(validatedResult.team),
    );
  }, [validatedResult]);

  // R3-P1-2: Persist draft session by immutable (requestId, proposalDigest) so re-validating
  // the same proposal or post-save settings updates never regenerate IDs or wipe edits/saved state.
  useEffect(() => {
    if (!analysis || !proposalSessionKey) return;
    setDraftSessions((prev) => {
      if (prev[proposalSessionKey]) return prev;
      return {
        ...prev,
        [proposalSessionKey]: reconcilePlannedProposalSession(
          null,
          proposalSessionKey,
          analysis,
        ),
      };
    });
  }, [analysis, proposalSessionKey]);

  useEffect(() => {
    setSaveError(null);
  }, [proposalSessionKey]);

  const draftSession = useMemo(() => {
    if (!analysis || !proposalSessionKey) return null;
    return getOrReconcilePlannedProposalSession(
      draftSessions,
      proposalSessionKey,
      analysis,
    );
  }, [analysis, draftSessions, proposalSessionKey]);

  const updateActiveDraftSession = useCallback(
    (
      targetKey: string | null,
      updater: (
        prev: PlannedProposalDraftSession,
      ) => PlannedProposalDraftSession,
    ) => {
      if (!targetKey || !analysis) return;
      setDraftSessions((prev) => {
        const base = getOrReconcilePlannedProposalSession(
          prev,
          targetKey,
          analysis,
        );
        return {
          ...prev,
          [targetKey]: updater(base),
        };
      });
    },
    [analysis],
  );

  const fixedPresetId = draftSession?.fixedPresetId ?? "";
  const presetName = draftSession?.presetName ?? "";
  const selections = draftSession?.selections ?? {};
  const savedPreset = draftSession?.savedPreset ?? null;
  const appliedDefault = draftSession?.appliedDefault ?? false;
  const appliedWorkspace = draftSession?.appliedWorkspace ?? false;

  const validatedWorkspaceRef = useMemo(
    () =>
      eligibleWorkspaceRefs.find((item) => item.id === validatedWorkspaceId) ??
      null,
    [eligibleWorkspaceRefs, validatedWorkspaceId],
  );
  const validatedWorkspaceSnapshot = useWorkspace(validatedWorkspaceRef ?? "");
  const validatedWorkspace = useMemo(
    () => toPlanningWorkspaceOption(validatedWorkspaceSnapshot),
    [validatedWorkspaceSnapshot],
  );

  const insertionPlan = useMemo(() => {
    if (!preparedState || !targetComposer) return null;
    return planComposerInsertion(targetComposer.prompt, preparedState.prompt);
  }, [preparedState, targetComposer]);

  const draftConfirmationValid = Boolean(
    preparedState &&
      targetComposer &&
      isComposerDraftConfirmationValid(draftConfirmation, {
        requestId: preparedState.request.requestId,
        agentId: preparedState.request.agentId,
        currentDraft: targetComposer.prompt,
      }),
  );

  // Automatically invalidate draft confirmation whenever request, target session, or draft text changes.
  useEffect(() => {
    if (!draftConfirmation) return;
    if (!draftConfirmationValid) {
      setDraftConfirmation(null);
    }
  }, [draftConfirmation, draftConfirmationValid]);

  const handlePrepare = useCallback(async () => {
    if (asyncStateRef.current.preparing || !selectedWorkspaceId || !selectedAgentId) {
      return;
    }
    const trimmedGoal = goal.trim();
    if (!trimmedGoal) {
      setPrepareError(t("settings.teamPlanner.emptyGoalError"));
      return;
    }
    if (effectiveCatalogLoading || !catalogStats.catalogVersion) {
      setPrepareError(t("settings.teamPlanner.catalogUnavailableError"));
      return;
    }

    const capturedContext = getCurrentPlanningContext();
    const started = beginTeamPlannerPrepare(
      asyncStateRef.current,
      capturedContext,
    );
    if (!started.started || !started.token) return;
    const prepareToken = started.token;

    // R3-P1-1: Immediately invalidate any prior prepared/validated/pending state
    // synchronously when starting Prepare B so request A can never be validated or saved.
    preparedStateRef.current = null;
    pastedJsonRef.current = "";
    commitAsyncState(started.state);
    setPreparedState(null);
    setValidatedState(null);
    setPastedJson("");
    setDraftSessions({});
    setDraftConfirmation(null);
    setPrepareError(null);
    setValidateError(null);
    setSaveError(null);

    let settledRequestId: string | null = null;
    try {
      const requestId = createPlanningRequestId();
      const output = await preparePlanning({
        workspaceId: capturedContext.workspaceId,
        agentId: capturedContext.agentId,
        requestId,
        catalogVersion: catalogStats.catalogVersion,
        goal: trimmedGoal,
        maxMembers,
        allowHighCost,
      });
      if (
        !isTeamPlannerPrepareTokenCurrent(
          asyncStateRef.current,
          getCurrentPlanningContext(),
          prepareToken,
        )
      ) {
        return;
      }
      if (!output.ok) {
        setPrepareError(
          t("settings.teamPlanner.prepareError", { error: output.error }),
        );
        return;
      }
      if (
        output.request.workspaceId !== capturedContext.workspaceId ||
        output.request.agentId !== capturedContext.agentId
      ) {
        return;
      }
      const prompt = buildTeamPlanningPrompt(output.request, output.choices);
      const nextPrepared = {
        request: output.request,
        choices: output.choices,
        prompt,
      };
      settledRequestId = output.request.requestId;
      preparedStateRef.current = nextPrepared;
      setPreparedState(nextPrepared);
    } catch (error) {
      if (
        !isTeamPlannerPrepareTokenCurrent(
          asyncStateRef.current,
          getCurrentPlanningContext(),
          prepareToken,
        )
      ) {
        return;
      }
      setPrepareError(
        t("settings.teamPlanner.prepareError", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      const settled = settleTeamPlannerPrepare(
        asyncStateRef.current,
        getCurrentPlanningContext(),
        prepareToken,
        settledRequestId,
      );
      if (settled.accepted) {
        commitAsyncState(settled.state);
      }
    }
  }, [
    allowHighCost,
    catalogStats.catalogVersion,
    commitAsyncState,
    effectiveCatalogLoading,
    getCurrentPlanningContext,
    goal,
    maxMembers,
    preparePlanning,
    selectedAgentId,
    selectedWorkspaceId,
    t,
  ]);

  const handleInsertIntoComposer = useCallback(() => {
    if (!preparedState || !targetComposer) return;
    const action = resolveComposerWriteAction({
      requestId: preparedState.request.requestId,
      agentId: preparedState.request.agentId,
      promptText: preparedState.prompt,
      currentDraft: targetComposer.prompt,
      confirmation: draftConfirmation,
    });
    if (action.kind === "confirm_required") {
      setDraftConfirmation(action.nextConfirmation);
      return;
    }
    // Non-destructive full prompt write: never clobbers selected draft text via insertText (R3-P1-2).
    targetComposer.setPrompt(action.nextPrompt);
    void targetComposer.focus({
      selection: { start: action.cursorOffset, end: action.cursorOffset },
    });
    setDraftConfirmation(null);
    toast.show(t("settings.teamPlanner.insertedComposerToast"), {
      variant: "success",
    });
  }, [draftConfirmation, preparedState, t, targetComposer, toast]);

  const handleCopyPrompt = useCallback(async () => {
    if (!preparedState) return;
    await copyText(preparedState.prompt);
    toast.show(t("settings.teamPlanner.copiedPromptToast"), {
      variant: "success",
    });
  }, [preparedState, t, toast]);

  const runServerValidation = useCallback(
    async (
      rawJson: string,
      options?: {
        readonly fromTimelineToken?: TeamPlannerTimelineToken;
        readonly sourceInput?: string;
      },
    ) => {
      const targetPrepared = preparedStateRef.current;
      if (!targetPrepared) return;
      const capturedContext = getCurrentPlanningContext();
      if (
        targetPrepared.request.workspaceId !== capturedContext.workspaceId ||
        targetPrepared.request.agentId !== capturedContext.agentId
      ) {
        return;
      }
      const expectedRequestId = targetPrepared.request.requestId;
      const expectedSourceInput = options?.sourceInput ?? rawJson;
      const started = beginTeamPlannerValidation(
        asyncStateRef.current,
        capturedContext,
        expectedRequestId,
        options,
      );
      if (!started.started || !started.token) return;
      const validateToken = started.token;

      commitAsyncState(started.state);
      setValidateError(null);
      // R3-P1-2: Do NOT clear validatedState/draftSessions before validation settles;
      // re-validating the same proposal must preserve fixedPresetId, user edits, and saved state.
      try {
        const output = await validateProposal({
          workspaceId: targetPrepared.request.workspaceId,
          agentId: targetPrepared.request.agentId,
          requestId: expectedRequestId,
          json: rawJson,
        });
        if (
          !isTeamPlannerValidateTokenCurrent(
            asyncStateRef.current,
            getCurrentPlanningContext(),
            validateToken,
          ) ||
          preparedStateRef.current?.request.requestId !== expectedRequestId ||
          pastedJsonRef.current !== expectedSourceInput
        ) {
          return;
        }
        if (!output.ok) {
          setValidatedState(null);
          setValidateError(
            t("settings.teamPlanner.validateError", { error: output.error }),
          );
          return;
        }
        if (output.team.requestId !== expectedRequestId) {
          return;
        }
        setValidatedState({
          validated: output,
          workspaceId: targetPrepared.request.workspaceId,
          agentId: targetPrepared.request.agentId,
          requestId: expectedRequestId,
          sourceJson: expectedSourceInput,
        });
      } catch (error) {
        if (
          !isTeamPlannerValidateTokenCurrent(
            asyncStateRef.current,
            getCurrentPlanningContext(),
            validateToken,
          ) ||
          preparedStateRef.current?.request.requestId !== expectedRequestId ||
          pastedJsonRef.current !== expectedSourceInput
        ) {
          return;
        }
        setValidatedState(null);
        setValidateError(
          t("settings.teamPlanner.validateError", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        const finished = finishTeamPlannerValidation(
          asyncStateRef.current,
          getCurrentPlanningContext(),
          validateToken,
        );
        if (finished.accepted) {
          commitAsyncState(finished.state);
        }
      }
    },
    [commitAsyncState, getCurrentPlanningContext, t, validateProposal],
  );

  const handleValidatePasted = useCallback(async () => {
    // P1-3: Manual validation immediately invalidates any in-flight timeline read.
    commitAsyncState(invalidateTeamPlannerTimeline(asyncStateRef.current));
    const currentInput = pastedJsonRef.current;
    const extracted = extractJsonCandidateFromPastedText(currentInput);
    if (!extracted.ok) {
      setValidateError(
        t("settings.teamPlanner.validateError", { error: extracted.error }),
      );
      return;
    }
    await runServerValidation(extracted.json, { sourceInput: currentInput });
  }, [commitAsyncState, runServerValidation, t]);

  const handleReadFromTimeline = useCallback(async () => {
    const targetPrepared = preparedStateRef.current;
    if (!targetPrepared) return;
    const capturedContext = getCurrentPlanningContext();
    if (
      targetPrepared.request.workspaceId !== capturedContext.workspaceId ||
      targetPrepared.request.agentId !== capturedContext.agentId
    ) {
      return;
    }
    const expectedRequestId = targetPrepared.request.requestId;
    const started = beginTeamPlannerTimelineRead(
      asyncStateRef.current,
      capturedContext,
      expectedRequestId,
    );
    if (!started.started || !started.token) return;
    const timelineToken = started.token;

    commitAsyncState(started.state);
    setValidateError(null);
    try {
      const timelineResult = await paseo.agents
        .ref(targetPrepared.request.agentId)
        .timeline.refetch({
          direction: "tail",
          limit: 32,
          projection: "projected",
        });
      if (
        !isTeamPlannerTimelineTokenCurrent(
          asyncStateRef.current,
          getCurrentPlanningContext(),
          timelineToken,
        ) ||
        preparedStateRef.current?.request.requestId !== expectedRequestId
      ) {
        return;
      }
      const entries = (timelineResult?.entries ?? []) as readonly TimelineEntryLike[];
      const extracted = extractTeamProposalFromTimeline(
        entries,
        expectedRequestId,
      );
      if (extracted.status === "not_found") {
        setValidateError(t("settings.teamPlanner.timelineNotFoundError"));
        return;
      }
      if (extracted.status === "ambiguous") {
        setValidateError(
          t("settings.teamPlanner.timelineAmbiguousError", {
            count: extracted.candidateCount,
          }),
        );
        return;
      }
      if (
        !isTeamPlannerTimelineTokenCurrent(
          asyncStateRef.current,
          getCurrentPlanningContext(),
          timelineToken,
        ) ||
        preparedStateRef.current?.request.requestId !== expectedRequestId
      ) {
        return;
      }
      pastedJsonRef.current = extracted.json;
      setPastedJson(extracted.json);
      await runServerValidation(extracted.json, {
        fromTimelineToken: timelineToken,
        sourceInput: extracted.json,
      });
    } catch (error) {
      if (
        !isTeamPlannerTimelineTokenCurrent(
          asyncStateRef.current,
          getCurrentPlanningContext(),
          timelineToken,
        ) ||
        preparedStateRef.current?.request.requestId !== expectedRequestId
      ) {
        return;
      }
      setValidateError(
        t("settings.teamPlanner.timelineReadError", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      const finished = finishTeamPlannerTimelineRead(
        asyncStateRef.current,
        getCurrentPlanningContext(),
        timelineToken,
      );
      if (finished.accepted) {
        commitAsyncState(finished.state);
      }
    }
  }, [
    commitAsyncState,
    getCurrentPlanningContext,
    paseo.agents,
    runServerValidation,
    t,
  ]);

  const includedCount = useMemo(
    () => Object.values(selections).filter((item) => item.included).length,
    [selections],
  );

  const toggleMemberIncluded = (roleKey: string) => {
    setSaveError(null);
    updateActiveDraftSession(proposalSessionKey, (prev) => {
      const current = prev.selections[roleKey];
      if (!current) return prev;
      return {
        ...prev,
        selections: {
          ...prev.selections,
          [roleKey]: { ...current, included: !current.included },
        },
      };
    });
  };

  const toggleMemberAutoFallback = (
    roleKey: string,
    verifiedProvider: string,
    verifiedModel: string,
  ) => {
    setSaveError(null);
    updateActiveDraftSession(proposalSessionKey, (prev) => {
      const current = prev.selections[roleKey];
      if (!current) return prev;
      const isAuto = current.provider.toLowerCase() === AUTO_PROVIDER;
      return {
        ...prev,
        selections: {
          ...prev.selections,
          [roleKey]: {
            ...current,
            provider: isAuto ? verifiedProvider : AUTO_PROVIDER,
            model: isAuto ? verifiedModel : "",
          },
        },
      };
    });
  };

  const stepConcurrency = (roleKey: string, delta: number) => {
    setSaveError(null);
    updateActiveDraftSession(proposalSessionKey, (prev) => {
      const current = prev.selections[roleKey];
      if (!current) return prev;
      const next = Math.max(1, Math.min(8, current.maxConcurrency + delta));
      return {
        ...prev,
        selections: {
          ...prev.selections,
          [roleKey]: { ...current, maxConcurrency: next },
        },
      };
    });
  };

  const handleSavePreset = async () => {
    if (
      !analysis ||
      !draftSession ||
      !proposalSessionKey ||
      !validatedState ||
      savedPreset ||
      asyncStateRef.current.preparing
    ) {
      return;
    }
    const capturedContext = getCurrentPlanningContext();
    const expectedRequestId = validatedState.requestId;
    if (
      validatedState.workspaceId !== capturedContext.workspaceId ||
      validatedState.agentId !== capturedContext.agentId ||
      preparedStateRef.current?.request.requestId !== expectedRequestId ||
      validatedState.sourceJson !== pastedJsonRef.current
    ) {
      return;
    }
    const targetSessionKey = proposalSessionKey;

    setSaveError(null);
    const built = buildPlannedTeamPreset({
      analysis,
      presetId: fixedPresetId,
      presetName,
      selections,
      providers,
    });
    if (!built.ok) {
      if (built.error === "INVALID_NAME") {
        setSaveError(t("settings.teamPlanner.preview.invalidNameError"));
      } else if (built.error === "NO_MEMBERS_SELECTED") {
        setSaveError(t("settings.teamPlanner.preview.noMembersSelectedError"));
      } else {
        setSaveError(t("settings.teamPlanner.preview.invalidPresetError"));
      }
      return;
    }

    const started = beginTeamPlannerSave(
      asyncStateRef.current,
      capturedContext,
      expectedRequestId,
    );
    if (!started.started || !started.token) {
      return;
    }
    const saveToken = started.token;

    commitAsyncState(started.state);
    try {
      const result = await onSavePreset(built.preset);
      if (
        !isTeamPlannerSaveTokenCurrent(
          asyncStateRef.current,
          getCurrentPlanningContext(),
          saveToken,
        ) ||
        preparedStateRef.current?.request.requestId !== expectedRequestId
      ) {
        return;
      }
      if (result.ok) {
        setDraftSessions((prev) => {
          const existing = prev[targetSessionKey];
          if (!existing) return prev;
          return {
            ...prev,
            [targetSessionKey]: { ...existing, savedPreset: result.preset },
          };
        });
      } else if (result.code === "PRESET_ID_CONFLICT") {
        setSaveError(t("settings.teamPlanner.preview.idConflictError"));
      } else {
        setSaveError(
          t("settings.teamPlanner.preview.saveFailedError", {
            error: result.error,
          }),
        );
      }
    } finally {
      const finished = finishTeamPlannerSave(
        asyncStateRef.current,
        getCurrentPlanningContext(),
        saveToken,
      );
      if (finished.accepted) {
        commitAsyncState(finished.state);
      }
    }
  };

  const maxMemberOptions = useMemo(
    () =>
      MAX_MEMBER_CHOICES.map((count) => ({
        value: String(count),
        label: t("settings.teamPlanner.maxMembersOption", { count }),
      })),
    [t],
  );

  return (
    <View style={styles.container}>
      <Text style={styles.introText}>{t("settings.teamPlanner.subtitle")}</Text>

      <View style={styles.noticeCard}>
        <Icon name="Shield" size={14} color={theme.colors.accent} />
        <Text style={styles.noticeText}>
          {t("settings.teamPlanner.safetyNotice")}
        </Text>
      </View>

      <View style={styles.catalogStatusRow}>
        <Text style={styles.catalogStatusText}>
          {effectiveCatalogLoading
            ? t("settings.teamPlanner.scopedCatalogLoadingStatus")
            : scopedCatalogError
              ? t("settings.teamPlanner.scopedCatalogErrorStatus", {
                  error: scopedCatalogError,
                })
              : catalogStats.fresh
                ? t("settings.teamPlanner.catalogFreshStatus", {
                    providers: catalogStats.readyProviderCount,
                    models: catalogStats.selectableCount,
                  })
                : t("settings.teamPlanner.catalogStaleStatus")}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void loadScopedCatalog(true)}
          disabled={effectiveCatalogLoading}
          style={({ pressed }) => [
            styles.smallButton,
            effectiveCatalogLoading && styles.buttonDisabled,
            pressed && styles.buttonPressed,
          ]}
        >
          <Text style={styles.smallButtonText}>
            {effectiveCatalogLoading
              ? t("settings.teamPlanner.refreshingCatalogAction")
              : t("settings.teamPlanner.refreshCatalogAction")}
          </Text>
        </Pressable>
      </View>

      {eligibleWorkspaceRefs.length === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyText}>
            {t("settings.teamPlanner.noWorkspacesHint")}
          </Text>
        </View>
      ) : (
        <View style={styles.formBlock}>
          <View style={styles.fieldBlock}>
            <Text style={styles.fieldLabel}>
              {t("settings.teamPlanner.workspaceLabel")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {eligibleWorkspaceRefs.map((ref) => (
                <PlanningWorkspaceChip
                  key={ref.key}
                  workspaceRef={ref}
                  selected={ref.id === selectedWorkspaceId}
                  theme={theme}
                  onSelect={setSelectedWorkspaceId}
                />
              ))}
            </View>
          </View>

          {eligibleAgentRefs.length === 0 ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyText}>
                {t("settings.teamPlanner.noAgentsHint")}
              </Text>
            </View>
          ) : (
            <View style={styles.fieldBlock}>
              <Text style={styles.fieldLabel}>
                {t("settings.teamPlanner.sessionLabel")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {eligibleAgentRefs.map((ref) => (
                  <PlanningAgentChip
                    key={ref.key}
                    agentRef={ref}
                    selected={ref.id === selectedAgentId}
                    theme={theme}
                    onSelect={setSelectedAgentId}
                  />
                ))}
              </View>
            </View>
          )}

          <View style={styles.fieldBlock}>
            <View style={styles.fieldHeaderRow}>
              <Text style={styles.fieldLabel}>
                {t("settings.teamPlanner.goalLabel")}
              </Text>
              <Text style={styles.charCountText}>
                {goal.trim().length} / 2000
              </Text>
            </View>
            <TextInput
              value={goal}
              onChangeText={(value) => {
                setGoal(value);
                setPrepareError(null);
              }}
              multiline
              numberOfLines={4}
              placeholder={t("settings.teamPlanner.goalPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.textInput, styles.multilineInput]}
            />
          </View>

          <SettingsSelect
            label={t("settings.teamPlanner.maxMembersLabel")}
            value={String(maxMembers)}
            options={maxMemberOptions}
            onValueChange={(value) => setMaxMembers(Number(value) || 5)}
          />

          <SettingsSwitch
            label={t("settings.teamPlanner.allowHighCostLabel")}
            hint={t("settings.teamPlanner.allowHighCostHint")}
            value={allowHighCost}
            onValueChange={setAllowHighCost}
          />

          {prepareError ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{prepareError}</Text>
            </View>
          ) : null}

          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button"
              disabled={
                preparing ||
                effectiveCatalogLoading ||
                !selectedWorkspaceId ||
                !selectedAgentId ||
                !goal.trim()
              }
              onPress={() => void handlePrepare()}
              style={({ pressed }) => [
                styles.primaryActionButton,
                (preparing ||
                  effectiveCatalogLoading ||
                  !selectedWorkspaceId ||
                  !selectedAgentId ||
                  !goal.trim()) &&
                  styles.buttonDisabled,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.primaryActionText}>
                {preparing
                  ? t("settings.teamPlanner.preparingAction")
                  : t("settings.teamPlanner.preparePromptAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      )}

      {preparedState ? (
        <View style={styles.stageCard}>
          <View style={styles.stageHeaderRow}>
            <Text style={styles.stageTitle}>
              {t("settings.teamPlanner.preparedStageTitle")}
            </Text>
            <Text style={styles.requestIdBadge}>
              {preparedState.request.requestId}
            </Text>
          </View>

          <Text style={styles.stageHint}>
            {t("settings.teamPlanner.allowedModelsSummary", {
              count: preparedState.choices.length,
            })}
          </Text>

          <View style={styles.modelPillWrap}>
            {preparedState.choices.slice(0, 10).map((choice) => (
              <View key={choice.key} style={styles.modelPill}>
                <Text style={styles.modelPillText}>
                  {choice.key}: {choice.provider}/{choice.model}
                </Text>
              </View>
            ))}
          </View>

          <View style={styles.promptBox}>
            <Text style={styles.promptCode} selectable numberOfLines={10}>
              {preparedState.prompt}
            </Text>
          </View>

          {!targetComposer ? (
            <Text style={styles.stageHint}>
              {t("settings.teamPlanner.composerTargetUnavailableHint")}
            </Text>
          ) : null}

          {draftConfirmationValid && insertionPlan?.hasExistingDraft ? (
            <View style={styles.warningCard}>
              <Icon
                name="AlertTriangle"
                size={14}
                color={theme.colors.statusWarning}
              />
              <Text style={styles.warningText}>
                {t("settings.teamPlanner.composerHasDraftWarning", {
                  chars: insertionPlan.existingDraftLength,
                })}
              </Text>
            </View>
          ) : null}

          <View style={styles.actionsRow}>
            {targetComposer ? (
              <Pressable
                accessibilityRole="button"
                onPress={handleInsertIntoComposer}
                style={({ pressed }) => [
                  styles.primaryActionButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.primaryActionText}>
                  {draftConfirmationValid
                    ? t("settings.teamPlanner.confirmInsertComposerAction")
                    : t("settings.teamPlanner.insertComposerAction")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => void handleCopyPrompt()}
              style={({ pressed }) => [
                styles.secondaryActionButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <Icon name="Copy" size={13} color={theme.colors.foreground} />
              <Text style={styles.secondaryActionText}>
                {t("settings.teamPlanner.copyPromptAction")}
              </Text>
            </Pressable>
          </View>

          <View style={styles.divider} />

          <Text style={styles.stageTitle}>
            {t("settings.teamPlanner.validateStageTitle")}
          </Text>
          <Text style={styles.stageHint}>
            {t("settings.teamPlanner.validateStageHint")}
          </Text>

          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button"
              disabled={preparing || readingTimeline || validating}
              onPress={() => void handleReadFromTimeline()}
              style={({ pressed }) => [
                styles.secondaryActionButton,
                (preparing || readingTimeline || validating) && styles.buttonDisabled,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.secondaryActionText}>
                {readingTimeline
                  ? t("settings.teamPlanner.readingTimelineAction")
                  : t("settings.teamPlanner.readTimelineAction")}
              </Text>
            </Pressable>
          </View>

          <TextInput
            value={pastedJson}
            onChangeText={(value) => {
              // R4-3-P1-1: Any manual edit immediately invalidates both in-flight timeline
              // reads AND pending server validations, and clears mismatched validated preview.
              pastedJsonRef.current = value;
              commitAsyncState(
                invalidateTeamPlannerInputEdit(asyncStateRef.current),
              );
              setPastedJson(value);
              setValidateError(null);
              setValidatedState((prev) =>
                prev && prev.sourceJson === value ? prev : null,
              );
            }}
            multiline
            numberOfLines={5}
            placeholder={t("settings.teamPlanner.pasteJsonPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[styles.textInput, styles.multilineInput]}
          />

          {validateError ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{validateError}</Text>
            </View>
          ) : null}

          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button"
              disabled={preparing || validating || !pastedJson.trim()}
              onPress={() => void handleValidatePasted()}
              style={({ pressed }) => [
                styles.primaryActionButton,
                (preparing || validating || !pastedJson.trim()) && styles.buttonDisabled,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.primaryActionText}>
                {validating
                  ? t("settings.teamPlanner.validatingAction")
                  : t("settings.teamPlanner.validateProposalAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {analysis ? (
        <View style={styles.stageCard}>
          <Text style={styles.stageTitle}>
            {t("settings.teamPlanner.preview.title")}
          </Text>

          {analysis.hasDesktopQaRisk ? (
            <View style={styles.warningCard}>
              <Icon
                name="AlertTriangle"
                size={14}
                color={theme.colors.statusWarning}
              />
              <Text style={styles.warningText}>
                {t("settings.teamPlanner.preview.desktopQaWarning")}
              </Text>
            </View>
          ) : null}

          {analysis.hasUnavailableModelWarning ? (
            <View style={styles.warningCard}>
              <Icon name="Info" size={14} color={theme.colors.statusWarning} />
              <Text style={styles.warningText}>
                {t("settings.teamPlanner.preview.modelDriftWarning")}
              </Text>
            </View>
          ) : null}

          <View style={styles.fieldBlock}>
            <Text style={styles.fieldLabel}>
              {t("settings.teamPlanner.preview.presetNameLabel")}
            </Text>
            <TextInput
              value={presetName}
              onChangeText={(value) => {
                updateActiveDraftSession(proposalSessionKey, (prev) => ({
                  ...prev,
                  presetName: value,
                }));
                setSaveError(null);
              }}
              editable={!savedPreset && !saving}
              placeholder={t("settings.teamPlanner.preview.presetNamePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.textInput}
            />
            <Text style={styles.fieldHint}>
              {t("settings.teamPlanner.preview.fixedIdHint", {
                id: fixedPresetId,
              })}
            </Text>
          </View>

          <View style={styles.memberList}>
            {analysis.members.map((member) => {
              const roleKey = member.roleId.toLowerCase();
              const selection = selections[roleKey];
              const included = selection?.included ?? false;
              const isAuto =
                (selection?.provider ?? AUTO_PROVIDER).toLowerCase() ===
                AUTO_PROVIDER;
              const concurrency = selection?.maxConcurrency ?? 1;

              return (
                <View
                  key={member.roleId}
                  style={[
                    styles.memberCard,
                    !included && styles.memberCardExcluded,
                    member.qaRisk && styles.memberCardQaRisk,
                  ]}
                >
                  <View style={styles.memberHeader}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={Boolean(savedPreset) || saving}
                      onPress={() => toggleMemberIncluded(roleKey)}
                      style={({ pressed }) => [
                        styles.checkPill,
                        included
                          ? styles.checkPillActive
                          : styles.checkPillInactive,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Icon
                        name={included ? "Check" : "Plus"}
                        size={12}
                        color={
                          included
                            ? theme.colors.accentForeground
                            : theme.colors.foregroundMuted
                        }
                      />
                      <Text
                        style={[
                          styles.checkPillText,
                          included && styles.checkPillTextActive,
                        ]}
                      >
                        {included
                          ? t("settings.teamPlanner.preview.includedBadge")
                          : t("settings.teamPlanner.preview.excludedBadge")}
                      </Text>
                    </Pressable>

                    <View style={styles.memberTitleGroup}>
                      <Text style={styles.memberName}>{member.name}</Text>
                      <Text style={styles.memberRoleId}>{member.roleId}</Text>
                    </View>

                    {member.qaRisk ? (
                      <View style={styles.dangerBadge}>
                        <Text style={styles.dangerBadgeText}>
                          {t("settings.teamPlanner.preview.qaRiskBadge")}
                        </Text>
                      </View>
                    ) : null}
                    {member.isHighCost ? (
                      <View style={styles.costBadge}>
                        <Text style={styles.costBadgeText}>
                          {t("settings.teamPlanner.preview.highCostBadge")}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  <Text style={styles.purposeText}>{member.purpose}</Text>

                  <View style={styles.controlsRow}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={
                        !included ||
                        Boolean(savedPreset) ||
                        saving ||
                        !member.isModelAvailableNow
                      }
                      onPress={() =>
                        toggleMemberAutoFallback(
                          roleKey,
                          member.provider,
                          member.model,
                        )
                      }
                      style={({ pressed }) => [
                        styles.toggleChip,
                        !isAuto && styles.toggleChipSelected,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Text
                        style={[
                          styles.toggleChipText,
                          !isAuto && styles.toggleChipTextSelected,
                        ]}
                      >
                        {isAuto
                          ? t("settings.teamPlanner.preview.modelAutoLabel")
                          : `${selection?.provider}/${selection?.model} (${member.modelKey})`}
                      </Text>
                    </Pressable>

                    <View style={styles.stepperRow}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={
                          !included ||
                          Boolean(savedPreset) ||
                          saving ||
                          concurrency <= 1
                        }
                        onPress={() => stepConcurrency(roleKey, -1)}
                        style={styles.stepperBtn}
                      >
                        <Text style={styles.stepperBtnText}>-</Text>
                      </Pressable>
                      <Text style={styles.stepperValue}>×{concurrency}</Text>
                      <Pressable
                        accessibilityRole="button"
                        disabled={
                          !included ||
                          Boolean(savedPreset) ||
                          saving ||
                          concurrency >= 8
                        }
                        onPress={() => stepConcurrency(roleKey, 1)}
                        style={styles.stepperBtn}
                      >
                        <Text style={styles.stepperBtnText}>+</Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              );
            })}
          </View>

          {saveError ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{saveError}</Text>
            </View>
          ) : null}

          {savedPreset ? (
            <View style={styles.savedCard}>
              <Text style={styles.savedTitle}>
                {t("settings.teamPlanner.preview.savedTitle", {
                  name: savedPreset.name,
                })}
              </Text>
              <Text style={styles.savedHint}>
                {t("settings.teamPlanner.preview.savedNotAutoAppliedHint")}
              </Text>
              <View style={styles.actionsRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    onEditSavedPreset(savedPreset.id);
                    onClose();
                  }}
                  style={({ pressed }) => [
                    styles.secondaryActionButton,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.secondaryActionText}>
                    {t("settings.teamPlanner.preview.editPresetAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={preparing || appliedDefault || applyingScope !== null}
                  onPress={async () => {
                    if (
                      !proposalSessionKey ||
                      !validatedState ||
                      asyncStateRef.current.preparing
                    ) {
                      return;
                    }
                    const capturedContext = getCurrentPlanningContext();
                    const expectedRequestId = validatedState.requestId;
                    if (
                      validatedState.workspaceId !== capturedContext.workspaceId ||
                      validatedState.agentId !== capturedContext.agentId ||
                      preparedStateRef.current?.request.requestId !== expectedRequestId
                    ) {
                      return;
                    }
                    const targetSessionKey = proposalSessionKey;
                    const started = beginTeamPlannerApply(
                      asyncStateRef.current,
                      capturedContext,
                      expectedRequestId,
                      "default",
                    );
                    if (!started.started || !started.token) return;
                    const applyToken = started.token;

                    commitAsyncState(started.state);
                    try {
                      const ok = await onApplyScope({
                        presetId: savedPreset.id,
                        setAsDefault: true,
                      });
                      if (
                        !isTeamPlannerApplyTokenCurrent(
                          asyncStateRef.current,
                          getCurrentPlanningContext(),
                          applyToken,
                        ) ||
                        preparedStateRef.current?.request.requestId !== expectedRequestId
                      ) {
                        return;
                      }
                      if (ok) {
                        setDraftSessions((prev) => {
                          const existing = prev[targetSessionKey];
                          if (!existing) return prev;
                          return {
                            ...prev,
                            [targetSessionKey]: {
                              ...existing,
                              appliedDefault: true,
                            },
                          };
                        });
                      }
                    } finally {
                      const finished = finishTeamPlannerApply(
                        asyncStateRef.current,
                        getCurrentPlanningContext(),
                        applyToken,
                      );
                      if (finished.accepted) {
                        commitAsyncState(finished.state);
                      }
                    }
                  }}
                  style={({ pressed }) => [
                    styles.secondaryActionButton,
                    appliedDefault && styles.actionButtonDone,
                    (preparing || appliedDefault || applyingScope !== null) &&
                      styles.buttonDisabled,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.secondaryActionText}>
                    {appliedDefault
                      ? t("settings.teamPlanner.preview.appliedDefaultBadge")
                      : t("settings.teamPlanner.preview.setDefaultAction")}
                  </Text>
                </Pressable>
                {validatedWorkspaceId ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={preparing || appliedWorkspace || applyingScope !== null}
                    onPress={async () => {
                      if (
                        !proposalSessionKey ||
                        !validatedState ||
                        asyncStateRef.current.preparing
                      ) {
                        return;
                      }
                      const capturedContext = getCurrentPlanningContext();
                      const expectedRequestId = validatedState.requestId;
                      if (
                        validatedState.workspaceId !== capturedContext.workspaceId ||
                        validatedState.agentId !== capturedContext.agentId ||
                        preparedStateRef.current?.request.requestId !== expectedRequestId
                      ) {
                        return;
                      }
                      const targetSessionKey = proposalSessionKey;
                      const targetWorkspaceId = validatedState.workspaceId;
                      const started = beginTeamPlannerApply(
                        asyncStateRef.current,
                        capturedContext,
                        expectedRequestId,
                        "workspace",
                      );
                      if (!started.started || !started.token) return;
                      const applyToken = started.token;

                      commitAsyncState(started.state);
                      try {
                        const ok = await onApplyScope({
                          presetId: savedPreset.id,
                          workspaceId: targetWorkspaceId,
                        });
                        if (
                          !isTeamPlannerApplyTokenCurrent(
                            asyncStateRef.current,
                            getCurrentPlanningContext(),
                            applyToken,
                          ) ||
                          preparedStateRef.current?.request.requestId !== expectedRequestId
                        ) {
                          return;
                        }
                        if (ok) {
                          setDraftSessions((prev) => {
                            const existing = prev[targetSessionKey];
                            if (!existing) return prev;
                            return {
                              ...prev,
                              [targetSessionKey]: {
                                ...existing,
                                appliedWorkspace: true,
                              },
                            };
                          });
                        }
                      } finally {
                        const finished = finishTeamPlannerApply(
                          asyncStateRef.current,
                          getCurrentPlanningContext(),
                          applyToken,
                        );
                        if (finished.accepted) {
                          commitAsyncState(finished.state);
                        }
                      }
                    }}
                    style={({ pressed }) => [
                      styles.secondaryActionButton,
                      appliedWorkspace && styles.actionButtonDone,
                      (preparing || appliedWorkspace || applyingScope !== null) &&
                        styles.buttonDisabled,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.secondaryActionText}>
                      {appliedWorkspace
                        ? t("settings.teamPlanner.preview.appliedWorkspaceBadge")
                        : t("settings.teamPlanner.preview.applyWorkspaceAction", {
                            workspace:
                              validatedWorkspace?.label ?? validatedWorkspaceId,
                          })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : (
            <View style={styles.actionsRow}>
              <Pressable
                accessibilityRole="button"
                onPress={onClose}
                disabled={saving}
                style={({ pressed }) => [
                  styles.secondaryActionButton,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.secondaryActionText}>
                  {t("settings.teamPlanner.preview.cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={preparing || saving || includedCount === 0}
                onPress={() => void handleSavePreset()}
                style={({ pressed }) => [
                  styles.primaryActionButton,
                  (preparing || saving || includedCount === 0) && styles.buttonDisabled,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.primaryActionText}>
                  {saving
                    ? t("settings.teamPlanner.preview.savingAction")
                    : t("settings.teamPlanner.preview.savePresetAction")}
                </Text>
              </Pressable>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
